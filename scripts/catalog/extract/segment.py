"""S3 segmentation: typed tokens -> offer groups.

Anchors are headline PRICE tokens. Small labels (redna cena, PC, SPAR plus,
percent badges, multibuy marks...) attach to the nearest anchor when the
nearest is clearly nearer than the runner-up. Product name blocks (bold lines
plus their descriptor lines) are associated with anchors by a directional
layout cost, greedily and one-to-one; a pairing is only "unique" when both
sides' next-best alternatives are clearly worse. Everything that is not unique
is flagged so S6 sends the record to review instead of guessing.
"""
from __future__ import annotations

import re

from .rules import apply_text_rules
from .util import AMOUNT_RE, box_gap, center, clean_text, contains, parse_amount, point_in, union

LABEL_LIMIT = 30.0        # max gap from a small label to its price
PERCENT_LIMIT = 25.0      # max gap from a percent badge to its price (direct attach)
FAR_PERCENT_LIMIT = 150.0  # percent attached by discount arithmetic only
NAME_LIMIT = 120.0        # max gap from a name block to its price
COMPETING_NAME_GAP = 6.0  # unassigned name block this close to an offer -> ambiguous
GIANT_PERCENT_SIZE = 30.0  # percent badges this large never attach directly
BESIDE_PERCENT_GAP = 40.0  # giant badge printed beside its price box (tile part)
AMBIGUOUS_NEIGHBOUR_GAP = 40.0  # unassigned block this close to an ambiguous offer -> review
SAT_TYPES = ("REGULAR", "PC", "UNIT", "LOYALTY", "PERCENT", "MULTI_PLUS", "MULTI_X", "MULTI_BUY",
             "MULTI_PER", "APP", "STORE", "COUPON", "FROM", "RANGE", "INSTR", "POINTS")
# satellites whose wrong attachment would change a critical field
CRITICAL_SATS = ("REGULAR", "PERCENT", "LOYALTY", "COUPON", "APP", "MULTI_PLUS", "MULTI_X", "MULTI_BUY", "FROM")
RED = "#ed1c24"
_DIGITS_ONLY = re.compile(r"^[\d\s€%.,:;+*/=()\-–—]*$")  # numbers / symbols only, e.g. "€"


def _ambiguous(d1, d2, limit):
    return d2 is not None and d2 <= limit and d2 < max(1.5 * d1, d1 + 6.0)


def _strike_through(q, facts):
    """A drawn line crossing the interior of price q (strike-through)."""
    qb = q["bbox"]
    w, h = qb[2] - qb[0], qb[3] - qb[1]
    for x0, y0, x1, y1 in facts.get("strokes", []):
        ov = min(max(x0, x1), qb[2]) - max(min(x0, x1), qb[0])
        if ov < 0.5 * w:
            continue
        ym = (y0 + y1) / 2
        if qb[1] + 0.15 * h <= ym <= qb[3] - 0.15 * h:
            return True
    return False


def _old_label(q, tokens):
    """A regular-price label next to q: 'redna cena' (alone or with q's amount) or a
    'PC' (prior price) label printing the same amount."""
    for t in tokens:
        if box_gap(t["bbox"], q["bbox"]) > LABEL_LIMIT:
            continue
        if t["type"] == "REGULAR_LABEL":
            return True
        if t["type"] in ("REGULAR", "PC") and t.get("value") == q["value"]:
            return True
    return False


def _same_tile(p, q, facts):
    """Both prices inside one filled drawing (tile or price badge) smaller than half
    the page."""
    W, H = facts["size"]
    for r in facts.get("rects", []):
        b = r["bbox"]
        if (b[2] - b[0]) * (b[3] - b[1]) >= 0.5 * W * H:
            continue
        if contains(b, p["bbox"], 1) and contains(b, q["bbox"], 1):
            return True
    return False


def _pair_old_prices(prices, facts=None, tokens=()):
    """DESPAR-style layout: a smaller, higher price right next to the headline price may
    be the old (regular) price. 1.3.0: the pair is only made with positive evidence -
    a strike-through line over the smaller price or an adjacent regular-price label -
    AND both prices inside the same tile / badge drawing. Returns
    ({anchor_index: old_price_token}, consumed indices, unproven [(i, j)] candidate
    pairs that look like headline + old price but lack that evidence)."""
    old_of, consumed, unproven = {}, set(), []
    order = sorted(range(len(prices)), key=lambda i: -prices[i]["euroSize"])
    for i in order:
        if i in consumed:
            continue
        p = prices[i]
        best = None
        for j, q in enumerate(prices):
            if j == i or j in consumed or j in old_of:
                continue
            if q["euroSize"] > 0.85 * p["euroSize"]:
                continue
            if not (p["value"] < q["value"] < 3 * p["value"]):
                continue
            g = box_gap(p["bbox"], q["bbox"])
            if g > 1.6 * p["euroSize"]:
                continue
            if best is None or g < best[0]:
                best = (g, j)
        if best is None:
            continue
        q = prices[best[1]]
        proven = facts is not None and (_strike_through(q, facts) or _old_label(q, tokens))             and _same_tile(p, q, facts)
        if proven:
            old_of[i] = q
            consumed.add(best[1])
        else:
            unproven.append((i, best[1]))
    return old_of, consumed, unproven


