import * as authService from './auth.service.js';
import { sendAuthError } from './auth.errors.js';
import { normalizeEmail } from './auth.policy.js';

// Register a new user. `role` from the body is intentionally ignored — the
// service always creates a regular respondent.
export const register = async (req, res) => {
  const body = req.body || {};

  try {
    const { user, requiresConfirmation } = await authService.register(body);

    res.status(201).json({
      message: requiresConfirmation
        ? 'User registered successfully! Please check your email to confirm your account.'
        : 'User registered successfully! You can log in now.',
      requiresConfirmation,
      // Only non-sensitive fields — never the password hash or tokens.
      user: { id: user.id, email: user.email, role: user.role },
    });
  } catch (error) {
    // Email only (not password/personal fields).
    console.warn(`[auth.registration] register failed (email=${normalizeEmail(body.email)}): ${error.code || error.message}`);
    return sendAuthError(res, error, 'Error registering user. Please try again later.', '[auth.registration]');
  }
};

// POST /auth/resend-confirmation — body: { email }
export const resendConfirmation = async (req, res) => {
  try {
    const result = await authService.resendConfirmation(req.body?.email);
    res.status(200).json(result);
  } catch (error) {
    return sendAuthError(res, error, 'Could not resend the confirmation email.', '[auth.registration.resend]');
  }
};
