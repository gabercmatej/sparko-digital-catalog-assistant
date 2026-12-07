"""S3b text rules (1.3.0): structural checks over the printed text of each offer's
region, run after segmentation.

The segmenter binds known label grammars (redna cena, PC, SPAR plus, ...) to prices.
Text it has no grammar for used to be invisible to validation, so a tile printing
"2 za", "cene že od", "€/kg" or "+ kavcija 0,10 €" could still be verified with a
single-item price. These rules look at all text in and next to a tile and only ever
ADD flags (which validate.py turns into needs_review); they never fill a field
except depositCents, which carries its own evidence.

Region of a group = lines whose centre lies in the group box, plus the price row
(lines vertically overlapping the headline price, within PRICE_ROW_REACH beside it)
and the footnote line starting right under the price (BELOW_PRICE).

Rules (each flag names the class, not an example):
- quantity_condition: a quantity condition the record does not model (count + "za",
  "N+M", "pri/ob nakupu", "drugi ... %", count words, "N kos ... za/samo").
- from_price_unbound: a "from" marker ("od", "že od") on the price row or the label
  line just above the price of a record that is not a from_price record.
- unit_price_headline: a unit marker (€/kg, /kg, za kg, 100 g, /l, /kos) printed on
  the price row: the headline price is a per-unit price, not a pack price.
- deposit_present: a deposit (kavcija / povratna embalaža) is printed with the price.
- percent_unbound: a percent badge bound to the price lies outside the tile (outside
  the box of its bound parts and any drawn tile) while another offer lies near it,
  unless the badge sits right at its own price and clearly farther from every other
  price (attached badge).
- price_like_unparsed: a price-like token (digits next to € / EUR, or d,dd that is not
  a quantity) in the region that no bound token accounts for.

Page reconciliation: every visible price-like span on the page is either accounted
(used by a token bound to a group, or a deposit amount) or not; the counts go to
run.json and a page with unaccounted spans gets a warning.
"""
from __future__ import annotations

import re

from .util import AMOUNT_RE, box_gap, center, clean_text, contains, parse_amount, point_in, union

PRICE_ROW_REACH = 80.0     # horizontal reach of the price row beside the price
LABEL_ABOVE = 40.0         # a label line this far above the price top is on the price
BELOW_PRICE = 12.0         # a line starting this close under the price is the price's footnote
UNIT_LABEL_ABOVE = 15.0    # a unit marker this far above the price binds to it
NEAR_GROUP = 30.0          # an unaccounted price-like span this close flags the group
TILE_TOL = 2.0
PERCENT_COMPETE = 80.0     # another offer this close to a badge outside the tile competes for it
PERCENT_ATTACH = 30.0      # a badge this close to its own price may be attached to it ...
PERCENT_CLEAR = 40.0       # ... if every other price is at least this far from the badge
PERCENT_RATIO = 2.5        # ... and at least this many times farther than its own price

_COUNT_WORDS = r"(dveh|treh|štirih|stirih|petih|dva|dve|tri|štiri|stiri)"
_QUANTITY = re.compile(
    r"\b\d+\s*(x\s*)?za\b"                                  # "2 za", "3x za"
    r"|\b\d+\s*\+\s*\d+\b"                                  # "2+1", "1 + 1"
    r"|\b(pri|ob)\s+nakupu\s+(\S+\s+)?(\d|" + _COUNT_WORDS[1:-1] + r")"  # "pri nakupu (vsaj) 3 kosov"
    r"|\bdrug\w*\b.*%|%.*\bdrug\w*\b"                       # "drugi izdelek -50 %"
    r"|\b" + _COUNT_WORDS + r"\s+(za|izdelk\w*|kos\w*)\b"   # "dva za", "treh izdelkov"
    r"|\bnakup\w*\s+" + _COUNT_WORDS + r"\b"
    r"|\b\d+\s*kos\w*\s+(za|samo|le)\b"                     # "2 kosa za samo"
    r"|\bza\s+\d+\s*kos\w*\b"                               # "za 2 kosa"
    r"|\bvsak\w*\s+\d+\.?\s*(izdel|kos)",                   # "vsak 3. izdelek"
    re.I)
