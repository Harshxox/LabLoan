import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const HOUR = 3_600_000;
const EARLY_PICKUP = 900_000;

export async function createStore({ url, secret, gatewayUrl, gatewayKey, filename }) {
  if (Boolean(url) !== Boolean(secret)) throw new Error('Supply both Supabase settings.');
  if (Boolean(gatewayUrl) !== Boolean(gatewayKey)) throw new Error('Supply both LabLoan gateway settings.');
  if (url && gatewayUrl) throw new Error('Choose either direct Supabase or the LabLoan gateway.');
  if (gatewayUrl && !/^https:\/\/[a-z0-9-]+\.supabase\.co\/functions\/v1\/labloan-gateway$/.test(gatewayUrl)) {
    throw new Error('Set the HTTPS URL of the LabLoan Supabase Edge Function.');
  }
  return url || gatewayUrl ? supabaseStore({ url, secret, gatewayUrl, gatewayKey }) : sqliteStore(filename);
}

async function sqliteStore(filename) {
  const { DatabaseSync } = await import('node:sqlite');
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, location TEXT NOT NULL,
      max_hours INTEGER NOT NULL CHECK (max_hours BETWEEN 1 AND 168),
      is_demo INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL REFERENCES items(id),
      borrower TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
      pickup_code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','checked_out','returned','cancelled')),
      created_at INTEGER NOT NULL, picked_up_at INTEGER, returned_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_checkout ON reservations(item_id) WHERE status = 'checked_out';
    CREATE INDEX IF NOT EXISTS by_item_window ON reservations(item_id, starts_at, ends_at);
    INSERT OR IGNORE INTO items (id, name, category, location, max_hours, is_demo) VALUES
      ('demo-multimeter','Digital multimeter','Electronics','Demo makerspace',4,1),
      ('demo-arduino','Arduino starter kit','Electronics','Demo makerspace',8,1),
      ('demo-breadboard','Breadboard kit','Electronics','Demo makerspace',8,1),
      ('demo-tripod','Camera tripod','Media','Demo equipment desk',4,1),
      ('demo-adapter','USB-C adapter','Accessories','Demo equipment desk',4,1);
  `);
  const busyWindow = `
    ((r.status IN ('reserved','checked_out') AND r.starts_at < ? AND r.ends_at > ?)
      OR (r.status = 'checked_out' AND r.ends_at <= ?))`;
  const inventory = db.prepare(`
    SELECT i.*, ? <= i.max_hours * ${HOUR} AND NOT EXISTS (
      SELECT 1 FROM reservations r WHERE r.item_id = i.id AND ${busyWindow}
    ) AS available FROM items i WHERE i.enabled ORDER BY i.category, i.name
  `);
  const blocked = db.prepare(`SELECT 1 FROM reservations r WHERE r.item_id = ? AND ${busyWindow} LIMIT 1`);
  const findItem = db.prepare('SELECT * FROM items WHERE id = ? AND enabled');
  const findRequest = db.prepare('SELECT * FROM reservations WHERE request_id = ?');
  const findReservation = db.prepare('SELECT * FROM reservations WHERE id = ?');
  const hasCheckout = db.prepare("SELECT 1 FROM reservations WHERE item_id = ? AND status = 'checked_out'");
  const dashboard = db.prepare('SELECT * FROM reservations ORDER BY starts_at DESC LIMIT 100');
  const add = db.prepare(`
    INSERT INTO reservations (id, request_id, item_id, borrower, starts_at, ends_at, pickup_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `);
  const checkout = db.prepare("UPDATE reservations SET status = 'checked_out', picked_up_at = ? WHERE id = ? RETURNING *");
  const returnItem = db.prepare("UPDATE reservations SET status = 'returned', returned_at = ? WHERE id = ? RETURNING *");
  const cancel = db.prepare("UPDATE reservations SET status = 'cancelled' WHERE id = ? RETURNING *");

  function transaction(task) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = task();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    inventory: (start, end) => inventory.all(end - start, end, start, Date.now()),
    dashboard: () => dashboard.all(),
    reserve: (tryBooking) => transaction(() => {
      const { id, requestId, itemId, borrower, start, end, pickupCode } = tryBooking;
      const existing = findRequest.get(requestId);
      if (existing) {
        return existing.item_id === itemId && existing.borrower === borrower &&
          existing.starts_at === start && existing.ends_at === end ? existing : { error: 'request_reused' };
      }
      const item = findItem.get(itemId);
      if (!item) return { error: 'item_missing' };
      const now = Date.now();
      if (start < now || end <= start || end - start > item.max_hours * HOUR) return { error: 'invalid_window' };
      if (blocked.get(itemId, end, start, now)) return { error: 'unavailable' };
      return add.get(id, requestId, itemId, borrower, start, end, pickupCode, now);
    }),
    transition: (id, action, code) => transaction(() => {
      const reservation = findReservation.get(id);
      if (!reservation) return { error: 'reservation_missing' };
      const now = Date.now();
      if (action === 'pickup') {
        if (reservation.pickup_code !== code) return { error: 'wrong_code' };
        if (reservation.status === 'checked_out') return reservation;
        if (reservation.status !== 'reserved') return { error: 'wrong_state' };
        if (now < reservation.starts_at - EARLY_PICKUP || now >= reservation.ends_at) return { error: 'pickup_window' };
        if (hasCheckout.get(reservation.item_id)) return { error: 'still_checked_out' };
        return checkout.get(now, id);
      }
      if (action === 'return') {
        if (reservation.status === 'returned') return reservation;
        return reservation.status === 'checked_out' ? returnItem.get(now, id) : { error: 'wrong_state' };
      }
      if (action === 'cancel') {
        if (reservation.status === 'cancelled') return reservation;
        return reservation.status === 'reserved' ? cancel.get(id) : { error: 'wrong_state' };
      }
      return { error: 'wrong_state' };
    }),
  };
}

function supabaseStore({ url, secret, gatewayUrl, gatewayKey }) {
  const base = url ? new URL('/rest/v1/', url) : null;
  async function request(path, body) {
    const headers = gatewayUrl ? { Authorization: `Bearer ${gatewayKey}` } : { apikey: secret };
    if (secret?.startsWith('eyJ')) headers.Authorization = `Bearer ${secret}`;
    const payload = gatewayUrl ? { path, body } : body;
    if (payload) headers['Content-Type'] = 'application/json';
    const response = await fetch(gatewayUrl || new URL(path, base), {
      method: payload ? 'POST' : 'GET', headers, body: payload && JSON.stringify(payload),
      signal: AbortSignal.timeout(9000), redirect: 'error',
    });
    if (!response.ok) throw new Error(`Supabase request failed (${response.status}).`);
    return await response.json();
  }
  return {
    inventory: (start, end) => request('rpc/labloan_inventory', { p_start: start, p_end: end }),
    dashboard: () => request('labloan_reservations?select=id,item_id,borrower,starts_at,ends_at,status,picked_up_at,returned_at&order=starts_at.desc&limit=100'),
    reserve: ({ id, requestId, itemId, borrower, start, end, pickupCode }) => request('rpc/labloan_reserve', {
      p_id: id, p_request_id: requestId, p_item_id: itemId, p_borrower: borrower,
      p_start: start, p_end: end, p_pickup_code: pickupCode,
    }),
    transition: (id, action, code) => request('rpc/labloan_transition', { p_id: id, p_action: action, p_code: code }),
  };
}
