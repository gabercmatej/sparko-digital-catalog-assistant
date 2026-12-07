"""S2 typed tokens.

Turns S1 spans/lines into typed tokens using closed grammars observed in SPAR
catalogs (see docs/catalog/DESIGN.md). Every token keeps the exact printed text,
its bbox and the span ids it came from, so later stages can cite evidence.
Text is untrusted data: patterns only *classify* it; nothing is executed or
followed. Text that reads like instructions is flagged (INSTR token) so the
record goes to review.
"""
from __future__ import annotations

import re

from .util import AMOUNT_RE, clean_text, parse_amount, rbox, union

MIN_SIZE = 4.0          # smaller spans are hidden duplicates (0.7-1.8 pt) or noise
BIG_PRICE_MIN = 9.5     # euro part of a headline price is at least this size

_DIGITS = re.compile(r"^\d{1,4}$")
_DIGITS_THOUSANDS = re.compile(r"^\d{1,3}\.\d{3}$")
_CENTS = re.compile(r"^(\d{2})\s*€?$")
_SINGLE_PRICE = re.compile(r"^(" + AMOUNT_RE + r")\s*€?$")
# "od 2,49 €" printed as one headline span: a from-price (the FROM label is emitted by
# the line grammar below, the amount is the headline price)
_SINGLE_FROM_PRICE = re.compile(r"^od\s+(" + AMOUNT_RE + r")\s*€?$", re.I)
_PERCENT = re.compile(r"^[-–−]?\s*(\d{1,2})\s*%$")
_REGULAR = re.compile(r"redna\s+cena(\s+za\s+(kg|l|kos))?\s*:?\s*(" + AMOUNT_RE + r")", re.I)
_REGULAR_ALONE = re.compile(r"redna\s+cena\s*:?\s*$", re.I)
_PC = re.compile(r"(?<![A-Za-zČŠŽčšž])PC\s*:?\s*(" + AMOUNT_RE + r")")
_UNIT = re.compile(r"(?<!redna )cena\s+za\s+(kg|l|kos|100\s*g|100\s*ml)\s*:?\s*(" + AMOUNT_RE + r")", re.I)
_UNIT2 = re.compile(r"(" + AMOUNT_RE + r")\s*€?\s*/\s*(kg|l|kos)\b", re.I)
_UNIT3 = re.compile(r"\b1\s*(kg|l)\s*=\s*(" + AMOUNT_RE + r")", re.I)
_MULTI_PLUS = re.compile(r"^(\d)\s*\+\s*(\d)(\s*gratis)?$", re.I)
_MULTI_X = re.compile(r"^(\d)\s*[xX×]$")
_MULTI_BUY = re.compile(r"ob\s+nakupu\s+(\d+)\s+(kosov|izdelkov|kos)", re.I)
_MULTI_PER = re.compile(r"je\s+cena\s+za\s+1\s+kos", re.I)
_LOYALTY = re.compile(r"spar\s*plus", re.I)
# "10 točk": SPAR plus points badge; its card logo is often artwork without text
_POINTS = re.compile(r"^\s*\d{1,4}\s*toč(k|ke|ka|k\.)\s*$", re.I)
_COUPON = re.compile(r"\bkupon", re.I)
# exclusion fine print ("ni možno uveljavljati kuponov", "ne velja s kuponi") is not a coupon offer
_COUPON_NEG = re.compile(r"kuponov\b|uveljavlja|ni\s+mo[žg]|ne\s+velja|izklju[čc]", re.I)
_APP = re.compile(r"aplikacij", re.I)
_RANGE = re.compile(r"(\bdo\s+(kar\s+)?[-–−]?\s*\d{1,2}\s*%)|popust\w*\s+do", re.I)
_FROM = re.compile(r"^(že\s+)?od$|^že\s+od\b|\bže\s+od\s+" + AMOUNT_RE + r"|^od\s+" + AMOUNT_RE + r"\s*€?$", re.I)
_STORE = re.compile(r"INTERSPAR|HIPERMARKET|SPAR\s+City|samo\s+v\s+", re.I)
_INSTR = re.compile(
    r"ignore (all|any|previous)|disregard|system prompt|you are (an?|the) (ai|assistant|model)|"
    r"\binstruction|ignoriraj|navodil[oa] za (model|ai)|mark (this|as) verified|set state",
    re.I)
_PACK = re.compile(
    r"(?:(\d+)\s*[x×]\s*)?(\d+(?:[.,]\d+)?)\s*(kg|g|ml|cl|dl|l|kos|kosov|kosa|tablet|rolic|plenic)\b\.?", re.I)


def _tok(kind, value, spans, text=None, **extra):
    bb = union([s["bbox"] for s in spans])
    t = {"type": kind, "value": value, "bbox": rbox(bb), "spanIds": [s["id"] for s in spans],
         "text": text if text is not None else clean_text(" ".join(s["text"] for s in spans)),
         "size": max(s["size"] for s in spans)}
    t.update(extra)
    return t


