// Backwards-compatible shim. Several services still do
//   import transporter from '../../config/nodemailer.config.js';
//   await transporter.sendMail({ from, to, subject, html, text });
// This keeps that interface but routes every send through config/mailer.js,
// which uses an HTTP email API (works on Render) and only falls back to the
// legacy Gmail SMTP transport (config/smtp.transport.js) when enabled.
// The `from` passed by callers is ignored in favor of MAIL_FROM so every
// email goes out from a sender the provider has verified.
import { sendMail } from './mailer.js';

const transporter = {
  sendMail: ({ to, subject, html, text }) => sendMail({ to, subject, html, text }),
  verify: (cb) => { if (typeof cb === 'function') cb(null, true); return Promise.resolve(true); },
};

export default transporter;
