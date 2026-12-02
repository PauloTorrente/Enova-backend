import User from './users.model.js';
import * as usersRepo from './users.repository.js';
import crypto from 'crypto';
import bcryptjs from 'bcryptjs';
import transporter from '../../config/nodemailer.config.js';

// Register a new user and send confirmation email
export async function register({ email, password, role, firstName, lastName }) {
  const confirmationToken = crypto.randomBytes(20).toString('hex');  // Generate a random token for user confirmation
  const hashedPassword = await bcryptjs.hash(password, 10);  // Encrypt password using bcryptjs

  const newUser = {
    email,
    password: hashedPassword,
    role,
    firstName,
    lastName,
    deleted: false,
    isConfirmed: false,
    confirmationToken,
    createdAt: new Date(),
    walletBalance: 0,
  };

  const user = await usersRepo.create(newUser);

  // Link for user to confirm their registration
  const confirmationUrl = `https://enova-backend.onrender.com/api/users/confirm/${confirmationToken}`;
  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to: email,
    subject: 'Confirma tu registro',
    text: `Por favor, confirma tu registro siguiendo este enlace: ${confirmationUrl}`,
    html: `<b>Por favor, confirma tu registro siguiendo este enlace:</b> <a href="${confirmationUrl}">${confirmationUrl}</a>`,
  });

  return user;
}

export const getUserById = async (id) => {
  return await usersRepo.getById(id);  // Fetch user by ID
};

export const updateUser = async (id, updatedData) => {
  return await usersRepo.update(id, updatedData);  // Update user details
};

// Atomic: a single `wallet_balance = wallet_balance + amount` in SQL, so two
// concurrent credits can't overwrite each other (the old read-then-write
// version lost one of them).
export const updateWalletBalance = async (id, amount) => {
  const by = Number(amount);
  if (!Number.isFinite(by)) throw new Error('Invalid wallet amount');
  await User.increment('walletBalance', { by, where: { id } });
  return await User.findByPk(id);
};

export const getAllUsers = async (filters) => {
  return await usersRepo.getAll(filters);
};

export const updateUserScore = async (id, points) => {
  return await usersRepo.updateScore(id, points);
};

export const deleteUser = async (id) => {
  return await usersRepo.softDelete(id);
};
