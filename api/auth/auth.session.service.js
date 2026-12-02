import bcryptjs from 'bcryptjs';
import jwt from 'jsonwebtoken';
import User from '../users/users.model.js';
import { generateCsrfToken } from '../../middlewares/auth.cookies.util.js';
import { AuthError } from './auth.errors.js';
import { findUserByEmail, isEmailConfirmationRequired, normalizeRole } from './auth.policy.js';

const ACCESS_EXPIRES_IN = '1h';
const REFRESH_EXPIRES_IN = '7d';

const INVALID_CREDENTIALS = () =>
  new AuthError(401, 'INVALID_CREDENTIALS', 'The email or password may be incorrect.');

const getJwtSecret = () => {
  if (!process.env.JWT_SECRET) {
    // Misconfiguration, not a user error — surfaces as a 500 with a clear log.
    throw new Error('JWT_SECRET is not set');
  }
  return process.env.JWT_SECRET;
};

const signTokens = (user, { includeRefresh = true } = {}) => {
  const secret = getJwtSecret();
  const csrfToken = generateCsrfToken();
  const payload = {
    userId: user.id,
    email: user.email,
    role: normalizeRole(user.role),
    csrf: csrfToken,
  };

  const token = jwt.sign(payload, secret, { expiresIn: ACCESS_EXPIRES_IN });
  const refreshToken = includeRefresh
    ? jwt.sign({ ...payload, type: 'refresh' }, secret, { expiresIn: REFRESH_EXPIRES_IN })
    : undefined;

  return { token, refreshToken, csrfToken };
};

// Verifies credentials and issues a short-lived access token plus a
// longer-lived refresh token.
export const login = async (email, password) => {
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    throw new AuthError(400, 'MISSING_CREDENTIALS', 'Email and password are required.');
  }

  const user = await findUserByEmail(email);

  // Same response for "no such user", "soft-deleted" and "wrong password",
  // so the endpoint can't be used to check which emails are registered.
  if (!user || user.deleted || !user.password) {
    throw INVALID_CREDENTIALS();
  }

  let isPasswordValid = false;
  try {
    isPasswordValid = await bcryptjs.compare(password, user.password);
  } catch {
    // Malformed hash in the DB — treat as a failed login, not a crash.
    console.error(`[auth.session] bcrypt compare failed for user ${user.id} (malformed hash?)`);
  }
  if (!isPasswordValid) {
    throw INVALID_CREDENTIALS();
  }

  // Checked only after the password, so this message can't be used to
  // probe which emails exist.
  if (!user.isConfirmed) {
    if (isEmailConfirmationRequired()) {
      throw new AuthError(403, 'EMAIL_NOT_CONFIRMED', 'Please confirm your email before logging in.');
    }
    // Confirmation isn't enforced right now (no working email provider) —
    // don't keep users locked out of accounts created while it was.
    await user.update({ isConfirmed: true, confirmationToken: null });
  }

  return signTokens(user);
};

// Exchanges a valid refresh token for a new short-lived access token.
// Re-reads the user so a deleted/disabled account stops getting tokens.
export const refreshToken = async (oldRefreshToken) => {
  let decoded;
  try {
    decoded = jwt.verify(oldRefreshToken, getJwtSecret());
  } catch (error) {
    if (error.message === 'JWT_SECRET is not set') throw error;
    // Don't log the token or the verify detail — both help forgery.
    throw new AuthError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token.');
  }

  // Only refresh tokens may be exchanged — an access token must not be able
  // to mint new access tokens forever. Refresh tokens issued before the
  // `type` claim existed are recognized by their 7-day lifetime (access
  // tokens live 1h), so already-logged-in users aren't kicked out.
  const lifetimeSec = (decoded?.exp ?? 0) - (decoded?.iat ?? 0);
  const isRefreshToken = decoded?.type === 'refresh' || (!decoded?.type && lifetimeSec > 2 * 60 * 60);
  if (!isRefreshToken) {
    throw new AuthError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token.');
  }

  const user = decoded?.userId ? await User.findByPk(decoded.userId) : null;
  if (!user || user.deleted) {
    throw new AuthError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token.');
  }

  const { token, csrfToken } = signTokens(user, { includeRefresh: false });
  return { token, csrfToken };
};
