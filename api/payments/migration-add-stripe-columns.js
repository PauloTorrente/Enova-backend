// One-off migration for the Stripe top-up: adds stripe_session_id and
// provider to payment_transactions. Safe to run more than once (IF NOT
// EXISTS). Run manually, before deploying the Stripe code:
//
//   node api/payments/migration-add-stripe-columns.js
//
// Not wired into the app (this project doesn't use sequelize.sync()).
import { sequelize } from '../../config/database.js';

export const STRIPE_MIGRATION_SQL = [
  `ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS stripe_session_id VARCHAR(255)`,
  `ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS provider VARCHAR(32)`,
  // One row per Checkout Session — the webhook relies on this to be unambiguous.
  `CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_stripe_session_id_key
     ON payment_transactions (stripe_session_id) WHERE stripe_session_id IS NOT NULL`,
  // Backfill: existing Conekta top-ups get their provider tagged.
  `UPDATE payment_transactions SET provider = 'conekta'
     WHERE conekta_order_id IS NOT NULL AND provider IS NULL`,
];

export const runStripeMigration = async (seq = sequelize) => {
  for (const sql of STRIPE_MIGRATION_SQL) {
    await seq.query(sql);
  }
};

// Only auto-run when executed directly, not when imported by the test.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  try {
    await sequelize.authenticate();
    await runStripeMigration();
    console.log('✅ payment_transactions: stripe_session_id + provider columns ready');
    await sequelize.close();
  } catch (err) {
    console.error('❌ Stripe migration failed:', err.message);
    process.exit(1);
  }
}
