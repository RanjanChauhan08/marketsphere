"""Settings read once at startup. A missing or weak secret stops the service from starting."""

import os
from dataclasses import dataclass
from functools import lru_cache


@dataclass(frozen=True)
class Settings:
    service_token_secret: str
    log_level: str = "INFO"


@lru_cache
def get_settings() -> Settings:
    secret = os.environ.get("SERVICE_TOKEN_SECRET", "")
    secret_file = os.environ.get("SERVICE_TOKEN_SECRET_FILE")
    if not secret and secret_file:  # Docker secret injection
        with open(secret_file, encoding="utf-8") as fh:
            secret = fh.read().strip()
    if len(secret) < 32:
        raise RuntimeError("SERVICE_TOKEN_SECRET must be set and at least 32 characters long")
    return Settings(service_token_secret=secret, log_level=os.environ.get("LOG_LEVEL", "INFO").upper())
