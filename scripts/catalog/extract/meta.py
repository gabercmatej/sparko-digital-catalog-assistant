"""Catalog-level metadata: validity window, page validity rules, printed page labels,
page headings (category).

All values carry evidence (bbox + text + pdfPageIndex). Sources, strongest first:
  * cover / footer sentence "... velja(jo) od <dan> D. M. ... do <dan> D. M. YYYY"
  * footer page rules "na strani označeni s št. 20–21 veljajo do torka 15. 12."
  * page headers "DO TORKA 15. 12." printed at the top of a page
Printed text is untrusted data: it is matched by closed patterns only.
"""
from __future__ import annotations

import datetime as _dt
import re

from .util import box_gap, clean_text, rbox

_WD = r"(?:ponedeljka|torka|srede|četrtka|petka|sobote|nedelje|ponedeljek|torek|sreda|četrtek|petek|sobota|nedelja)"
_D = r"(\d{1,2})\s*\.\s*(\d{1,2})\s*\.?"
_HEADER = re.compile(r"\bDO\s+(?:" + _WD + r",?\s+)?" + _D + r"(?:\s*(20\d\d))?", re.I)
_LABEL = re.compile(r"^\d{1,3}$")


def _iso(y, m, d):
    try:
        return _dt.date(int(y), int(m), int(d)).isoformat()
    except ValueError:
        return None


def _page_text(facts):
    """Page text in reading order of lines plus a parallel list of line boxes."""
    lines = [l for l in facts["lines"] if abs(l["dir"][1]) < 0.05]
    return lines


def printed_label(facts, page_index):
    """Printed page number: a short digit-only line near the bottom edge."""
    if facts.get("label"):
        return facts["label"], None
    W, H = facts["size"]
    span_by_id = {s["id"]: s for s in facts["spans"]}
    best = None
    for l in facts["lines"]:
        t = l["text"]
        if not _LABEL.match(t):
            continue
        b = l["bbox"]
        sz = max(span_by_id[i]["size"] for i in l["spanIds"])
        if b[1] < H * 0.93 or sz > 12 or sz < 5:
            continue
        edge = min(b[0], W - b[2])
        if edge > W * 0.2:
            continue
        key = (edge, -b[1])
        if best is None or key < best[0]:
            best = (key, t, b)
    if best is None:
        return None, None
    return best[1], {"bbox": rbox(best[2]), "text": best[1], "method": "native_text", "pdfPageIndex": page_index}


def page_heading(facts, skip_line_ids=frozenset(), residues=None):
    """Largest horizontal text line in the top quarter (category heading), or None.
    Lines in skip_line_ids (publication furniture, see furniture_line_ids) are never a
    category - except that a line in `residues` (see heading_residues) contributes the
    part of its text that is not the validity statement."""
    W, H = facts["size"]
    span_by_id = {s["id"]: s for s in facts["spans"]}
    residues = residues or {}
    best = None
    for l in facts["lines"]:
        if abs(l["dir"][1]) > 0.05:
            continue
        if l["id"] in skip_line_ids:
            if l["id"] not in residues:
                continue
            l = dict(l, text=residues[l["id"]])
        b = l["bbox"]
        if b[1] > H * 0.25:
            continue
        ss = [span_by_id[i] for i in l["spanIds"] if span_by_id[i]["alpha"] > 0]
        if not ss:
            continue
        sz = max(s["size"] for s in ss)
        t = l["text"]
        if sz < 14.5 or len(t) < 4 or not re.search(r"[A-Za-zČŠŽčšž]{3}", t) or re.search(r"\d+\s*[,%]", t):
            continue
        if _HEADER.search(t) and len(_HEADER.sub("", t).strip()) < 4:
            continue
        key = (-sz, b[1], b[0])
        if best is None or key < best[0]:
            best = (key, t, b)
    if not best:
        return None
    return {"value": best[1], "evidence": [{"bbox": rbox(best[2]), "text": best[1], "method": "native_text"}]}


def _ev(line, pi, text=None):
    return {"bbox": rbox(line["bbox"]), "text": text or line["text"], "method": "native_text", "pdfPageIndex": pi}


def _joined(lines):
    """Join consecutive lines so sentences broken across lines can be matched; keep
    character offsets -> line index so evidence points at the right line(s)."""
    text, offs = "", []
    for i, l in enumerate(lines):
        if text:
            text += " "
        offs.append((len(text), i))
        text += l["text"]
    return text, offs


def _lines_for(span, offs, lines):
    a, b = span
    hit = []
    for k, (o, i) in enumerate(offs):
        end = offs[k + 1][0] if k + 1 < len(offs) else 10 ** 9
        if o < b and end > a:
            hit.append(lines[i])
    return hit




# ----------------------------------------------------------------------------
# Validity statements with provenance (pipeline 1.1.0)
#
# Every dated validity sentence on every page is collected with a scope:
#   cover        page 0, large type: "OD SREDE 21. 10. 2026", "velja od .. do .."
#   footer       legal sentence "Cene/Ponudba izdelkov v katalogu/letaku velja(jo)
#                od .. najkasneje do .."
#   page_rule    "(na) strani(h) [označeni s št.] 20-21 [pa] velja(jo) do .."
#   page_header  "DO TORKA 15. 12." in the top band of a page (large type)
#   in_page      "PONUDBA VELJA [OD ..] DO .." anywhere else (tile / coupon stamp)
# Dated lines that are not validity statements (points programmes, prize games,
# day lists, "Popust ne velja ..") are kept as date mentions.
# The catalog window comes only from cover and footer statements. In-page
# statements apply only to the offer tile they are unambiguously attached to.
# ----------------------------------------------------------------------------

_YYYY = r"(?:\s*(20\d\d))?"
_DATE = r"(?:" + _WD + r",?\s+)?" + _D + _YYYY  # groups: day, month, year
_COVER_S = re.compile(r"\bod\s+" + _DATE + r"\s*,?\s*(?:do\s+" + _DATE + r")?", re.I)
_FOOTER_S = re.compile(r"(?:cene|ponudba)\s+izdelkov\s+(?:v|iz)\s+(?:katalog\w*|letak\w*)\s+velja\w*\s+od\s+"
                       + _DATE + r".{0,160}?najkasneje\s+do\s+" + _DATE, re.I)
