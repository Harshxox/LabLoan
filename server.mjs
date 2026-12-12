import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createStore } from './loan-store.mjs';

const env = process.env;
const hosted = env.RENDER === 'true' || env.NODE_ENV === 'production';
const host = env.HOST || (hosted ? '0.0.0.0' : '127.0.0.1');
const local = !hosted && ['127.0.0.1', '::1', 'localhost'].includes(host);
const lenderKey = env.LENDER_KEY || (local ? 'local-dev' : '');
const hasSupabase = Boolean((env.SUPABASE_URL && env.SUPABASE_SECRET_KEY) ||
  (env.LABLOAN_SUPABASE_GATEWAY_URL && env.LABLOAN_SUPABASE_GATEWAY_KEY));
if (!local && (!hasSupabase || !lenderKey)) {
  throw new Error('Configure a Supabase connection and LENDER_KEY before hosting LabLoan.');
}
const store = await createStore({
  url: env.SUPABASE_URL, secret: env.SUPABASE_SECRET_KEY,
  gatewayUrl: env.LABLOAN_SUPABASE_GATEWAY_URL, gatewayKey: env.LABLOAN_SUPABASE_GATEWAY_KEY,
  filename: env.LABLOAN_DATA_FILE || fileURLToPath(new URL('./.data/labloan.sqlite', import.meta.url)),
});

const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/styles.css', 'styles.css', 'text/css; charset=utf-8'],
  ['/workbench.jpg', 'workbench.jpg', 'image/jpeg'],
  ['/fonts/geist.woff2', 'fonts/geist.woff2', 'font/woff2'],
  ['/fonts/instrument-serif.woff2', 'fonts/instrument-serif.woff2', 'font/woff2'],
  ['/fonts/instrument-serif-italic.woff2', 'fonts/instrument-serif-italic.woff2', 'font/woff2'],
  ['/web.js', 'web.js', 'text/javascript; charset=utf-8'],
  ['/lender-queues.js', 'lender-queues.js', 'text/javascript; charset=utf-8'],
].map(async ([path, file, type]) => [path, { type, bytes: await readFile(new URL(`./public/${file}`, import.meta.url)) }])));

const errors = {
  item_missing: [404, 'This item is unavailable for reservations.'],
  reservation_missing: [404, 'This reservation could not be found.'],
  invalid_window: [400, 'Choose a future start time and stay within the maximum loan duration.'],
  unavailable: [409, 'That item is booked for part of this window or is overdue. Choose another time or item.'],
  request_reused: [409, 'This request was already used with different reservation details.'],
  wrong_code: [400, 'That pickup code does not match.'],
  wrong_state: [409, 'This action is unavailable for the current reservation status.'],
  pickup_window: [409, 'Pickup opens 15 minutes before the start and closes at the scheduled return time.'],
  still_checked_out: [409, 'Record the return of the current loan before handing this item out again.'],
};
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    req.resume();
    throw new ApiError(415, 'Send a JSON request.');
  }
  const parts = [];
  let length = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > 8192) {
      req.resume();
      throw new ApiError(413, 'Request too large.');
    }
    parts.push(part);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected an object');
    return body;
  } catch {
    throw new ApiError(400, 'Send a valid JSON object.');
  }
}

function windowFrom(start, end) {
  const limit = Date.now() + 90 * 86_400_000;
  if (![start, end].every(Number.isSafeInteger) || start < 0 || end <= start || end > limit) {
    throw new ApiError(400, 'Choose a start and a later return time within the next 90 days.');
  }
  return { start, end };
}

function requireLender(req) {
  const given = req.headers.authorization?.match(/^Bearer (.{1,256})$/)?.[1];
  const hash = (value) => createHash('sha256').update(value).digest();
  if (!given || !timingSafeEqual(hash(given), hash(lenderKey))) {
    throw new ApiError(401, 'Enter the lender access code.');
  }
}