def _line_size(line, span_by_id):
    ss = [span_by_id[i] for i in line["spanIds"]]
    return max(s["size"] for s in ss)


def _is_bold(line, span_by_id):
    ss = [span_by_id[i] for i in line["spanIds"] if span_by_id[i]["text"].strip()]
    n = sum(len(s["text"].strip()) for s in ss) or 1
    b = sum(len(s["text"].strip()) for s in ss if s["bold"])
    return b * 2 > n


# closed list of badge / banner phrases that are printed in name-like type but are
# never product names (matched on the whole line, case-insensitive)
_BADGE_LINE = re.compile(
    r"^\s*(CENEJE|CENEJ[EŠ]I?|PONUDBA VELJA.*|DO \d{1,2}\.\s*\d{1,2}\..*|OD \d{1,2}\.\s*\d{1,2}\..*|"
    r"V (INTER)?SPAR(IH|U)?.*|V HIPERMARKETIH.*|\d+\s*TOČ(K|KE|KA|K\.)|ZBIRAJ.*TOČ.*|NOVO|AKCIJA|"
    r"SUPER CENA|TOP CENA|NAJBOLJŠ[AI] CEN[AE]|GRATIS|\d+\s*\+\s*\d+|S SPAR PLUS KARTICO|"
    r"REDNA CENA.*|PC\s*\d.*|PRIHRANEK.*|PRIHRANITE.*|ZNIŽAN[AEIO]?( CEN[AE])?|FAVORITI?|ROČNO|IZDELANO|(S )?(SPAR PLUS )?KARTICO|EKSKLUZIVNO.*|SLOVENSKO (PIŠČANČJE|TELEČJE|SVINJSKO|GOVEJE|JAGNJEČJE) MESO|ODLIČNA KAKOVOST\*?|-?\d+\s*[–-]\s*\d+\s*°C)\s*$", re.I)
# running copy, not a name: bullet items and full sentences
_PROSE_LINE = re.compile(r"^\s*[•·▪\-–*]\s|^(?=(?:\S+\s+){6,}\S).*[.!?]\s*$")
_BADGE_RED = {"#ed1c24", "#ed1d24", "#e30613", "#e2001a"}


def name_blocks(facts, used_span_ids, furniture=frozenset()):
    """Chain candidate text lines into blocks; keep blocks with at least one bold line.
    Lines whose id is in `furniture` (validity statements and their heads, 1.3.1) are
    never name candidates."""
    W, H = facts["size"]
    spans = facts["spans"]
    span_by_id = {s["id"]: s for s in spans}
    # text blocks that hold a price / percent / label token are badges: their other
    # words ("CENEJE", "PONUDBA VELJA") are not product names
    badge_blocks = {span_by_id[i]["line"] for i in used_span_ids if i in span_by_id}
    badge_blocks = {facts["lines"][li]["block"] for li in badge_blocks}
    cands = []
    for line in facts["lines"]:
        if line["id"] in furniture:
            continue
        if line["block"] in badge_blocks and max(span_by_id[i]["size"] for i in line["spanIds"]) >= 9.5:
            # large words sharing a text block with a price/label token are badge words;
            # small type in the same block is the product copy printed next to the price
            continue
        if abs(line["dir"][1]) > 0.05 or line["dir"][0] <= 0:
            continue
        ss = [span_by_id[i] for i in line["spanIds"]]
        vis = [s for s in ss if s["size"] >= 4.0 and s["alpha"] > 0]
        if not vis or any(s["id"] in used_span_ids for s in ss):
            continue
        size = max(s["size"] for s in vis)
        text = clean_text("".join(s["text"] for s in vis))
        if not text or not (5.5 <= size <= 14.5):
            continue
        b = line["bbox"]
        # 1.5.0: a line in the bottom margin may be the last descriptor line of a tile that
        # ends there ("pakirano, 100 g"); it may only extend an existing block, never open one
        low = b[1] > H * 0.95
        if len(text) > 120 or _DIGITS_ONLY.match(text):
            continue
        if _BADGE_LINE.match(text) or _BADGE_LINE.match(text.replace(" ", "")) or _PROSE_LINE.match(text) or vis[0]["color"] in _BADGE_RED:
            continue
        cands.append({"line": line["id"], "bbox": list(b), "text": text, "size": size,
                      "bold": _is_bold(line, span_by_id), "color": vis[0]["color"], "low": low,
                      "spanIds": [s["id"] for s in vis]})
    cands.sort(key=lambda c: (c["bbox"][1], c["bbox"][0]))
    blocks = []
    for c in cands:
        b = c["bbox"]
        best = None
        for blk in blocks:
            last = blk["lines"][-1]
            lb = last["bbox"]
            gap = b[1] - lb[3]
            if not (-0.4 * max(c["size"], last["size"]) <= gap <= 0.7 * max(c["size"], last["size"]) + 2.0):
                continue
            if min(b[2], lb[2]) - max(b[0], lb[0]) <= 0:
                continue
            al = min(abs(b[0] - lb[0]), abs(b[2] - lb[2]),
                     abs((b[0] + b[2]) / 2 - (lb[0] + lb[2]) / 2))
            if al > 3.0:
                continue
            if c["color"] != last["color"]:
                continue
            # a bold line after descriptor lines starts a new product
            if c["bold"] and not last["bold"]:
                continue
            if c["low"] and c["bold"]:
                continue
            score = gap + al
            if best is None or score < best[0]:
                best = (score, blk)
        if best is None:
            if c["low"]:
                continue
            blocks.append({"lines": [c]})
        else:
            best[1]["lines"].append(c)
    out = []
    for blk in blocks:
        if not any(l["bold"] for l in blk["lines"]):
            continue
        blk["bbox"] = union([l["bbox"] for l in blk["lines"]])
        out.append(blk)
    out.sort(key=lambda b: (b["bbox"][1], b["bbox"][0]))
    for i, b in enumerate(out):
        b["id"] = i
    return out


