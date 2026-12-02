// End-to-end test of the Stripe top-up flow against the REAL server
// (index.js), a real Postgres, and a local fake of Stripe's API (the SDK is
// pointed at it via STRIPE_API_HOST). Webhooks are signed with the real
// Stripe SDK, so signature verification is exercised for real.
//
//   TEST_DATABASE_URL=postgres://user@localhost:5432/enova_test node scripts/stripe-flow.test.js
//
// ⚠️ It DROPS and recreates the clients and payment_transactions tables in
// that database. It refuses to run unless the database name contains "test".
import http from 'http';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert/strict';
import jwt from 'jsonwebtoken';
import Stripe from 'stripe';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL || !/test/i.test(new URL(DB_URL).pathname)) {
  console.error('Set TEST_DATABASE_URL to a disposable database whose name contains "test".');
  process.exit(1);
}
process.env.DATABASE_URL = DB_URL;

const JWT_SECRET = 'test-jwt-secret';
const WEBHOOK_SECRET = 'whsec_test_enova';
const STRIPE_PORT = 12111;
const APP_PORT = 3999;

// ─── Fake Stripe API ────────────────────────────────────────────────────
const sessions = new Map();
const byIdempotencyKey = new Map();
const createCalls = [];
const fakeStripe = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!req.headers.authorization?.startsWith('Bearer sk_test_')) return send(401, { error: { message: 'bad key' } });
    if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
      const idem = req.headers['idempotency-key'];
      if (idem && byIdempotencyKey.has(idem)) return send(200, sessions.get(byIdempotencyKey.get(idem)));
      const p = Object.fromEntries(new URLSearchParams(body));
      createCalls.push({ params: p, idempotencyKey: idem });
      const id = `cs_test_${Math.random().toString(36).slice(2, 12)}`;
      const s = {
        id, object: 'checkout.session', mode: p.mode, status: 'open', payment_status: 'unpaid',
        amount_total: Number(p['line_items[0][price_data][unit_amount]']) * Number(p['line_items[0][quantity]']),
        currency: p['line_items[0][price_data][currency]'],
        client_reference_id: p.client_reference_id,
        metadata: { kind: p['metadata[kind]'], clientId: p['metadata[clientId]'], transactionId: p['metadata[transactionId]'] },
        url: `https://checkout.stripe.com/c/pay/${id}`,
        expires_at: Math.floor(Date.now() / 1000) + 86400,
      };
      sessions.set(id, s);
      if (idem) byIdempotencyKey.set(idem, id);
      return send(200, s);
    }
    const m = req.url.match(/^\/v1\/checkout\/sessions\/([^/?]+)/);
    if (req.method === 'GET' && m) {
      return sessions.has(m[1]) ? send(200, sessions.get(m[1])) : send(404, { error: { message: 'No such session' } });
    }
    send(404, { error: { message: `fake stripe: unhandled ${req.method} ${req.url}` } });
  });
});

// ─── Helpers ────────────────────────────────────────────────────────────
const base = `http://localhost:${APP_PORT}`;
const tokenFor = (clientId) => jwt.sign({ role: 'client', clientId, csrf: 'csrf-ok' }, JWT_SECRET);
// viaCookie: authenticate with the accessToken cookie (CSRF applies) instead
// of a Bearer header (CSRF-exempt — a browser never attaches it on its own).
const api = async (method, url, { clientId, body, csrf = true, viaCookie = false } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (clientId && viaCookie) headers.Cookie = `accessToken=${tokenFor(clientId)}`;
  else if (clientId) headers.Authorization = `Bearer ${tokenFor(clientId)}`;
  if (csrf) headers['X-CSRF-Token'] = 'csrf-ok';
  const r = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const sendWebhook = async (type, session, { secret = WEBHOOK_SECRET } = {}) => {
  const payload = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2)}`, object: 'event', type, data: { object: session } });
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const r = await fetch(`${base}/api/payments/stripe/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header }, body: payload,
  });
  return r.status;
};

