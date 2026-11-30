"""Offline evaluation and performance benchmark (synthetic data, no network).

Hold-out test: each shopper's final purchase is hidden; the model is trained on everything else and
asked for 10 recommendations from the shopper's remaining history. Hit-rate@10 is compared with a
popularity-only baseline. Also checks cold-start behaviour and determinism, and times model builds
and requests. Writes samples/bench-result.json.
"""

import json
import os
import time

from app import model as rec
from synthetic import generate

products, events, held_out = generate()
train = [e for e in events if not (e["kind"] == "purchase" and held_out.get(e["userKey"]) == e["productId"])]

t = time.perf_counter()
m = rec.build(products, train)
build_seconds = time.perf_counter() - t

history_by_user = {}
for e in train:
    history_by_user.setdefault(e["userKey"], []).append({"productId": e["productId"], "kind": e["kind"]})

hits = base_hits = 0
popular = [p for p, _ in rec._popular(m, set())]
t = time.perf_counter()
for user, target in held_out.items():
    hist = history_by_user.get(user, [])
    recs = [r["productId"] for r in rec.for_user(m, hist, [], 10)]
    hits += target in recs
    seen = {h["productId"] for h in hist if h["kind"] == "purchase"}
    base_hits += target in [p for p in popular if p not in seen][:10]
per_request_ms = (time.perf_counter() - t) / len(held_out) * 1000

cold = rec.for_user(m, [], [], 5)
result = {
    "users": len(held_out),
    "events": len(train),
    "model_build_seconds": round(build_seconds, 3),
    "hit_rate_at_10": round(hits / len(held_out), 3),
    "popularity_baseline_hit_rate_at_10": round(base_hits / len(held_out), 3),
    "lift_over_baseline": round((hits / max(base_hits, 1)), 2),
    "mean_ms_per_user_request": round(per_request_ms, 3),
    "cold_start_reason": cold[0]["reason"],
    "deterministic": rec.for_user(m, history_by_user["u1"], [], 10)
    == rec.for_user(rec.build(products, train), history_by_user["u1"], [], 10),
}
print(json.dumps(result, indent=2))
os.makedirs("samples", exist_ok=True)
with open("samples/bench-result.json", "w", encoding="utf-8") as fh:
    json.dump(result, fh, indent=2)
    fh.write("\n")
assert result["hit_rate_at_10"] > result["popularity_baseline_hit_rate_at_10"]
