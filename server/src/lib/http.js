import { z } from 'zod';
import { textProblems } from './config-safe.js';

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * A 401, and what it says about the caller's session.
 *
 * One status stands for a session that sat idle, one that somebody ended, and
 * a mistyped code from a person whose session is fine. The portal has to tell
 * them apart: it goes to the sign-in page for the second, and must not for the
 * third. `session` is why it is over (the words in lib/sessions.js), or
 * 'kept' when it is not. A login or an account that was switched off is a 403 to
 * the portal and says so in the same field ('disabled', 'closed'): the browser
 * phone in an open page has to stop there too.
 */
export const unauthorised = (session, message, status = 401) => Object.assign(new HttpError(status, message), { session });

/** Wraps an async route so rejected promises reach the error middleware. */
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * What a person is told when the server itself failed.
 *
 * An error nobody chose to raise -- a constraint the database refused, a
 * driver that threw, a bug -- carries a message written for whoever reads
 * the log: "UNIQUE constraint failed: dids.e164", "fetch failed", a stack
 * frame. None of that is for the person at the screen, and some of it says
 * more about the schema than the API should. So it goes to the log in full
 * and to the response as this. An error that was raised on purpose with a
 * status -- an HttpError, whatever the status -- keeps its words, because
 * somebody chose them.
 */
export const SERVER_FAILED =
  'Something went wrong on the server. Try again in a moment, and contact support if it keeps happening.';

export function errorHandler(err, req, res, _next) {
  const deliberate = Number.isInteger(err.status);
  const status = deliberate ? err.status : 500;
  if (status >= 500) console.error('[error]', req.method, req.originalUrl, err);
  res.status(status).json({
    error: deliberate && err.message ? err.message : SERVER_FAILED,
    ...(deliberate && err.details ? { details: err.details } : {}),
    ...((status === 401 || status === 403) && err.session ? { session: err.session } : {}),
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

/**
 * For parse(), where what is being read is somebody's sign-in password.
 *
 * The one-line rule below is about text that is stored and shown, or written
 * into the switch's configuration. A sign-in password is neither: it is
 * compared with a hash, or hashed. Refusing a line break in one would lock
 * out whoever already has one, at the sign-in form, with a message about a
 * field they cannot see the contents of.
 *
 * Asked for by the route rather than decided by the field's name, because
 * the name is not enough: a trunk's `password` is a line of pjsip.conf.
 */
export const signInPassword = Object.freeze({
  verbatim: Object.freeze(['password', 'new_password', 'current_password', 'admin_password']),
});

/**
 * Parses body with a zod schema, turning failures into a 422.
 *
 * `verbatim` names top-level fields taken exactly as sent -- see
 * signInPassword above, which is the only reason to pass it.
 */
export function parse(schema, body, { verbatim = [] } = {}) {
  const result = schema.safeParse(body);
  if (!result.success) {
    const details = {};
    for (const issue of result.error.issues) {
      // A field that was left out is "Required", in those words. The
      // validation library's own sentence for it -- "Invalid input: expected
      // string, received undefined" -- is true and is not something to show
      // somebody filling in a form.
      details[issue.path.join('.')] = /received undefined$/.test(issue.message) ? 'Required' : issue.message;
    }
    throw new HttpError(422, 'Validation failed', details);
  }
  // A name is one line. Checked here, for every request, rather than left
  // to each schema to remember -- see textProblems in lib/config-safe.js.
  const data = result.data;
  const judged =
    verbatim.length && data && typeof data === 'object' && !Array.isArray(data)
      ? Object.fromEntries(Object.entries(data).filter(([k]) => !verbatim.includes(k)))
      : data;
  const text = textProblems(judged);
  if (Object.keys(text).length) throw new HttpError(422, 'Validation failed', text);
  return result.data;
}
