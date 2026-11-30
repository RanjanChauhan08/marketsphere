"""Correctness and performance benchmark for the engine (no network).

* Determinism: the same 50-line cart quoted in 200 random orders must give byte-identical results.
* Conservation: discounts always add up to the advertised amount; totals always balance.
* Throughput: quotes/second and price-feed rows/second on this machine.
Writes samples/bench-result.json.
"""

import json
import random
import time

from app.feeds import price_feed
from app.pricing import quote
from app.schemas import Discount, QuoteLine, Shipping

rng = random.Random(7)
lines = [
    QuoteLine(
        lineId=f"sku-{i:03d}",
        sellerId=f"s{i % 7}",
        unitPriceCents=rng.randint(100, 500000),
        quantity=rng.randint(1, 10),
        commissionRateBps=rng.choice([800, 1000, 1200]),
    )
    for i in range(50)
]
disc = Discount(code="BENCH", kind="percent", value=1337, maxDiscountCents=750000)
ship = Shipping(feeCents=4900, freeFromCents=49900)

reference = json.dumps(quote(lines, disc, ship), sort_keys=True)
deterministic = all(json.dumps(quote(rng.sample(lines, len(lines)), disc, ship), sort_keys=True) == reference for _ in range(200))

balanced = True
for _ in range(2000):
    ls = rng.sample(lines, rng.randint(1, 20))
    d = Discount(code="X", kind=rng.choice(["percent", "fixed"]), value=rng.randint(1, 9000))
    q = quote(ls, d, ship)
    balanced &= q["totalCents"] == q["subtotalCents"] - q["discountCents"] + q["shippingCents"]
    balanced &= sum(x["discountCents"] for x in q["lines"]) == (q["discount"]["amountCents"] if q["discount"]["applied"] else 0)

t = time.perf_counter()
n = 2000
for _ in range(n):
    quote(lines, disc, ship)
quotes_per_sec = n / (time.perf_counter() - t)

current = {f"SKU-{i:05d}": 10000 + i for i in range(50_000)}
csv = "sku,price\n" + "\n".join(f"SKU-{i:05d},{(10000 + i + (i % 50)) / 100:.2f}" for i in range(50_000))
t = time.perf_counter()
out = price_feed(csv, current, 0.5)
feed_seconds = time.perf_counter() - t

result = {
    "deterministic_under_reordering": deterministic,
    "totals_always_balance": balanced,
    "quotes_per_second_50_lines": round(quotes_per_sec),
    "price_feed_rows": out["rowsTotal"],
    "price_feed_seconds": round(feed_seconds, 3),
    "price_feed_rows_per_second": round(out["rowsTotal"] / feed_seconds),
}
print(json.dumps(result, indent=2))
with open("samples/bench-result.json", "w", encoding="utf-8") as fh:
    json.dump(result, fh, indent=2)
    fh.write("\n")
assert deterministic and balanced
