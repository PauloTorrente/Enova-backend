import User from './users.model.js';

// Generous on purpose: confirmation emails can land in spam or be opened a
// day later. Matches the default grace period of cleanUnconfirmedUsers.js.
const CONFIRMATION_TOKEN_TTL_MS =
  Math.max(1, Number(process.env.UNCONFIRMED_USER_TTL_HOURS) || 72) * 60 * 60 * 1000;

// Confirms a user's email from the link sent at registration.
export const confirmUser = async (req, res) => {
  const { token } = req.params;

  if (typeof token !== 'string' || !/^[a-f0-9]{20,128}$/i.test(token)) {
    return res.status(400).json({ code: 'INVALID_TOKEN', message: 'Invalid or expired token' });
  }

  try {
    const user = await User.findOne({ where: { confirmationToken: token } });
    if (!user) {
      return res.status(400).json({ code: 'INVALID_TOKEN', message: 'Invalid or expired token' });
    }

    if (user.isConfirmed) {
      return res.status(200).json({ code: 'ALREADY_CONFIRMED', message: 'User confirmed successfully' });
    }

    // New tokens (52 hex chars) carry their own issue time in the last 12
    // chars — so a resent link has a fresh expiry. Old 40-char tokens fall
    // back to the account's createdAt.
    const issuedAt = token.length === 52 ? parseInt(token.slice(40), 16) : new Date(user.createdAt).getTime();
    const isExpired = !Number.isFinite(issuedAt) || Date.now() - issuedAt > CONFIRMATION_TOKEN_TTL_MS;
    if (isExpired) {
      return res.status(400).json({ code: 'TOKEN_EXPIRED', message: 'Token has expired' });
    }

    // The token is kept (not nulled) so opening the same link again — very
    // common: double tap, email app preview, reopening later — answers
    // "already confirmed" instead of a scary "invalid token" error. It can
    // only ever confirm this same account, so keeping it is harmless.
    user.isConfirmed = true;
    await user.save();

    return res.status(200).json({ code: 'CONFIRMED', message: 'User confirmed successfully' });
  } catch (error) {
    console.error('[users.confirmation] confirmUser failed:', error.message);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Error confirming user' });
  }
};
