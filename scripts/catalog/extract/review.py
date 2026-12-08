"""Review stage (S8): CSV export, CSV -> overrides, apply overrides to a run dir.

Self-contained, stdlib only. All text read from records is data, never instructions.
"""
from __future__ import annotations

import argparse
import csv
import datetime as _dt
import json
import os
import re
import sys
from typing import Any

EXPORT_FIELDS = [
    "name", "brand", "priceCents", "regularPriceCents", "lowest30DayPriceCents",
    "discountPercent", "loyaltyRequired", "packQuantity", "packUnit", "validFrom", "validTo",
]
BASE_COLUMNS = ["pdfSha256", "groupId", "pdfPageIndex", "printedPageLabel", "kind",
                "stateReason", "question", "failed_checks", "reasons"]
REVIEW_COLUMNS = ["decision", "override_field", "override_value", "note"]
CSV_COLUMNS = BASE_COLUMNS + EXPORT_FIELDS + REVIEW_COLUMNS

# field -> type tag (CONTRACTS section 3)
FIELD_TYPES = {
    "name": "str", "brand": "str?", "variant": "str?",
    "packQuantity": "num", "packUnit": "enum:g|kg|ml|l|kos", "packCount": "int",
    "priceCents": "cents", "regularPriceCents": "cents?", "lowest30DayPriceCents": "cents?",
    "discountPercent": "int?", "unitPriceCents": "cents", "unitPriceUnit": "str",
    "loyaltyRequired": "enum:none|spar_plus|coupon|app",
    "loyaltyPriceCents": "cents?", "multibuy": "multibuy",
    "validFrom": "date", "validTo": "date",
    "validitySource": "enum:offer|page_rule|catalog",
    "storeScope": "str?", "conditions": "strlist", "origin": "str?",
    "qualityMarks": "strlist", "category": "str?",
}
STATES = ("verified", "rejected")

# M2: a spreadsheet must never evaluate an exported cell. Cells starting with one of these
# characters are written with a leading apostrophe; the apostrophe is removed on import.
_FORMULA_START = ("=", "+", "-", "@", "\t", "\r")

# checks whose failure a `verified` decision cannot override: they say the printed values
# contradict each other or are missing. Judgement checks (association, loyalty, quantity
# condition, from-price, ...) are what a reviewer decides and may be overridden.
HARD_CHECKS = (
    "is_offer", "price_positive", "price_present", "name_present", "regular_above_price",
    "discount_arithmetic", "discount_range", "lowest30_le_regular", "validity_order",
    "validity_present", "evidence_present", "promo_value_present", "unit_price_consistent",
)


