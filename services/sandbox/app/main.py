"""MarketSphere provider SANDBOX: SandPay (payments/refunds), SandShip (labels/tracking) and SandStore
(object storage). It imitates how real providers behave -- API keys, Idempotency-Key semantics,
asynchronous signed webhooks with retries, duplicate deliveries, out-of-order events and outages -- so
the marketplace's integration code can be exercised safely. No money moves and nothing ships.

Test cards: 4242424242424242 succeeds, 4000000000000002 is declined, 4000000000009995 has
insufficient funds, 4000000000000259 succeeds asynchronously (processing first).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Annotated, Any, Literal

import httpx
from fastapi import Depends, FastAPI, Header, Request
from fastapi.responses import Response
from prometheus_client import Counter
from pydantic import BaseModel, ConfigDict, Field

from .errors import ApiError
from .logging import configure
from .store import Store, loads
from .web import install

WEBHOOKS = Counter("sandbox_webhook_attempts_total", "Webhook delivery attempts", ["provider", "outcome"])
logger = configure("INFO")
state: dict = {"ready": False}


@dataclass
class Config:
    api_key: str
    pay_secret: str
    ship_secret: str
    allowed_webhook_prefixes: list[str]
    data_dir: str
    webhook_delay_ms: int = 300
    max_attempts: int = 6
    base_delay_ms: int = 1000
    auto_advance_seconds: int = 0
    faults: dict = field(
        default_factory=lambda: {"payments_down": False, "refunds_down": False, "webhooks_drop": False, "shipping_callbacks_down": False}
    )


def _secret(name: str) -> str:
    value = os.environ.get(name, "")
    if not value and os.environ.get(f"{name}_FILE"):
        with open(os.environ[f"{name}_FILE"], encoding="utf-8") as fh:
            value = fh.read().strip()
    if len(value) < 32:
        raise RuntimeError(f"{name} must be set and at least 32 characters long")
    return value


def load_config() -> Config:
    data_dir = os.environ.get("DATA_DIR", "./data")
    os.makedirs(os.path.join(data_dir, "objects"), exist_ok=True)
    return Config(
        api_key=_secret("SANDBOX_API_KEY"),
        pay_secret=_secret("SANDPAY_WEBHOOK_SECRET"),
        ship_secret=_secret("SANDSHIP_WEBHOOK_SECRET"),
        allowed_webhook_prefixes=[
            p.strip() for p in os.environ.get("ALLOWED_WEBHOOK_PREFIXES", "http://localhost,http://127.0.0.1").split(",") if p.strip()
        ],
        data_dir=data_dir,
        webhook_delay_ms=int(os.environ.get("WEBHOOK_DELAY_MS", "300")),
        max_attempts=int(os.environ.get("WEBHOOK_MAX_ATTEMPTS", "6")),
        base_delay_ms=int(os.environ.get("WEBHOOK_BASE_DELAY_MS", "1000")),
        auto_advance_seconds=int(os.environ.get("SANDSHIP_AUTO_ADVANCE_SECONDS", "0")),
    )


cfg: Config | None = None
store: Store | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global cfg, store
    cfg = load_config()
    store = Store(os.path.join(cfg.data_dir, "sandbox.db"))
    logger.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())
    state["ready"] = True
    stop = threading.Event()
    if cfg.auto_advance_seconds > 0:
        threading.Thread(target=_auto_advance, args=(stop,), daemon=True).start()
    yield
    stop.set()
    state["ready"] = False


app = FastAPI(title="MarketSphere Provider Sandbox (SandPay, SandShip, SandStore)", version="1.0.0", lifespan=lifespan)
install(app, logger, state)


def require_key(x_sandbox_key: Annotated[str | None, Header()] = None) -> None:
    if not x_sandbox_key or not hmac.compare_digest(x_sandbox_key, cfg.api_key):
        raise ApiError(401, "INVALID_API_KEY", "A valid X-Sandbox-Key is required.")


Key = Annotated[None, Depends(require_key)]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


def _check_webhook_url(url: str) -> str:
    """Only callback URLs on the configured prefixes are accepted (no SSRF through the sandbox)."""
    if not any(url.startswith(p) for p in cfg.allowed_webhook_prefixes):
        raise ApiError(400, "WEBHOOK_URL_NOT_ALLOWED", "The webhook URL is not on the allowed list.")
    return url


def _idempotent(scope: str, key: str | None, body: Any, run) -> Any:
    """Same key + same body => same stored response; same key + different body => 422."""
    if not key or not re.fullmatch(r"[A-Za-z0-9_-]{8,100}", key):
        raise ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (8-100 characters).")
    request_hash = hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()
    with store.tx() as db:
        row = db.execute("SELECT request_hash, status, body FROM idempotency WHERE scope = ? AND key = ?", (scope, key)).fetchone()
        if row:
            if row["request_hash"] != request_hash:
                raise ApiError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used with a different request.")
            return json.loads(row["body"])
        result, after = run(db)
        db.execute(
            "INSERT INTO idempotency (scope, key, request_hash, status, body) VALUES (?, ?, ?, 200, ?)",
            (scope, key, request_hash, json.dumps(result)),
        )
    for fn in after:  # side effects (webhooks) only after the state change is committed
        fn()
    return result


# ------------------------------------------------------------------ webhook delivery
def _sign(secret: str, body: bytes, ts: int) -> str:
    return f"t={ts},v1={hmac.new(secret.encode(), f'{ts}.'.encode() + body, hashlib.sha256).hexdigest()}"


def _event(event_type: str, data: dict) -> dict:
    return {"id": f"evt_{secrets.token_hex(10)}", "type": event_type, "created": int(time.time()), "data": data}


def emit(provider: Literal["sandpay", "sandship"], url: str, event: dict, copies: int = 1) -> None:
    payload = json.dumps(event)
    for _ in range(max(1, min(copies, 5))):
        store.execute(
            "INSERT INTO deliveries (provider, event_id, event_type, url, payload) VALUES (?, ?, ?, ?, ?)",
            provider,
            event["id"],
            event["type"],
            url,
            payload,
        )
        row = store.one("SELECT max(id) AS id FROM deliveries")
        threading.Thread(target=_deliver, args=(row["id"],), daemon=True).start()


def _deliver(delivery_id: int) -> None:
    """At-least-once delivery with exponential back-off, like real providers. The receiver must dedupe."""
    time.sleep(cfg.webhook_delay_ms / 1000)
    d = store.one("SELECT * FROM deliveries WHERE id = ?", delivery_id)
    if not d:
        return
    secret = cfg.pay_secret if d["provider"] == "sandpay" else cfg.ship_secret
    for attempt in range(1, cfg.max_attempts + 1):
        dropped = cfg.faults["webhooks_drop"] or (d["provider"] == "sandship" and cfg.faults["shipping_callbacks_down"])
        status = None
        if not dropped:
            body = d["payload"].encode()
            try:
                r = httpx.post(
                    d["url"],
                    content=body,
                    timeout=5,
                    headers={
                        "Content-Type": "application/json",
                        f"X-{d['provider'].capitalize()}-Signature": _sign(secret, body, int(time.time())),
                    },
                )
                status = r.status_code
            except httpx.HTTPError:
                status = 0
        store.execute(
            "UPDATE deliveries SET attempts = ?, last_status = ?, delivered = ? WHERE id = ?",
            attempt,
            status,
            1 if status and 200 <= status < 300 else 0,
            delivery_id,
        )
        if status and 200 <= status < 300:
            WEBHOOKS.labels(d["provider"], "delivered").inc()
            return
        WEBHOOKS.labels(d["provider"], "dropped" if dropped else "failed").inc()
        if attempt < cfg.max_attempts:
            time.sleep(cfg.base_delay_ms / 1000 * 2 ** (attempt - 1))
    logger.warning(f"webhook {d['event_id']} gave up after {cfg.max_attempts} attempts")


# ------------------------------------------------------------------ SandPay
class IntentIn(Strict):
    amount: int = Field(gt=0, le=100_000_000)
    currency: Literal["INR"]
    metadata: dict[str, str] = Field(default_factory=dict)
    webhookUrl: str = Field(max_length=300)


class Card(Strict):
    number: str = Field(pattern=r"^\d{16}$")
    expMonth: int = Field(ge=1, le=12)
    expYear: int = Field(ge=2000, le=2100)
    cvc: str = Field(pattern=r"^\d{3,4}$")


class ConfirmIn(Strict):
    card: Card


class RefundIn(Strict):
    paymentIntent: str
    amount: int = Field(gt=0)
    metadata: dict[str, str] = Field(default_factory=dict)
    webhookUrl: str = Field(max_length=300)


def _intent(row: dict, status: str | None = None, failure: str | None = None) -> dict:
    return {
        "id": row["id"],
        "status": status or row["status"],
        "amount": row["amount"],
        "currency": row["currency"],
        "metadata": loads(row["metadata"]),
        "failureCode": failure if failure is not None else row["failure_code"],
        "amountRefunded": row["refunded"],
    }


def _down(flag: str, what: str):
    if cfg.faults[flag]:
        raise ApiError(503, "PROVIDER_UNAVAILABLE", f"{what} is temporarily unavailable (sandbox fault injection).")


@app.post("/pay/v1/payment_intents")
def create_intent(body: IntentIn, _: Key, idempotency_key: Annotated[str | None, Header()] = None):
    _down("payments_down", "SandPay")
    _check_webhook_url(body.webhookUrl)

    def run(db):
        pid = f"pi_{secrets.token_hex(12)}"
        db.execute(
            "INSERT INTO intents (id, amount, currency, status, metadata, webhook_url) VALUES (?, ?, ?, 'requires_payment', ?, ?)",
            (pid, body.amount, body.currency, json.dumps(body.metadata), body.webhookUrl),
        )
        return _intent(dict(db.execute("SELECT * FROM intents WHERE id = ?", (pid,)).fetchone())), []

    return _idempotent("intent", idempotency_key, body.model_dump(), run)


@app.get("/pay/v1/payment_intents/{intent_id}")
def get_intent(intent_id: str, _: Key):
    row = store.one("SELECT * FROM intents WHERE id = ?", intent_id)
    if not row:
        raise ApiError(404, "NOT_FOUND", "No such payment intent.")
    return _intent(row)


@app.post("/pay/v1/payment_intents/{intent_id}/confirm")
def confirm(
    intent_id: str,
    body: ConfirmIn,
    _: Key,
    idempotency_key: Annotated[str | None, Header()] = None,
    x_sandbox_duplicate_webhooks: Annotated[int, Header(ge=1, le=5)] = 1,
):
    _down("payments_down", "SandPay")

    def run(db):
        row = db.execute("SELECT * FROM intents WHERE id = ?", (intent_id,)).fetchone()
        if not row:
            raise ApiError(404, "NOT_FOUND", "No such payment intent.")
        row = dict(row)
        if row["status"] in ("succeeded", "processing"):  # never charged twice
            return _intent(row), []
        card = body.card
        now = datetime.now(timezone.utc)
        if (card.expYear, card.expMonth) < (now.year, now.month):
            outcome = "expired_card"
        else:
            outcome = {
                "4242424242424242": "succeeded",
                "4000000000000002": "card_declined",
                "4000000000009995": "insufficient_funds",
                "4000000000000259": "processing",
            }.get(card.number, "card_not_supported")
        if outcome == "succeeded":
            db.execute("UPDATE intents SET status = 'succeeded', failure_code = NULL, charges = charges + 1 WHERE id = ?", (intent_id,))
            final = _intent(dict(db.execute("SELECT * FROM intents WHERE id = ?", (intent_id,)).fetchone()))
            return final, [
                lambda: emit("sandpay", row["webhook_url"], _event("payment_intent.succeeded", final), x_sandbox_duplicate_webhooks)
            ]
        if outcome == "processing":
            db.execute("UPDATE intents SET status = 'processing' WHERE id = ?", (intent_id,))
            return _intent(dict(db.execute("SELECT * FROM intents WHERE id = ?", (intent_id,)).fetchone())), [
                lambda: threading.Thread(target=_finish_async, args=(intent_id, x_sandbox_duplicate_webhooks), daemon=True).start()
            ]
        db.execute("UPDATE intents SET failure_code = ? WHERE id = ?", (outcome, intent_id))
        failed = _intent(dict(db.execute("SELECT * FROM intents WHERE id = ?", (intent_id,)).fetchone()), status="failed", failure=outcome)
        return failed, [lambda: emit("sandpay", row["webhook_url"], _event("payment_intent.payment_failed", failed))]

    return _idempotent(f"confirm:{intent_id}", idempotency_key, body.model_dump(), run)


def _finish_async(intent_id: str, copies: int) -> None:
    time.sleep(1.5)
    with store.tx() as db:
        db.execute("UPDATE intents SET status = 'succeeded', charges = charges + 1 WHERE id = ? AND status = 'processing'", (intent_id,))
        row = dict(db.execute("SELECT * FROM intents WHERE id = ?", (intent_id,)).fetchone())
    emit("sandpay", row["webhook_url"], _event("payment_intent.succeeded", _intent(row)), copies)


@app.post("/pay/v1/refunds")
def refund(body: RefundIn, _: Key, idempotency_key: Annotated[str | None, Header()] = None):
    _down("refunds_down", "SandPay refunds")
    _check_webhook_url(body.webhookUrl)

    def run(db):
        row = db.execute("SELECT * FROM intents WHERE id = ?", (body.paymentIntent,)).fetchone()
        if not row or row["status"] != "succeeded":
            raise ApiError(400, "NOT_REFUNDABLE", "Only succeeded payments can be refunded.")
        if body.amount > row["amount"] - row["refunded"]:
            raise ApiError(400, "AMOUNT_TOO_LARGE", "The refund exceeds the amount still refundable.")
        rid = f"re_{secrets.token_hex(12)}"
        db.execute("UPDATE intents SET refunded = refunded + ? WHERE id = ?", (body.amount, body.paymentIntent))
        db.execute(
            "INSERT INTO refunds (id, intent_id, amount, status, metadata, webhook_url) VALUES (?, ?, ?, 'succeeded', ?, ?)",
            (rid, body.paymentIntent, body.amount, json.dumps(body.metadata), body.webhookUrl),
        )
        out = {"id": rid, "paymentIntent": body.paymentIntent, "amount": body.amount, "status": "succeeded", "metadata": body.metadata}
        return out, [lambda: emit("sandpay", body.webhookUrl, _event("refund.succeeded", out))]

    return _idempotent("refund", idempotency_key, body.model_dump(), run)


# ------------------------------------------------------------------ SandShip
class Destination(Strict):
    name: str = Field(min_length=1, max_length=80)
    city: str = Field(min_length=1, max_length=80)
    pincode: str = Field(pattern=r"^[1-9][0-9]{5}$")


class ShipmentIn(Strict):
    shipmentId: str = Field(min_length=1, max_length=64)
    reference: str = Field(min_length=1, max_length=64)
    fromPincode: str = Field(pattern=r"^[1-9][0-9]{5}$")
    to: Destination
    weightGrams: int = Field(gt=0, le=200_000)
    webhookUrl: str = Field(max_length=300)


NEXT = {"label_created": "in_transit", "in_transit": "out_for_delivery", "out_for_delivery": "delivered"}
DESCRIPTIONS = {
    "label_created": "Label created; awaiting pickup",
    "in_transit": "Picked up and in transit",
    "out_for_delivery": "Out for delivery",
    "delivered": "Delivered",
}


def _shipment(row: dict) -> dict:
    return {
        "id": row["id"],
        "reference": row["reference"],
        "trackingNumber": row["tracking_number"],
        "status": row["status"],
        "seq": row["seq"],
        "events": loads(row["events"]),
    }


def _shipment_event(row: dict, ev: dict) -> dict:
    return _event("shipment.updated", {"id": row["id"], "reference": row["reference"], "trackingNumber": row["tracking_number"], **ev})


@app.post("/ship/v1/shipments")
def create_shipment(body: ShipmentIn, _: Key, idempotency_key: Annotated[str | None, Header()] = None):
    _check_webhook_url(body.webhookUrl)

    def run(db):
        sid = f"shp_{secrets.token_hex(10)}"
        tracking = f"SS{secrets.randbelow(10**8):08d}IN"
        ev = {
            "seq": 1,
            "status": "label_created",
            "description": DESCRIPTIONS["label_created"],
            "occurredAt": datetime.now(timezone.utc).isoformat(),
        }
        db.execute(
            "INSERT INTO shipments (id, reference, tracking_number, status, seq, events, webhook_url) VALUES (?, ?, ?, 'label_created', 1, ?, ?)",
            (sid, body.reference, tracking, json.dumps([ev]), body.webhookUrl),
        )
        row = dict(db.execute("SELECT * FROM shipments WHERE id = ?", (sid,)).fetchone())
        return _shipment(row), [lambda: emit("sandship", row["webhook_url"], _shipment_event(row, ev))]

    return _idempotent("shipment", idempotency_key, body.model_dump(), run)


@app.get("/ship/v1/shipments/{shipment_id}")
def get_shipment(shipment_id: str, _: Key):
    row = store.one("SELECT * FROM shipments WHERE id = ?", shipment_id)
    if not row:
        raise ApiError(404, "NOT_FOUND", "No such shipment.")
    return _shipment(row)


def advance_shipment(shipment_id: str, to: str | None = None) -> dict:
    with store.tx() as db:
        row = db.execute("SELECT * FROM shipments WHERE id = ?", (shipment_id,)).fetchone()
        if not row:
            raise ApiError(404, "NOT_FOUND", "No such shipment.")
        row = dict(row)
        nxt = to or NEXT.get(row["status"])
        if not nxt:
            raise ApiError(409, "ALREADY_DELIVERED", "This shipment is already delivered.")
        ev = {
            "seq": row["seq"] + 1,
            "status": nxt,
            "description": DESCRIPTIONS.get(nxt, nxt),
            "occurredAt": datetime.now(timezone.utc).isoformat(),
        }
        events = loads(row["events"]) + [ev]
        db.execute("UPDATE shipments SET status = ?, seq = ?, events = ? WHERE id = ?", (nxt, ev["seq"], json.dumps(events), shipment_id))
        row.update(status=nxt, seq=ev["seq"], events=json.dumps(events))
    emit("sandship", row["webhook_url"], _shipment_event(row, ev))
    return _shipment(row)


class AdvanceIn(Strict):
    to: Literal["in_transit", "out_for_delivery", "delivered", "exception"] | None = None


@app.post("/ship/v1/shipments/{shipment_id}/advance")
def advance(shipment_id: str, body: AdvanceIn, _: Key):
    """Sandbox control: move a parcel to its next scan (what a courier's scanners would do)."""
    return advance_shipment(shipment_id, body.to)


def _auto_advance(stop: threading.Event) -> None:
    while not stop.wait(cfg.auto_advance_seconds):
        for row in store.all("SELECT id FROM shipments WHERE status <> 'delivered'"):
            try:
                advance_shipment(row["id"])
            except ApiError:
                pass


# ------------------------------------------------------------------ SandStore (object storage)
OBJECT_KEY = re.compile(r"^(img|feeds)/[a-f0-9-]{36}\.(png|jpg|webp|csv)$")
MAX_OBJECT_BYTES = 6 * 1024 * 1024


def _object_path(key: str) -> str:
    if not OBJECT_KEY.fullmatch(key):
        raise ApiError(400, "INVALID_KEY", "Object keys must be generated by the API.")
    return os.path.join(cfg.data_dir, "objects", hashlib.sha256(key.encode()).hexdigest())


@app.put("/storage/v1/objects/{key:path}")
async def put_object(key: str, request: Request, _: Key):
    path = _object_path(key)
    body = await request.body()
    if not body or len(body) > MAX_OBJECT_BYTES:
        raise ApiError(413, "OBJECT_TOO_LARGE", "Objects must be 1 byte to 6 MB.")
    tmp = f"{path}.tmp"
    with open(tmp, "wb") as fh:
        fh.write(body)
    with open(f"{path}.meta", "w", encoding="utf-8") as fh:
        json.dump({"contentType": request.headers.get("content-type", "application/octet-stream"), "size": len(body)}, fh)
    os.replace(tmp, path)  # atomic: a reader never sees half a file
    return {"key": key, "size": len(body)}


@app.get("/storage/v1/objects/{key:path}")
def get_object(key: str, _: Key):
    path = _object_path(key)
    if not os.path.exists(path):
        raise ApiError(404, "NOT_FOUND", "No such object.")
    with open(f"{path}.meta", encoding="utf-8") as fh:
        meta = json.load(fh)
    with open(path, "rb") as fh:
        return Response(content=fh.read(), media_type=meta["contentType"])


# ------------------------------------------------------------------ sandbox controls (tests, drills, demos)
class FaultsIn(Strict):
    payments_down: bool | None = None
    refunds_down: bool | None = None
    webhooks_drop: bool | None = None
    shipping_callbacks_down: bool | None = None


@app.get("/_sandbox/faults")
def get_faults(_: Key):
    return cfg.faults


@app.post("/_sandbox/faults")
def set_faults(body: FaultsIn, _: Key):
    for k, v in body.model_dump().items():
        if v is not None:
            cfg.faults[k] = v
    logger.warning(f"fault injection: {cfg.faults}")
    return cfg.faults


@app.get("/_sandbox/deliveries")
def deliveries(_: Key, event_type: str | None = None, object_id: str | None = None, limit: int = 50):
    """Webhook delivery log. object_id filters by the intent/refund/shipment id the event is about."""
    rows = store.all(
        "SELECT id, provider, event_id, event_type, url, attempts, last_status, delivered, created_at FROM deliveries"
        " WHERE (? IS NULL OR event_type = ?) AND (? IS NULL OR json_extract(payload, '$.data.id') = ?) ORDER BY id DESC LIMIT ?",
        event_type,
        event_type,
        object_id,
        object_id,
        min(limit, 500),
    )
    return {"data": rows}


@app.post("/_sandbox/deliveries/{delivery_id}/redeliver")
def redeliver(delivery_id: int, _: Key):
    d = store.one("SELECT * FROM deliveries WHERE id = ?", delivery_id)
    if not d:
        raise ApiError(404, "NOT_FOUND", "No such delivery.")
    emit(d["provider"], d["url"], json.loads(d["payload"]))
    return {"redelivered": d["event_id"]}


@app.get("/_sandbox/intents/{intent_id}/charges")
def charges(intent_id: str, _: Key):
    row = store.one("SELECT id, charges, refunded, amount FROM intents WHERE id = ?", intent_id)
    if not row:
        raise ApiError(404, "NOT_FOUND", "No such payment intent.")
    return row
