"""Builds docs/api/marketsphere.postman_collection.json from apps/api/openapi.yaml.

Run from the repository root: python scripts/openapi_to_postman.py
"Sign in (run first)" stores the token (or, for operators, the MFA challenge) for every other request.
Webhook requests are signed in a pre-request script with the sandbox secret, exactly like SandPay/SandShip.
"""

import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
spec = yaml.safe_load((ROOT / "apps/api/openapi.yaml").read_text(encoding="utf-8"))
# Path parameter {id} means a different thing in each folder; give each its own collection variable.
ID_VAR_BY_PATH = {
    "/orders/{id}": "orderId",
    "/orders/{id}/pay": "orderId",
    "/orders/{id}/cancel": "orderId",
    "/support/orders/{id}": "orderId",
    "/support/orders/{id}/refunds": "orderId",
    "/catalog/products/{id}/recommendations": "productId",
    "/catalog/products/{id}/reviews": "productId",
    "/seller/products/{id}": "sellerProductId",
    "/seller/products/{id}/skus": "sellerProductId",
    "/seller/products/{id}/images": "sellerProductId",
    "/seller/skus/{id}": "skuId",
    "/seller/inventory/{id}/movements": "skuId",
    "/seller/orders/{id}": "sellerOrderId",
    "/seller/returns/{id}/decision": "returnId",
    "/warehouse/returns/{id}/receive": "returnId",
    "/seller/reviews/{id}/reply": "reviewId",
    "/support/reviews/{id}/moderate": "reviewId",
    "/seller/settlements/{id}": "settlementId",
    "/admin/settlements/{id}/approve": "settlementId",
    "/admin/settlements/{id}/pay": "settlementId",
    "/seller/feeds/{id}": "feedId",
    "/seller/discounts/{id}/deactivate": "discountId",
    "/admin/discounts/{id}/deactivate": "discountId",
    "/admin/sellers/{id}/status": "sellerId",
    "/admin/sellers/{id}/commission": "sellerId",
    "/admin/users/{id}": "userId",
    "/admin/webhooks/{id}/reprocess": "webhookEventId",
    "/admin/jobs/failed/{id}/retry": "failedJobId",
    "/admin/disputes/{id}/resolve": "caseId",
}
ID_VAR_BY_TAG = {"Support": "caseId"}
# List requests store the first row's id for the detail requests.
CAPTURE = {
    "/orders": ("orderId", "id"),
    "/seller/products": ("sellerProductId", "id"),
    "/seller/orders": ("sellerOrderId", "id"),
    "/seller/returns": ("returnId", "id"),
    "/seller/reviews": ("reviewId", "id"),
    "/seller/settlements": ("settlementId", "id"),
    "/seller/feeds": ("feedId", "id"),
    "/seller/discounts": ("discountId", "id"),
    "/seller/inventory": ("skuId", "sku_id"),
    "/warehouse/warehouses": ("warehouseId", "id"),
    "/warehouse/stock": ("stockSkuId", "sku_id"),
    "/warehouse/queue": ("sellerOrderId", "seller_order_id"),
    "/support/cases": ("caseId", "id"),
    "/admin/sellers": ("sellerId", "id"),
    "/admin/users": ("userId", "id"),
    "/admin/webhooks": ("webhookEventId", "id"),
    "/admin/jobs/failed": ("failedJobId", "id"),
    "/catalog/categories": ("categoryId", "id"),
}
EXAMPLE_BODIES = {
    ("post", "/auth/login"): {"email": "asha@marketsphere.test", "password": "Password123!"},
    ("post", "/auth/mfa/verify"): {"challengeId": "{{challengeId}}", "code": "{{devCode}}"},
    ("post", "/auth/refresh"): {"refreshToken": "{{refreshToken}}"},
    ("post", "/auth/reauth"): {"password": "Password123!"},
    ("post", "/auth/change-password"): {"currentPassword": "Password123!", "newPassword": "An0ther-Synthetic-Passw0rd"},
    ("put", "/cart/items"): {"skuId": "{{catalogSkuId}}", "quantity": 1},
    ("post", "/orders/{id}/cancel"): {"reason": "Changed my mind (demo)"},
    ("post", "/account/returns"): {"orderItemId": "{{orderItemId}}", "quantity": 1, "reason": "damaged", "details": "Box was crushed (synthetic)"},
    ("post", "/account/reviews"): {"orderItemId": "{{orderItemId}}", "rating": 5, "title": "Great value", "body": "Synthetic review text for the demo."},
    ("post", "/account/support/cases"): {"kind": "delivery", "subject": "Where is my parcel?", "message": "Tracking has not moved for 3 days.", "orderId": "{{orderId}}"},
    ("post", "/account/support/cases/{id}/messages"): {"body": "Any update? (demo)"},
    ("post", "/seller/application"): {"legalName": "Synthetic Crafts Pvt Ltd", "displayName": "Synthetic Crafts", "slug": "synthetic-crafts", "gstin": "29AAACS1234F1Z5", "supportEmail": "help@synthetic-crafts.test", "payoutAccountLast4": "4321"},
    ("post", "/seller/products"): {"title": "Linen Shirt (demo)", "categoryId": "{{categoryId}}", "description": "Synthetic product.", "skus": [{"skuCode": "DEMO-LINEN-M", "priceCents": 149900, "attributes": {"size": "M"}}]},
    ("patch", "/seller/products/{id}"): {"status": "active"},
    ("post", "/seller/products/{id}/skus"): {"skuCode": "DEMO-LINEN-L", "priceCents": 149900, "attributes": {"size": "L"}},
    ("patch", "/seller/skus/{id}"): {"priceCents": 139900},
    ("post", "/seller/products/{id}/images"): {"uploadId": "{{uploadId}}", "altText": "Front view", "position": 0},
    ("post", "/seller/feeds"): {"uploadId": "{{uploadId}}", "kind": "price"},
    ("post", "/seller/discounts"): {"code": "DEMO15", "description": "15% off (demo)", "kind": "percent", "value": 1500, "minSubtotalCents": 0, "maxRedemptions": 100},
    ("post", "/admin/discounts"): {"code": "FEST20", "description": "Festival 20% (max ₹300)", "kind": "percent", "value": 2000, "maxDiscountCents": 30000, "perCustomerLimit": 1},
    ("post", "/seller/returns/{id}/decision"): {"approve": True, "note": "Approved — please ship it back"},
    ("post", "/seller/reviews/{id}/reply"): {"reply": "Thank you for the feedback!"},
    ("post", "/warehouse/shipments"): {"sellerOrderId": "{{sellerOrderId}}", "items": [{"orderItemId": "{{orderItemId}}", "quantity": 1}]},
    ("post", "/warehouse/stock/movements"): {"skuId": "{{stockSkuId}}", "warehouseId": "{{warehouseId}}", "kind": "receive", "quantity": 10, "reason": "Delivery note DN-1001"},
    ("post", "/warehouse/returns/{id}/receive"): {"restock": True, "note": "Resaleable"},
    ("post", "/support/cases/{id}/messages"): {"body": "We are checking with the carrier.", "internal": False},
    ("post", "/support/cases/{id}/status"): {"status": "escalated"},
    ("post", "/support/reviews/{id}/moderate"): {"status": "hidden", "note": "Contains personal data"},
    ("post", "/admin/sellers/{id}/status"): {"status": "approved"},
    ("patch", "/admin/sellers/{id}/commission"): {"commissionRateBps": 1100},
    ("post", "/admin/categories"): {"name": "Toys", "slug": "toys", "commissionRateBps": 1000},
    ("post", "/admin/disputes/{id}/resolve"): {"resolution": "Seller agreed to a partial refund.", "refundCents": 20000},
    ("post", "/admin/settlements/generate"): {"periodStart": "2026-11-01", "periodEnd": "2026-11-30"},
    ("post", "/admin/settlements/{id}/pay"): {"paidReference": "UTR-DEMO-0001"},
    ("post", "/admin/users"): {"email": "agent2@marketsphere.test", "name": "Second Agent", "role": "support_agent"},
    ("patch", "/admin/users/{id}"): {"disabled": True},
}
IDEMPOTENT = {
    ("post", "/checkout"),
    ("post", "/orders/{id}/pay"),
    ("post", "/support/orders/{id}/refunds"),
    ("post", "/warehouse/shipments"),
    ("post", "/warehouse/stock/movements"),
    ("post", "/seller/discounts"),
    ("post", "/admin/discounts"),
    ("post", "/admin/disputes/{id}/resolve"),
}
WEBHOOKS = {"/webhooks/sandpay": ("sandpayWebhookSecret", "X-Sandpay-Signature"), "/webhooks/sandship": ("sandshipWebhookSecret", "X-Sandship-Signature")}


