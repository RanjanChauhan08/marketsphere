"""Bulk feed processing: price imports and catalog normalisation.

Feeds come from sellers' spreadsheets, so they are messy: header names vary, prices carry "₹" and
thousands separators, attribute names are spelt differently, rows repeat. Every row ends up either
accepted (normalised) or rejected with human-readable reasons; nothing is silently dropped or guessed.
Output order follows the input line numbers, so results are deterministic.
"""

from __future__ import annotations

import csv
import io
import re
from decimal import Decimal, InvalidOperation

MAX_PRICE_CENTS = 100_000_000
SKU_RE = re.compile(r"^[A-Z0-9][A-Z0-9-]{1,39}$")
HEADER_ALIASES = {
    "sku": "sku_code",
    "skucode": "sku_code",
    "sku_code": "sku_code",
    "code": "sku_code",
    "price": "price",
    "priceinr": "price",
    "price_inr": "price",
    "sellingprice": "price",
    "mrp": "compare_at_price",
    "compareat": "compare_at_price",
    "compare_at_price": "compare_at_price",
    "wasprice": "compare_at_price",
    "currency": "currency",
    "title": "title",
    "name": "title",
    "productname": "title",
    "brand": "brand",
    "category": "category",
    "description": "description",
    "color": "color",
    "colour": "color",
    "size": "size",
    "material": "material",
    "weight": "weight_grams",
    "weightgrams": "weight_grams",
    "weight_grams": "weight_grams",
}
CATEGORY_ALIASES = {
    "home & kitchen": "home-kitchen",
    "home and kitchen": "home-kitchen",
    "kitchen": "home-kitchen",
    "sports": "sports-outdoors",
    "sports & outdoors": "sports-outdoors",
    "books": "books-stationery",
    "stationery": "books-stationery",
    "clothing": "fashion",
    "apparel": "fashion",
}


class FeedError(ValueError):
    pass


def _norm_header(h: str) -> str:
    key = re.sub(r"[^a-z0-9_]", "", h.strip().lower().replace(" ", ""))
    return HEADER_ALIASES.get(key, HEADER_ALIASES.get(key.replace("_", ""), key))


def read_rows(text: str) -> list[tuple[int, dict[str, str]]]:
    """Parses CSV (comma or semicolon), normalises headers, skips blank lines. Returns (line, row)."""
    text = text.lstrip("﻿")
    sample = text[:2048]
    delimiter = ";" if sample.count(";") > sample.count(",") else ","
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    try:
        header = next(reader)
    except StopIteration as exc:
        raise FeedError("The file is empty.") from exc
    cols = [_norm_header(h) for h in header]
    rows = []
    for idx, raw in enumerate(reader, start=2):
        if not any(c.strip() for c in raw):
            continue
        rows.append((idx, {cols[i]: raw[i].strip() for i in range(min(len(cols), len(raw)))}))
    return rows


def parse_money(value: str | None) -> int | None:
    """'₹1,299.50' / '1299' / '1 299,00' -> paise. Raises FeedError on anything ambiguous."""
    if value is None or value.strip() == "":
        return None
    v = value.replace("₹", "").replace("INR", "").replace("Rs.", "").replace("Rs", "").strip()
    v = v.replace(" ", "").replace(" ", "")
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d{1,2})?|\d+(\.\d{1,2})?", v):
        v = v.replace(",", "")
    elif re.fullmatch(r"\d+,\d{1,2}", v):  # decimal comma
        v = v.replace(",", ".")
    else:
        raise FeedError(f"'{value}' is not a valid amount")
    try:
        cents = int((Decimal(v) * 100).to_integral_exact())
    except (InvalidOperation, ArithmeticError) as exc:
        raise FeedError(f"'{value}' is not a valid amount") from exc
    if cents <= 0 or cents > MAX_PRICE_CENTS:
        raise FeedError("price must be between ₹0.01 and ₹10,00,000")
    return cents


def norm_sku(value: str) -> str:
    return re.sub(r"[\s_]+", "-", value.strip().upper())


