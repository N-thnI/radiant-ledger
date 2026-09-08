-- Radiant Multi Concept LLC — Ledger schema
-- One shipment = one voyage record. A shipment can carry one or more
-- cargo items (a vehicle, a pallet of goods, etc). Money is tracked as
-- line-item charges (what we billed) and payments (what we collected),
-- both scoped to a shipment, so revenue vs. pass-through cost stays visible.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,   -- scrypt hash, hex
  password_salt TEXT NOT NULL,   -- hex
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  phone         TEXT,
  email         TEXT,
  location      TEXT,              -- e.g. "Diaspora - Houston, TX" or "Lagos, Nigeria"
  id_verified   INTEGER NOT NULL DEFAULT 0,  -- 0/1, ID/passport on file
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS shipments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Nullable on purpose: a shipment doesn't require a saved Customer.
  -- customer_id is set only for a known/regular customer; a one-time
  -- shipper's name/phone live directly on the shipment instead
  -- (walk_in_name/walk_in_phone) and never touch the customers table
  -- unless someone explicitly promotes them to a saved customer.
  customer_id       INTEGER REFERENCES customers(id),
  walk_in_name      TEXT,
  walk_in_phone     TEXT,
  shipment_type     TEXT NOT NULL CHECK (shipment_type IN ('vehicle','cargo','mixed')),
  status            TEXT NOT NULL DEFAULT 'booked' CHECK (status IN (
                        'booked','picked_up','departed','in_transit',
                        'arrived','customs','cleared','delivered','cancelled'
                      )),
  origin_port       TEXT NOT NULL DEFAULT 'Newark, NJ',
  destination_port  TEXT,          -- e.g. Apapa, Tin Can
  carrier_vessel    TEXT,
  booked_date       TEXT,
  pickup_date       TEXT,
  departed_date     TEXT,
  arrived_date      TEXT,
  customs_start_date TEXT,
  cleared_date      TEXT,
  delivered_date    TEXT,
  notes             TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (customer_id IS NOT NULL OR walk_in_name IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS status_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id   INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,
  changed_at    TEXT NOT NULL DEFAULT (datetime('now')),
  changed_by    TEXT,
  notes         TEXT
);

CREATE TABLE IF NOT EXISTS cargo_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id   INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  item_type     TEXT NOT NULL CHECK (item_type IN ('vehicle','cargo')),
  -- vehicle fields
  make          TEXT,
  model         TEXT,
  year          INTEGER,
  vin           TEXT,
  condition     TEXT,
  -- cargo fields
  description   TEXT,
  weight_lbs    REAL,
  dimensions    TEXT,
  notes         TEXT
);

-- Every billable/payable line tied to a shipment. is_pass_through marks
-- money that flows through to Nigerian customs/govt and is NOT revenue
-- (customs duty, VAT). Everything else (freight_fee, clearance_fee,
-- local_delivery markup) is Radiant revenue.
CREATE TABLE IF NOT EXISTS charges (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id     INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  category        TEXT NOT NULL CHECK (category IN (
                      'freight_fee','clearance_fee','local_delivery',
                      'customs_duty','vat','other'
                    )),
  is_pass_through INTEGER NOT NULL DEFAULT 0, -- 0/1
  quoted_amount   REAL NOT NULL DEFAULT 0,
  actual_amount   REAL,                       -- filled in once known; falls back to quoted
  currency        TEXT NOT NULL DEFAULT 'USD',
  notes           TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id   INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  amount        REAL NOT NULL,
  method        TEXT,             -- wire, cash, zelle, bank deposit...
  paid_date     TEXT NOT NULL DEFAULT (datetime('now')),
  reference     TEXT,
  notes         TEXT
);

CREATE INDEX IF NOT EXISTS idx_shipments_customer ON shipments(customer_id);
CREATE INDEX IF NOT EXISTS idx_shipments_status ON shipments(status);
CREATE INDEX IF NOT EXISTS idx_cargo_shipment ON cargo_items(shipment_id);
CREATE INDEX IF NOT EXISTS idx_charges_shipment ON charges(shipment_id);
CREATE INDEX IF NOT EXISTS idx_payments_shipment ON payments(shipment_id);
