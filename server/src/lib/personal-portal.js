import { db } from '../db/index.js';
import { HttpError, unauthorised } from './http.js';

/**
 * A web page of their own for people who only have a phone.
 *
 * An ordinary person on an account (`customer_user`) is a phone account: they
 * sign in to the desktop and mobile apps, and the portal's door refuses them.
 * That stays so, and it is how every account starts. An account administrator
 * can open the portal to them -- for the whole account, or for one person --
 * and then it is not the portal an administrator sees. It is their own line,
 * voicemail, calls, recordings and settings, the company directory, the browser
 * phone, and texting where they were given a number.
 *
 * Two switches, and both start off:
 *
 *   tenants.personal_portal   for everybody on the account
 *   users.personal_portal     for one person: 1 on, 0 off, empty follows the account
 *
 * `account_kind` is not touched. The apps, the seat count and the billing read
 * it, and a person who may also use the web page is still a phone account to
 * all of them.
 *
 * WHAT MAY BE REACHED IS A LIST, like the areas an API key may reach
 * (services/api-keys.js), and not a set of exceptions. The rest of the API was
 * written for administrators and narrowed for the apps, and some of what it
 * answers a plain user is more than a person's own page should hold: every
 * line on the account with its forwarding, every phone's SIP name, the whole
 * dialplan. So a route is refused here unless it is named below, and one added
 * tomorrow is refused until somebody decides otherwise. The route's own rules
 * -- whose mailbox, whose call, which account -- still apply after this one.
 */

/** Somebody the portal's door refuses unless the switch above is on for them. */
export const isPersonal = (user) =>
  Boolean(user) && !user.is_staff && (user.role === 'customer_user' || (user.account_kind ?? 'portal') === 'phone');

/** Whether an ordinary person may use the web page now. False for anybody else: they have the portal itself. */
export function personalPortalOn(user) {
  if (!isPersonal(user) || !user.tenant_id) return false;
  const row = db
    .prepare(
      `SELECT u.personal_portal AS own, t.personal_portal AS account
         FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = ? AND u.tenant_id = ?`,
    )
    .get(Number(user.id), Number(user.tenant_id));
  if (!row) return false;
  return Boolean(row.own ?? row.account);
}

/** The same question as SQL, on aliases of `users` and `tenants`. */
export const personalPortalSql = (u, t) => `coalesce(${u}.personal_portal, ${t}.personal_portal, 0) = 1`;

/**
 * Everything a personal web session may call. `:id` is digits only, so that a
 * route called by a word (/voicemail/sync, /recordings/archive/usage) is never
 * let in by the pattern of the one beside it.
 */
