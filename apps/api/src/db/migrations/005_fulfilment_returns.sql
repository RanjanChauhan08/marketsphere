-- 005_fulfilment_returns: shipments (partial fulfilment), tracking events, returns, reviews and
-- support cases (disputes).

CREATE TABLE shipments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_order_id      uuid NOT NULL REFERENCES seller_orders(id),
  order_id             uuid NOT NULL REFERENCES orders(id),
  warehouse_id         uuid NOT NULL REFERENCES warehouses(id),
  carrier              text NOT NULL DEFAULT 'sandship' CHECK (carrier IN ('sandship')),
  provider_shipment_id text UNIQUE,
  tracking_number      text UNIQUE,
  status               text NOT NULL DEFAULT 'label_pending'
                         CHECK (status IN ('label_pending', 'label_created', 'in_transit', 'out_for_delivery', 'delivered', 'exception')),
  -- Highest provider sequence number applied, so a late, out-of-order callback cannot move status backwards.
  last_event_seq       integer NOT NULL DEFAULT 0,
  idempotency_key      text NOT NULL UNIQUE,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  delivered_at         timestamptz
);
CREATE INDEX shipments_seller_order_idx ON shipments (seller_order_id);
CREATE INDEX shipments_warehouse_idx ON shipments (warehouse_id, status);

CREATE TABLE shipment_items (
  shipment_id   uuid NOT NULL REFERENCES shipments(id),
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  quantity      integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (shipment_id, order_item_id)
);

CREATE TABLE shipment_events (
  id          bigserial PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES shipments(id),
  seq         integer NOT NULL,
  status      text NOT NULL,
  description text,
  occurred_at timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, seq)
);

CREATE TABLE returns (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number         text NOT NULL UNIQUE DEFAULT ('RT-' || upper(substr(md5(gen_random_uuid()::text), 1, 8))),
  order_id       uuid NOT NULL REFERENCES orders(id),
  order_item_id  uuid NOT NULL REFERENCES order_items(id),
  seller_id      uuid NOT NULL REFERENCES sellers(id),
  customer_id    uuid NOT NULL REFERENCES users(id),
  quantity       integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  reason         text NOT NULL CHECK (reason IN ('damaged', 'wrong_item', 'not_as_described', 'changed_mind', 'other')),
  details        text CHECK (length(details) <= 1000),
  status         text NOT NULL DEFAULT 'requested'
                   CHECK (status IN ('requested', 'approved', 'rejected', 'received', 'refunded', 'closed')),
  decision_note  text CHECK (length(decision_note) <= 300),
  restock        boolean,
  refund_cents   bigint CHECK (refund_cents >= 0),
  decided_by     uuid REFERENCES users(id),
  version        integer NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX returns_customer_idx ON returns (customer_id, created_at DESC);
CREATE INDEX returns_seller_idx ON returns (seller_id, status, created_at DESC);

ALTER TABLE refunds ADD CONSTRAINT refunds_return_fk FOREIGN KEY (return_id) REFERENCES returns(id);
-- One live refund per return: a duplicated click or retried job cannot refund the same return twice.
CREATE UNIQUE INDEX refunds_one_per_return ON refunds (return_id) WHERE return_id IS NOT NULL AND status <> 'failed';

-- Reviews only from verified purchases: one per order item, which must belong to the reviewer
-- (checked in the API) and have been delivered.
CREATE TABLE reviews (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id    uuid NOT NULL REFERENCES products(id),
  order_item_id uuid NOT NULL UNIQUE REFERENCES order_items(id),
  customer_id   uuid NOT NULL REFERENCES users(id),
  rating        smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  title         text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  body          text NOT NULL CHECK (length(body) BETWEEN 10 AND 2000),
  status        text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden')),
  moderation_note text CHECK (length(moderation_note) <= 300),
  seller_reply  text CHECK (length(seller_reply) <= 1000),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reviews_product_idx ON reviews (product_id, created_at DESC) WHERE status = 'published';

-- Customer support cases. kind = 'dispute' is a formal disagreement about an order that an
-- administrator resolves (refund / no refund).
CREATE TABLE support_cases (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number        text NOT NULL UNIQUE DEFAULT ('CS-' || upper(substr(md5(gen_random_uuid()::text), 1, 8))),
  kind          text NOT NULL CHECK (kind IN ('question', 'delivery', 'refund', 'dispute')),
  order_id      uuid REFERENCES orders(id),
  customer_id   uuid NOT NULL REFERENCES users(id),
  seller_id     uuid REFERENCES sellers(id),
  subject       text NOT NULL CHECK (length(subject) BETWEEN 3 AND 140),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'waiting_customer', 'escalated', 'resolved')),
  assigned_to   uuid REFERENCES users(id),
  resolution    text CHECK (length(resolution) <= 1000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_cases_status_idx ON support_cases (status, created_at DESC);

CREATE TABLE support_messages (
  id         bigserial PRIMARY KEY,
  case_id    uuid NOT NULL REFERENCES support_cases(id),
  author_id  uuid NOT NULL REFERENCES users(id),
  internal   boolean NOT NULL DEFAULT false,      -- internal notes are hidden from the customer
  body       text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_messages_case_idx ON support_messages (case_id, id);
