"""S6 deterministic validators and state assignment.

State comes only from these rules, never from a model's self-assessment:
  rejected      non_offer, duplicate, or self-contradictory with nothing to review
  needs_review  missing critical evidence, conflict, failed check, ambiguous
                association, vision_required, instruction-like text
  verified      everything else
"""
from __future__ import annotations

import re

# priority order for stateReason (first hit wins)
REASON_ORDER = (
    "zero_price_template", "duplicate", "non_offer",
    "instruction_text", "vision_required", "price_unassigned", "price_not_found", "price_association_inconsistent",
    "price_association_ambiguous", "multi_price_tile", "price_like_unparsed", "regular_unproven",
    "quantity_condition", "from_price_unbound", "unit_price_headline", "deposit_present", "percent_unbound",
    "satellite_ambiguous", "label_conflict", "loyalty_unclear", "loyalty_undetermined", "discount_arithmetic", "regular_not_above_price",
    "lowest30_above_regular", "unit_price_inconsistent", "name_missing", "validity_conflict",
    "validity_scope_unclear", "validity_inconsistent",
    "validity_missing", "promo_unpriced", "promo_value_missing", "evidence_missing",
)
# v1.3.0 flags that each block `verified` on their own: flag prefix -> (check rule, reason)
_BLOCKING_FLAGS = {
    "regular_unproven": ("regular_price_evidenced", "regular_unproven"),
    "quantity_condition": ("no_quantity_condition", "quantity_condition"),
    "from_price_unbound": ("no_from_marker", "from_price_unbound"),
    "unit_price_headline": ("headline_not_unit_price", "unit_price_headline"),
    "unit_price_inconsistent": ("unit_price_consistent", "unit_price_inconsistent"),
    "deposit_present": ("no_deposit", "deposit_present"),
    "percent_unbound": ("percent_in_tile", "percent_unbound"),
    "price_like_unparsed": ("all_prices_parsed", "price_like_unparsed"),
}
QUESTIONS = {
    "instruction_text": "Text near this offer reads like an instruction; check the offer by hand.",
    "vision_required": "The price is drawn as artwork, not text. Read the price from the page image.",
    "price_not_found": "A product name was found but no price. Is this an offer, and at what price?",
    "price_association_ambiguous": "Two prices or names are about equally close. Which price belongs to this product?",
    "price_association_inconsistent": "The nearest-name pairing and the page's reading order disagree (the price may belong to the neighbouring product). The suggested pairing follows the reading order. Which price belongs to this product?",
    "multi_price_tile": "Several current prices are printed for this product (variants or sizes). Split it into one offer per variant, or pick the price that applies.",
    "price_unassigned": "A price printed in this offer's area was not assigned to any offer. Which price belongs to this product?",
    "satellite_ambiguous": "A label (regular price, percent, loyalty) is about equally close to two prices. Which offer does it belong to?",
    "label_conflict": "Two different values were printed for the same field. Which one applies?",
    "loyalty_unclear": "A SPAR plus points badge is printed but no card label was found in the text. Does this price require the SPAR plus card?",
    "loyalty_undetermined": "No SPAR plus label is printed on this offer, but a nearby loyalty statement or the publication's loyalty rule leaves it open. Does this offer require the SPAR plus card?",
    "discount_arithmetic": "The printed percent does not match the regular and current price. Which value is wrong?",
    "regular_not_above_price": "The regular price is not higher than the offer price. Check both prices.",
    "lowest30_above_regular": "The lowest 30-day price is higher than the regular price. Check both values.",
    "unit_price_inconsistent": "The unit price does not match price / pack size. Check the pack size and unit price.",
    "name_missing": "A price was found but no product name. Which product is this?",
    "validity_conflict": "Two printed validity statements disagree for this offer. Which dates apply?",
    "validity_scope_unclear": "A validity date is printed near this offer but it is unclear whether it applies to it. Which dates apply?",
    "validity_inconsistent": "The validity window is inconsistent. Check the dates.",
    "validity_missing": "No validity dates were found for this page. Check the dates.",
    "promo_unpriced": "A promotion without a price was found. Which products does it apply to?",
    "promo_value_missing": "A promotion was typed but its value (percent, multibuy or condition) was not read. What is the promotion?",
    "price_like_unparsed": "A price-like amount printed here was not read as any offer's price. Is it an offer price, and for which product?",
    "regular_unproven": "Two prices are printed side by side, but nothing (strike-through, 'redna cena' label, one tile) proves one is the regular price. Which is the current price and which the regular one?",
    "quantity_condition": "A quantity condition is printed (e.g. '2 za', 'pri nakupu 2 kosov', '1+1', 'drugi -50 %'). What does the buyer have to buy for this price?",
    "from_price_unbound": "An 'od' / 'že od' (from) marker is printed at this price. Is this a from-price for a range, and which products does it cover?",
    "unit_price_headline": "The headline price carries a unit marker (per kg, per l, per 100 g, per piece). Is this a unit price rather than the pack price?",
    "deposit_present": "A deposit (kavcija) is printed with this price. Check the price and the deposit amount.",
    "percent_unbound": "A percent badge was found but it is not inside this offer's tile (or does not match the prices). Does it belong to this offer?",
    "evidence_missing": "A field value has no printed evidence. Confirm the value from the page.",
    "reviewer_decision_fails_checks": "An earlier reviewer marked this offer verified, but after this re-run its values fail a consistency check. Check the offer again.",
}
CRITICAL = ("name", "priceCents")
_INSTR = re.compile(r"\b(ignore|disregard|system prompt|assistant|instruction|navodil|prezri|ignoriraj)\b", re.I)


