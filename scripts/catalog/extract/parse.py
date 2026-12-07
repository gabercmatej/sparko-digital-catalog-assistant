"""S4 native parse: one S3 group -> record fields with evidence.

Every value is copied from printed text (method native_text) or computed from
printed values (method derived, with the evidence it was derived from). A field
that is not printed is null with no evidence; nothing is guessed.
"""
from __future__ import annotations

import json
import os
import re

from .tokens import _PACK as _PACK_ALL, parse_pack
from .util import clean_text, rbox

NATIVE = "native_text"
DERIVED = "derived"
_BRAND_STOP = {
    "pakirano", "postrežno", "sveže", "sveže pakirano", "več okusov", "več vrst", "narezek", "različni okusi",
    "različne vrste", "rezine", "zamrznjeno", "zamrznjen", "bio", "brez glutena", "slovensko poreklo",
    "izvor slovenija", "kos", "sortirano", "več barv", "različne barve", "ekološko",
    "pet", "steklenica", "pločevinka", "tetrapak", "vrečka", "škatla", "lonček",
}
_ORIGIN = re.compile(r"\b(izvor|poreklo|poreklom)\s*:?\s*([A-ZČŠŽ][\wčšžČŠŽ]+)", re.I)


def ev(bbox, text, method=NATIVE):
    return {"bbox": rbox(bbox), "text": text, "method": method}


def field(value, evidence):
    """1.3.0: no 'confidence' key. The old constant 1.0 was not derived from anything;
    state comes from the validators, and the evidence list is the support."""
    if value is None:
        return {"value": None, "evidence": [], "agreement": "none"}
    return {"value": value, "evidence": evidence, "agreement": "native_only"}


_LEXICON_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "..", "src", "data", "catalog.json")
_LEXICON = None


def brand_lexicon():
    """Known brand names (lower case) from the published catalog (read-only)."""
    global _LEXICON
    if _LEXICON is None:
        try:
            with open(_LEXICON_PATH, encoding="utf-8") as fh:
                data = json.load(fh)
            _LEXICON = {clean_text(p["brand"]).lower() for p in data.get("products", []) if p.get("brand")}
        except (OSError, ValueError):
            _LEXICON = set()
    return _LEXICON


def _first(sats, typ):
    ts = sats.get(typ) or []
    return ts[0] if ts else None


def _brand(segments):
    """Brand = the descriptor segment right before the pack expression, when it is a
    short capitalised phrase that is not a known descriptor word."""
    for i, (seg, line) in enumerate(segments):
        if parse_pack(seg) and re.match(r"^\s*(\d+\s*[x×]\s*)?\d", seg):
            if i == 0:
                return None
            prev, pline = segments[i - 1]
            p = prev.strip().rstrip(",").strip()
            if not p or p.lower() in _BRAND_STOP or len(p.split()) > 4 or re.search(r"\d", p):
                return None
            if not p[0].isupper() or p.isupper() and len(p) > 3 and " " not in p and False:
                return None
            return (p, pline)
    return None


_BASE = {"g": ("g", 1), "kg": ("g", 1000), "ml": ("ml", 1), "l": ("ml", 1000), "kos": ("kos", 1)}
_PER = {"kg": ("g", 1000), "l": ("ml", 1000), "100g": ("g", 100), "100ml": ("ml", 100), "kos": ("kos", 1)}


def _expected_unit(price, pack, per):
    """Unit price implied by the headline price and the pack, in cents per `per`;
    None when the units do not convert."""
    q, u, cnt, _ = pack
    if per not in _PER or u not in _BASE or not q:
        return None
    base, mul = _BASE[u]
    pbase, pmul = _PER[per]
    total = q * mul * (cnt or 1)
    if base != pbase:
        if pbase == "kos" and cnt:
            return price / cnt
        return None
    return price * pmul / total


