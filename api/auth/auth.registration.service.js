import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcryptjs from 'bcryptjs';
import { fileURLToPath } from 'url';
import User from '../users/users.model.js';
import { sendMail } from '../../config/mailer.js';
import { sendMailOrQueue } from '../../config/emailOutbox.js';
import { AuthError } from './auth.errors.js';
import {
  normalizeEmail, isValidEmail, isValidPassword, findUserByEmail,
  isEmailConfirmationRequired, PUBLIC_SIGNUP_ROLE, PASSWORD_MIN,
} from './auth.policy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FRONTEND_URL = () => (process.env.FRONTEND_URL || 'https://opinacash.com').replace(/\/+$/, '');

const toNullableInt = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

const toNullableString = (value, max = 255) => {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
};

// Creates a new respondent account.
//
// Email confirmation is only required when REQUIRE_EMAIL_CONFIRMATION=true
// AND a working email provider is configured (see auth.policy.js). Without
// that, accounts are created already confirmed — the previous behavior
// (unconfirmed + no email ever delivered) locked out every new user and the
// cleanup cron then deleted their accounts.
export const register = async ({
  email, password, firstName, lastName, gender, age, phone_number, city,
  residentialArea, purchaseResponsibility, childrenCount, childrenAges, educationLevel,
  country, postalCode, birthYear, educationCode, occupation, hasChildren,
  consentAccepted, consentVersion
}) => {
  const normalizedEmail = normalizeEmail(email);
  const cleanFirstName = toNullableString(firstName, 100);
  const cleanLastName = toNullableString(lastName, 100);

  if (!normalizedEmail || !password || !cleanFirstName || !cleanLastName) {
    throw new AuthError(400, 'MISSING_FIELDS', 'Email, password, first name, and last name are required.');
  }
  if (!isValidEmail(normalizedEmail)) {
    throw new AuthError(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
  }
  if (!isValidPassword(password)) {
    throw new AuthError(400, 'WEAK_PASSWORD', `Password must be between ${PASSWORD_MIN} and 72 characters.`);
  }

  // Filtro Preliminar: "Si 'No acepto' → no se crea la cuenta" — consent is
  // the legal basis for contacting/paying the respondent, so it's a hard gate.
  if (consentAccepted !== true) {
    throw new AuthError(400, 'CONSENT_REQUIRED', 'You must accept the consent terms to register.');
  }

  const existingUser = await findUserByEmail(normalizedEmail);
  if (existingUser) {
    throw new AuthError(409, 'EMAIL_TAKEN', 'This email is already registered.');
  }

  const requireConfirmation = isEmailConfirmationRequired();
  const hashedPassword = await bcryptjs.hash(password, 10);
  const confirmationToken = requireConfirmation ? newConfirmationToken() : null;

  let newUser;
  try {
    newUser = await User.create({
      email: normalizedEmail,
      password: hashedPassword,
      // Never trust a role from the request body on a public endpoint.
      role: PUBLIC_SIGNUP_ROLE,
      firstName: cleanFirstName,
      lastName: cleanLastName,
      gender: toNullableString(gender),
      age: toNullableInt(age),
      phone_number: toNullableString(phone_number, 32),
      city: toNullableString(city),
      residentialArea: toNullableString(residentialArea),
      purchaseResponsibility: purchaseResponsibility || null,
      childrenCount: toNullableInt(childrenCount),
      childrenAges: childrenAges || null,
      educationLevel: toNullableString(educationLevel),
      country: toNullableString(country),
      postalCode: toNullableString(postalCode, 20),
      birthYear: toNullableInt(birthYear),
      educationCode: educationCode || null,
      occupation: toNullableString(occupation),
      hasChildren: typeof hasChildren === 'boolean' ? hasChildren : null,
      consentAccepted: true,
      consentDate: new Date(),
      consentVersion: toNullableString(consentVersion, 20) || 'v1',
      deleted: false,
      isConfirmed: !requireConfirmation,
      createdAt: new Date(),
      confirmationToken,
    });
  } catch (error) {
    // Two simultaneous submits (double tap on mobile) can both pass the
    // findUserByEmail check above; the DB unique index catches the second.
    if (error?.name === 'SequelizeUniqueConstraintError') {
      throw new AuthError(409, 'EMAIL_TAKEN', 'This email is already registered.');
    }
    if (error?.name === 'SequelizeValidationError' || error?.name === 'SequelizeDatabaseError') {
      console.error(`[auth.registration] DB rejected registration for ${normalizedEmail}:`, error.message);
      throw new AuthError(400, 'INVALID_DATA', 'Some of the registration data is invalid. Please review the form.');
    }
    throw error;
  }

  let confirmationEmailSent = false;
  if (requireConfirmation) {
    try {
      await sendConfirmationEmail(normalizedEmail, confirmationToken, cleanFirstName);
      confirmationEmailSent = true;
    } catch (error) {
      // The account exists; if the email can't go out, don't leave the user
      // locked out — confirm them so they can log in, and log it loudly.
      console.error(`[auth.registration] Confirmation email failed for ${normalizedEmail} (${error.message}) — auto-confirming account.`);
      await newUser.update({ isConfirmed: true, confirmationToken: null }).catch((e) =>
        console.error('[auth.registration] Could not auto-confirm after email failure:', e.message)
      );
    }
  }

  return { user: newUser, requiresConfirmation: requireConfirmation && confirmationEmailSent };
};

// Token = 40 hex random chars + 12 hex chars of the issue timestamp, so a
// resent link gets a fresh expiry without touching createdAt. Still pure
// hex, so old 40-char tokens keep working (see users.confirmation.controller).
export const newConfirmationToken = () =>
  crypto.randomBytes(20).toString('hex') + Date.now().toString(16).padStart(12, '0');

const RESEND_OK = {
  code: 'CONFIRMATION_RESENT',
  message: 'If this account exists and is not confirmed yet, a new confirmation email is on its way.',
};

// POST /auth/resend-confirmation — new link for a user whose email got lost
// (spam folder, typo-free but slow inbox, provider hiccup). Same answer
// whether or not the email exists, so it can't be used to probe accounts.
export const resendConfirmation = async (email) => {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !isValidEmail(normalizedEmail)) {
    throw new AuthError(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
  }

  const user = await findUserByEmail(normalizedEmail);
  if (!user || user.deleted || user.isConfirmed) return RESEND_OK;

  if (!isEmailConfirmationRequired()) {
    // Confirmation isn't enforced right now — just let them in.
    await user.update({ isConfirmed: true, confirmationToken: null });
    return RESEND_OK;
  }

  const token = newConfirmationToken();
  await user.update({ confirmationToken: token });
  try {
    await sendConfirmationEmail(user.email, token, user.firstName, { queueIfDown: true });
  } catch {
    throw new AuthError(503, 'EMAIL_UNAVAILABLE', 'We could not send the email right now. Please try again in a few minutes.');
  }
  return RESEND_OK;
};

// Names are user input — never inject them into HTML unescaped.
const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CONFIRM_TTL_HOURS = () => Math.max(1, Number(process.env.UNCONFIRMED_USER_TTL_HOURS) || 72);

const sendConfirmationEmail = async (email, confirmationToken, firstName, { queueIfDown = false } = {}) => {
  const templatePath = path.join(__dirname, '../../assets/templates/emailTemplate.html');
  const confirmationUrl = `${FRONTEND_URL()}/register-success/${confirmationToken}`;
  const name = escapeHtml((firstName || '').trim().split(/\s+/)[0] || '').slice(0, 60);

  let html = `<p>Confirma tu registro: <a href="${confirmationUrl}">${confirmationUrl}</a></p>`;
  try {
    html = fs.readFileSync(templatePath, 'utf-8')
      .replace(/{{confirmationUrl}}/g, confirmationUrl)
      .replace(/{{expiresHours}}/g, String(CONFIRM_TTL_HOURS()))
      // "¡Hola, María!" — or "¡Hola!" when there's no name
      .replace(/, {{firstName}}!/g, name ? `, ${name}!` : '!')
      .replace(/{{firstName}}/g, name);
  } catch {
    console.error('[auth.registration] Email template missing, sending plain fallback.');
  }

  // At signup we DON'T queue: if delivery fails the account is unlocked
  // right away (caller). On an explicit "resend", queueing is the right call.
  const send = queueIfDown
    ? (m) => sendMailOrQueue(m, { purpose: 'confirmation_resend', ttlMs: CONFIRM_TTL_HOURS() * 3600 * 1000 })
    : sendMail;
  await send({
    to: email,
    subject: 'Confirma tu correo en OpinaCash',
    text: `¡Hola${name ? `, ${firstName.trim().split(/\s+/)[0]}` : ''}! Confirma tu correo en OpinaCash con este enlace (vence en ${CONFIRM_TTL_HOURS()} horas): ${confirmationUrl}`,
    html,
  });
};
