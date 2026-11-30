"""MarketSphere recommendation service.

Holds an in-memory model derived from catalog facts and product events that the API pushes to it
(POST /v1/model). The API stays the system of record: this service only stores derived scores and
never decides what is sold. Until the first model arrives, recommendation endpoints answer 503
MODEL_NOT_READY and the API uses its own simple fallback.
"""

import threading
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, FastAPI, Path, Query
from prometheus_client import Counter, Gauge

from . import model as rec
from .auth import require_service_token
from .config import get_settings
from .errors import ApiError
from .logging import configure
from .schemas import ModelSnapshot, UserRequest
from .web import install

SERVED = Counter("recommendations_served_total", "Recommendation lists served", ["kind", "basis"])
MODEL_EVENTS = Gauge("recommender_model_events", "Events in the current model")
logger = configure("INFO")
state: dict = {"ready": False}
_lock = threading.Lock()
_model = rec.Model()


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings = get_settings()
    logger.setLevel(settings.log_level)
    state["ready"] = True
    yield
    state["ready"] = False


app = FastAPI(title="MarketSphere Recommendations", version="1.0.0", lifespan=lifespan)
install(app, logger, state)
Caller = Annotated[str, Depends(require_service_token)]


def current() -> rec.Model:
    if not _model.ready:
        raise ApiError(503, "MODEL_NOT_READY", "The recommendation model has not been built yet.")
    return _model


@app.post("/v1/model")
def load_model(body: ModelSnapshot, _: Caller):
    global _model
    built = rec.build([p.model_dump() for p in body.products], [e.model_dump() for e in body.events])
    with _lock:  # swap atomically: readers see the old or the new model, never a half-built one
        _model = built
    state["modelVersion"] = built.version
    MODEL_EVENTS.set(built.events)
    logger.info("model rebuilt", extra={"rows": built.events})
    return {"data": {"version": built.version, "products": len(built.category), "events": built.events, "builtAt": built.built_at}}


@app.get("/v1/model")
def model_info(_: Caller):
    m = current()
    return {"data": {"version": m.version, "products": len(m.category), "events": m.events, "builtAt": m.built_at}}


@app.get("/v1/recommendations/similar/{product_id}")
def similar(product_id: Annotated[str, Path(min_length=1, max_length=64)], _: Caller, limit: Annotated[int, Query(ge=1, le=50)] = 10):
    items = rec.similar(current(), product_id, limit)
    for i in items:
        SERVED.labels("similar", i["basis"]).inc()
    return {"data": items}


@app.post("/v1/recommendations/for-user")
def for_user(body: UserRequest, _: Caller):
    items = rec.for_user(current(), [h.model_dump() for h in body.history], body.exclude, body.limit)
    for i in items:
        SERVED.labels("user", i["basis"]).inc()
    return {"data": items}
