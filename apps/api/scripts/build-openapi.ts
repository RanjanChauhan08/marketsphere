/**
 * Builds openapi.yaml from the code, so the documentation cannot drift from the implementation:
 *  - the list of operations is read from the route files (method + path);
 *  - request bodies come from the same Zod schemas the API validates with (zod-to-json-schema);
 *  - summaries, roles, examples and error codes come from the DOCS table below.
 * The build FAILS if a route has no documentation or the documentation names a route that does not exist.
 *
 *   npm run openapi        (writes openapi.yaml; CI runs it with --check and fails on a diff)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { globSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

Object.assign(process.env, {
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://docs@localhost/docs',
  JWT_ACCESS_SECRET: 'docs-build-secret-docs-build-secret-1234',
  SERVICE_TOKEN_SECRET: 'docs-build-secret-docs-build-secret-1234',
  SANDBOX_API_KEY: 'docs-build-secret-docs-build-secret-1234',
  SANDPAY_WEBHOOK_SECRET: 'docs-build-secret-docs-build-secret-1234',
  SANDSHIP_WEBHOOK_SECRET: 'docs-build-secret-docs-build-secret-1234',
  LOG_LEVEL: 'silent',
});

const root = path.resolve(import.meta.dirname, '..');
const { loginSchema, newPasswordSchema, registerSchema } = await import('../src/modules/auth/routes.js');
const { checkoutSchema } = await import('../src/modules/orders/routes.js');
const { productSchema, discountSchema } = await import('../src/modules/seller/catalog.js');
const { onboardingSchema } = await import('../src/modules/seller/routes.js');
const { returnSchema, reviewSchema, caseSchema } = await import('../src/modules/customer/routes.js');
const { z } = await import('zod');

type Doc = {
  tag: string;
  summary: string;
  roles: string;
  body?: ZodTypeAny;
  rawBody?: { contentType: string; description: string };
  example?: unknown;
  query?: Record<string, string>;
  errors?: string[];
  status?: number;
  idempotency?: 'optional' | 'required';
  ifMatch?: boolean;
  reauth?: boolean;
  binary?: boolean;
  noAuth?: boolean;
  webhook?: boolean;
};

const uuid = z.string().uuid();
const reason = z.object({ reason: z.string().min(3).max(200) });
const card = z.object({
  cardNumber: z
    .string()
    .describe(
      'A SandPay TEST card: 4242424242424242 (succeeds), 4000000000000002 (declined), 4000000000009995 (insufficient funds), 4000000000000259 (async)',
    ),
  expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2025),
  cvc: z.string().regex(/^\d{3,4}$/),
});
const ADDRESS = {
  name: 'Asha Kapoor',
  line1: '14 Synthetic Street',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
  phone: '+919800000100',
};
const webhookEvent = z.object({ id: z.string(), type: z.string(), created: z.number().int().optional(), data: z.record(z.unknown()) });
const ROLE = {
  c: 'customer',
  s: 'seller (own data only)',
  w: 'warehouse_operator (assigned warehouses), marketplace_admin (all)',
  sup: 'support_agent, marketplace_admin',
  a: 'marketplace_admin',
  any: 'any signed-in user',
  all: 'anyone (no sign-in)',
};

const DOCS: Record<string, Doc> = {
  // Auth
  'POST /auth/register': {
    tag: 'Auth',
    summary: 'Sign up as a customer or seller (operators are created by an administrator).',
    roles: ROLE.all,
    noAuth: true,
    body: registerSchema,
    status: 201,
    errors: ['EMAIL_TAKEN', 'RATE_LIMITED'],
    example: { email: 'new.shopper@example.test', name: 'New Shopper', password: 'Synthetic-Pass-123', accountType: 'customer' },
  },
  'POST /auth/login': {
    tag: 'Auth',
    summary: 'Sign in. Operators receive an MFA challenge; customers and sellers receive tokens.',
    roles: ROLE.all,
    body: loginSchema,
    noAuth: true,
    errors: ['INVALID_CREDENTIALS', 'ACCOUNT_LOCKED', 'RATE_LIMITED'],
    example: { email: 'asha@marketsphere.test', password: 'Password123!' },
  },
  'POST /auth/mfa/verify': {
    tag: 'Auth',
    summary: 'Complete sign-in with the 6-digit code (sandbox email).',
    roles: ROLE.all,
    noAuth: true,
    body: z.object({ challengeId: uuid, code: z.string().regex(/^\d{6}$/) }),
    errors: ['MFA_CODE_INCORRECT', 'MFA_EXPIRED', 'MFA_ALREADY_USED', 'MFA_TOO_MANY_ATTEMPTS'],
  },
  'POST /auth/refresh': {
    tag: 'Auth',
    summary: 'Rotate the refresh token. Reusing an old token revokes the session.',
    roles: ROLE.all,
    noAuth: true,
    body: z.object({ refreshToken: z.string() }),
    errors: ['REFRESH_INVALID', 'TOKEN_REUSED', 'SESSION_REVOKED', 'REFRESH_EXPIRED'],
  },
  'POST /auth/logout': { tag: 'Auth', summary: 'End this session.', roles: ROLE.any },
  'POST /auth/logout-all': { tag: 'Auth', summary: 'End every session of this user.', roles: ROLE.any },
  'POST /auth/reauth': {
    tag: 'Auth',
    summary: 'Re-enter the password to unlock sensitive actions for 5 minutes.',
    roles: ROLE.any,
    body: z.object({ password: z.string() }),
    errors: ['INVALID_CREDENTIALS'],
  },
  'POST /auth/change-password': {
    tag: 'Auth',
    summary: 'Change password; other sessions are revoked.',
    roles: ROLE.any,
    body: newPasswordSchema,
    reauth: true,
  },
  'GET /auth/me': { tag: 'Auth', summary: 'The signed-in user.', roles: ROLE.any },
  'GET /me/profile': { tag: 'Account', summary: 'Profile, own seller account and assigned warehouses.', roles: ROLE.any },
  'GET /me/notifications': {
    tag: 'Account',
    summary: 'Sandbox emails sent to this user (one-time codes masked).',
    roles: ROLE.any,
    query: { limit: '1–100' },
  },
  // Catalog
  'GET /catalog/categories': { tag: 'Catalog', summary: 'Categories with visible product counts.', roles: ROLE.all, noAuth: true },
  'GET /catalog/products': {
    tag: 'Catalog',
    summary: 'Search and filter visible products (cached; never stale: cache keys include the catalog version).',
    roles: ROLE.all,
    noAuth: true,
    query: {
      q: 'full-text + typo-tolerant title match',
      category: 'category slug',
      seller: 'seller slug',
      minPrice: 'paise',
      maxPrice: 'paise',
      inStock: 'true | false',
      sort: 'relevance | price_asc | price_desc | newest | rating',
      page: '1–50',
      pageSize: '1–48',
    },
    errors: ['RATE_LIMITED'],
  },
  'GET /catalog/products/{slug}': {
    tag: 'Catalog',
    summary: 'Product details with LIVE availability per variant. Records a view for recommendations.',
    roles: ROLE.all,
    noAuth: true,
  },
  'GET /catalog/products/{id}/reviews': {
    tag: 'Catalog',
    summary: 'Published, verified-purchase reviews.',
    roles: ROLE.all,
    noAuth: true,
    query: { limit: '1–50' },
  },
  'GET /catalog/products/{id}/recommendations': {
    tag: 'Catalog',
    summary: 'Similar products with a reason each; explained popularity fallback when the recommender is unavailable.',
    roles: ROLE.all,
    noAuth: true,
    query: { limit: '1–12' },
  },
  'GET /media/img/{file}': {
    tag: 'Catalog',
    summary: 'Product image from object storage (immutable, CDN-cacheable).',
    roles: ROLE.all,
    noAuth: true,
    binary: true,
  },
  // Cart & checkout
  'GET /cart': {
    tag: 'Cart & Checkout',
    summary: 'The cart with a live quote (discount, shipping) and warnings.',
    roles: ROLE.c,
    query: { discountCode: 'optional code to preview' },
  },
  'PUT /cart/items': {
    tag: 'Cart & Checkout',
    summary: 'Set the quantity of a SKU (adds the line). Does not reserve stock.',
    roles: ROLE.c,
    body: z.object({ skuId: uuid, quantity: z.number().int().min(1).max(10) }),
    errors: ['INSUFFICIENT_STOCK'],
  },
  'DELETE /cart/items/{skuId}': { tag: 'Cart & Checkout', summary: 'Remove a SKU from the cart.', roles: ROLE.c },
  'POST /checkout': {
    tag: 'Cart & Checkout',
    summary: 'Place the order: server re-prices, reserves stock for RESERVATION_MINUTES and creates the payment intent.',
    roles: ROLE.c,
    body: checkoutSchema,
    status: 201,
    idempotency: 'required',
    errors: [
      'CART_EMPTY',
      'ITEM_UNAVAILABLE',
      'OUT_OF_STOCK',
      'PRICE_CHANGED',
      'DISCOUNT_INVALID',
      'DISCOUNT_EXPIRED',
      'DISCOUNT_EXHAUSTED',
      'DISCOUNT_ALREADY_USED',
      'DISCOUNT_NOT_APPLICABLE',
      'PROVIDER_UNAVAILABLE',
    ],
    example: { address: ADDRESS, discountCode: 'WELCOME10', expectedTotalCents: 81000 },
  },
  // Orders & payment
  'GET /orders': {
    tag: 'Orders',
    summary: 'The customer’s orders, newest first.',
    roles: ROLE.c,
    query: { status: 'pending_payment | paid | completed | cancelled', limit: '1–100', cursor: 'page.nextCursor' },
  },
  'GET /orders/{id}': {
    tag: 'Orders',
    summary: 'Order with items, seller parts, payment, shipments with tracking, refunds and returns.',
    roles: `${ROLE.c} (own), ${ROLE.sup}`,
  },
  'POST /orders/{id}/pay': {
    tag: 'Orders',
    summary: 'Pay with a SandPay TEST card. The result is applied idempotently (here and via the webhook).',
    roles: ROLE.c,
    body: card,
    idempotency: 'required',
    errors: ['ORDER_NOT_PAYABLE', 'ORDER_EXPIRED', 'TEST_CARD_REQUIRED', 'PROVIDER_UNAVAILABLE', 'RATE_LIMITED'],
    example: { cardNumber: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123' },
  },
  'POST /orders/{id}/cancel': {
    tag: 'Orders',
    summary: 'Cancel: unpaid → stock released; paid and not yet shipped → restocked and refunded.',
    roles: `${ROLE.c} (own), ${ROLE.sup}`,
    body: reason,
    errors: ['INVALID_TRANSITION', 'ALREADY_SHIPPING'],
  },
  // Account (customer)
  'POST /account/returns': {
    tag: 'Returns & Reviews',
    summary: 'Request a return of delivered items (within the return window).',
    roles: ROLE.c,
    body: returnSchema,
    status: 201,
    errors: ['NOT_DELIVERED', 'RETURN_WINDOW_CLOSED', 'RETURN_QUANTITY_EXCEEDED'],
  },
  'GET /account/returns': { tag: 'Returns & Reviews', summary: 'The customer’s returns.', roles: ROLE.c },
  'POST /account/reviews': {
    tag: 'Returns & Reviews',
    summary: 'Review a delivered purchase (one per item; rating recalculated).',
    roles: ROLE.c,
    body: reviewSchema,
    status: 201,
    errors: ['NOT_DELIVERED', 'ALREADY_REVIEWED', 'RATE_LIMITED'],
  },
  'GET /account/recommendations': {
    tag: 'Catalog',
    summary: 'Personal recommendations with reasons (cold-start fallback explained).',
    roles: ROLE.c,
    query: { limit: '1–12' },
  },
  'POST /account/support/cases': {
    tag: 'Support',
    summary: 'Open a support case or a dispute about an order.',
    roles: ROLE.c,
    body: caseSchema,
    status: 201,
  },
  'GET /account/support/cases': { tag: 'Support', summary: 'The customer’s cases.', roles: ROLE.c },
  'GET /account/support/cases/{id}': { tag: 'Support', summary: 'A case with messages (internal notes hidden).', roles: ROLE.c },
  'POST /account/support/cases/{id}/messages': {
    tag: 'Support',
    summary: 'Reply on a case (reopens it).',
    roles: ROLE.c,
    body: z.object({ body: z.string().min(1).max(2000) }),
    status: 201,
  },
  // Seller
  'POST /seller/application': {
    tag: 'Seller',
    summary: 'Seller onboarding: submit or resubmit the application (status pending until an administrator decides).',
    roles: 'seller',
    body: onboardingSchema,
    status: 201,
    errors: ['ALREADY_ONBOARDED', 'SELLER_DETAILS_TAKEN'],
  },
  'GET /seller/profile': { tag: 'Seller', summary: 'The seller account and its status.', roles: 'seller' },
  'GET /seller/dashboard': { tag: 'Seller', summary: 'Work queues and 30-day sales.', roles: ROLE.s },
  'GET /seller/products': {
    tag: 'Seller catalog',
    summary: 'Own products with stock and price summary.',
    roles: ROLE.s,
    query: { status: 'draft | active | archived', q: 'title contains', limit: '1–100', cursor: 'page.nextCursor' },
  },
  'POST /seller/products': {
    tag: 'Seller catalog',
    summary: 'Create a product with its variants (draft).',
    roles: ROLE.s,
    body: productSchema,
    status: 201,
    errors: ['SELLER_NOT_APPROVED', 'SKU_CODE_TAKEN', 'UNKNOWN_CATEGORY'],
  },
  'GET /seller/products/{id}': {
    tag: 'Seller catalog',
    summary: 'Own product with variants, stock per warehouse and images.',
    roles: ROLE.s,
  },
  'PATCH /seller/products/{id}': {
    tag: 'Seller catalog',
    summary: 'Edit or publish/archive a product.',
    roles: ROLE.s,
    ifMatch: true,
    body: z.object({
      title: z.string().optional(),
      brand: z.string().nullable().optional(),
      description: z.string().optional(),
      categoryId: uuid.optional(),
      status: z.enum(['draft', 'active', 'archived']).optional(),
    }),
    errors: ['VERSION_MISMATCH', 'NO_ACTIVE_VARIANTS'],
  },
  'POST /seller/products/{id}/skus': {
    tag: 'Seller catalog',
    summary: 'Add a variant.',
    roles: ROLE.s,
    status: 201,
    body: z.object({
      skuCode: z.string(),
      priceCents: z.number().int(),
      compareAtCents: z.number().int().optional(),
      weightGrams: z.number().int().optional(),
      attributes: z.record(z.string()).optional(),
    }),
    errors: ['SKU_CODE_TAKEN'],
  },
  'PATCH /seller/skus/{id}': {
    tag: 'Seller catalog',
    summary: 'Change price / "was" price / active / weight (price history and audit kept).',
    roles: ROLE.s,
    ifMatch: true,
    body: z.object({
      priceCents: z.number().int().optional(),
      compareAtCents: z.number().int().nullable().optional(),
      active: z.boolean().optional(),
      weightGrams: z.number().int().optional(),
    }),
  },
  'POST /seller/uploads': {
    tag: 'Seller catalog',
    summary: 'Upload an image (PNG/JPEG/WebP ≤5 MB, type sniffed from the bytes) or a CSV feed (≤1 MB) to object storage.',
    roles: ROLE.s,
    status: 201,
    rawBody: {
      contentType: 'image/png',
      description: 'Raw file bytes; Content-Type image/png | image/jpeg | image/webp | text/csv; optional X-File-Name header',
    },
    errors: ['UNSUPPORTED_FILE', 'FILE_TOO_LARGE', 'PAYLOAD_TOO_LARGE', 'RATE_LIMITED'],
  },
  'POST /seller/products/{id}/images': {
    tag: 'Seller catalog',
    summary: 'Attach an uploaded image to a product position (0–9).',
    roles: ROLE.s,
    status: 201,
    body: z.object({ uploadId: uuid, altText: z.string(), position: z.number().int().min(0).max(9).optional() }),
  },
  'POST /seller/feeds': {
    tag: 'Seller catalog',
    summary: 'Import an uploaded CSV price or catalog feed (processed by the Python engine; same file = same import).',
    roles: ROLE.s,
    status: 202,
    body: z.object({ uploadId: uuid, kind: z.enum(['price', 'catalog']) }),
  },
  'GET /seller/feeds': { tag: 'Seller catalog', summary: 'Recent feed imports.', roles: ROLE.s },
  'GET /seller/feeds/{id}': { tag: 'Seller catalog', summary: 'Feed import result with per-row errors.', roles: ROLE.s },
  'GET /seller/inventory': { tag: 'Seller catalog', summary: 'Own stock per SKU and warehouse (read only).', roles: ROLE.s },
  'GET /seller/inventory/{id}/movements': { tag: 'Seller catalog', summary: 'Stock ledger for one own SKU.', roles: ROLE.s },
  'GET /seller/discounts': { tag: 'Seller catalog', summary: 'Own seller-funded discount codes.', roles: ROLE.s },
  'POST /seller/discounts': {
    tag: 'Seller catalog',
    summary: 'Create a discount code that applies to own products only.',
    roles: ROLE.s,
    body: discountSchema,
    status: 201,
    errors: ['ALREADY_EXISTS'],
  },
  'POST /seller/discounts/{id}/deactivate': { tag: 'Seller catalog', summary: 'Stop a code.', roles: ROLE.s },
  'GET /seller/orders': {
    tag: 'Seller',
    summary: 'Own seller orders.',
    roles: ROLE.s,
    query: { status: 'awaiting_payment | to_fulfil | partially_shipped | shipped | delivered | cancelled' },
  },
  'GET /seller/orders/{id}': {
    tag: 'Seller',
    summary: 'Own part of an order (shipping city/PIN only, no customer contact details).',
    roles: ROLE.s,
  },
  'GET /seller/returns': { tag: 'Seller', summary: 'Returns of own items.', roles: ROLE.s },
  'POST /seller/returns/{id}/decision': {
    tag: 'Seller',
    summary: 'Approve or reject a return (a reason is required to reject).',
    roles: ROLE.s,
    ifMatch: true,
    body: z.object({ approve: z.boolean(), note: z.string().optional() }),
    errors: ['INVALID_TRANSITION'],
  },
  'GET /seller/settlements': { tag: 'Seller', summary: 'Own settlements.', roles: ROLE.s },
  'GET /seller/settlements/{id}': { tag: 'Seller', summary: 'Settlement with its sale and refund lines.', roles: ROLE.s },
  'GET /seller/reviews': { tag: 'Seller', summary: 'Reviews of own products.', roles: ROLE.s },
  'POST /seller/reviews/{id}/reply': {
    tag: 'Seller',
    summary: 'Public reply to a review of an own product.',
    roles: ROLE.s,
    body: z.object({ reply: z.string().min(2).max(1000) }),
  },
  // Warehouse
  'GET /warehouse/warehouses': { tag: 'Warehouse', summary: 'Warehouses the operator works in.', roles: ROLE.w },
  'GET /warehouse/queue': {
    tag: 'Warehouse',
    summary: 'Paid items to pick and pack, oldest first.',
    roles: ROLE.w,
    query: { warehouseId: 'uuid' },
  },
  'POST /warehouse/shipments': {
    tag: 'Warehouse',
    summary: 'Pack a (partial) shipment; the SandShip label is bought by a job.',
    roles: ROLE.w,
    idempotency: 'required',
    status: 201,
    body: z.object({ sellerOrderId: uuid, items: z.array(z.object({ orderItemId: uuid, quantity: z.number().int().min(1) })) }),
    errors: ['NOT_READY_TO_SHIP', 'OVER_SHIPMENT', 'MIXED_WAREHOUSES'],
  },
  'GET /warehouse/shipments': {
    tag: 'Warehouse',
    summary: 'Shipments with tracking status.',
    roles: ROLE.w,
    query: { warehouseId: 'uuid', status: 'shipment status' },
  },
  'GET /warehouse/stock': {
    tag: 'Warehouse',
    summary: 'Stock levels (on hand, reserved, available).',
    roles: ROLE.w,
    query: { warehouseId: 'uuid', q: 'SKU or title', lowOnly: 'true | false' },
  },
  'GET /warehouse/skus': {
    tag: 'Warehouse',
    summary: 'Find SKUs by code or title, to receive stock for a product that has no stock row yet.',
    roles: ROLE.w,
    query: { q: 'SKU code prefix or title (min 2 characters)' },
  },
  'POST /warehouse/stock/movements': {
    tag: 'Warehouse',
    summary: 'Receive, count-adjust or write off stock. Idempotent per key (e.g. the delivery note number).',
    roles: ROLE.w,
    idempotency: 'required',
    status: 201,
    body: z.object({
      skuId: uuid,
      warehouseId: uuid,
      kind: z.enum(['receive', 'adjust', 'damage']),
      quantity: z.number().int(),
      reason: z.string(),
    }),
    errors: ['BELOW_RESERVED'],
  },
  'GET /warehouse/returns': { tag: 'Warehouse', summary: 'Approved returns expected back.', roles: ROLE.w },
  'POST /warehouse/returns/{id}/receive': {
    tag: 'Warehouse',
    summary: 'Receive a returned item (optionally restock); the refund is requested automatically.',
    roles: ROLE.w,
    body: z.object({ restock: z.boolean(), note: z.string().optional() }),
    errors: ['INVALID_TRANSITION', 'REFUND_EXISTS'],
  },
  // Support
  'GET /support/orders': {
    tag: 'Support',
    summary: 'Find orders by number or customer email.',
    roles: ROLE.sup,
    query: { q: 'MS-100123 or email' },
  },
  'GET /support/orders/{id}': { tag: 'Support', summary: 'Full order view.', roles: ROLE.sup },
  'POST /support/orders/{id}/refunds': {
    tag: 'Support',
    summary: 'Partial / goodwill refund, capped at what is still refundable.',
    roles: ROLE.sup,
    idempotency: 'required',
    status: 201,
    body: z.object({ amountCents: z.number().int().positive(), reason: z.string(), orderItemId: uuid.optional() }),
    errors: ['REFUND_EXCEEDS_PAYMENT', 'NOTHING_TO_REFUND'],
    example: { amountCents: 20000, reason: 'Late delivery goodwill' },
  },
  'GET /support/cases': {
    tag: 'Support',
    summary: 'Case queue.',
    roles: ROLE.sup,
    query: { status: 'open | waiting_customer | escalated | resolved', kind: 'question | delivery | refund | dispute' },
  },
  'GET /support/cases/{id}': { tag: 'Support', summary: 'A case with all messages (incl. internal notes).', roles: ROLE.sup },
  'POST /support/cases/{id}/messages': {
    tag: 'Support',
    summary: 'Reply to the customer or add an internal note.',
    roles: ROLE.sup,
    status: 201,
    body: z.object({ body: z.string(), internal: z.boolean().optional() }),
  },
  'POST /support/cases/{id}/status': {
    tag: 'Support',
    summary: 'Change case status (disputes are resolved by an administrator).',
    roles: ROLE.sup,
    body: z.object({ status: z.enum(['open', 'waiting_customer', 'escalated', 'resolved']), resolution: z.string().optional() }),
    errors: ['INVALID_TRANSITION', 'ADMIN_DECISION_REQUIRED'],
  },
  'GET /support/reviews': { tag: 'Support', summary: 'Recent reviews for moderation.', roles: ROLE.sup },
  'POST /support/reviews/{id}/moderate': {
    tag: 'Support',
    summary: 'Hide or publish a review (rating recalculated, audited).',
    roles: ROLE.sup,
    body: z.object({ status: z.enum(['published', 'hidden']), note: z.string() }),
  },
  // Admin
  'GET /admin/permissions': { tag: 'Administration', summary: 'The role → permission matrix enforced by the API.', roles: ROLE.a },
  'GET /admin/sellers': {
    tag: 'Administration',
    summary: 'Sellers by onboarding status.',
    roles: ROLE.a,
    query: { status: 'pending | approved | suspended | rejected' },
  },
  'POST /admin/sellers/{id}/status': {
    tag: 'Administration',
    summary: 'Approve, reject or suspend a seller (suspension hides products immediately).',
    roles: ROLE.a,
    body: z.object({
      status: z.enum(['approved', 'rejected', 'suspended']),
      reason: z.string().optional(),
      commissionRateBps: z.number().int().optional(),
    }),
    errors: ['INVALID_TRANSITION'],
  },
  'PATCH /admin/sellers/{id}/commission': {
    tag: 'Administration',
    summary: 'Change a seller’s commission rate (applies to new orders).',
    roles: ROLE.a,
    body: z.object({ commissionRateBps: z.number().int().min(0).max(5000) }),
  },
  'POST /admin/categories': {
    tag: 'Administration',
    summary: 'Create a category (optional commission override).',
    roles: ROLE.a,
    status: 201,
    body: z.object({ name: z.string(), slug: z.string(), parentId: uuid.optional(), commissionRateBps: z.number().int().optional() }),
  },
  'GET /admin/discounts': { tag: 'Administration', summary: 'All discount codes.', roles: ROLE.a },
  'POST /admin/discounts': {
    tag: 'Administration',
    summary: 'Create a platform-funded discount code.',
    roles: ROLE.a,
    body: discountSchema,
    status: 201,
  },
  'POST /admin/discounts/{id}/deactivate': { tag: 'Administration', summary: 'Stop a code.', roles: ROLE.a },
  'POST /admin/disputes/{id}/resolve': {
    tag: 'Administration',
    summary: 'Resolve a dispute, optionally refunding (idempotent per dispute).',
    roles: ROLE.a,
    body: z.object({ resolution: z.string(), refundCents: z.number().int().min(0).optional() }),
    errors: ['REFUND_EXCEEDS_PAYMENT'],
  },
  'GET /admin/settlements': { tag: 'Settlements', summary: 'Settlements for all sellers.', roles: ROLE.a },
  'POST /admin/settlements/generate': {
    tag: 'Settlements',
    summary: 'Generate settlements for a period (once per seller and period; lines settled once).',
    roles: ROLE.a,
    status: 201,
    body: z.object({ periodStart: z.string(), periodEnd: z.string() }),
    errors: ['PROVIDER_UNAVAILABLE'],
  },
  'POST /admin/settlements/{id}/approve': {
    tag: 'Settlements',
    summary: 'Approve a draft settlement.',
    roles: ROLE.a,
    errors: ['INVALID_TRANSITION'],
  },
  'POST /admin/settlements/{id}/pay': {
    tag: 'Settlements',
    summary: 'Record the (sandbox) payout of an approved settlement.',
    roles: ROLE.a,
    reauth: true,
    body: z.object({ paidReference: z.string() }),
    errors: ['INVALID_TRANSITION'],
  },
  'GET /admin/users': { tag: 'Administration', summary: 'Users and roles.', roles: ROLE.a, query: { role: 'role' } },
  'POST /admin/users': {
    tag: 'Administration',
    summary: 'Create an operator (MFA on, one-time temporary password, warehouse scope).',
    roles: ROLE.a,
    reauth: true,
    status: 201,
    body: z.object({
      email: z.string().email(),
      name: z.string(),
      phone: z.string().optional(),
      role: z.enum(['warehouse_operator', 'support_agent', 'marketplace_admin']),
      warehouseIds: z.array(uuid).optional(),
    }),
  },
  'PATCH /admin/users/{id}': {
    tag: 'Administration',
    summary: 'Disable or re-enable an account (sessions revoked).',
    roles: ROLE.a,
    reauth: true,
    body: z.object({ disabled: z.boolean() }),
    errors: ['CANNOT_CHANGE_SELF'],
  },
  'GET /admin/audit': {
    tag: 'Administration',
    summary: 'Append-only audit trail (prices, stock, refunds, sellers, settlements...).',
    roles: ROLE.a,
    query: { action: 'prefix, e.g. order.', entityType: 'entity', sellerId: 'uuid', limit: '1–100', cursor: 'page.nextCursor' },
  },
  'GET /admin/webhooks': {
    tag: 'Operations',
    summary: 'Received provider events with outcome and delivery count.',
    roles: 'marketplace_admin, support_agent',
    query: { provider: 'sandpay | sandship', outcome: 'applied | ignored | failed' },
  },
  'POST /admin/webhooks/{id}/reprocess': {
    tag: 'Operations',
    summary: 'Re-apply a stored failed event once the cause is fixed (handlers are idempotent).',
    roles: ROLE.a,
    errors: ['NOT_FAILED'],
  },
  'GET /admin/jobs/failed': { tag: 'Operations', summary: 'Background jobs that exhausted their retries.', roles: ROLE.a },
  'POST /admin/jobs/failed/{id}/retry': { tag: 'Operations', summary: 'Retry a failed job (processors are idempotent).', roles: ROLE.a },
  'GET /admin/operations': {
    tag: 'Operations',
    summary:
      'Health counters: outbox backlog, reservations, pending refunds, failed webhooks/jobs, stale shipments, oversold rows (must be 0).',
    roles: ROLE.a,
  },
  'GET /admin/reports/summary': {
    tag: 'Reports',
    summary: 'GMV, orders, AOV, commission, refunds, daily series, top products, seller performance, funnel.',
    roles: ROLE.a,
    query: { days: '1–365' },
  },
  'GET /admin/reports/low-stock': { tag: 'Reports', summary: 'Active SKUs at or below their low-stock threshold.', roles: ROLE.a },
  // Webhooks
  'POST /webhooks/sandpay': {
    tag: 'Webhooks',
    summary: 'SandPay events: payment_intent.succeeded | payment_intent.payment_failed | refund.succeeded | refund.failed.',
    roles: 'SandPay (HMAC signature)',
    noAuth: true,
    webhook: true,
    body: webhookEvent,
    errors: ['INVALID_SIGNATURE', 'INVALID_EVENT'],
    example: {
      id: 'evt_3f9a1c2b',
      type: 'payment_intent.succeeded',
      created: 1764650000,
      data: { id: 'pi_7c1e9a', status: 'succeeded', amount: 81000, currency: 'INR', metadata: { orderId: '…', orderNumber: 'MS-100123' } },
    },
  },
  'POST /webhooks/sandship': {
    tag: 'Webhooks',
    summary: 'SandShip tracking events (shipment.updated with a per-shipment sequence number).',
    roles: 'SandShip (HMAC signature)',
    noAuth: true,
    webhook: true,
    body: webhookEvent,
    errors: ['INVALID_SIGNATURE', 'INVALID_EVENT'],
    example: {
      id: 'evt_51b0',
      type: 'shipment.updated',
      data: {
        id: 'shp_9d2f',
        reference: '…',
        trackingNumber: 'SS12345678IN',
        seq: 2,
        status: 'in_transit',
        description: 'Picked up and in transit',
        occurredAt: '2026-12-02T10:15:00Z',
      },
    },
  },
};

// ---------------------------------------------------------------- collect routes from the code
const PREFIX: Record<string, string> = {
  auth: '/auth',
  me: '/me',
  catalog: '/catalog',
  media: '',
  cart: '/cart',
  order: '',
  seller: '/seller',
  sellerCatalog: '/seller',
  warehouse: '/warehouse',
  support: '/support',
  admin: '/admin',
  customer: '/account',
  webhook: '/webhooks',
};
const routes: string[] = [];
for (const file of globSync('src/modules/**/*.ts', { cwd: root })) {
  const src = readFileSync(path.join(root, file), 'utf8');
  for (const m of src.matchAll(/(\w+)Routes\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
    if (!(m[1]! in PREFIX)) continue;
    const p = `${PREFIX[m[1]!]}${m[3] === '/' ? '' : m[3]}`.replace(/:(\w+)/g, '{$1}');
    routes.push(`${m[2]!.toUpperCase()} ${p}`);
  }
}
const missing = routes.filter((r) => !DOCS[r]);
const stale = Object.keys(DOCS).filter((d) => !routes.includes(d));
if (missing.length || stale.length) {
  console.error(
    `OpenAPI out of sync.\n  Undocumented routes: ${missing.join(', ') || 'none'}\n  Documented but missing: ${stale.join(', ') || 'none'}`,
  );
  process.exit(1);
}