let passed = 0;
const step = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ✔ ${name}`); }
  catch (e) { console.log(`  ✖ ${name}\n    ${e.message}`); process.exitCode = 1; }
};

// ─── Setup ──────────────────────────────────────────────────────────────
const { sequelize } = await import('../config/database.js');
const { default: Client } = await import('../api/client/client.model.js');
const { runStripeMigration } = await import('../api/payments/migration-add-stripe-columns.js');

await sequelize.authenticate();
await sequelize.query('DROP TABLE IF EXISTS payment_transactions');
await Client.sync({ force: true });
// payment_transactions as it exists in production BEFORE this change
// (no Stripe columns) — so the migration itself is tested too.
await sequelize.query(`CREATE TABLE payment_transactions (
  id SERIAL PRIMARY KEY, kind VARCHAR(255) NOT NULL, direction VARCHAR(255) NOT NULL,
  amount FLOAT NOT NULL, currency VARCHAR(255) NOT NULL DEFAULT 'VES', user_id INTEGER,
  client_id INTEGER, survey_id INTEGER, status VARCHAR(255) NOT NULL DEFAULT 'recorded',
  conekta_order_id VARCHAR(255), created_at TIMESTAMPTZ DEFAULT NOW())`);
await sequelize.query(`INSERT INTO payment_transactions (kind, direction, amount, currency, client_id, status, conekta_order_id)
  VALUES ('credit_topup','credit',100,'MXN',1,'paid','ord_old')`);
await runStripeMigration();
await runStripeMigration(); // idempotent

const mkClient = (n) => Client.create({
  companyName: `Empresa ${n}`, contactName: `Contacto ${n}`, contactEmail: `c${n}@example.com`,
  password: 'x'.repeat(60), industry: 'consumo', creditBalance: 0, isConfirmed: true,
}).catch(async (e) => { throw new Error(`could not create client: ${e.message}`); });
const clientA = await mkClient('A');
const clientB = await mkClient('B');
const balanceOf = async (id) => (await Client.findByPk(id)).creditBalance;
const rowOf = async (sessionId) => (await sequelize.query(
  'SELECT * FROM payment_transactions WHERE stripe_session_id = :sessionId', { replacements: { sessionId }, plain: true }));

await new Promise((r) => fakeStripe.listen(STRIPE_PORT, r));
const server = spawn(process.execPath, ['index.js'], {
  cwd: ROOT,
  env: {
    ...process.env, PORT: String(APP_PORT), DATABASE_URL: DB_URL, JWT_SECRET, NODE_ENV: 'test',
    STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_CURRENCY: 'mxn',
    STRIPE_API_HOST: 'localhost', STRIPE_API_PORT: String(STRIPE_PORT), STRIPE_API_PROTOCOL: 'http',
    CEREBRO_DEBUG: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
for (let i = 0; i < 50 && !serverLog.includes('Server running'); i++) await new Promise((r) => setTimeout(r, 200));
if (!serverLog.includes('Server running')) { console.error(serverLog); process.exit(1); }

// ─── Tests ──────────────────────────────────────────────────────────────
console.log('\nStripe top-up — fluxo completo\n');
let s1;

await step('migration adds columns and tags old Conekta rows', async () => {
  const [cols] = await sequelize.query(`SELECT column_name FROM information_schema.columns WHERE table_name='payment_transactions'`);
  const names = cols.map((c) => c.column_name);
  assert.ok(names.includes('stripe_session_id') && names.includes('provider'));
  const [[old]] = await sequelize.query(`SELECT provider FROM payment_transactions WHERE conekta_order_id='ord_old'`);
  assert.equal(old.provider, 'conekta');
});

await step('rejects unauthenticated / missing CSRF / bad amounts', async () => {
  assert.equal((await api('POST', '/api/payments/client/topup/stripe', { body: { amount: 500 } })).status, 401);
  assert.equal((await api('POST', '/api/payments/client/topup/stripe', { clientId: clientA.id, body: { amount: 500 }, csrf: false, viaCookie: true })).status, 403);
  assert.equal((await api('POST', '/api/payments/client/topup/stripe', { clientId: clientA.id, body: { amount: 5 } })).status, 400); // < 10 MXN
  assert.equal((await api('POST', '/api/payments/client/topup/stripe', { clientId: clientA.id, body: { amount: 'abc' } })).status, 400);
  assert.equal((await api('POST', '/api/payments/client/topup/stripe', { clientId: clientA.id, body: { amount: 10_000_000 } })).status, 400);
});

await step('creates a Checkout Session and a pending ledger row', async () => {
  const r = await api('POST', '/api/payments/client/topup/stripe', { clientId: clientA.id, body: { amount: 500 } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.match(r.json.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  s1 = sessions.get(r.json.sessionId);
  const call = createCalls.at(-1);
  assert.equal(call.params['line_items[0][price_data][unit_amount]'], '50000'); // centavos
  assert.equal(call.params['line_items[0][price_data][currency]'], 'mxn');
  assert.equal(call.params.mode, 'payment');
  assert.equal(call.params.customer_email, 'cA@example.com');
  const row = await rowOf(s1.id);
  assert.equal(row.status, 'pending');
  assert.equal(row.provider, 'stripe');
  assert.equal(row.currency, 'MXN');
  assert.equal(call.idempotencyKey, `enova-topup-${row.id}`);
  assert.equal(s1.metadata.transactionId, String(row.id));
  assert.equal(await balanceOf(clientA.id), 0); // not credited yet
});

await step('webhook with a bad signature is rejected (400) and credits nothing', async () => {
  assert.equal(await sendWebhook('checkout.session.completed', { ...s1, payment_status: 'paid', status: 'complete' }, { secret: 'whsec_wrong' }), 400);
  assert.equal(await balanceOf(clientA.id), 0);
});

await step('completed but unpaid (OXXO-style delayed method) does not credit', async () => {
  assert.equal(await sendWebhook('checkout.session.completed', { ...s1, status: 'complete', payment_status: 'unpaid' }), 200);
  assert.equal(await balanceOf(clientA.id), 0);
  assert.equal((await rowOf(s1.id)).status, 'pending');
});

await step('async_payment_succeeded credits the balance once', async () => {
  Object.assign(s1, { status: 'complete', payment_status: 'paid' });
  assert.equal(await sendWebhook('checkout.session.async_payment_succeeded', s1), 200);
  assert.equal(await balanceOf(clientA.id), 500);
  assert.equal((await rowOf(s1.id)).status, 'paid');
});

await step('webhook retries (same session, 3 more deliveries) do not double-credit', async () => {
  for (let i = 0; i < 3; i++) assert.equal(await sendWebhook('checkout.session.completed', s1), 200);
  assert.equal(await balanceOf(clientA.id), 500);
});

await step('status endpoint reports paid + balance; other clients get 404', async () => {
  const r = await api('GET', `/api/payments/client/topup/stripe/${s1.id}`, { clientId: clientA.id });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'paid');
  assert.equal(r.json.creditBalance, 500);
  assert.equal((await api('GET', `/api/payments/client/topup/stripe/${s1.id}`, { clientId: clientB.id })).status, 404);
});

await step('race: success-page check + 5 parallel webhooks credit exactly once', async () => {
  const r = await api('POST', '/api/payments/client/topup/stripe', { clientId: clientA.id, body: { amount: 300 } });
  const s2 = sessions.get(r.json.sessionId);
  Object.assign(s2, { status: 'complete', payment_status: 'paid' });
  await Promise.all([
    api('GET', `/api/payments/client/topup/stripe/${s2.id}`, { clientId: clientA.id }),
    ...Array.from({ length: 5 }, () => sendWebhook('checkout.session.completed', s2)),
  ]);
  assert.equal(await balanceOf(clientA.id), 800);
  assert.equal((await rowOf(s2.id)).status, 'paid');
});

await step('amount mismatch is held for review, not credited', async () => {
  const r = await api('POST', '/api/payments/client/topup/stripe', { clientId: clientB.id, body: { amount: 100 } });
  const s3 = sessions.get(r.json.sessionId);
  assert.equal(await sendWebhook('checkout.session.completed', { ...s3, payment_status: 'paid', amount_total: 1000 }), 200);
  assert.equal(await balanceOf(clientB.id), 0);
  assert.equal((await rowOf(s3.id)).status, 'review');
});

await step('expired and async-failed sessions are marked, not credited', async () => {
  const a = sessions.get((await api('POST', '/api/payments/client/topup/stripe', { clientId: clientB.id, body: { amount: 50 } })).json.sessionId);
  const b = sessions.get((await api('POST', '/api/payments/client/topup/stripe', { clientId: clientB.id, body: { amount: 60 } })).json.sessionId);
  assert.equal(await sendWebhook('checkout.session.expired', { ...a, status: 'expired' }), 200);
  assert.equal(await sendWebhook('checkout.session.async_payment_failed', b), 200);
  assert.equal((await rowOf(a.id)).status, 'expired');
  assert.equal((await rowOf(b.id)).status, 'failed');
  assert.equal(await balanceOf(clientB.id), 0);
});

await step('unrelated event types are acknowledged (200) and ignored', async () => {
  assert.equal(await sendWebhook('customer.created', { id: 'cus_1', object: 'customer' }), 200);
});

console.log(`\n${passed} pasos OK${process.exitCode ? ' — HAY FALLOS' : ''}\n`);
if (process.exitCode) console.log('--- server log ---\n' + serverLog.slice(-3000));
server.kill();
fakeStripe.close();
await sequelize.close();
