import { sequelize } from '../../config/database.js';
import Client from '../client/client.model.js';
import PaymentTransaction from './payments.model.js';
import {
  createTopupCheckoutSession,
  retrieveCheckoutSession,
  constructWebhookEvent,
} from './stripe.client.js';
import {
  STRIPE_CURRENCY,
  STRIPE_MIN_AMOUNT,
  STRIPE_MAX_AMOUNT,
  fromMinorUnits,
  isStripeConfigured,
  isStripeWebhookConfigured,
} from '../../config/stripeConfig.js';

const CURRENCY_LABEL = STRIPE_CURRENCY.toUpperCase();

// Credits the client exactly once for a paid Checkout Session.
//
// The webhook can arrive more than once (Stripe retries for up to 3 days)
// and can race with the status endpoint below, so "pending → paid" is a
// single conditional UPDATE inside a DB transaction: whoever flips the row
// credits the balance; everyone else sees 0 affected rows and does nothing.
// Returns 'credited' | 'already_processed' | 'not_found' | 'amount_mismatch'.
export const fulfillCheckoutSession = async (session) => {
  const transaction = await PaymentTransaction.findOne({ where: { stripeSessionId: session.id } });
  if (!transaction) return 'not_found';
  if (transaction.status !== 'pending') return 'already_processed';

  // Never trust our own amount blindly: credit only if Stripe actually
  // charged what we asked for, in the currency we asked for.
  const paid = fromMinorUnits(session.amount_total ?? 0, session.currency);
  if (session.currency !== transaction.currency.toLowerCase() || Math.abs(paid - transaction.amount) > 0.001) {
    console.error(
      `[stripe] amount mismatch on ${session.id}: expected ${transaction.amount} ${transaction.currency}, got ${paid} ${session.currency}`
    );
    await transaction.update({ status: 'review' });
    return 'amount_mismatch';
  }

  return sequelize.transaction(async (t) => {
    const [affected] = await PaymentTransaction.update(
      { status: 'paid' },
      { where: { id: transaction.id, status: 'pending' }, transaction: t }
    );
    if (affected === 0) return 'already_processed';
    await Client.increment('creditBalance', {
      by: transaction.amount,
      where: { id: transaction.clientId },
      transaction: t,
    });
    return 'credited';
  });
};

const markSession = async (sessionId, status) => {
  await PaymentTransaction.update({ status }, { where: { stripeSessionId: sessionId, status: 'pending' } });
};

// POST /api/payments/client/topup/stripe   body: { amount: 500 }
// Opens a Stripe Checkout page for the client and returns its URL; the
// frontend just redirects there (window.location = checkoutUrl). The
// balance is NOT credited here — only once Stripe confirms the payment.
export const createStripeTopup = async (req, res) => {
  if (!isStripeConfigured()) {
    return res.status(503).json({ success: false, message: 'Stripe is not configured yet (missing STRIPE_SECRET_KEY).' });
  }

  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount < STRIPE_MIN_AMOUNT || amount > STRIPE_MAX_AMOUNT) {
    return res.status(400).json({
      success: false,
      message: `amount must be a number between ${STRIPE_MIN_AMOUNT} and ${STRIPE_MAX_AMOUNT} ${CURRENCY_LABEL}`,
    });
  }
  // Two decimals max — Stripe works in centavos.
  const roundedAmount = Math.round(amount * 100) / 100;

  let pending;
  try {
    const client = await Client.findByPk(req.client.id);
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    // Row first, then the session: its id goes into the session metadata
    // and the idempotency key, so the webhook can always match them up.
    pending = await PaymentTransaction.create({
      kind: 'credit_topup',
      direction: 'credit',
      amount: roundedAmount,
      currency: CURRENCY_LABEL,
      clientId: client.id,
      status: 'pending',
      provider: 'stripe',
    });

    const { sessionId, checkoutUrl, expiresAt } = await createTopupCheckoutSession({
      client,
      amount: roundedAmount,
      transactionId: pending.id,
    });
    await pending.update({ stripeSessionId: sessionId });

    res.status(201).json({
      success: true,
      checkoutUrl,
      sessionId,
      amount: roundedAmount,
      currency: CURRENCY_LABEL,
      expiresAt: expiresAt ? new Date(expiresAt * 1000).toISOString() : null,
    });
  } catch (error) {
    console.error(`[stripe] createStripeTopup failed (clientId=${req.client?.id}):`, error.message);
    if (pending) await pending.update({ status: 'failed' }).catch(() => {});
    res.status(502).json({ success: false, message: 'No se pudo iniciar el pago con Stripe', error: error.message });
  }
};

