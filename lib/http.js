export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Wraps an async route so thrown errors reach the error handler.
export const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Validates req.body against a Joi schema; returns the cleaned value.
export function validate(schema, data) {
  const { error, value } = schema.validate(data, { abortEarly: true, stripUnknown: true });
  if (error) throw new HttpError(400, error.details[0].message.replace(/"/g, ""));
  return value;
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON body" });
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
}

// Small in-memory rate limiter: max `limit` hits per `windowMs` per IP + route.
export function rateLimit({ limit, windowMs }) {
  const hits = new Map();
  return (req, res, next) => {
    const key = `${req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset < now) {
      hits.set(key, { count: 1, reset: now + windowMs });
      return next();
    }
    if (++entry.count > limit) {
      res.set("Retry-After", Math.ceil((entry.reset - now) / 1000));
      return res.status(429).json({ error: "Too many attempts. Please wait a minute and try again." });
    }
    next();
  };
}