def _cost(block_bbox, core_bbox, limit=NAME_LIMIT):
    g = box_gap(block_bbox, core_bbox)
    if g > limit:
        return None
    if core_bbox[2] <= block_bbox[0] + 0.5:      # price entirely left of the name
        return g * 2.0 + 40.0
    if core_bbox[3] <= block_bbox[1] + 0.5:      # price entirely above the name
        return g * 1.5 + 10.0
    return g


def _assign(blocks, anchors):
    """Greedy one-to-one name<->anchor assignment with a uniqueness margin."""
    costs, rivals = {}, {}
    for b in blocks:
        for a in anchors:
            c = _cost(b["bbox"], a["core"])
            if c is not None:
                costs[(b["id"], a["id"])] = c
            # 1.4.0: rivals for the uniqueness test are looked for past NAME_LIMIT (up
            # to EXT_REACH). A candidate just outside the pairing limit that is nearer
            # (or nearly as near) as the chosen one means the pairing is not established.
            r = _cost(b["bbox"], a["core"], EXT_REACH)
            if r is not None:
                rivals[(b["id"], a["id"])] = r
    pairs = sorted(costs.items(), key=lambda kv: (kv[1], kv[0]))
    used_b, used_a, result = set(), set(), {}
    for (bi, ai), c in pairs:
        if bi in used_b or ai in used_a:
            continue
        # alternatives are counted over ALL candidates, also ones already paired: a
        # block taken by a neighbour must not make a far second choice look unique
        alt_b = min((v for (b2, a2), v in rivals.items() if b2 == bi and a2 != ai), default=None)
        alt_a = min((v for (b2, a2), v in rivals.items() if a2 == ai and b2 != bi), default=None)
        margin = 1.5 * c + 10.0
        unique = (alt_b is None or alt_b >= margin) and (alt_a is None or alt_a >= margin)
        result[ai] = {"block": bi, "cost": round(c, 1), "unique": unique,
                      "altCost": None if alt_b is None and alt_a is None
                      else round(min(x for x in (alt_b, alt_a) if x is not None), 1)}
        used_b.add(bi)
        used_a.add(ai)
    return result


def _discount_ok(p, price, regular):
    if not regular or regular <= price:
        return False
    raw = 100.0 * (1.0 - price / regular)
    return p in (int(raw), int(raw + 0.5))


# --- page-level association audit (1.2.0) -------------------------------------------
# Greedy nearest pairing is only trustworthy when the page's reading direction agrees
# with it. Editorial columns (NAME, long description, price at the bottom, next NAME
# right below) and staggered grids put a price nearer to the NEXT tile's name than to
# its own. The audit builds one joint assignment per reading-direction hypothesis
# (each price takes the nearest visible name above / below / left / right of it) and
# compares leftovers (prices without a name + names without a price) per connected
# component. A hypothesis with no more leftovers than greedy that pairs a price with a
# different name means the pairing is not established: the price is flagged. When one
# hypothesis alone has strictly fewer leftovers, the reading direction is established
# by evidence and its pairing becomes the review suggestion, still flagged.
EXT_REACH = 300.0         # how far a hypothesis may look for a name
VERT_SLACK = 30.0         # a price may sit up to this far beside its name's column
_DIRS = ("above", "below", "left", "right")