def sign_script(secret_var: str, header: str) -> list[str]:
    return [
        f"// Signs the body like the provider does: {header}: t=<unix>,v1=hex(HMAC-SHA256(secret, `${{t}}.${{body}}`)).",
        "// Send the same request twice to see the duplicate acknowledged without being applied again.",
        "const t = Math.floor(Date.now() / 1000);",
        "const body = pm.request.body.raw;",
        f"const sig = CryptoJS.HmacSHA256(`${{t}}.${{body}}`, pm.collectionVariables.get('{secret_var}')).toString(CryptoJS.enc.Hex);",
        f"pm.request.headers.upsert({{ key: '{header}', value: `t=${{t}},v1=${{sig}}` }});",
    ]


SIGN_IN_SCRIPT = [
    "pm.test('signed in', () => pm.response.to.have.status(200));",
    "const d = pm.response.json().data;",
    "if (d.mfaRequired) { pm.collectionVariables.set('challengeId', d.challengeId); pm.collectionVariables.set('devCode', d.devCode || ''); }",
    "else { pm.collectionVariables.set('accessToken', d.accessToken); pm.collectionVariables.set('refreshToken', d.refreshToken); }",
]
REFRESH_SCRIPT = [
    "if (pm.response.code === 200) {",
    "  const d = pm.response.json().data;",
    "  pm.collectionVariables.set('accessToken', d.accessToken);",
    "  pm.collectionVariables.set('refreshToken', d.refreshToken);",
    "}",
]
SHAPE_SCRIPT = [
    "pm.test('has a request id', () => pm.expect(pm.response.headers.get('X-Request-Id')).to.be.ok);",
    "if (pm.response.code >= 400 && (pm.response.headers.get('Content-Type') || '').includes('json')) {",
    "  pm.test('error has the standard shape', () => {",
    "    const e = pm.response.json().error;",
    "    pm.expect(e.code).to.be.a('string');",
    "    pm.expect(e.message).to.be.a('string');",
    "  });",
    "}",
]