_FROM_MARK = re.compile(r"(^|\s)(že|ze)\s+od\b|\bod\s*$|^od\b|\bod\s+" + AMOUNT_RE, re.I)
# "od 300 g do 500 g": a range of pack sizes, not a from-price
_SIZE_RANGE_OD = re.compile(r"\bod\s+\d+(?:[,.]\d+)?\s*(?:[a-z]+\s+)?do\s+\d+(?:[,.]\d+)?\s*(g|kg|ml|cl|dl|l|kos\w*)\b", re.I)
_ZE_OD = re.compile(r"\b(že|ze)\s+od\b", re.I)
_DATE_AFTER_OD = re.compile(r"\bod\s+(\d{1,2}\s*\.|pon|tor|sre|čet|pet|sob|ned|danes|jutri)", re.I)
_UNIT_MARK = re.compile(
    r"^€?\s*/\s*(kg|l|kos|100\s*g|100\s*ml)\b"
    r"|€\s*/\s*(kg|l|kos)\b"
    r"|^(€\s*)?(kg|l)$"
    r"|\bza\s+(1\s*)?(kg|l|kos|100\s*g|100\s*ml)\b(?!.*\d,\d)"
    r"|^(na|za|/)?\s*100\s*(g|ml)$",
    re.I)
_UNIT_EXPLICIT = re.compile(r"/\s*(kg|l|kos|100\s*(g|ml))\b|\bza\s+(1\s*)?(kg|l|kos|100\s*(g|ml))\b", re.I)
# a deposit statement names the deposit ("kavcija") or adds returnable packaging with an
# amount ("+ povratna embalaža 0,25 €"); legal exclusion lists ("kupon ne velja za ...
# povratne embalaže") carry neither
_DEPOSIT = re.compile(r"kavcij", re.I)
_DEPOSIT_PACKAGING = re.compile(r"povratn\w*\s+embala", re.I)
_DEPOSIT_AMOUNT = re.compile(r"kavcij\w*\s*:?\s*(" + AMOUNT_RE + r")", re.I)
_ANY_AMOUNT = re.compile(r"(" + AMOUNT_RE + r")")
# price-like: digits next to € / EUR, or an amount d,dd that is not a quantity / percent
_PRICE_LIKE = re.compile(
    r"\d\s*(€|eur\b)|(€|eur)\s*\d"
    r"|\d,\d\d(?!\d|\s*(%|kg\b|g\b|ml\b|cl\b|dl\b|l\b|m\b|cm\b|mm\b|kos\w*|x\b|×))",
    re.I)
MULTI_SATS = ("MULTI_PLUS", "MULTI_X", "MULTI_BUY", "MULTI_PER")
PRICED = ("priced_offer", "from_price")


def _visible(s):
    return s["size"] >= 4.0 and s["alpha"] > 0


def _vov(a, b):
    """Vertical overlap of a and b as a share of the smaller height."""
    ov = min(a[3], b[3]) - max(a[1], b[1])
    h = min(a[3] - a[1], b[3] - b[1])
    return ov / h if h > 0 else 0.0


def _hgap(a, b):
    return max(0.0, max(a[0], b[0]) - min(a[2], b[2]))


def _bound_tokens(g):
    out = []
    if g.get("price"):
        out.append(g["price"])
    if g.get("old"):
        out.append(g["old"])
    for ts in (g.get("sats") or {}).values():
        out.extend(ts)
    return out


def _region_lines(g, lines):
    gb = g["bbox"]
    p = g.get("price")
    out = []
    for l in lines:
        if point_in(gb, center(l["bbox"])):
            out.append(l)
        elif p is not None and _hgap(l["bbox"], p["bbox"]) <= PRICE_ROW_REACH and (
                _vov(l["bbox"], p["bbox"]) >= 0.5
                or 0 <= l["bbox"][1] - p["bbox"][3] + 2 <= BELOW_PRICE):
            out.append(l)
    return out