function checked(record) {
  if (!record.error) return record;
  const [status, message] = errors[record.error] || [500, 'Could not complete that action.'];
  throw new ApiError(status, message, record.error);
}

function itemView(item) {
  return { id: item.id, name: item.name, category: item.category, location: item.location,
    maxHours: item.max_hours, demo: Boolean(item.is_demo), available: Boolean(item.available) };
}

function loanView(row, lender) {
  return {
    id: row.id, itemId: row.item_id, start: row.starts_at, end: row.ends_at, status: row.status,
    ...(lender ? { borrower: row.borrower, pickedUpAt: row.picked_up_at, returnedAt: row.returned_at }
      : { pickupCode: row.status === 'reserved' ? row.pickup_code : null }),
  };
}

async function routes(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const method = req.method;
  const asset = assets.get(path === '/lender' ? '/' : path);
  if (asset && ['GET', 'HEAD'].includes(method)) {
    res.writeHead(200, { 'Content-Type': asset.type });
    res.end(method === 'HEAD' ? undefined : asset.bytes);
    return;
  }
  if (method === 'GET' && path === '/healthz') return json(res, 200, { ok: true, storage: hasSupabase ? 'supabase' : 'sqlite' });
  if (method === 'GET' && path === '/api/inventory') {
    const { start, end } = windowFrom(Number(url.searchParams.get('start')), Number(url.searchParams.get('end')));
    if (!url.searchParams.has('start') || start < Date.now()) throw new ApiError(400, 'Choose a future start time.');
    return json(res, 200, { items: (await store.inventory(start, end)).map(itemView) });
  }
  if (method === 'POST' && path === '/api/reservations') {
    const details = await readBody(req);
    const { start, end } = windowFrom(details.start, details.end);
    const { itemId, requestId } = details;
    const borrower = typeof details.borrower === 'string' ? details.borrower.trim() : '';
    if (typeof itemId !== 'string' || !/^[\w-]{1,64}$/.test(itemId) ||
        typeof requestId !== 'string' || !uuidPattern.test(requestId) ||
        !borrower || borrower.length > 80 || /[\u0000-\u001f\u007f]/u.test(borrower)) {
      throw new ApiError(400, 'Choose an item and enter a name of up to 80 characters.');
    }
    const row = checked(await store.reserve({
      id: randomUUID(), requestId: requestId.toLowerCase(), itemId, borrower,
      start, end, pickupCode: randomBytes(5).toString('hex').toUpperCase(),
    }));
    return json(res, 200, { reservation: loanView(row, false) });
  }
  if (method === 'GET' && path === '/api/lender') {
    requireLender(req);
    const now = Date.now();
    const [rows, items] = await Promise.all([store.dashboard(), store.inventory(now, now + 1)]);
    return json(res, 200, { reservations: rows.map((row) => loanView(row, true)), items: items.map(itemView) });
  }
  const action = path.match(/^\/api\/lender\/reservations\/([\da-f-]+)\/(pickup|return|cancel)$/i);
  if (method === 'POST' && action && uuidPattern.test(action[1])) {
    requireLender(req);
    const { code } = await readBody(req);
    const pickupCode = typeof code === 'string' ? code.trim().toUpperCase() : null;
    const row = checked(await store.transition(action[1].toLowerCase(), action[2].toLowerCase(), pickupCode));
    return json(res, 200, { reservation: loanView(row, true) });
  }
  throw new ApiError(404, 'This page could not be found.');
}

const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  routes(req, res).catch((error) => {
    if (error instanceof ApiError) return json(res, error.status, { message: error.message, code: error.code });
    console.error(error.message);
    json(res, 500, { message: 'LabLoan is temporarily unavailable. Try again in a moment.' });
  });
});
server.listen(Number(env.PORT ?? 8766), host, () => {
  console.log(`LabLoan running at http://${host}:${server.address().port}`);
});