def to_postman_path(template: str, tag: str) -> tuple[str, list[str], list[dict]]:
    variables = []
    segments = []
    for seg in template.strip("/").split("/"):
        m = re.fullmatch(r"\{(\w+)\}", seg)
        if m:
            name = m.group(1)
            segments.append(f":{name}")
            var = ID_VAR_BY_PATH.get(template, ID_VAR_BY_TAG.get(tag, "id")) if name == "id" else {"skuId": "catalogSkuId", "slug": "productSlug", "file": "imageFile"}.get(name, name)
            variables.append({"key": name, "value": "{{%s}}" % var})
        else:
            segments.append(seg)
    return "{{baseUrl}}/" + "/".join(segments), ["{{baseUrl}}", *segments], variables


folders: dict[str, list] = {}
for template, ops in spec["paths"].items():
    for method in ("get", "post", "put", "patch", "delete"):
        op = ops.get(method)
        if not op:
            continue
        tag = op.get("tags", ["Other"])[0]
        raw, path, variables = to_postman_path(template, tag)
        request: dict = {"method": method.upper(), "header": [], "url": {"raw": raw, "host": [path[0]], "path": path[1:], "variable": variables}}
        name = op.get("summary", f"{method.upper()} {template}")
        item: dict = {"name": name, "request": request}
        content = (op.get("requestBody") or {}).get("content", {}).get("application/json", {})
        body = EXAMPLE_BODIES.get((method, template), content.get("example"))
        if body is None and op.get("requestBody"):
            body = {}
        if body is not None:
            request["header"].append({"key": "Content-Type", "value": "application/json"})
            request["body"] = {"mode": "raw", "raw": json.dumps(body, indent=2, default=str), "options": {"raw": {"language": "json"}}}
        if (method, template) in IDEMPOTENT:
            request["header"].append({"key": "Idempotency-Key", "value": "{{$guid}}"})
        if op.get("security") == []:
            request["auth"] = {"type": "noauth"}
        if (method, template) == ("post", "/auth/login"):
            item["name"] = "Sign in (run first)"
            item["event"] = [{"listen": "test", "script": {"type": "text/javascript", "exec": SIGN_IN_SCRIPT}}]
        if (method, template) == ("post", "/auth/mfa/verify"):
            item["event"] = [{"listen": "test", "script": {"type": "text/javascript", "exec": REFRESH_SCRIPT}}]
        if (method, template) == ("post", "/auth/refresh"):
            item["event"] = [{"listen": "test", "script": {"type": "text/javascript", "exec": REFRESH_SCRIPT}}]
        if method == "get" and template in CAPTURE:
            var, field = CAPTURE[template]
            item["event"] = [
                {
                    "listen": "test",
                    "script": {
                        "type": "text/javascript",
                        "exec": [
                            "const rows = (pm.response.json() || {}).data || [];",
                            f"if (rows.length) pm.collectionVariables.set('{var}', rows[0].{field});",
                        ],
                    },
                }
            ]
        if template in WEBHOOKS:
            request["auth"] = {"type": "noauth"}
            item["event"] = [{"listen": "prerequest", "script": {"type": "text/javascript", "exec": sign_script(*WEBHOOKS[template])}}]
        if (method, template) == ("get", "/catalog/products"):
            item["event"] = [
                {
                    "listen": "test",
                    "script": {
                        "type": "text/javascript",
                        "exec": [
                            "const rows = (pm.response.json() || {}).data || [];",
                            "if (rows.length) { pm.collectionVariables.set('productId', rows[0].id); pm.collectionVariables.set('productSlug', rows[0].slug); }",
                        ],
                    },
                }
            ]
        if (method, template) == ("get", "/catalog/products/{slug}"):
            item["event"] = [
                {
                    "listen": "test",
                    "script": {"type": "text/javascript", "exec": ["const p = (pm.response.json() || {}).data;", "if (p && p.skus && p.skus.length) pm.collectionVariables.set('catalogSkuId', p.skus[0].id);"]},
                }
            ]
        if (method, template) == ("get", "/orders/{id}"):
            item["event"] = [
                {
                    "listen": "test",
                    "script": {"type": "text/javascript", "exec": ["const o = (pm.response.json() || {}).data;", "if (o && o.items && o.items.length) pm.collectionVariables.set('orderItemId', o.items[0].id);"]},
                }
            ]
        if (method, template) == ("post", "/seller/uploads"):
            request["header"] = [h for h in request["header"] if h["key"] != "Content-Type"] + [{"key": "Content-Type", "value": "text/csv"}, {"key": "X-File-Name", "value": "price-feed.csv"}]
            request["body"] = {"mode": "raw", "raw": "sku_code,price,compare_at\nUT-TEE-BLK-M,749.00,\n"}
            item["event"] = [{"listen": "test", "script": {"type": "text/javascript", "exec": ["const d = (pm.response.json() || {}).data;", "if (d) pm.collectionVariables.set('uploadId', d.id);"]}}]
        folders.setdefault(tag, []).append(item)

