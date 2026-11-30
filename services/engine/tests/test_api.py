from tests.conftest import make_token

QUOTE = {
    "lines": [{"lineId": "a", "sellerId": "s", "unitPriceCents": 1000, "quantity": 2, "commissionRateBps": 1000}],
    "shipping": {"feeCents": 4900, "freeFromCents": 49900},
}


def test_quote_ok(client, auth):
    r = client.post("/v1/pricing/quote", json=QUOTE, headers=auth)
    assert r.status_code == 200
    assert r.json()["data"]["totalCents"] == 6900
    assert r.headers["x-request-id"]


def test_requires_service_token(client):
    assert client.post("/v1/pricing/quote", json=QUOTE).status_code == 401


def test_rejects_expired_or_wrong_scope(client):
    expired = {"Authorization": f"Bearer {make_token(exp=1)}"}
    assert client.post("/v1/pricing/quote", json=QUOTE, headers=expired).json()["error"]["code"] == "TOKEN_EXPIRED"
    scoped = {"Authorization": f"Bearer {make_token(scope='other')}"}
    assert client.post("/v1/pricing/quote", json=QUOTE, headers=scoped).status_code == 403


def test_validation_errors_are_field_level(client, auth):
    bad = {**QUOTE, "lines": [{**QUOTE["lines"][0], "quantity": 0}]}
    r = client.post("/v1/pricing/quote", json=bad, headers=auth)
    assert r.status_code == 422 and "lines.0.quantity" in r.json()["error"]["fields"]
    dup = {**QUOTE, "lines": QUOTE["lines"] * 2}
    assert client.post("/v1/pricing/quote", json=dup, headers=auth).status_code == 422
    pct = {**QUOTE, "discount": {"code": "X", "kind": "percent", "value": 9500}}
    assert client.post("/v1/pricing/quote", json=pct, headers=auth).status_code == 422


def test_settlement_endpoint_and_duplicate_lines(client, auth):
    line = {"lineId": "sale:1", "kind": "sale", "amountCents": 1000, "commissionRateBps": 1000}
    r = client.post("/v1/settlements/compute", json={"lines": [line]}, headers=auth)
    assert r.json()["data"]["netCents"] == 900
    assert client.post("/v1/settlements/compute", json={"lines": [line, line]}, headers=auth).json()["error"]["code"] == "DUPLICATE_LINES"


def test_feed_endpoints(client, auth):
    r = client.post("/v1/feeds/price", json={"csv": "sku,price\nA-1,12\n", "currentPrices": {"A-1": 1000}}, headers=auth)
    assert r.json()["data"]["summary"] == {"update": 1, "unchanged": 0, "reject": 0}
    r = client.post(
        "/v1/feeds/catalog",
        json={"csv": "title,category,sku,price\nPen,books,P-1,10\n", "knownCategories": ["books-stationery"]},
        headers=auth,
    )
    assert r.json()["data"]["products"][0]["categorySlug"] == "books-stationery"


def test_health_ready_metrics(client):
    assert client.get("/health").json() == {"status": "ok"}
    assert client.get("/ready").status_code == 200
    assert "engine_computations_total" in client.get("/metrics").text
