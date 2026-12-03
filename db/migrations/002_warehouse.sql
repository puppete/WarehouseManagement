-- Warehouse data is scoped to a shared warehouse, never to an individual employee.
-- Scope is supplied by the authenticated application, for example warehouse-id:live.
CREATE TABLE products (
  id text PRIMARY KEY,
  scope text NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  style text NOT NULL DEFAULT '',
  color text NOT NULL DEFAULT '',
  size text NOT NULL DEFAULT '',
  barcode text,
  min_stock integer NOT NULL DEFAULT 5,
  active smallint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT products_scope_id UNIQUE (scope, id),
  CONSTRAINT products_scope_sku UNIQUE (scope, sku),
  CONSTRAINT products_scope_barcode UNIQUE (scope, barcode),
  CONSTRAINT products_min_stock CHECK (min_stock BETWEEN 0 AND 10000000),
  CONSTRAINT products_active CHECK (active IN (0, 1))
);

CREATE TABLE locations (
  id text PRIMARY KEY,
  scope text NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  zone text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'storage',
  active smallint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT locations_scope_id UNIQUE (scope, id),
  CONSTRAINT locations_scope_code UNIQUE (scope, code),
  CONSTRAINT locations_kind CHECK (kind IN ('storage', 'staging', 'quarantine', 'returns')),
  CONSTRAINT locations_active CHECK (active IN (0, 1))
);

CREATE TABLE stock (
  scope text NOT NULL,
  product_id text NOT NULL,
  location_id text NOT NULL,
  quantity bigint NOT NULL DEFAULT 0,
  version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, product_id, location_id),
  FOREIGN KEY (scope, product_id) REFERENCES products (scope, id),
  FOREIGN KEY (scope, location_id) REFERENCES locations (scope, id),
  CONSTRAINT stock_nonnegative CHECK (quantity BETWEEN 0 AND 9007199254740991),
  CONSTRAINT stock_version CHECK (version BETWEEN 0 AND 9007199254740991)
);
CREATE INDEX stock_scope_location ON stock (scope, location_id);

CREATE TABLE documents (
  id text PRIMARY KEY,
  scope text NOT NULL,
  number text NOT NULL,
  type text NOT NULL,
  reason text NOT NULL,
  note text NOT NULL DEFAULT '',
  reference text NOT NULL DEFAULT '',
  actor text NOT NULL,
  actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  quantity bigint NOT NULL,
  lines_json jsonb NOT NULL,
  request_id text NOT NULL,
  fingerprint text NOT NULL,
  CONSTRAINT documents_scope_id UNIQUE (scope, id),
  CONSTRAINT documents_scope_request UNIQUE (scope, request_id),
  CONSTRAINT documents_scope_number UNIQUE (scope, number),
  CONSTRAINT documents_type CHECK (type IN ('receipt', 'shipment', 'transfer', 'count')),
  CONSTRAINT documents_quantity CHECK (quantity BETWEEN 0 AND 9007199254740991),
  CONSTRAINT documents_lines_array CHECK (jsonb_typeof(lines_json) = 'array')
);
CREATE INDEX documents_scope_created ON documents (scope, created_at DESC, id DESC);

CREATE TABLE movements (
  id text PRIMARY KEY,
  scope text NOT NULL,
  document_id text NOT NULL,
  product_id text NOT NULL,
  location_id text NOT NULL,
  delta bigint NOT NULL,
  balance_after bigint NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  color text NOT NULL,
  size text NOT NULL,
  location_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (scope, document_id) REFERENCES documents (scope, id),
  FOREIGN KEY (scope, product_id) REFERENCES products (scope, id),
  FOREIGN KEY (scope, location_id) REFERENCES locations (scope, id),
  CONSTRAINT movements_document_stock UNIQUE (document_id, product_id, location_id),
  CONSTRAINT movements_nonnegative CHECK (balance_after BETWEEN 0 AND 9007199254740991),
  CONSTRAINT movements_safe_delta CHECK (delta BETWEEN -9007199254740991 AND 9007199254740991)
);
CREATE INDEX movements_scope_created ON movements (scope, created_at DESC, id DESC);
CREATE INDEX movements_scope_stock ON movements (scope, product_id, location_id);
