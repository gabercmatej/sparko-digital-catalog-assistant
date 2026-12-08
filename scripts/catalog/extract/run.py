"""Pipeline driver: S0 intake -> S1 facts -> meta -> per page (S2 tokens, S3 segment,
S4 parse, S5 vision, packshots, S6 validate) -> records.jsonl, review queue, run.json.

Resume unit = one page: pages/<n>.json holds the page's final records, keyed by
pdfSha256 + pipelineVersion + catalogId + vision mode + meta hash. run.json is
written last, with complete=true only when every requested page is done.
"""
from __future__ import annotations

import datetime as _dt
import json
import os
import time

import pymupdf

from . import meta as _meta
from .facts import intake, page_facts
from .packshot import packshot, render_crop
from .parse import field, parse_group
from .segment import segment
from .tokens import parse_pack, tokenize
from .util import (PAGE_SCHEMA, PIPELINE_VERSION, RECORD_SCHEMA, RUN_SCHEMA, dumps_line, rbox,
                   sha256_bytes, write_atomic)
from .review import review_reasons
from .validate import QUESTIONS, validate
from .vision import Vision, check_mode

KIND_ORDER = ("priced_offer", "from_price", "percent_off_product", "percent_off_range", "coupon",
              "multibuy", "non_offer")


class InputError(Exception):
    pass


class OverridesError(InputError):
    """overrides.jsonl exists but cannot be read: reviewer decisions would be lost."""


def parse_pages(spec, n):
    """'1-8,10' (1-based, inclusive) -> sorted 0-based indices. None -> all."""
    if not spec:
        return list(range(n))
    out = set()
    for part in str(spec).split(","):
        part = part.strip()
        if not part:
            continue
        try:
            if "-" in part:
                a, b = part.split("-", 1)
                a, b = int(a), int(b)
            else:
                a = b = int(part)
        except ValueError:
            raise InputError(f"bad --pages value {spec!r}") from None
        if a < 1 or b < a or b > n:
            raise InputError(f"--pages {part} outside 1-{n}")
        out.update(range(a - 1, b))
    return sorted(out)


def _now():
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _validity_fields(validity, pi):
    f = {}
    for k in ("validFrom", "validTo"):
        v = validity.get(k)
        if v and v.get("value"):
            evs = [dict(e) for e in v["evidence"]]
            for e in evs:
                e.setdefault("pdfPageIndex", pi)
            f[k] = {"value": v["value"], "evidence": evs, "agreement": "native_only"}
        else:
            f[k] = field(None, [])
    src = validity.get("validitySource")
    evs = [dict(e) for e in (f["validTo"]["evidence"] or [])]
    f["validitySource"] = field(src, evs) if src and evs else field(None, [])
    return f


def _unassigned_review(g):
    """A name block without a price: an offer whose price we could not find, when it
    carries a pack expression (e.g. '1 kg'); otherwise ordinary page text."""
    blk = g["name"]
    if blk is None:
        return False
    for l in blk["lines"]:
        if parse_pack(l["text"]):
            return True
    return False