def _price_row(l, p):
    """l is on p's row, or is the label line just above p."""
    lb, pb = l["bbox"], p["bbox"]
    if _hgap(lb, pb) > PRICE_ROW_REACH:
        return None
    if _vov(lb, pb) >= 0.3:
        return "row"
    if lb[3] <= pb[1] + 2 and pb[1] - lb[3] <= LABEL_ABOVE:
        return "above"
    return None


def _line_spans(l, span_by_id):
    return [span_by_id[i] for i in l["spanIds"] if i in span_by_id]


def _in_tile(t, g, facts, groups):
    """A percent badge lies inside its offer's tile: inside the box spanned by the
    price, old price, name block and the other bound labels, or inside one filled
    drawing (smaller than half the page) together with the price, or - with no drawn
    tile - no other offer lies within PERCENT_COMPETE of the badge (nothing else could
    own it), or the badge is attached to its own price: within PERCENT_ATTACH of it
    while every other price is at least PERCENT_CLEAR and PERCENT_RATIO times farther
    (catalog badges overlap the packshot corner beside the price, outside the text box)."""
    boxes = [g["price"]["bbox"]]
    if g.get("old"):
        boxes.append(g["old"]["bbox"])
    if g.get("name"):
        boxes.append(g["name"]["bbox"])
    for typ, ts in g["sats"].items():
        if typ != "PERCENT":
            boxes.extend(x["bbox"] for x in ts)
    if contains(union(boxes), t["bbox"], TILE_TOL):
        return True
    W, H = facts["size"]
    for r in facts.get("rects", []):
        b = r["bbox"]
        if (b[2] - b[0]) * (b[3] - b[1]) >= 0.5 * W * H:
            continue
        if contains(b, t["bbox"], 1) and contains(b, g["price"]["bbox"], 1):
            return True
    others = [o for o in groups
              if o is not g and o["kind"] in PRICED and o.get("price") is not None]
    own = box_gap(t["bbox"], g["price"]["bbox"])
    if own <= PERCENT_ATTACH and all(
            box_gap(t["bbox"], o["price"]["bbox"]) >= max(PERCENT_CLEAR, PERCENT_RATIO * own)
            for o in others):
        return True
    for o in others:
        if box_gap(t["bbox"], o["bbox"]) <= PERCENT_COMPETE:
            return False
    return True


def _add(g, flag):
    if flag not in g["flags"]:
        g["flags"].append(flag)


