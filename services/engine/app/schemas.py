"""Request contracts. Strict types and ranges: malformed input is rejected with field-level errors."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class QuoteLine(Strict):
    lineId: str = Field(min_length=1, max_length=64)
    sellerId: str = Field(min_length=1, max_length=64)
    unitPriceCents: int = Field(gt=0, le=100_000_000)
    quantity: int = Field(ge=1, le=10)
    commissionRateBps: int = Field(ge=0, le=5000)


class Discount(Strict):
    code: str = Field(min_length=1, max_length=20)
    kind: Literal["percent", "fixed", "free_shipping"]
    value: int = Field(ge=0)
    sellerId: str | None = None
    minSubtotalCents: int = Field(default=0, ge=0)
    maxDiscountCents: int | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def check_value(self):
        if self.kind == "percent" and not 1 <= self.value <= 9000:
            raise ValueError("percent value is in basis points: 1..9000")
        if self.kind == "fixed" and self.value <= 0:
            raise ValueError("fixed value must be positive")
        return self


class Shipping(Strict):
    feeCents: int = Field(ge=0, le=1_000_000)
    freeFromCents: int = Field(ge=0)


class QuoteRequest(Strict):
    lines: list[QuoteLine] = Field(min_length=1, max_length=100)
    discount: Discount | None = None
    shipping: Shipping

    @model_validator(mode="after")
    def unique_lines(self):
        ids = [line.lineId for line in self.lines]
        if len(ids) != len(set(ids)):
            raise ValueError("lineId values must be unique")
        return self


class SettlementLine(Strict):
    lineId: str = Field(min_length=1, max_length=100)
    kind: Literal["sale", "refund"]
    amountCents: int = Field(gt=0)
    commissionRateBps: int = Field(ge=0, le=5000)
    commissionCents: int | None = Field(default=None, ge=0)


class SettlementRequest(Strict):
    lines: list[SettlementLine] = Field(min_length=1, max_length=100_000)


class PriceFeedRequest(Strict):
    csv: str = Field(min_length=1, max_length=2_000_000)
    currentPrices: dict[str, int]
    maxChangeRatio: float = Field(default=0.5, gt=0, le=10)


class CatalogFeedRequest(Strict):
    csv: str = Field(min_length=1, max_length=2_000_000)
    knownCategories: list[str] = Field(max_length=500)
    existingSkuCodes: list[str] = Field(default_factory=list, max_length=200_000)