// ---------------------------------------------------------------- build the document
const ERROR_CODES: Record<string, string> = {
  VALIDATION_ERROR: '400 — input failed validation; `fields` maps field paths to messages',
  INVALID_JSON: '400 — body is not valid JSON',
  IDEMPOTENCY_KEY_REQUIRED: '400 — this operation needs an Idempotency-Key header',
  UNAUTHENTICATED: '401 — no or invalid access token (also TOKEN_INVALID, SESSION_REVOKED)',
  FORBIDDEN: '403 — the role may never do this (also SELLER_NOT_APPROVED, SELLER_NOT_ONBOARDED)',
  REAUTH_REQUIRED: '403 — re-enter the password (POST /auth/reauth) and retry',
  NOT_FOUND:
    '404 — does not exist OR belongs to someone else (indistinguishable on purpose: other sellers’ products, other customers’ orders)',
  INVALID_TRANSITION: '409 — the record is in a state that does not allow this action; `details.allowed` lists what does',
  OUT_OF_STOCK: '409 — not enough stock to reserve (the whole checkout is rolled back)',
  PRICE_CHANGED: '409 — prices, cart or discount changed; `details.quote` has the new total',
  CONCURRENT_UPDATE: '409 — changed by another request at the same moment; retry',
  VERSION_MISMATCH: '412 — If-Match version is stale; reload',
  UNSUPPORTED_FILE: '415 — file type not allowed or content does not match its type',
  IDEMPOTENCY_KEY_REUSED: '422 — the key was used with a different body',
  RATE_LIMITED: '429 — too many attempts (Retry-After header)',
  INTERNAL_ERROR: '500 — unexpected; details are logged server-side with the requestId, never returned',
  PROVIDER_UNAVAILABLE: '503 — a sandbox provider or internal service is down; nothing was charged or changed',
  SERVICE_UNAVAILABLE: '503 — database temporarily unavailable (Retry-After: 5)',
};

