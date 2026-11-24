-- 002_sellers_catalog: seller onboarding, categories, products, variants (SKUs) and product images.

CREATE TABLE sellers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id       uuid NOT NULL UNIQUE REFERENCES users(id),
  legal_name          text NOT NULL CHECK (length(legal_name) BETWEEN 2 AND 120),
  display_name        text NOT NULL UNIQUE CHECK (length(display_name) BETWEEN 2 AND 60),
  slug                text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  -- Synthetic tax id in the Indian GSTIN shape; never a real number.
  gstin               text NOT NULL UNIQUE CHECK (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$'),
  support_email       citext NOT NULL,
  -- Payout account: only the last four digits are stored; the full number lives with the (sandbox) provider.
  payout_account_last4 text CHECK (payout_account_last4 ~ '^[0-9]{4}$'),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'suspended', 'rejected')),
  status_reason       text CHECK (length(status_reason) <= 300),
  commission_rate_bps integer NOT NULL DEFAULT 1000 CHECK (commission_rate_bps BETWEEN 0 AND 5000), -- 1000 = 10%
  approved_at         timestamptz,
  version             integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'approved' OR approved_at IS NOT NULL)
);

CREATE TABLE categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id   uuid REFERENCES categories(id),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  -- Commission override for the category (NULL = the seller's rate).
  commission_rate_bps integer CHECK (commission_rate_bps BETWEEN 0 AND 5000)
);

CREATE TABLE products (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id    uuid NOT NULL REFERENCES sellers(id),
  category_id  uuid NOT NULL REFERENCES categories(id),
  title        text NOT NULL CHECK (length(title) BETWEEN 3 AND 140),
  slug         text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  brand        text CHECK (length(brand) <= 60),
  description  text NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  rating_avg   numeric(3,2) CHECK (rating_avg BETWEEN 1 AND 5),
  rating_count integer NOT NULL DEFAULT 0 CHECK (rating_count >= 0),
  search       tsvector GENERATED ALWAYS AS (
                 setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
                 setweight(to_tsvector('simple', coalesce(brand, '')), 'B') ||
                 setweight(to_tsvector('simple', coalesce(description, '')), 'C')) STORED,
  version      integer NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, seller_id)
);
CREATE INDEX products_search_idx ON products USING gin (search);
CREATE INDEX products_title_trgm_idx ON products USING gin (title gin_trgm_ops);
CREATE INDEX products_listing_idx ON products (category_id, status, created_at DESC);
CREATE INDEX products_seller_idx ON products (seller_id, created_at DESC);

-- A sellable variant. The (product, seller) composite key means a SKU can never be attached to a
-- product owned by another seller.
CREATE TABLE skus (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id       uuid NOT NULL,
  seller_id        uuid NOT NULL,
  sku_code         text NOT NULL CHECK (sku_code ~ '^[A-Z0-9][A-Z0-9-]{1,39}$'),
  attributes       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  price_cents      bigint NOT NULL CHECK (price_cents BETWEEN 100 AND 100000000),   -- minor units (paise)
  compare_at_cents bigint CHECK (compare_at_cents IS NULL OR compare_at_cents > price_cents),
  currency         char(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  weight_grams     integer NOT NULL DEFAULT 500 CHECK (weight_grams BETWEEN 1 AND 50000),
  active           boolean NOT NULL DEFAULT true,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (seller_id, sku_code),
  UNIQUE (id, seller_id),
  FOREIGN KEY (product_id, seller_id) REFERENCES products(id, seller_id)
);
CREATE INDEX skus_product_idx ON skus (product_id);

-- Price history (append-only) for price changes and imports.
CREATE TABLE price_changes (
  id          bigserial PRIMARY KEY,
  sku_id      uuid NOT NULL REFERENCES skus(id),
  old_cents   bigint,
  new_cents   bigint NOT NULL,
  source      text NOT NULL CHECK (source IN ('manual', 'feed_import', 'seed')),
  feed_import_id uuid,
  actor_id    uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX price_changes_sku_idx ON price_changes (sku_id, created_at DESC);
CREATE TRIGGER price_changes_append_only BEFORE UPDATE OR DELETE ON price_changes FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Uploaded files live in object storage; this row records what was accepted (type sniffed from the bytes).
CREATE TABLE uploads (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id     uuid NOT NULL REFERENCES sellers(id),
  uploaded_by   uuid NOT NULL REFERENCES users(id),
  storage_key   text NOT NULL UNIQUE,
  content_type  text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'text/csv')),
  size_bytes    integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  sha256        text NOT NULL,
  original_name text NOT NULL CHECK (length(original_name) <= 200),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE product_images (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  upload_id   uuid NOT NULL REFERENCES uploads(id),
  alt_text    text NOT NULL CHECK (length(alt_text) BETWEEN 1 AND 200),
  position    smallint NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 9),
  UNIQUE (product_id, position)
);

-- Bulk catalog / price feeds, processed by the Python engine.
CREATE TABLE feed_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id    uuid NOT NULL REFERENCES sellers(id),
  upload_id    uuid REFERENCES uploads(id),
  kind         text NOT NULL CHECK (kind IN ('price', 'catalog')),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  checksum     text NOT NULL,                       -- same file twice = same import (idempotent)
  rows_total   integer,
  rows_applied integer,
  rows_rejected integer,
  errors       jsonb NOT NULL DEFAULT '[]',
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  UNIQUE (seller_id, kind, checksum)
);
