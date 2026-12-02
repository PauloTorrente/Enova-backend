import express from 'express'; 
import {
  register,
  resendConfirmation,
  login,
  refreshToken,
  logout,
  requestPasswordReset,
  resetPassword
} from './auth.controller.js';
import { authenticateUser, authenticateAdmin } from '../../middlewares/auth.middleware.js';
import { sendOtp as sendWhatsappOtp, verifyOtp as verifyWhatsappOtp } from './auth.whatsapp.controller.js';
import { rateLimit } from '../../middlewares/rateLimit.middleware.js';
import { normalizeEmail } from './auth.policy.js';

const router = express.Router(); 

const MIN = 60 * 1000;
const byEmail = (req) => normalizeEmail(req.body?.email);

// Brute-force protection. Per IP+email for login (so one shared IP — e.g. a
// mobile carrier NAT — doesn't lock out everyone), plus a looser per-IP cap.
const loginLimiter = rateLimit({ name: 'login', windowMs: 15 * MIN, max: 10, keyFn: byEmail,
  message: 'Too many login attempts. Please wait 15 minutes and try again.' });
const loginIpLimiter = rateLimit({ name: 'login-ip', windowMs: 15 * MIN, max: 300 });
const registerLimiter = rateLimit({ name: 'register', windowMs: 60 * MIN, max: 30, keyFn: byEmail });
const registerIpLimiter = rateLimit({ name: 'register-ip', windowMs: 60 * MIN, max: 300 });
const forgotLimiter = rateLimit({ name: 'forgot', windowMs: 60 * MIN, max: 5, keyFn: byEmail,
  message: 'Too many password reset requests. Please wait an hour and try again.' });
const resetLimiter = rateLimit({ name: 'reset', windowMs: 15 * MIN, max: 60 });
const refreshLimiter = rateLimit({ name: 'refresh', windowMs: 5 * MIN, max: 600 });
// Runs after authenticateUser, keyed by user id: 10 tries per 15 min per
// account makes brute-forcing a 6-digit code infeasible.
const otpLimiter = rateLimit({ name: 'otp', windowMs: 15 * MIN, max: 10, keyFn: (req) => req.user?.userId });

// Route for user registration
router.post('/register', registerIpLimiter, registerLimiter, register);

// Route for re-sending the email confirmation link
const resendLimiter = rateLimit({ name: 'resend-confirm', windowMs: 60 * MIN, max: 5, keyFn: byEmail,
  message: 'Too many confirmation emails requested. Please wait an hour and try again.' });
router.post('/resend-confirmation', resendLimiter, resendConfirmation);

// Route for user login
router.post('/login', loginIpLimiter, loginLimiter, login);

// Route for handling refresh tokens
router.post('/refresh-token', refreshLimiter, refreshToken);

// Route for logging out (clears the auth cookies)
router.post('/logout', logout);

// Route for requesting password reset
router.post('/forgot-password', forgotLimiter, requestPasswordReset);

// Route for resetting password with valid token
router.post('/reset-password', resetLimiter, resetPassword);

// Filtro Preliminar: verify the respondent's WhatsApp number (payment rail)
router.post('/whatsapp/send-otp', authenticateUser, otpLimiter, sendWhatsappOtp);
router.post('/whatsapp/verify-otp', authenticateUser, otpLimiter, verifyWhatsappOtp);

// Route that requires authentication
router.get('/profile', authenticateUser, (req, res) => {
  // Logic for profile fetching here
  res.json({ message: 'This is your profile', user: req.user });
});

// Route for admin-only actions (example)
router.post('/admin-action', authenticateAdmin, (req, res) => {
  // Logic for admin action
  res.json({ message: 'Admin action performed' });
});

export default router;
