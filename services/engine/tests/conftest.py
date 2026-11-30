import os
import time

import jwt
import pytest

os.environ.setdefault("SERVICE_TOKEN_SECRET", "test-service-secret-that-is-at-least-32-characters")
SECRET = os.environ["SERVICE_TOKEN_SECRET"]


def make_token(**overrides) -> str:
    """A token like the API's. Pass a claim as None to leave it out."""
    claims = {"iss": "marketsphere-api", "aud": "marketsphere-services", "sub": "user-1", "scope": "engine:compute"}
    claims["exp"] = int(time.time()) + 60
    claims.update(overrides)
    return jwt.encode({k: v for k, v in claims.items() if v is not None}, SECRET)


@pytest.fixture
def client():
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture
def auth():
    return {"Authorization": f"Bearer {make_token()}"}