def _relation(b, c):
    """Direction of block b as seen from item core c, or None (overlapping/diagonal)."""
    xo = min(b[2], c[2]) - max(b[0], c[0])
    yo = min(b[3], c[3]) - max(b[1], c[1])
    if b[3] <= c[1] + 2 and xo > -VERT_SLACK:
        return "above"
    if b[1] >= c[3] - 2 and xo > -VERT_SLACK:
        return "below"
    if b[2] <= c[0] + 2 and yo > 0:
        return "left"
    if b[0] >= c[2] - 2 and yo > 0:
        return "right"
    return None


def _between(b, c, rel):
    """The strip between block b and core c (shrunk by 1 pt)."""
    if rel in ("above", "below"):
        x0, x1 = max(b[0], c[0]), min(b[2], c[2])
        if x1 - x0 < 2:   # no overlap: the corridor is the horizontal gap
            x0, x1 = min(b[2], c[2]), max(b[0], c[0])
        y0, y1 = (b[3], c[1]) if rel == "above" else (c[3], b[1])
    else:
        y0, y1 = max(b[1], c[1]), min(b[3], c[3])
        x0, x1 = (b[2], c[0]) if rel == "left" else (c[2], b[0])
    return [x0 + 1, y0 + 1, x1 - 1, y1 - 1]


def _hits(r, box):
    return r[0] < box[2] and box[0] < r[2] and r[1] < box[3] and box[1] < r[3]


def _separators(facts):
    """Thin rules (separators) and tile background rectangles."""
    W, H = facts["size"]
    seps, tiles = [], []
    for r in facts["rects"]:
        b = r["bbox"]
        w, h = b[2] - b[0], b[3] - b[1]
        if (w <= 2.5 and h >= 20) or (h <= 2.5 and w >= 20):
            seps.append(b)
        elif r.get("fill") and w * h < 0.5 * W * H and w >= 60 and h >= 60:
            tiles.append(b)
    return seps, tiles


def _hypothesis(rel_cands):
    """rel_cands: {item: [(gap, block)]} sorted. Each item takes its nearest visible
    block; a block claimed twice goes to the strictly nearest claimant, else nobody."""
    claims = {}
    for it, cands in rel_cands.items():
        if cands:
            g, b = cands[0]
            claims.setdefault(b, []).append((g, it))
    out = {}
    for b, cl in claims.items():
        cl.sort()
        if len(cl) == 1 or cl[0][0] < cl[1][0] - 0.5:
            out[cl[0][1]] = b
    return out


