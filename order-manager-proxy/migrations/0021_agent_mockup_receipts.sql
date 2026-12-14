-- Keep accepted attachment intent immutable even if staff later reassign or remove the proof.
CREATE TABLE agent_mockup_receipts (
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  asset_id TEXT NOT NULL UNIQUE REFERENCES draft_artwork(id),
  PRIMARY KEY (shop_id, actor_id, idempotency_key)
);
