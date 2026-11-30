import pytest

from app.feeds import FeedError, catalog_feed, parse_money, price_feed, read_rows

CURRENT = {"A-1": 10000, "B-2": 20000}


@pytest.mark.parametrize(
    "raw,cents",
    [("₹1,299.50", 129950), ("1299", 129900), ("1 299,5", 129950), ("Rs. 99", 9900), ("12,34,567", 123456700)],
)
def test_money_formats(raw, cents):
    if raw == "12,34,567":  # Indian grouping is ambiguous for this parser and must be rejected, not guessed
        with pytest.raises(FeedError):
            parse_money(raw)
    else:
        assert parse_money(raw) == cents


@pytest.mark.parametrize("raw", ["abc", "-5", "0", "1.234", "99999999"])
def test_bad_money_rejected(raw):
    with pytest.raises(FeedError):
        parse_money(raw)


def test_header_aliases_and_semicolons():
    rows = read_rows("SKU;Selling Price\nA-1;100\n\n")
    assert rows == [(2, {"sku_code": "A-1", "price": "100"})]


def test_price_feed_accepts_updates_and_explains_rejections():
    out = price_feed("sku,price\na-1,110\nB-2,200\nA-1,120\nZ-9,5\nB-2,1\n", CURRENT, 0.5)
    actions = [(r["line"], r["action"]) for r in out["rows"]]
    assert actions == [(2, "update"), (3, "unchanged"), (4, "reject"), (5, "reject"), (6, "reject")]
    assert "duplicate" in out["rows"][2]["errors"][0]
    assert "unknown SKU" in out["rows"][3]["errors"][0]


def test_price_change_safety_limit():
    out = price_feed("sku,price\nA-1,500\n", CURRENT, 0.5)
    assert out["rows"][0]["action"] == "reject" and "safety limit" in out["rows"][0]["errors"][0]


def test_empty_file():
    with pytest.raises(FeedError):
        price_feed("", CURRENT, 0.5)


def test_catalog_normalisation_groups_variants_and_strips_markup():
    csv = (
        "title,brand,category,description,sku,price,colour,size\n"
        " Cotton  Tee ,acme,Clothing,<script>x</script>Soft,ct-01,499,navy blue,medium\n"
        "Cotton Tee,ACME,clothing,Soft,CT-02,499,white,large\n"
        "Cotton Tee,acme,clothing,Soft,CT-01,499,red,s\n"
    )
    out = catalog_feed(csv, ["fashion"], [])
    assert len(out["products"]) == 1
    p = out["products"][0]
    assert p["title"] == "Cotton Tee" and p["categorySlug"] == "fashion" and "<" not in p["description"]
    assert [s["skuCode"] for s in p["skus"]] == ["CT-01", "CT-02"]
    assert p["skus"][0]["attributes"] == {"color": "Navy Blue", "size": "M"}
    assert out["rejected"][0]["line"] == 4


def test_catalog_rejects_existing_and_unknown_category():
    out = catalog_feed("title,category,sku,price\nLamp,toys,L-1,10\nLamp,home-kitchen,OLD-1,10\n", ["home-kitchen"], ["OLD-1"])
    assert out["products"] == []
    assert "unknown category" in out["rejected"][0]["errors"][0]
    assert "already exists" in out["rejected"][1]["errors"][0]