# ---------------------------------------------------------------- io helpers
def _dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _read_jsonl(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    out = []
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError as e:
                raise ValueError(f"{path}:{n}: invalid JSON: {e}") from e
    return out


def _atomic_write(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, path)


def _write_jsonl(path: str, rows: list[dict]) -> None:
    _atomic_write(path, "".join(_dumps(r) + "\n" for r in rows))


def _rec_key(r: dict) -> tuple:
    s = r.get("source") or {}
    return (s.get("pdfPageIndex", 0), s.get("groupId", ""))


# ---------------------------------------------------------------- values
_PRICE_RE = re.compile(r"^\s*(\d+)[.,](\d{1,2})\s*(?:€|eur|EUR)?\s*$")


def _is_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def parse_cents(raw: Any) -> int:
    """int cents, or Slovenian/decimal price string ('1,99' -> 199); plain digits = cents."""
    if _is_int(raw):
        return raw
    if isinstance(raw, str):
        s = raw.strip()
        if re.fullmatch(r"\d+", s):
            return int(s)
        m = _PRICE_RE.match(s)
        if m:
            frac = m.group(2).ljust(2, "0")
            return int(m.group(1)) * 100 + int(frac)
    raise ValueError(f"not a price: {raw!r}")


def validate_value(field: str, value: Any) -> Any:
    """Validate an already-typed value; return it (normalised) or raise ValueError."""
    t = FIELD_TYPES.get(field)
    if t is None:
        raise ValueError(f"unknown field {field!r}")
    nullable = t.endswith("?")
    t = t.rstrip("?")
    if value is None:
        if nullable:
            return None
        raise ValueError(f"{field}: null not allowed")
    if t == "str":
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{field}: expected non-empty string")
        return value
    if t == "cents":
        if not _is_int(value) or value < 0:
            raise ValueError(f"{field}: expected non-negative int cents")
        return value
    if t == "int":
        if not _is_int(value) or value < 0:
            raise ValueError(f"{field}: expected non-negative int")
        return value
    if t == "num":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            raise ValueError(f"{field}: expected positive number")
        return value
    if t.startswith("enum:"):
        if value not in t[5:].split("|"):
            raise ValueError(f"{field}: {value!r} not in {t[5:]}")
        return value
    if t == "date":
        if not isinstance(value, str):
            raise ValueError(f"{field}: expected ISO date")
        try:
            _dt.date.fromisoformat(value)
        except ValueError:
            raise ValueError(f"{field}: invalid ISO date {value!r}") from None
        return value
    if t == "strlist":
        if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
            raise ValueError(f"{field}: expected list of strings")
        return value
    if t == "multibuy":
        ok = isinstance(value, dict) and (
            (set(value) == {"buy", "pay"} and all(_is_int(v) for v in value.values()))
            or (set(value) == {"quantity", "totalCents"} and all(_is_int(v) for v in value.values())))
        if not ok:
            raise ValueError(f"{field}: expected {{buy,pay}} or {{quantity,totalCents}}")
        return value
    raise ValueError(f"{field}: unsupported type")


def parse_raw(field: str, raw: str) -> Any:
    """Parse a CSV cell into a typed value for `field`."""
    t = FIELD_TYPES.get(field)
    if t is None:
        raise ValueError(f"unknown field {field!r}")
    s = raw.strip()
    if s == "":
        return validate_value(field, None)
    base = t.rstrip("?")
    if base == "cents":
        return validate_value(field, parse_cents(s))
    if base == "int":
        m = re.fullmatch(r"(\d+)\s*%?", s)
        if not m:
            raise ValueError(f"{field}: not an integer: {raw!r}")
        return validate_value(field, int(m.group(1)))
    if base == "num":
        try:
            v = float(s.replace(",", "."))
        except ValueError:
            raise ValueError(f"{field}: not a number: {raw!r}") from None
        return validate_value(field, int(v) if v == int(v) else v)
    if base in ("strlist", "multibuy"):
        try:
            return validate_value(field, json.loads(s))
        except json.JSONDecodeError:
            raise ValueError(f"{field}: expected JSON: {raw!r}") from None
    return validate_value(field, s)


# ---------------------------------------------------------------- export
def _failed_rules(rec: dict) -> list[str]:
    return [c.get("rule", "") for c in rec.get("checks") or [] if not c.get("pass", True)]


def review_reasons(rec: dict) -> list[str]:
    """Every specific reason a tile is not verified (1.4.0): each failed check with its
    detail, then each flag whose detail is not already given by a check. Never empty for
    a record that is not verified."""
    out: list[str] = []

    def add(s: str) -> None:
        if s and s not in out:
            out.append(s)
    for c in rec.get("checks") or []:
        if not c.get("pass", True):
            add(str(c.get("rule", "")) + (f": {c['detail']}" if c.get("detail") else ""))
    for fl in rec.get("flags") or []:
        rule, _, detail = str(fl).partition(":")
        if detail and any(detail in r for r in out):
            continue
        add(rule + (f": {detail}" if detail else ""))
    if not out and rec.get("state") != "verified":
        add(str(rec.get("stateReason") or "needs_review"))
    return out


def _question(rec: dict, queued: dict | None) -> str:
    if queued and queued.get("question"):
        return str(queued["question"])
    parts = [f"Why: {rec.get('stateReason') or 'needs_review'}"]
    failed = _failed_rules(rec)
    if failed:
        parts.append("failed checks: " + ", ".join(failed))
    return "; ".join(parts)


def _neutral(v: Any) -> str:
    s = "" if v is None else str(v)
    return "'" + s if s.startswith(_FORMULA_START) else s


def _unneutral(s: str | None) -> str:
    s = s or ""
    return s[1:] if s.startswith("'") and s[1:].startswith(_FORMULA_START) else s


def _now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat()


def _check_at(at: Any) -> str:
    """`at` must be an ISO date or date-time; returns it unchanged."""
    if not isinstance(at, str) or not at.strip():
        raise ValueError("missing 'at'")
    try:
        _dt.datetime.fromisoformat(at.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(f"'at' is not an ISO date/time: {at!r}") from None
    return at


def _cell(rec: dict, field: str) -> str:
    f = (rec.get("fields") or {}).get(field)
    if not isinstance(f, dict) or f.get("value") is None:
        return ""
    v = f["value"]
    return v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, sort_keys=True)


def export_csv(run_dir: str, csv_path: str) -> int:
    records = _read_jsonl(os.path.join(run_dir, "records.jsonl"))
    queue = {(q.get("source", {}).get("pdfSha256"), q.get("source", {}).get("groupId")): q
             for q in _read_jsonl(os.path.join(run_dir, "review", "queue.jsonl"))}
    rows = sorted((r for r in records if r.get("state") == "needs_review"), key=_rec_key)
    os.makedirs(os.path.dirname(os.path.abspath(csv_path)), exist_ok=True)
    tmp = csv_path + ".tmp"
    with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(CSV_COLUMNS)
        for r in rows:
            s = r.get("source") or {}
            q = queue.get((s.get("pdfSha256"), s.get("groupId")))
            w.writerow([_neutral(c) for c in (
                s.get("pdfSha256", ""), s.get("groupId", ""), s.get("pdfPageIndex", ""),
                s.get("printedPageLabel") or "", r.get("kind", ""), r.get("stateReason") or "",
                _question(r, q), ";".join(_failed_rules(r)), " | ".join(review_reasons(r)),
                *[_cell(r, fn) for fn in EXPORT_FIELDS], "", "", "", "",
            )])
    os.replace(tmp, csv_path)
    return len(rows)


# H5: price-like text = a digit next to a decimal comma/point or a euro sign, or a euro sign
_PRICE_LIKE_RE = re.compile(r"\d\s*[,.]\s*(?:\d{2}|-)|\d\s*(?:€|eur\b)|€", re.I)


def _record_text(rec: dict) -> list[str]:
    texts = list(rec.get("groupText") or [])
    for f in (rec.get("fields") or {}).values():
        if isinstance(f, dict):
            texts += [str(e.get("text") or "") for e in f.get("evidence") or [] if isinstance(e, dict)]
    return [t for t in texts if t]


def _rejected_question(rec: dict) -> str:
    reason = rec.get("stateReason") or "rejected"
    if reason == "non_offer":
        txt = " / ".join(_record_text(rec))[:160]
        pl = any(_PRICE_LIKE_RE.search(t) for t in _record_text(rec))
        return ("Rejected as page text (no price found)" + (", but it contains price-like text" if pl else "")
                + f": '{txt}'. If it is an offer, report the missed offer (page text cannot be "
                "verified in this sheet; the is_offer check refuses it).")
    if reason == "duplicate":
        dup = next((c.get("detail") for c in rec.get("checks") or [] if c.get("rule") == "not_duplicate"), "")
        return f"Rejected as a duplicate of {dup}. If it is a different offer, report it as missed."
    return (f"Rejected ({reason}): " + "; ".join(review_reasons(rec))
            + ". To keep it, correct the values (override_field/override_value) and set decision=verified.")


def export_rejected_csv(run_dir: str, csv_path: str) -> int:
    """H5: nothing is dropped without a reviewer seeing it. Every rejected record (page text,
    duplicates, inconsistent values) plus every price-like token the page reconciliation
    could not attach to any record. Rejected rows whose text is price-like come first.
    Unattached-token rows have an empty groupId: they cannot be decided here, a missed
    offer is reported instead. Same columns as the review sheet."""
    records = _read_jsonl(os.path.join(run_dir, "records.jsonl"))
    rej = [r for r in records if r.get("state") == "rejected"]
    rej.sort(key=lambda r: (not any(_PRICE_LIKE_RE.search(t) for t in _record_text(r)), _rec_key(r)))
    stray: list[tuple] = []
    run_path = os.path.join(run_dir, "run.json")
    if os.path.exists(run_path):
        with open(run_path, encoding="utf-8") as f:
            run = json.load(f)
        per = ((run.get("reconciliation") or {}).get("perPage") or {})
        for pi in sorted(per, key=lambda k: int(k)):
            for u in per[pi].get("unaccounted") or []:
                stray.append((int(pi), str(u.get("text", "")), u.get("bbox")))
    sha = ""
    if records:
        sha = (records[0].get("source") or {}).get("pdfSha256", "")
    os.makedirs(os.path.dirname(os.path.abspath(csv_path)), exist_ok=True)
    tmp = csv_path + ".tmp"
    with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(CSV_COLUMNS)
        for r in rej:
            s = r.get("source") or {}
            w.writerow([_neutral(c) for c in (
                s.get("pdfSha256", ""), s.get("groupId", ""), s.get("pdfPageIndex", ""),
                s.get("printedPageLabel") or "", r.get("kind", ""), r.get("stateReason") or "",
                _rejected_question(r), ";".join(_failed_rules(r)), " | ".join(review_reasons(r)),
                *[_cell(r, fn) for fn in EXPORT_FIELDS], "", "", "", "",
            )])
        for pi, text, bbox in stray:
            q = (f"Price-like text '{text}' at {bbox} on page {pi + 1} is not attached to any record. "
                 "If it belongs to an offer, report the missed offer (it cannot be decided in this sheet).")
            w.writerow([_neutral(c) for c in (
                sha, "", pi, "", "unattached_price_text", "unaccounted_price_like_text", q, "", "",
                *["" for _ in EXPORT_FIELDS], "", "", "", "",
            )])
    os.replace(tmp, csv_path)
    return len(rej) + len(stray)


# ---------------------------------------------------------------- csv -> overrides
def csv_to_overrides(csv_path: str, by: str, at: str | None = None) -> list[dict]:
    if not by or not str(by).strip():
        raise ValueError("--by <name> is required")
    at = _check_at(at) if at else _now_iso()
    out: list[dict] = []
    seen: dict[tuple, int] = {}
    with open(csv_path, encoding="utf-8-sig", newline="") as f:
        for n, raw_row in enumerate(csv.DictReader(f), 2):
            row = {k: _unneutral(v) for k, v in raw_row.items() if k is not None}
            decision = (row.get("decision") or "").strip().lower()
            field = (row.get("override_field") or "").strip()
            note = (row.get("note") or "").strip() or None
            if decision in ("", "blank") and not field:
                continue
            if not (row.get("groupId") or "").strip():
                raise ValueError(f"row {n}: no groupId (an unattached price-like text row cannot be "
                                 "decided here; report the missed offer)")
            base = {"pdfSha256": row.get("pdfSha256", ""), "groupId": row.get("groupId", ""),
                    "by": by, "at": at, "note": note}
            new = []
            if field:
                if field == "state":
                    raise ValueError(f"row {n}: use the decision column to set state")
                try:
                    value = parse_raw(field, row.get("override_value") or "")
                except ValueError as e:
                    raise ValueError(f"row {n}: {e}") from None
                new.append({**base, "field": field, "value": value})
            if decision not in ("", "blank"):
                if decision not in STATES:
                    raise ValueError(f"row {n}: decision must be verified|rejected|blank, got {decision!r}")
                new.append({**base, "field": "state", "value": decision})
            for o in new:
                k = _okey(o)
                if k in seen:
                    raise ValueError(f"row {n}: duplicate decision for {k[1]} {k[2]} (also row {seen[k]})")
                seen[k] = n
            out.extend(new)
    return out


# ---------------------------------------------------------------- apply
def _validate_override(o: Any, groups: dict[str, str]) -> str | None:
    if not isinstance(o, dict):
        return "not an object"
    gid, sha, field = o.get("groupId"), o.get("pdfSha256"), o.get("field")
    if gid not in groups:
        return f"unknown groupId {gid!r}"
    if groups[gid] != sha:
        return f"pdfSha256 mismatch for {gid}"
    if "value" not in o:
        return "missing value"
    try:
        if field == "state":
            if o["value"] not in STATES:
                raise ValueError(f"state must be one of {STATES}")
        elif field in FIELD_TYPES:
            validate_value(field, o["value"])
        else:
            raise ValueError(f"unknown field {field!r}")
    except ValueError as e:
        return str(e)
    return None


def _okey(o: dict) -> tuple:
    return (o["pdfSha256"], o["groupId"], o["field"])


# M1 (1.4.0): a decision carries an anchor, the tile's page and box when it was made. A
# re-run may number tiles differently (segmentation changes, new version): the decision
# follows its tile by box overlap, never by groupId alone, and a decision whose tile is
# gone is reported in run.json as orphaned. overrides.jsonl itself is never rewritten by
# a run, so no decision is lost.
ANCHOR_MIN_IOU = 0.8


def _anchor(rec: dict) -> dict | None:
    s = rec.get("source") or {}
    b = s.get("groupBbox")
    if not b or len(b) != 4:
        return None
    return {"pdfPageIndex": s.get("pdfPageIndex"), "groupBbox": [round(float(v), 1) for v in b]}


def _iou(a: list, b: list) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def _locate(o: dict, by_gid: dict[str, dict]) -> tuple[str | None, str]:
    """(target groupId or None, how): 'same' | 'relocated' | 'unanchored' | why orphaned."""
    gid, anc = o.get("groupId"), o.get("anchor")
    if not isinstance(anc, dict) or not isinstance(anc.get("groupBbox"), list) or len(anc["groupBbox"]) != 4:
        return (gid, "unanchored") if gid in by_gid else (None, f"unknown groupId {gid!r} and no anchor")
    page, box = anc.get("pdfPageIndex"), anc["groupBbox"]

    def score(r: dict) -> float:
        s = r.get("source") or {}
        if s.get("pdfPageIndex") != page or s.get("pdfSha256") != o.get("pdfSha256") or not s.get("groupBbox"):
            return 0.0
        return _iou(box, s["groupBbox"])
    if gid in by_gid and score(by_gid[gid]) >= ANCHOR_MIN_IOU:
        return gid, "same"
    cands = sorted(((score(r), g) for g, r in by_gid.items()), key=lambda t: (-t[0], t[1]))
    if cands and cands[0][0] >= ANCHOR_MIN_IOU and (len(cands) < 2 or cands[1][0] < ANCHOR_MIN_IOU):
        return cands[0][1], "relocated"
    if cands and len(cands) > 1 and cands[1][0] >= ANCHOR_MIN_IOU:
        return None, "anchor matches several tiles"
    return None, f"no tile on page {page} overlaps the anchor box (IoU >= {ANCHOR_MIN_IOU})"


def resolve_overrides(records: list[dict], lines: list) -> tuple[dict[str, list[dict]], dict]:
    """Map reviewer decisions onto the records of this run. Returns (per groupId the
    overrides to apply, with groupId set to the tile they now belong to; a report with
    applied / relocated / orphaned / invalid / unanchored). Deterministic."""
    by_gid = {r["source"]["groupId"]: r for r in records}
    groups = {g: r["source"].get("pdfSha256") for g, r in by_gid.items()}
    report: dict[str, Any] = {"applied": 0, "relocated": [], "orphaned": [], "invalid": [], "unanchored": 0}
    chosen: dict[tuple, tuple] = {}
    for i, o in enumerate(lines, 1):
        if not isinstance(o, dict):
            report["invalid"].append({"line": i, "error": "not an object"})
            continue
        tgt, how = _locate(o, by_gid)
        if tgt is None:
            report["orphaned"].append({"line": i, "groupId": o.get("groupId"), "field": o.get("field"),
                                       "reason": how})
            continue
        o2 = {**o, "groupId": tgt}
        err = _validate_override(o2, groups)
        if err:
            report["invalid"].append({"line": i, "groupId": o.get("groupId"), "field": o.get("field"),
                                      "error": err})
            continue
        key = (tgt, o2["field"])
        rank = (str(o.get("at") or ""), i)
        prev = chosen.get(key)
        if prev:
            old_rank, old_i, _, _ = prev
            loser = old_i if rank > old_rank else i
            report["orphaned"].append({"line": loser, "groupId": lines[loser - 1].get("groupId"),
                                       "field": o2["field"], "reason": f"superseded by a later decision for {tgt}"})
            if rank <= old_rank:
                continue
        chosen[key] = (rank, i, o2, how)
    per: dict[str, list[dict]] = {}
    for key in sorted(chosen):
        _, i, o2, how = chosen[key]
        per.setdefault(key[0], []).append(o2)
        report["applied"] += 1
        if how == "relocated":
            report["relocated"].append({"line": i, "from": lines[i - 1].get("groupId"), "to": key[0],
                                        "field": key[1]})
        elif how == "unanchored":
            report["unanchored"] += 1
    report["orphaned"].sort(key=lambda e: e["line"])
    return per, report


def _apply_to_record(rec: dict, ovs: list[dict]) -> dict:
    fields = rec.setdefault("fields", {})
    state_ov = None
    for o in ovs:
        if o["field"] == "state":
            state_ov = o
            continue
        fields[o["field"]] = {
            "value": o["value"],
            "evidence": [{"bbox": None, "text": str(o["value"]), "method": "reviewer"}],
            "agreement": "none",
        }
    latest = max(ovs, key=lambda o: (o.get("at") or "", o.get("by") or "", o["field"]))
    rec["review"] = {"by": latest.get("by"), "at": latest.get("at"), "note": latest.get("note")}
    if state_ov:
        rec["state"] = state_ov["value"]
        rec["stateReason"] = "reviewer_" + state_ov["value"]
    return rec


_BASE = {"g": ("g", 1), "kg": ("g", 1000), "ml": ("ml", 1), "l": ("ml", 1000), "kos": ("kos", 1)}
_PER = {"kg": ("g", 1000), "l": ("ml", 1000), "100g": ("g", 100), "100ml": ("ml", 100), "kos": ("kos", 1)}


def _unit_check(fields: dict) -> tuple[bool, str] | None:
    """Same formula and tolerance as parse.py: unit price vs headline price / pack size.
    None when the values needed are absent or do not convert."""
    def v(k):
        return (fields.get(k) or {}).get("value")
    price, unit, per = v("priceCents"), v("unitPriceCents"), v("unitPriceUnit")
    q, u, cnt = v("packQuantity"), v("packUnit"), v("packCount")
    if price is None or unit is None or per not in _PER or u not in _BASE or not q:
        return None
    base, mul = _BASE[u]
    pbase, pmul = _PER[per]
    if base != pbase:
        if pbase == "kos" and cnt:
            exp = price / cnt
        else:
            return None
    else:
        exp = price * pmul / (q * mul * (cnt or 1))
    return abs(unit - exp) <= max(2, 0.015 * exp), f"{unit} vs {round(exp)}"


def _load_validate():
    try:
        from .validate import validate  # type: ignore
        return validate
    except ImportError:
        import importlib.util
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "validate.py")
        spec = importlib.util.spec_from_file_location("_catalog_validate", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)  # type: ignore[union-attr]
        return mod.validate


