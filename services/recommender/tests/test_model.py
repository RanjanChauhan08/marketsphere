from datetime import datetime, timedelta, timezone

from app import model as rec
from synthetic import generate

NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)
P = [
    {"productId": "a", "categoryId": "c1"},
    {"productId": "b", "categoryId": "c1"},
    {"productId": "c", "categoryId": "c1"},
    {"productId": "x", "categoryId": "c2"},
    {"productId": "off", "categoryId": "c1", "active": False},
]


def ev(user, pid, kind="view", days=1):
    return {"userKey": user, "productId": pid, "kind": kind, "at": (NOW - timedelta(days=days)).isoformat()}


def test_co_viewed_products_are_similar_and_explained():
    m = rec.build(P, [ev("u1", "a"), ev("u1", "b"), ev("u2", "a"), ev("u2", "b"), ev("u3", "a"), ev("u3", "x")], now=NOW)
    out = rec.similar(m, "a", 3)
    assert out[0]["productId"] == "b"
    assert out[0]["basis"] == "co_engagement" and out[0]["reason"]


def test_inactive_products_never_recommended():
    m = rec.build(P, [ev("u1", "a"), ev("u1", "off"), ev("u2", "a"), ev("u2", "off")], now=NOW)
    assert all(r["productId"] != "off" for r in rec.similar(m, "a", 10))


def test_unknown_product_falls_back_to_trending_with_reason():
    m = rec.build(P, [ev("u1", "a")], now=NOW)
    out = rec.similar(m, "nope", 2)
    assert out and out[0]["basis"] == "global_popularity" and "no history" in out[0]["reason"]


def test_cold_start_user_gets_explained_popular_items():
    m = rec.build(P, [ev("u1", "a", "purchase"), ev("u2", "a")], now=NOW)
    out = rec.for_user(m, [], [], 2)
    assert out[0]["productId"] == "a" and "don't know your taste" in out[0]["reason"]


def test_personal_recommendations_exclude_purchases_and_cite_a_source():
    m = rec.build(P, [ev("u1", "a"), ev("u1", "b"), ev("u2", "a"), ev("u2", "b")], now=NOW)
    out = rec.for_user(m, [{"productId": "a", "kind": "purchase"}], [], 3)
    assert out[0]["productId"] == "b" and out[0]["sourceProductId"] == "a"
    assert all(r["productId"] != "a" for r in out)


def test_old_events_count_less():
    recent = rec.build(P, [ev("u1", "a", days=1)], now=NOW).popularity["a"]
    old = rec.build(P, [ev("u1", "a", days=60)], now=NOW).popularity["a"]
    assert old < recent / 3


def test_beats_popularity_on_synthetic_holdout():
    products, events, held = generate(users=150, seed=3)
    train = [e for e in events if not (e["kind"] == "purchase" and held.get(e["userKey"]) == e["productId"])]
    m = rec.build(products, train)
    hist: dict = {}
    for e in train:
        hist.setdefault(e["userKey"], []).append({"productId": e["productId"], "kind": e["kind"]})
    hits = sum(t in [r["productId"] for r in rec.for_user(m, hist.get(u, []), [], 10)] for u, t in held.items())
    popular = [p for p, _ in rec._popular(m, set())][:10]
    base = sum(t in popular for t in held.values())
    assert hits > base
