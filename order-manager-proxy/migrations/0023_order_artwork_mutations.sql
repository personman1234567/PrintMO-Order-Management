CREATE TABLE order_artwork_mutations (
  id TEXT PRIMARY KEY,
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  order_gid TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('mockup', 'design')),
  action TEXT NOT NULL CHECK (action IN ('attach', 'assign', 'replace')),
  actor_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_asset_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Staff decisions supersede the selected original source association.
CREATE TABLE order_artwork_source_overrides (
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  order_gid TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('mockup', 'design')),
  source_key TEXT NOT NULL,
  line_item_id TEXT NOT NULL,
  operation_id TEXT NOT NULL REFERENCES order_artwork_mutations(id),
  PRIMARY KEY (shop_id, order_gid, role, source_key, line_item_id)
);
