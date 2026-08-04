export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Wraps an async route so rejected promises reach the error middleware. */
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function errorHandler(err, req, res, _next) {
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', req.method, req.originalUrl, err);
  res.status(status).json({
    error: err.message || 'Internal server error',
    ...(err.details ? { details: err.details } : {}),
  });
}

/** Parses body with a zod schema, turning failures into a 422. */
export function parse(schema, body) {
  const result = schema.safeParse(body);
  if (!result.success) {
    const details = {};
    for (const issue of result.error.issues) details[issue.path.join('.')] = issue.message;
    throw new HttpError(422, 'Validation failed', details);
  }
  return result.data;
}
