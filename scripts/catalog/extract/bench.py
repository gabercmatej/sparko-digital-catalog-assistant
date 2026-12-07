#!/usr/bin/env python3
"""Benchmark extractor output (records.jsonl run dirs) against hand-authored gold.

Usage:
  python scripts/catalog/extract/bench.py --gold src/data/catalog.json \
      --run spar-4926=<runDir> [--run ...] [--split all|tune|check] \
      [--classify classifications.json] [--out report.json] [--disagreements d.jsonl]

Gold key names assumed (src/data/catalog.json): offers[].{id,productId,catalogId,priceCents,
priceKind,regularPriceCents,discountPercent,conditions{spPlusRequired,couponRequired}},
placements[].{offerId,catalogId,pdfPageIndex,bbox{x,y,width,height} normalized},
products[].{id,name,brand,quantity{amount,unit}}.
Python stdlib only.
"""
import argparse
import hashlib
import json
import re
import sys
from collections import Counter, defaultdict

ALLOWED_CATALOGS = ("spar-4826", "spar-4926", "specialitete-2026", "despar-koper-1926")
CLASSES = ("extractor_error", "gold_error", "gold_omission")
PAD = 4.0
IOU_MIN = 0.3


# ---------------------------------------------------------------- helpers
def page_split(catalog_id, page_index):
    h = int(hashlib.sha1(f"{catalog_id}:{page_index}".encode()).hexdigest(), 16)
    return "check" if h % 3 == 0 else "tune"


def fmt(n, d):
    return f"{n}/{d} ({(100.0 * n / d):.1f}%)" if d else f"{n}/{d} (n/a)"


def ratio(n, d):
    return {"n": n, "d": d, "pct": round(100.0 * n / d, 2) if d else None, "text": fmt(n, d)}


def iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def center(b):
    return ((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0)


def dist(p, q):
    return ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5


def tokens(s):
    return set(re.findall(r"\w+", (s or "").lower()))


def fuzzy_text(a, b):
    ta, tb = tokens(a), tokens(b)
    if not ta or not tb:
        return False
    if ta <= tb or tb <= ta:
        return True
    return len(ta & tb) / len(ta | tb) >= 0.5


_UNIT = {"g": ("g", 1.0), "kg": ("g", 1000.0), "ml": ("ml", 1.0), "l": ("ml", 1000.0),
         "dl": ("ml", 100.0), "cl": ("ml", 10.0), "kos": ("kos", 1.0)}


def norm_pack(q, u):
    if q is None or u is None:
        return None
    base = _UNIT.get(str(u).lower())
    if not base:
        return (str(u).lower(), float(q))
    return (base[0], round(float(q) * base[1], 6))


def fval(rec, name):
    f = (rec.get("fields") or {}).get(name)
    return f.get("value") if isinstance(f, dict) else None


def price_bbox(rec):
    f = (rec.get("fields") or {}).get("priceCents")
    if isinstance(f, dict):
        ev = f.get("evidence") or []
        if ev and ev[0].get("bbox"):
            return ev[0]["bbox"]
    return None


# ---------------------------------------------------------------- loading
def load_gold(path, catalog_ids):
    with open(path, encoding="utf-8") as fh:
        d = json.load(fh)
    products = {p["id"]: p for p in d["products"]}
    offers = {o["id"]: o for o in d["offers"] if o.get("catalogId") in catalog_ids}
    first_pl = {}
    for pl in sorted(d["placements"], key=lambda p: (p.get("pdfPageIndex", 0), p["id"])):
        if pl.get("offerId") in offers and pl["offerId"] not in first_pl:
            first_pl[pl["offerId"]] = pl
    items = []
    for oid in sorted(offers):
        pl = first_pl.get(oid)
        if not pl:
            continue
        o = offers[oid]
        items.append({"offer": o, "product": products.get(o.get("productId")) or {}, "placement": pl,
                      "catalogId": o["catalogId"], "page": pl["pdfPageIndex"]})
    return items


def load_run(run_dir):
    import os
    recs = []
    with open(os.path.join(run_dir, "records.jsonl"), encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                recs.append(json.loads(line))
    return recs


# ---------------------------------------------------------------- matching
def match_page(gold_items, records, page_size):
    """Return list of (gold, record, tier) one-to-one. tier 2 = price center inside, 1 = IoU."""
    W, H = (page_size["width"], page_size["height"]) if isinstance(page_size, dict) else page_size
    cands = []
    for gi, g in enumerate(gold_items):
        b = g["placement"]["bbox"]
        gb = [b["x"] * W, b["y"] * H, (b["x"] + b["width"]) * W, (b["y"] + b["height"]) * H]
        gbp = [gb[0] - PAD, gb[1] - PAD, gb[2] + PAD, gb[3] + PAD]
        gc = center(gb)
        for ri, r in enumerate(records):
            rc_box = price_bbox(r)
            gbox = (r.get("source") or {}).get("groupBbox")
            if rc_box:
                pc = center(rc_box)
                if gbp[0] <= pc[0] <= gbp[2] and gbp[1] <= pc[1] <= gbp[3]:
                    cands.append((-2, dist(pc, gc), 0.0, g["offer"]["id"], r["source"].get("groupId", ""), gi, ri))
                    continue
            if gbox:
                v = iou(gb, gbox)
                if v >= IOU_MIN:
                    cands.append((-1, dist(center(gbox), gc), -v, g["offer"]["id"], r["source"].get("groupId", ""), gi, ri))
    # tier 2 first; tier 1 ordered by higher iou, then distance
    cands.sort(key=lambda c: (c[0], c[2], c[1], c[3], c[4]))
    ug, ur, out = set(), set(), []
    for c in cands:
        if c[5] in ug or c[6] in ur:
            continue
        ug.add(c[5])
        ur.add(c[6])
        out.append((gold_items[c[5]], records[c[6]], -c[0]))
    return out


# ---------------------------------------------------------------- field comparison
def gold_loyalty(offer):
    cond = offer.get("conditions") or {}
    if offer.get("priceKind") == "loyalty_price" or cond.get("spPlusRequired"):
        return "spar_plus"
    if cond.get("couponRequired"):
        return "coupon"
    return "none"


def compare_fields(g, rec):
    """Return {field: (status, goldVal, recVal)}; status in ok|wrong|miss|extra|skip."""
    o, p = g["offer"], g["product"]
    res = {}
    gp, rp = o.get("priceCents"), fval(rec, "priceCents")
    res["priceCents"] = ("ok" if gp == rp else "wrong", gp, rp)
    gr, rr = o.get("regularPriceCents"), fval(rec, "regularPriceCents")
    if gr is not None:
        res["regularPriceCents"] = ("ok" if rr == gr else ("miss" if rr is None else "wrong"), gr, rr)
    elif rr is not None:
        res["regularPriceCents"] = ("extra", gr, rr)
    else:
        res["regularPriceCents"] = ("skip", gr, rr)
    gd, rd = o.get("discountPercent"), fval(rec, "discountPercent")
    res["discountPercent"] = ("skip", gd, rd) if gd is None or rd is None else ("ok" if gd == rd else "wrong", gd, rd)
    gl, rl = gold_loyalty(o), fval(rec, "loyaltyRequired")
    res["loyaltyRequired"] = ("ok" if gl == (rl or "none") else "wrong", gl, rl)
    gn, rn = p.get("name"), fval(rec, "name")
    res["name"] = ("skip", gn, rn) if not gn else ("ok" if fuzzy_text(gn, rn) else "wrong", gn, rn)
    gb, rb = p.get("brand"), fval(rec, "brand")
    res["brand"] = ("skip", gb, rb) if not gb or not rb else ("ok" if fuzzy_text(gb, rb) else "wrong", gb, rb)
    q = p.get("quantity") or {}
    gpk = norm_pack(q.get("amount"), q.get("unit"))
    rpk = norm_pack(fval(rec, "packQuantity"), fval(rec, "packUnit"))
    cnt = fval(rec, "packCount")
    if rpk and gpk and cnt and gpk != rpk and gpk == (rpk[0], round(rpk[1] * cnt, 6)):
        rpk = gpk  # gold records the multipack total (e.g. 2 x 140 g = 280 g)
    if gpk is None:
        res["pack"] = ("skip", gpk, rpk)
    else:
        res["pack"] = ("ok" if gpk == rpk else ("miss" if rpk is None else "wrong"), list(gpk), list(rpk) if rpk else None)
    gv = o.get("validity") or {}
    for f, gk in (("validFrom", "from"), ("validTo", "to")):
        gval, rval = gv.get(gk), fval(rec, f)
        res[f] = ("skip", gval, rval) if not gval else ("ok" if gval == rval else ("miss" if rval is None else "wrong"), gval, rval)
    return res


FIELDS = ("priceCents", "regularPriceCents", "discountPercent", "loyaltyRequired", "name", "brand", "pack",
          "validFrom", "validTo")
# A verified record is "all critical correct" when price, loyalty and both validity dates
# match gold and regular price / discount / name are not contradicted (skip = gold or
# record silent, miss = record silent: neither is a wrong value).
CRITICAL = {"priceCents": ("ok",), "loyaltyRequired": ("ok",), "validFrom": ("ok",), "validTo": ("ok",),
            "regularPriceCents": ("ok", "skip", "miss"), "discountPercent": ("ok", "skip"),
            "name": ("ok", "skip")}


def all_critical_ok(cmp):
    return all(cmp[f][0] in ok for f, ok in CRITICAL.items())


# ---------------------------------------------------------------- evaluation
def evaluate(gold_items, runs):
    """runs: {catalogId: records}. Returns (matches, missed, unmatched_records, rejected_matches)."""
    by_page_gold = defaultdict(list)
    for g in gold_items:
        if g["catalogId"] in runs:
            by_page_gold[(g["catalogId"], g["page"])].append(g)
    by_page_rec = defaultdict(list)
    for cid, recs in runs.items():
        for r in recs:
            by_page_rec[(cid, r["source"]["pdfPageIndex"])].append(r)
    entries = []  # per gold: dict
    unmatched = []
    rejected_matches = []
    for key in sorted(set(by_page_gold) | set(by_page_rec)):
        cid, page = key
        gl = sorted(by_page_gold.get(key, []), key=lambda g: g["offer"]["id"])
        recs = by_page_rec.get(key, [])
        size = next(((r["source"]["pageSize"]) for r in recs if (r.get("source") or {}).get("pageSize")), None)
        cand = [r for r in recs if r.get("kind") != "non_offer" and r.get("state") != "rejected"]
        cand_ids = {id(r) for r in cand}
        other = [r for r in recs if id(r) not in cand_ids]
        m = match_page(gl, cand, size) if size and gl else []
        matched_g = {id(g) for g, _, _ in m}
        matched_r = {id(r) for _, r, _ in m}
        for g, r, tier in m:
            entries.append({"gold": g, "rec": r, "tier": tier, "catalogId": cid, "page": page})
        rest = [g for g in gl if id(g) not in matched_g]
        m2 = match_page(rest, other, size) if size and rest and other else []
        matched_g2 = {id(g) for g, _, _ in m2}
        for g, r, tier in m2:
            rejected_matches.append({"gold": g, "rec": r, "catalogId": cid, "page": page})
        for g in rest:
            if True:
                entries.append({"gold": g, "rec": None, "tier": 0, "catalogId": cid, "page": page})
        for r in cand:
            if id(r) not in matched_r:
                unmatched.append({"rec": r, "catalogId": cid, "page": page})
    return entries, unmatched, rejected_matches


def metrics_for(entries, unmatched, rejected_matches, split):
    def sel(x):
        return split == "all" or page_split(x["catalogId"], x["page"]) == split
    E = [e for e in entries if sel(e)]
    U = [u for u in unmatched if sel(u)]
    RM = [x for x in rejected_matches if sel(x)]
    total = len(E)
    matched = [e for e in E if e["rec"] is not None]
    mver = [e for e in matched if e["rec"]["state"] == "verified"]
    mnr = [e for e in matched if e["rec"]["state"] == "needs_review"]
    acc = {f: [0, 0] for f in FIELDS}
    extra = Counter()
    miss = Counter()
    wrong_prices = []
    crit_ok = 0
    for e in mver:
        cmp = compare_fields(e["gold"], e["rec"])
        e["cmp"] = cmp
        for f, (st, gv, rv) in cmp.items():
            if st == "skip":
                continue
            acc[f][1] += 1
            if st == "ok":
                acc[f][0] += 1
            elif st == "miss":
                miss[f] += 1
            elif st == "extra":
                extra[f] += 1
        crit_ok += all_critical_ok(cmp)
        if cmp["priceCents"][0] != "ok" or cmp["regularPriceCents"][0] == "wrong":
            wrong_prices.append(e)
    reasons = Counter(e["rec"].get("stateReason") or "" for e in mnr)
    uv = [u for u in U if u["rec"]["state"] == "verified"]
    unr = [u for u in U if u["rec"]["state"] == "needs_review"]
    return {
        "goldOffers": total,
        "recall": ratio(len(mver) + len(mnr), total),
        "autoVerifiedShare": ratio(len(mver), total),
        "fieldAccuracyAmongVerified": {f: ratio(*acc[f]) for f in FIELDS},
        "allCriticalCorrectAmongVerified": ratio(crit_ok, len(mver)),
        "fieldPrecisionAmongVerified": {f: ratio(acc[f][0], acc[f][1] - miss[f]) for f in FIELDS},
        "fieldMiss": dict(sorted(miss.items())),
        "fieldExtra": dict(sorted(extra.items())),
        "wrongPricesAmongVerified": {"count": len(wrong_prices), "target": 0,
                                     "items": [wrong_price_item(e) for e in wrong_prices]},
        "verifiedWithoutGold": {"count": len(uv), "items": [rec_item(u) for u in uv]},
        "needsReviewWithoutGold": {"count": len(unr), "items": [rec_item(u) for u in unr]},
        "matchedToRejected": {"count": len(RM), "items": sorted(
            f"{x['catalogId']}:{x['page']}:{x['gold']['offer']['id']}" for x in RM)},
        "needsReviewReasons": dict(sorted(reasons.items())),
        "matchTiers": {"priceCenter": sum(1 for e in matched if e["tier"] == 2),
                       "iou": sum(1 for e in matched if e["tier"] == 1)},
    }


def wrong_price_item(e):
    o = e["gold"]["offer"]
    r = e["rec"]
    return {"key": f"{e['catalogId']}:{e['page']}:{o['id']}", "groupId": r["source"].get("groupId"),
            "goldPriceCents": o.get("priceCents"), "recordPriceCents": fval(r, "priceCents"),
            "goldRegularPriceCents": o.get("regularPriceCents"),
            "recordRegularPriceCents": fval(r, "regularPriceCents")}


def rec_item(u):
    r = u["rec"]
    return {"key": f"{u['catalogId']}:{u['page']}:{r['source'].get('groupId')}", "kind": r.get("kind"),
            "name": fval(r, "name"), "priceCents": fval(r, "priceCents"), "stateReason": r.get("stateReason")}


# ---------------------------------------------------------------- disagreements
def build_disagreements(entries, unmatched, classifications):
    out = []
    for e in entries:
        o = e["gold"]["offer"]
        base = {"catalogId": e["catalogId"], "pdfPageIndex": e["page"],
                "split": page_split(e["catalogId"], e["page"])}
        if e["rec"] is None:
            out.append(dict(base, key=f"{e['catalogId']}:{e['page']}:{o['id']}:missed", field="missed",
                            goldOfferId=o["id"], goldName=e["gold"]["product"].get("name"),
                            goldPriceCents=o.get("priceCents")))
        elif e["rec"]["state"] == "verified":
            cmp = e.get("cmp") or compare_fields(e["gold"], e["rec"])
            for f, (st, gv, rv) in cmp.items():
                if st in ("wrong", "miss", "extra"):
                    out.append(dict(base, key=f"{e['catalogId']}:{e['page']}:{o['id']}:{f}", field=f,
                                    status=st, goldOfferId=o["id"], groupId=e["rec"]["source"].get("groupId"),
                                    gold=gv, record=rv))
    for u in unmatched:
        r = u["rec"]
        if r["state"] == "verified":
            gid = r["source"].get("groupId")
            out.append({"catalogId": u["catalogId"], "pdfPageIndex": u["page"],
                        "split": page_split(u["catalogId"], u["page"]),
                        "key": f"{u['catalogId']}:{u['page']}:{gid}:unmatched_verified",
                        "field": "unmatched_verified", "groupId": gid, "name": fval(r, "name"),
                        "priceCents": fval(r, "priceCents")})
    out.sort(key=lambda d: d["key"])
    for d in out:
        c = (classifications or {}).get(d["key"])
        if c and c.get("class") in CLASSES:
            d["class"] = c["class"]
            d["note"] = c.get("note")
        else:
            d["class"] = "unclassified"
    return out


def class_counts(dis, split):
    c = Counter(d["class"] for d in dis if split == "all" or d["split"] == split)
    return {k: c.get(k, 0) for k in (*CLASSES, "unclassified")}


# ---------------------------------------------------------------- main
def run_bench(gold_path, run_map, classifications=None, split="all"):
    gold_items = load_gold(gold_path, set(run_map))
    runs = {cid: load_run(d) for cid, d in run_map.items()}
    entries, unmatched, rejected = evaluate(gold_items, runs)
    report = {"catalogs": sorted(run_map), "splitRequested": split, "splits": {}}
    dis = None
    for s in ("tune", "check", "all"):
        report["splits"][s] = metrics_for(entries, unmatched, rejected, s)
    dis = build_disagreements(entries, unmatched, classifications)
    for s in ("tune", "check", "all"):
        report["splits"][s]["disagreementsByClass"] = class_counts(dis, s)
    return report, dis


def print_summary(report, split):
    names = ("tune", "check", "all") if split == "all" else (split,)
    print(f"Catalogs: {', '.join(report['catalogs'])}")
    rows = [("metric",) + names]

    def add(label, fn):
        rows.append((label,) + tuple(fn(report["splits"][s]) for s in names))
    add("gold offers", lambda m: str(m["goldOffers"]))
    add("recall", lambda m: m["recall"]["text"])
    add("auto-verified share", lambda m: m["autoVerifiedShare"]["text"])
    for f in FIELDS:
        add(f"acc {f}", lambda m, f=f: m["fieldAccuracyAmongVerified"][f]["text"])
    add("all critical correct", lambda m: m["allCriticalCorrectAmongVerified"]["text"])
    add("WRONG PRICES verified (0)", lambda m: str(m["wrongPricesAmongVerified"]["count"]))
    add("verified w/o gold", lambda m: str(m["verifiedWithoutGold"]["count"]))
    add("needs_review w/o gold", lambda m: str(m["needsReviewWithoutGold"]["count"]))
    add("matched to rejected", lambda m: str(m["matchedToRejected"]["count"]))
    for c in (*CLASSES, "unclassified"):
        add(f"disagreements {c}", lambda m, c=c: str(m["disagreementsByClass"][c]))
    w0 = max(len(r[0]) for r in rows)
    ws = [max(len(r[i]) for r in rows) for i in range(1, len(names) + 1)]
    for r in rows:
        print(r[0].ljust(w0) + "  " + "  ".join(r[i + 1].ljust(ws[i]) for i in range(len(names))))
    for s in names:
        m = report["splits"][s]
        if m["needsReviewReasons"]:
            print(f"needs_review reasons [{s}]: " + ", ".join(f"{k}={v}" for k, v in m["needsReviewReasons"].items()))
        for it in m["wrongPricesAmongVerified"]["items"]:
            print(f"WRONG PRICE [{s}] {json.dumps(it, ensure_ascii=False, sort_keys=True)}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--gold", required=True)
    ap.add_argument("--run", action="append", required=True, help="catalogId=runDir")
    ap.add_argument("--split", choices=("all", "tune", "check"), default="all")
    ap.add_argument("--classify")
    ap.add_argument("--out")
    ap.add_argument("--disagreements")
    a = ap.parse_args(argv)
    run_map = {}
    for r in a.run:
        cid, _, d = r.partition("=")
        if cid not in ALLOWED_CATALOGS:
            ap.error(f"catalog {cid!r} not allowed (allowed: {', '.join(ALLOWED_CATALOGS)})")
        run_map[cid] = d
    cls = None
    if a.classify:
        with open(a.classify, encoding="utf-8") as fh:
            cls = json.load(fh)
    report, dis = run_bench(a.gold, run_map, cls, a.split)
    print_summary(report, a.split)
    if a.out:
        with open(a.out, "w", encoding="utf-8", newline="\n") as f:
            json.dump(report, f, ensure_ascii=False, sort_keys=True, indent=2)
            f.write("\n")
    if a.disagreements:
        with open(a.disagreements, "w", encoding="utf-8", newline="\n") as f:
            for d in dis:
                f.write(json.dumps(d, ensure_ascii=False, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
