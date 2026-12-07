"""Shared helpers: canonical JSON, hashing, geometry, Slovenian number parsing.

Everything here is pure and deterministic. PDF text handled by these helpers is
untrusted data; nothing in it is ever interpreted as an instruction.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata

PIPELINE_VERSION = "1.0.0"
RECORD_SCHEMA = "sparko.extract.record/1"
RUN_SCHEMA = "sparko.extract.run/1"
PAGE_SCHEMA = "sparko.extract.page/1"


def dumps_line(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def write_atomic(path: str, data: str) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(data)
    os.replace(tmp, path)


def write_atomic_bytes(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def r1(v: float) -> float:
    """Round coordinates to 0.1 pt so outputs are stable across platforms."""
    return round(float(v) + 0.0, 1)


def rbox(b) -> list:
    return [r1(b[0]), r1(b[1]), r1(b[2]), r1(b[3])]


def union(boxes) -> list:
    boxes = [b for b in boxes if b]
    if not boxes:
        return None
    return [min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes)]


def center(b):
    return ((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0)


def contains(outer, inner, tol=0.0) -> bool:
    return (inner[0] >= outer[0] - tol and inner[1] >= outer[1] - tol
            and inner[2] <= outer[2] + tol and inner[3] <= outer[3] + tol)


def point_in(b, p, tol=0.0) -> bool:
    return b[0] - tol <= p[0] <= b[2] + tol and b[1] - tol <= p[1] <= b[3] + tol


def area(b) -> float:
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def inter(a, b) -> float:
    return area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])])


def box_gap(a, b) -> float:
    """Euclidean gap between two rectangles (0 if they overlap)."""
    dx = max(0.0, max(a[0], b[0]) - min(a[2], b[2]))
    dy = max(0.0, max(a[1], b[1]) - min(a[3], b[3]))
    return (dx * dx + dy * dy) ** 0.5


def nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s)


def clean_text(s: str) -> str:
    s = nfc(s).replace("­", "").replace(" ", " ").replace(" ", " ").replace(" ", " ")
    s = s.replace("\t", " ").replace("\n", " ")
    return re.sub(r"\s+", " ", s).strip()


_AMOUNT = re.compile(r"^(\d{1,4})(?:[.](\d{3}))?,(\d{2}|-|–)$")


def parse_amount(s: str):
    """'1,99' -> 199, '69,-' -> 6900, '1.299,00' -> 129900; else None."""
    s = s.strip().rstrip("€").strip()
    m = _AMOUNT.match(s)
    if not m:
        return None
    euros = int(m.group(1) + (m.group(2) or ""))
    cents = 0 if m.group(3) in ("-", "–") else int(m.group(3))
    return euros * 100 + cents


AMOUNT_RE = r"\d{1,4}(?:\.\d{3})?,(?:\d{2}|-|–)"
