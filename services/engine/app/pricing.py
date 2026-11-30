"""Promotion rules, shipping, commission and settlement arithmetic.

Everything is integer minor units (paise) and fully deterministic: the same input always gives the same
output, independent of input order. Rounding rules:

* Discount amounts round DOWN (the customer is never promised more than the rule allows).
* A cart-level discount is spread over the eligible lines in proportion to their value using the
  largest-remainder method; ties go to the line with the smaller id. The parts always add up exactly.
* Commission rounds half UP: (amount * rate_bps + 5000) // 10000.
"""

from __future__ import annotations

from .schemas import Discount, QuoteLine, SettlementLine, Shipping


def commission(amount_cents: int, rate_bps: int) -> int:
    return (amount_cents * rate_bps + 5000) // 10000


def inr(cents: int) -> str:
    return f"₹{cents / 100:,.2f}"


def allocate(amount: int, weights: dict[str, int]) -> dict[str, int]:
    """Splits `amount` across keys proportionally to `weights` (largest remainder, deterministic)."""
    total = sum(weights.values())
    if amount <= 0 or total <= 0:
        return {k: 0 for k in weights}
    keys = sorted(weights)
    base = {k: amount * weights[k] // total for k in keys}
    remainders = sorted(keys, key=lambda k: (-(amount * weights[k] % total), k))
    for k in remainders[: amount - sum(base.values())]:
        base[k] += 1
    return base


def quote(lines: list[QuoteLine], discount: Discount | None, shipping: Shipping) -> dict:
    lines = sorted(lines, key=lambda line: line.lineId)
    gross = {line.lineId: line.unitPriceCents * line.quantity for line in lines}
    subtotal = sum(gross.values())

    seller_ids = sorted({line.sellerId for line in lines})
    seller_subtotal = {s: sum(gross[line.lineId] for line in lines if line.sellerId == s) for s in seller_ids}
    seller_shipping = {s: (0 if seller_subtotal[s] >= shipping.freeFromCents else shipping.feeCents) for s in seller_ids}

    line_discount = {line.lineId: 0 for line in lines}
    shipping_discount = {s: 0 for s in seller_ids}
    info = None
    if discount is not None:
        eligible = [line for line in lines if discount.sellerId is None or line.sellerId == discount.sellerId]
        eligible_subtotal = sum(gross[line.lineId] for line in eligible)
        applied, reason, amount = False, None, 0
        if not eligible:
            reason = "This code does not apply to the items in your cart."
        elif eligible_subtotal < discount.minSubtotalCents:
            reason = f"Spend at least {inr(discount.minSubtotalCents)} on eligible items to use this code."
        elif discount.kind == "free_shipping":
            targets = {line.sellerId for line in eligible}
            for s in targets:
                shipping_discount[s] = seller_shipping[s]
            amount = sum(shipping_discount.values())
            applied = amount > 0
            reason = None if applied else "Shipping is already free for this order."
        else:
            amount = eligible_subtotal * discount.value // 10000 if discount.kind == "percent" else min(discount.value, eligible_subtotal)
            if discount.maxDiscountCents is not None:
                amount = min(amount, discount.maxDiscountCents)
            line_discount.update(allocate(amount, {line.lineId: gross[line.lineId] for line in eligible}))
            applied = amount > 0
        info = {"code": discount.code, "applied": applied, "reason": reason, "amountCents": amount if applied else 0}
        if not applied:
            line_discount = {k: 0 for k in line_discount}
            shipping_discount = {s: 0 for s in seller_ids}

    out_lines = []
    for line in lines:
        total = gross[line.lineId] - line_discount[line.lineId]
        out_lines.append(
            {
                "lineId": line.lineId,
                "sellerId": line.sellerId,
                "grossCents": gross[line.lineId],
                "discountCents": line_discount[line.lineId],
                "lineTotalCents": total,
                "commissionCents": commission(total, line.commissionRateBps),
            }
        )
    sellers = []
    for s in seller_ids:
        mine = [x for x in out_lines if x["sellerId"] == s]
        sellers.append(
            {
                "sellerId": s,
                "subtotalCents": seller_subtotal[s],
                "discountCents": sum(x["discountCents"] for x in mine),
                "shippingCents": seller_shipping[s],
                "shippingDiscountCents": shipping_discount[s],
                "commissionCents": sum(x["commissionCents"] for x in mine),
            }
        )
    discount_total = sum(line_discount.values()) + sum(shipping_discount.values())
    shipping_total = sum(seller_shipping.values())
    return {
        "lines": out_lines,
        "sellers": sellers,
        "subtotalCents": subtotal,
        "discountCents": discount_total,
        "shippingCents": shipping_total,
        "totalCents": subtotal - discount_total + shipping_total,
        "discount": info,
    }


def settle(lines: list[SettlementLine]) -> dict:
    """Seller settlement: gross sales - commission - refunds, with commission returned on refunded value."""
    out = []
    gross = refunds = comm = 0
    for line in sorted(lines, key=lambda x: x.lineId):
        if line.kind == "sale":
            c = line.commissionCents if line.commissionCents is not None else commission(line.amountCents, line.commissionRateBps)
            gross += line.amountCents
        else:
            c = -commission(line.amountCents, line.commissionRateBps)
            refunds += line.amountCents
        comm += c
        out.append({"lineId": line.lineId, "commissionCents": c})
    return {"lines": out, "grossCents": gross, "commissionCents": comm, "refundsCents": refunds, "netCents": gross - comm - refunds}
