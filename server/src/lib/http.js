import { z } from 'zod';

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

/**
 * A nullable foreign key arriving from a form.
 *
 * `z.coerce.number().nullable().optional()` looks like it says this and does
 * not. An unselected `<select>` submits `''`, coercion turns that into `0`,
 * and `0` is a number so it passes -- then `body.x ?? null` keeps it, because
 * `??` only replaces null and undefined. The row is inserted with a foreign
 * key of 0, no such row exists, and the database rejects it.
 *
 * It hides on a demo database, where every dropdown has options and somebody
 * always picks one. It shows up immediately on a fresh install, where the
 * lists are empty and `''` is the only thing the form can send -- so the
 * first reseller anybody creates on a new deployment fails on a foreign key
 * constraint, which reads as a broken schema rather than an empty one.
 *
 * Empty, zero and absent all mean "not chosen" and all become null. Anything
 * else must be a positive integer, so a genuinely bad id is a 422 naming the
 * field rather than a constraint violation from three layers down.
 */
export const optionalId = () =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined || v === 0 || v === '0' ? null : v),
    z.coerce.number().int().positive().nullable(),
  );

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
