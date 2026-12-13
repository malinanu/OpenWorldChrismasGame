/** Server settings from the environment (a `.env` file on the server; never committed). */
export interface Config {
  port: number;
  host: string;
  db: { host: string; port: number; user: string; password: string; database: string };
  /** Which sign-in the client offers: email + password, or phone + SMS code. */
  authMode: 'email' | 'phone';
  /** `console` logs codes (staging/tests); a gateway adapter is added when the provider is chosen. */
  smsProvider: string;
  sessionDays: number;
  /** Allowed browser origin for CORS (dev); in production the game and API share one origin. */
  origin: string | null;
  /**
   * Folder with the built game (the site's htdocs). Set on a CloudPanel Node.js site, where nginx
   * forwards every request here; leave unset when nginx serves the files itself.
   */
  staticDir: string | null;
  /** PayHere (token packs). Payments are off until the merchant ID and secret are set. */
  payhere: PayHereConfig;
  /** PayPal (token packs in US dollars). Used instead of PayHere when its client ID and secret are set. */
  paypal: PayPalConfig;
}

export interface PayPalConfig {
  clientId: string;
  clientSecret: string;
  /** 'sandbox' (test money) until switched to 'live'. */
  env: 'sandbox' | 'live';
  /** The webhook's ID from the PayPal app, used to verify refund and reversal notices (optional). */
  webhookId: string;
  /** Overrides PayPal's API address (tests only). */
  apiBase: string | null;
}

export interface PayHereConfig {
  merchantId: string;
  merchantSecret: string;
  /** sandbox.payhere.lk instead of www.payhere.lk (true until the live account is approved). */
  sandbox: boolean;
  /** The site's public address, for PayHere's return and notify links. */
  publicUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const authMode = env.AUTH_MODE === 'phone' ? 'phone' : 'email';
  return {
    port: Number(env.PORT ?? 3100),
    host: env.HOST ?? '127.0.0.1',
    db: {
      host: env.DB_HOST ?? '127.0.0.1',
      port: Number(env.DB_PORT ?? 3306),
      user: env.DB_USER ?? 'frostvale',
      password: env.DB_PASSWORD ?? '',
      database: env.DB_NAME ?? 'frostvale',
    },
    authMode,
    smsProvider: env.SMS_PROVIDER ?? 'console',
    sessionDays: Number(env.SESSION_DAYS ?? 30),
    origin: env.ORIGIN ?? null,
    staticDir: env.STATIC_DIR || null,
    paypal: {
      clientId: env.PAYPAL_CLIENT_ID ?? '',
      clientSecret: env.PAYPAL_CLIENT_SECRET ?? '',
      env: env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox',
      webhookId: env.PAYPAL_WEBHOOK_ID ?? '',
      apiBase: env.PAYPAL_API_BASE || null,
    },
    payhere: {
      merchantId: env.PAYHERE_MERCHANT_ID ?? '',
      merchantSecret: env.PAYHERE_MERCHANT_SECRET ?? '',
      sandbox: env.PAYHERE_SANDBOX !== 'false',
      publicUrl: (env.PUBLIC_URL ?? 'https://openworldchrismasgame.3logiq.com').replace(/\/+$/, ''),
    },
  };
}
