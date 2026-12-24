import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { connectPlayer, startServer } from './helpers.ts';

/** A stand-in for PayPal's API: orders, captures and webhook verification, with knobs for the tests. */
const fake = {
  orders: new Map<string, { custom_id: string; amount: { currency_code: string; value: string }; captured: boolean; captureId: string }>(),
  n: 0,
  /** Make the next capture report a different amount (a tampered order). */
  tamperAmount: null as string | null,
  /** Make the next capture come back not completed (e.g. a declined card). */
  declineNext: false,
  verify: 'SUCCESS',
  calls: [] as string[],
};
const orderBody = (id: string) => {
  const o = fake.orders.get(id)!;
  const amount = fake.tamperAmount ? { ...o.amount, value: fake.tamperAmount } : o.amount;
  return { id, status: 'COMPLETED', purchase_units: [{ custom_id: o.custom_id, payments: { captures: [{ id: o.captureId, status: 'COMPLETED', amount, custom_id: o.custom_id }] } }] };
};
let paypalApi: Server;

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => {
  paypalApi = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const url = req.url ?? '';
      fake.calls.push(`${req.method} ${url}`);
      if (url === '/v1/oauth2/token') return send(200, { access_token: 'test-token', expires_in: 3600 });
      if (req.headers.authorization !== 'Bearer test-token') return send(401, { error: 'invalid_token' });
      if (url === '/v2/checkout/orders' && req.method === 'POST') {
        const unit = JSON.parse(raw).purchase_units[0];
        const id = `PP${++fake.n}`;
        fake.orders.set(id, { custom_id: unit.custom_id, amount: unit.amount, captured: false, captureId: `CAP${fake.n}` });
        return send(201, { id, status: 'CREATED' });
      }
      const cap = url.match(/^\/v2\/checkout\/orders\/([^/]+)\/capture$/);
      if (cap) {
        const o = fake.orders.get(cap[1]);
        if (!o) return send(404, { name: 'RESOURCE_NOT_FOUND' });
        if (fake.declineNext) {
          fake.declineNext = false;
          return send(422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'INSTRUMENT_DECLINED' }] });
        }
        if (o.captured) return send(422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] });
        o.captured = true;
        return send(201, orderBody(cap[1]));
      }
      const get = url.match(/^\/v2\/checkout\/orders\/([^/]+)$/);
      if (get && req.method === 'GET') return send(200, orderBody(get[1]));
      if (url === '/v1/notifications/verify-webhook-signature') return send(200, { verification_status: fake.verify });
      send(404, {});
    });
  });
  await new Promise<void>((r) => paypalApi.listen(0, '127.0.0.1', r));
  const port = (paypalApi.address() as AddressInfo).port;
  s = await startServer({ PAYPAL_CLIENT_ID: 'test-client', PAYPAL_CLIENT_SECRET: 'test-secret', PAYPAL_WEBHOOK_ID: 'WH-1', PAYPAL_API_BASE: `http://127.0.0.1:${port}` });
});
after(async () => {
  await s.stop();
  paypalApi.close();
});