def process_page(doc, pi, facts, meta, ctx):
    # MuPDF caches decoded images and may reuse a decode made at another
    # resolution for an earlier page, so crop bytes would depend on which pages
    # ran before. Emptying the store makes each page's renders independent of
    # history (needed for byte-identical --resume).
    pymupdf.TOOLS.store_shrink(100)
    page = doc[pi]
    toks = tokenize(facts)
    furniture = _meta.furniture_line_ids(meta, facts, pi)
    groups, stats = segment(facts, toks, furniture)
    label, label_ev = _meta.printed_label(facts, pi)
    heading = _meta.page_heading(facts, furniture, _meta.heading_residues(meta, facts, pi))
    parsed = []
    for g in groups:
        kind, fields, flags = parse_group(g)
        if kind == "non_offer" and (_unassigned_review(g) or g.get("competing")
                                    or "price_unassigned" in flags):
            kind = "priced_offer"
            flags.append("price_not_found")
            if g.get("competing"):
                flags.append("price_association_ambiguous")
            fields["priceCents"] = field(None, [])
        parsed.append((g, kind, fields, flags))
    # F1: per-tile validity (catalog window, page rules/headers, in-page statements)
    offer_boxes = {g["index"]: g["bbox"] for g, kind, _, _ in parsed if kind != "non_offer"}
    per_tile = _meta.resolve_page_validity(meta, pi, facts["size"], offer_boxes)
    # F2: loyalty of tiles without a printed loyalty/coupon/app label
    loose = stats.pop("looseLoyalty", [])
    stats["looseLoyalty"] = len(loose)
    discount_tiles = {g["index"] for g, kind, fields, _ in parsed if kind != "non_offer"
                      and (fields.get("regularPriceCents") or {}).get("value") is not None
                      and (fields.get("priceCents") or {}).get("value") is not None
                      and (fields.get("discountPercent") or {}).get("value") is not None}
    page_marked = any((fields.get("loyaltyRequired") or {}).get("value") == "spar_plus"
                      for _, kind, fields, _ in parsed if kind != "non_offer")
    per_loy = _meta.resolve_page_loyalty(meta, pi, facts["size"], offer_boxes, loose, discount_tiles,
                                         page_marked, facts.get("glyphArt", ()))
    for g, kind, fields, flags in parsed:
        if kind == "non_offer" or "loyaltyRequired" in fields:
            continue
        val, evs, lflags = per_loy[g["index"]]
        fields["loyaltyRequired"] = field(val, evs if val is not None else [])
        flags.extend(lflags)
        p = (fields.get("priceCents") or {}).get("value")
        if "priceCents" in fields:
            pf = fields["priceCents"]
            fields["loyaltyPriceCents"] = (field(p, list(pf["evidence"]) + evs) if val == "spar_plus" and p is not None
                                           else field(None, []))
    taken = set()
    records = []
    seen = {}
    for g, kind, fields, flags in parsed:
        validity = None
        if kind != "non_offer":
            validity, vflags = per_tile[g["index"]]
            flags.extend(vflags)
            vfields = _validity_fields(validity, pi)
        if g.get("vision"):
            flags.append("vision_required")
        if kind != "non_offer":
            fields.update(vfields)
            if heading:
                fields["category"] = {"value": heading["value"], "evidence": heading["evidence"],
                                      "agreement": "native_only"}
        gid = "p%03d-g%02d" % (pi, g["index"])
        crop_hash = None
        if g.get("vision"):
            # crop of the price badge region (union of group bbox) as the vision cache key
            crop_hash = render_crop(page, g["bbox"], ctx["crops"])
            ans = ctx["vision"].lookup(crop_hash)
            if ans and isinstance(ans.get("priceCents"), int):
                fields["priceCents"] = {"value": ans["priceCents"],
                                        "evidence": [{"bbox": rbox(g["bbox"]), "text": str(ans.get("text", "")),
                                                      "method": "vision", "cropHash": crop_hash}],
                                        "agreement": "vision_only"}
        # duplicate: same kind + same printed price evidence + same name as an earlier group
        dkey = (kind, json.dumps(fields.get("priceCents", {}).get("evidence"), sort_keys=True),
                (fields.get("name") or {}).get("value"))
        dup = kind != "non_offer" and fields.get("priceCents", {}).get("evidence") and dkey in seen
        if not dup:
            seen[dkey] = gid
        checks, state, reason = validate(kind, fields, flags, validity)
        if dup:
            state, reason = "rejected", "duplicate"
            checks.append({"rule": "not_duplicate", "pass": False, "detail": seen[dkey]})
        ps = packshot(page, facts, g["bbox"], ctx["crops"], taken) if kind != "non_offer" else \
            {"method": "none", "bbox": None, "contentHash": None}
        rec = {
            "schema": RECORD_SCHEMA,
            "source": {"pdfSha256": ctx["sha"], "sourceFile": ctx["sourceFile"], "catalogId": ctx["catalogId"],
                       "pdfPageIndex": pi, "printedPageLabel": label, "groupId": gid,
                       "groupBbox": rbox(g["bbox"]), "pipelineVersion": PIPELINE_VERSION,
                       "pageSize": {"width": facts["size"][0], "height": facts["size"][1]}},
            "kind": kind,
            "fields": fields,
            "checks": checks,
            "state": state,
            "stateReason": reason,
            "flags": sorted(set(flags)),
            "review": {"by": None, "at": None, "note": None},
            "packshot": ps,
        }
        if crop_hash:
            rec["visionCrop"] = crop_hash
        if g.get("assoc"):
            rec["association"] = {"cost": g["assoc"]["cost"], "altCost": g["assoc"]["altCost"],
                                  "unique": g["assoc"]["unique"]}
        if label_ev:
            rec["source"]["printedPageLabelEvidence"] = label_ev
        if kind == "non_offer" and isinstance(g.get("name"), dict):
            # H5: a rejected text block keeps its text, so the rejected sheet can show it
            rec["groupText"] = [ln.get("text", "") for ln in g["name"].get("lines", [])]
        records.append(rec)
    records.sort(key=lambda r: r["source"]["groupId"])
    return records, stats


