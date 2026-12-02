// ─────────────────────────────────────────────────────────────────────────────
// Durable email outbox — the last line of defence after the provider chain.
//
//   path 1  Resend ─┐
//   path 2  Brevo   ├─ config/mailer.js (immediate, ~24s budget)
//   path 3  Mailgun ┘
//   then    outbox table + background worker (this file): if all three are
//           down at the moment of sending, the email is stored in Postgres
//           and retried with backoff (1, 2, 5, 10, 15, 30, 60 min…) until a
//           provider is back, the email's own expiry passes, or 48h elapse.
//
// It survives restarts/deploys (it's in the DB, not memory). Only emails
// that are still useful when late go here (password reset, resent
// confirmation, company emails). Signup confirmation does NOT wait on it:
// if delivery fails at signup the account is unlocked immediately instead.
//
// The table is created with CREATE TABLE IF NOT EXISTS at boot — additive,
// never alters existing tables. If it can't be created, everything else
// keeps working and sendMailOrQueue() just reports the failure as before.
// ─────────────────────────────────────────────────────────────────────────────
import { DataTypes, Op } from 'sequelize';
import { sequelize } from './database.js';
import { sendMail } from './mailer.js';

const EmailOutbox = sequelize.define('EmailOutbox', {
  id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
  toAddress: { type: DataTypes.STRING(320), allowNull: false, field: 'to_address' },
  subject: { type: DataTypes.STRING(500), allowNull: false },
  html: { type: DataTypes.TEXT, allowNull: true },
  text: { type: DataTypes.TEXT, allowNull: true },
  purpose: { type: DataTypes.STRING(64), allowNull: true },
  status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'pending' }, // pending|sent|expired|failed
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  nextAttemptAt: { type: DataTypes.DATE, allowNull: false, field: 'next_attempt_at' },
  expiresAt: { type: DataTypes.DATE, allowNull: false, field: 'expires_at' },
  lastError: { type: DataTypes.TEXT, allowNull: true, field: 'last_error' },
  sentVia: { type: DataTypes.STRING(32), allowNull: true, field: 'sent_via' },
  sentAt: { type: DataTypes.DATE, allowNull: true, field: 'sent_at' },
}, {
  tableName: 'email_outbox',
  underscored: true,
  timestamps: true,
  indexes: [{ fields: ['status', 'next_attempt_at'] }],
});

const MAX_AGE_MS = 48 * 60 * 60 * 1000;
const BACKOFF_MIN = [1, 2, 5, 10, 15, 30, 60]; // then every 60 min
const BATCH = 10;

let available = false;
let timer = null;
let running = false;

export const isOutboxAvailable = () => available;

export const ensureOutboxTable = async () => {
  try {
    await EmailOutbox.sync(); // CREATE TABLE IF NOT EXISTS (no alter)
    available = true;
  } catch (error) {
    available = false;
    console.error('[emailOutbox] could not create/verify email_outbox — outbox disabled:', error.message);
  }
  return available;
};

// Stores an email for background delivery. Returns the row id, or null if
// the outbox is unavailable.
export const queueEmail = async ({ to, subject, html, text, purpose, ttlMs = MAX_AGE_MS, firstRetryInMs = 60_000 }) => {
  if (!available) return null;
  try {
    const now = Date.now();
    const row = await EmailOutbox.create({
      toAddress: to,
      subject,
      html,
      text,
      purpose: purpose || null,
      nextAttemptAt: new Date(now + firstRetryInMs),
      expiresAt: new Date(now + Math.min(ttlMs, MAX_AGE_MS)),
    });
    console.warn(`[emailOutbox] queued #${row.id} "${subject}" to ${to} (purpose=${purpose || '-'}) — will retry in background`);
    return row.id;
  } catch (error) {
    console.error('[emailOutbox] failed to queue email:', error.message);
    return null;
  }
};

