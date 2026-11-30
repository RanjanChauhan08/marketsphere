"""MarketSphere pricing & feed engine.

A stateless computation service owned by the API: promotion rules, shipping and commission for cart
quotes, settlement arithmetic, and bulk price/catalog feed normalisation. PostgreSQL (owned by the API)
stays the system of record; this service never stores business data.
"""

from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, FastAPI
from prometheus_client import Counter

from . import feeds, pricing
from .auth import require_service_token
from .config import get_settings
from .errors import ApiError
from .logging import configure
from .schemas import CatalogFeedRequest, PriceFeedRequest, QuoteRequest, SettlementRequest
from .web import install

COMPUTATIONS = Counter("engine_computations_total", "Computations by endpoint", ["endpoint"])
logger = configure("INFO")
state = {"ready": False}


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings = get_settings()  # fail fast on bad configuration
    logger.setLevel(settings.log_level)
    state["ready"] = True
    logger.info("engine started")
    yield
    state["ready"] = False


app = FastAPI(title="MarketSphere Pricing & Feed Engine", version="1.0.0", lifespan=lifespan)
install(app, logger, state)
Caller = Annotated[str, Depends(require_service_token)]


@app.post("/v1/pricing/quote")
def quote(body: QuoteRequest, _: Caller):
    COMPUTATIONS.labels("quote").inc()
    return {"data": pricing.quote(body.lines, body.discount, body.shipping)}


@app.post("/v1/settlements/compute")
def settlements(body: SettlementRequest, _: Caller):
    COMPUTATIONS.labels("settlement").inc()
    ids = [line.lineId for line in body.lines]
    if len(ids) != len(set(ids)):
        raise ApiError(422, "DUPLICATE_LINES", "Each settlement line must be unique.")
    return {"data": pricing.settle(body.lines)}


@app.post("/v1/feeds/price")
def price_feed(body: PriceFeedRequest, _: Caller):
    COMPUTATIONS.labels("price_feed").inc()
    try:
        return {"data": feeds.price_feed(body.csv, body.currentPrices, body.maxChangeRatio)}
    except feeds.FeedError as exc:
        raise ApiError(422, "FEED_INVALID", str(exc)) from exc


@app.post("/v1/feeds/catalog")
def catalog_feed(body: CatalogFeedRequest, _: Caller):
    COMPUTATIONS.labels("catalog_feed").inc()
    try:
        return {"data": feeds.catalog_feed(body.csv, body.knownCategories, body.existingSkuCodes)}
    except feeds.FeedError as exc:
        raise ApiError(422, "FEED_INVALID", str(exc)) from exc