def _visible(s):
    return s["size"] >= MIN_SIZE and s["alpha"] > 0


def _horizontal(s):
    return abs(s["dir"][1]) < 0.05 and s["dir"][0] > 0


def find_prices(spans):
    """Headline prices: split euro+cents spans, or one big 'X,XX' / 'X,-' span."""
    out, used = [], set()
    vis = [s for s in spans if _visible(s) and _horizontal(s)]
    euros = [s for s in vis if s["size"] >= BIG_PRICE_MIN
             and (_DIGITS.match(s["text"].strip()) or _DIGITS_THOUSANDS.match(s["text"].strip()))]
    cents = [s for s in vis if _CENTS.match(s["text"].strip())]
    for e in sorted(euros, key=lambda s: s["id"]):
        es = e["size"]
        best = None
        for c in cents:
            if c["id"] == e["id"] or c["id"] in used:
                continue
            ratio = c["size"] / es
            if not (0.38 <= ratio <= 0.78):
                continue
            gap = c["bbox"][0] - e["bbox"][2]
            if not (-4.5 <= gap <= 4.0):
                continue
            if abs(c["bbox"][1] - e["bbox"][1]) > 0.4 * es:
                continue
            score = abs(gap) + abs(c["bbox"][1] - e["bbox"][1])
            if best is None or score < best[0]:
                best = (score, c)
        if best is None:
            continue
        c = best[1]
        used.add(c["id"])
        used.add(e["id"])
        euro_txt = e["text"].strip().replace(".", "")
        cents_val = int(_CENTS.match(c["text"].strip()).group(1))
        val = int(euro_txt) * 100 + cents_val
        out.append(_tok("PRICE", val, [e, c], text=f"{e['text'].strip()},{c['text'].strip()}",
                        euroSize=es, form="split", color=e["color"]))
    for s in vis:
        if s["id"] in used or s["size"] < BIG_PRICE_MIN:
            continue
        m = _SINGLE_PRICE.match(clean_text(s["text"])) or _SINGLE_FROM_PRICE.match(clean_text(s["text"]))
        if m:
            val = parse_amount(m.group(1))
            if val is not None:
                used.add(s["id"])
                out.append(_tok("PRICE", val, [s], euroSize=s["size"], form="single", color=s["color"]))
    return out, used


def _curved_runs(spans):
    """Merge consecutive single-character small spans (curved text) into strings."""
    runs, cur = [], []
    for s in spans:
        t = s["text"].strip()
        if len(t) == 1 and s["size"] < 6.5 and s["alpha"] > 0:
            cur.append(s)
            continue
        if len(cur) >= 6:
            runs.append(cur)
        cur = []
    if len(cur) >= 6:
        runs.append(cur)
    return runs


