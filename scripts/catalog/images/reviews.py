"""Merge independent visual reviews (handover/s7-final/images/reviews/<phase>-<reviewer>-<part>.jsonl).

Each line: {"tile": "<sheet>#<n>", "defects": [...], "meets_standard": bool, "confidence": "...", "note": "..."}.
Tiles map to productIds via <sheets dir>/index.json. Output: per product the reviewer verdicts and a consensus
  pass      every reviewer: meets_standard and no defects
  fail      at least one reviewer saw a defect (union; conservative: one reviewer is enough to block "clean")
  unreviewed fewer than 2 reviews
"""
from __future__ import annotations

import json
import pathlib
from collections import Counter, defaultdict

CODES = ("cut_off", "partial_product", "wrong_product", "neighbour_contamination", "price_badge", "text_contamination",
         "coloured_background", "inconsistent_transparency", "excess_empty_space", "tiny", "over_enlarged", "low_res",
         "name_mismatch")
# Defects that make an image unsafe to show at all (mis-association / clipped): never published, fallback instead.
BLOCKING = {"cut_off", "partial_product", "wrong_product", "name_mismatch"}


def load(reviews_dir: str | pathlib.Path, phase: str, sheets_dir: str | pathlib.Path) -> dict[str, list[dict]]:
    index = json.loads((pathlib.Path(sheets_dir) / "index.json").read_text(encoding="utf-8"))
    by_pid: dict[str, list[dict]] = defaultdict(list)
    for f in sorted(pathlib.Path(reviews_dir).glob(f"{phase}-R*.jsonl")):
        reviewer = f.stem.split("-")[1]
        seen = set()
        for line in f.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            t = r["tile"].replace(".png", "")
            if t not in index or (reviewer, t) in seen:
                continue
            seen.add((reviewer, t))
            defects = sorted({d for d in r.get("defects", []) if d in CODES})
            by_pid[index[t]["productId"]].append({"reviewer": reviewer, "defects": defects,
                                                   "pass": bool(r.get("meets_standard")) and not defects,
                                                   "confidence": r.get("confidence"), "note": r.get("note", "")})
    return by_pid


def consensus(revs: list[dict]) -> dict:
    if len({r["reviewer"] for r in revs}) < 2:
        return {"verdict": "unreviewed", "defects": sorted({d for r in revs for d in r["defects"]})}
    union = sorted({d for r in revs for d in r["defects"]})
    both = sorted(set.intersection(*[set(r["defects"]) for r in revs]))
    verdict = "pass" if all(r["pass"] for r in revs) else "fail"
    return {"verdict": verdict, "defects": union, "agreed": both, "blocking": sorted(BLOCKING & set(union))}


def stats(by_pid: dict[str, list[dict]], total: int) -> str:
    cons = {p: consensus(v) for p, v in by_pid.items()}
    n = len(cons)
    lines = [f"products reviewed {n}/{total} (>=2 independent reviews: {sum(c['verdict'] != 'unreviewed' for c in cons.values())})"]
    v = Counter(c["verdict"] for c in cons.values())
    lines.append("consensus: " + ", ".join(f"{k} {c}/{n}" for k, c in v.most_common()))
    lines.append("any reviewer passes: %d/%d; all reviewers pass: %d/%d" % (
        sum(any(r["pass"] for r in revs) for revs in by_pid.values()), n, v.get("pass", 0), n))
    agree = sum(len({r["pass"] for r in revs}) == 1 for revs in by_pid.values())
    lines.append(f"reviewer agreement on pass/fail: {agree}/{n}")
    lines.append("defect | flagged by >=1 reviewer | by all reviewers")
    for code in CODES:
        a = sum(code in c["defects"] for c in cons.values())
        b = sum(code in c.get("agreed", []) for c in cons.values())
        if a:
            lines.append(f"  {code:26s} {a:4d}/{n}  {b:4d}/{n}")
    return "\n".join(lines)
