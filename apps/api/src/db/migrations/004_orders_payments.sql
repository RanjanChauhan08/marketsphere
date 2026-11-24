-- 004_orders_payments: orders split per seller, line items, stock reservations, discounts,
-- payments, provider webhooks and refunds.

CREATE SEQUENCE order_number_seq START 100001;

CREATE TABLE discounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code               citext NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9]{4,20}$'),
  description        text NOT NULL CHECK (length(description) BETWEEN 3 AND 200),
  seller_id          uuid REFERENCES sellers(id),           -- NULL = platform-funded, applies to the whole cart
  kind               text NOT NULL CHECK (kind IN ('percent', 'fixed', 'free_shipping')),
  value              integer NOT NULL CHECK (value >= 0),    -- percent: basis points; fixed: paise
  min_subtotal_cents bigint NOT NULL DEFAULT 0 CHECK (min_subtotal_cents >= 0),
  max_discount_cents bigint CHECK (max_discount_cents > 0),
  max_redemptions    integer CHECK (max_redemptions > 0),
  redemptions_count  integer NOT NULL DEFAULT 0 CHECK (redemptions_count >= 0),
  per_customer_limit integer NOT NULL DEFAULT 1 CHECK (per_customer_limit BETWEEN 1 AND 100),
  starts_at          timestamptz NOT NULL DEFAULT now(),
  ends_at            timestamptz,
  active             boolean NOT NULL DEFAULT true,
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'percent' OR value BETWEEN 1 AND 9000),
  CHECK (kind <> 'fixed' OR value > 0),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  -- The global cap cannot be exceeded even by concurrent checkouts (the counter is updated under a row lock).
  CONSTRAINT discount_cap CHECK (max_redemptions IS NULL OR redemptions_count <= max_redemptions)
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number           text NOT NULL UNIQUE DEFAULT ('MS-' || nextval('order_number_seq')::text),
  customer_id      uuid NOT NULL REFERENCES users(id),
  status           text NOT NULL DEFAULT 'pending_payment'
                     CHECK (status IN ('pending_payment', 'paid', 'completed', 'cancelled')),
  cancel_reason    text CHECK (length(cancel_reason) <= 200),
  -- A retried "Place order" with the same key returns this order instead of creating a second one.
  checkout_key     text NOT NULL CHECK (checkout_key ~ '^[A-Za-z0-9_-]{8,100}$'),
  shipping_address jsonb NOT NULL CHECK (jsonb_typeof(shipping_address) = 'object'),
  subtotal_cents   bigint NOT NULL CHECK (subtotal_cents > 0),
  discount_cents   bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  shipping_cents   bigint NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0),
  total_cents      bigint NOT NULL CHECK (total_cents > 0),
  discount_id      uuid REFERENCES discounts(id),
  payment_expires_at timestamptz NOT NULL,
  paid_at          timestamptz,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, checkout_key),
  CHECK (total_cents = subtotal_cents - discount_cents + shipping_cents),
  CHECK (discount_cents <= subtotal_cents + shipping_cents),
  CHECK (status NOT IN ('paid', 'completed') OR paid_at IS NOT NULL)
);
CREATE INDEX orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_status_idx ON orders (status, created_at DESC);
CREATE INDEX orders_expiry_idx ON orders (payment_expires_at) WHERE status = 'pending_payment';

-- The part of an order one seller fulfils. Sellers see only their own seller_orders.
CREATE TABLE seller_orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid NOT NULL REFERENCES orders(id),
  seller_id        uuid NOT NULL REFERENCES sellers(id),
  status           text NOT NULL DEFAULT 'awaiting_payment'
                     CHECK (status IN ('awaiting_payment', 'to_fulfil', 'partially_shipped', 'shipped', 'delivered', 'cancelled')),
  subtotal_cents   bigint NOT NULL CHECK (subtotal_cents > 0),
  discount_cents   bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  commission_cents bigint NOT NULL DEFAULT 0 CHECK (commission_cents >= 0),
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, seller_id),
  UNIQUE (id, seller_id)
);
CREATE INDEX seller_orders_seller_idx ON seller_orders (seller_id, status, created_at DESC);