// GET /api/payments/client/topup/stripe/:sessionId
// For the success page (Stripe redirects there with ?session_id=...). Asks
// Stripe for the real status and, if it's paid but the webhook hasn't
// landed yet, fulfills it right here — same idempotent path, so the client
// sees the new balance immediately and the later webhook is a no-op.
export const getStripeTopupStatus = async (req, res) => {
  if (!isStripeConfigured()) {
    return res.status(503).json({ success: false, message: 'Stripe is not configured yet (missing STRIPE_SECRET_KEY).' });
  }
  const { sessionId } = req.params;

  try {
    const transaction = await PaymentTransaction.findOne({ where: { stripeSessionId: sessionId } });
    // Same 404 whether it doesn't exist or belongs to another client —
    // don't leak which session ids exist.
    if (!transaction || transaction.clientId !== req.client.id) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    if (transaction.status === 'pending') {
      const session = await retrieveCheckoutSession(sessionId);
      if (session.payment_status === 'paid') await fulfillCheckoutSession(session);
      else if (session.status === 'expired') await markSession(sessionId, 'expired');
      await transaction.reload();
    }

    const client = await Client.findByPk(req.client.id);
    res.status(200).json({
      success: true,
      status: transaction.status,
      amount: transaction.amount,
      currency: transaction.currency,
      creditBalance: client?.creditBalance ?? 0,
    });
  } catch (error) {
    console.error(`[stripe] getStripeTopupStatus failed (session=${sessionId}):`, error.message);
    res.status(502).json({ success: false, message: 'No se pudo consultar el pago', error: error.message });
  }
};

// POST /api/payments/stripe/webhook
// Called by Stripe's servers. Mounted in index.js with express.raw() BEFORE
// express.json(), because the signature is computed over the exact raw
// bytes — a parsed-and-reserialized body never verifies.
export const handleStripeWebhook = async (req, res) => {
  if (!isStripeWebhookConfigured()) {
    return res.status(503).json({ received: false, message: 'Stripe webhook not configured' });
  }

  let event;
  try {
    event = constructWebhookEvent(req.body, req.headers['stripe-signature']);
  } catch (err) {
    console.warn(`[stripe] webhook signature rejected: ${err.message}`);
    return res.status(400).json({ received: false, message: 'Invalid signature' });
  }

  const session = event.data?.object;
  try {
    switch (event.type) {
      // Card payments: paid immediately. Delayed methods (e.g. OXXO in
      // Mexico) complete with payment_status 'unpaid' and settle later via
      // async_payment_succeeded — so only fulfill when it's really 'paid'.
      case 'checkout.session.completed':
        if (session.payment_status === 'paid') {
          const outcome = await fulfillCheckoutSession(session);
          console.log(`[stripe] ${event.id} ${event.type} ${session.id} → ${outcome}`);
        }
        break;
      case 'checkout.session.async_payment_succeeded': {
        const outcome = await fulfillCheckoutSession(session);
        console.log(`[stripe] ${event.id} ${event.type} ${session.id} → ${outcome}`);
        break;
      }
      case 'checkout.session.async_payment_failed':
        await markSession(session.id, 'failed');
        break;
      case 'checkout.session.expired':
        await markSession(session.id, 'expired');
        break;
      default:
        // Ack everything else so Stripe doesn't retry events we ignore on purpose.
        break;
    }
    res.status(200).json({ received: true });
  } catch (error) {
    console.error(`[stripe] webhook processing failed (${event.type} ${session?.id}):`, error.message);
    // Non-2xx → Stripe retries. Right call here: we didn't finish crediting.
    res.status(500).json({ received: false });
  }
};
