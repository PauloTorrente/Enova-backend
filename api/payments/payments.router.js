import express from 'express';
import { getMyTransactions, getMyClientTransactions } from './payments.controller.js';
import { createStripeTopup, getStripeTopupStatus } from './stripe.controller.js';
import { authenticateUser, authenticateClient } from '../../middlewares/auth.middleware.js';

const router = express.Router();

router.get('/me', authenticateUser, getMyTransactions);
router.get('/client/me', authenticateClient, getMyClientTransactions);

// Real-money top-up via Stripe Checkout — see stripe.controller.js and
// docs/Enova-Stripe-Integracion.pdf. The Stripe WEBHOOK is not here: it's
// mounted in index.js before express.json(), because it needs the raw body.
router.post('/client/topup/stripe', authenticateClient, createStripeTopup);
router.get('/client/topup/stripe/:sessionId', authenticateClient, getStripeTopupStatus);

export default router;