_RULE_S = re.compile(r"\bstran\w*\s+(?:označen\w*\s+s\s+št\.\s*)?(\d{1,3})(?:\s*[–-]\s*(\d{1,3})|\s+in\s+(\d{1,3}))?"
                     r"[^.]{0,40}?\bdo\s+" + _DATE, re.I)
_INPAGE_S = re.compile(r"\bvelja\w*\s+(?:samo\s+[^.]{0,60}?\s+)?(?:od\s+" + _DATE + r"\s*,?\s*)?do\s+" + _DATE, re.I)
_HEADER_S = re.compile(r"DO\s+(" + _WD + r",?\s+)?" + _D + _YYYY, re.I)
_NOT_VALIDITY = re.compile(r"toč[kc]|nagradn|obdarovanj|\bne\s+velja|upokojen|prinaša|zbiraj|žreb", re.I)
_MONTHS = (("januar", "januarja"), ("februar", "februarja"), ("marec", "marca"), ("april", "aprila"),
           ("maj", "maja"), ("junij", "junija"), ("julij", "julija"), ("avgust", "avgusta"),
           ("september", "septembra"), ("oktober", "oktobra"), ("november", "novembra"),
           ("december", "decembra"))
_MONTH_NO = {w: i + 1 for i, ws in enumerate(_MONTHS) for w in ws}
_MONTH_RE = r"(" + "|".join(sorted(_MONTH_NO, key=len, reverse=True)) + r")"
_M_NUM = re.compile(r"(?<![\d.,])(\d{1,2})\s*\.\s*(\d{1,2})\s*\.(?:\s*(20\d\d))?(?![\d,])")
_M_NAME = re.compile(r"(?<![\d.,])(\d{1,2})\s*\.\s*(?:(?:in|ali|,|-|–)\s*(?:" + _WD + r"\s+)?(\d{1,2})\s*\.\s*)?"
                     + _MONTH_RE + r"\b", re.I)
_M_END = re.compile(r"\bdo\s+konca\s+" + _MONTH_RE + r"\b", re.I)

COVER_MIN_SIZE = 10.0
HEADER_MIN_SIZE = 12.0
HEADER_BAND = 0.12          # fraction of page height
ATTACH_MAX = 0.20           # in-page statement -> tile: max gap, fraction of page width
ATTACH_MARGIN = 0.05        # ... and the second-nearest tile must be this much farther
STATEMENT_RADIUS = 0.20     # unattached statement affects tiles within this gap (x W)
MENTION_RADIUS = 0.06       # date mention affects tiles within this gap (x H)
TOUCH = 0.02                # statement touching a tile (x W)
COLUMN_MAX = 0.30           # statement at the top of a tile: first tile below within this (x H)
HEADING_MIN_WIDTH = 0.30    # a dated line this wide (x W) in header type is a section heading


def _visible_lines(facts):
    """Horizontal lines with their visible text only (alpha > 0, size >= 4)."""
    span_by_id = {s["id"]: s for s in facts["spans"]}
    out = []
    for l in facts["lines"]:
        if abs(l["dir"][1]) > 0.05:
            continue
        ss = [span_by_id[i] for i in l["spanIds"] if span_by_id[i]["alpha"] > 0 and span_by_id[i]["size"] >= 4]
        if not ss:
            continue
        text = l["text"] if len(ss) == len(l["spanIds"]) else clean_text("".join(s["text"] for s in ss))
        if not re.search(r"[A-Za-zČŠŽčšž0-9]", text):
            continue
        out.append({"id": l["id"], "text": text, "bbox": l["bbox"], "size": max(s["size"] for s in ss)})
    out.sort(key=lambda l: (l["bbox"][1], l["bbox"][0]))
    return out


def _raw(m, k):
    """Groups k, k+1, k+2 of a match -> (day, month, year|None) or None."""
    if not m.group(k + 1):
        return None
    d, mo = int(m.group(k)), int(m.group(k + 1))
    if not (1 <= d <= 31 and 1 <= mo <= 12):
        return None
    return (d, mo, int(m.group(k + 2)) if m.group(k + 2) else None)


def _chain(lines, i, n=3):
    """Line i plus up to n-1 following lines that continue it as one text block
    (directly below, overlapping horizontally, similar type size)."""
    out = [lines[i]]
    cur = lines[i]
    for _ in range(n - 1):
        b = cur["bbox"]
        h = b[3] - b[1]
        nxt = None
        for l in lines:
            if l is cur or l in out:
                continue
            c = l["bbox"]
            gap = c[1] - b[3]
            if gap < -0.3 * h or gap > 0.8 * h:
                continue
            ov = min(b[2], c[2]) - max(b[0], c[0])
            if ov < 0.3 * min(b[2] - b[0], c[2] - c[0]):
                continue
            if not (0.6 <= l["size"] / max(cur["size"], 0.1) <= 1.6):
                continue
            if nxt is None or (c[1], c[0]) < (nxt["bbox"][1], nxt["bbox"][0]):
                nxt = l
        if nxt is None:
            break
        out.append(nxt)
        cur = nxt
    return out


def _stmt(scope, pi, raw_from, raw_to, lines, text, **extra):
    s = {"scope": scope, "pdfPageIndex": pi, "rawFrom": raw_from, "rawTo": raw_to,
         "bbox": rbox(union_boxes([l["bbox"] for l in lines])), "text": text,
         "evidence": [_ev(l, pi) for l in lines], "lineIds": sorted(l["id"] for l in lines)}
    s.update(extra)
    return s


def union_boxes(bs):
    return [min(b[0] for b in bs), min(b[1] for b in bs), max(b[2] for b in bs), max(b[3] for b in bs)]