def _hard_failures(rec: dict) -> list[str]:
    """M2: re-run the deterministic validation on a record a reviewer wants to verify,
    with its fields after the overrides. Judgement flags are the reviewer's to resolve,
    so they are not passed; value-consistency checks must pass."""
    validate = _load_validate()
    fields = rec.get("fields") or {}
    validity = {k: fields[k] for k in ("validFrom", "validTo") if k in fields}
    checks, state, reason = validate(rec.get("kind"), fields, [], validity)
    bad = [f"{c['rule']}" + (f" ({c['detail']})" if c.get("detail") else "")
           for c in checks if not c["pass"] and c["rule"] in HARD_CHECKS]
    if state == "rejected" and reason not in (None, "non_offer") and not bad:
        bad.append(reason)
    u = _unit_check(fields)
    if u and not u[0]:
        bad.append(f"unit_price_consistent ({u[1]})")
    return bad


def _counts(records: list[dict], old: dict) -> dict:
    c = dict(old or {})
    by_state = {"verified": 0, "needs_review": 0, "rejected": 0}
    reasons: dict[str, int] = {}
    for r in records:
        st = r.get("state")
        if st in by_state:
            by_state[st] += 1
        rs = r.get("stateReason")
        if rs:
            reasons[rs] = reasons.get(rs, 0) + 1
    c.update(by_state)
    c["groups"] = len(records)
    c["byStateReason"] = dict(sorted(reasons.items()))
    return c