export const PERSONAL_ROUTES = [
  // Signing in and out, and one's own password, second factor and sessions.
  'GET /api/auth/me',
  'PUT /api/auth/timezone',
  'POST /api/auth/change-password',
  'POST /api/auth/logout',
  'POST /api/auth/mfa/setup',
  'POST /api/auth/mfa/enable',
  'POST /api/auth/mfa/verify',
  'POST /api/auth/mfa/disable',
  'GET /api/auth/mfa/backup-codes',
  'POST /api/auth/mfa/backup-codes',
  'POST /api/auth/mfa/sms/start',
  'POST /api/auth/mfa/sms/confirm',
  'POST /api/auth/mfa/sms/send',
  'POST /api/auth/mfa/sms/remove',
  'GET /api/auth/devices',
  'POST /api/auth/devices/forget-all',
  'DELETE /api/auth/devices/:key',
  'GET /api/auth/sessions',
  'POST /api/auth/sessions/end-others',
  // The 911 notice everybody reads before the portal opens.
  'GET /api/legal/pending',
  'GET /api/legal/notice',
  'POST /api/legal/accept',
  // Planned work, as the sign-in page shows it to anybody.
  'GET /api/maintenance/current',
  // Who they are, their line and their phones (routes/my.js), and the
  // settings of a line they hold.
  'GET /api/my',
  // Calling a number on the page from a phone of their own, and how it went
  // (lib/click-call.js, which holds them to their own lines).
  'GET /api/my/phones',
  // Who is calling, while their own phone rings (services/ring-notice.js).
  'GET /api/my/ring-notice',
  'PUT /api/my/ring-notice',
  'GET /api/my/teams-presence',
  'PUT /api/my/teams-presence',
  // Their own calendar, for "In a meeting" beside their name (services/calendars.js).
  'GET /api/my/calendars',
  'POST /api/my/calendars',
  'POST /api/my/calendars/finish',
  'DELETE /api/my/calendars/:id',
  'POST /api/system/originate',
  'GET /api/system/originate/:call',
  // Being told of it at once, on the same terms (lib/live-stream.js).
  'GET /api/live/stream',
  'PATCH /api/extensions/:id',
  // Their voicemail.
  'GET /api/voicemail',
  'GET /api/voicemail/summary',
  'GET /api/voicemail/boxes',
  'PUT /api/voicemail/boxes/:id',
  'GET /api/voicemail/boxes/:id/pin',
  'GET /api/voicemail/boxes/:id/greetings',
  'POST /api/voicemail/boxes/:id/greetings/:kind',
  'DELETE /api/voicemail/boxes/:id/greetings/:kind',
  'POST /api/voicemail/boxes/:id/greetings/:kind/playback-token',
  'GET /api/voicemail/:id',
  'DELETE /api/voicemail/:id',
  'POST /api/voicemail/:id/playback-token',
  'POST /api/voicemail/:id/unread',
  'POST /api/voicemail/:id/redeliver',
  'POST /api/voicemail/:id/transcribe',
  'POST /api/voicemail/:id/folder/:folder',
  'POST /api/voicemail/:id/forward',
  // Their calls and the recordings of them.
  'GET /api/cdrs',
  'GET /api/cdrs/summary',
  'GET /api/cdrs/timeseries',
  'GET /api/cdrs/export',
  'GET /api/recordings',
  'GET /api/recordings/summary',
  'GET /api/recordings/:id',
  'POST /api/recordings/:id/playback-token',
  'POST /api/recordings/:id/transcribe',
  'GET /api/recordings/:id/download',
  // The office phone list.
  'GET /api/organisation/directory',
  'GET /api/organisation/directory.csv',
  // The browser phone and its own 911 address. routes/e911.js answers a
  // personal session about that one phone and no other.
  'GET /api/softphone',
  'POST /api/softphone/start',
  'POST /api/softphone/notice',
  'POST /api/softphone/browser',
  'GET /api/e911',
  'GET /api/e911/:id',
  'PUT /api/e911/:id',
  'POST /api/e911/:id/validate',
  'POST /api/e911/:id/register',
  'GET /api/e911/:id/carrier',
  // A browser of their own that places their calls from any web page.
  'GET /api/calling-browsers',
  'POST /api/calling-browsers/code',
  'DELETE /api/calling-browsers/:id',
  // Texting, for somebody given a number to text from.
  'GET /api/texting',
  'GET /api/texting/numbers/:id/conversations',
  'GET /api/texting/numbers/:id/conversations/:peer',
  'POST /api/texting/numbers/:id/messages',
  'GET /api/texting/media/:id',
  // Team chat, where the account has it (services/chat.js): the conversations
  // they are in. Not its settings.
  'GET /api/chat/me',
  'GET /api/chat/people',
  'GET /api/chat/sync',
  'GET /api/chat/channels',
  'GET /api/chat/conversations',
  'POST /api/chat/conversations',
  'GET /api/chat/conversations/:id',
  'PATCH /api/chat/conversations/:id',
  'PATCH /api/chat/conversations/:id/me',
  'POST /api/chat/conversations/:id/join',
  'POST /api/chat/conversations/:id/leave',
  'GET /api/chat/conversations/:id/members',
  'POST /api/chat/conversations/:id/members',
  'DELETE /api/chat/conversations/:id/members/:id',
  'GET /api/chat/conversations/:id/messages',
  'POST /api/chat/conversations/:id/messages',
  'POST /api/chat/conversations/:id/read',
  'POST /api/chat/conversations/:id/typing',
  'GET /api/chat/messages/:id',
  'PATCH /api/chat/messages/:id',
  'DELETE /api/chat/messages/:id',
  'PUT /api/chat/messages/:id/reactions/:kind',
  'DELETE /api/chat/messages/:id/reactions/:kind',
  'GET /api/chat/conversations/:id/files',
  'POST /api/chat/conversations/:id/files',
  'PUT /api/chat/files/:id/parts/:id',
  'POST /api/chat/files/:id/done',
  'GET /api/chat/files/:id',
  'DELETE /api/chat/files/:id',
  'POST /api/chat/search',
  // Who is available, where the account shows it (services/presence.js), and
  // what this person chooses to show.
  'GET /api/presence',
  'PUT /api/presence/me',
  'POST /api/presence/active',
];

/** What each word in a pattern may be. Anything else in that place is a different address. */
const WORDS = { id: '\\d+', call: '[0-9a-f-]{36}', key: '[A-Za-z0-9_-]+', kind: '[a-z_]+', folder: '[a-z]+', peer: '[^/]+' };