def price_feed(text: str, current: dict[str, int], max_change_ratio: float) -> dict:
    rows_out = []
    seen: dict[str, int] = {}
    parsed = read_rows(text)
    for line, row in parsed:
        errors: list[str] = []
        sku = norm_sku(row.get("sku_code", ""))
        new_price = compare_at = None
        if not sku:
            errors.append("sku_code is required")
        elif not SKU_RE.match(sku):
            errors.append(f"'{sku}' is not a valid SKU code")
        elif sku in seen:
            errors.append(f"duplicate SKU in file (first on line {seen[sku]})")
        elif sku not in current:
            errors.append(f"unknown SKU '{sku}' (not in your catalog)")
        if sku and sku not in seen:
            seen[sku] = line
        currency = row.get("currency", "INR").upper() or "INR"
        if currency != "INR":
            errors.append(f"currency must be INR, got '{currency}'")
        try:
            new_price = parse_money(row.get("price"))
            if new_price is None:
                errors.append("price is required")
        except FeedError as exc:
            errors.append(str(exc))
        try:
            compare_at = parse_money(row.get("compare_at_price"))
        except FeedError as exc:
            errors.append(f"compare_at_price: {exc}")
        if new_price is not None and compare_at is not None and compare_at <= new_price:
            errors.append("compare_at_price must be higher than price")
        old = current.get(sku)
        if not errors and old and new_price is not None and abs(new_price - old) / old > max_change_ratio:
            errors.append(
                f"price change of {abs(new_price - old) / old:.0%} exceeds the {max_change_ratio:.0%} safety limit; change it manually"
            )
        action = "reject" if errors else ("unchanged" if new_price == old and compare_at is None else "update")
        rows_out.append(
            {
                "line": line,
                "skuCode": sku,
                "action": action,
                "oldPriceCents": old,
                "newPriceCents": new_price if not errors else None,
                "compareAtCents": compare_at if not errors else None,
                "errors": errors,
            }
        )
    summary = {k: sum(1 for r in rows_out if r["action"] == k) for k in ("update", "unchanged", "reject")}
    return {"rows": rows_out, "rowsTotal": len(rows_out), "summary": summary}


def _clean_text(value: str, limit: int) -> str:
    value = re.sub(r"<[^>]*>", "", value)  # no markup from spreadsheets reaches the storefront
    return re.sub(r"\s+", " ", value).strip()[:limit]


def _title_case(value: str) -> str:
    return " ".join(w if w.isupper() and len(w) <= 4 else w.capitalize() for w in value.split())


def norm_size(value: str) -> str:
    v = re.sub(r"\s+", " ", value.strip().upper())
    return {"SMALL": "S", "MEDIUM": "M", "LARGE": "L", "EXTRA LARGE": "XL"}.get(v, v)


def slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")[:60] or "product"


def catalog_feed(text: str, known_categories: list[str], existing: list[str]) -> dict:
    known = set(known_categories)
    taken = set(existing)
    products: dict[str, dict] = {}
    rejected = []
    seen: dict[str, int] = {}
    parsed = read_rows(text)
    for line, row in parsed:
        errors: list[str] = []
        title = _clean_text(row.get("title", ""), 140)
        if len(title) < 3:
            errors.append("title must have at least 3 characters")
        raw_cat = row.get("category", "").strip().lower()
        category = CATEGORY_ALIASES.get(raw_cat, slugify(raw_cat))
        if category not in known:
            errors.append(f"unknown category '{row.get('category', '')}'")
        sku = norm_sku(row.get("sku_code", ""))
        if not SKU_RE.match(sku or "-"):
            errors.append(f"'{sku}' is not a valid SKU code")
        elif sku in taken:
            errors.append(f"SKU '{sku}' already exists in your catalog")
        elif sku in seen:
            errors.append(f"duplicate SKU in file (first on line {seen[sku]})")
        try:
            price = parse_money(row.get("price"))
            if price is None:
                errors.append("price is required")
        except FeedError as exc:
            errors.append(str(exc))
            price = None
        weight_raw = row.get("weight_grams", "") or "500"
        weight = int(weight_raw) if weight_raw.isdigit() else -1
        if not 1 <= weight <= 50_000:
            errors.append("weight_grams must be a whole number from 1 to 50000")
        if errors:
            rejected.append({"line": line, "errors": errors})
            continue
        seen[sku] = line
        attrs = {}
        if row.get("color"):
            attrs["color"] = _title_case(row["color"].strip().lower())
        if row.get("size"):
            attrs["size"] = norm_size(row["size"])
        if row.get("material"):
            attrs["material"] = _title_case(row["material"].strip().lower())
        key = title.lower()
        product = products.setdefault(
            key,
            {
                "line": line,
                "title": title,
                "slug": slugify(title),
                "brand": _title_case(_clean_text(row.get("brand", ""), 60)) or None,
                "categorySlug": category,
                "description": _clean_text(row.get("description", ""), 5000),
                "skus": [],
            },
        )
        product["skus"].append({"skuCode": sku, "priceCents": price, "attributes": attrs, "weightGrams": weight})
    out = sorted(products.values(), key=lambda p: p["line"])
    return {"products": out, "rejected": rejected, "rowsTotal": len(parsed)}
