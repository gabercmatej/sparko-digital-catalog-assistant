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
                "stateReason", "question", "failed_checks"]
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
                _question(r, q), ";".join(_failed_rules(r)),
                *[_cell(r, fn) for fn in EXPORT_FIELDS], "", "", "", "",
            )])
    os.replace(tmp, csv_path)
    return len(rows)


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
        accepted.append(rec_o)

    merged = {_okey(o): o for o in _read_jsonl(ov_path)}  # existing (already valid)
    for o in accepted:
        merged[_okey(o)] = o  # last wins
    merged_list = [merged[k] for k in sorted(merged)]

    per_rec: dict[str, list[dict]] = {}
    for o in merged_list:
        if o["groupId"] in groups and groups[o["groupId"]] == o["pdfSha256"]:
            per_rec.setdefault(o["groupId"], []).append(o)
    touched = {o["groupId"] for o in accepted}
    for r in records:
        ovs = per_rec.get(r["source"]["groupId"])
        if ovs:
            _apply_to_record(r, ovs)
            gid = r["source"]["groupId"]
            if gid in touched and r.get("state") == "verified":
                bad = _hard_failures(r)
                if bad:
                    errors.append({"line": line_of.get((r["source"]["pdfSha256"], gid, "state"), 0),
                                   "error": f"{gid}: cannot verify, failed hard checks: " + ", ".join(bad)
                                   + " (supply corrected values in the same file)",
                                   "override": None})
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
            queue.append(q)

    _write_jsonl(ov_path, merged_list)
    _write_jsonl(rec_path, records)
    _write_jsonl(os.path.join(run_dir, "review", "queue.jsonl"), queue)

    run_path = os.path.join(run_dir, "run.json")
    if os.path.exists(run_path):
        with open(run_path, encoding="utf-8") as f:
            run = json.load(f)
        run["counts"] = _counts(records, run.get("counts"))
        _atomic_write(run_path, json.dumps(run, ensure_ascii=False, sort_keys=True, indent=2) + "\n")

    return {"applied": len(accepted), "errors": errors, "overridesTotal": len(merged_list),
            "needs_review": len(queue), "records": len(records)}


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