def _reapply_overrides(out, records):
    """Reviewer decisions survive a re-run (M1): each line of <out>/overrides.jsonl is
    mapped to its tile by groupId and, when the line carries an anchor, by box overlap
    (a re-run may number tiles differently). Lines whose tile is gone are reported as
    orphaned, invalid lines as invalid; the file itself is never rewritten here. A
    reviewer `verified` that now fails a hard check is demoted to needs_review."""
    from .review import _apply_to_record, _hard_failures, _read_jsonl, resolve_overrides
    ov = os.path.join(out, "overrides.jsonl")
    try:
        lines = _read_jsonl(ov)
    except ValueError as exc:
        # M1: never drop reviewer decisions silently; the run fails (exit 2) and
        # writes no run.json, so nothing downstream reads a run without them
        raise OverridesError(f"{ov}: {exc}") from None
    per, report = resolve_overrides(records, lines)
    report["demoted"] = []
    for r in records:
        gid = r["source"]["groupId"]
        if gid in per:
            _apply_to_record(r, per[gid])
            if r.get("state") == "verified" and r.get("stateReason") == "reviewer_verified":
                bad = _hard_failures(r)
                if bad:
                    r["state"], r["stateReason"] = "needs_review", "reviewer_decision_fails_checks"
                    r.setdefault("checks", []).append({"rule": "reviewer_decision_consistent", "pass": False,
                                                       "detail": ", ".join(bad)})
                    report["demoted"].append({"groupId": gid, "failed": bad})
    return report


def _meta_key(meta):
    return sha256_bytes(dumps_line(meta).encode("utf-8"))[:16]