def _mention_dates(text):
    """Raw (d, m, y) dates printed in a non-statement line."""
    out = []
    for m in _M_NUM.finditer(text):
        r = _raw(m, 1)
        if r:
            out.append(r)
    for m in _M_NAME.finditer(text):
        mo = _MONTH_NO[m.group(3).lower()]
        for g in (1, 2):
            if m.group(g) and 1 <= int(m.group(g)) <= 31:
                out.append((int(m.group(g)), mo, None))
    for m in _M_END.finditer(text):
        mo = _MONTH_NO[m.group(1).lower()]
        out.append((_month_end(2001, mo), mo, None))  # day fixed below once the year is known
    return out


def _month_end(y, mo):
    nx = _dt.date(y + (mo == 12), mo % 12 + 1, 1)
    return (nx - _dt.timedelta(days=1)).day


def collect_statements(all_facts):
    """-> (statements, mentions) over all pages; dates still raw (year may be None)."""
    stmts, mentions = [], []
    for pi, facts in enumerate(all_facts):
        W, H = facts["size"]
        lines = _visible_lines(facts)
        used = set()
        # cover: page 0, large type
        if pi == 0:
            big = [l for l in lines if l["size"] >= COVER_MIN_SIZE]
            text, offs = _joined(big)
            for m in _COVER_S.finditer(text):
                ls = _lines_for(m.span(), offs, big)
                if _NOT_VALIDITY.search(" ".join(l["text"] for l in ls)):
                    continue
                stmts.append(_stmt("cover", pi, _raw(m, 1), _raw(m, 4), ls, m.group(0),
                                   size=max(l["size"] for l in ls)))
                used.update(l["id"] for l in ls)
        # footer sentence + page rules (any page; the legal text repeats)
        text, offs = _joined(lines)
        for m in _FOOTER_S.finditer(text):
            ls = _lines_for(m.span(), offs, lines)
            stmts.append(_stmt("footer", pi, _raw(m, 1), _raw(m, 4), ls, m.group(0)))
            used.update(l["id"] for l in ls)
        for m in _RULE_S.finditer(text):
            a = int(m.group(1))
            if m.group(2):
                printed = [str(x) for x in range(a, int(m.group(2)) + 1)] if 0 <= int(m.group(2)) - a <= 50 else []
            elif m.group(3):
                printed = [str(a), m.group(3)]
            else:
                printed = [str(a)]
            r = _raw(m, 4)
            if not printed or not r:
                continue
            ls = _lines_for(m.span(), offs, lines)
            stmts.append(_stmt("page_rule", pi, None, r, ls, m.group(0), printedLabels=printed))
            used.update(l["id"] for l in ls)
        # in-page stamps ("PONUDBA VELJA [OD ..] DO ..", possibly over 2-3 lines)
        for i, l in enumerate(lines):
            if l["id"] in used or not re.search(r"velja", l["text"], re.I):
                continue
            ch = [c for c in _chain(lines, i) if c["id"] not in used]
            text, offs = _joined(ch)
            m = _INPAGE_S.search(text)
            if not m or m.start() >= len(l["text"]):
                continue
            ls = _lines_for(m.span(), offs, ch)
            if _NOT_VALIDITY.search(" ".join(c["text"] for c in ls)):
                continue
            stmts.append(_stmt("in_page", pi, _raw(m, 1), _raw(m, 4), ls, m.group(0)))
            used.update(c["id"] for c in ls)
        # page headers
        for l in lines:
            if l["id"] in used or l["bbox"][1] > H * HEADER_BAND or l["size"] < HEADER_MIN_SIZE:
                continue
            m = _HEADER_S.search(l["text"])
            if not m:
                continue
            pre = l["text"][m.start() - 1] if m.start() else " "
            if pre.isalpha() and not (m.group(1) and pre.isupper()):
                continue
            r = _raw(m, 2)
            if r and not _NOT_VALIDITY.search(l["text"]):
                stmts.append(_stmt("page_header", pi, None, r, [l], m.group(0)))
                used.add(l["id"])
        # remaining dated lines: mentions ("do konca" may wrap onto the next line)
        for i, l in enumerate(lines):
            if l["id"] in used:
                continue
            ls = [l]
            ds = _mention_dates(l["text"])
            if not ds and re.search(r"\bdo\s+konca\s*$", l["text"], re.I):
                ls = _chain(lines, i, 2)
                ds = _mention_dates(" ".join(c["text"] for c in ls))
            if ds:
                mentions.append({"pdfPageIndex": pi, "rawDates": ds, "bbox": rbox(union_boxes([c["bbox"] for c in ls])),
                                 "text": " ".join(c["text"] for c in ls), "size": l["size"],
                                 "evidence": [_ev(c, pi) for c in ls]})
    return stmts, mentions


def furniture_line_ids(meta, facts, page_index):
    """Ids of the page's text lines that are publication furniture, not offer copy (1.3.1):
    every line the pipeline itself read as a validity statement (cover banner, footer
    sentence, page rule, page header, in-page stamp), plus the head of such a sentence -
    a line carrying the verb ("... VELJA") whose dates are the statement line printed
    directly below it or next to it on the same row. Text that is the evidence of a
    validity date cannot also be the name or the category of an offer."""
    stmt_ids = set()
    for s in meta.get("statements", []):
        if s["pdfPageIndex"] == page_index:
            stmt_ids.update(s.get("lineIds") or ())
    if not stmt_ids:
        return frozenset()
    out = set(stmt_ids)
    lines = _visible_lines(facts)
    dated = [l for l in lines if l["id"] in stmt_ids]
    for i, l in enumerate(lines):
        if l["id"] in out or not re.search(r"\bvelja\w*\b", l["text"], re.I):
            continue
        if any(c["id"] in stmt_ids for c in _chain(lines, i)[1:]) or any(_same_row(l, d) for d in dated):
            out.add(l["id"])
    return frozenset(out)


