import { randomBytes } from 'node:crypto';
import type mysql from 'mysql2/promise';
import type { PayPalConfig } from './config.ts';
import type { Pool, Row } from './db.ts';
import { getPack, type PackId, type Tokens } from './tokens.ts';

/**
 * Token packs through PayPal (Orders v2, https://developer.paypal.com/docs/api/orders/v2/).
 *
 * The game shows PayPal's own buttons. Both steps go through this server:
 * - creating the order, at our own price;
 * - capturing it after the player approves.
 * Tokens are credited only when PayPal itself reports the capture COMPLETED for the right amount, and
 * only once per order. A verified webhook covers the rest: a capture whose answer never reached us, and
 * refunds and reversals, which take the tokens back.
 */
const money = (n: number) => n.toFixed(2);
const CURRENCY = 'USD';

export type CaptureResult = { ok: true; added: number; tokens: number } | { ok: false; code: 'not_found' | 'not_completed' | 'mismatch' | 'paypal' };

export class PayPal {
  private readonly cfg: PayPalConfig;
  private readonly db: Pool;
  private readonly tokens: Tokens;
  private token: { value: string; until: number } | null = null;
  /** Told when a payment changes someone's balance (the game updates their token count live). */
  onBalance?: (userId: number, tokens: number) => void;

  constructor(cfg: PayPalConfig, db: Pool, tokens: Tokens) {
    this.cfg = cfg;
    this.db = db;
    this.tokens = tokens;
  }

  get enabled() {
    return !!(this.cfg.clientId && this.cfg.clientSecret);
  }

  /** Public: the browser needs it to show PayPal's buttons. */
  get clientId() {
    return this.cfg.clientId;
  }

