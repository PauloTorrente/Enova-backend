// Stripe credentials/config, read from env so keys never touch source
// control. Unset until someone adds them to .env — every caller must check
// isStripeConfigured() first and fail clearly (503) instead of calling
// Stripe with an empty key.
//
//   STRIPE_SECRET_KEY       sk_test_... (sandbox) / sk_live_... (production)
//   STRIPE_WEBHOOK_SECRET   whsec_...  — from the Dashboard webhook endpoint,
//                           or from `stripe listen` when testing locally
//   STRIPE_CURRENCY         ISO code, lowercase. Default 'mxn'. Must be a
//                           currency your Stripe account's country can
//                           charge in — Stripe does not settle in VES, so
//                           this can never just be set to 'ves' to match
//                           the rest of the app.
//   STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL   where Checkout sends the client back
//
// ⚠️ Currency mismatch, unresolved: Client.creditBalance is spent in VES
// (config/paymentsConfig.js#CURRENCY — survey creation fees, etc.) but
// credited here in STRIPE_CURRENCY (MXN by default), with NO conversion
// in between (stripe.controller.js's fulfillCheckoutSession does
// `Client.increment('creditBalance', { by: transaction.amount })` — the
// raw Stripe amount, as-is). A real top-up today silently mixes two
// currencies in one number. Needs a business decision (which currency to
// actually charge, and how/whether to convert) before this is safe to use
// for real money — don't wire a top-up UI to this without resolving it.
export const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || null;
export const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || null;
export const STRIPE_CURRENCY = (process.env.STRIPE_CURRENCY || 'mxn').toLowerCase();

// {CHECKOUT_SESSION_ID} is replaced by Stripe itself on redirect, so the
// success page can call GET /api/payments/client/topup/stripe/:sessionId
// to show the final status.
export const STRIPE_SUCCESS_URL =
  process.env.STRIPE_SUCCESS_URL || 'https://enova-pulse.vercel.app/pagos/exito?session_id={CHECKOUT_SESSION_ID}';
export const STRIPE_CANCEL_URL =
  process.env.STRIPE_CANCEL_URL || 'https://enova-pulse.vercel.app/pagos/error';

// Stripe's minimum charge per currency (docs.stripe.com/currencies,
// "Minimum charge amount by currency"). Only the ones this app is likely to
// use; anything else falls back to 0.50.
const MIN_CHARGE = { mxn: 10, usd: 0.5, brl: 0.5, eur: 0.5 };
export const STRIPE_MIN_AMOUNT = MIN_CHARGE[STRIPE_CURRENCY] ?? 0.5;
// Upper bound for a single top-up — a guard against typos (10000 vs 100.00),
// not a Stripe limit. Override with STRIPE_MAX_TOPUP.
export const STRIPE_MAX_AMOUNT = Number(process.env.STRIPE_MAX_TOPUP) || 100000;

// Zero-decimal currencies are sent as-is; everything else in minor units
// (centavos). Only the zero-decimal ones plausible here are listed.
const ZERO_DECIMAL = new Set(['jpy', 'krw', 'clp', 'pyg', 'vnd']);
export const toMinorUnits = (amount, currency = STRIPE_CURRENCY) =>
  ZERO_DECIMAL.has(currency) ? Math.round(amount) : Math.round(amount * 100);
export const fromMinorUnits = (minor, currency = STRIPE_CURRENCY) =>
  ZERO_DECIMAL.has(currency) ? minor : minor / 100;

export const isStripeConfigured = () => Boolean(STRIPE_SECRET_KEY);
export const isStripeWebhookConfigured = () => Boolean(STRIPE_WEBHOOK_SECRET);
