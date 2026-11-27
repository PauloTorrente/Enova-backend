import { DataTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';

// Append-only ledger for every peso that moves — or, for now, every peso
// that's just *recorded* as owed, since no real payment gateway is wired
// up yet (see payments.service.js and the Thunder Client guide's "Sistema
// de Pagos" section for what's still missing). direction is from the
// platform's point of view: credit = platform pays out to a respondent,
// debit = platform collects from a client.
const PaymentTransaction = sequelize.define(
  'PaymentTransaction',
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    kind: { type: DataTypes.STRING, allowNull: false }, // 'respondent_reward' | 'survey_creation_fee' | 'credit_topup' | 'basic_profile_completion'
    direction: { type: DataTypes.STRING, allowNull: false }, // 'credit' | 'debit'
    amount: { type: DataTypes.FLOAT, allowNull: false },
    // 'VES' (Bolívares) for respondent_reward/basic_profile_completion —
    // see config/paymentsConfig.js#CURRENCY. credit_topup rows (Stripe)
    // set whatever STRIPE_CURRENCY was at the time, a separate currency
    // from the techdemo ledger — see config/stripeConfig.js.
    currency: { type: DataTypes.STRING, allowNull: false, defaultValue: 'VES' },
    userId: { type: DataTypes.INTEGER, allowNull: true, field: 'user_id' },
    clientId: { type: DataTypes.INTEGER, allowNull: true, field: 'client_id' },
    surveyId: { type: DataTypes.INTEGER, allowNull: true, field: 'survey_id' },
    // 'recorded' (techdemo, no real money involved) for respondent_reward /
    // survey_creation_fee. 'credit_topup' rows go 'pending' -> 'paid' (or
    // 'failed' / 'expired') as Stripe's webhook confirms the real charge —
    // see stripe.controller.js.
    status: { type: DataTypes.STRING, allowNull: false, defaultValue: 'recorded' },
    // Conekta is gone (removed — see git history if you ever need the old
    // conekta.controller.js/conekta.client.js). This column is kept, not
    // dropped, only so historical rows from when Conekta was live stay
    // readable; nothing writes to it anymore.
    conektaOrderId: { type: DataTypes.STRING, allowNull: true, field: 'conekta_order_id' },
    // Stripe Checkout Session id (cs_...), only set for credit_topup rows
    // paid through Stripe — how the Stripe webhook finds the row. Column is
    // added by api/payments/migration-add-stripe-columns.js.
    stripeSessionId: { type: DataTypes.STRING, allowNull: true, field: 'stripe_session_id' },
    // Which gateway moved the money for a credit_topup: 'stripe' now;
    // 'conekta' only appears on historical rows from before it was removed.
    provider: { type: DataTypes.STRING, allowNull: true, field: 'provider' },
    createdAt: { type: DataTypes.DATE, defaultValue: DataTypes.NOW, field: 'created_at' },
  },
  {
    tableName: 'payment_transactions',
    timestamps: false,
  }
);

export default PaymentTransaction;