const jsonSchema = (s: ZodTypeAny) => {
  const out = zodToJsonSchema(s, { target: 'openApi3', $refStrategy: 'none' }) as Record<string, unknown>;
  delete out.$schema;
  return out;
};

const paths: Record<string, Record<string, unknown>> = {};
for (const route of routes.sort()) {
  const [method, p] = route.split(' ') as [string, string];
  const d = DOCS[route]!;
  const params = [...p.matchAll(/\{(\w+)\}/g)].map((m) => ({
    name: m[1],
    in: 'path',
    required: true,
    schema:
      m[1] === 'slug'
        ? { type: 'string', description: 'product slug or id' }
        : m[1] === 'file'
          ? { type: 'string', pattern: '^[a-f0-9-]{36}\\.(png|jpg|webp)$' }
          : p.startsWith('/admin/webhooks')
            ? { type: 'integer' }
            : { type: 'string', format: 'uuid' },
  }));
  const query = Object.entries(d.query ?? {}).map(([name, description]) => ({
    name,
    in: 'query',
    required: false,
    schema: { type: 'string' },
    ...(description ? { description } : {}),
  }));
  const headers = [
    ...(d.webhook
      ? [
          {
            name: `X-${p.endsWith('sandpay') ? 'Sandpay' : 'Sandship'}-Signature`,
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1764650000,v1=5f2b…(64 hex)' },
            description: 'HMAC-SHA256 of `${t}.${rawBody}` with the provider webhook secret; timestamps older than 5 minutes are rejected.',
          },
        ]
      : []),
    ...(d.idempotency
      ? [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: d.idempotency === 'required',
            schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,100}$' },
            description: 'Replays return the first response (header Idempotent-Replayed: true).',
          },
        ]
      : []),
    ...(d.ifMatch
      ? [
          {
            name: 'If-Match',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            description: 'Quoted version, e.g. "3". Stale → 412 VERSION_MISMATCH.',
          },
        ]
      : []),
  ];
  const status = String(d.status ?? 200);
  const description = [
    `**Roles:** ${d.roles}.`,
    d.reauth ? '**Sensitive:** needs a password re-entry within the last 5 minutes (REAUTH_REQUIRED otherwise).' : '',
    d.errors?.length ? `**Specific errors:** ${d.errors.map((e) => `\`${e}\``).join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const responses: Record<string, unknown> = {
    [status]:
      status === '204'
        ? { description: 'No content' }
        : d.binary
          ? { description: 'Image bytes', content: { 'image/*': { schema: { type: 'string', format: 'binary' } } } }
          : d.webhook
            ? {
                description: 'Acknowledged (also for duplicates: `duplicate: true`)',
                content: { 'application/json': { schema: { type: 'object' } } },
              }
            : { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/DataEnvelope' } } } },
    '400': { $ref: '#/components/responses/Error' },
    ...(d.noAuth ? {} : { '401': { $ref: '#/components/responses/Error' }, '403': { $ref: '#/components/responses/Error' } }),
    ...(params.length ? { '404': { $ref: '#/components/responses/Error' } } : {}),
    ...(d.errors?.some((e) => /STOCK|TRANSITION|EXISTS|TAKEN|CHANGED|SHIPMENT|EXCEEDS|ALREADY|NOT_READY|BELOW|NOT_PAYABLE|EXPIRED/.test(e))
      ? { '409': { $ref: '#/components/responses/Error' } }
      : {}),
    ...(d.errors?.length ? { '422': { $ref: '#/components/responses/Error' } } : {}),
    '500': { $ref: '#/components/responses/Error' },
  };
  paths[p] ??= {};
  paths[p]![method.toLowerCase()] = {
    tags: [d.tag],
    summary: d.summary,
    description,
    operationId: `${method.toLowerCase()}${p

      .replace(/\{(\w+)\}/g, 'By_$1')
      .split(/[/-]/)
      .map((s) => (s ? s[0]!.toUpperCase() + s.slice(1) : ''))
      .join('')}`,
    ...(d.noAuth ? { security: [] } : {}),
    ...(params.length || query.length || headers.length ? { parameters: [...params, ...query, ...headers] } : {}),
    ...(d.rawBody
      ? {
          requestBody: {
            required: true,
            description: d.rawBody.description,
            content: { '*/*': { schema: { type: 'string', format: 'binary' } } },
          },
        }
      : {}),
    ...(d.body
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: jsonSchema(d.body), ...(d.example ? { example: d.example } : {}) } },
          },
        }
      : {}),
    responses,
  };
}

