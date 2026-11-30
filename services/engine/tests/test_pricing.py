import random

from app.pricing import allocate, commission, quote, settle
from app.schemas import Discount, QuoteLine, SettlementLine, Shipping

SHIP = Shipping(feeCents=4900, freeFromCents=49900)


def line(i, seller="s1", price=10000, qty=1, rate=1000):
    return QuoteLine(lineId=f"l{i}", sellerId=seller, unitPriceCents=price, quantity=qty, commissionRateBps=rate)


def test_allocation_always_adds_up_and_is_deterministic():
    weights = {"a": 33333, "b": 33333, "c": 33334}
    parts = allocate(1000, weights)
    assert sum(parts.values()) == 1000
    assert parts == allocate(1000, dict(reversed(list(weights.items()))))
    assert allocate(0, weights) == {"a": 0, "b": 0, "c": 0}


def test_commission_rounds_half_up():
    assert commission(10005, 1000) == 1001  # 1000.5 -> 1001
    assert commission(10004, 1000) == 1000
    assert commission(0, 1000) == 0


def test_percent_discount_capped_and_spread_over_lines():
    q = quote(
        [line(1, price=69900, qty=2), line(2, price=149900)], Discount(code="W", kind="percent", value=1000, maxDiscountCents=20000), SHIP
    )
    assert q["discountCents"] == 20000
    assert sum(x["discountCents"] for x in q["lines"]) == 20000
    assert q["totalCents"] == q["subtotalCents"] - q["discountCents"] + q["shippingCents"]


def test_minimum_spend_not_met_is_explained_and_not_applied():
    q = quote([line(1, price=20000)], Discount(code="W", kind="percent", value=1000, minSubtotalCents=50000), SHIP)
    assert q["discount"]["applied"] is False
    assert "Spend at least ₹500.00" in q["discount"]["reason"]
    assert q["discountCents"] == 0


def test_seller_discount_only_touches_that_sellers_lines():
    q = quote(
        [line(1, "s1", 600000), line(2, "s2", 300000)],
        Discount(code="T", kind="fixed", value=50000, sellerId="s1", minSubtotalCents=500000),
        SHIP,
    )
    by = {x["lineId"]: x for x in q["lines"]}
    assert by["l1"]["discountCents"] == 50000 and by["l2"]["discountCents"] == 0


def test_seller_discount_with_no_eligible_items():
    q = quote([line(1, "s2")], Discount(code="T", kind="fixed", value=500, sellerId="s1"), SHIP)
    assert q["discount"]["applied"] is False and q["discountCents"] == 0


def test_fixed_discount_never_exceeds_eligible_value():
    q = quote([line(1, price=300)], Discount(code="F", kind="fixed", value=100000), SHIP)
    assert q["lines"][0]["lineTotalCents"] == 0 and q["discountCents"] == 300


def test_shipping_per_seller_and_free_shipping_code():
    lines = [line(1, "s1", 30000), line(2, "s2", 60000)]
    q = quote(lines, None, SHIP)
    assert q["shippingCents"] == 4900  # only s1 is below the free-shipping threshold
    q2 = quote(lines, Discount(code="FS", kind="free_shipping", value=0), SHIP)
    assert q2["discountCents"] == 4900 and q2["totalCents"] == 90000


def test_free_shipping_when_already_free_is_not_applied():
    q = quote([line(1, price=60000)], Discount(code="FS", kind="free_shipping", value=0), SHIP)
    assert q["discount"]["applied"] is False


def test_same_cart_in_any_order_gives_identical_quote():
    lines = [line(i, f"s{i % 3}", 1000 + i * 37, 1 + i % 3, 800 + i) for i in range(12)]
    d = Discount(code="P", kind="percent", value=1234)
    first = quote(lines, d, SHIP)
    for seed in range(5):
        shuffled = lines[:]
        random.Random(seed).shuffle(shuffled)
        assert quote(shuffled, d, SHIP) == first


def test_settlement_returns_commission_on_refunds():
    r = settle(
        [
            SettlementLine(lineId="sale:1", kind="sale", amountCents=100000, commissionRateBps=1000, commissionCents=10000),
            SettlementLine(lineId="refund:1", kind="refund", amountCents=40000, commissionRateBps=1000),
        ]
    )
    assert r == {
        "lines": [{"lineId": "refund:1", "commissionCents": -4000}, {"lineId": "sale:1", "commissionCents": 10000}],
        "grossCents": 100000,
        "commissionCents": 6000,
        "refundsCents": 40000,
        "netCents": 54000,
    }