def apply_text_rules(facts, tokens, groups):
    """Add text-rule flags to groups (in place); return the page reconciliation."""
    span_by_id = {s["id"]: s for s in facts["spans"]}
    lines = [l for l in facts["lines"] if any(_visible(s) for s in _line_spans(l, span_by_id))]
    accounted = set()
    for g in groups:
        for t in _bound_tokens(g):
            accounted.update(t["spanIds"])

    for g in groups:
        if g["kind"] not in PRICED or g.get("price") is None:
            continue
        p = g["price"]
        own_multi = set()
        for typ in MULTI_SATS:
            for t in g["sats"].get(typ) or []:
                own_multi.update(t["spanIds"])
        for l in _region_lines(g, lines):
            text = clean_text(l["text"])
            if not text:
                continue
            sids = set(l["spanIds"])
            low = text.lower()
            if _QUANTITY.search(low) and not (sids and sids <= own_multi):
                _add(g, f"quantity_condition:{text}")
            where = _price_row(l, p)
            sizes = _SIZE_RANGE_OD.search(low) and not _ZE_OD.search(low)
            if where and g["kind"] != "from_price" and _FROM_MARK.search(low) \
                    and not _DATE_AFTER_OD.search(low) and not sizes:
                _add(g, f"from_price_unbound:{text}")
            if _DEPOSIT.search(low) or (_DEPOSIT_PACKAGING.search(low) and _ANY_AMOUNT.search(text)):
                _add(g, f"deposit_present:{text}")
                m = _DEPOSIT_AMOUNT.search(text) or _ANY_AMOUNT.search(text)
                if m and parse_amount(m.group(1)) and "deposit" not in g:
                    g["deposit"] = {"value": parse_amount(m.group(1)), "bbox": list(l["bbox"]), "text": text}
                accounted.update(l["spanIds"])
        # unit markers: per span, on the price row or right above the price
        for s in facts["spans"]:
            if not _visible(s) or s["id"] in p["spanIds"]:
                continue
            sb = s["bbox"]
            if _hgap(sb, p["bbox"]) > PRICE_ROW_REACH:
                continue
            row = _vov(sb, p["bbox"]) >= 0.3
            above = sb[3] <= p["bbox"][1] + 2 and p["bbox"][1] - sb[3] <= UNIT_LABEL_ABOVE
            if not (row or above):
                continue
            txt = clean_text(s["text"])
            # above the price only an explicit per-unit marker counts ("€/kg", "za 1 kg");
            # a bare "100 g" / "kg" there is the pack line, on the row it is a unit label
            mark = _UNIT_MARK.search(txt) if row else _UNIT_EXPLICIT.search(txt)
            if mark and not any(s["id"] in t["spanIds"] for t in g["sats"].get("UNIT") or []):
                _add(g, f"unit_price_headline:{txt}")
        # percent badge outside the tile
        for t in g["sats"].get("PERCENT") or []:
            if not _in_tile(t, g, facts, groups):
                g["percentUnbound"] = t
                _add(g, f"percent_unbound:{t['value']}")

    # --- price-like reconciliation ---------------------------------------------
    cands = []
    spans = [s for s in facts["spans"] if _visible(s)]
    for i, s in enumerate(spans):
        txt = clean_text(s["text"])
        hit = bool(_PRICE_LIKE.search(txt))
        if not hit and re.search(r"\d$", txt):
            # "5" + "€" printed as separate spans on one baseline
            for o in spans:
                if o is s or not clean_text(o["text"]).startswith("€"):
                    continue
                if _vov(o["bbox"], s["bbox"]) >= 0.3 and 0 <= o["bbox"][0] - s["bbox"][2] <= 0.5 * s["size"]:
                    hit = True
                    break
        if hit:
            cands.append(s)
    unaccounted = [s for s in cands if s["id"] not in accounted]
    orphans = []
    for s in unaccounted:
        c = center(s["bbox"])
        hit = [g for g in groups if point_in(g["bbox"], c)]
        if not hit:
            near = sorted((box_gap(s["bbox"], g["bbox"]), gi) for gi, g in enumerate(groups))
            near = [(d, gi) for d, gi in near if d <= NEAR_GROUP]
            if near:
                hit = [groups[gi] for d, gi in near if d <= near[0][0] * 2 + 10]
        txt = clean_text(s["text"])
        for g in hit:
            _add(g, f"price_like_unparsed:{txt}")
            g.setdefault("unparsed", []).append({"bbox": list(s["bbox"]), "text": txt})
        if not hit:
            orphans.append(s)
    for s in orphans:
        # a price-like token that belongs to no group still must not vanish
        txt = clean_text(s["text"])
        groups.append({"kind": "non_offer", "name": None, "assoc": None, "flags": [f"price_like_unparsed:{txt}"],
                       "price": None, "old": None, "sats": {}, "farPercent": None, "vision": False,
                       "bbox": list(s["bbox"]), "unparsed": [{"bbox": list(s["bbox"]), "text": txt}]})
    return {"priceLike": len(cands), "accounted": len(cands) - len(unaccounted),
            "unaccounted": [{"bbox": [round(x, 1) for x in s["bbox"]], "text": clean_text(s["text"])}
                            for s in unaccounted],
            "warning": bool(unaccounted)}
