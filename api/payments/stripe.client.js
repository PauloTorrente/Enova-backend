import Stripe from 'stripe';
import {
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  STRIPE_CURRENCY,
  STRIPE_SUCCESS_URL,
  STRIPE_CANCEL_URL,
  toMinorUnits,
  isStripeConfigured,
} from '../../config/stripeConfig.js';

// Everything Stripe-shaped lives in this file — the controller never
// touches the SDK directly.
//
// The SDK pins its own API version (stripe@23 → 2026-10-28), so the
// request/response shapes below don't drift when Stripe ships a new
// version; upgrading the npm package is the deliberate way to move.
let stripeInstance = null;

// STRIPE_API_HOST/PORT/PROTOCOL exist only so the automated test can point
// the SDK at a local fake server (scripts/stripe-flow.test.js). Leave them
// unset in every real environment.
const sdkOptions = () => {
  // timeout: a hung Stripe call fails in 20s instead of the SDK's 80s default.
  const opts = { appInfo: { name: 'enova-backend' }, maxNetworkRetries: 2, timeout: 20_000 };
  if (process.env.STRIPE_API_HOST) {
    opts.host = process.env.STRIPE_API_HOST;
    opts.port = Number(process.env.STRIPE_API_PORT) || 443;
    opts.protocol = process.env.STRIPE_API_PROTOCOL || 'https';
  }
  return opts;
};

export const getStripe = () => {
  if (!isStripeConfigured()) {
    throw new Error('Stripe is not configured yet (missing STRIPE_SECRET_KEY in .env)');
  }
  if (!stripeInstance) stripeInstance = new Stripe(STRIPE_SECRET_KEY, sdkOptions());
  return stripeInstance;
};

// Opens a Stripe-hosted Checkout page for a one-off credit top-up. Card
// data never touches this backend — Stripe's page collects it.
//
// transactionId is our PaymentTransaction row: it goes in metadata and
// client_reference_id so the webhook can always find the row, and in the
// idempotency key so a retried request can't open two sessions for it.
export const createTopupCheckoutSession = async ({ client, amount, transactionId }) => {
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: STRIPE_CURRENCY,
            unit_amount: toMinorUnits(amount),
            product_data: {
              name: 'Recarga de saldo Enova Pulse',
              description: `Crédito para publicar encuestas (cliente #${client.id})`,
            },
          },
        },
      ],
      customer_email: client.contactEmail || undefined,
      client_reference_id: String(transactionId),
      metadata: {
        kind: 'credit_topup',
        clientId: String(client.id),
        transactionId: String(transactionId),
      },
      payment_intent_data: {
        metadata: { kind: 'credit_topup', clientId: String(client.id), transactionId: String(transactionId) },
      },
      success_url: STRIPE_SUCCESS_URL,
      cancel_url: STRIPE_CANCEL_URL,
    },
    { idempotencyKey: `enova-topup-${transactionId}` }
  );

  if (!session.url) {
    throw new Error('Stripe responded without a Checkout URL');
  }
  return { sessionId: session.id, checkoutUrl: session.url, expiresAt: session.expires_at };
};

export const retrieveCheckoutSession = (sessionId) => getStripe().checkout.sessions.retrieve(sessionId);

// Verifies the Stripe-Signature header against the RAW request body (a
// Buffer — see the express.raw() mount in index.js). Throws if the
// signature is wrong, the secret is wrong, or the event is older than the
// SDK's default 5-minute tolerance (replay protection).
export const constructWebhookEvent = (rawBody, signatureHeader) => {
  if (!STRIPE_WEBHOOK_SECRET) {
    throw new Error('Stripe webhook is not configured (missing STRIPE_WEBHOOK_SECRET in .env)');
  }
  // Webhook verification is local HMAC — it doesn't need the secret key,
  // so it works even before STRIPE_SECRET_KEY is set.
  return Stripe.webhooks.constructEvent(rawBody, signatureHeader, STRIPE_WEBHOOK_SECRET);
};
