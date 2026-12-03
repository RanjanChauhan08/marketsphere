# A05 — Python pricing and feed engine

**Built.** FastAPI service: promotion rules (percent with cap, fixed, free shipping, minimum, seller-scoped),
per-seller shipping, commission (category override), deterministic largest-remainder discount allocation, settlement
maths, bulk **price imports** and **catalog normalisation** from messy CSVs with per-row reasons; CLI for offline use.

**Where.** `services/engine/app/{pricing,feeds,main,cli}.py`; API integration `apps/api/src/modules/orders/pricing.ts`,
`modules/seller/feeds.ts`, `modules/settlements/service.ts`. Details: [pricing-and-feeds.md](../pricing-and-feeds.md).

**Sample input/output.** `services/engine/samples/*.csv|json` → `*.out.json` (price feed: 2 updates, 1 unchanged,
6 rejected with reasons; catalog: 3 normalised, 2 rejected; quote with a split discount).
**Benchmark.** `bench.py` → `samples/bench-result.json` (~11.5k quotes/s for 50-line carts, 234k feed rows/s,
deterministic under reordering, totals always balance).
**Tests.** 34 pytest + HTTPX tests (`evidence/test-runs/engine-pytest.txt`, 86 % coverage).

Back to the [assessment index](../assessments.md) · [README](../../README.md)
