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

from .util import clean_text, rbox

_WD = r"(?:ponedeljka|torka|srede|četrtka|petka|sobote|nedelje|ponedeljek|torek|sreda|četrtek|petek|sobota|nedelja)"
_D = r"(\d{1,2})\s*\.\s*(\d{1,2})\s*\.?"
_YEAR = re.compile(r"\b(20\d\d)\b")
_COVER = re.compile(r"velja\s+(?:samo\s+v\s+[^.]{0,60}?\s+)?od\s+(?:" + _WD + r",?\s+)?" + _D
                    + r"(?:\s*(20\d\d))?\s*,?\s*(?:do\s+(?:" + _WD + r",?\s+)?" + _D + r"(?:\s*(20\d\d))?)?", re.I)
_FOOTER = re.compile(r"veljajo\s+od\s+(?:" + _WD + r",?\s+)?" + _D + r".{0,120}?najkasneje\s+do\s+(?:"
                     + _WD + r",?\s+)?" + _D + r"(?:\s*(20\d\d))?", re.I)
_RULE = re.compile(r"strani\s+označen\w*\s+s\s+št\.\s*(\d{1,3})(?:\s*[–-]\s*(\d{1,3})|\s+in\s+(\d{1,3}))?"
                   r"[^.]{0,40}?\bdo\s+(?:" + _WD + r",?\s+)?" + _D + r"(?:\s*(20\d\d))?", re.I)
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


def page_heading(facts):
    """Largest horizontal text line in the top quarter (category heading), or None."""
    W, H = facts["size"]
    span_by_id = {s["id"]: s for s in facts["spans"]}
    best = None
    for l in facts["lines"]:
        if abs(l["dir"][1]) > 0.05:
            continue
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


def catalog_meta(all_facts):
    """all_facts: list of page facts for EVERY page of the PDF (index = pdfPageIndex)."""
    cover, footer, rules, title = None, None, [], None
    labels = {}
    for pi, facts in enumerate(all_facts):
        lab, _ = printed_label(facts, pi)
        if lab is not None:
            labels.setdefault(lab, pi)
        lines = sorted(_page_text(facts), key=lambda l: (l["bbox"][1], l["bbox"][0]))
        text, offs = _joined(lines)
        if cover is None:
            m = _COVER.search(text)
            if m:
                cover = (pi, m, _lines_for(m.span(), offs, lines), text)
        if footer is None:
            m = _FOOTER.search(text)
            if m:
                footer = (pi, m, _lines_for(m.span(), offs, lines), text)
        for m in _RULE.finditer(text):
            rules.append((pi, m, _lines_for(m.span(), offs, lines)))
    meta = {"validFrom": None, "validTo": None, "pageRules": [], "title": None}

    def year_near(m, text):
        ys = _YEAR.findall(text[m.start(): m.end() + 300])
        return int(ys[0]) if ys else None

    frm = to = None
    ev_from, ev_to = [], []
    if cover:
        pi, m, ls, text = cover
        y = year_near(m, text)
        if m.group(4) and m.group(5):
            to = (int(m.group(6) or y or 0), int(m.group(5)), int(m.group(4)))
            ev_to = [_ev(l, pi) for l in ls]
        frm = (int(m.group(3) or y or 0), int(m.group(2)), int(m.group(1)))
        ev_from = [_ev(l, pi) for l in ls]
    if footer:
        pi, m, ls, text = footer
        y = year_near(m, text)
        fto = (int(m.group(5) or y or 0), int(m.group(4)), int(m.group(3)))
        ffrm = (fto[0], int(m.group(2)), int(m.group(1)))
        if to is None:
            to, ev_to = fto, [_ev(l, pi) for l in ls]
        if frm is None:
            frm, ev_from = ffrm, [_ev(l, pi) for l in ls]
    year = next((x[0] for x in (to, frm) if x and x[0]), 0)
    if frm and frm[0] == 0:
        frm = (year, frm[1], frm[2])
    if to and to[0] == 0:
        to = (year, to[1], to[2])
    if frm and to and (frm[1], frm[2]) > (to[1], to[2]) and frm[0] == to[0]:
        frm = (to[0] - 1, frm[1], frm[2])
    if frm and frm[0]:
        meta["validFrom"] = {"value": _iso(*frm), "evidence": ev_from}
    if to and to[0]:
        meta["validTo"] = {"value": _iso(*to), "evidence": ev_to}

    for pi, m, ls in rules:
        a = int(m.group(1))
        if m.group(2):
            printed = [str(x) for x in range(a, int(m.group(2)) + 1)]
        elif m.group(3):
            printed = [str(a), m.group(3)]
        else:
            printed = [str(a)]
        y = int(m.group(6)) if m.group(6) else year
        d_to = _iso(y, m.group(5), m.group(4))
        if not d_to:
            continue
        pages = sorted(labels[p] for p in printed if p in labels)
        meta["pageRules"].append({"printedLabels": printed, "pdfPages": pages, "validTo": d_to,
                                  "evidence": [_ev(l, pi) for l in ls]})
    # dedupe identical rules (footer repeats on every page)
    seen, uniq = set(), []
    for r in meta["pageRules"]:
        k = (tuple(r["printedLabels"]), r["validTo"])
        if k in seen:
            continue
        seen.add(k)
        uniq.append(r)
    meta["pageRules"] = uniq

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


def header_rule(facts, page_index, year):
    """'DO TORKA 15. 12.' printed in the top band of a page -> (iso validTo, evidence)."""
    W, H = facts["size"]
    span_by_id = {s["id"]: s for s in facts["spans"]}
    for l in sorted(facts["lines"], key=lambda l: (l["bbox"][1], l["bbox"][0])):
        b = l["bbox"]
        if b[1] > H * 0.12 or abs(l["dir"][1]) > 0.05:
            continue
        sz = max(span_by_id[i]["size"] for i in l["spanIds"])
        if sz < 12:
            continue
        m = _HEADER.search(l["text"])
        if not m:
            continue
        y = int(m.group(3)) if m.group(3) else year
        iso = _iso(y, m.group(2), m.group(1))
        if iso:
            return iso, _ev(l, page_index)
    return None, None


def page_validity(meta, facts, page_index):
    """Resolve validFrom/validTo for offers on one page (no per-offer override here)."""
    vf, vt = meta.get("validFrom"), meta.get("validTo")
    year = int(vt["value"][:4]) if vt and vt.get("value") else None
    out = {"validFrom": vf, "validTo": vt, "validitySource": "catalog"}
    hdr, hev = header_rule(facts, page_index, year) if year else (None, None)
    if hdr:
        out["validTo"] = {"value": hdr, "evidence": [hev]}
        out["validitySource"] = "page_rule"
        return out
    for r in meta.get("pageRules", []):
        if page_index in r["pdfPages"]:
            out["validTo"] = {"value": r["validTo"], "evidence": r["evidence"]}
            out["validitySource"] = "page_rule"
            return out
    return out
