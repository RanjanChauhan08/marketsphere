# Pricing & feed engine (Assessment 05)

`services/engine` — FastAPI + Pydantic, no database. The API sends it the facts, it returns deterministic results.

| Endpoint | Purpose |
|---|---|
| `POST /v1/pricing/quote` | cart lines + discount rule + shipping rule → per-line discount, per-seller shipping, commission, totals |
| `POST /v1/settlements/compute` | sale and refund lines for a seller/period → gross, commission, refunds, net payout |
| `POST /v1/feeds/price` | price-update CSV + the seller's current prices → per-row `update` / `unchanged` / `reject` with reasons |
| `POST /v1/feeds/catalog` | catalog CSV + known categories + existing SKU codes → normalised products/variants + rejected rows |
| `GET /health` | liveness |

Auth: every call needs a short-lived service JWT signed with `SERVICE_TOKEN_SECRET` (the API mints it).

## Rules

- **Money** is integer paise everywhere. Discounts round **down**; commission rounds **half up**
  `(amount × bps + 5000) // 10000`.
- **Promotions**: `percent` (basis points, optional cap), `fixed`, `free_shipping`; minimum subtotal; seller-scoped
  codes apply only to that seller's lines. A cart-level discount is spread over eligible lines by the
  **largest-remainder method** (ties → smaller line id) so the parts always sum exactly to the discount — that is what
  makes per-seller commission and refunds exact later.
- **Shipping**: per seller, free above `FREE_SHIPPING_FROM_CENTS`, otherwise `SHIPPING_FEE_CENTS`.
- **Commission**: category rate overrides the seller rate; computed on the discounted line amount.
- **Determinism**: input lines are sorted before processing; the benchmark quotes the same 50-line cart in 200 random orders and
  requires byte-identical output; tests also shuffle inputs, and assert `sum(lines) == totals`.

## Feeds (bulk price import and catalog normalisation)

Messy seller spreadsheets are expected: `,` or `;` delimiters, BOM, header synonyms (`SKU Code`, `sku`, `Price (INR)`,
`MRP`…), `₹1,299.00` / `1 299,00` / `12,999` amounts, lower-case SKUs, duplicate rows, HTML in descriptions,
inconsistent colours/sizes/brands. Every row is either accepted (normalised) or rejected with readable reasons:

- price feed: unknown SKU, unparseable amount, `compare_at <= price`, **change larger than ±50 %** (safety limit —
  change it manually), non-INR currency, duplicates (the first row wins, later ones are rejected with the line of the first), unchanged rows reported as such;
- catalog feed: unknown category (matched case-insensitively by name or slug), invalid price, missing title/SKU,
  SKU already exists; titles trimmed and title-cased, HTML stripped, sizes/colours normalised, slugs generated.

In the product, sellers upload CSVs at **Seller → Bulk feeds**. The API stores the file (SandStore), creates a
`feed_imports` row (the same file twice is a no-op: unique seller + kind + checksum), and the worker runs it through
the engine and applies accepted rows in one transaction (price changes go to the append-only `price_changes` table and
bump the search cache). Errors are shown per row.

## Sample input / output (committed in `services/engine/samples/`)

```bash
cd services/engine
python -m app.cli price-feed samples/price-feed.csv --current samples/current-prices.json   # → samples/price-feed.out.json
python -m app.cli catalog-feed samples/catalog-feed.csv --categories fashion,electronics,home-kitchen,books,sports-outdoors
python -m app.cli quote samples/quote-request.json                                          # → samples/quote.out.json
```

- `price-feed.csv` (9 rows): 2 updates, 1 unchanged, 6 rejected — a 63 % change above the safety limit, an unknown
  SKU, an `abc` amount, a duplicate SKU, compare-at not above price, and a USD row.
- `catalog-feed.csv` (5 rows, `;`-separated, messy): 3 products normalised, 2 rejected (`unknown category 'Toys'`,
  `'free' is not a valid amount`).
- `quote-request.json`: 3 lines from 2 sellers with `WELCOME10` (10 %, capped at ₹200) → discount ₹200.00 split
  ₹181.29 / ₹18.71 across sellers, seller-2 pays ₹49 shipping (below the free threshold), total ₹3,045.00.

## Benchmark (`python bench.py` → `samples/bench-result.json`)

| Measure | Result |
|---|---|
| quotes per second (50-line carts) | ~11,500 |
| price feed throughput | 50,000 rows in 0.21 s (~234,000 rows/s) |
| deterministic under input reordering | true |
| totals always balance (2,000 random carts and discounts) | true |

Tests: `services/engine/tests` (34): rounding, allocation, caps, seller-scoped codes, free shipping, settlement
maths incl. refunds after payout, every feed rejection reason, auth (missing/expired/invalid token → 401),
validation (422), CLI.