const doc = {
  openapi: '3.0.3',
  info: {
    title: 'MarketSphere API',
    version: '1.0.0',
    license: { name: 'Educational use only — synthetic data, sandbox integrations', url: 'https://example.com/marketsphere-license' },
    description: [
      'Multi-vendor marketplace API — **synthetic data and sandbox providers only** (SandPay, SandShip, SandStore). No real money moves and nothing ships.',
      '**Authentication:** `Authorization: Bearer <access token>` from /auth/login (+ /auth/mfa/verify for operators). Access tokens last 15 minutes; refresh tokens rotate.',
      '**Authorization:** role permissions (403) plus ownership checks: another seller’s product or another customer’s order answers 404, so ids cannot be probed.',
      '**Money:** integer paise (`*_cents`; 100 = ₹1.00). Prices from the browser are never trusted; checkout re-prices on the server.',
      '**Idempotency:** checkout, payment, shipments, stock movements and refunds REQUIRE `Idempotency-Key`; a replay returns the first result.',
      '**Concurrency:** stock is reserved with a conditional update plus a database CHECK, so the last unit can be sold only once.',
      '**Webhooks:** provider callbacks are HMAC-signed, timestamped, stored and de-duplicated by event id.',
      '**Pagination:** keyset — pass `page.nextCursor` back as `cursor` (catalog search uses page numbers).',
      `**Errors:** always \`{ error: { code, message, requestId, fields?, details? } }\`. Common codes:\n\n${Object.entries(ERROR_CODES)
        .map(([k, v]) => `- \`${k}\` ${v}`)
        .join('\n')}`,
    ].join('\n\n'),
  },
  servers: [{ url: '/api/v1' }],
  tags: [...new Set(Object.values(DOCS).map((d) => d.tag))].map((name) => ({ name, description: `${name} endpoints.` })),
  security: [{ bearerAuth: [] }],
  paths,
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      DataEnvelope: {
        type: 'object',
        properties: { data: {}, page: { type: 'object', properties: { nextCursor: { type: 'string', nullable: true } } } },
      },
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'requestId'],
            properties: {
              code: { type: 'string', example: 'OUT_OF_STOCK' },
              message: { type: 'string', example: 'Sorry, there is not enough stock for one of the items in your cart.' },
              requestId: { type: 'string' },
              fields: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
              details: { type: 'object' },
            },
          },
        },
      },
    },
    responses: {
      Error: {
        description: 'Error (see the common error codes above)',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
};

const yaml = `# MarketSphere API contract — GENERATED by scripts/build-openapi.ts from the route code and Zod schemas. Do not edit by hand.\n${stringify(doc, { lineWidth: 0 })}`;
const target = path.join(root, 'openapi.yaml');
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== yaml) {
    console.error('openapi.yaml is out of date: run npm run openapi');
    process.exit(1);
  }
  console.log(`openapi.yaml is up to date (${routes.length} operations)`);
} else {
  writeFileSync(target, yaml);
  console.log(`wrote openapi.yaml (${routes.length} operations)`);
}
