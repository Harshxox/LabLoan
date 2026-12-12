import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lenderQueues, loanStatus } from './public/lender-queues.js';

const key = 'lender-test-code';
const minute = 60_000;
let origin;
let server;

before(async () => {
  server = spawn(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url))], {
    env: { ...process.env, NODE_ENV: 'test', RENDER: '', HOST: '127.0.0.1', PORT: '0',
      SUPABASE_URL: '', SUPABASE_SECRET_KEY: '', LABLOAN_SUPABASE_GATEWAY_URL: '',
      LABLOAN_SUPABASE_GATEWAY_KEY: '', LABLOAN_DATA_FILE: ':memory:', LENDER_KEY: key },
  });
  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += chunk; });
  origin = await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      const address = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (address) resolve(address);
    });
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`Server exited (${code}): ${stderr}`)));
  });
});

after(async () => {
  if (server?.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
});

async function call(path, body, auth) {
  const response = await fetch(`${origin}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(auth && { Authorization: `Bearer ${auth}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const action = (id, task, body = {}) => call(`/lender/reservations/${id}/${task}`, body, key);
const attempt = (itemId, start, end, borrower = 'Demo student') => ({ itemId, start, end, borrower, requestId: randomUUID() });
const stock = (start, end) => call(`/inventory?start=${start}&end=${end}`);

test('concurrent overlapping bookings have one winner, safe retries and adjacent time slots', async () => {
  const start = Date.now() + 3 * minute;
  const end = start + 40 * minute;
  const item = 'demo-multimeter';
  const homepage = await fetch(origin);
  assert.equal(homepage.status, 200);
  assert.match(await homepage.text(), /LabLoan/);
  const before = await stock(start, end);
  assert.equal(before.body.items.length, 5);
  assert.equal(before.body.items.find(({ id }) => id === item).available, true);
  const tries = [attempt(item, start, end, 'Borrower A'), attempt(item, start + minute, end, 'Borrower B')];
  const results = await Promise.all(tries.map((data) => call('/reservations', data)));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const i = results.findIndex(({ status }) => status === 200);
  const { reservation } = results[i].body;
  assert.match(reservation.pickupCode, /^[A-F0-9]{10}$/);
  assert.equal((await call('/reservations', tries[i])).body.reservation.pickupCode, reservation.pickupCode);
  assert.equal((await call('/reservations', { ...tries[i], borrower: 'Another student' })).body.code, 'request_reused');
  assert.equal((await stock(start, end)).body.items.find(({ id }) => id === item).available, false);
  const adjacent = await call('/reservations', attempt(item, end, end + minute));
  assert.equal(adjacent.status, 200);
  assert.equal((await action(adjacent.body.reservation.id, 'cancel')).body.reservation.status, 'cancelled');
  assert.equal((await call('/reservations', attempt(item, end, end + minute))).status, 200);
  assert.equal((await call('/lender')).status, 401);
  const dashboard = await call('/lender', undefined, key);
  const dashboardRow = dashboard.body.reservations.find(({ id }) => id === reservation.id);
  assert.equal(dashboardRow.borrower, tries[i].borrower);
  assert.equal(dashboardRow.pickupCode, undefined);
  assert.equal((await fetch(`${origin}/lender-queues.js`)).status, 200);
});

test('lender verifies the pickup code, tracks handoff and return, and rejects invalid transitions', async () => {
  const item = 'demo-arduino';
  const start = Date.now() + 4 * minute;
  const end = start + 20 * minute;
  const { body: { reservation } } = await call('/reservations', attempt(item, start, end));
  const { id, pickupCode } = reservation;
  assert.equal((await action(id, 'return')).body.code, 'wrong_state');
  assert.equal((await action(id, 'pickup', { code: 'invalid' })).body.code, 'wrong_code');
  assert.equal((await call(`/lender/reservations/${id}/pickup`, { code: pickupCode })).status, 401);
  const pickedUp = await action(id, 'pickup', { code: pickupCode });
  assert.equal(pickedUp.body.reservation.status, 'checked_out');
  assert.deepEqual(lenderQueues([pickedUp.body.reservation], Date.now()).checkedOut.map((loan) => loan.id), [id]);
  assert.equal(typeof pickedUp.body.reservation.pickedUpAt, 'number');
  assert.equal((await action(id, 'cancel')).body.code, 'wrong_state');
  const returned = (await action(id, 'return')).body.reservation;
  assert.equal(returned.status, 'returned');
  assert.deepEqual(lenderQueues([returned], Date.now()).history.map((loan) => loan.id), [id]);
  assert.equal((await action(id, 'return')).body.reservation.status, 'returned');
  assert.equal((await action(id, 'pickup', { code: pickupCode })).body.code, 'wrong_state');
  assert.equal((await call('/reservations', attempt(item, start, end))).status, 200);
});

test('lender queues honor the pickup boundary, the equipment filter and overdue priority', () => {
  const now = 100 * minute;
  const ready = { id: 'ready', status: 'reserved', itemId: 'tool-a', start: now + 15 * minute, end: now + 60 * minute };
  const upcoming = { ...ready, id: 'upcoming', start: ready.start + 1 };
  const missed = { ...ready, id: 'missed', start: now - minute, end: now };
  const overdue = { ...missed, id: 'overdue', status: 'checked_out' };
  const active = { ...ready, id: 'active', status: 'checked_out', itemId: 'tool-b' };
  const loans = [upcoming, active, missed, ready, overdue];
  assert.equal(loanStatus(overdue, now), 'overdue');
  assert.equal(loanStatus(missed, now), 'missed');
  assert.deepEqual(lenderQueues(loans, now), {
    pickup: [ready], upcoming: [upcoming], checkedOut: [overdue, active], history: [missed],
  });
  assert.deepEqual(lenderQueues(loans, now, 'tool-b'), {
    pickup: [], upcoming: [], checkedOut: [active], history: [],
  });
});

test('rejects an overlong reservation and early pickup', async () => {
  const start = Date.now() + 45 * minute;
  const overlong = await call('/reservations', attempt('demo-tripod', start, start + 5 * 60 * minute));
  assert.equal(overlong.body.code, 'invalid_window');
  const { body: { reservation } } = await call('/reservations', attempt('demo-tripod', start, start + 25 * minute));
  assert.equal((await action(reservation.id, 'pickup', { code: reservation.pickupCode })).body.code, 'pickup_window');
});
