// Single entry point for sending transactional email.
//
// WHY THIS EXISTS: Render's free web services block outbound SMTP (ports
// 25/465/587) since 2025-09-26, so the old Gmail-over-SMTP transporter in
// nodemailer.config.js can never connect from production — every send hung
// until timeout and then threw, which turned "forgot password" into a 500.
// HTTP email APIs go over port 443 and aren't affected.
//
// Every configured provider is used, tried in this order (failover):
//   1. RESEND_API_KEY                 (+ MAIL_FROM, e.g. "OpinaCash <no-reply@opinacash.com>")
//   2. BREVO_API_KEY                  (+ MAIL_FROM)
//   3. MAILGUN_API_KEY + MAILGUN_DOMAIN (+ MAILGUN_REGION=eu for EU accounts)
//   4. SMTP (legacy Gmail OAuth2) — SMTP_ENABLED=true, or automatically
//      off-Render when SMTP_* creds exist (Render free blocks SMTP).
// Three independent HTTPS providers: any one of them alone delivers.
// If ALL fail, emails that are still useful later go to the durable outbox
// (config/emailOutbox.js), which keeps retrying in the background.
// If none is configured, isEmailConfigured() is false and callers degrade
// gracefully instead of crashing.

const SEND_TIMEOUT_MS = 6_000;
// Hard cap for the whole failover chain (below the 30s request deadline),
// so a signup/reset request never hangs even if every provider is slow.
const TOTAL_BUDGET_MS = 24_000;

const parseFrom = (from) => {
  // "Name <email@x.com>" -> { name, email }
  const match = /^\s*(.*?)\s*<\s*([^>]+)\s*>\s*$/.exec(from || '');
  if (match) return { name: match[1] || undefined, email: match[2] };
  return { name: undefined, email: (from || '').trim() };
};

const getFrom = () =>
  process.env.MAIL_FROM || process.env.EMAIL_USER || process.env.SMTP_USER || '';

// Every provider that is configured, in priority order. Sending tries them
// one after another, so a single provider being down, rate-limited or
// misconfigured no longer breaks signup/reset (that's what happened with
// Gmail-only: one failure point, everything stopped).
const getProviders = () => {
  const list = [];
  if (process.env.RESEND_API_KEY) list.push('resend');
  if (process.env.BREVO_API_KEY) list.push('brevo');
  if (process.env.MAILGUN_API_KEY && process.env.MAILGUN_DOMAIN) list.push('mailgun');
  // Legacy Gmail SMTP: explicit opt-in, or implicitly when OAuth creds exist
  // and we're NOT on Render (Render sets RENDER=true; its free tier blocks
  // SMTP, so trying there only burns ~10s per request before failing).
  if (process.env.SMTP_ENABLED === 'true' ||
      (process.env.SMTP_ENABLED !== 'false' && process.env.SMTP_REFRESH_TOKEN && !process.env.RENDER)) {
    list.push('smtp');
  }
  return list;
};
const getProvider = () => getProviders()[0] || null;

export const isEmailConfigured = () => Boolean(getProvider()) && Boolean(getFrom());

export const emailProviderName = () => getProviders().join(' -> ') || 'none';

class ProviderError extends Error {
  constructor(message, { status = 0, timeout = false } = {}) {
    super(message);
    this.status = status;
    this.timeout = timeout;
  }
}

const post = async (url, headers, body, timeoutMs) => {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    });
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    throw new ProviderError(timeout ? `timed out after ${timeoutMs}ms` : `network error: ${e?.message}`, { timeout });
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new ProviderError(`Email API responded ${res.status}: ${detail.slice(0, 300)}`, { status: res.status });
  }
};

const postJson = (url, headers, body, timeoutMs = SEND_TIMEOUT_MS) =>
  post(url, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(body), timeoutMs);

const sendViaResend = ({ to, subject, html, text }, timeoutMs) =>
  postJson(
    process.env.RESEND_API_URL || 'https://api.resend.com/emails',
    { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    { from: getFrom(), to: [to], subject, html, text },
    timeoutMs
  );

const sendViaBrevo = ({ to, subject, html, text }, timeoutMs) => {
  const sender = parseFrom(getFrom());
  return postJson(
    process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email',
    { 'api-key': process.env.BREVO_API_KEY, accept: 'application/json' },
    { sender, to: [{ email: to }], subject, htmlContent: html, textContent: text },
    timeoutMs
  );
};

// Mailgun's API is form-encoded with HTTP Basic auth (user "api").
const sendViaMailgun = ({ to, subject, html, text }, timeoutMs) => {
  const base = process.env.MAILGUN_API_URL
    || `https://${process.env.MAILGUN_REGION === 'eu' ? 'api.eu.mailgun.net' : 'api.mailgun.net'}/v3/${process.env.MAILGUN_DOMAIN}/messages`;
  const form = new URLSearchParams({ from: getFrom(), to, subject, html: html || '', text: text || '' });
  const auth = Buffer.from(`api:${process.env.MAILGUN_API_KEY}`).toString('base64');
  return post(base, { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, form.toString(), timeoutMs);
};

const sendViaSmtp = async ({ to, subject, html, text }) => {
  // Lazy import: the SMTP transporter opens connections/verifies at import
  // time, which we don't want when a different provider is in use.
  const { default: transporter } = await import('./smtp.transport.js');
  await transporter.sendMail({ from: getFrom(), to, subject, html, text });
};

const SENDERS = { resend: sendViaResend, brevo: sendViaBrevo, mailgun: sendViaMailgun, smtp: sendViaSmtp };

// Is it worth trying the SAME provider again right away?
//  • 5xx / network blip → yes, once.
//  • 429 (rate limit) / 408 → temporary, but hammering won't help: next provider.
//  • other 4xx (bad key, unverified domain) → permanent for this provider: next.
//  • timeout → the provider is hanging; retrying would starve the providers
//    after it of their time budget: next.
const retrySameProvider = (error) =>
  !error.timeout && (error.status === 0 || error.status >= 500);

// Tries each configured provider in order. Each provider gets a fair share
// of the remaining time budget, so a hanging provider can never starve the
// ones after it. Throws only if ALL of them fail. Logs never contain
// tokens/links. Returns { provider, attempts }.
export const sendMail = async ({ to, subject, html, text }) => {
  const providers = getProviders();
  if (!providers.length || !getFrom()) {
    throw new Error('EMAIL_NOT_CONFIGURED');
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const attempts = [];
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    const providersLeft = providers.length - i;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 1000) break;
      const slice = Math.min(SEND_TIMEOUT_MS, Math.floor(remaining / providersLeft));
      try {
        await SENDERS[provider]({ to, subject, html, text }, slice);
        attempts.push(`${provider}#${attempt}:ok`);
        if (provider !== providers[0] || attempt > 1) {
          console.warn(`[mailer] "${subject}" to ${to} delivered via fallback ${provider} (attempt ${attempt}) — path: ${attempts.join(' > ')}`);
        }
        return { provider, attempts };
      } catch (error) {
        attempts.push(`${provider}#${attempt}:${error.status || (error.timeout ? 'timeout' : 'err')}`);
        console.error(`[mailer] ${provider} attempt ${attempt} failed for "${subject}" to ${to}:`, error.message);
        if (!retrySameProvider(error) || attempt === 2) break;
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  }
  console.error(`[mailer] ALL providers failed (${providers.join(', ')}) for "${subject}" to ${to} — path: ${attempts.join(' > ')}`);
  const err = new Error('EMAIL_SEND_FAILED');
  err.attempts = attempts;
  throw err;
};
