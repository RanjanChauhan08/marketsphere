from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProductFact(Strict):
    productId: str = Field(min_length=1, max_length=64)
    categoryId: str = Field(min_length=1, max_length=64)
    sellerId: str | None = None
    active: bool = True
    rating: float = Field(default=0, ge=0, le=5)


class Event(Strict):
    userKey: str = Field(min_length=1, max_length=64)
    productId: str = Field(min_length=1, max_length=64)
    kind: Literal["view", "add_to_cart", "purchase"]
    at: datetime


class ModelSnapshot(Strict):
    products: list[ProductFact] = Field(max_length=200_000)
    events: list[Event] = Field(max_length=500_000)


class HistoryItem(Strict):
    productId: str = Field(min_length=1, max_length=64)
    kind: Literal["view", "add_to_cart", "purchase"]


class UserRequest(Strict):
    history: list[HistoryItem] = Field(default_factory=list, max_length=200)
    exclude: list[str] = Field(default_factory=list, max_length=500)
    limit: int = Field(default=10, ge=1, le=50)
