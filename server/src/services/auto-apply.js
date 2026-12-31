import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { APPLY_SPOOL } from './apply-config.js';

/**
 * A save is live on the switch as soon as possible, without anybody pressing
 * anything.
 *
 * The switch took changes on its own once a minute, on the sync timer, and
 * at once at the press of "Apply changes to the switch". A minute is a long
 * time to somebody who has just saved a ring group and is dialling it to
 * hear whether it works, and the button was one more thing to know about.
 * So a save asks the sync itself, the same way the button does -- a request
 * file in the spool a systemd path unit watches (see apply-config.js) --
 * with two differences that matter:
 *
 *   It does not wait for the answer. The button waits, because somebody is
 *   looking at it; a save has already returned to whoever made it, and the
 *   change is theirs to see on the switch in a moment. If the spool cannot
 *   be written -- the apply unit is not installed, or /run/phonesystem does
 *   not exist -- nothing is retried and nothing is reloaded over AMI: the
 *   files the switch has are the timer's last, and re-reading them would be
 *   applying the change that was made a minute ago rather than this one.
 *   The timer picks it up within the minute, as it always did.
 *
 *   It does not force anything. The button's request makes the sync reload
 *   every module whether or not its file changed, because somebody pressed
 *   the button to make the switch re-read now. A save's request says
 *   `sync`: write what changed, reload only that. An estate where every
 *   click reloaded PJSIP would be one where every click made every phone
 *   re-register.
 *
 * Debounced. A form save is often several requests -- the row, its options,
 * its members -- and an administrator working through a menu makes twenty
 * in a minute. Every touch restarts a short timer, and one request goes out
 * when the touches stop; the sync run that answers it renders everything
 * anyway, so one run per burst is the same work as one run per save with
 * the reloads left out.
 *
 * AUTO_APPLY=off turns it off, for a deployment that wants the minute back
 * -- a switch shared with something else that reloads it, say.
 */

export const AUTO_APPLY_DEBOUNCE_MS = Math.max(0, Number(process.env.AUTO_APPLY_DEBOUNCE_MS ?? 2000));

export const autoApplyEnabled = (env = process.env) => String(env.AUTO_APPLY ?? 'on').trim().toLowerCase() !== 'off';

let timer = null;
let touches = 0;
let requested = 0;
let lastToken = null;

/**
 * Something that reaches the switch may have changed. Cheap to call and safe
 * to call often: it never blocks, never throws, and coalesces.
 */
export function configurationTouched() {
  if (!autoApplyEnabled()) return false;
  touches += 1;
  if (timer) {
    // Restart the wait: the burst is still going.
    clearTimeout(timer);
  }
  timer = setTimeout(flush, AUTO_APPLY_DEBOUNCE_MS);
  // A pending nudge must not keep the process alive on shutdown.
  timer.unref?.();
  return true;
}

function flush() {
  timer = null;
  touches = 0;
  lastToken = requestSync();
  if (lastToken) requested += 1;
}

/**
 * Drop a `sync` request in the spool. Returns the token, or null when the
 * spool could not be written -- which is the timer's case, not an error.
 */
export function requestSync(spool = APPLY_SPOOL) {
  const token = crypto.randomBytes(9).toString('hex');
  const req = path.join(spool, `${token}.req`);
  try {
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${req}.tmp`, 'sync\n', { mode: 0o600 });
    fs.renameSync(`${req}.tmp`, req);
    return token;
  } catch {
    return null;
  }
}

/**
 * Express: every mutating API call that succeeded is a touch. On the
 * response's finish rather than on the way in, so a refused save -- a
 * validation error, a permission refusal -- nudges nothing. Broader than
 * "did this route change the dialplan": a login is a POST too, and it costs
 * one render-and-compare with no reload. The alternative, a list of the
 * routes that matter, is a list somebody forgets to add to.
 */
export function autoApplyMiddleware({ skip = SKIP_PATHS } = {}) {
  return (req, res, next) => {
    if (!MUTATING.has(req.method) || skip.some((p) => req.path.startsWith(p))) return next();
    res.on('finish', () => {
      if (res.statusCode < 300) configurationTouched();
    });
    next();
  };
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Not the switch's business, and the one that is the button itself: a press
 * of Apply must not schedule a second sync two seconds after the first.
 */
export const SKIP_PATHS = [
  '/auth',
  '/system/reload',
  // Rings a phone; what the switch is set up to do stays as it is.
  '/system/originate',
  '/billing',
  '/invoices',
  '/audit',
  '/webhooks',
  // Accepting the 911 notice or publishing the terms changes nothing on the switch.
  '/legal',
  // Who the portal texts about a 911 call. The switch is told nothing of it.
  '/e911/text-recipients',
  // Plugging a test phone in and trying a file. Adding or removing one does count.
  '/provisioning/test-phones/sessions',
  '/provisioning/test-phones/rehearse',
  '/provisioning/test-phones/matrix',
  // A trace turns on logging, and a notice is words on a page.
  '/platform/call-traces',
  '/maintenance',
  // What a person's own page shows while their phone rings.
  '/my/ring-notice',
  // Their own calendar, for "In a meeting". Nothing of it reaches the switch.
  '/my/calendars',
  '/platform/log-shipping',
  // Who else is told of a call, once it is over.
  '/connectors',
  // Whose web browser may ask for a call. The call itself is an ordinary one.
  '/calling-browsers',
  '/platform/connectors',
  // What people on an account write to each other. The switch has no part in it.
  '/chat',
  // Who is available. It only looks at the switch, and writes nothing for it.
  '/presence',
];

/** For tests and the doctor: what has happened so far. */
export const autoApplyState = () => ({
  enabled: autoApplyEnabled(),
  pending: timer !== null,
  touches,
  requested,
  lastToken,
});
