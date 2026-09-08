const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { execFileSync } = require('child_process');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { DatabaseSync } = require('node:sqlite');

// DATA_DIR holds the live db, its backups, and (locally) the TLS cert —
// everything that must survive a redeploy. Defaults to the local db/
// folder for LAN use; on Fly.io this points at the mounted volume so data
// isn't wiped every time the app is redeployed.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'db');
const DB_PATH = path.join(DATA_DIR, 'radiant.db');
const SCHEMA_PATH = path.join(__dirname, '..', 'db', 'schema.sql');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);

// One-time migration for databases created before shipments could stand
// without a saved customer: customer_id was NOT NULL, and there was no
// place to put a one-time shipper's name. SQLite can't drop a NOT NULL
// constraint with ALTER TABLE, so this rebuilds the table when an old
// schema is detected — a no-op on a fresh database (schema.sql below
// already creates the new shape directly) and a no-op once already run.
function migrateShipmentsForWalkIns() {
  const cols = db.prepare("PRAGMA table_info(shipments)").all();
  if (cols.length === 0) return; // fresh database — schema.sql creates the new shape directly
  if (cols.some(c => c.name === 'walk_in_name')) return; // already migrated

  console.log('Migrating shipments table to allow walk-in (non-customer) shipments...');
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE shipments_new (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id       INTEGER REFERENCES customers(id),
        walk_in_name      TEXT,
        walk_in_phone     TEXT,
        shipment_type     TEXT NOT NULL CHECK (shipment_type IN ('vehicle','cargo','mixed')),
        status            TEXT NOT NULL DEFAULT 'booked' CHECK (status IN (
                              'booked','picked_up','departed','in_transit',
                              'arrived','customs','cleared','delivered','cancelled'
                            )),
        origin_port       TEXT NOT NULL DEFAULT 'Newark, NJ',
        destination_port  TEXT,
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
    `);
    const oldCols = cols.map(c => c.name).join(', ');
    db.exec(`INSERT INTO shipments_new (${oldCols}) SELECT ${oldCols} FROM shipments;`);
    db.exec('DROP TABLE shipments;');
    db.exec('ALTER TABLE shipments_new RENAME TO shipments;');
    db.exec('COMMIT');
    console.log('Migration complete.');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}
migrateShipmentsForWalkIns();

db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
// WAL lets one writer and multiple readers work concurrently instead of
// locking the whole file — matters once more than one person is hitting
// this same server/database at once.
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

// Fly.io (and most PaaS hosts) terminate real HTTPS at their edge and
// forward plain HTTP internally — so on Fly we skip generating our own
// cert and just listen on HTTP, but still mark cookies Secure since the
// browser only ever sees HTTPS. Locally (LAN), we still self-sign since
// there's no edge proxy providing that for us.
const ON_FLY = !!process.env.FLY_APP_NAME;

// Set for real once we know the actual external scheme (see bottom of
// file) — a Secure cookie is silently dropped by browsers over plain
// HTTP, so this must track reality, not just intent.
let USE_HTTPS = false;

// ---------- Auth ----------
// Session-cookie auth backed by the users/sessions tables. Passwords are
// scrypt-hashed (built into Node, no extra dependency). Sessions are rows,
// not stateless tokens, so logging out or removing a user actually revokes
// access immediately instead of waiting for a token to expire.

const SESSION_DAYS = 30;

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}
function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expiresAt);
  return { token, expiresAt };
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return cookies;
}

function sessionCookieHeader(token, maxAgeSeconds) {
  const secure = USE_HTTPS ? '; Secure' : '';
  return `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

function getSessionUser(req) {
  const token = parseCookies(req).session;
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.id, u.username, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token = ?`
  ).get(token);
  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { id: row.id, username: row.username, token };
}

function requireAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  req.user = user;
  next();
}

// Bootstrap: first run with no users gets one admin account with a random
// password, so there's always a way in without shipping a hardcoded
// default credential. Add the real 2-3 users from inside the app afterward.
function bootstrapAdmin() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return;
  // Generate extra bytes before stripping +/=/ so the result is reliably
  // 16 characters even after ambiguous ones are removed — the previous
  // version could silently come out shorter (stripping chars post-hoc
  // from a fixed-size input), producing an 11-char password with no
  // indication anything was off.
  const password = crypto.randomBytes(24).toString('base64').replace(/[+/=]/g, '').slice(0, 16);
  const { hash, salt } = hashPassword(password);
  db.prepare('INSERT INTO users (username, password_hash, password_salt) VALUES (?, ?, ?)').run('admin', hash, salt);
  const notice = [
    '',
    '='.repeat(60),
    'First run — created admin account:',
    '  username: admin',
    `  password: ${password}`,
    'Log in, then add real accounts for your team and consider',
    'changing this password.',
    '='.repeat(60),
    ''
  ].join('\n');
  console.log(notice);
  fs.writeFileSync(path.join(DATA_DIR, 'INITIAL_LOGIN.txt'), notice);
}
bootstrapAdmin();

setInterval(() => {
  db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
}, 60 * 60 * 1000);

const STATUS_ORDER = [
  'booked', 'picked_up', 'departed', 'in_transit',
  'arrived', 'customs', 'cleared', 'delivered'
];

// One bad request shouldn't take the server down for the other users
// sharing it — log and keep running instead of letting Node exit.
process.on('uncaughtException', err => console.error('Uncaught exception:', err));
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));

const app = express();
// Fly's edge proxies every request and sets X-Forwarded-For — without
// this, Express (and express-rate-limit, which reads req.ip) can't tell
// real visitor IPs apart from Fly's internal proxy, and express-rate-limit
// refuses to run at all rather than silently mis-key by IP. Not needed
// locally, where there's no proxy in front of us.
if (ON_FLY) app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Brute-force guard on login specifically (tight limit), plus a looser
// general limit on the rest of the API as basic abuse protection.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again in a few minutes.' }
});
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Slow down.' }
});
app.use('/api', apiLimiter);

app.post('/api/login', loginLimiter, (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'username and password are required' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  const { token } = createSession(user.id);
  res.setHeader('Set-Cookie', sessionCookieHeader(token, SESSION_DAYS * 24 * 60 * 60));
  res.json({ username: user.username });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req).session;
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', sessionCookieHeader('', 0));
  res.status(204).end();
});

app.get('/api/session', (req, res) => {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  res.json({ username: user.username });
});

// Everything else under /api, and the printable receipt, requires login.
app.use('/api', requireAuth);
app.use('/receipts', requireAuth);

app.get('/api/users', (req, res) => {
  res.json(db.prepare('SELECT id, username, created_at FROM users ORDER BY username').all());
});

app.post('/api/users', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'username and password are required' });
  if (!/^[a-zA-Z0-9_. -]{2,40}$/.test(username)) return res.status(400).json({ error: 'username may only contain letters, numbers, spaces, and _ . -' });
  if (password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) return res.status(409).json({ error: 'username already exists' });
  const { hash, salt } = hashPassword(password);
  const info = db.prepare('INSERT INTO users (username, password_hash, password_salt) VALUES (?, ?, ?)').run(username, hash, salt);
  res.status(201).json({ id: info.lastInsertRowid, username });
});

app.delete('/api/users/:id', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count <= 1) return res.status(409).json({ error: 'Cannot delete the last remaining account' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'not found' });
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

app.post('/api/users/:id/password', (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'not found' });
  const { hash, salt } = hashPassword(password);
  db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, req.params.id);
  res.status(204).end();
});

function chargeAmount(c) {
  return c.actual_amount != null ? c.actual_amount : c.quoted_amount;
}

// Every field below (customer names, notes, destinations, cargo
// descriptions, ...) is free text a user typed in. Without escaping,
// a name like <script>...</script> renders and executes verbatim in this
// server-rendered receipt page — a real stored XSS, not a theoretical one.
function escapeHtml(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shipmentFinancials(shipmentId) {
  const charges = db.prepare('SELECT * FROM charges WHERE shipment_id = ?').all(shipmentId);
  const payments = db.prepare('SELECT * FROM payments WHERE shipment_id = ?').all(shipmentId);
  const billed = charges.reduce((s, c) => s + chargeAmount(c), 0);
  const revenue = charges.filter(c => !c.is_pass_through).reduce((s, c) => s + chargeAmount(c), 0);
  const passThrough = charges.filter(c => c.is_pass_through).reduce((s, c) => s + chargeAmount(c), 0);
  const collected = payments.reduce((s, p) => s + p.amount, 0);
  return {
    charges, payments,
    billed, revenue, passThrough, collected,
    outstanding: billed - collected
  };
}

// ---------- Customers ----------

app.get('/api/customers', (req, res) => {
  const customers = db.prepare('SELECT * FROM customers ORDER BY name').all();
  const withStats = customers.map(c => {
    const shipments = db.prepare('SELECT id FROM shipments WHERE customer_id = ?').all(c.id);
    let totalBilled = 0, totalCollected = 0;
    for (const s of shipments) {
      const f = shipmentFinancials(s.id);
      totalBilled += f.billed;
      totalCollected += f.collected;
    }
    return {
      ...c,
      shipment_count: shipments.length,
      total_billed: totalBilled,
      total_collected: totalCollected,
      outstanding: totalBilled - totalCollected
    };
  });
  res.json(withStats);
});

app.post('/api/customers', (req, res) => {
  const { name, phone, email, location, id_verified, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const info = db.prepare(
    `INSERT INTO customers (name, phone, email, location, id_verified, notes)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(name, phone || null, email || null, location || null, id_verified ? 1 : 0, notes || null);
  res.status(201).json(db.prepare('SELECT * FROM customers WHERE id = ?').get(info.lastInsertRowid));
});

app.get('/api/customers/:id', (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.status(404).json({ error: 'not found' });
  const shipments = db.prepare('SELECT * FROM shipments WHERE customer_id = ? ORDER BY created_at DESC').all(req.params.id);
  const shipmentsWithFinancials = shipments.map(s => ({ ...s, financials: shipmentFinancials(s.id) }));
  res.json({ ...customer, shipments: shipmentsWithFinancials });
});

app.put('/api/customers/:id', (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.status(404).json({ error: 'not found' });
  const fields = ['name', 'phone', 'email', 'location', 'notes'];
  const updates = {};
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f] || null;
  if (req.body.id_verified !== undefined) updates.id_verified = req.body.id_verified ? 1 : 0;
  if (updates.name === null) return res.status(400).json({ error: 'name is required' });
  const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  if (setClause) {
    db.prepare(`UPDATE customers SET ${setClause} WHERE id = ?`).run(...Object.values(updates), req.params.id);
  }
  res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id));
});