def _check(checks, rule, ok, detail=""):
    checks.append({"rule": rule, "pass": bool(ok), "detail": detail})
    return ok


def _val(f, k):
    x = f.get(k)
    return x["value"] if x else None


def validate(kind, fields, flags, validity):
    """Return (checks, state, stateReason)."""
    checks, reasons = [], []
    price = _val(fields, "priceCents")
    reg = _val(fields, "regularPriceCents")
    pct = _val(fields, "discountPercent")
    pc = _val(fields, "lowest30DayPriceCents")
    name = _val(fields, "name")

    if kind == "non_offer":
        _check(checks, "is_offer", False, "no price or promotion near this text")
        if "price_unassigned" in flags:
            # a bare amount printed in this text's area: may be an offer, never drop it
            _check(checks, "no_unassigned_price", False, "price-like amount in group region")
            return checks, "needs_review", "price_unassigned"
        if any(fl.startswith("price_like_unparsed") for fl in flags):
            # H5: a price-like token no offer accounts for is reviewed, never rejected
            _check(checks, "all_prices_parsed", False, "price-like token not read as any offer's price")
            return checks, "needs_review", "price_like_unparsed"
        return checks, "rejected", "non_offer"

    if "instruction_text" in flags or any(_INSTR.search(str(_val(fields, k) or "")) for k in ("name", "variant")):
        _check(checks, "no_instruction_text", False, "instruction-like text in or near the group")
        reasons.append("instruction_text")
    if "vision_required" in flags:
        _check(checks, "native_price_text", False, "price badge has no extractable text")
        reasons.append("vision_required")
    if "price_not_found" in flags:
        reasons.append("price_not_found")
    for fl in flags:
        if fl == "price_association_ambiguous":
            _check(checks, "unique_association", False, "name/price pairing not unique")
            reasons.append(fl)
        elif fl.startswith("price_association_inconsistent"):
            _check(checks, "consistent_association", False, fl.split(":", 1)[-1])
            reasons.append("price_association_inconsistent")
        elif fl.startswith("multi_price_tile"):
            _check(checks, "single_current_price", False, fl.split(":", 1)[-1])
            reasons.append("multi_price_tile")
        elif fl == "price_unassigned":
            _check(checks, "no_unassigned_price", False, "price-like amount in group region")
            reasons.append(fl)
        elif fl.startswith("satellite_ambiguous"):
            _check(checks, "unique_satellite", False, fl.split(":", 1)[-1])
            reasons.append("satellite_ambiguous")
        elif fl == "loyalty_unclear":
            _check(checks, "loyalty_determined", False, "points badge without loyalty label")
            reasons.append(fl)
        elif fl.startswith("loyalty_undetermined"):
            _check(checks, "loyalty_determined", False, fl.split(":", 1)[-1])
            reasons.append("loyalty_undetermined")
        elif fl.startswith("validity_conflict") or fl.startswith("validity_scope_unclear"):
            r = fl.split(":", 1)[0]
            _check(checks, "validity_" + ("consistent" if r == "validity_conflict" else "scope_clear"), False,
                   fl.split(":", 1)[-1])
            reasons.append(r)
        elif fl.startswith("label_conflict"):
            _check(checks, "single_label_value", False, fl.split(":", 1)[-1])
            reasons.append("label_conflict")
        else:
            head = fl.split(":", 1)[0]
            if head in _BLOCKING_FLAGS:
                rule, reason = _BLOCKING_FLAGS[head]
                _check(checks, rule, False, fl.split(":", 1)[-1])
                reasons.append(reason)

    if kind in ("priced_offer", "from_price"):
        if price is not None and "vision_required" not in flags:
            if not _check(checks, "price_positive", price > 0, f"{price}"):
                return checks, "rejected", "zero_price_template"
        if reg is not None and price is not None:
            if not _check(checks, "regular_above_price", reg > price, f"regular {reg} price {price}"):
                reasons.append("regular_not_above_price")
        if pct is not None:
            okr = 0 < pct < 100
            if reg is not None and price is not None and reg > price:
                raw = 100.0 * (1 - price / reg)
                okr = okr and abs(pct - raw) <= 1.0  # H1: +-1 pp rounding tolerance
                _check(checks, "discount_arithmetic", okr, f"{pct}% vs {raw:.2f}%")
            else:
                _check(checks, "discount_range", okr, f"{pct}%")
            if not okr:
                reasons.append("discount_arithmetic")
        if pc is not None and reg is not None:
            if not _check(checks, "lowest30_le_regular", pc <= reg, f"PC {pc} regular {reg}"):
                reasons.append("lowest30_above_regular")
        if price is not None or "vision_required" in flags:
            if not _check(checks, "name_present", bool(name), ""):
                reasons.append("name_missing")
        if price is None and "vision_required" not in flags and "price_not_found" not in flags:
            _check(checks, "price_present", False, "")
            reasons.append("price_not_found")
    else:
        # typed non-priced promotion: its value is the promo token itself
        if not _check(checks, "promo_value_present",
                      any(k in fields and fields[k]["value"] is not None
                          for k in ("discountPercent", "multibuy", "conditions")), kind):
            reasons.append("promo_value_missing")  # M9
        if not name:
            reasons.append("promo_unpriced")

    # F2: an offer verifies only when its loyalty requirement is positively determined
    # (a printed label, an attached statement, or the publication's rule) with evidence
    lf = fields.get("loyaltyRequired")
    flagged = any(fl.startswith(("loyalty_unclear", "loyalty_undetermined")) for fl in flags)
    if not flagged and not (lf and lf["value"] is not None and lf["evidence"]):
        _check(checks, "loyalty_determined", False, "no loyalty value with evidence")
        reasons.append("loyalty_undetermined")

    vf = (validity.get("validFrom") or {}).get("value") if validity else None
    vt = (validity.get("validTo") or {}).get("value") if validity else None
    if vf and vt:
        if not _check(checks, "validity_order", vf <= vt, f"{vf}..{vt}"):
            reasons.append("validity_inconsistent")
    elif kind != "non_offer":
        _check(checks, "validity_present", False, "")
        reasons.append("validity_missing")

    # X5: every non-null field of a record that would verify must carry evidence
    for k, f in fields.items():
        if f["value"] is not None and not f["evidence"]:
            _check(checks, "evidence_present", False, k)
            reasons.append("evidence_missing")

    if reasons:
        reasons.sort(key=lambda r: REASON_ORDER.index(r) if r in REASON_ORDER else 99)
        return checks, "needs_review", reasons[0]
    return checks, "verified", None
