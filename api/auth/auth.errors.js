// Typed errors for the auth flows. Controllers used to map errors by
// comparing error.message strings, so any rewording silently turned a 401
// into a 500. Now each expected failure carries its own HTTP status and a
// stable machine-readable `code` the frontend can switch on.
export class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

export const sendAuthError = (res, error, fallbackMessage, logPrefix) => {
  if (error instanceof AuthError) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }
  console.error(`${logPrefix} unexpected error:`, error?.stack || error);
  return res.status(500).json({ code: 'INTERNAL_ERROR', message: fallbackMessage });
};
