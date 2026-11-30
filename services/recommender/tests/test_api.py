from tests.conftest import make_token

SNAPSHOT = {
    "products": [{"productId": "a", "categoryId": "c"}, {"productId": "b", "categoryId": "c"}],
    "events": [
        {"userKey": "u1", "productId": "a", "kind": "view", "at": "2026-11-30T10:00:00Z"},
        {"userKey": "u1", "productId": "b", "kind": "purchase", "at": "2026-11-30T11:00:00Z"},
    ],
}


def test_not_ready_until_model_loaded_then_serves(client, auth):
    import app.main as main

    main._model = main.rec.Model()  # fresh, empty
    r = client.get("/v1/recommendations/similar/a", headers=auth)
    assert r.status_code == 503 and r.json()["error"]["code"] == "MODEL_NOT_READY"
    loaded = client.post("/v1/model", json=SNAPSHOT, headers=auth)
    assert loaded.status_code == 200 and loaded.json()["data"]["events"] == 2
    r = client.get("/v1/recommendations/similar/a?limit=5", headers=auth)
    assert r.status_code == 200 and r.json()["data"][0]["productId"] == "b"
    r = client.post("/v1/recommendations/for-user", json={"history": [], "limit": 2}, headers=auth)
    assert r.json()["data"][0]["basis"] == "global_popularity"


def test_auth_and_validation(client, auth):
    assert client.post("/v1/model", json=SNAPSHOT).status_code == 401
    bad_scope = {"Authorization": f"Bearer {make_token(scope='x')}"}
    assert client.get("/v1/model", headers=bad_scope).status_code == 403
    bad = {**SNAPSHOT, "events": [{**SNAPSHOT["events"][0], "kind": "like"}]}
    r = client.post("/v1/model", json=bad, headers=auth)
    assert r.status_code == 422 and r.json()["error"]["code"] == "VALIDATION_ERROR"
    assert client.get("/v1/recommendations/similar/a?limit=0", headers=auth).status_code == 422


def test_health_and_metrics(client):
    assert client.get("/health").status_code == 200
    assert "recommendations_served_total" in client.get("/metrics").text
