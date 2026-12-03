# A12 — Commerce test suite

**Built.** 106 API + 6 drills + 34 web + 9 E2E + 55 Python tests covering overselling, abandoned carts, discount abuse,
duplicate webhooks, refunds, partial fulfilment, seller isolation and concurrent checkout (mapping in
[testing.md](../testing.md)), all against real PostgreSQL/Redis and the real Python services.

**Evidence.** `evidence/test-runs/*.txt` (+ coverage tables), `evidence/incident-drill.json`, Playwright report.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
