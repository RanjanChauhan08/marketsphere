-- 006_settlements_operations: seller settlements, browsing events (recommendations), email
-- notifications, the transactional outbox and failed jobs.

-- A settlement pays a seller for one period: what they sold, minus commission and refunds.
CREATE TABLE settlements (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id         uuid NOT NULL REFERENCES sellers(id),
  period_start      date NOT NULL,
  period_end        date NOT NULL,
  gross_cents       bigint NOT NULL DEFAULT 0 CHECK (gross_cents >= 0),
  commission_cents  bigint NOT NULL DEFAULT 0,               -- sale commission minus commission returned on refunds
  refunds_cents     bigint NOT NULL DEFAULT 0 CHECK (refunds_cents >= 0),
  net_cents         bigint NOT NULL,
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'paid')),
  approved_by       uuid REFERENCES users(id),
  paid_reference    text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (seller_id, period_start, period_end),           -- generating twice cannot pay twice
  CHECK (period_end >= period_start),
  CHECK (net_cents = gross_cents - commission_cents - refunds_cents),
  CHECK (status <> 'paid' OR paid_reference IS NOT NULL)
);

-- Each line ties a settlement to exactly one item sale or refund; an item can be settled only once.
CREATE TABLE settlement_lines (
  id             bigserial PRIMARY KEY,
  settlement_id  uuid NOT NULL REFERENCES settlements(id),
  kind           text NOT NULL CHECK (kind IN ('sale', 'refund')),
  order_item_id  uuid REFERENCES order_items(id),
  refund_id      uuid REFERENCES refunds(id),
  amount_cents   bigint NOT NULL,
  commission_cents bigint NOT NULL DEFAULT 0,
  CHECK ((kind = 'sale') = (order_item_id IS NOT NULL AND refund_id IS NULL))
);
CREATE UNIQUE INDEX settlement_lines_sale_once ON settlement_lines (order_item_id) WHERE kind = 'sale';
CREATE UNIQUE INDEX settlement_lines_refund_once ON settlement_lines (refund_id) WHERE kind = 'refund';

-- Synthetic browsing/purchase signals for recommendations. No IP or device data is kept.
CREATE TABLE product_events (
  id          bigserial PRIMARY KEY,
  user_id     uuid REFERENCES users(id),
  session_key text CHECK (session_key ~ '^[A-Za-z0-9_-]{8,64}$'),
  product_id  uuid NOT NULL REFERENCES products(id),
  kind        text NOT NULL CHECK (kind IN ('view', 'add_to_cart', 'purchase')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR session_key IS NOT NULL)
);
CREATE INDEX product_events_user_idx ON product_events (user_id, created_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX product_events_product_idx ON product_events (product_id, kind);

CREATE TABLE notifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id),
  channel             text NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
  template            text NOT NULL,
  subject             text NOT NULL,
  body                text NOT NULL,
  status              text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  attempts            integer NOT NULL DEFAULT 0,
  provider_message_id text,
  last_error          text,
  dedupe_key          text NOT NULL UNIQUE,              -- the same email is never queued twice
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_queued_idx ON notifications (created_at) WHERE status = 'queued';

-- Transactional outbox: written in the same transaction as the business change.
CREATE TABLE outbox_events (
  id            bigserial PRIMARY KEY,
  type          text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (id) WHERE dispatched_at IS NULL;

CREATE TABLE failed_jobs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue       text NOT NULL,
  job_id      text NOT NULL,
  job_name    text NOT NULL,
  data        jsonb NOT NULL,
  error       text NOT NULL,
  attempts    integer NOT NULL,
  failed_at   timestamptz NOT NULL DEFAULT now(),
  retried_at  timestamptz,
  UNIQUE (queue, job_id)
);