def apply_overrides(run_dir: str, overrides_path: str, by: str | None = None,
                    at: str | None = None) -> dict:
    """Apply a reviewer file to a run dir. All-or-nothing (M2): if any line is invalid,
    duplicated, or a `verified` decision fails a hard check, nothing is written and the
    errors are returned with applied == 0."""
    rec_path = os.path.join(run_dir, "records.jsonl")
    ov_path = os.path.join(run_dir, "overrides.jsonl")
    records = _read_jsonl(rec_path)
    groups = {r["source"]["groupId"]: r["source"].get("pdfSha256") for r in records}
    by_gid = {r["source"]["groupId"]: r for r in records}
    if not by or not str(by).strip():
        raise ValueError("--by <name> is required")
    at = _check_at(at) if at else _now_iso()

    errors: list[dict] = []
    accepted: list[dict] = []
    line_of: dict[tuple, int] = {}
    for i, o in enumerate(_read_jsonl(overrides_path), 1):
        err = _validate_override(o, groups)
        if not err:
            try:
                o_at = _check_at(o["at"]) if o.get("at") not in (None, "") else at
            except ValueError as e:
                err = str(e)
        if not err and _okey(o) in line_of:
            err = f"duplicate key {o['groupId']} {o['field']} (also line {line_of[_okey(o)]})"
        if err:
            errors.append({"line": i, "error": err, "override": o})
            continue
        line_of[_okey(o)] = i
        rec_o = {k: o.get(k) for k in ("pdfSha256", "groupId", "field", "value", "note")}
        rec_o["by"] = o.get("by") or by
        rec_o["at"] = o_at
        anc = _anchor(by_gid[o["groupId"]])
        if anc:
            rec_o["anchor"] = anc  # M1: the decision follows its tile across re-runs
        accepted.append(rec_o)

    merged = {_okey(o): o for o in _read_jsonl(ov_path)}  # existing (already valid)
    for o in accepted:
        merged[_okey(o)] = o  # last wins
    merged_list = [merged[k] for k in sorted(merged)]

    # earlier decisions may come from a run that numbered tiles differently (M1)
    per_rec, ov_report = resolve_overrides(records, merged_list)
    touched = {o["groupId"] for o in accepted}
    for r in records:
        ovs = per_rec.get(r["source"]["groupId"])
        if ovs:
            _apply_to_record(r, ovs)
            gid = r["source"]["groupId"]
            if r.get("state") == "verified":
                bad = _hard_failures(r)
                if bad and gid in touched:
                    errors.append({"line": line_of.get((r["source"]["pdfSha256"], gid, "state"), 0),
                                   "error": f"{gid}: cannot verify, failed hard checks: " + ", ".join(bad)
                                   + " (supply corrected values in the same file)",
                                   "override": None})
                elif bad:
                    # an earlier decision (possibly relocated) no longer holds: never verified
                    r["state"], r["stateReason"] = "needs_review", "reviewer_decision_fails_checks"
                    c = {"rule": "reviewer_decision_consistent", "pass": False, "detail": ", ".join(bad)}
                    if c not in r.setdefault("checks", []):
                        r["checks"].append(c)
    if errors:
        errors.sort(key=lambda e: e["line"])
        return {"applied": 0, "errors": errors, "overridesTotal": len(_read_jsonl(ov_path)),
                "needs_review": None, "records": len(records)}
    records.sort(key=_rec_key)

    old_queue = {q.get("source", {}).get("groupId"): q
                 for q in _read_jsonl(os.path.join(run_dir, "review", "queue.jsonl"))}
    queue = []
    for r in records:
        if r.get("state") == "needs_review":
            q = dict(r)
            old = old_queue.get(r["source"]["groupId"])
            q["question"] = _question(r, old)
            q["reviewReasons"] = review_reasons(r)
            queue.append(q)

    _write_jsonl(ov_path, merged_list)
    _write_jsonl(rec_path, records)
    _write_jsonl(os.path.join(run_dir, "review", "queue.jsonl"), queue)

    run_path = os.path.join(run_dir, "run.json")
    if os.path.exists(run_path):
        with open(run_path, encoding="utf-8") as f:
            run = json.load(f)
        run["counts"] = _counts(records, run.get("counts"))
        run["overridesApplied"] = ov_report["applied"]
        run["overrides"] = {**ov_report, "demoted": (run.get("overrides") or {}).get("demoted", [])}
        _atomic_write(run_path, json.dumps(run, ensure_ascii=False, sort_keys=True, indent=2) + "\n")

    return {"applied": len(accepted), "errors": errors, "overridesTotal": len(merged_list),
            "needs_review": len(queue), "records": len(records),
            "relocated": len(ov_report["relocated"]), "orphaned": len(ov_report["orphaned"])}