def heading_residues(meta, facts, page_index):
    """{line id: text} for page-header validity lines that also carry a section heading in
    the same text line ("NEGA IN RAZVAJANJE" + "DO TORKA 8. 12." set as one line): the
    line's text with the statement's own words removed. Only a residue that is plain words
    (no digit left) is offered; the statement part is never part of a category."""
    out = {}
    by_id = {l["id"]: l for l in facts["lines"]}
    for s in meta.get("statements", []):
        if s["pdfPageIndex"] != page_index or s["scope"] != "page_header":
            continue
        ids = s.get("lineIds") or ()
        if len(ids) != 1 or ids[0] not in by_id or not s.get("text"):
            continue
        full = by_id[ids[0]]["text"]
        if s["text"] not in full:
            continue
        rest = re.sub(r"\s+", " ", full.replace(s["text"], " ")).strip(" -–•|,.:")
        if len(rest) >= 4 and re.search(r"[A-Za-zČŠŽčšž]{3}", rest) and not re.search(r"\d", rest):
            out[ids[0]] = rest
    return out


def _same_row(head, stmt):
    """stmt continues head to the right on the same printed row (banner set in two type
    sizes: "... VELJA" | "OD SREDE 2. 12. 2026")."""
    a, b = head["bbox"], stmt["bbox"]
    ha, hb = a[3] - a[1], b[3] - b[1]
    if min(a[3], b[3]) - max(a[1], b[1]) < 0.5 * min(ha, hb):
        return False
    gap = b[0] - a[2]
    return -0.5 * ha <= gap <= 4.0 * max(ha, hb)


def _fev(s, field):
    """Evidence for one validity field of a statement (M5: kind=inferred when that field's
    year was not printed)."""
    return (s.get("fieldEvidence") or {}).get(field) or s["evidence"]


def _resolve_year(raw, base_year, base_month, end_of_month=False):
    if raw is None:
        return None
    d, mo, y = raw
    if y is None:
        if base_year is None:
            return None
        y = base_year + (1 if base_month and base_month >= 11 and mo <= 2 else 0)
    if end_of_month:
        d = _month_end(y, mo)
    return _iso(y, mo, d)


_CAT_NO = re.compile(r"(?<![\d.,/])(\d{1,2})\s?/\s?(\d{2})(?![\d.,/%])")


def _catalog_week(all_facts):
    """Catalog number "NN/YY" printed in large type on the cover (SPAR numbers its weekly
    catalogs by ISO week) -> (NN, YY), or None when absent or not unique."""
    if not all_facts:
        return None
    found = set()
    for l in _visible_lines(all_facts[0]):
        if l["size"] < COVER_MIN_SIZE:
            continue
        for m in _CAT_NO.finditer(l["text"]):
            nn, yy = int(m.group(1)), int(m.group(2))
            if 1 <= nn <= 53:
                found.add((nn, yy))
    return found.pop() if len(found) == 1 else None


def _pick_cover_window(covers, footers, week, notes):
    """1.4.1: several distinct cover windows (e.g. the catalog's own "velja od 21.10." next to a
    sticker-collection campaign "od 6.10. do 3.11.") are not automatically a conflict.
    A window is anchored as the catalog's own when
      - a catalog footer ("Cene izdelkov v katalogu veljajo od ...") starts on the same day
        (and ends on the same day, if the cover prints an end), or
      - its start falls in the ISO week of the cover's catalog number NN/YY.
    Exactly one anchored window -> it is the catalog window; the others are promotion-scoped.
    Zero or several anchored windows -> unchanged (the caller reports the disagreement).
    Returns (covers, promos)."""
    if len({(w["validFrom"], w["validTo"]) for w in covers}) < 2:
        return covers, []

    def anchors(w):
        out = []
        f = w["validFrom"]
        if f and any(ft["validFrom"] == f and (not w["validTo"] or w["validTo"] == ft["validTo"])
                     for ft in footers):
            out.append("footer")
        if f and week:
            iy, iw, _ = _dt.date.fromisoformat(f).isocalendar()
            if (iw, iy % 100) == week:
                out.append("catalog no. %d/%02d" % week)
        return out

    anc = [(w, anchors(w)) for w in covers]
    hit = [(w, a) for w, a in anc if a]
    if len(hit) != 1:
        return covers, []
    keep, why = hit[0]
    promos = [w for w, a in anc if not a]
    for p in promos:
        notes.append("cover window %s..%s %r treated as promotion-scoped; catalog window %s..%s (%s)"
                     % (p["validFrom"], p["validTo"], p["text"][:60], keep["validFrom"], keep["validTo"],
                        ", ".join(why)))
    return [keep], promos