  private get base() {
    return this.cfg.apiBase ?? (this.cfg.env === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
  }

  /** An OAuth access token for our app, reused until shortly before it expires. */
  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.until) return this.token.value;
    const res = await fetch(`${this.base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) throw new Error(`PayPal sign-in failed (${res.status})`);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, until: Date.now() + Math.max(60, j.expires_in - 120) * 1000 };
    return j.access_token;
  }

  private async call<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: T }> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json', ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
  }

  /** A new order for a pack at our own price. Returns PayPal's order id for the buttons. */
  async createOrder(userId: number, packId: PackId): Promise<string> {
    const pack = getPack(packId)!;
    const orderId = `FV${Date.now().toString(36).toUpperCase()}${randomBytes(4).toString('hex').toUpperCase()}`;
    await this.db.query('INSERT INTO payments (order_id, user_id, provider, pack, amount, currency, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      orderId, userId, 'paypal', pack.id, pack.usd, CURRENCY, pack.tokens,
    ]);
    const r = await this.call<{ id?: string }>(
      'POST',
      '/v2/checkout/orders',
      {
        intent: 'CAPTURE',
        purchase_units: [
          {
            reference_id: orderId,
            custom_id: orderId,
            invoice_id: orderId,
            description: `Frostvale: ${pack.tokens} fight tokens`,
            amount: { currency_code: CURRENCY, value: money(pack.usd) },
          },
        ],
        application_context: { brand_name: 'Frostvale', shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW' },
      },
      { 'PayPal-Request-Id': orderId },
    );
    if (r.status >= 300 || !r.body.id) {
      await this.db.query("UPDATE payments SET status = 'failed', updated_at = UTC_TIMESTAMP() WHERE order_id = ?", [orderId]);
      throw new Error(`PayPal order failed (${r.status})`);
    }
    await this.db.query('UPDATE payments SET provider_order_id = ? WHERE order_id = ?', [r.body.id, orderId]);
    return r.body.id;
  }

  /** After the player approves in PayPal's window: take the money and add the tokens (once). */
  async capture(userId: number, paypalOrderId: string): Promise<CaptureResult> {
    const [rows] = await this.db.query<Row[]>("SELECT * FROM payments WHERE provider = 'paypal' AND provider_order_id = ? AND user_id = ?", [paypalOrderId, userId]);
    const order = rows[0];
    if (!order) return { ok: false, code: 'not_found' };
    if (order.status === 'paid') return { ok: true, added: 0, tokens: await this.tokens.balance(userId) };

    type Capture = { id: string; status: string; amount?: { currency_code: string; value: string }; custom_id?: string };
    type OrderBody = { status?: string; purchase_units?: { custom_id?: string; payments?: { captures?: Capture[] } }[]; details?: { issue: string }[] };
    let r = await this.call<OrderBody>('POST', `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {}, { 'PayPal-Request-Id': `cap-${order.order_id}` });
    // Captured already (a double click, a retry): read the order instead.
    if (r.status === 422 && r.body.details?.some((d) => d.issue === 'ORDER_ALREADY_CAPTURED')) r = await this.call<OrderBody>('GET', `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`);
    if (r.status >= 300) return { ok: false, code: 'paypal' };
    const unit = r.body.purchase_units?.[0];
    const cap = unit?.payments?.captures?.[0];
    if (!cap || cap.status !== 'COMPLETED') return { ok: false, code: 'not_completed' };
    if ((cap.custom_id ?? unit?.custom_id) !== order.order_id || cap.amount?.currency_code !== order.currency || money(Number(cap.amount?.value)) !== money(Number(order.amount))) {
      return { ok: false, code: 'mismatch' };
    }
    const done = await this.markPaid(order.order_id as string, cap.id);
    return { ok: true, added: done ? Number(order.tokens) : 0, tokens: await this.tokens.balance(userId) };
  }

  /** Pending → paid and the tokens added, in one transaction; false if it was already paid. */
  private async markPaid(orderId: string, captureId: string): Promise<boolean> {
    const conn = (await this.db.getConnection()) as mysql.PoolConnection;
    let balance: { userId: number; tokens: number } | null = null;
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<Row[]>('SELECT * FROM payments WHERE order_id = ? FOR UPDATE', [orderId]);
      const o = rows[0];
      if (o && o.status !== 'paid' && o.status !== 'chargedback') {
        await conn.query("UPDATE payments SET status = 'paid', capture_id = ?, paid_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE order_id = ?", [captureId, orderId]);
        balance = { userId: Number(o.user_id), tokens: await this.tokens.creditIn(conn, Number(o.user_id), Number(o.tokens), 'purchase', orderId) };
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
    if (balance) this.onBalance?.(balance.userId, balance.tokens);
    return !!balance;
  }

  /**
   * PayPal's webhook. Only acted on when PayPal confirms the signature (needs PAYPAL_WEBHOOK_ID).
   * COMPLETED credits an order whose capture answer never reached us; REFUNDED/REVERSED takes it back.
   */
  async webhook(headers: Record<string, string | string[] | undefined>, event: Record<string, any>): Promise<{ ok: boolean; reason?: string }> {
    if (!this.enabled || !this.cfg.webhookId) return { ok: false, reason: 'off' };
    const h = (k: string) => String(headers[k] ?? '');
    const v = await this.call<{ verification_status?: string }>('POST', '/v1/notifications/verify-webhook-signature', {
      auth_algo: h('paypal-auth-algo'),
      cert_url: h('paypal-cert-url'),
      transmission_id: h('paypal-transmission-id'),
      transmission_sig: h('paypal-transmission-sig'),
      transmission_time: h('paypal-transmission-time'),
      webhook_id: this.cfg.webhookId,
      webhook_event: event,
    });
    if (v.body.verification_status !== 'SUCCESS') return { ok: false, reason: 'signature' };
    const res = event.resource ?? {};
    const type = String(event.event_type ?? '');
    if (type === 'PAYMENT.CAPTURE.COMPLETED') {
      const orderId = String(res.custom_id ?? res.invoice_id ?? '');
      const [rows] = await this.db.query<Row[]>("SELECT * FROM payments WHERE provider = 'paypal' AND order_id = ?", [orderId]);
      const o = rows[0];
      if (!o) return { ok: false, reason: 'order' };
      if (res.amount?.currency_code !== o.currency || money(Number(res.amount?.value)) !== money(Number(o.amount))) return { ok: false, reason: 'amount' };
      await this.markPaid(orderId, String(res.id));
      return { ok: true };
    }
    if (type === 'PAYMENT.CAPTURE.REFUNDED' || type === 'PAYMENT.CAPTURE.REVERSED') {
      // A refund's resource is the refund; the capture it belongs to is in its links.
      const captureId = type === 'PAYMENT.CAPTURE.REVERSED' ? String(res.id) : String((res.links ?? []).find((l: any) => l.rel === 'up')?.href?.split('/').pop() ?? res.id);
      const orderId = String(res.custom_id ?? res.invoice_id ?? '');
      await this.takeBack(captureId, orderId);
      return { ok: true };
    }
    return { ok: true, reason: 'ignored' };
  }

  private async takeBack(captureId: string, orderId: string) {
    const conn = (await this.db.getConnection()) as mysql.PoolConnection;
    let balance: { userId: number; tokens: number } | null = null;
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<Row[]>("SELECT * FROM payments WHERE provider = 'paypal' AND (capture_id = ? OR order_id = ?) FOR UPDATE", [captureId, orderId]);
      const o = rows[0];
      if (o && o.status === 'paid') {
        await conn.query("UPDATE payments SET status = 'chargedback', updated_at = UTC_TIMESTAMP() WHERE order_id = ?", [o.order_id]);
        balance = { userId: Number(o.user_id), tokens: await this.tokens.debitIn(conn, Number(o.user_id), Number(o.tokens), 'chargeback', String(o.order_id)) };
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
    if (balance) this.onBalance?.(balance.userId, balance.tokens);
  }
}