const balance = async (id: number) => Number(((await s.pool.query('SELECT tokens FROM users WHERE id = ?', [id])) as any)[0][0].tokens);
const webhook = (event: object) =>
  fetch(`${s.base}/api/paypal/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'paypal-transmission-id': 't1', 'paypal-transmission-sig': 'sig', 'paypal-cert-url': 'https://api.paypal.com/cert', 'paypal-auth-algo': 'SHA256withRSA', 'paypal-transmission-time': new Date().toISOString() },
    body: JSON.stringify(event),
  });

test('PayPal is the payment method when it is set up, priced in US dollars', async () => {
  const cfg = (await s.api('GET', '/api/config')).body;
  assert.deepEqual([cfg.payments, cfg.provider, cfg.paypalClientId, cfg.currency], [true, 'paypal', 'test-client', 'USD']);
  const p = await connectPlayer(s, 'paula');
  const t = (await s.api('GET', '/api/tokens', undefined, p.token)).body;
  assert.deepEqual(t.packs.map((x: any) => [x.id, x.usd, x.tokens]), [['p100', 0.99, 10], ['p200', 1.99, 22], ['p500', 4.99, 60]]);
  // The PayHere route stays shut while PayPal is the provider.
  assert.equal((await s.api('POST', '/api/payhere/checkout', { pack: 'p100', firstName: 'a', lastName: 'b', email: 'a@b.co', phone: '0771234567' }, p.token)).body.error, 'payments_off');
  p.ws.close();
});

test('an order is made at our price; capturing it adds the tokens exactly once', async () => {
  const p = await connectPlayer(s, 'pedro');
  const other = await connectPlayer(s, 'olga');
  const r = await s.api('POST', '/api/paypal/order', { pack: 'p200' }, p.token);
  assert.equal(r.status, 200);
  const sent = fake.orders.get(r.body.id)!;
  assert.deepEqual(sent.amount, { currency_code: 'USD', value: '1.99' }, 'PayPal is asked for our price');
  assert.match(sent.custom_id, /^FV/);
  assert.equal((await s.api('POST', '/api/paypal/order', { pack: 'p999' }, p.token)).body.error, 'bad_pack');
  assert.equal((await s.api('POST', '/api/paypal/order', { pack: 'p100' })).status, 401);

  assert.equal((await s.api('POST', '/api/paypal/capture', { orderId: r.body.id }, other.token)).status, 404, "someone else's order");
  const c = await s.api('POST', '/api/paypal/capture', { orderId: r.body.id }, p.token);
  assert.deepEqual([c.status, c.body.added, c.body.tokens], [200, 22, 32]);
  assert.equal((await p.wait((m) => m.t === 'tokens')).n, 32, 'the game hears about it straight away');
  const again = await s.api('POST', '/api/paypal/capture', { orderId: r.body.id }, p.token);
  assert.deepEqual([again.status, again.body.added, again.body.tokens], [200, 0, 32], 'a second capture adds nothing');
  assert.equal(await balance(p.id), 32);
  const row = ((await s.pool.query("SELECT status, provider, currency, amount, capture_id FROM payments WHERE provider_order_id = ?", [r.body.id])) as any)[0][0];
  assert.deepEqual([row.status, row.provider, row.currency, Number(row.amount), row.capture_id], ['paid', 'paypal', 'USD', 1.99, sent.captureId]);
  p.ws.close();
  other.ws.close();
});

test('a declined or tampered payment adds nothing', async () => {
  const p = await connectPlayer(s, 'priya');
  const a = (await s.api('POST', '/api/paypal/order', { pack: 'p500' }, p.token)).body.id;
  fake.declineNext = true;
  assert.equal((await s.api('POST', '/api/paypal/capture', { orderId: a }, p.token)).status, 402);
  const b = (await s.api('POST', '/api/paypal/order', { pack: 'p500' }, p.token)).body.id;
  fake.tamperAmount = '0.01';
  const t = await s.api('POST', '/api/paypal/capture', { orderId: b }, p.token);
  fake.tamperAmount = null;
  assert.deepEqual([t.status, t.body.error], [402, 'paypal_mismatch']);
  assert.equal(await balance(p.id), 10, 'still only the free tokens');
  p.ws.close();
});

test('webhooks: only verified ones count; a lost capture is credited, a refund is taken back', async () => {
  const p = await connectPlayer(s, 'quentin');
  const id = (await s.api('POST', '/api/paypal/order', { pack: 'p100' }, p.token)).body.id;
  const o = fake.orders.get(id)!;
  const completed = { event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: o.captureId, status: 'COMPLETED', amount: o.amount, custom_id: o.custom_id } };

  fake.verify = 'FAILURE';
  assert.equal((await webhook(completed)).status, 400, 'unverified');
  assert.equal(await balance(p.id), 10);

  fake.verify = 'SUCCESS';
  assert.equal((await webhook(completed)).status, 200);
  assert.equal(await balance(p.id), 20, 'the capture answer never reached us; the webhook still pays out');
  assert.equal((await webhook(completed)).status, 200);
  assert.equal(await balance(p.id), 20, 'once');

  const refund = { event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'REF1', status: 'COMPLETED', custom_id: o.custom_id, links: [{ rel: 'up', href: `https://api.paypal.com/v2/payments/captures/${o.captureId}` }] } };
  assert.equal((await webhook(refund)).status, 200);
  assert.equal(await balance(p.id), 10, 'refunded pack taken back');
  p.ws.close();
});