def catalog_meta(all_facts):
    """all_facts: list of page facts for EVERY page of the PDF (index = pdfPageIndex)."""
    labels = {}
    for pi, facts in enumerate(all_facts):
        lab, _ = printed_label(facts, pi)
        if lab is not None:
            labels.setdefault(lab, pi)
    stmts, mentions = collect_statements(all_facts)

    # year base: explicit year of a cover/footer end date, else of any statement
    base_year = base_month = None
    for scopes in (("cover", "footer"), ("cover", "footer", "page_rule", "page_header", "in_page")):
        for s in stmts:
            if s["scope"] in scopes:
                for r in (s["rawTo"], s["rawFrom"]):
                    if r and r[2] and base_year is None:
                        base_year = r[2]
        if base_year is not None:
            break
    for s in stmts:
        if s["scope"] in ("cover", "footer") and s["rawFrom"]:
            base_month = s["rawFrom"][1]
            break
    for s in stmts:
        rt = s.pop("rawTo")
        rf = s["rawFrom"]
        # M5: a year the statement does not print is inferred; say so on its evidence
        # (per field: a printed validTo year keeps plain evidence when only validFrom is guessed)
        for n, r in (("validFrom", rf), ("validTo", rt)):
            if r and r[2] is None and base_year is not None:
                note = "year not printed for %s; inferred from the publication's printed year %d" % (
                    n, base_year)
                s.setdefault("fieldEvidence", {})[n] = [dict(e, kind="inferred", inference=note) for e in s["evidence"]]
        s["validTo"] = _resolve_year(rt, base_year, base_month)
        rf = s.pop("rawFrom")
        s["validFrom"] = _resolve_year(rf, base_year, base_month)
        if s["validFrom"] and s["validTo"] and s["validFrom"] > s["validTo"] and rf and rf[2] is None:
            s["validFrom"] = _resolve_year((rf[0], rf[1], int(s["validTo"][:4]) - 1), base_year, base_month)
    for mn in mentions:
        ds = []
        if base_year is not None and any(r[2] is None for r in mn["rawDates"]):
            note = "year not printed; inferred from the publication's printed year %d" % base_year
            mn["evidence"] = [dict(e, kind="inferred", inference=note) for e in mn["evidence"]]
        for (d, mo, y) in mn.pop("rawDates"):
            iso = _resolve_year((d, mo, y), base_year, base_month)
            if iso:
                ds.append(iso)
        mn["dates"] = sorted(set(ds))
    mentions = [mn for mn in mentions if mn["dates"]]
    # "do konca <month>" -> last day of the month (recomputed with the right year)
    for mn in mentions:
        m = _M_END.search(mn["text"])
        if m and base_year:
            mo = _MONTH_NO[m.group(1).lower()]
            y = base_year + (1 if base_month and base_month >= 11 and mo <= 2 else 0)
            mn["dates"] = sorted(set(mn["dates"]) | {_iso(y, mo, _month_end(y, mo))})

    # ---- catalog window = cover ∩ footer ---------------------------------
    def windows(scope):
        seen = {}
        for s in stmts:
            if s["scope"] == scope and (s["validFrom"] or s["validTo"]):
                seen.setdefault((s["validFrom"], s["validTo"]), s)
        return list(seen.values())

    covers, footers = windows("cover"), windows("footer")
    reasons, notes = [], []
    covers, promos = _pick_cover_window(covers, footers, _catalog_week(all_facts), notes)
    pkeys = {(p["validFrom"], p["validTo"]) for p in promos}
    for s in stmts:
        if s["scope"] == "cover" and (s["validFrom"], s["validTo"]) in pkeys:
            s["scope"] = "cover_promo"
    for s in promos:
        # 1.4.1: a cover window that is not the catalog's own is promotion/offer-scoped;
        # it stays visible to the per-tile logic as a dated mention on its page.
        mentions.append({"pdfPageIndex": s["pdfPageIndex"], "dates": sorted(d for d in (s["validFrom"], s["validTo"]) if d),
                         "bbox": s["bbox"], "text": s["text"], "size": s.get("size", 0.0), "evidence": s["evidence"]})
    for name, ws in (("cover", covers), ("footer", footers)):
        tos = {w["validTo"] for w in ws if w["validTo"]}
        frs = {w["validFrom"] for w in ws if w["validFrom"]}
        if len(tos) > 1 or len(frs) > 1:
            reasons.append("%s statements disagree: %s" % (name, sorted((w["validFrom"] or "", w["validTo"] or "") for w in ws)))
    src = [s for s in covers[:1] + footers[:1]]
    frm = to = None
    ev_from, ev_to = [], []
    for s in src:
        if s["validTo"]:
            if to is None:
                to, ev_to = s["validTo"], _fev(s, "validTo")
            elif s["validTo"] != to:
                reasons.append("cover validTo %s vs footer validTo %s" % (to, s["validTo"]))
            else:
                ev_to = ev_to + _fev(s, "validTo")
        if s["validFrom"]:
            if frm is None or s["validFrom"] > frm:
                if frm is not None:
                    notes.append("validFrom narrowed from %s to %s (later of cover/footer)" % (frm, s["validFrom"]))
                frm, ev_from = s["validFrom"], _fev(s, "validFrom")
            elif s["validFrom"] < frm:
                notes.append("validFrom %s ignored, later %s kept (cover/footer intersection)" % (s["validFrom"], frm))
            else:
                ev_from = ev_from + _fev(s, "validFrom")
    if frm and to and frm > to:
        reasons.append("empty window %s..%s" % (frm, to))
    status = "conflict" if reasons else ("ok" if frm and to else ("missing" if not (frm or to) else "incomplete"))
    vsrc = "+".join(x for x, ws in (("cover", covers), ("footer", footers)) if ws) or None

    meta = {"validFrom": {"value": frm, "evidence": ev_from} if frm and status != "conflict" else None,
            "validTo": {"value": to, "evidence": ev_to} if to and status != "conflict" else None,
            "validitySource": vsrc, "pageRules": [], "title": None,
            "resolution": {"status": status, "conflicts": reasons, "notes": notes},
            "statements": [], "dateMentions": mentions}

    # ---- page rules -> pdfPageIndex ----------------------------------------
    seen = set()
    for s in stmts:
        if s["scope"] != "page_rule" or not s["validTo"]:
            continue
        k = (tuple(s["printedLabels"]), s["validTo"])
        if k in seen:
            continue
        seen.add(k)
        pages = sorted(labels[p] for p in s["printedLabels"] if p in labels)
        unmapped = [p for p in s["printedLabels"] if p not in labels]
        meta["pageRules"].append({"printedLabels": s["printedLabels"], "pdfPages": pages, "validTo": s["validTo"],
                                  "unmappedLabels": unmapped, "evidence": _fev(s, "validTo")})
        if unmapped:
            notes.append("page rule labels %s not found as printed page numbers" % unmapped)
    for s in stmts:
        out = {k: s[k] for k in ("scope", "pdfPageIndex", "validFrom", "validTo", "text", "bbox", "evidence", "lineIds")}
        if s["scope"] == "page_rule":
            out["printedLabels"] = s["printedLabels"]
        if s.get("fieldEvidence"):
            out["fieldEvidence"] = s["fieldEvidence"]
        meta["statements"].append(out)

    # ---- loyalty programme (F2) ---------------------------------------------
    meta["loyaltyProgramme"], meta["loyaltyStatements"] = loyalty_programme(all_facts)

    # title: first big line on the cover page
    if all_facts:
        f0 = all_facts[0]
        span_by_id = {s["id"]: s for s in f0["spans"]}
        best = None
        for l in f0["lines"]:
            if abs(l["dir"][1]) > 0.05 or not re.search(r"[A-Za-zČŠŽčšž]{3}", l["text"]):
                continue
            sz = max(span_by_id[i]["size"] for i in l["spanIds"])
            if best is None or sz > best[0]:
                best = (sz, l)
        if best:
            meta["title"] = {"value": best[1]["text"], "evidence": [_ev(best[1], 0)]}
    return meta


