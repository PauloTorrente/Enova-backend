import express from 'express';
import {
  register,
  confirm,
  login,
  logout,
  getClient,
  getAllClients,
  getAdminDashboard,
  forgotPassword,
  resetPassword,
  validateResetToken
} from './client.controller.js';
import { 
  authenticateClient, 
  refreshClientToken,
  authenticateClientAdmin  
} from '../../middlewares/client.auth.middleware.js';

import { rateLimit } from '../../middlewares/rateLimit.middleware.js';

// Create a new router instance
const router = express.Router();

// Brute-force protection for the company (Enova Pulse) auth endpoints —
// same approach as api/auth/auth.router.js. Keyed by email so a shared IP
// (office NAT) doesn't lock out a whole company.
const MIN = 60 * 1000;
const byClientEmail = (req) => String(req.body?.contactEmail || '').trim().toLowerCase();
const clientLoginLimiter = rateLimit({ name: 'client-login', windowMs: 15 * MIN, max: 10, keyFn: byClientEmail,
  message: 'Too many login attempts. Please wait 15 minutes and try again.' });
const clientLoginIpLimiter = rateLimit({ name: 'client-login-ip', windowMs: 15 * MIN, max: 300 });
const clientRegisterLimiter = rateLimit({ name: 'client-register', windowMs: 60 * MIN, max: 30 });
const clientForgotLimiter = rateLimit({ name: 'client-forgot', windowMs: 60 * MIN, max: 5, keyFn: byClientEmail });
const clientResetLimiter = rateLimit({ name: 'client-reset', windowMs: 15 * MIN, max: 30 });

// Route for client registration
router.post('/register', clientRegisterLimiter, register);

// Route for email confirmation (using token from confirmation email)
router.get('/confirm/:token', confirm);

// Route for client login (sets JWT cookies)
router.post('/login', clientLoginIpLimiter, clientLoginLimiter, login);

// Route for client logout (clears the auth cookies)
router.post('/logout', logout);

// Route for password reset request
router.post('/forgot-password', clientForgotLimiter, forgotPassword);

// Route for password reset with token
router.post('/reset-password/:token', clientResetLimiter, resetPassword);

// Route to validate reset token
router.get('/validate-reset-token/:token', clientResetLimiter, validateResetToken);

// Route for refreshing access token using refresh token
router.post('/refresh-token', refreshClientToken);

// Route to get current client profile (uses authenticateClient middleware)
router.get('/me', authenticateClient, getClient);

// Route to get ALL clients in the system (admin only)
router.get('/admin/all-clients', authenticateClientAdmin, getAllClients);

// Route to get admin dashboard with system statistics
router.get('/admin/dashboard', authenticateClientAdmin, getAdminDashboard);

// Export the configured router
export default router;
