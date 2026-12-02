import { fn, col, where } from 'sequelize';
import User from '../users/users.model.js';
import { isEmailConfigured } from '../../config/mailer.js';

// ─── Email helpers ───────────────────────────────────────────────────────────

// iOS keyboards and autofill routinely add a capital first letter or a
// trailing space to emails. Without normalizing, "Ana@gmail.com " at
// registration and "ana@gmail.com" at login were two different users.
export const normalizeEmail = (email) =>
  typeof email === 'string' ? email.trim().toLowerCase() : '';

// Pragmatic check — rejects obvious garbage, doesn't try to be RFC 5322.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const isValidEmail = (email) => EMAIL_RE.test(email) && email.length <= 254;

// Case-insensitive lookup so accounts created before normalization existed
// (stored with whatever casing/spaces the user typed) still match.
export const findUserByEmail = (email) => {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  return User.findOne({
    where: where(fn('lower', fn('trim', col('email'))), normalized),
  });
};

// ─── Password rules ──────────────────────────────────────────────────────────

// Matches the frontend's PasswordStrength/validations minimum (8 chars).
// Max 72 because bcrypt silently ignores everything past 72 bytes.
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 72;
export const isValidPassword = (password) =>
  typeof password === 'string' &&
  password.length >= PASSWORD_MIN &&
  Buffer.byteLength(password, 'utf8') <= PASSWORD_MAX;

// ─── Email confirmation policy ───────────────────────────────────────────────

// Confirmation is only enforced when explicitly enabled AND an email
// provider that can actually deliver is configured. Requiring it without a
// working provider is exactly what locked every new user out (account
// created → confirmation email never sent → login blocked → cron deletes
// the account 30 min later).
export const isEmailConfirmationRequired = () =>
  process.env.REQUIRE_EMAIL_CONFIRMATION === 'true' && isEmailConfigured();

// ─── Role ────────────────────────────────────────────────────────────────────

// Public registration can only ever create respondents. The role used to be
// taken straight from the request body, so anyone could POST role:"admin".
export const PUBLIC_SIGNUP_ROLE = 'user';

export const normalizeRole = (role) =>
  typeof role === 'string' && role.trim() ? role.trim().toLowerCase() : PUBLIC_SIGNUP_ROLE;