# ----------------------------------------------------------------------------
# Loyalty programme (pipeline 1.1.0, F2)
#
# Publication level: the legal footer is one running text continued from page to
# page (a sentence may start on one page and end on the next), so the footer
# lines of all pages are joined in page order before matching. Rules:
#   marked_only    "(Ugodnosti pri) izdelkih, (ki so) označeni s SPAR plus, veljajo
#                  samo ob predložitvi ..." -> unmarked tiles need no card
#   all            "vse cene/ugodnosti ... SPAR plus" -> every tile needs the card
#   not_mentioned  "SPAR plus" printed nowhere in the publication
#   unclear        both rules, or the programme is mentioned without a rule
# Page/tile level: sentences such as "Promocija velja za imetnike SPAR plus
# kartice." or "Velja s SPAR plus kartico ob ..." printed outside the footer
# apply only to the offer tile they are unambiguously attached to (same
# attachment rule as in-page validity statements); a tile near one that is not
# attached to it cannot be decided (loyalty_undetermined).
# Tile labels ("s SPAR plus kartico") are tokens and are handled in parse.py.
# ----------------------------------------------------------------------------

FOOTER_BAND = 0.85          # footer lines start below this fraction of page height
FOOTER_MAX_SIZE = 7.0
FOOTER_MIN_WIDTH = 0.30     # x W
_LOY_MARKED = re.compile(r"označen\w*\s+s\s+SPAR\s*plus\W{0,3}\s*veljaj?\w*\s+samo\s+ob\s+predložitvi", re.I)
_LOY_ALL = re.compile(r"\bvs[ei]\w*\s+(?:cene|ugodnosti|popusti|izdelki|akcij\w*)\b[^.]{0,80}?SPAR\s*plus", re.I)
_LOY_MENTION = re.compile(r"SPAR\s*plus", re.I)
NATIVE_MARK_MAX_LEN = 45    # chars; same bound as segment's fine-print rule
LOOSE_BADGE_REACH = 150.0   # pt; an unbound loyalty label may belong to tiles this close
_LOY_STMT = re.compile(r"\bimetnik\w*\s+(?:SPAR\s*plus|kartic\w*\s+SPAR\s*plus)"
                       r"|\bvelja\w*\s+(?:samo\s+)?(?:s|z)\s+SPAR\s*plus\s+kartic\w*", re.I)


def _is_footer_line(l, W, H):
    return (l["bbox"][1] >= FOOTER_BAND * H and l["size"] <= FOOTER_MAX_SIZE
            and (l["bbox"][2] - l["bbox"][0]) >= FOOTER_MIN_WIDTH * W)


def loyalty_programme(all_facts):
    """-> (programme {rule, evidence, detail}, in-page loyalty statements)."""
    stream, mentioned, stmts = [], [], []
    native = 0
    for pi, facts in enumerate(all_facts):
        W, H = facts["size"]
        body = []
        for l in _visible_lines(facts):
            if _is_footer_line(l, W, H):
                stream.append(dict(l, pi=pi))
            else:
                body.append(l)
                # a short label line outside the footer is a machine-readable mark;
                # long running text (terms, statements) is not
                if _LOY_MENTION.search(l["text"]) and len(clean_text(l["text"])) <= NATIVE_MARK_MAX_LEN:
                    native += 1
            if not mentioned and _LOY_MENTION.search(l["text"]):
                mentioned.append(_ev(l, pi))
        text, offs = _joined(body)
        for m in _LOY_STMT.finditer(text):
            ls = _lines_for(m.span(), offs, body)
            stmts.append({"pdfPageIndex": pi, "text": m.group(0), "bbox": rbox(union_boxes([l["bbox"] for l in ls])),
                          "evidence": [_ev(l, pi) for l in ls]})
    text, offs = _joined(stream)
    found = {}
    for rule, rx in (("marked_only", _LOY_MARKED), ("all", _LOY_ALL)):
        m = rx.search(text)
        if m:
            found[rule] = [_ev(l, l["pi"]) for l in _lines_for(m.span(), offs, stream)]
    if len(found) == 1:
        rule = next(iter(found))
        prog = {"rule": rule, "evidence": found[rule], "detail": None}
    elif found:
        prog = {"rule": "unclear", "evidence": [e for v in found.values() for e in v],
                "detail": "publication states both a marked-items-only and an all-items loyalty rule"}
    elif mentioned:
        prog = {"rule": "unclear", "evidence": mentioned,
                "detail": "SPAR plus is printed but no publication-level loyalty rule was found"}
    else:
        prog = {"rule": "not_mentioned", "evidence": [], "detail": "SPAR plus is not printed in this publication"}
    prog["nativeMarks"] = native
    return prog, stmts


GLYPH_REACH = 20.0   # pt; outlined lettering this close to a tile may be that tile's mark


def _glyph_blockers(offer_boxes, glyph_art):
    """Tiles with outlined (vector) lettering on or next to them: the lettering may be a
    loyalty mark that is not machine-readable, so 'no mark printed' is not established."""
    out = {}
    for gi, gb in offer_boxes.items():
        near = [g for g in glyph_art if box_gap(g, gb) <= GLYPH_REACH]
        if near:
            g = near[0]
            out[gi] = ("loyalty_undetermined:tile carries outlined (vector) lettering at "
                       "[%.0f,%.0f,%.0f,%.0f] that may be a SPAR plus mark; check the badge" % tuple(g))
    return out