collection = {
    "info": {
        "name": "MarketSphere API (synthetic data)",
        "description": "Generated from apps/api/openapi.yaml by scripts/openapi_to_postman.py. 1) Run 'Sign in (run first)' (change the email to try another role: asha@ customer, seller.urbanthreads@ seller, warehouse.blr@, support@, admin@ — all @marketsphere.test with Password123!). 2) Operators then run 'Verify the one-time code' (uses the saved challengeId and devCode). 3) List requests store the first id in a variable used by detail requests. Checkout/pay/refund/shipment requests send a fresh Idempotency-Key ({{$guid}}); set a fixed value and resend to see the replay. 4) Webhooks: the pre-request script signs the body with the sandbox secret; send twice to see the duplicate acknowledged but not re-applied, or change the body after signing to see 400 INVALID_SIGNATURE.",
        "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    "auth": {"type": "bearer", "bearer": [{"key": "token", "value": "{{accessToken}}", "type": "string"}]},
    "event": [{"listen": "test", "script": {"type": "text/javascript", "exec": SHAPE_SCRIPT}}],
    "variable": [
        {"key": k, "value": v}
        for k, v in [
            ("baseUrl", "http://localhost:4300/api/v1"),
            ("accessToken", ""),
            ("refreshToken", ""),
            ("challengeId", ""),
            ("devCode", ""),
            ("sandpayWebhookSecret", "replace-with-SANDPAY_WEBHOOK_SECRET"),
            ("sandshipWebhookSecret", "replace-with-SANDSHIP_WEBHOOK_SECRET"),
            ("productId", ""),
            ("productSlug", ""),
            ("catalogSkuId", ""),
            ("orderId", ""),
            ("orderItemId", ""),
            ("categoryId", ""),
            ("sellerProductId", ""),
            ("skuId", ""),
            ("stockSkuId", ""),
            ("warehouseId", ""),
            ("sellerOrderId", ""),
            ("returnId", ""),
            ("reviewId", ""),
            ("settlementId", ""),
            ("feedId", ""),
            ("discountId", ""),
            ("uploadId", ""),
            ("caseId", ""),
            ("sellerId", ""),
            ("userId", ""),
            ("webhookEventId", ""),
            ("failedJobId", ""),
            ("imageFile", ""),
            ("id", ""),
        ]
    ],
    "item": [{"name": tag, "item": items} for tag, items in folders.items()],
}
out = ROOT / "docs/api/marketsphere.postman_collection.json"
out.write_text(json.dumps(collection, indent=2) + "\n", encoding="utf-8")
print(f"wrote {out.relative_to(ROOT)}: {sum(len(f['item']) for f in collection['item'])} requests in {len(folders)} folders")
