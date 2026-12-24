/**
 * Talks to the Frostvale server (same origin: /api, /ws). Keeps the session token in
 * localStorage. Every call fails soft: if the server isn't there, the game plays offline.
 */

import { lang, type Lang } from '../i18n';
import { t } from '../i18n/ui';

export interface User {
  id: number;
  username: string | null;
  email: string | null;
  phone: string | null;
  characterId: string;
  role: 'player' | 'admin';
  language: Lang;
  /** ISO time the account was made. */
  createdAt: string | null;
}

export interface ServerConfig {
  authMode: 'email' | 'phone';
  characters: string[];
  /** Token packs can be bought (PayHere is set up on the server). */
  payments?: boolean;
}

export interface Me {
  user: User;
  progress: Record<string, { score: number; stars: number }>;
  stats: { snowballHits: number; snowballTaken: number; kos?: number; knockedOut?: number };
  /** Fight tokens. */
  tokens?: number;
}

export interface Pack {
  id: string;
  /** Price in rupees (PayHere). */
  amount: number;
  /** Price in US dollars (PayPal). */
  usd: number;
  tokens: number;
}

/** Who takes payments, and what the shop needs to show them. */
export interface PaymentInfo {
  payments: boolean;
  provider: 'paypal' | 'payhere' | null;
  /** Public PayPal app id, for PayPal's buttons. */
  paypalClientId: string | null;
  currency: 'USD' | 'LKR';
}

export interface Customer {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export interface LeaderRow {
  rank: number;
  userId: number;
  username: string;
  characterId: string;
  value: number;
  ornaments?: number;
  stars?: number;
  /** Fighters board: times knocked out. */
  deaths?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The message is shown in the player's language when the code is known. */
  constructor(status: number, code: string, message: string) {
    const key = `err_${code}`;
    super(t.has(key) ? t(key) : message);
    this.status = status;
    this.code = code;
  }
}

const TOKEN_KEY = 'frostvale.token';
const BASE = `${import.meta.env.BASE_URL}api`;

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

class Api {
  token: string | null = readToken();
  user: User | null = null;

  get online() {
    return !!this.user;
  }

  private setToken(t: string | null) {
    this.token = t;
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* private mode: the session lasts for this visit only */
    }
  }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 8000): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(BASE + path, {
        method,
        signal: ctrl.signal,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, 'offline', "Can't reach the Frostvale server.");
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      if (res.status === 401) {
        this.setToken(null);
        this.user = null;
      }
      throw new ApiError(res.status, data?.error ?? 'offline', data?.message ?? "Can't reach the Frostvale server.");
    }
    return data as T;
  }

  /** Server settings, or null when there is no server (plain static hosting / offline). */
  async config(): Promise<ServerConfig | null> {
    try {
      return await this.call<ServerConfig>('GET', '/config', undefined, 4000);
    } catch {
      return null;
    }
  }

  private signedIn(r: { token: string; user: User }) {
    this.setToken(r.token);
    this.user = r.user;
    return r.user;
  }

  async register(email: string, password: string, username: string) {
    return this.signedIn(await this.call('POST', '/auth/register', { email, password, username, language: lang() }));
  }

  async login(email: string, password: string) {
    return this.signedIn(await this.call('POST', '/auth/login', { email, password }));
  }

  async requestCode(phone: string) {
    await this.call('POST', '/auth/otp/request', { phone, language: lang() });
  }

  async verifyCode(phone: string, code: string) {
    return this.signedIn(await this.call('POST', '/auth/otp/verify', { phone, code, language: lang() }));
  }

  async logout() {
    await this.call('POST', '/auth/logout').catch(() => {});
    this.setToken(null);
    this.user = null;
  }

  /** Restores a saved session. Null if there's none or it expired. */
  async me(): Promise<Me | null> {
    if (!this.token) return null;
    try {
      const r = await this.call<Me>('GET', '/me');
      this.user = r.user;
      return r;
    } catch {
      return null;
    }
  }

  async updateMe(patch: { username?: string; characterId?: string; language?: Lang }) {
    const r = await this.call<{ user: User }>('PUT', '/me', patch);
    this.user = r.user;
    return r.user;
  }

  /** Best results per mini-game; the server keeps the max. Silently skipped when offline. */
  async saveProgress(games: Record<string, { score: number }>) {
    if (!this.online) return null;
    try {
      return (await this.call<{ progress: Record<string, { score: number; stars: number }> }>('PUT', '/progress', { games })).progress;
    } catch {
      return null;
    }
  }

  async leaderboard(board: string) {
    return this.call<{ rows: LeaderRow[]; me: LeaderRow | null }>('GET', `/leaderboard?board=${encodeURIComponent(board)}`);
  }

  /** Fight tokens: the balance, the packs for sale and what fights cost. */
  async tokens() {
    return this.call<{ tokens: number; packs: Pack[]; fightCost: number; flyCost?: number; premiumExtra: number; lives: number; premium: string[] } & PaymentInfo>('GET', '/tokens');
  }

  /** PayPal: our server makes the order at our price; the id goes to PayPal's buttons. */
  async paypalOrder(pack: string) {
    return this.call<{ id: string }>('POST', '/paypal/order', { pack });
  }

  /** PayPal: after the player approves, our server takes the payment and adds the tokens. */
  async paypalCapture(orderId: string) {
    return this.call<{ ok: true; added: number; tokens: number }>('POST', '/paypal/capture', { orderId });
  }

  /** Starts buying a pack: our order, and the form fields to post to PayHere. */
  async checkout(pack: string, customer: Customer) {
    return this.call<{ action: string; orderId: string; fields: Record<string, string> }>('POST', '/payhere/checkout', { pack, ...customer });
  }

  /** One of our orders (after coming back from PayHere). */
  async order(id: string) {
    return this.call<{ order: { orderId: string; tokens: number; status: string; amount: number }; tokens: number }>('GET', `/payhere/order/${encodeURIComponent(id)}`);
  }

  /** WebSocket URL for the shared village. */
  socketUrl() {
    const url = new URL('ws', new URL(import.meta.env.BASE_URL, location.href));
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('token', this.token ?? '');
    return url.toString();
  }
}

export const api = new Api();

/** The Adventurers' names in the current language (`CHARACTER_NAMES[id]`). */
export const CHARACTER_NAMES: Record<string, string> = new Proxy({} as Record<string, string>, {
  get: (_, id) => {
    const key = `char_${String(id)}`;
    return t.has(key) ? t(key) : undefined;
  },
});
