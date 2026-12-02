import * as usersService from './users.service.js';
import * as paymentsService from '../payments/payments.service.js';
import { sanitizeUser } from './users.sanitize.util.js';

// Fields a profile update is allowed to touch — shared by updateUser
// (admin/self editing another profile by ID) and updateCurrentUser
// (self editing via /users/me).
const EDITABLE_PROFILE_FIELDS = [
  'firstName', 'lastName', 'gender', 'age', 'phone_number', 'city',
  'residentialArea', 'purchaseResponsibility', 'childrenCount', 'childrenAges', 'educationLevel',
  // Filtro Preliminar additions
  'country', 'postalCode', 'birthYear', 'educationCode', 'occupation', 'hasChildren'
];

const pickEditableFields = (body) => {
  const updatedData = {};
  for (const key of EDITABLE_PROFILE_FIELDS) {
    if (body[key] !== undefined) updatedData[key] = body[key];
  }
  return updatedData;
};

// Gets a single user by ID — full record for admins, public fields only
// for everyone else (e.g. a user looking up another respondent's profile).
export const getUserById = async (req, res) => {
  const { id } = req.params;
  const requester = req.user;

  try {
    const user = await usersService.getUserById(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Admins get every profile field, but never credentials/secrets.
    res.json(sanitizeUser(user));
  } catch (error) {
    console.error(`[users.profile] getUserById failed (id=${id}):`, error.message);
    res.status(500).json({ message: 'Error fetching user' });
  }
};

// Admin (or an admin editing someone else) updating a profile by ID.
export const updateUser = async (req, res) => {
  const { id } = req.params;
  const requester = req.user;

  if (requester.role !== 'admin' && requester.userId !== Number(id)) {
    return res.status(403).json({ message: 'Forbidden: you can only edit your own profile.' });
  }

  try {
    const updatedUser = await usersService.updateUser(id, pickEditableFields(req.body));
    if (!updatedUser) return res.status(404).json({ message: 'User not found' });
    res.json(sanitizeUser(updatedUser));
  } catch (error) {
    console.error(`[users.profile] updateUser failed (id=${id}):`, error.message);
    res.status(500).json({ message: 'Error updating user' });
  }
};

// The logged-in user updating their own profile via /users/me.
export const updateCurrentUser = async (req, res) => {
  const userId = req.user.userId;
  const updatedData = pickEditableFields(req.body);

  // Server-side guard for the phone (WhatsApp surveys depend on it): must be
  // E.164 — "+" then 8–15 digits, no leading 0 after the "+". Catches what a
  // broken/old client might send (e.g. "+04121234567" from a local number
  // typed without a country). Empty clears it.
  if (Object.prototype.hasOwnProperty.call(updatedData, 'phone_number')) {
    const raw = updatedData.phone_number;
    if (raw === null || raw === '') {
      updatedData.phone_number = null;
    } else if (typeof raw !== 'string' || !/^\+[1-9]\d{7,14}$/.test(raw.replace(/[\s()-]/g, ''))) {
      return res.status(400).json({ code: 'INVALID_PHONE', message: 'Invalid phone number. Include the country code, e.g. +58 412 1234567.' });
    } else {
      updatedData.phone_number = raw.replace(/[\s()-]/g, '');
    }
  }

  if ('phone_number' in updatedData) {
    updatedData.phone_number = updatedData.phone_number
      ? String(updatedData.phone_number).replace(/[^0-9+]/g, '')
      : null;
  }

  try {
    const updatedUser = await usersService.updateUser(userId, updatedData);
    if (!updatedUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    // "Completa tu registro y vas a ganar X" — one-time reward the instant
    // the basic profile (phone + gender) becomes complete, and a second
    // one-time reward once the Filtro Preliminar step (country, postal
    // code, birth year, education, occupation) becomes complete too. A
    // single PATCH could complete either, both, or neither — never blocks
    // the profile update itself if either reward call fails.
    let basicRewardJustPaid = 0;
    try {
      basicRewardJustPaid = await paymentsService.payBasicProfileCompletionReward(updatedUser);
    } catch (rewardError) {
      console.error(`[users.profile] payBasicProfileCompletionReward failed (userId=${userId}):`, rewardError.message);
    }

    let filtroPreliminarRewardJustPaid = 0;
    try {
      filtroPreliminarRewardJustPaid = await paymentsService.payFiltroPreliminarCompletionReward(updatedUser);
    } catch (rewardError) {
      console.error(`[users.profile] payFiltroPreliminarCompletionReward failed (userId=${userId}):`, rewardError.message);
    }

    const rewardJustPaid = basicRewardJustPaid + filtroPreliminarRewardJustPaid;

    const { phone_number, ...safeUser } = sanitizeUser(updatedUser);
    safeUser.hasphone_number = !!phone_number;
    safeUser.walletBalance = (updatedUser.walletBalance || 0) + rewardJustPaid;
    if (basicRewardJustPaid) safeUser.basicProfileRewardJustPaid = basicRewardJustPaid;
    if (filtroPreliminarRewardJustPaid) safeUser.filtroPreliminarRewardJustPaid = filtroPreliminarRewardJustPaid;

    res.json(safeUser);
  } catch (error) {
    console.error(`[users.profile] updateCurrentUser failed (userId=${userId}):`, error.message);
    res.status(400).json({
      message: 'Validation error',
      errors: error.errors?.map(err => err.message) || [error.message]
    });
  }
};