app.delete('/api/customers/:id', (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.status(404).json({ error: 'not found' });
  const shipmentCount = db.prepare('SELECT COUNT(*) AS n FROM shipments WHERE customer_id = ?').get(req.params.id).n;
  if (shipmentCount > 0) {
    return res.status(409).json({ error: `Cannot delete: this customer has ${shipmentCount} shipment(s) on record. Delete those first.` });
  }
  db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Shipments ----------

// A shipment's display name/phone come from its saved customer when
// linked, or its own walk_in_name/walk_in_phone otherwise — this SELECT
// fragment (and its LEFT JOIN) is reused everywhere a shipment needs to
// show "who" without caring whether that's a saved customer or not.
const SHIPMENT_SELECT = `
  SELECT s.*,
         COALESCE(c.name, s.walk_in_name) AS customer_name,
         COALESCE(c.phone, s.walk_in_phone) AS customer_phone,
         c.email AS customer_email,
         (s.customer_id IS NOT NULL) AS is_saved_customer
  FROM shipments s
  LEFT JOIN customers c ON c.id = s.customer_id
`;

app.get('/api/shipments', (req, res) => {
  const { status, customer_id } = req.query;
  let sql = SHIPMENT_SELECT + ' WHERE 1=1';
  const params = [];
  if (status) { sql += ' AND s.status = ?'; params.push(status); }
  if (customer_id) { sql += ' AND s.customer_id = ?'; params.push(customer_id); }
  sql += ' ORDER BY s.created_at DESC';
  const shipments = db.prepare(sql).all(...params);
  const result = shipments.map(s => ({ ...s, financials: shipmentFinancials(s.id) }));
  res.json(result);
});

app.post('/api/shipments', (req, res) => {
  const { customer_id, walk_in_name, walk_in_phone, shipment_type, destination_port, carrier_vessel, booked_date, notes } = req.body;
  if (!shipment_type) return res.status(400).json({ error: 'shipment_type is required' });
  if (!customer_id && !walk_in_name) {
    return res.status(400).json({ error: 'Either customer_id (a saved customer) or walk_in_name is required' });
  }
  const info = db.prepare(
    `INSERT INTO shipments (customer_id, walk_in_name, walk_in_phone, shipment_type, destination_port, carrier_vessel, booked_date, notes)
     VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?)`
  ).run(customer_id || null, customer_id ? null : (walk_in_name || null), customer_id ? null : (walk_in_phone || null),
        shipment_type, destination_port || null, carrier_vessel || null, booked_date || null, notes || null);
  const shipmentId = info.lastInsertRowid;
  db.prepare(`INSERT INTO status_history (shipment_id, status, notes) VALUES (?, 'booked', 'Shipment created')`).run(shipmentId);
  res.status(201).json(db.prepare(SHIPMENT_SELECT + ' WHERE s.id = ?').get(shipmentId));
});

app.get('/api/shipments/:id', (req, res) => {
  const shipment = db.prepare(SHIPMENT_SELECT + ' WHERE s.id = ?').get(req.params.id);
  if (!shipment) return res.status(404).json({ error: 'not found' });
  const items = db.prepare('SELECT * FROM cargo_items WHERE shipment_id = ?').all(req.params.id);
  const history = db.prepare('SELECT * FROM status_history WHERE shipment_id = ? ORDER BY changed_at').all(req.params.id);
  const financials = shipmentFinancials(req.params.id);
  res.json({ ...shipment, items, history, financials });
});

// Turn a walk-in shipper into a saved Customer — the explicit "this
// person is a regular now" action. Creates the customer record from
// whatever name/phone are already on the shipment, links this shipment
// to it, and clears the walk-in fields (now redundant).
app.post('/api/shipments/:id/promote-customer', (req, res) => {
  const shipment = db.prepare('SELECT * FROM shipments WHERE id = ?').get(req.params.id);
  if (!shipment) return res.status(404).json({ error: 'not found' });
  if (shipment.customer_id) return res.status(400).json({ error: 'Already linked to a saved customer' });
  if (!shipment.walk_in_name) return res.status(400).json({ error: 'No walk-in name on this shipment to promote' });

  const info = db.prepare(
    'INSERT INTO customers (name, phone) VALUES (?, ?)'
  ).run(shipment.walk_in_name, shipment.walk_in_phone || null);
  db.prepare('UPDATE shipments SET customer_id = ?, walk_in_name = NULL, walk_in_phone = NULL WHERE id = ?')
    .run(info.lastInsertRowid, req.params.id);
  res.json(db.prepare(SHIPMENT_SELECT + ' WHERE s.id = ?').get(req.params.id));
});

app.delete('/api/shipments/:id', (req, res) => {
  const shipment = db.prepare('SELECT * FROM shipments WHERE id = ?').get(req.params.id);
  if (!shipment) return res.status(404).json({ error: 'not found' });
  db.prepare('DELETE FROM shipments WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

const STATUS_DATE_FIELD = {
  booked: 'booked_date',
  picked_up: 'pickup_date',
  departed: 'departed_date',
  arrived: 'arrived_date',
  customs: 'customs_start_date',
  cleared: 'cleared_date',
  delivered: 'delivered_date'
};

app.patch('/api/shipments/:id/status', (req, res) => {
  const { status, changed_by, notes } = req.body;
  if (!STATUS_ORDER.includes(status) && status !== 'cancelled') {
    return res.status(400).json({ error: 'invalid status' });
  }
  const shipment = db.prepare('SELECT * FROM shipments WHERE id = ?').get(req.params.id);
  if (!shipment) return res.status(404).json({ error: 'not found' });

  const dateField = STATUS_DATE_FIELD[status];
  db.exec('BEGIN');
  try {
    if (dateField) {
      db.prepare(`UPDATE shipments SET status = ?, ${dateField} = COALESCE(${dateField}, datetime('now')), updated_at = datetime('now') WHERE id = ?`)
        .run(status, req.params.id);
    } else {
      db.prepare(`UPDATE shipments SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, req.params.id);
    }
    db.prepare('INSERT INTO status_history (shipment_id, status, changed_by, notes) VALUES (?, ?, ?, ?)')
      .run(req.params.id, status, changed_by || null, notes || null);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json(db.prepare('SELECT * FROM shipments WHERE id = ?').get(req.params.id));
});

app.put('/api/shipments/:id', (req, res) => {
  const fields = ['shipment_type', 'destination_port', 'carrier_vessel', 'notes', 'booked_date', 'walk_in_name', 'walk_in_phone'];
  const shipment = db.prepare('SELECT * FROM shipments WHERE id = ?').get(req.params.id);
  if (!shipment) return res.status(404).json({ error: 'not found' });
  const updates = {};
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f];
  const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  if (setClause) {
    db.prepare(`UPDATE shipments SET ${setClause}, updated_at = datetime('now') WHERE id = ?`)
      .run(...Object.values(updates), req.params.id);
  }
  res.json(db.prepare(SHIPMENT_SELECT + ' WHERE s.id = ?').get(req.params.id));
});

// ---------- Cargo items ----------

app.post('/api/shipments/:id/items', (req, res) => {
  const { item_type, make, model, year, vin, condition, description, weight_lbs, dimensions, notes } = req.body;
  if (!item_type) return res.status(400).json({ error: 'item_type is required' });
  const info = db.prepare(
    `INSERT INTO cargo_items (shipment_id, item_type, make, model, year, vin, condition, description, weight_lbs, dimensions, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.params.id, item_type, make || null, model || null, year || null, vin || null,
        condition || null, description || null, weight_lbs || null, dimensions || null, notes || null);
  res.status(201).json(db.prepare('SELECT * FROM cargo_items WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/items/:id', (req, res) => {
  const item = db.prepare('SELECT * FROM cargo_items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'not found' });
  const fields = ['item_type', 'make', 'model', 'year', 'vin', 'condition', 'description', 'weight_lbs', 'dimensions', 'notes'];
  const updates = {};
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f] === '' ? null : req.body[f];
  const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  if (setClause) {
    db.prepare(`UPDATE cargo_items SET ${setClause} WHERE id = ?`).run(...Object.values(updates), req.params.id);
  }
  res.json(db.prepare('SELECT * FROM cargo_items WHERE id = ?').get(req.params.id));
});

app.delete('/api/items/:id', (req, res) => {
  db.prepare('DELETE FROM cargo_items WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Charges ----------

const PASS_THROUGH_CATEGORIES = new Set(['customs_duty', 'vat']);

app.post('/api/shipments/:id/charges', (req, res) => {
  const { category, quoted_amount, actual_amount, currency, notes } = req.body;
  if (!category || quoted_amount == null) {
    return res.status(400).json({ error: 'category and quoted_amount are required' });
  }
  const isPassThrough = PASS_THROUGH_CATEGORIES.has(category) ? 1 : 0;
  const info = db.prepare(
    `INSERT INTO charges (shipment_id, category, is_pass_through, quoted_amount, actual_amount, currency, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(req.params.id, category, isPassThrough, quoted_amount, actual_amount != null ? actual_amount : null,
        currency || 'USD', notes || null);
  res.status(201).json(db.prepare('SELECT * FROM charges WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/charges/:id', (req, res) => {
  const charge = db.prepare('SELECT * FROM charges WHERE id = ?').get(req.params.id);
  if (!charge) return res.status(404).json({ error: 'not found' });
  const fields = ['category', 'quoted_amount', 'actual_amount', 'currency', 'notes'];
  const updates = {};
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f] === '' ? null : req.body[f];
  if (updates.category) updates.is_pass_through = PASS_THROUGH_CATEGORIES.has(updates.category) ? 1 : 0;
  const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  if (setClause) {
    db.prepare(`UPDATE charges SET ${setClause} WHERE id = ?`).run(...Object.values(updates), req.params.id);
  }
  res.json(db.prepare('SELECT * FROM charges WHERE id = ?').get(req.params.id));
});

app.delete('/api/charges/:id', (req, res) => {
  db.prepare('DELETE FROM charges WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Payments ----------

app.post('/api/shipments/:id/payments', (req, res) => {
  const { amount, method, paid_date, reference, notes } = req.body;
  if (amount == null) return res.status(400).json({ error: 'amount is required' });
  const info = db.prepare(
    `INSERT INTO payments (shipment_id, amount, method, paid_date, reference, notes)
     VALUES (?, ?, ?, COALESCE(?, datetime('now')), ?, ?)`
  ).run(req.params.id, amount, method || null, paid_date || null, reference || null, notes || null);
  res.status(201).json(db.prepare('SELECT * FROM payments WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/payments/:id', (req, res) => {
  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id);
  if (!payment) return res.status(404).json({ error: 'not found' });
  const fields = ['amount', 'method', 'paid_date', 'reference', 'notes'];
  const updates = {};
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f] === '' ? null : req.body[f];
  const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  if (setClause) {
    db.prepare(`UPDATE payments SET ${setClause} WHERE id = ?`).run(...Object.values(updates), req.params.id);
  }
  res.json(db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id));
});

app.delete('/api/payments/:id', (req, res) => {
  db.prepare('DELETE FROM payments WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Ledger (inflow / outflow) ----------
// Inflow = payments collected from customers. Outflow = pass-through
// charges (customs duty, VAT) — money that flows out to the Nigerian
// government on the customer's behalf, using actual_amount where known.

function buildLedgerEntries({ from, to } = {}) {
  const payments = db.prepare(
    `SELECT p.*, s.customer_id, COALESCE(c.name, s.walk_in_name) AS customer_name
     FROM payments p
     JOIN shipments s ON s.id = p.shipment_id
     LEFT JOIN customers c ON c.id = s.customer_id`
  ).all();
  const outflowCharges = db.prepare(
    `SELECT ch.*, s.customer_id, COALESCE(c.name, s.walk_in_name) AS customer_name
     FROM charges ch
     JOIN shipments s ON s.id = ch.shipment_id
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE ch.is_pass_through = 1`
  ).all();

  const inflow = payments.map(p => ({
    type: 'inflow',
    date: p.paid_date,
    amount: p.amount,
    shipment_id: p.shipment_id,
    customer_name: p.customer_name,
    detail: [p.method, p.reference].filter(Boolean).join(' · ') || 'payment'
  }));
  const outflow = outflowCharges.map(c => ({
    type: 'outflow',
    date: c.created_at,
    amount: chargeAmount(c),
    shipment_id: c.shipment_id,
    customer_name: c.customer_name,
    detail: c.category.replace('_', ' ')
  }));

  let entries = [...inflow, ...outflow];
  if (from) entries = entries.filter(e => e.date >= from);
  if (to) entries = entries.filter(e => e.date <= to + ' 23:59:59');
  entries.sort((a, b) => new Date(b.date) - new Date(a.date));
  return entries;
}

app.get('/api/ledger', (req, res) => {
  const entries = buildLedgerEntries(req.query);
  const totalInflow = entries.filter(e => e.type === 'inflow').reduce((s, x) => s + x.amount, 0);
  const totalOutflow = entries.filter(e => e.type === 'outflow').reduce((s, x) => s + x.amount, 0);
  res.json({ entries, totalInflow, totalOutflow, net: totalInflow - totalOutflow });
});

// ---------- Dashboard ----------

app.get('/api/dashboard', (req, res) => {
  const pipeline = {};
  for (const status of [...STATUS_ORDER, 'cancelled']) {
    pipeline[status] = db.prepare('SELECT COUNT(*) AS n FROM shipments WHERE status = ?').get(status).n;
  }
  const allShipments = db.prepare('SELECT id FROM shipments').all();
  let revenue = 0, passThrough = 0, collected = 0, outstanding = 0;
  for (const s of allShipments) {
    const f = shipmentFinancials(s.id);
    revenue += f.revenue;
    passThrough += f.passThrough;
    collected += f.collected;
    outstanding += f.outstanding;
  }
  const customerCount = db.prepare('SELECT COUNT(*) AS n FROM customers').get().n;
  res.json({ pipeline, revenue, passThrough, collected, outstanding, customerCount, shipmentCount: allShipments.length });
});

// ---------- CSV export ----------

function csvEscape(v) {
  if (v == null) return '';
  let s = String(v);
  // A cell starting with =, +, -, @, tab or CR is interpreted as a formula
  // by Excel/Sheets when the CSV is opened — a customer name of
  // =cmd|'/c calc'!A1 would otherwise run as a formula/DDE command on
  // whoever opens the export. Prefixing with a tab neutralizes it while
  // keeping the visible text unchanged.
  if (/^[=+\-@\t\r]/.test(s)) s = '\t' + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows, columns) {
  const header = columns.map(c => csvEscape(c.label)).join(',');
  const lines = rows.map(r => columns.map(c => csvEscape(c.value(r))).join(','));
  return [header, ...lines].join('\r\n');
}
function sendCsv(res, filename, csv) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}

app.get('/api/export/customers.csv', (req, res) => {
  const customers = db.prepare('SELECT * FROM customers ORDER BY name').all().map(c => {
    const shipments = db.prepare('SELECT id FROM shipments WHERE customer_id = ?').all(c.id);
    let totalBilled = 0, totalCollected = 0;
    for (const s of shipments) {
      const f = shipmentFinancials(s.id);
      totalBilled += f.billed;
      totalCollected += f.collected;
    }
    return { ...c, shipment_count: shipments.length, total_billed: totalBilled, total_collected: totalCollected, outstanding: totalBilled - totalCollected };
  });
  const csv = toCsv(customers, [
    { label: 'ID', value: r => r.id },
    { label: 'Name', value: r => r.name },
    { label: 'Phone', value: r => r.phone },
    { label: 'Email', value: r => r.email },
    { label: 'Location', value: r => r.location },
    { label: 'ID Verified', value: r => r.id_verified ? 'Yes' : 'No' },
    { label: 'Shipments', value: r => r.shipment_count },
    { label: 'Total Billed', value: r => r.total_billed.toFixed(2) },
    { label: 'Total Collected', value: r => r.total_collected.toFixed(2) },
    { label: 'Outstanding', value: r => r.outstanding.toFixed(2) },
    { label: 'Created', value: r => r.created_at }
  ]);
  sendCsv(res, 'customers.csv', csv);
});

app.get('/api/export/shipments.csv', (req, res) => {
  const shipments = db.prepare(SHIPMENT_SELECT + ' ORDER BY s.created_at DESC')
    .all().map(s => ({ ...s, financials: shipmentFinancials(s.id) }));
  const csv = toCsv(shipments, [
    { label: 'ID', value: r => r.id },
    { label: 'Customer', value: r => r.customer_name },
    { label: 'Saved Customer', value: r => r.is_saved_customer ? 'Yes' : 'No' },
    { label: 'Type', value: r => r.shipment_type },
    { label: 'Status', value: r => r.status },
    { label: 'Origin', value: r => r.origin_port },
    { label: 'Destination', value: r => r.destination_port },
    { label: 'Carrier/Vessel', value: r => r.carrier_vessel },
    { label: 'Booked Date', value: r => r.booked_date },
    { label: 'Delivered Date', value: r => r.delivered_date },
    { label: 'Revenue', value: r => r.financials.revenue.toFixed(2) },
    { label: 'Pass-through', value: r => r.financials.passThrough.toFixed(2) },
    { label: 'Collected', value: r => r.financials.collected.toFixed(2) },
    { label: 'Outstanding', value: r => r.financials.outstanding.toFixed(2) }
  ]);
  sendCsv(res, 'shipments.csv', csv);
});

app.get('/api/export/ledger.csv', (req, res) => {
  const entries = buildLedgerEntries(req.query);
  const csv = toCsv(entries, [
    { label: 'Date', value: r => r.date },
    { label: 'Type', value: r => r.type },
    { label: 'Customer', value: r => r.customer_name },
    { label: 'Shipment', value: r => r.shipment_id },
    { label: 'Detail', value: r => r.detail },
    { label: 'Amount', value: r => r.amount.toFixed(2) }
  ]);
  sendCsv(res, 'ledger.csv', csv);
});

// ---------- Backups ----------
// Local, automatic, no setup required. Copies the live db file (after
// flushing WAL so nothing recent is missed) into db/backups on startup and
// every 6 hours, keeping the most recent 30 snapshots. This protects
// against local corruption/accidental deletion — it does NOT protect
// against this machine itself being lost, stolen, or destroyed, since the
// backups live on the same disk. Copying db/backups off-machine
// (OneDrive/Google Drive/USB) periodically is still worth doing.

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const MAX_BACKUPS = 30;

function backupNow() {
  try {
    db.exec('PRAGMA wal_checkpoint(FULL)');
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(BACKUP_DIR, `radiant-${stamp}.db`);
    fs.copyFileSync(DB_PATH, dest);
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('radiant-') && f.endsWith('.db')).sort();
    while (files.length > MAX_BACKUPS) {
      fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    }
    console.log('Backup saved:', dest);
    return dest;
  } catch (err) {
    console.error('Backup failed:', err);
    return null;
  }
}

app.post('/api/backup', (req, res) => {
  const dest = backupNow();
  if (!dest) return res.status(500).json({ error: 'Backup failed — see server log' });
  res.json({ file: path.basename(dest), at: new Date().toISOString() });
});

app.get('/api/backups', (req, res) => {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith('radiant-') && f.endsWith('.db'))
    .map(f => {
      const stat = fs.statSync(path.join(BACKUP_DIR, f));
      return { file: f, size: stat.size, modified: stat.mtime };
    })
    .sort((a, b) => b.modified - a.modified);
  res.json(files);
});

// ---------- Printable receipt ----------

app.get('/receipts/:id', (req, res) => {
  const shipment = db.prepare(SHIPMENT_SELECT + ' WHERE s.id = ?').get(req.params.id);
  if (!shipment) return res.status(404).send('Shipment not found');
  const items = db.prepare('SELECT * FROM cargo_items WHERE shipment_id = ?').all(req.params.id);
  const f = shipmentFinancials(req.params.id);

  const itemRows = items.map(i => `
    <tr>
      <td>${escapeHtml(i.item_type)}</td>
      <td>${i.item_type === 'vehicle'
        ? escapeHtml([i.year, i.make, i.model].filter(Boolean).join(' ')) + (i.vin ? ` (VIN ${escapeHtml(i.vin)})` : '')
        : escapeHtml(i.description || '') + (i.weight_lbs ? ` — ${escapeHtml(i.weight_lbs)} lbs` : '')}</td>
    </tr>`).join('') || '<tr><td colspan="2">No items recorded</td></tr>';

  const chargeRows = f.charges.map(c => `
    <tr><td>${escapeHtml(c.category.replace('_', ' '))}</td><td style="text-align:right">$${chargeAmount(c).toFixed(2)}</td></tr>
  `).join('') || '<tr><td colspan="2">No charges recorded</td></tr>';

  const paymentRows = f.payments.map(p => `
    <tr><td>${fmtDateServer(p.paid_date)} — ${escapeHtml(p.method || 'payment')}${p.reference ? ' (' + escapeHtml(p.reference) + ')' : ''}</td><td style="text-align:right">$${p.amount.toFixed(2)}</td></tr>
  `).join('') || '<tr><td colspan="2">No payments recorded</td></tr>';

  res.send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Receipt — Shipment #${shipment.id}</title>
<style>
  body { font-family: Consolas, "Courier New", monospace; color: #10262a; max-width: 640px; margin: 30px auto; padding: 0 16px; }
  h1 { font-size: 18px; border-bottom: 2px solid #1f5f6b; padding-bottom: 8px; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0 20px; }
  td, th { padding: 4px 6px; border-bottom: 1px solid #ccc; font-size: 13px; }
  .section { font-weight: 700; text-transform: uppercase; font-size: 12px; color: #1f5f6b; margin-top: 18px; }
  .total-row td { font-weight: 700; border-top: 2px solid #1f5f6b; }
  .no-print { margin-top: 24px; }
  @media print { .no-print { display: none; } }
</style></head>
<body>
  <h1>Radiant Multi Concept LLC — Shipment Receipt</h1>
  <div>Shipment #${shipment.id} · ${fmtDateServer(shipment.created_at)}</div>
  <div class="section">Customer</div>
  <div>${escapeHtml(shipment.customer_name)}${shipment.customer_phone ? ' · ' + escapeHtml(shipment.customer_phone) : ''}${shipment.customer_email ? ' · ' + escapeHtml(shipment.customer_email) : ''}</div>
  <div class="section">Route</div>
  <div>${escapeHtml(shipment.origin_port)} → ${escapeHtml(shipment.destination_port || 'TBD')} ${shipment.carrier_vessel ? '(' + escapeHtml(shipment.carrier_vessel) + ')' : ''}</div>
  <div>Status: ${escapeHtml(shipment.status.replace('_', ' '))}</div>
  <div class="section">Cargo</div>
  <table><tbody>${itemRows}</tbody></table>
  <div class="section">Charges</div>
  <table><tbody>${chargeRows}
    <tr class="total-row"><td>Total billed</td><td style="text-align:right">$${f.billed.toFixed(2)}</td></tr>
  </tbody></table>
  <div class="section">Payments</div>
  <table><tbody>${paymentRows}
    <tr class="total-row"><td>Balance due</td><td style="text-align:right">$${f.outstanding.toFixed(2)}</td></tr>
  </tbody></table>
  <div class="no-print"><button onclick="window.print()">Print</button></div>
</body></html>`);
});

function fmtDateServer(s) {
  if (!s) return '—';
  return String(s).split(' ')[0].split('T')[0];
}

// ---------- Errors ----------
// Every route above runs a synchronous db call; Express 4 routes a thrown
// error here automatically. Keeps responses uniform JSON across every
// client instead of a stack trace, and keeps one bad request (e.g. a
// customer_id that doesn't exist, tripping the FK constraint) from taking
// the server down for everyone else on the network.
app.use((err, req, res, next) => {
  console.error(err);
  const message = /FOREIGN KEY/.test(err.message) ? 'Referenced record does not exist' : 'Internal server error';
  res.status(500).json({ error: message });
});

function lanAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) addrs.push(net.address);
    }
  }
  return addrs;
}

// ---------- TLS ----------
// Session cookies carry real login credentials over the network — plain
// HTTP would let anyone else on the same WiFi read them. Self-signed
// because there's no public domain for a LAN tool; browsers show a
// one-time "not private" warning per device, click through it deliberately
// (Advanced -> Proceed) once you've confirmed you're hitting this machine.
// The cert is regenerated automatically if the LAN IP changes so it stays
// valid for whatever address people are actually connecting to.

const CERT_DIR = path.join(DATA_DIR, 'certs');
const KEY_PATH = path.join(CERT_DIR, 'server.key');
const CERT_PATH = path.join(CERT_DIR, 'server.crt');

function certCoversCurrentIps() {
  if (!fs.existsSync(CERT_PATH) || !fs.existsSync(KEY_PATH)) return false;
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(CERT_PATH));
    const san = cert.subjectAltName || '';
    return lanAddresses().every(ip => san.includes(`IP Address:${ip}`));
  } catch {
    return false;
  }
}

function generateSelfSignedCert() {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const sanList = ['DNS:localhost', 'IP:127.0.0.1', ...lanAddresses().map(ip => `IP:${ip}`)].join(',');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', KEY_PATH, '-out', CERT_PATH,
    '-days', '825',
    '-subj', '/CN=radiant-ledger',
    '-addext', `subjectAltName=${sanList}`
  ], { stdio: 'pipe' });
  console.log('Generated self-signed TLS certificate covering:', sanList);
}

if (!ON_FLY && !certCoversCurrentIps()) {
  try {
    generateSelfSignedCert();
  } catch (err) {
    console.error('Could not generate a TLS certificate (is OpenSSL installed?) — falling back to plain HTTP.', err.message);
  }
}

const PORT = process.env.PORT || 4173;
const httpsReady = !ON_FLY && fs.existsSync(KEY_PATH) && fs.existsSync(CERT_PATH);
// On Fly, external traffic is always HTTPS via their edge even though we
// listen on plain HTTP internally — cookies still need to be marked
// Secure to match what the browser actually sees.
USE_HTTPS = httpsReady || ON_FLY;
const scheme = httpsReady || ON_FLY ? 'https' : 'http';
const server = httpsReady
  ? https.createServer({ key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CERT_PATH) }, app)
  : app;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Radiant ledger running.`);
  if (ON_FLY) {
    console.log(`  Public URL: https://${process.env.FLY_APP_NAME}.fly.dev`);
  } else {
    console.log(`  On this machine: ${scheme}://localhost:${PORT}`);
    for (const addr of lanAddresses()) {
      console.log(`  On the network:  ${scheme}://${addr}:${PORT}`);
    }
    console.log('Everyone on the same network uses one of the "On the network" links above to share the same data.');
    if (httpsReady) console.log('First visit per device: the browser will warn the certificate is self-signed — click Advanced -> Proceed, this is expected for a LAN-only tool.');
  }
  backupNow();
  setInterval(backupNow, 6 * 60 * 60 * 1000);
});