def audit_association(blocks, pool, assign, facts):
    """Return (assign', {item_id: flag}) after the reading-direction audit."""
    seps, tiles = _separators(facts)
    bbox = {b["id"]: b["bbox"] for b in blocks}
    core = {it["id"]: it["core"] for it in pool}
    greedy = {ai: v["block"] for ai, v in assign.items()}
    obstacles = [("b", b["id"], b["bbox"]) for b in blocks] + [("i", it["id"], it["core"]) for it in pool]

    def visible(bid, iid, rel):
        strip = _between(bbox[bid], core[iid], rel)
        if strip[2] <= strip[0] or strip[3] <= strip[1]:
            return True
        for kind, oid, ob in obstacles:
            if (kind == "b" and oid == bid) or (kind == "i" and oid == iid):
                continue
            if _hits(strip, ob):
                return False
        return not any(_hits(strip, s) for s in seps)

    def same_tile(bid, iid):
        # a tile background holding the price and this name but not the other name
        return [t for t in tiles if contains(t, bbox[bid], 2) and contains(t, core[iid], 2)]

    hyps = {}
    for d in _DIRS:
        cands = {}
        for it in pool:
            c = []
            for b in blocks:
                if _relation(b["bbox"], it["core"]) != d:
                    continue
                g = box_gap(b["bbox"], it["core"])
                if g <= EXT_REACH and visible(b["id"], it["id"], d):
                    c.append((round(g, 1), b["id"]))
            c.sort()
            cands[it["id"]] = c
        h = _hypothesis(cands)
        # evidence from tile backgrounds: a hypothesis pair that leaves the price's
        # tile while the greedy pair shares it is dismissed
        for iid, bid in list(h.items()):
            gb = greedy.get(iid)
            if gb is not None and gb != bid:
                shared = same_tile(gb, iid)
                if shared and not any(contains(t, bbox[bid], 2) for t in shared):
                    del h[iid]
        hyps[d] = h

    # components over greedy and hypothesis pairs
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union_(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)

    for it in pool:
        find(("i", it["id"]))
    for b in blocks:
        find(("b", b["id"]))
    for m in [greedy] + [hyps[d] for d in _DIRS]:
        for iid, bid in m.items():
            union_(("i", iid), ("b", bid))
    comps = {}
    for node in list(parent):
        comps.setdefault(find(node), []).append(node)

    flags, new = {}, dict(assign)
    for root in sorted(comps):
        nodes = comps[root]
        items = sorted(n[1] for n in nodes if n[0] == "i")
        blks = {n[1] for n in nodes if n[0] == "b"}
        if not items or not blks:
            continue

        def leftovers(m):
            got = {i: m[i] for i in items if i in m}
            return (len(items) - len(got)) + len(blks - set(got.values()))

        lg = leftovers(greedy)
        g_orphan_items = any(i not in greedy for i in items)
        g_orphan_blocks = bool(blks - {greedy[i] for i in items if i in greedy})
        # an equally good hypothesis counts when greedy is complete (two complete
        # pairings) or when greedy leaves an orphan name next to an orphan price (the
        # shift-by-one signature). Orphan prices alone (no name left over) are not
        # evidence that greedy shifted.
        tie_counts = lg == 0 or (g_orphan_items and g_orphan_blocks)
        alts = []
        for d in _DIRS:
            m = hyps[d]
            lh = leftovers(m)
            diff = [i for i in items if i in m and m[i] != greedy.get(i)]
            if diff and (lh < lg or (lh == lg and tie_counts)):
                alts.append((lh, d, diff))
        if not alts:
            continue
        # the region's pairing is not established: every price in it is denied
        dirs = ",".join(sorted({a[1] for a in alts}))
        for i in items:
            flags.setdefault(i, f"price_association_inconsistent:greedy vs {dirs}")
        best = min(a[0] for a in alts)
        winners = [a for a in alts if a[0] == best]
        if best < lg and len(winners) == 1:
            d = winners[0][1]
            m = hyps[d]
            for i in items:
                if i in m:
                    bid = m[i]
                    new[i] = {"block": bid, "cost": round(box_gap(bbox[bid], core[i]), 1),
                              "unique": False, "altCost": None, "direction": d}
                elif i in new and new[i]["block"] in set(m.values()):
                    del new[i]   # its greedy name now belongs to another price
            for i in items:
                if i in flags:
                    flags[i] = f"price_association_inconsistent:reading direction {d} (greedy disagreed)"
        # a block now claimed twice (outside the component's reassignment) is dropped
    seen = {}
    for i in sorted(new):
        b = new[i]["block"]
        if b in seen:
            flags.setdefault(i, "price_association_inconsistent:name claimed twice")
            flags.setdefault(seen[b], "price_association_inconsistent:name claimed twice")
        seen[b] = i
    return new, flags


