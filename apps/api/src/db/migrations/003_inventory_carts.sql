-- 003_inventory_carts: warehouses, stock levels, the append-only stock ledger, reservations and carts.

CREATE TABLE warehouses (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code      text NOT NULL UNIQUE CHECK (code ~ '^[A-Z]{3}[0-9]{1,2}$'),
  name      text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  city      text NOT NULL CHECK (length(city) BETWEEN 2 AND 80),
  pincode   text NOT NULL CHECK (pincode ~ '^[1-9][0-9]{5}$'),
  active    boolean NOT NULL DEFAULT true
);

-- Which warehouses an operator works in (resource-level authorization for warehouse actions).
CREATE TABLE warehouse_staff (
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  user_id      uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (warehouse_id, user_id)
);

-- Current stock per SKU and warehouse. "available" = on_hand - reserved. The CHECK is the last line
-- of defence against overselling: no code path can commit more reservations than there is stock.
CREATE TABLE stock_levels (
  sku_id       uuid NOT NULL REFERENCES skus(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  on_hand      integer NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved     integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  low_stock_threshold integer NOT NULL DEFAULT 3 CHECK (low_stock_threshold >= 0),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sku_id, warehouse_id),
  CONSTRAINT stock_not_oversold CHECK (reserved <= on_hand)
);
CREATE INDEX stock_levels_warehouse_idx ON stock_levels (warehouse_id);

-- Every change to stock is a ledger row. idempotency_key makes each movement happen at most once:
-- a retried job, a replayed webhook or a double click cannot move stock twice.
CREATE TABLE stock_movements (
  id              bigserial PRIMARY KEY,
  sku_id          uuid NOT NULL REFERENCES skus(id),
  warehouse_id    uuid NOT NULL REFERENCES warehouses(id),
  kind            text NOT NULL CHECK (kind IN ('receive', 'adjust', 'reserve', 'release', 'commit', 'return_restock', 'damage')),
  on_hand_delta   integer NOT NULL,
  reserved_delta  integer NOT NULL,
  reason          text CHECK (length(reason) <= 200),
  reference_type  text,
  reference_id    text,
  idempotency_key text NOT NULL UNIQUE,
  actor_id        uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (on_hand_delta <> 0 OR reserved_delta <> 0)
);
CREATE INDEX stock_movements_sku_idx ON stock_movements (sku_id, warehouse_id, created_at DESC);
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE carts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'converted', 'abandoned')),
  reminded_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- At most one active cart per customer.
CREATE UNIQUE INDEX carts_one_active ON carts (customer_id) WHERE status = 'active';
CREATE INDEX carts_abandon_idx ON carts (updated_at) WHERE status = 'active';

CREATE TABLE cart_items (
  cart_id    uuid NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  sku_id     uuid NOT NULL REFERENCES skus(id),
  quantity   integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cart_id, sku_id)
);
