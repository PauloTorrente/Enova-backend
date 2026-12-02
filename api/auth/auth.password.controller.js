import * as passwordService from './password.service.js';
import { sendAuthError } from './auth.errors.js';

// Request password reset for a user
export const requestPasswordReset = async (req, res) => {
  try {
    const result = await passwordService.requestPasswordReset(req.body?.email);
    res.status(200).json(result);
  } catch (error) {
    return sendAuthError(res, error, 'Failed to process password reset request', '[auth.password.request]');
  }
};

// Reset user password using a valid token. Never log the token — it's a
// live credential until it expires.
export const resetPassword = async (req, res) => {
  const { token, newPassword } = req.body || {};
  try {
    const result = await passwordService.resetPassword(token, newPassword);
    res.status(200).json(result);
  } catch (error) {
    return sendAuthError(res, error, 'Failed to reset password', '[auth.password.reset]');
  }
};
