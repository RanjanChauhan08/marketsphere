import time
import uuid

from tests.conftest import HOOK, H


def wait_for(pred, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


def intent(client, key="key-intent-1", amount=10000):
    return client.post(
        "/pay/v1/payment_intents", json={"amount": amount, "currency": "INR", "webhookUrl": HOOK}, headers={**H, "Idempotency-Key": key}
    )


CARD = {"number": "4242424242424242", "expMonth": 12, "expYear": 2099, "cvc": "123"}


def test_api_key_required(client):
    assert client.get("/pay/v1/payment_intents/x").status_code == 401
    assert client.get("/pay/v1/payment_intents/x", headers={"X-Sandbox-Key": "wrong"}).status_code == 401


def test_intent_creation_is_idempotent(client):
    a, b = intent(client).json(), intent(client).json()
    assert a["id"] == b["id"] and a["status"] == "requires_payment"
    other = client.post(
        "/pay/v1/payment_intents",
        json={"amount": 1, "currency": "INR", "webhookUrl": HOOK},
        headers={**H, "Idempotency-Key": "key-intent-1"},
    )
    assert other.status_code == 422 and other.json()["error"]["code"] == "IDEMPOTENCY_KEY_REUSED"
    assert client.post("/pay/v1/payment_intents", json={"amount": 1, "currency": "INR", "webhookUrl": HOOK}, headers=H).status_code == 400


def test_successful_payment_charges_once_and_sends_signed_webhook(client, receiver):
    pi = intent(client).json()["id"]
    r1 = client.post(f"/pay/v1/payment_intents/{pi}/confirm", json={"card": CARD}, headers={**H, "Idempotency-Key": "confirm-aaaa"})
    r2 = client.post(f"/pay/v1/payment_intents/{pi}/confirm", json={"card": CARD}, headers={**H, "Idempotency-Key": "confirm-bbbb"})
    assert r1.json()["status"] == r2.json()["status"] == "succeeded"
    assert client.get(f"/_sandbox/intents/{pi}/charges", headers=H).json()["charges"] == 1
    assert wait_for(lambda: any(e["event"]["type"] == "payment_intent.succeeded" for e in receiver.received))
    assert all(e["valid"] for e in receiver.received)


def test_duplicate_deliveries_on_request(client, receiver):
    pi = intent(client, "key-intent-dup").json()["id"]
    client.post(
        f"/pay/v1/payment_intents/{pi}/confirm",
        json={"card": CARD},
        headers={**H, "Idempotency-Key": "confirm-dup1", "X-Sandbox-Duplicate-Webhooks": "3"},
    )
    assert wait_for(lambda: len([e for e in receiver.received if e["event"]["data"]["id"] == pi]) == 3)
    assert len({e["event"]["id"] for e in receiver.received if e["event"]["data"]["id"] == pi}) == 1  # same event id


def test_declined_card_then_retry_succeeds(client):
    pi = intent(client, "key-intent-dec").json()["id"]
    bad = client.post(
        f"/pay/v1/payment_intents/{pi}/confirm",
        json={"card": {**CARD, "number": "4000000000000002"}},
        headers={**H, "Idempotency-Key": "confirm-dec1"},
    )
    assert bad.json()["status"] == "failed" and bad.json()["failureCode"] == "card_declined"
    ok = client.post(f"/pay/v1/payment_intents/{pi}/confirm", json={"card": CARD}, headers={**H, "Idempotency-Key": "confirm-dec2"})
    assert ok.json()["status"] == "succeeded"


def test_expired_card_and_async_card(client):
    pi = intent(client, "key-intent-exp").json()["id"]
    r = client.post(
        f"/pay/v1/payment_intents/{pi}/confirm", json={"card": {**CARD, "expYear": 2001}}, headers={**H, "Idempotency-Key": "confirm-exp1"}
    )
    assert r.json()["failureCode"] == "expired_card"
    pi2 = intent(client, "key-intent-async").json()["id"]
    r = client.post(
        f"/pay/v1/payment_intents/{pi2}/confirm",
        json={"card": {**CARD, "number": "4000000000000259"}},
        headers={**H, "Idempotency-Key": "confirm-async"},
    )
    assert r.json()["status"] == "processing"
    assert wait_for(lambda: client.get(f"/pay/v1/payment_intents/{pi2}", headers=H).json()["status"] == "succeeded", 4)


def test_refunds_are_capped_and_idempotent(client):
    pi = intent(client, "key-intent-ref").json()["id"]
    client.post(f"/pay/v1/payment_intents/{pi}/confirm", json={"card": CARD}, headers={**H, "Idempotency-Key": "confirm-ref1"})
    body = {"paymentIntent": pi, "amount": 6000, "webhookUrl": HOOK}
    a = client.post("/pay/v1/refunds", json=body, headers={**H, "Idempotency-Key": "refund-key-1"}).json()
    b = client.post("/pay/v1/refunds", json=body, headers={**H, "Idempotency-Key": "refund-key-1"}).json()
    assert a["id"] == b["id"]
    too_much = client.post("/pay/v1/refunds", json=body, headers={**H, "Idempotency-Key": "refund-key-2"})
    assert too_much.status_code == 400 and too_much.json()["error"]["code"] == "AMOUNT_TOO_LARGE"


def test_webhook_retried_after_receiver_error(client, receiver):
    pi = intent(client, "key-intent-retry").json()["id"]
    receiver.fail_for[pi] = 1  # the first delivery of THIS intent's webhook gets a 500
    client.post(f"/pay/v1/payment_intents/{pi}/confirm", json={"card": CARD}, headers={**H, "Idempotency-Key": "confirm-retry"})
    assert wait_for(lambda: any(e["event"]["data"].get("id") == pi for e in receiver.received))

    # The receiver sees the event a moment before the delivery log row is updated; wait for that too.
    def retried_and_delivered():
        d = client.get("/_sandbox/deliveries?event_type=payment_intent.succeeded", headers=H).json()["data"]
        return any(x["attempts"] >= 2 and x["delivered"] == 1 for x in d)

    assert wait_for(retried_and_delivered)
    mine = client.get(f"/_sandbox/deliveries?object_id={pi}", headers=H).json()["data"]
    assert mine and all(x["event_type"].startswith("payment_intent.") for x in mine)


def test_fault_injection_and_webhook_allowlist(client):
    client.post("/_sandbox/faults", json={"payments_down": True}, headers=H)
    assert intent(client, "key-intent-down").status_code == 503
    client.post("/_sandbox/faults", json={"payments_down": False}, headers=H)
    evil = client.post(
        "/pay/v1/payment_intents",
        json={"amount": 1, "currency": "INR", "webhookUrl": "http://169.254.169.254/x"},
        headers={**H, "Idempotency-Key": "key-ssrf-1"},
    )
    assert evil.status_code == 400 and evil.json()["error"]["code"] == "WEBHOOK_URL_NOT_ALLOWED"


def test_shipping_label_tracking_and_ordered_events(client, receiver):
    body = {
        "shipmentId": "s1",
        "reference": "s1",
        "fromPincode": "560001",
        "to": {"name": "A", "city": "Pune", "pincode": "411001"},
        "weightGrams": 500,
        "webhookUrl": HOOK,
    }
    s = client.post("/ship/v1/shipments", json=body, headers={**H, "Idempotency-Key": "ship-key-1"}).json()
    again = client.post("/ship/v1/shipments", json=body, headers={**H, "Idempotency-Key": "ship-key-1"}).json()
    assert s["trackingNumber"] == again["trackingNumber"] and s["seq"] == 1
    for _ in range(3):
        client.post(f"/ship/v1/shipments/{s['id']}/advance", json={}, headers=H)
    final = client.get(f"/ship/v1/shipments/{s['id']}", headers=H).json()
    assert final["status"] == "delivered" and [e["seq"] for e in final["events"]] == [1, 2, 3, 4]
    assert client.post(f"/ship/v1/shipments/{s['id']}/advance", json={}, headers=H).status_code == 409


def test_object_storage_round_trip_and_key_validation(client):
    key = f"img/{uuid.uuid4()}.png"
    assert client.put(f"/storage/v1/objects/{key}", content=b"\x89PNG data", headers={**H, "Content-Type": "image/png"}).status_code == 200
    got = client.get(f"/storage/v1/objects/{key}", headers=H)
    assert got.content == b"\x89PNG data" and got.headers["content-type"] == "image/png"
    assert client.put("/storage/v1/objects/../../etc/passwd", content=b"x", headers=H).status_code in (400, 404)
    assert client.get(f"/storage/v1/objects/img/{uuid.uuid4()}.png", headers=H).status_code == 404