# ---------------------------------------------------------------- CLI
def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="review")
    p.add_argument("dir")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--export", metavar="review.csv")
    g.add_argument("--apply", metavar="overrides.jsonl")
    g.add_argument("--from-csv", metavar="review.csv")
    p.add_argument("--by")
    p.add_argument("--at")
    p.add_argument("--out")
    try:
        a = p.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    if not os.path.isdir(a.dir):
        print(f"error: not a directory: {a.dir}", file=sys.stderr)
        return 2
    try:
        if a.export:
            n = export_csv(a.dir, a.export)
            print(f"exported {n} rows to {a.export}")
            rej_path = os.path.splitext(a.export)[0] + "-rejected.csv"
            m = export_rejected_csv(a.dir, rej_path)
            print(f"exported {m} rejected / unattached rows to {rej_path}")
        elif a.apply:
            if not os.path.isfile(a.apply):
                print(f"error: no such file: {a.apply}", file=sys.stderr)
                return 2
            if not a.by:
                print("error: --apply needs --by <name>", file=sys.stderr)
                return 2
            s = apply_overrides(a.dir, a.apply, a.by, a.at)
            for e in s["errors"]:
                print(f"rejected line {e['line']}: {e['error']}", file=sys.stderr)
            if s["errors"]:
                print("error: nothing applied (all-or-nothing); fix the lines above", file=sys.stderr)
                return 2
            print(json.dumps({k: v for k, v in s.items() if k != "errors"}), file=sys.stdout)
        else:
            if not a.by or not a.out:
                print("error: --from-csv needs --by and --out", file=sys.stderr)
                return 2
            if not os.path.isfile(a.from_csv):
                print(f"error: no such file: {a.from_csv}", file=sys.stderr)
                return 2
            ovs = csv_to_overrides(a.from_csv, a.by, a.at)
            _write_jsonl(a.out, ovs)
            print(f"wrote {len(ovs)} overrides to {a.out}")
    except (ValueError, OSError, KeyError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
