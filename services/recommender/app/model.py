"""Item-to-item recommendation model built from synthetic browsing and purchase events.

Signals are weighted (view 1, add to cart 3, purchase 5) and decay with age (half-life 30 days).
Two products are related when the same shoppers engaged with both; similarity is the co-engagement
normalised by each product's popularity (a cosine on user-weight vectors), so best-sellers do not
dominate every list. Every recommendation carries a plain-language reason, and when there is no
history the model falls back, explicitly, to category and overall popularity.
"""

from __future__ import annotations

import hashlib
import math
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone

WEIGHTS = {"view": 1.0, "add_to_cart": 3.0, "purchase": 5.0}
HALF_LIFE_DAYS = 30.0
MAX_ITEMS_PER_USER = 50  # bounds the pairwise work per user


@dataclass
class Model:
    version: str = "empty"
    built_at: str | None = None
    category: dict[str, str] = field(default_factory=dict)
    active: set[str] = field(default_factory=set)
    rating: dict[str, float] = field(default_factory=dict)
    popularity: dict[str, float] = field(default_factory=dict)
    neighbours: dict[str, list[tuple[str, float]]] = field(default_factory=dict)
    events: int = 0

    @property
    def ready(self) -> bool:
        return self.version != "empty"


def _decay(at: datetime, now: datetime) -> float:
    age_days = max((now - at).total_seconds() / 86400, 0)
    return 0.5 ** (age_days / HALF_LIFE_DAYS)


def build(products: list[dict], events: list[dict], now: datetime | None = None, top_k: int = 30) -> Model:
    now = now or datetime.now(timezone.utc)
    m = Model()
    for p in products:
        m.category[p["productId"]] = p["categoryId"]
        if p.get("active", True):
            m.active.add(p["productId"])
        m.rating[p["productId"]] = float(p.get("rating") or 0)

    user_items: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for e in events:
        pid = e["productId"]
        if pid not in m.category:
            continue
        at = e["at"] if isinstance(e["at"], datetime) else datetime.fromisoformat(str(e["at"]).replace("Z", "+00:00"))
        w = WEIGHTS.get(e["kind"], 0.0) * _decay(at, now)
        user_items[e["userKey"]][pid] += w
        m.popularity[pid] = m.popularity.get(pid, 0.0) + w
    m.events = len(events)

    norms: dict[str, float] = defaultdict(float)
    co: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for items in user_items.values():
        top = sorted(items.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_ITEMS_PER_USER]
        for pid, w in top:
            norms[pid] += w * w
        for i, (a, wa) in enumerate(top):
            for b, wb in top[i + 1 :]:
                co[a][b] += wa * wb
                co[b][a] += wa * wb
    for a, row in co.items():
        scored = [(b, s / math.sqrt(norms[a] * norms[b])) for b, s in row.items() if norms[a] and norms[b]]
        scored.sort(key=lambda kv: (-kv[1], kv[0]))
        m.neighbours[a] = scored[:top_k]

    digest = hashlib.sha256()
    for p in sorted(m.category):
        digest.update(p.encode())
    digest.update(str(len(events)).encode())
    m.version = digest.hexdigest()[:12]
    m.built_at = now.isoformat()
    return m


def _popular(m: Model, exclude: set[str], category: str | None = None) -> list[tuple[str, float]]:
    pool = [p for p in m.active if p not in exclude and (category is None or m.category.get(p) == category)]
    return sorted(((p, m.popularity.get(p, 0.0) + m.rating.get(p, 0.0) / 100) for p in pool), key=lambda kv: (-kv[1], kv[0]))


def similar(m: Model, product_id: str, limit: int) -> list[dict]:
    out: list[dict] = []
    seen = {product_id}
    for pid, score in m.neighbours.get(product_id, []):
        if pid in m.active and pid not in seen:
            out.append(
                {"productId": pid, "score": round(score, 4), "reason": "Shoppers who viewed this also viewed", "basis": "co_engagement"}
            )
            seen.add(pid)
        if len(out) >= limit:
            return out
    cat = m.category.get(product_id)
    if cat:
        for pid, score in _popular(m, seen, cat):
            out.append({"productId": pid, "score": round(score, 4), "reason": "Popular in this category", "basis": "category_popularity"})
            seen.add(pid)
            if len(out) >= limit:
                return out
    reason = "Trending on MarketSphere" if cat else "Trending on MarketSphere (no history for this product yet)"
    for pid, score in _popular(m, seen):
        out.append({"productId": pid, "score": round(score, 4), "reason": reason, "basis": "global_popularity"})
        if len(out) >= limit:
            break
    return out


def for_user(m: Model, history: list[dict], exclude: list[str], limit: int) -> list[dict]:
    """Personal list from the user's own history; explained cold-start fallback when there is none."""
    seen = set(exclude) | {h["productId"] for h in history if h["kind"] == "purchase"}
    scores: dict[str, float] = defaultdict(float)
    best: dict[str, float] = {}
    because: dict[str, str] = {}
    for h in history:
        w = WEIGHTS.get(h["kind"], 0.0)
        for pid, s in m.neighbours.get(h["productId"], []):
            if pid in m.active and pid not in seen and pid != h["productId"]:
                contribution = w * s
                scores[pid] += contribution
                if contribution > best.get(pid, 0.0):  # explain with the strongest single reason
                    best[pid], because[pid] = contribution, h["productId"]
    ranked = sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))
    out = [
        {
            "productId": pid,
            "score": round(s, 4),
            "reason": "Because of items you viewed or bought",
            "basis": "personal_history",
            "sourceProductId": because.get(pid),
        }
        for pid, s in ranked[:limit]
    ]
    if len(out) < limit:
        taken = seen | {o["productId"] for o in out}
        reason = "Trending now (we don't know your taste yet)" if not history else "Trending on MarketSphere"
        for pid, s in _popular(m, taken):
            out.append({"productId": pid, "score": round(s, 4), "reason": reason, "basis": "global_popularity"})
            if len(out) >= limit:
                break
    return out
