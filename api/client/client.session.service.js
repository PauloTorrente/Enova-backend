import bcryptjs from 'bcryptjs';
import jwt from 'jsonwebtoken';
import Client from './client.model.js';
import { generateCsrfToken } from '../../middlewares/auth.cookies.util.js';
import { isEmailConfirmationRequired } from '../auth/auth.policy.js';

// Authenticates a client and issues session tokens. Tracks failed
// attempts (loginAttempts/lastFailedAttempt) for abuse monitoring, and
// resets that counter on a successful login.
export const loginClient = async (contactEmail, password) => {
  try {
    const client = await Client.findOne({
      where: { contactEmail },
      attributes: { include: ['password'] }
    });

    if (!client) {
      throw new Error('Invalid credentials');
    }
    if (typeof password !== 'string' || !client.password) {
      throw new Error('Invalid credentials');
    }
    const isPasswordValid = await bcryptjs.compare(password, client.password).catch(() => false);
    if (!isPasswordValid) {
      await client.update({
        loginAttempts: (client.loginAttempts || 0) + 1,
        lastFailedAttempt: new Date()
      });
      throw new Error('Invalid credentials');
    }

    // Checked after the password so it can't reveal which emails exist.
    if (!client.isConfirmed) {
      if (isEmailConfirmationRequired()) {
        throw new Error('Please confirm your email first');
      }
      // Confirmation not enforced (no working email provider) — unlock
      // companies stuck from when it was.
      await client.update({ isConfirmed: true });
    }

    const csrfToken = generateCsrfToken();
    const tokenPayload = {
      clientId: client.id,
      email: client.contactEmail,
      role: 'client',
      company: client.companyName,
      csrf: csrfToken
    };

    const [token, refreshToken] = await Promise.all([
      jwt.sign(tokenPayload, process.env.JWT_SECRET, { expiresIn: '1h' }),
      jwt.sign(tokenPayload, process.env.JWT_SECRET, { expiresIn: '7d' })
    ]);

    await client.update({ lastLogin: new Date(), loginAttempts: 0 });

    // Never return credentials/secrets in the login body.
    const {
      password: _p, confirmationToken: _c, resetPasswordToken: _r, resetPasswordExpires: _e,
      ...clientData
    } = client.toJSON();
    return { ...clientData, token, refreshToken, csrfToken };
  } catch (error) {
    console.error(`[client.session] loginClient failed (email=${contactEmail}):`, error.message);
    throw error;
  }
};