def segment(facts, tokens, furniture=frozenset()):
    """Return a list of groups (dicts) for one page, in a deterministic order.
    furniture: ids of text lines that are publication furniture (never a product name)."""
    W, H = facts["size"]
    prices = [t for t in tokens if t["type"] == "PRICE"]
    prices.sort(key=lambda t: (t["bbox"][1], t["bbox"][0]))
    old_of, consumed, unproven = _pair_old_prices(prices, facts, tokens)
    anchors = []
    anchor_of = {}
    for i, p in enumerate(prices):
        if i in consumed:
            continue
        a = {"id": len(anchors), "price": p, "old": old_of.get(i), "sats": {}, "flags": [],
             "farPercent": None}
        a["core"] = union([p["bbox"], a["old"]["bbox"] if a["old"] else None])
        anchor_of[i] = a
        anchors.append(a)
    # C2: a smaller, higher price beside a headline price without strike / label /
    # same-tile evidence may be this offer's regular price or another offer's price:
    # both stay offers and both go to review
    for i, j in unproven:
        for k, other in ((i, j), (j, i)):
            if k in anchor_of:
                anchor_of[k]["flags"].append(
                    f"regular_unproven:{prices[j]['value']} beside {prices[i]['value']} (no strike/label/tile evidence)")

    # --- satellites ---------------------------------------------------------
    span_line = {s["id"]: s["line"] for s in facts["spans"]}

    def _fine_print(t):
        # a label word inside a long running-text line (legal footer, terms) is not a
        # badge label: "... uporaba SPAR plus kartice ..." must not grow a price core
        lines = {span_line[i] for i in t["spanIds"] if i in span_line}
        return any(len(clean_text("".join(facts["spans"][j]["text"] for j in facts["lines"][li]["spanIds"])))
                   > 45 for li in lines)

    sats = [t for t in tokens if t["type"] in SAT_TYPES
            and not (t["type"] in ("LOYALTY", "REGULAR", "PC") and _fine_print(t))]
    leftovers = []
    for t in sats:
        limit = PERCENT_LIMIT if t["type"] == "PERCENT" else LABEL_LIMIT
        if t["type"] in ("COUPON", "RANGE", "FROM", "INSTR") and t["size"] >= 9:
            limit = 15.0
        ds = sorted((box_gap(t["bbox"], a["core"]), a["id"]) for a in anchors)
        if t["type"] == "PERCENT" and t["size"] >= GIANT_PERCENT_SIZE:
            ds = []   # giant percent signs are standalone promotions
        if not ds or ds[0][0] > limit:
            leftovers.append(t)
            continue
        d1, a1 = ds[0]
        d2 = ds[1][0] if len(ds) > 1 else None
        a = anchors[a1]
        a["sats"].setdefault(t["type"], []).append(t)
        if t["type"] in CRITICAL_SATS and _ambiguous(d1, d2, limit):
            a["flags"].append(f"satellite_ambiguous:{t['type']}")

    # anchor core grows with its near labels (used for name association)
    for a in anchors:
        boxes = [a["core"]]
        for typ, ts in a["sats"].items():
            if typ in ("REGULAR", "LOYALTY", "PC", "FROM", "PERCENT"):
                boxes += [t["bbox"] for t in ts]
        a["core"] = union(boxes)

    # --- far percent badges: only by unique discount arithmetic --------------
    # A price may have several giant badges beside it that all fit its arithmetic
    # (neighbouring tiles with the same "50 %"). Binding the first one processed
    # would pull that neighbour tile's name onto the price, so a badge binds only
    # when it is also clearly the nearest fitting badge of that price.
    def _fit(t, a):
        reg = (a["sats"].get("REGULAR") or [None])[0]
        regv = reg["value"] if reg else (a["old"]["value"] if a["old"] else None)
        g = box_gap(t["bbox"], a["core"])
        limit = BESIDE_PERCENT_GAP if t["size"] >= GIANT_PERCENT_SIZE else FAR_PERCENT_LIMIT
        return g if g <= limit and _discount_ok(t["value"], a["price"]["value"], regv) else None

    # Binding runs to a fixpoint: a badge that fits two prices may become unique
    # once the other price has bound its own (uniquely fitting) badge. Each pass
    # walks the badges in page order, so the result is deterministic.
    pending = [(ti, t) for ti, t in enumerate(leftovers) if t["type"] == "PERCENT"]

    def _contested():
        # (badge, anchor) pairs where the anchor has two still-unbound giant badges
        # that fit about equally near: that anchor may not take either of them
        out = set()
        for a in anchors:
            if "PERCENT" in a["sats"]:
                continue
            fb = sorted((g, ti) for ti, t in pending if t["size"] >= GIANT_PERCENT_SIZE
                        for g in [_fit(t, a)] if g is not None)
            if len(fb) > 1 and fb[0][0] * 2 + 10 > fb[1][0]:
                out.update((ti, a["id"]) for _, ti in fb)
        return out

    changed = True
    while changed:
        changed = False
        contested = _contested()
        rest = []
        for ti, t in pending:
            fits = sorted(((g, a["id"], a) for a in anchors if "PERCENT" not in a["sats"]
                           for g in [_fit(t, a)] if g is not None), key=lambda f: (f[0], f[1]))
            # several prices may share the same arithmetic (e.g. two 50 % tiles); the
            # badge then binds only to a fit that is clearly nearer than the next one,
            # and never to a price that is itself torn between two badges
            if len(fits) > 1 and fits[0][0] * 2 + 10 <= fits[1][0]:
                fits = fits[:1]
            if len(fits) == 1 and (ti, fits[0][1]) in contested:
                fits = []
            fits = [f[2] for f in fits]
            if len(fits) == 1:
                # a unique arithmetic fit binds the badge to that price, also for giant
                # badges printed right beside the price box (MEGA-style tiles); a badge
                # that close belongs to the offer's core, so the tile name printed over
                # the badge associates with the offer instead of a percent-only group
                a = fits[0]
                a["sats"]["PERCENT"] = [t]
                a["farPercent"] = True
                if t["size"] >= GIANT_PERCENT_SIZE:
                    a["core"] = union([a["core"], t["bbox"]])
                    a["besidePercent"] = True
                changed = True
            else:
                rest.append((ti, t))
        pending = rest
    # the last pass changed nothing, so its contested set is final
    for aid in sorted({aid for _, aid in contested}):
        anchors[aid]["flags"].append("satellite_ambiguous:PERCENT")
    # F3: a badge left unbound although a nearby price fits its arithmetic is not a
    # certain price-less promotion; its percent-only group must go to review
    fits_price = {id(t) for _, t in pending
                  if any("PERCENT" not in a["sats"] and _fit(t, a) is not None for a in anchors)}
    pending_ids = {ti for ti, _ in pending}
    standalone = [t for ti, t in enumerate(leftovers) if t["type"] != "PERCENT" or ti in pending_ids]
    # regular / lowest-30-day labels that reached no price are unassigned price-like
    # tokens: they must not vanish, the nearest group goes to review
    orphan_labels = [t for t in leftovers if t["type"] in ("REGULAR", "PC")]

    # --- promo-only groups -----------------------------------------------------
    promos = []
    used_promo = set()
    for t in standalone:
        if id(t) in used_promo:
            continue
        if t["type"] == "PERCENT":
            near_range = [r for r in standalone if r["type"] == "RANGE" and box_gap(r["bbox"], t["bbox"]) <= 60]
            kind = "percent_off_range" if near_range else "percent_off_product"
            parts = [t] + near_range
            for r in near_range:
                used_promo.add(id(r))
            promos.append({"kind": kind, "tokens": parts})
        elif t["type"] == "COUPON" and t["size"] >= 9:
            promos.append({"kind": "coupon", "tokens": [t]})
        elif t["type"] in ("MULTI_PLUS", "MULTI_X"):
            promos.append({"kind": "multibuy", "tokens": [t]})
        elif t["type"] == "RANGE" and t["size"] >= 9:
            promos.append({"kind": "percent_off_range", "tokens": [t]})
        used_promo.add(id(t))
    for pr in promos:
        pr["core"] = union([t["bbox"] for t in pr["tokens"]])

    # --- orphan red price badges (price drawn as vector art / image) ------------
    vision = []
    spans_vis = [s for s in facts["spans"] if s["size"] >= 4.0 and s["alpha"] > 0]
    for r in facts["rects"]:
        if r["fill"] != RED:
            continue
        b = r["bbox"]
        w, h = b[2] - b[0], b[3] - b[1]
        if not (40 <= w <= 100 and 28 <= h <= 60):
            continue
        if any(point_in(b, center(s["bbox"])) for s in spans_vis):
            continue
        if any(box_gap(b, a["core"]) < 2 for a in anchors):
            continue
        if any(contains(b, v["core"], 1) or contains(v["core"], b, 1) for v in vision):
            continue
        vision.append({"kind": "priced_offer", "tokens": [], "core": list(b), "vision": True})

    # --- name association ---------------------------------------------------
    used_span_ids = set()
    for t in tokens:
        used_span_ids.update(t["spanIds"])
    blocks = name_blocks(facts, used_span_ids, furniture)
    pool = []
    for a in anchors:
        pool.append({"id": len(pool), "core": a["core"], "ref": ("anchor", a)})
    for pr in promos + vision:
        pool.append({"id": len(pool), "core": pr["core"], "ref": ("promo", pr)})
    assign = _assign(blocks, pool)
    assign, audit_flags = audit_association(blocks, pool, assign, facts)
    block_by_id = {b["id"]: b for b in blocks}

    groups = []
    for item in pool:
        kind_ref, obj = item["ref"]
        asg = assign.get(item["id"])
        blk = block_by_id[asg["block"]] if asg else None
        g = {"name": blk, "assoc": asg, "flags": []}
        if kind_ref == "anchor":
            a = obj
            g.update({"kind": "from_price" if "FROM" in a["sats"] else "priced_offer",
                      "price": a["price"], "old": a["old"], "sats": a["sats"],
                      "farPercent": a["farPercent"], "besidePercent": bool(a.get("besidePercent")), "vision": False})
            g["flags"] += a["flags"]
            boxes = [a["core"]]
        else:
            sat = {}
            for t in obj["tokens"]:
                sat.setdefault(t["type"], []).append(t)
            g.update({"kind": obj["kind"], "price": None, "old": None, "sats": sat,
                      "farPercent": None, "vision": bool(obj.get("vision"))})
            if any(id(t) in fits_price for t in obj["tokens"]):
                g["flags"].append("satellite_ambiguous:PERCENT")
            boxes = [obj["core"]]
        if item["id"] in audit_flags:
            g["flags"].append(audit_flags[item["id"]])
        if blk:
            boxes.append(blk["bbox"])
            if not asg["unique"] and item["id"] not in audit_flags:
                g["flags"].append("price_association_ambiguous")
        g["bbox"] = union(boxes)
        groups.append(g)

    # --- competing prices for one name (1.2.0) ----------------------------------
    # groups[i] belongs to pool[i] at this point.
    anchor_items = [it for it in pool if it["ref"][0] == "anchor"]
    for it in anchor_items:
        if it["id"] in assign:
            continue
        # a price no name was given: which name would it have taken?
        best = sorted((c, b["id"]) for b in blocks for c in [_cost(b["bbox"], it["core"])] if c is not None)
        if not best:
            continue
        c_orphan, bid = best[0]
        for other in pool:
            asg = assign.get(other["id"])
            if other["id"] == it["id"] or not asg or asg["block"] != bid:
                continue
            g = groups[other["id"]]
            if other["ref"][0] == "anchor":
                # D: two current prices compete for one tile name (variants "500 g" /
                # "1 kg"). One record per name cannot carry both: review, never pick one.
                p_self, p_other = it["ref"][1]["price"], other["ref"][1]["price"]
                similar = min(p_self["size"], p_other["size"]) >= 0.6 * max(p_self["size"], p_other["size"])
                if similar and c_orphan <= 2 * asg["cost"] + 30:
                    g["flags"].append(f"multi_price_tile:{p_self['value']} competes for the name of {p_other['value']}")
            elif g["kind"].startswith("percent_off"):
                # C: a percent-only record whose name a nearby price would also take is
                # not a certain price-less promotion: the price may be its own
                if "price_unassigned" not in g["flags"]:
                    g["flags"].append("price_unassigned")
                g.setdefault("strayAmounts", []).append({"bbox": list(it["ref"][1]["price"]["bbox"]),
                                                         "text": it["ref"][1]["price"].get("text") or ""})

    # name blocks with no price: keep them visible (review or non_offer)
    assigned_blocks = {v["block"] for v in assign.values()}
    for b in blocks:
        if b["id"] in assigned_blocks:
            continue
        # an unassigned name block touching an offer whose core was widened by a
        # giant percent badge competes with the name the offer took: the pairing is
        # then not unambiguous, and the block itself may be the real product name,
        # so it goes to review instead of being rejected as page text
        # A block near an offer whose pairing is already ambiguous is also a
        # candidate name for it and goes to review with it.
        competing = False
        for g in groups:
            if g["kind"] not in ("priced_offer", "from_price"):
                continue
            gap = box_gap(b["bbox"], g["bbox"])
            if g.get("name") and g.get("besidePercent") and gap <= COMPETING_NAME_GAP:
                competing = True
                if "price_association_ambiguous" not in g["flags"]:
                    g["flags"].append("price_association_ambiguous")
            elif "price_association_ambiguous" in g["flags"] and gap <= AMBIGUOUS_NEIGHBOUR_GAP:
                competing = True
        groups.append({"kind": "non_offer", "name": b, "assoc": None, "flags": [], "price": None,
                       "old": None, "sats": {}, "farPercent": None, "vision": False,
                       "competing": competing, "bbox": list(b["bbox"])})

    strays = stray_amounts(facts, tokens)
    seen = set()
    for s in strays + orphan_labels:
        key = tuple(round(x, 1) for x in s["bbox"])
        if key in seen:
            continue
        seen.add(key)
        c = center(s["bbox"])
        hit = [g for g in groups if point_in(g["bbox"], c)]
        if not hit:
            # outside every group box: the nearest group(s) within label reach own it
            near = sorted((box_gap(s["bbox"], g["bbox"]), gi) for gi, g in enumerate(groups))
            near = [(d, gi) for d, gi in near if d <= LABEL_LIMIT]
            if near:
                hit = [groups[gi] for d, gi in near if d <= near[0][0] * 2 + 10]
        for g in hit:
            if "price_unassigned" not in g["flags"]:
                g["flags"].append("price_unassigned")
            g.setdefault("strayAmounts", []).append({"bbox": list(s["bbox"]), "text": s["text"]})

    # 1.3.0: text rules over each offer's region + page price-like reconciliation
    recon = apply_text_rules(facts, tokens, groups)

    groups.sort(key=lambda g: (round(g["bbox"][1], 1), round(g["bbox"][0], 1), g["kind"]))
    for i, g in enumerate(groups):
        g["index"] = i
    return groups, {"blocks": len(blocks), "anchors": len(anchors), "promos": len(promos),
                    "visionBadges": len(vision), "strayAmounts": len(strays), "orphanLabels": len(orphan_labels),
                    "reconciliation": recon,
                    # loyalty labels bound to no price (e.g. a floating holiday bauble):
                    # they block a derived 'none' on the tiles they may belong to
                    "looseLoyalty": [{"bbox": list(t["bbox"]), "text": t.get("text", "")}
                                     for t in leftovers if t["type"] == "LOYALTY"]}


_STRAY = re.compile(r"^(" + AMOUNT_RE + r")\s*€?$")


def stray_amounts(facts, tokens):
    """Visible spans that print a bare money amount ("4,99") which no token used as
    its value: a price-like value the segmenter did not assign to any offer. A group
    whose region holds one cannot be verified (it may own a different price)."""
    span_by_id = {s["id"]: s for s in facts["spans"]}
    used = set()
    for t in tokens:
        for sid in t["spanIds"]:
            s = span_by_id.get(sid)
            if s is None:
                continue
            m = _STRAY.match(clean_text(s["text"]))
            if t["type"] == "PRICE" or (m and parse_amount(m.group(1)) == t.get("value")):
                used.add(sid)
    out = []
    for s in facts["spans"]:
        if s["id"] in used or s["size"] < 4.0 or s["alpha"] <= 0:
            continue
        m = _STRAY.match(clean_text(s["text"]))
        if m and parse_amount(m.group(1)):
            out.append(s)
    return out