def _derived_none_blockers(prog, offer_boxes, loose_badges, discount_tiles, page_marked):
    """Why a derived 'none' (marked-only rule, tile without a mark) is not proven, per tile.

    'none' from the marked-only rule needs (i) every loyalty label on the page bound to
    a tile: an unbound label within LOOSE_BADGE_REACH of a tile may be that tile's mark
    (if it could belong to several tiles it is open for all of them); (ii) the
    publication's marks to be machine-readable: at least one native mark outside the
    footer, else marks may be artwork; (iii) the tile's structure not to contradict it:
    regular + lower price + percent on a page whose marks are not proven to be text (no
    tile on the page carries a native mark) may be a card discount with a graphic mark."""
    out = {}
    if not prog.get("nativeMarks"):
        for gi in offer_boxes:
            out[gi] = "loyalty_undetermined:the publication prints no machine-readable SPAR plus " \
                      "mark outside its terms; marks may be artwork"
        return out
    for b in loose_badges:
        near = [gi for gi, gb in offer_boxes.items() if box_gap(b["bbox"], gb) <= LOOSE_BADGE_REACH]
        for gi in near:
            out.setdefault(gi, "loyalty_undetermined:unbound loyalty label %r %s" % (
                b["text"], "may belong to this tile" if len(near) == 1 else "may belong to this or a neighbouring tile"))
    for gi in discount_tiles:
        if gi in offer_boxes and not page_marked:
            out.setdefault(gi, "loyalty_undetermined:regular price, lower price and percent without any "
                               "machine-readable mark on this page; the card requirement is unknown")
    return out


def resolve_page_loyalty(meta, page_index, size, offer_boxes, loose_badges=(), discount_tiles=(),
                         page_marked=False, glyph_art=()):
    """Per-tile loyalty context for tiles WITHOUT a printed loyalty/coupon/app label.

    Returns {group_index: (value, evidence, flags)}; value None means undetermined
    (flag loyalty_undetermined with a detail after ':')."""
    W, H = size
    prog = meta.get("loyaltyProgramme") or {"rule": "unclear", "evidence": [], "detail": "no programme detected"}
    blockers = _derived_none_blockers(prog, offer_boxes, loose_badges, discount_tiles, page_marked) \
        if prog["rule"] == "marked_only" else {}
    # 1.4.0: both derived-'none' rules (marked-only, not mentioned) assume an absent mark
    # would be readable; outlined lettering near the tile breaks that assumption
    if prog["rule"] in ("marked_only", "not_mentioned"):
        for gi, why in _glyph_blockers(offer_boxes, glyph_art).items():
            blockers.setdefault(gi, why)
    stmts = [s for s in meta.get("loyaltyStatements", []) if s["pdfPageIndex"] == page_index]
    attached, unclear = {}, {}
    for k, s in enumerate(stmts):
        c = statement_candidates(s["bbox"], offer_boxes, W, H)
        if len(c) == 1:
            attached.setdefault(c[0], []).append(k)
        for gi in c if len(c) > 1 else ():
            unclear.setdefault(gi, []).append(k)
    out = {}
    for gi, gb in offer_boxes.items():
        mine = attached.get(gi, [])
        if mine:
            evs = [e for k in mine for e in stmts[k]["evidence"]]
            out[gi] = ("spar_plus", evs, [])
            continue
        near = [stmts[k] for k in range(len(stmts))
                if k in unclear.get(gi, []) or _gap_w(stmts[k]["bbox"], gb, W) <= STATEMENT_RADIUS]
        if near:
            out[gi] = (None, [], ["loyalty_undetermined:statement %r may apply to this tile" % near[0]["text"]])
        elif gi in blockers:
            out[gi] = (None, [], [blockers[gi]])
        elif prog["rule"] == "marked_only":
            out[gi] = ("none", list(prog["evidence"]) + [
                {"bbox": rbox(gb), "text": "no SPAR plus mark on this tile; publication: loyalty terms apply "
                                           "only to marked items", "method": "derived", "kind": "inferred",
                 "pdfPageIndex": page_index}], [])
        elif prog["rule"] == "all":
            out[gi] = ("spar_plus", list(prog["evidence"]), [])
        elif prog["rule"] == "not_mentioned":
            out[gi] = ("none", [{"bbox": rbox(gb), "text": "no loyalty programme printed in this publication",
                                 "method": "derived", "kind": "inferred", "pdfPageIndex": page_index}], [])
        else:
            out[gi] = (None, [], ["loyalty_undetermined:" + (prog.get("detail") or "publication loyalty rule unclear")])
    return out


def _field(value, evidence):
    return {"value": value, "evidence": evidence} if value else None


def page_base_validity(meta, page_index):
    """Catalog window refined by page rules / page headers -> (validity, flags)."""
    flags = []
    res = meta.get("resolution") or {}
    if res.get("status") == "conflict":
        flags.append("validity_conflict:catalog " + "; ".join(res.get("conflicts", [])))
    vf, vt = meta.get("validFrom"), meta.get("validTo")
    out = {"validFrom": vf, "validTo": vt, "validitySource": "catalog"}
    rules = [r for r in meta.get("pageRules", []) if page_index in r["pdfPages"]]
    if any(r.get("unmappedLabels") for r in meta.get("pageRules", [])) and not rules:
        flags.append("validity_scope_unclear:page rule printed labels not mapped to pages")
    rule_to = sorted({r["validTo"] for r in rules})
    if len(rule_to) > 1:
        flags.append("validity_conflict:page rules %s" % rule_to)
    headers = [s for s in meta.get("statements", []) if s["scope"] == "page_header"
               and s["pdfPageIndex"] == page_index and s["validTo"]]
    hdr_to = sorted({s["validTo"] for s in headers})
    if len(hdr_to) > 1:
        flags.append("validity_conflict:page headers %s" % hdr_to)
    if rules and len(rule_to) == 1:
        out["validTo"] = {"value": rule_to[0], "evidence": rules[0]["evidence"]}
        out["validitySource"] = "page_rule"
        if hdr_to and hdr_to != rule_to:
            flags.append("validity_conflict:page header %s vs page rule %s" % (hdr_to[0], rule_to[0]))
    elif len(hdr_to) == 1:
        out["validTo"] = {"value": hdr_to[0], "evidence": headers[0]["evidence"]}
        out["validitySource"] = "page_rule"
    f = (out["validFrom"] or {}).get("value")
    t = (out["validTo"] or {}).get("value")
    if f and t and t < f:
        flags.append("validity_conflict:page validTo %s before catalog validFrom %s" % (t, f))
    return out, flags