CREATE TABLE order_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES orders(id),
  seller_order_id     uuid NOT NULL,
  seller_id           uuid NOT NULL,
  sku_id              uuid NOT NULL,
  warehouse_id        uuid NOT NULL REFERENCES warehouses(id),
  product_title       text NOT NULL,          -- snapshot at purchase time
  sku_code            text NOT NULL,
  quantity            integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  unit_price_cents    bigint NOT NULL CHECK (unit_price_cents > 0),
  discount_cents      bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  line_total_cents    bigint NOT NULL,
  commission_rate_bps integer NOT NULL CHECK (commission_rate_bps BETWEEN 0 AND 5000),
  commission_cents    bigint NOT NULL DEFAULT 0 CHECK (commission_cents >= 0),
  shipped_qty         integer NOT NULL DEFAULT 0,
  returned_qty        integer NOT NULL DEFAULT 0,
  UNIQUE (order_id, sku_id, warehouse_id),
  FOREIGN KEY (seller_order_id, seller_id) REFERENCES seller_orders(id, seller_id),
  FOREIGN KEY (sku_id, seller_id) REFERENCES skus(id, seller_id),
  CHECK (line_total_cents = unit_price_cents * quantity - discount_cents),
  CHECK (discount_cents <= unit_price_cents * quantity),
  CHECK (shipped_qty BETWEEN 0 AND quantity),
  CHECK (returned_qty BETWEEN 0 AND shipped_qty)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_seller_order_idx ON order_items (seller_order_id);

-- Stock held for an unpaid order. Committed on payment, released on expiry/cancellation.
CREATE TABLE reservations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES orders(id),
  order_item_id uuid NOT NULL UNIQUE REFERENCES order_items(id),
  sku_id        uuid NOT NULL REFERENCES skus(id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses(id),
  quantity      integer NOT NULL CHECK (quantity > 0),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'committed', 'released', 'expired')),
  expires_at    timestamptz NOT NULL,
  closed_at     timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'active') = (closed_at IS NULL))
);
CREATE INDEX reservations_active_idx ON reservations (expires_at) WHERE status = 'active';
CREATE INDEX reservations_order_idx ON reservations (order_id);

CREATE TABLE discount_redemptions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  discount_id  uuid NOT NULL REFERENCES discounts(id),
  customer_id  uuid NOT NULL REFERENCES users(id),
  order_id     uuid NOT NULL UNIQUE REFERENCES orders(id),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reversed')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX discount_redemptions_customer_idx ON discount_redemptions (discount_id, customer_id) WHERE status = 'active';

CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES orders(id),
  provider            text NOT NULL DEFAULT 'sandpay' CHECK (provider IN ('sandpay')),
  provider_payment_id text NOT NULL UNIQUE,
  amount_cents        bigint NOT NULL CHECK (amount_cents > 0),
  currency            char(3) NOT NULL DEFAULT 'INR',
  status              text NOT NULL DEFAULT 'requires_payment'
                        CHECK (status IN ('requires_payment', 'processing', 'succeeded', 'failed', 'cancelled')),
  failure_code        text,
  refunded_cents      bigint NOT NULL DEFAULT 0,
  succeeded_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_refund_cap CHECK (refunded_cents BETWEEN 0 AND amount_cents),
  CHECK (status <> 'succeeded' OR succeeded_at IS NOT NULL)
);
-- An order can be paid only once, whatever happens with retries and duplicate events.
CREATE UNIQUE INDEX payments_one_success_per_order ON payments (order_id) WHERE status = 'succeeded';
CREATE INDEX payments_order_idx ON payments (order_id);

-- Every provider callback, stored before processing. (provider, event_id) is unique, so a duplicate
-- delivery is recognised and acknowledged without being applied twice.
CREATE TABLE webhook_events (
  id              bigserial PRIMARY KEY,
  provider        text NOT NULL CHECK (provider IN ('sandpay', 'sandship')),
  event_id        text NOT NULL CHECK (length(event_id) BETWEEN 3 AND 100),
  event_type      text NOT NULL,
  payload         jsonb NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  outcome         text CHECK (outcome IN ('applied', 'ignored', 'failed')),
  error           text,
  deliveries      integer NOT NULL DEFAULT 1,
  UNIQUE (provider, event_id)
);
CREATE INDEX webhook_events_unprocessed_idx ON webhook_events (received_at) WHERE processed_at IS NULL;

CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id         uuid NOT NULL REFERENCES payments(id),
  order_id           uuid NOT NULL REFERENCES orders(id),
  return_id          uuid,                               -- FK added in 005
  -- Which seller's sale the refund reverses (NULL for refunds of orders that were never fulfilled,
  -- e.g. a payment that arrived after the order expired). Used by settlements.
  seller_id          uuid REFERENCES sellers(id),
  order_item_id      uuid REFERENCES order_items(id),
  amount_cents       bigint NOT NULL CHECK (amount_cents > 0),
  reason             text NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  provider_refund_id text UNIQUE,
  idempotency_key    text NOT NULL UNIQUE,
  failure_code       text,
  requested_by       uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz
);
CREATE INDEX refunds_payment_idx ON refunds (payment_id);
