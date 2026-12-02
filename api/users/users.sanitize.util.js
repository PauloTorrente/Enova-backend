// Fields that must never leave the server, whoever is asking. Centralized
// because each endpoint used to strip its own (different, incomplete) list:
// /users/me returned whatsappOtpCode — so a user could read their own
// WhatsApp verification code from the API and "verify" a number they
// don't own — and PATCH /users/me returned the live resetPasswordToken.
const SECRET_FIELDS = [
  'password',
  'confirmationToken',
  'resetPasswordToken',
  'resetPasswordExpires',
  'whatsappOtpCode',
  'whatsappOtpExpires',
];

export const sanitizeUser = (user) => {
  if (!user) return user;
  const json = typeof user.toJSON === 'function' ? user.toJSON() : { ...user };
  for (const field of SECRET_FIELDS) delete json[field];
  return json;
};