def _gap_w(a, b, W):
    return box_gap(a, b) / W


def _in_column_below(sb, b):
    """Tile box b starts below statement box sb and overlaps at least half its width."""
    ov = min(sb[2], b[2]) - max(sb[0], b[0])
    return ov >= 0.5 * (sb[2] - sb[0]) and b[1] >= sb[3] - 1


def statement_candidates(sb, offer_boxes, W, H):
    """Offer tiles an in-page statement may belong to. Stamps are printed beside, under or
    at the top of their tile, and a tile's text box may sit far below its stamp, so:
    one touching tile -> that tile; otherwise the nearest tile(s) within ATTACH_MAX plus
    the first tile below in the statement's column (within COLUMN_MAX)."""
    ds = sorted((_gap_w(sb, b, W), gi) for gi, b in offer_boxes.items())
    touching = [gi for d, gi in ds if d <= TOUCH]
    if len(touching) == 1:
        return touching
    cands = set(touching)
    if not touching and ds and ds[0][0] <= ATTACH_MAX:
        cands.add(ds[0][1])
        if len(ds) > 1 and ds[1][0] - ds[0][0] < ATTACH_MARGIN:
            cands.add(ds[1][1])
    below = sorted((b[1] - sb[3], gi) for gi, b in offer_boxes.items() if _in_column_below(sb, b))
    if below and below[0][0] / H <= COLUMN_MAX:
        cands.add(below[0][1])
    return sorted(cands)


def _mention_targets(m, offer_boxes, headings, W, H):
    """Tiles a date mention may refer to: a section heading (large, wide line) covers the
    tiles below it up to the next heading; any other mention covers tiles within
    MENTION_RADIUS."""
    mb = m["bbox"]
    if m.get("size", 0) >= HEADER_MIN_SIZE and (mb[2] - mb[0]) >= HEADING_MIN_WIDTH * W:
        nxt = min([h["bbox"][1] for h in headings if h["bbox"][1] > mb[1]] + [H])
        return [gi for gi, b in offer_boxes.items() if b[1] >= mb[1] and b[1] < nxt]
    return [gi for gi, b in offer_boxes.items() if box_gap(mb, b) / H <= MENTION_RADIUS]


def resolve_page_validity(meta, page_index, size, offer_boxes):
    """Per-tile validity for one page.

    offer_boxes: {group_index: bbox} of the page's offer groups (not non_offer).
    Returns {group_index: (validity, flags)}; flags use the reasons
    validity_conflict / validity_scope_unclear with a detail after ':'."""
    W, H = size
    base, base_flags = page_base_validity(meta, page_index)
    cat_f = (meta.get("validFrom") or {}).get("value")
    cat_t = (meta.get("validTo") or {}).get("value")
    stmts = [s for s in meta.get("statements", []) if s["scope"] == "in_page" and s["pdfPageIndex"] == page_index]
    mentions = [m for m in meta.get("dateMentions", []) if m["pdfPageIndex"] == page_index]
    headings = [m for m in mentions if m.get("size", 0) >= HEADER_MIN_SIZE
                and (m["bbox"][2] - m["bbox"][0]) >= HEADING_MIN_WIDTH * W]
    attached, unclear = {}, {}
    for k, s in enumerate(stmts):
        c = statement_candidates(s["bbox"], offer_boxes, W, H)
        if len(c) == 1:
            attached.setdefault(c[0], []).append(k)
        for gi in c if len(c) > 1 else ():
            unclear.setdefault(gi, []).append(k)
    mtargets = {gi: [] for gi in offer_boxes}
    orphans = []
    for m in mentions:
        tg = _mention_targets(m, offer_boxes, headings, W, H)
        for gi in tg:
            mtargets[gi].append(m)
        if not tg and not _NOT_VALIDITY.search(m["text"]):
            orphans.append(m)
    # A date mention that is near no tile (e.g. a "do konca novembra" line in the page
    # artwork) may govern any tile on the page: its scope cannot be decided.
    out = {}
    for gi, gb in offer_boxes.items():
        v = dict(base)
        flags = list(base_flags)
        mine = [stmts[k] for k in attached.get(gi, [])]
        wins = sorted({(s["validFrom"] or "", s["validTo"]) for s in mine})
        if len(wins) > 1:
            flags.append("validity_conflict:tile statements %s" % wins)
        elif wins:
            s = mine[0]
            v["validTo"] = {"value": s["validTo"], "evidence": _fev(s, "validTo")}
            if s["validFrom"]:
                v["validFrom"] = {"value": s["validFrom"], "evidence": _fev(s, "validFrom")}
            v["validitySource"] = "offer"
            f, t = s["validFrom"] or cat_f, s["validTo"]
            if cat_f and cat_t and t and (t < cat_f or (f and f > cat_t)):
                flags.append("validity_conflict:tile statement %s..%s outside catalog window %s..%s"
                             % (f, t, cat_f, cat_t))
        gf = (v["validFrom"] or {}).get("value")
        gt = (v["validTo"] or {}).get("value")
        for k, s in enumerate(stmts):
            if k in attached.get(gi, []):
                continue
            if k not in unclear.get(gi, []) and _gap_w(s["bbox"], gb, W) > STATEMENT_RADIUS:
                continue
            sf = s["validFrom"] or gf
            if (sf, s["validTo"]) != (gf, gt):
                flags.append("validity_scope_unclear:statement %r (%s..%s) may apply to this tile"
                             % (s["text"], sf, s["validTo"]))
        for m in mtargets[gi]:
            if [d for d in m["dates"] if d not in (gf, gt)]:
                flags.append("validity_scope_unclear:date mention %r near this tile" % m["text"][:80])
        for m in orphans:
            if [d for d in m["dates"] if d not in (gf, gt)]:
                flags.append("validity_scope_unclear:date mention %r on this page" % m["text"][:80])
        out[gi] = (v, flags)
    return out
