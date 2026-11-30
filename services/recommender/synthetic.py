"""Synthetic shopping data with known structure, for tests and the offline evaluation.

Shoppers have a favourite category and mostly browse within it; products in a category are bought
together more often than across categories. Nothing here describes real people.
"""

import random
from datetime import datetime, timedelta, timezone


def generate(users=400, categories=6, per_category=12, seed=1):
    rng = random.Random(seed)
    now = datetime(2026, 12, 1, tzinfo=timezone.utc)
    products = [
        {"productId": f"p{c}-{i:02d}", "categoryId": f"c{c}", "active": True, "rating": round(rng.uniform(3, 5), 1)}
        for c in range(categories)
        for i in range(per_category)
    ]
    by_cat = {f"c{c}": [p["productId"] for p in products if p["categoryId"] == f"c{c}"] for c in range(categories)}
    events, last_purchase = [], {}
    for u in range(users):
        fav = f"c{rng.randrange(categories)}"
        # Each shopper has a small "taste cluster" inside the favourite category.
        cluster = rng.sample(by_cat[fav], 5)
        times = sorted(now - timedelta(days=rng.uniform(0, 60)) for _ in range(rng.randint(6, 14)))
        for i, t in enumerate(times):
            pool = cluster if rng.random() < 0.8 else rng.choice(list(by_cat.values()))
            pid = rng.choice(pool)
            kind = "purchase" if i == len(times) - 1 else rng.choices(["view", "add_to_cart"], [5, 1])[0]
            events.append({"userKey": f"u{u}", "productId": pid, "kind": kind, "at": t.isoformat()})
            if kind == "purchase":
                last_purchase[f"u{u}"] = pid
    return products, events, last_purchase