def parse_group(g):
    """Return (kind, fields, flags) for one group."""
    f, flags = {}, list(g["flags"])
    sats = g["sats"]
    blk = g["name"]
    # --- name / descriptors -----------------------------------------------------
    name_lines = [l for l in blk["lines"] if l["bold"]] if blk else []
    desc_lines = [l for l in blk["lines"] if not l["bold"]] if blk else []
    if name_lines:
        name = clean_text(" ".join(l["text"] for l in name_lines))
        f["name"] = field(name, [ev(l["bbox"], l["text"]) for l in name_lines])
    else:
        f["name"] = field(None, [])
    claims = [l for l in desc_lines if l["text"].lstrip().startswith("•")]
    desc = [l for l in desc_lines if l not in claims]
    segments = []
    for l in desc:
        # split on list commas only; "1,5 l" / "4,5 % alk." are decimal commas
        for part in re.split(r",(?!\d)", l["text"]):
            if part.strip():
                segments.append((part.strip(), l))
    pack = None
    found = {}
    for seg, l in segments:
        for m in _PACK_ALL.finditer(seg):
            found.setdefault(m.group(0).strip().lower(), (seg, l))
    if len(found) > 1:
        # several different sizes printed ("1 x 1,4 l, 1 x 2,3 l in 1 x 4 l", "100 g ali 200 g"):
        # no single pack; leave it null and say so
        flags.append("pack_ambiguous")
    else:
        for seg, l in reversed(segments):
            p = parse_pack(seg)
            if p:
                pack = (p, l)
                break
    if pack is None and name_lines and not found:
        for l in reversed(name_lines):
            p = parse_pack(l["text"])
            if p:
                pack = (p, l)
                break
    if pack:
        (q, u, cnt, txt), l = pack
        e = [ev(l["bbox"], l["text"])]
        f["packQuantity"] = field(q, e)
        f["packUnit"] = field(u, e)
        if cnt is not None:
            f["packCount"] = field(cnt, e)
    b = _brand(segments)
    if b:
        # H3: a brand needs positive evidence - a known brand name, or the same words
        # heading the product name; a capitalised descriptor alone is not a brand
        head = (f["name"]["value"] or "").lower()
        cand = clean_text(b[0]).lower()
        if cand not in brand_lexicon() and not (head == cand or head.startswith(cand + " ")):
            b = None
    f["brand"] = field(b[0], [ev(b[1]["bbox"], b[1]["text"])]) if b else field(None, [])
    if desc:
        var = clean_text(", ".join(seg for seg, _ in segments
                                   if not (pack and seg == pack[0][3].strip()) and not (b and seg.strip().rstrip(",") == b[0])
                                   and not parse_pack(seg)))
        if var:
            f["variant"] = field(var, [ev(l["bbox"], l["text"]) for l in desc])
    if claims:
        f["qualityMarks"] = field([clean_text(l["text"].lstrip("• ").strip()) for l in claims],
                                  [ev(l["bbox"], l["text"]) for l in claims])
    for l in desc_lines:
        m = _ORIGIN.search(l["text"])
        if m:
            f["origin"] = field(m.group(2), [ev(l["bbox"], l["text"])])
            break

    # --- prices -------------------------------------------------------------------
    p = g["price"]
    if p is not None:
        f["priceCents"] = field(p["value"], [ev(p["bbox"], p["text"])])
    elif g["kind"] in ("priced_offer", "from_price"):
        f["priceCents"] = field(None, [])
    reg = sats.get("REGULAR") or []
    if len(reg) > 1 and len({t["value"] for t in reg}) > 1:
        flags.append("label_conflict:REGULAR")
    if reg:
        t = reg[0]
        f["regularPriceCents"] = field(t["value"], [ev(t["bbox"], t["text"])])
        if t.get("per"):
            f["regularPriceCents"]["per"] = t["per"]
        if g["old"] is not None and g["old"]["value"] != t["value"]:
            flags.append("label_conflict:REGULAR")
    elif g["old"] is not None:
        o = g["old"]
        f["regularPriceCents"] = field(o["value"], [ev(o["bbox"], o["text"])])
    elif p is not None:
        f["regularPriceCents"] = field(None, [])
    t = _first(sats, "PC")
    if t:
        f["lowest30DayPriceCents"] = field(t["value"], [ev(t["bbox"], t["text"])])
    pct = sats.get("PERCENT") or []
    if len(pct) > 1 and len({x["value"] for x in pct}) > 1:
        flags.append("label_conflict:PERCENT")
    if pct and g.get("percentUnbound") is pct[0]:
        # H1: the badge lies outside the tile: not the record's value (flag set in rules)
        f["discountPercent"] = field(None, [])
    elif pct:
        t = pct[0]
        f["discountPercent"] = field(t["value"], [ev(t["bbox"], t["text"])])
        if g.get("farPercent"):
            f["discountPercent"]["evidence"].append(
                ev(g["price"]["bbox"], "discount arithmetic matches regular and price", DERIVED))
    elif p is not None:
        f["discountPercent"] = field(None, [])
    t = _first(sats, "UNIT")
    if t:
        f["unitPriceCents"] = field(t["value"], [ev(t["bbox"], t["text"])])
        f["unitPriceUnit"] = field(t.get("per"), [ev(t["bbox"], t["text"])])
        if p is not None and pack and "pack_ambiguous" not in flags:
            exp = _expected_unit(p["value"], pack[0], t.get("per"))
            if exp is not None and abs(t["value"] - exp) > max(2.0, 0.015 * exp):
                flags.append(f"unit_price_inconsistent:{t['value']} vs {round(exp)}")
    dep = g.get("deposit")
    if dep:
        f["depositCents"] = field(dep["value"], [ev(dep["bbox"], dep["text"])])

    # --- loyalty ---------------------------------------------------------------
    loy = None
    for typ, val in (("LOYALTY", "spar_plus"), ("COUPON", "coupon"), ("APP", "app")):
        t = _first(sats, typ)
        if t and loy is None:
            loy = (val, t)
        elif t and loy is not None and loy[0] != val:
            flags.append("label_conflict:loyalty")
    if loy:
        f["loyaltyRequired"] = field(loy[0], [ev(loy[1]["bbox"], loy[1]["text"])])
        if loy[0] == "spar_plus" and p is not None:
            f["loyaltyPriceCents"] = field(p["value"], [ev(p["bbox"], p["text"]),
                                                        ev(loy[1]["bbox"], loy[1]["text"])])
    elif _first(sats, "POINTS"):
        # a points badge without any loyalty text: the card mark may be artwork,
        # so "no loyalty" cannot be asserted from text alone
        f["loyaltyRequired"] = field(None, [])
        if p is not None:
            f["loyaltyPriceCents"] = field(None, [])
        flags.append("loyalty_unclear")
    # no tile label: loyaltyRequired is left out here and decided in run.py from the
    # page / publication context (meta.resolve_page_loyalty, F2)

    # --- multibuy / scope / conditions -----------------------------------------
    t = _first(sats, "MULTI_PLUS")
    if t:
        f["multibuy"] = field(t["value"], [ev(t["bbox"], t["text"])])
    t = _first(sats, "MULTI_BUY")
    if t and "multibuy" not in f:
        val = {"quantity": t["value"], "totalCents": None}
        if p is not None and _first(sats, "MULTI_PER") is not None:
            val = {"quantity": t["value"], "unitCents": p["value"]}
        f["multibuy"] = field(val, [ev(t["bbox"], t["text"])])
    t = _first(sats, "MULTI_X")
    if t and "multibuy" not in f:
        f["multibuy"] = field({"quantity": t["value"], "totalCents": p["value"] if p else None},
                              [ev(t["bbox"], t["text"])] + ([ev(p["bbox"], p["text"])] if p else []))
    t = _first(sats, "STORE")
    if t:
        f["storeScope"] = field(t["text"], [ev(t["bbox"], t["text"])])
    conds = []
    for typ in ("LOYALTY", "COUPON", "APP", "MULTI_BUY", "MULTI_PER", "STORE", "RANGE", "FROM"):
        for t in sats.get(typ) or []:
            if t["text"] not in [c[0] for c in conds]:
                conds.append((t["text"], t))
    if conds:
        f["conditions"] = field([c[0] for c in conds], [ev(c[1]["bbox"], c[1]["text"]) for c in conds])
    if sats.get("INSTR"):
        flags.append("instruction_text")
    return g["kind"], f, flags
