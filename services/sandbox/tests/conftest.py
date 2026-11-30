import hashlib
import hmac
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

KEY = "test-sandbox-key-that-is-at-least-32-characters"
PAY = "test-sandpay-secret-that-is-at-least-32-chars"
SHIP = "test-sandship-secret-that-is-at-least-32-char"
os.environ.update(
    SANDBOX_API_KEY=KEY,
    SANDPAY_WEBHOOK_SECRET=PAY,
    SANDSHIP_WEBHOOK_SECRET=SHIP,
    ALLOWED_WEBHOOK_PREFIXES="http://127.0.0.1:18999",
    WEBHOOK_DELAY_MS="10",
    WEBHOOK_BASE_DELAY_MS="20",
    WEBHOOK_MAX_ATTEMPTS="3",
)


class Receiver(BaseHTTPRequestHandler):
    received: list = []
    fail_next = 0
    fail_for: dict = {}  # object id -> number of deliveries to fail (isolates retry tests from other tests' events)

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers["Content-Length"]))
        sig = self.headers.get("X-Sandpay-Signature") or self.headers.get("X-Sandship-Signature")
        parts = dict(p.split("=") for p in sig.split(","))
        secret = PAY if self.headers.get("X-Sandpay-Signature") else SHIP
        expected = hmac.new(secret.encode(), f"{parts['t']}.".encode() + body, hashlib.sha256).hexdigest()
        obj = json.loads(body).get("data", {}).get("id")
        if Receiver.fail_for.get(obj, 0) > 0:
            Receiver.fail_for[obj] -= 1
            self.send_response(500)
        elif Receiver.fail_next > 0:
            Receiver.fail_next -= 1
            self.send_response(500)
        else:
            Receiver.received.append({"valid": expected == parts["v1"], "event": json.loads(body)})
            self.send_response(200)
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.fixture(scope="session")
def receiver():
    server = HTTPServer(("127.0.0.1", 18999), Receiver)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield Receiver
    server.shutdown()


@pytest.fixture
def client(tmp_path, monkeypatch, receiver):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    receiver.received.clear()
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c


H = {"X-Sandbox-Key": KEY}
HOOK = "http://127.0.0.1:18999/hook"
