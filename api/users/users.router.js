import express from 'express';
import {
  getUserById, updateUser, updateCurrentUser, confirmUser,
  getAllUsers, deleteUser, getWalletBalance, updateUserScore
} from './users.controller.js';
import { authenticateUser, authenticateAdmin, authenticateClient } from '../../middlewares/auth.middleware.js';
import { getUserRanking } from './users.ranking.controller.js';
import User from './users.model.js';
import { sanitizeUser } from './users.sanitize.util.js';

const router = express.Router();

// Fetch the current user's profile. Inlined here (rather than a
// controller function) since it's a thin wrapper with no reuse elsewhere.
router.get('/me', authenticateUser, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Strip credentials/secrets (incl. the WhatsApp OTP) before returning.
    const json = sanitizeUser(user);

    json.hasphone_number = !!json.phone_number;
    json.score = json.score || 0;

    return res.status(200).json(json);
  } catch (error) {
    console.error(`[users.router] GET /me failed (userId=${req.user?.userId}):`, error.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

// Update the current logged-in user's profile.
router.patch('/me', authenticateUser, updateCurrentUser);

// Top respondents by loyalty score — for Enova Pulse's leaderboard. Must
// come before the "/:id" route below, or "ranking" would be parsed as an id.
router.get('/ranking', authenticateClient, getUserRanking);

// List all users (supports optional query filters).
router.get('/', authenticateAdmin, getAllUsers);

// Retrieve a specific user by ID.
router.get('/:id', authenticateAdmin, getUserById);

// Update another user's profile (self or admin).
router.patch('/:id', authenticateUser, updateUser);

// Soft-delete a user (admin only).
router.delete('/:id', authenticateAdmin, deleteUser);

// Confirm a user's email via token.
router.get('/confirm/:token', confirmUser);

// Get wallet balance for a specific user.
// Was completely unauthenticated — anyone could read any user's balance by
// iterating ids. Now: the user themself or an admin.
router.get('/:id/wallet', authenticateUser, (req, res, next) => {
  const isSelf = Number(req.user?.userId) === Number(req.params.id);
  if (!isSelf && req.user?.role?.toLowerCase() !== 'admin') {
    return res.status(403).json({ message: 'Forbidden' });
  }
  next();
}, getWalletBalance);

// Update a user's loyalty score (admin only).
router.patch('/:id/score', authenticateAdmin, updateUserScore);

export default router;
