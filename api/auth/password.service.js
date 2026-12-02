import crypto from 'crypto';
import bcryptjs from 'bcryptjs';
import { Op } from 'sequelize';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import User from '../users/users.model.js';
import { isEmailConfigured } from '../../config/mailer.js';
import { sendMailOrQueue } from '../../config/emailOutbox.js';
import { AuthError } from './auth.errors.js';
import { findUserByEmail, isValidPassword, normalizeEmail, PASSWORD_MIN } from './auth.policy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const FRONTEND_URL = () => (process.env.FRONTEND_URL || 'https://opinacash.com').replace(/\/+$/, '');

// Same answer whether or not the email exists, so this endpoint can't be
// used to find out who has an account.
const GENERIC_OK = {
  code: 'RESET_EMAIL_SENT',
  message: 'If this email is registered, you will receive password reset instructions shortly.',
};

// Generates a reset token (1h expiry) and emails the user reset instructions.
export const requestPasswordReset = async (email) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new AuthError(400, 'EMAIL_REQUIRED', 'Email is required.');
  }

  // Fail fast and honestly when no provider can deliver mail, instead of
  // hanging on a blocked SMTP port and then returning a vague 500.
  if (!isEmailConfigured()) {
    console.error('[password.service] Password reset requested but no email provider is configured (set RESEND_API_KEY or BREVO_API_KEY + MAIL_FROM).');
    throw new AuthError(503, 'EMAIL_UNAVAILABLE', 'Password reset by email is temporarily unavailable. Please contact support.');
  }

  const user = await findUserByEmail(normalizedEmail);
  if (!user || user.deleted) {
    console.warn(`[password.service] Reset requested for unknown email ${normalizedEmail}`);
    return GENERIC_OK;
  }

  const resetToken = crypto.randomBytes(32).toString('hex');
  user.resetPasswordToken = resetToken;
  user.resetPasswordExpires = new Date(Date.now() + RESET_TOKEN_TTL_MS);
  await user.save();

  const resetUrl = `${FRONTEND_URL()}/reset-password?token=${resetToken}`;
  const templatePath = path.join(__dirname, '../../assets/templates/passwordResetTemplate.html');

  let html = `<p>Para restablecer tu contraseña, visita: <a href="${resetUrl}">${resetUrl}</a></p>`;
  try {
    html = fs.readFileSync(templatePath, 'utf-8').replace(/{{resetUrl}}/g, resetUrl);
  } catch {
    console.error('[password.service] Reset template missing, sending plain fallback.');
  }

  try {
    // 3 providers now; if all are down the email waits in the outbox and is
    // retried in the background (expires with the link, ~55 min).
    await sendMailOrQueue({
      to: user.email,
      subject: 'Restablecer tu contraseña de OpinaCash',
      html,
      text: `Para restablecer tu contraseña, visita este enlace (válido por 1 hora): ${resetUrl}`,
    }, { purpose: 'password_reset', ttlMs: RESET_TOKEN_TTL_MS - 5 * 60 * 1000 });
  } catch {
    throw new AuthError(503, 'EMAIL_UNAVAILABLE', 'We could not send the email right now. Please try again in a few minutes.');
  }

  return GENERIC_OK;
};

// Validates the reset token (must be unexpired) and sets the new password.
export const resetPassword = async (token, newPassword) => {
  if (typeof token !== 'string' || !token.trim()) {
    throw new AuthError(400, 'INVALID_RESET_TOKEN', 'Invalid or expired password reset token');
  }
  if (!isValidPassword(newPassword)) {
    throw new AuthError(400, 'WEAK_PASSWORD', `Password must be between ${PASSWORD_MIN} and 72 characters.`);
  }

  const user = await User.findOne({
    where: {
      resetPasswordToken: token.trim(),
      resetPasswordExpires: { [Op.gt]: new Date() },
    },
  });

  if (!user || user.deleted) {
    throw new AuthError(400, 'INVALID_RESET_TOKEN', 'Invalid or expired password reset token');
  }

  user.password = await bcryptjs.hash(newPassword, 10);
  user.resetPasswordToken = null;
  user.resetPasswordExpires = null;
  // Clicking a link sent to the inbox proves the user owns the email.
  user.isConfirmed = true;
  await user.save();

  return { code: 'PASSWORD_RESET_OK', message: 'Has cambiado tu contraseña' };
};
