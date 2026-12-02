import * as authService from './auth.service.js';
import { setAuthCookies, clearAuthCookies, extractRefreshToken } from '../../middlewares/auth.cookies.util.js';
import { sendAuthError } from './auth.errors.js';
import { normalizeEmail } from './auth.policy.js';

const ACCESS_MAX_AGE_MS = 60 * 60 * 1000; // 1h, matches the access token's expiresIn
const REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7d, matches the refresh token's expiresIn
const REFRESH_PATH = '/api/auth/refresh-token';

// User login.
//
// Tokens are set as httpOnly cookies AND returned in the body.
// The cookies are the preferred path, but Safari (iOS and macOS) blocks
// ALL third-party cookies by default, and enova-backend.onrender.com is a
// different site from opinacash.com — so on every iPhone the cookies were
// silently dropped, /users/me came back 401, and login "failed" right after
// a successful password check. The body tokens let the frontend fall back
// to an Authorization: Bearer header (see middlewares/auth.cookies.util.js).
// Definitive fix: serve the API from a subdomain like api.opinacash.com so
// the cookies become first-party.
export const login = async (req, res) => {
  const { email, password } = req.body || {};

  try {
    const { token, refreshToken, csrfToken } = await authService.login(email, password);
    setAuthCookies(res, {
      accessToken: token,
      accessMaxAgeMs: ACCESS_MAX_AGE_MS,
      refreshToken,
      refreshMaxAgeMs: REFRESH_MAX_AGE_MS,
      refreshPath: REFRESH_PATH,
      csrfToken,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      message: 'Login successful!',
      csrfToken,
      accessToken: token,
      refreshToken,
      expiresIn: ACCESS_MAX_AGE_MS / 1000,
    });
  } catch (error) {
    console.warn(`[auth.session] login failed (email=${normalizeEmail(email)}): ${error.code || error.message}`);
    return sendAuthError(res, error, 'Internal server error. Please try again later.', '[auth.session.login]');
  }
};

// Refresh the access token using the refresh token cookie, or a
// refreshToken in the body (Safari fallback / non-browser callers).
export const refreshToken = async (req, res) => {
  const oldRefreshToken = extractRefreshToken(req);

  if (!oldRefreshToken || typeof oldRefreshToken !== 'string') {
    return res.status(400).json({ code: 'REFRESH_TOKEN_REQUIRED', message: 'Refresh token is required.' });
  }

  try {
    const { token: newToken, csrfToken } = await authService.refreshToken(oldRefreshToken);
    setAuthCookies(res, { accessToken: newToken, accessMaxAgeMs: ACCESS_MAX_AGE_MS, csrfToken });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      message: 'Token refreshed successfully!',
      csrfToken,
      accessToken: newToken,
      expiresIn: ACCESS_MAX_AGE_MS / 1000,
    });
  } catch (error) {
    return sendAuthError(res, error, 'Internal server error. Please try again later.', '[auth.session.refresh]');
  }
};

// Clears the auth cookies. Stateless JWTs can't be revoked server-side, but
// clearing the cookies still ends the session for this browser (the
// frontend also drops its in-memory/bearer copies).
export const logout = (_req, res) => {
  clearAuthCookies(res, { refreshPath: REFRESH_PATH });
  res.status(200).json({ message: 'Logged out.' });
};