def run(pdf, out, catalog_id=None, pages=None, resume=False, vision_mode="off", budget_usd=None,
        log=None):
    t0 = time.perf_counter()
    started = _now()
    check_mode(vision_mode, budget_usd)  # raises VisionRefused (input error)
    if not os.path.isfile(pdf):
        raise InputError(f"no such file: {pdf}")
    try:
        info = intake(pdf)
    except ValueError as exc:
        raise InputError(str(exc)) from None
    doc, sha, n = info["doc"], info["pdfSha256"], info["pages"]
    sel = parse_pages(pages, n)
    source_file = os.path.basename(pdf)
    if not catalog_id:
        catalog_id = os.path.splitext(source_file)[0]
    for d in ("pages", "crops", "review"):
        os.makedirs(os.path.join(out, d), exist_ok=True)
    run_path = os.path.join(out, "run.json")
    if os.path.exists(run_path):
        os.remove(run_path)   # a stale complete=true must never survive a new run

    all_facts = [page_facts(doc[i]) for i in range(n)]
    meta = _meta.catalog_meta(all_facts)
    mkey = _meta_key(meta)
    vision = Vision(vision_mode, cache_dir=os.path.join(out, "vision-cache"))
    ctx = {"sha": sha, "sourceFile": source_file, "catalogId": catalog_id, "crops": os.path.join(out, "crops"),
           "vision": vision}
    per_page_ms, resumed = {}, []
    all_records = []
    recon = {}
    for pi in sel:
        tp = time.perf_counter()
        ppath = os.path.join(out, "pages", "%03d.json" % pi)
        key = {"pdfSha256": sha, "pipelineVersion": PIPELINE_VERSION, "catalogId": catalog_id,
               "visionMode": vision_mode, "metaKey": mkey}
        page_doc = None
        if resume and os.path.isfile(ppath):
            try:
                with open(ppath, encoding="utf-8") as fh:
                    cand = json.load(fh)
                if all(cand.get(k) == v for k, v in key.items()) and cand.get("complete"):
                    page_doc = cand
                    resumed.append(pi)
            except (OSError, ValueError):
                page_doc = None
        if page_doc is None:
            recs, stats = process_page(doc, pi, all_facts[pi], meta, ctx)
            page_doc = dict(key, schema=PAGE_SCHEMA, pdfPageIndex=pi, stats=stats,
                            facts={"size": all_facts[pi]["size"], "spans": len(all_facts[pi]["spans"]),
                                   "rects": len(all_facts[pi]["rects"]),
                                   "images": len(all_facts[pi]["images"])},
                            records=recs, complete=True)
            write_atomic(ppath, json.dumps(page_doc, ensure_ascii=False, sort_keys=True, indent=1) + "\n")
        all_records += page_doc["records"]
        rc = (page_doc.get("stats") or {}).get("reconciliation")
        if rc is not None:
            recon[str(pi)] = {"priceLike": rc["priceLike"], "accounted": rc["accounted"],
                              "unaccounted": len(rc["unaccounted"])}
            if rc["warning"] and log:
                log(f"page {pi}: WARNING {len(rc['unaccounted'])} price-like token(s) not accounted: "
                    + "; ".join(u["text"] for u in rc["unaccounted"][:5]))
        per_page_ms[str(pi)] = int((time.perf_counter() - tp) * 1000)
        if log:
            log(f"page {pi}: {len(page_doc['records'])} records{' (resumed)' if pi in resumed else ''}")

    all_records.sort(key=lambda r: (r["source"]["pdfPageIndex"], r["source"]["groupId"]))
    ov_report = _reapply_overrides(out, all_records)
    n_over = ov_report["applied"]
    if log and (ov_report["orphaned"] or ov_report["invalid"] or ov_report["demoted"]):
        log(f"WARNING overrides: {len(ov_report['orphaned'])} orphaned, {len(ov_report['invalid'])} invalid, "
            f"{len(ov_report['demoted'])} reviewer decisions demoted (see run.json overrides)")
    write_atomic(os.path.join(out, "records.jsonl"), "".join(dumps_line(r) + "\n" for r in all_records))
    queue = []
    for r in all_records:
        if r["state"] == "needs_review":
            q = dict(r)
            q["question"] = QUESTIONS.get(r["stateReason"], "Check this record against the page.")
            q["reviewReasons"] = review_reasons(r)
            queue.append(q)
    write_atomic(os.path.join(out, "review", "queue.jsonl"), "".join(dumps_line(q) + "\n" for q in queue))
    ov = os.path.join(out, "overrides.jsonl")
    if not os.path.exists(ov):
        write_atomic(ov, "")

    counts = {"groups": len(all_records), "verified": 0, "needs_review": 0, "rejected": 0, "byKind": {},
              "byStateReason": {}}
    for r in all_records:
        counts[r["state"]] += 1
        counts["byKind"][r["kind"]] = counts["byKind"].get(r["kind"], 0) + 1
        if r["stateReason"]:
            counts["byStateReason"][r["stateReason"]] = counts["byStateReason"].get(r["stateReason"], 0) + 1
    with open(os.path.join(out, "records.jsonl"), "rb") as fh:
        rsha = sha256_bytes(fh.read())
    warn_pages = sorted(int(k) for k, v in recon.items() if v["unaccounted"])
    report = {
        # M10: a --pages subset is not a complete catalog run
        "schema": RUN_SCHEMA, "complete": len(sel) == n, "pdfSha256": sha, "sourceFile": source_file,
        "catalogId": catalog_id, "pipelineVersion": PIPELINE_VERSION, "startedAt": started,
        "finishedAt": _now(), "pages": n, "pagesTotal": n, "pagesRequested": pages if pages else None,
        "pagesProcessed": len(sel), "pagesSelected": [i for i in sel],
        "reconciliation": {"perPage": recon, "warningPages": warn_pages, "warningCount": len(warn_pages),
                           "priceLike": sum(v["priceLike"] for v in recon.values()),
                           "accounted": sum(v["accounted"] for v in recon.values())},
        "pagesResumed": resumed, "counts": counts, "vision": vision.summary(),
        "catalogMeta": {k: meta.get(k) for k in ("validFrom", "validTo", "validitySource", "pageRules", "title",
                                                 "resolution", "statements", "dateMentions",
                                                 "loyaltyProgramme", "loyaltyStatements")},
        "recordsSha256": rsha, "overridesApplied": n_over, "overrides": ov_report,
        "timingsMs": {"total": int((time.perf_counter() - t0) * 1000), "perPage": per_page_ms},
    }
    write_atomic(run_path, json.dumps(report, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    return report
