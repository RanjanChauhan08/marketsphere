# A06 — FastAPI recommendation service

**Built.** Item-to-item recommendations from synthetic browsing/purchase events (weighted, time-decayed, popularity-
normalised), "similar products" and "for you" endpoints, every item with a plain-language reason; explicit fallbacks
("Popular in <category>", "Trending now (we don't know your taste yet)"), `503 MODEL_NOT_READY` handled by the API.

**Where.** `services/recommender/app/{model,main}.py`, `synthetic.py`; API `modules/recommendations/service.ts`
(model refresh every 15 min, SQL fallback). Details: [recommendations.md](../recommendations.md).

**Sample + benchmark.** `bench.py` → `samples/bench-result.json`: hit-rate@10 **0.623 vs 0.19** popularity baseline
(3.3× lift), 6 ms model build, 0.06 ms per request, deterministic.
**Tests.** 10 pytest tests + API fallback test (`catalog.test.ts`). Evidence: `evidence/test-runs/recommender-pytest.txt`.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
