// ─────────────────────────────────────────────────────────────────────────────
// Server-wide safety net. Imported FIRST in index.js.
//
// 1. Async errors: Express 4 does not catch a rejected promise from an
//    `async` route/middleware — the request just hangs until the client
//    gives up (endless spinner) and Node logs an unhandled rejection.
//    We wrap every layer's handler so a rejection goes to next(err) and
//    the global error handler answers with JSON. Covers every route,
//    including ones written in the future.
// 2. Request deadline: if nothing has answered after N seconds, send a 504
//    so the client can retry instead of waiting forever. Late writes from
//    the slow handler are then ignored instead of throwing.
// ─────────────────────────────────────────────────────────────────────────────
import Layer from 'express/lib/router/layer.js';

const originalHandle = Layer.prototype.handle_request;
if (!Layer.prototype.__asyncSafe) {
  Layer.prototype.handle_request = function handleRequestSafe(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return originalHandle.call(this, req, res, next); // error middleware
    try {
      const ret = fn(req, res, next);
      if (ret && typeof ret.catch === 'function') {
        ret.catch((err) => next(err || new Error('Rejected with no error')));
      }
    } catch (err) {
      next(err);
    }
  };
  Layer.prototype.__asyncSafe = true;
}

// Slow-but-legitimate endpoints (AI, exports, uploads) get more time.
const SLOW_ROUTE = /\/(ask-ai|evaluate-ai|export|analytics|media\/upload|alertas\/recalcular)/;

export const requestDeadline = ({ defaultMs = 30_000, slowMs = 90_000 } = {}) => (req, res, next) => {
  const ms = SLOW_ROUTE.test(req.originalUrl) ? slowMs : defaultMs;
  const timer = setTimeout(() => {
    if (res.headersSent) return;
    console.error(`⏱️  Request deadline (${ms}ms) hit: ${req.method} ${req.originalUrl}`);
    // 504 (not 503): the frontend auto-retries 502/503 (server waking up)
    // but must NOT re-run a request that already took this long.
    res.status(504).json({ code: 'TIMEOUT', message: 'The server took too long to respond. Please try again.' });
    res.locals.timedOut = true;
    // Swallow the slow handler's eventual response instead of crashing it.
    const noop = () => res;
    res.json = noop; res.send = noop; res.status = () => res; res.set = () => res; res.setHeader = () => res;
  }, ms);
  timer.unref?.();
  const clear = () => clearTimeout(timer);
  res.on('finish', clear);
  res.on('close', clear);
  next();
};

// 3. 5xx response scrubber. Many controllers answer
//    `{ message, error: error.message }` — on a server error that leaks DB
//    internals (table/column names, SQL, hostnames) to the browser. For any
//    5xx we drop `error`/`debug`/`stack` and replace a `message` that looks
//    like an internal error with a generic one. 4xx bodies are untouched
//    (they're meant for the user). Nothing is lost: controllers already log
//    the real error server-side.
const INTERNAL_PATTERN = /sequelize|relation "|column "|syntax error|violates|ECONN|ETIMEDOUT|ENOTFOUND|getaddrinfo|Cannot read propert|is not a function|undefined|null value|duplicate key|timeout exceeded|SSL|pg_/i;

export const scrubServerErrors = (req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 500 && body && typeof body === 'object' && !Array.isArray(body)) {
      const clean = { ...body };
      for (const key of ['error', 'debug', 'stack', 'details', 'errorName', 'sql']) {
        if (key in clean && typeof clean[key] !== 'boolean') delete clean[key];
      }
      if (typeof clean.message === 'string' && INTERNAL_PATTERN.test(clean.message)) {
        clean.message = 'Something went wrong on our side. Please try again.';
      }
      return originalJson(clean);
    }
    return originalJson(body);
  };
  next();
};