const COMPILED = PERSONAL_ROUTES.map((line) => {
  const [method, path] = line.split(' ');
  const source = path.replace(/[.]/g, '\\.').replace(/:([a-z]+)/g, (_, word) => WORDS[word]);
  // Without regard to case and with or without a last slash, because that is
  // how Express finds the route this is answering for.
  return { method, re: new RegExp(`^${source}/?$`, 'i') };
});

/** Whether a personal web session may make this request. `url` as it arrived, query and all. */
export function personalMayCall(method, url) {
  const asked = method === 'HEAD' ? 'GET' : method;
  const path = String(url ?? '').split('?')[0];
  return COMPILED.some((r) => r.method === asked && r.re.test(path));
}

const CHANGE_PASSWORD = /^\/api\/auth\/change-password\/?$/i;
/** What somebody who still has to choose a password for the web can do: that, their second factor, and leave. */
const BEFORE_A_PASSWORD = /^\/api\/auth\/(me|logout|change-password|mfa\/(setup|enable|verify|sms\/(start|confirm|send)))\/?$/i;

/**
 * The gate, called by authenticate() for every request with a session. Does
 * nothing for anybody but an ordinary person signed in to the web portal: the
 * apps' sessions are the apps' (`app`, `mobile`) and reach what they always
 * reached.
 */
export function personalGate(req, user, { audience, session }) {
  if (audience !== 'portal' || !isPersonal(user)) return;
  // A 401, so the page signs out rather than showing refusals: the door they
  // came in by is shut. It is also where somebody lands who was an
  // administrator a moment ago and is now an ordinary user.
  if (!personalPortalOn(user)) {
    throw unauthorised('portal_off', 'The web page is switched off for you. Use the desktop or mobile app, or ask your administrator.');
  }
  if (!personalMayCall(req.method, req.originalUrl)) {
    throw new HttpError(403, 'This is not part of your own page. Ask an administrator of your account.');
  }
  const path = String(req.originalUrl ?? '').split('?')[0];
  // The second factor first: a password on its own must not be enough to
  // replace the password.
  if (!session?.mfa_ok && CHANGE_PASSWORD.test(path)) {
    throw new HttpError(401, 'Finish signing in with your authenticator app');
  }
  if (session?.password_due && !BEFORE_A_PASSWORD.test(path)) {
    throw new HttpError(403, 'Choose a new password first.');
  }
  // For the few handlers that answer a personal page with less than they
  // answer the apps: see routes/extensions.js and routes/e911.js.
  req.personal = true;
}

/**
 * Whether signing in to the web with this password has to be followed by
 * choosing a new one.
 *
 * A phone account's password was given out by an administrator, typed into an
 * app, perhaps written down by the desk phone or shared between the people who
 * use it. That was the password of a telephone. It must not become, by an
 * administrator pressing one switch, the password of a web page anybody can
 * open from anywhere. So the first web sign-in asks for one only they know --
 * and so does the first after an administrator resets it.
 */
export const owesPassword = (user) => isPersonal(user) && !user.portal_password_at;

/**
 * Ends the web sessions of the people the page is now off for, on one account
 * or for one person, and says who they were. Their apps stay signed in.
 */
export function endPersonalSessions(tenantId, userId = null) {
  const shut = db
    .prepare(
      `SELECT u.id FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.tenant_id = ? AND (u.role = 'customer_user' OR u.account_kind = 'phone')
          AND NOT (${personalPortalSql('u', 't')}) ${userId ? 'AND u.id = ?' : ''}`,
    )
    .all(...(userId ? [Number(tenantId), Number(userId)] : [Number(tenantId)]))
    .map((r) => r.id);
  const end = db.prepare(
    `UPDATE sessions SET ended_at = datetime('now'), ended_reason = 'portal_off'
      WHERE actor = 'user' AND audience = 'portal' AND ended_at IS NULL AND actor_id = ?`,
  );
  // One that had run out already counts as ended by somebody from now on, as in
  // endAllSessions: a page left open by one would keep its browser phone.
  const late = db.prepare(
    `UPDATE sessions SET ended_reason = 'portal_off'
      WHERE actor = 'user' AND audience = 'portal' AND ended_reason IN ('idle', 'expired')
        AND ended_at > datetime('now', '-1 day') AND actor_id = ?`,
  );
  let ended = 0;
  for (const id of shut) {
    ended += end.run(id).changes;
    late.run(id);
  }
  return { people: shut, ended };
}
