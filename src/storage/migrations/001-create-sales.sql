CREATE TABLE ledger_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  pts_id TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE sales (
  id INTEGER PRIMARY KEY CHECK (id >= 1),
  pts_id TEXT NOT NULL REFERENCES ledger_identity(pts_id),
  address TEXT NOT NULL,
  source_id_raw TEXT NOT NULL,
  source_id_normalized TEXT NOT NULL,
  raw_frame TEXT NOT NULL,
  end_local TEXT NOT NULL,
  volume TEXT NOT NULL,
  price TEXT NOT NULL,
  amount TEXT NOT NULL,
  total_volume TEXT NOT NULL,
  pump INTEGER NOT NULL,
  nozzle INTEGER NOT NULL,
  fuel_grade_id INTEGER NOT NULL,
  fuel_grade_name TEXT NOT NULL,
  pts_transaction INTEGER NOT NULL CHECK (pts_transaction BETWEEN 1 AND 65535),
  packet_id INTEGER NOT NULL CHECK (packet_id BETWEEN 1 AND 65535),
  body TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  release_state TEXT NOT NULL DEFAULT 'pending' CHECK (release_state IN ('pending', 'confirmed', 'observed')),
  released_at INTEGER,
  delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'delivered')),
  delivered_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE (pts_id, address, source_id_normalized),
  UNIQUE (pts_id, pump, end_local, pts_transaction)
) STRICT;

CREATE INDEX sales_pending_by_pump ON sales (pump, id) WHERE delivery_state = 'pending';
CREATE INDEX sales_pending_release ON sales (pts_id, address) WHERE release_state = 'pending';