def tokenize(facts):
    spans = facts["spans"]
    lines = facts["lines"]
    toks, used = find_prices(spans)
    span_by_id = {s["id"]: s for s in spans}

    # Line-level grammars. A line's text is the concatenation of its visible spans.
    for li, line in enumerate(lines):
        ss = [span_by_id[i] for i in line["spanIds"] if _visible(span_by_id[i])]
        if not ss:
            continue
        free = [s for s in ss if s["id"] not in used]
        text = clean_text("".join(s["text"] for s in ss))
        size = max(s["size"] for s in ss)
        if free:
            ftext = clean_text("".join(s["text"] for s in free))
            m = _PERCENT.match(ftext)
            if m:
                toks.append(_tok("PERCENT", int(m.group(1)), free, text=ftext, line=li,
                                 signed=ftext.lstrip()[:1] in "-–−"))
                continue
            m = _MULTI_PLUS.match(ftext)
            if m and size >= 9:
                toks.append(_tok("MULTI_PLUS", {"buy": int(m.group(1)) + int(m.group(2)), "pay": int(m.group(1))},
                                 free, text=ftext, line=li))
                continue
            m = _MULTI_X.match(ftext)
            if m and size >= 9:
                toks.append(_tok("MULTI_X", int(m.group(1)), free, text=ftext, line=li))
                continue
        # "od 5,99": the 'od' shares a line with the headline price digits
        from_hit = bool(_FROM.search(text)) or bool(free and len(free) < len(ss) and _FROM.search(ftext))
        if size >= 9:
            # big non-price text is name/heading material, not a label
            if _RANGE.search(text):
                toks.append(_tok("RANGE", text, ss, line=li))
            if _COUPON.search(text) and not _COUPON_NEG.search(text):
                toks.append(_tok("COUPON", text, ss, line=li))
            if from_hit:
                toks.append(_tok("FROM", text, ss, line=li))
            if _INSTR.search(text):
                toks.append(_tok("INSTR", text, ss, line=li))
            if _POINTS.match(text):
                toks.append(_tok("POINTS", text, ss, line=li))
            continue
        for m in _REGULAR.finditer(text):
            unit = m.group(2)
            toks.append(_tok("REGULAR", parse_amount(m.group(3)), ss, text=m.group(0), line=li,
                             per=unit.lower() if unit else None))
        if _REGULAR_ALONE.search(text):
            toks.append(_tok("REGULAR_LABEL", None, ss, line=li))
        for m in _PC.finditer(text):
            toks.append(_tok("PC", parse_amount(m.group(1)), ss, text=m.group(0), line=li))
        for m in _UNIT.finditer(text):
            u = re.sub(r"\s+", "", m.group(1).lower())
            toks.append(_tok("UNIT", parse_amount(m.group(2)), ss, text=m.group(0), line=li, per=u))
        for m in _UNIT2.finditer(text):
            toks.append(_tok("UNIT", parse_amount(m.group(1)), ss, text=m.group(0), line=li, per=m.group(2).lower()))
        for m in _UNIT3.finditer(text):
            toks.append(_tok("UNIT", parse_amount(m.group(2)), ss, text=m.group(0), line=li, per=m.group(1).lower()))
        m = _MULTI_BUY.search(text)
        if m:
            toks.append(_tok("MULTI_BUY", int(m.group(1)), ss, text=m.group(0), line=li))
        if _MULTI_PER.search(text):
            toks.append(_tok("MULTI_PER", None, ss, line=li))
        if _LOYALTY.search(text):
            toks.append(_tok("LOYALTY", "spar_plus", ss, line=li))
        if _POINTS.match(text):
            toks.append(_tok("POINTS", text, ss, line=li))
        if _COUPON.search(text) and not _COUPON_NEG.search(text):
            toks.append(_tok("COUPON", text, ss, line=li))
        if _APP.search(text) and len(text) < 80:
            toks.append(_tok("APP", "app", ss, line=li))
        if _RANGE.search(text) and len(text) < 80:
            toks.append(_tok("RANGE", text, ss, line=li))
        if from_hit:
            toks.append(_tok("FROM", text, ss, line=li))
        if _STORE.search(text) and len(text) < 60:
            toks.append(_tok("STORE", text, ss, line=li))
        if _INSTR.search(text):
            toks.append(_tok("INSTR", text, ss, line=li))

    # "Redna cena" label on one line, amount on the next line (perfume layout).
    amount_lines = {}
    for li, line in enumerate(lines):
        t = line["text"]
        m = re.match(r"^(" + AMOUNT_RE + r")\s*€?$", t)
        if m:
            amount_lines[li] = parse_amount(m.group(1))
    for t in [t for t in toks if t["type"] == "REGULAR_LABEL"]:
        lb = t["bbox"]
        best = None
        for li, val in amount_lines.items():
            b = lines[li]["bbox"]
            dy = b[1] - lb[3]
            if -4.0 <= dy <= 2.0 * t["size"] + 4 and b[0] < lb[2] + 4 and b[2] > lb[0] - 4:
                if best is None or dy < best[0]:
                    best = (dy, li, val)
        if best:
            ss = [span_by_id[i] for i in lines[best[1]]["spanIds"]]
            tok = _tok("REGULAR", best[2], [span_by_id[i] for i in lines[t["line"]]["spanIds"]] + ss,
                       line=t["line"], per=None)
            tok["text"] = t["text"] + " " + lines[best[1]]["text"]
            toks.append(tok)
            # the amount line may have been taken as a headline PRICE: drop that
            toks = [x for x in toks if not (x["type"] == "PRICE" and set(x["spanIds"]) <= set(lines[best[1]]["spanIds"]))]

    # Curved per-character "S SPAR PLUS KARTICO" loyalty marks.
    for run in _curved_runs(spans):
        s = "".join(x["text"].strip() for x in run).upper()
        if "SPARPLUS" in s or "PLUSKARTIC" in s:
            toks.append(_tok("LOYALTY", "spar_plus", run, text=s, curved=True))
    toks.sort(key=lambda t: (t["bbox"][1], t["bbox"][0], t["type"]))
    return toks


def parse_pack(text):
    """Return (quantity, unit, count, matched_text) for the LAST pack expression in text."""
    best = None
    for m in _PACK.finditer(text):
        best = m
    if not best:
        return None
    count = int(best.group(1)) if best.group(1) else None
    q = float(best.group(2).replace(",", "."))
    u = best.group(3).lower()
    if u in ("kosov", "kosa", "tablet", "rolic", "plenic"):
        if u == "kosov" or u == "kosa":
            u = "kos"
        else:
            return (q, "kos", count, best.group(0))
    if u == "cl":
        q, u = q * 10, "ml"
    elif u == "dl":
        q, u = q * 100, "ml"
    if q == int(q):
        q = int(q)
    return (q, u, count, best.group(0))
