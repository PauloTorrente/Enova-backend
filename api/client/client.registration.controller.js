import * as clientService from './client.service.js';

// Client registration with email confirmation
export const register = async (req, res) => {
  try {
    const { companyName, contactEmail, password, industry, contactName, phone } = req.body;

    const newClient = await clientService.registerClient({
      companyName, contactEmail, password, industry, contactName, phone
    });
    const requiresConfirmation = Boolean(newClient?.requiresConfirmation);

    res.status(201).json({
      message: requiresConfirmation
        ? 'Registration successful! Please check your email.'
        : 'Registration successful! You can log in now.',
      requiresConfirmation,
    });
  } catch (error) {
    console.error(`[client.registration] register failed (company=${req.body?.companyName}):`, error.message);
    res.status(400).json({ message: error.message });
  }
};
