// Small in-memory, fixed-window rate limiter — no extra dependency.
//
// Good enough for a single Render instance (state resets on restart, and is
// not shared between instances; move to Redis if the service ever scales
// horizontally).
//
// Client IP: Render sits behind Cloudflare plus several internal proxies,
// so req.ip (even with trust proxy) can be a proxy address shared by every
// user — which would turn a per-IP limit into a GLOBAL one. Cloudflare sets
// CF-Connecting-IP to the real client (and overwrites any client-supplied
// value), so prefer it. Limits keyed on the email are the primary defense
// anyway; the per-IP ones are deliberately generous.
export const clientIp = (req) => {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const tci = req.headers['true-client-ip'];
  if (typeof tci === 'string' && tci.trim()) return tci.trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
};

const buckets = new Map();

// Periodically drop expired buckets so the map can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, 60_000).unref();

/**
 * @param {object} opts
 * @param {string} opts.name       Namespace for the bucket key.
 * @param {number} opts.windowMs   Window length.
 * @param {number} opts.max        Max requests per key per window.
 * @param {(req) => string} [opts.keyFn] Extra key part (e.g. the email).
 * @param {string} [opts.message]
 */
export const rateLimit = ({ name, windowMs, max, keyFn, message }) => (req, res, next) => {
  try {
    const extra = keyFn ? String(keyFn(req) || '') : '';
    const key = `${name}:${clientIp(req)}:${extra}`;
    const now = Date.now();

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    const remaining = Math.max(0, max - bucket.count);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));

    if (bucket.count > max) {
      const retryAfterSec = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        code: 'RATE_LIMITED',
        message: message || 'Too many attempts. Please wait a few minutes and try again.',
        retryAfterSeconds: retryAfterSec,
      });
    }
  } catch (error) {
    // A limiter bug must never take the endpoint down with it.
    console.error('[rateLimit] limiter error, letting request through:', error.message);
  }
  next();
};