/**
 * Send now through the provider chain; if every provider fails, queue it.
 * @returns {{ sent: true, provider } | { queued: true, id }}
 * @throws EMAIL_NOT_CONFIGURED (nothing to retry with) or EMAIL_SEND_FAILED
 *         when the outbox itself is unavailable.
 */
export const sendMailOrQueue = async (message, { purpose, ttlMs } = {}) => {
  try {
    const { provider } = await sendMail(message);
    return { sent: true, provider };
  } catch (error) {
    if (error.message !== 'EMAIL_SEND_FAILED') throw error;
    const id = await queueEmail({ ...message, purpose, ttlMs });
    if (!id) throw error;
    return { queued: true, id };
  }
};

const backoffMs = (attempts) => BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length - 1)] * 60_000;

// One worker tick: claim due rows (lease = push next_attempt_at forward, so
// a second instance or overlapping tick can't send the same email twice),
// then try each through the provider chain.
export const processOutbox = async () => {
  if (!available || running) return { processed: 0 };
  running = true;
  let processed = 0;
  try {
    const [rows] = await sequelize.query(`
      UPDATE email_outbox SET next_attempt_at = now() + interval '5 minutes', attempts = attempts + 1, updated_at = now()
      WHERE id IN (
        SELECT id FROM email_outbox
        WHERE status = 'pending' AND next_attempt_at <= now()
        ORDER BY id LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, to_address, subject, html, text, attempts, expires_at, created_at`);

    for (const row of rows) {
      processed++;
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        await EmailOutbox.update({ status: 'expired', html: null, text: null }, { where: { id: row.id } });
        console.error(`[emailOutbox] #${row.id} "${row.subject}" to ${row.to_address} EXPIRED undelivered after ${row.attempts - 1} retries`);
        continue;
      }
      try {
        const { provider } = await sendMail({ to: row.to_address, subject: row.subject, html: row.html, text: row.text });
        // Drop the body once delivered: it contains live links/tokens.
        await EmailOutbox.update({ status: 'sent', sentVia: provider, sentAt: new Date(), html: null, text: null, lastError: null }, { where: { id: row.id } });
        console.warn(`[emailOutbox] #${row.id} "${row.subject}" to ${row.to_address} delivered via ${provider} on retry ${row.attempts}`);
      } catch (error) {
        const tooOld = Date.now() - new Date(row.created_at).getTime() > MAX_AGE_MS;
        await EmailOutbox.update({
          status: tooOld ? 'failed' : 'pending',
          lastError: String(error.attempts?.join(' > ') || error.message).slice(0, 1000),
          nextAttemptAt: new Date(Date.now() + backoffMs(row.attempts)),
          ...(tooOld ? { html: null, text: null } : {}),
        }, { where: { id: row.id } });
        if (tooOld) console.error(`[emailOutbox] #${row.id} to ${row.to_address} FAILED permanently after 48h`);
      }
    }
  } catch (error) {
    console.error('[emailOutbox] worker tick failed:', error.message);
  } finally {
    running = false;
  }
  return { processed };
};

export const startOutboxWorker = () => {
  if (!available || timer) return;
  const every = Math.max(1000, Number(process.env.EMAIL_OUTBOX_INTERVAL_MS) || 60_000);
  timer = setInterval(processOutbox, every);
  timer.unref?.();
  console.log(`📮 Email outbox worker running every ${Math.round(every / 1000)}s`);
};

export const stopOutboxWorker = () => { if (timer) clearInterval(timer); timer = null; };

export const outboxStats = async () => {
  if (!available) return { available: false };
  try {
    const [rows] = await sequelize.query(`SELECT status, count(*)::int AS n FROM email_outbox WHERE created_at > now() - interval '7 days' GROUP BY status`);
    const stats = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    return { available: true, pending: stats.pending || 0, sent: stats.sent || 0, expired: stats.expired || 0, failed: stats.failed || 0 };
  } catch {
    return { available: true, error: 'stats unavailable' };
  }
};

export default EmailOutbox;
export { Op };
