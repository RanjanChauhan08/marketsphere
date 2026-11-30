"""Command-line feed processing, for sellers' files and for the evaluator to try the engine offline.

python -m app.cli price-feed samples/price-feed.csv --current samples/current-prices.json
python -m app.cli catalog-feed samples/catalog-feed.csv --categories fashion,electronics
python -m app.cli quote samples/quote-request.json
"""

import argparse
import json
import sys

from . import feeds, pricing
from .schemas import QuoteRequest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="engine")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("price-feed")
    p.add_argument("csv")
    p.add_argument("--current", required=True, help="JSON object {skuCode: priceCents}")
    p.add_argument("--max-change", type=float, default=0.5)
    c = sub.add_parser("catalog-feed")
    c.add_argument("csv")
    c.add_argument("--categories", required=True)
    q = sub.add_parser("quote")
    q.add_argument("json")
    args = parser.parse_args(argv)
    try:
        if args.cmd == "price-feed":
            with open(args.csv, encoding="utf-8") as fh, open(args.current, encoding="utf-8") as cur:
                result = feeds.price_feed(fh.read(), json.load(cur), args.max_change)
        elif args.cmd == "catalog-feed":
            with open(args.csv, encoding="utf-8") as fh:
                result = feeds.catalog_feed(fh.read(), args.categories.split(","), [])
        else:
            with open(args.json, encoding="utf-8") as fh:
                req = QuoteRequest.model_validate_json(fh.read())
            result = pricing.quote(req.lines, req.discount, req.shipping)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    json.dump(result, sys.stdout, indent=2, ensure_ascii=False)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
