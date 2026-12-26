import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { FEATURE_CODES } from '../lib/feature-codes.js';
import { locationFor, isDispatchable } from './e911.js';
import { configurationTouched } from './auto-apply.js';
import { keep, phoneNamed } from '../lib/dialplan-filter.js';

/**
 * Hot desking: a shared desk phone that anybody on the account can sign in
 * to, so that it rings for them and calls out as them until they sign out.
 *
 * The phone keeps its own line. `devices.extension_id` -- the line it was
 * set up on, its *home* line -- is never changed by signing in; the line of
 * whoever signed in is kept beside it, in `devices.hotdesk_extension_id`.
 * That is deliberate, and it is about 911:
 *
 *   the phone's 911 address, the name the carrier was given, and the number
 *   a dispatcher rings back are all the *phone's* -- registered with the
 *   carrier once, for the place the phone sits -- and every one of them is
 *   worked out from devices.extension_id (services/e911.js). Leaving that
 *   column alone means a signed-in phone sends exactly what a signed-out one
 *   does, and nothing on the 911 screens reads as changed or asks for the
 *   phone to be registered again.
 *
 *   the callback number registered for the phone rings its home line; so the
 *   home line goes on ringing the phone while somebody is signed in (see
 *   lib/ring-set.js, devicesOnLine). A dispatcher calling back after a
 *   dropped 911 call reaches the desk the call came from, whoever is at it.
 *
 * What follows the person is everything else the switch reads from the line
 * a phone is on: the caller id it presents, the mailbox it lights for, the
 * calls it rings for, its recording setting, its pickup groups (the endpoint
 * is rendered with the signed-in line; services/asterisk.js).
 *
 * Signing in is done on the phone: the sign-in code, the person's extension,
 * then their voicemail PIN, which the switch itself checks (VMAuthenticate,
 * three tries per call). Wrong PINs across calls are counted here and lock
 * the extension's hot-desk sign-in for a while, written to the switch's own
 * database where the dialplan checks it before asking for a PIN.
 */

export const SIGN_IN_CODE = FEATURE_CODES.hotdesk_in;
export const SIGN_OUT_CODE = FEATURE_CODES.hotdesk_out;

/** Calls in a row that ended without a right PIN before sign-in is locked. */
export const LOCK_AFTER = 5;
/** How long a locked extension cannot sign in to a hot desk, in minutes. */
export const LOCK_MINUTES = 30;

/** The kinds of device that can be a hot desk: a phone that sits on a desk. */
const DESK_KINDS = new Set(['desk_phone']);

export const hotdeskOn = (tenant) => Boolean(Number(tenant?.hotdesk_enabled));

/**
 * Whether this phone can be signed in to now, and if not, why -- in words
 * for the screen. A phone with no registered 911 address cannot be signed
 * in to at all: it is a phone people will sit at without having set it up,
 * and its address is the one thing they cannot be expected to check.
 */
export function readiness(tenant, device) {
  if (!hotdeskOn(tenant)) return { ok: false, reason: 'Hot desking is off for this account.' };
  if (!device || !Number(device.hotdesk)) return { ok: false, reason: 'This phone is not a hot desk.' };
  if (!DESK_KINDS.has(device.kind)) return { ok: false, reason: 'Only a desk phone can be a hot desk.' };
  if (device.status !== 'active') return { ok: false, reason: 'This phone is switched off.' };
  if (!device.extension_id) {
    return { ok: false, reason: 'This phone has no line of its own. Give it one (its 911 callback number rings it there).' };
  }
  if (!isDispatchable(locationFor(device.id))) {
    return {
      ok: false,
      reason:
        'This phone has no registered 911 address of its own. Register one under Emergency (911) before anybody can sign in to it.',
    };
  }
  return { ok: true, reason: '' };
}

/** A device of this account, by id or by the name it registers with. */
function deviceOf(tenantId, { id = null, endpoint = null }) {
  if (id) return db.prepare('SELECT * FROM devices WHERE id = ? AND tenant_id = ?').get(Number(id), Number(tenantId));
  const name = phoneNamed(tenantId, endpoint);
  // The dialplan sends the endpoint name through FILTER, so compare the same
  // filtered form; an exact match is tried first.
  return (
    db.prepare('SELECT * FROM devices WHERE sip_username = ? AND tenant_id = ?').get(name, Number(tenantId)) ??
    (name
      ? db
          .prepare('SELECT * FROM devices WHERE tenant_id = ? AND hotdesk = 1')
          .all(Number(tenantId))
          .find((d) => safeEndpoint(d.sip_username) === name)
      : undefined)
  );
}

/** An active line of this account, by its number, with its holder. */
function lineByNumber(tenantId, number) {
  return db
    .prepare(
      `SELECT e.*, u.name AS holder_name, u.email AS holder_email, u.role AS holder_role, u.status AS holder_status
         FROM extensions e LEFT JOIN users u ON u.id = e.user_id
        WHERE e.tenant_id = ? AND e.number = ? AND e.status = 'active'`,
    )
    .get(Number(tenantId), String(number));
}

/** Who did it, for the activity log: the person, or the phone itself. */
const phoneActor = (line, device) => ({
  user: line?.user_id
    ? { id: line.user_id, email: line.holder_email ?? `extension ${line.number}`, role: line.holder_role ?? '' }
    : { id: null, email: `phone ${device.label || device.sip_username}`, role: 'phone' },
});

/** What the phone shows and does after a change: the switch is told, and the handset re-reads its file. */
function applied(tenantId, device, driver) {
  configurationTouched();
  // The display name on the handset's own screen comes from its file, so it
  // is asked to fetch it again. A phone that does not answer keeps showing
  // the old name until it next checks in; calls already follow the person.
  driver?.notifyEndpoint?.(device.sip_username).catch?.(() => {});
}

/**
 * Signs a person in to a hot desk. Returns { ok, reason }.
 *
 * `by` is the request of whoever did it from the portal, or null when it was
 * done on the phone (the line's holder is then the actor).
 */
export function signIn({ tenant, device, number, by = null, driver = null }) {
  const ready = readiness(tenant, device);
  if (!ready.ok) return { ok: false, reason: ready.reason };
  const line = lineByNumber(tenant.id, number);
  if (!line) return { ok: false, reason: `There is no extension ${number} on this account.` };
  if (line.id === device.extension_id) return { ok: false, reason: 'That is this phone’s own line; there is nothing to sign in to.' };
  if (line.user_id && line.holder_status !== 'active') return { ok: false, reason: 'That extension’s person is switched off.' };
  // The switch checked the PIN of the mailbox with this number. That proves
  // who is dialling only if the mailbox is the line's own: a shared mailbox
  // that happens to have the same number (the Sales box, whose PIN half the
  // office knows) must not sign anybody in as the person on the line.
  const box = db
    .prepare(`SELECT 1 FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ? AND extension_id = ? AND status = 'active'`)
    .get(tenant.id, String(line.number), line.id);
  if (!box) return { ok: false, reason: 'That extension has no voicemail box of its own, so its PIN cannot sign in.' };

  // One desk per person: signing in here signs them out wherever else they were.
  const elsewhere = db
    .prepare('SELECT * FROM devices WHERE tenant_id = ? AND hotdesk_extension_id = ? AND id != ?')
    .all(tenant.id, line.id, device.id);
  const before = device.hotdesk_extension_id;
  db.transaction(() => {
    for (const d of elsewhere) {
      db.prepare('UPDATE devices SET hotdesk_extension_id = NULL, hotdesk_signed_in_at = NULL WHERE id = ?').run(d.id);
    }
    db.prepare("UPDATE devices SET hotdesk_extension_id = ?, hotdesk_signed_in_at = datetime('now') WHERE id = ?").run(line.id, device.id);
    db.prepare('DELETE FROM hotdesk_attempts WHERE tenant_id = ? AND number = ?').run(tenant.id, String(line.number));
  })();
  const detail = {
    device: device.label || device.sip_username,
    extension: line.number,
    replaced: before && before !== line.id ? numberOf(before) : undefined,
    moved_from: elsewhere.map((d) => d.label || d.sip_username),
    via: by ? 'portal' : 'phone code',
  };
  audit(by ?? phoneActor(line, device), { action: 'hotdesk.signed_in', entity: 'device', entityId: device.id, tenantId: tenant.id, detail });
  for (const d of elsewhere) applied(tenant.id, d, driver);
  applied(tenant.id, device, driver);
  return { ok: true, line };
}

const numberOf = (extensionId) => db.prepare('SELECT number FROM extensions WHERE id = ?').get(extensionId)?.number ?? null;

/** Signs whoever is at a hot desk out of it. `why` is said in the activity log. */
export function signOut({ tenant, device, why = 'phone code', by = null, driver = null }) {
  if (!device?.hotdesk_extension_id) return { ok: false, already: true, reason: 'Nobody is signed in to this phone.' };
  const number = numberOf(device.hotdesk_extension_id);
  db.prepare('UPDATE devices SET hotdesk_extension_id = NULL, hotdesk_signed_in_at = NULL WHERE id = ?').run(device.id);
  const line = number ? lineByNumber(tenant.id, number) : null;
  audit(by ?? (why === 'phone code' ? phoneActor(line, device) : { user: { id: null, email: 'automatic sign-out', role: 'system' } }), {
    action: 'hotdesk.signed_out',
    entity: 'device',
    entityId: device.id,
    tenantId: tenant.id,
    detail: { device: device.label || device.sip_username, extension: number, why },
  });
  applied(tenant.id, device, driver);
  return { ok: true };
}

// ------------------------------------------------------------- the lockout ---

/**
 * One sign-in call reached the PIN prompt for this extension. Counted before
 * the PIN is checked: a call that then succeeds clears the count (signIn), so
 * what is left counting is calls that never got the PIN right. At LOCK_AFTER
 * of them in a row the extension is locked for LOCK_MINUTES -- in the switch's
 * own database, where the next call is turned away before it is asked for a
 * PIN at all.
 *
 * `blocked` is set on a call that arrives while the extension is already
 * locked (the switch's copy of the lock missing, say after a restart), so
 * that a right PIN on that call still does not sign anybody in.
 */
export async function attempted({ tenant, number, driver = null }) {
  const key = [tenant.id, String(number)];
  const row = db.prepare('SELECT * FROM hotdesk_attempts WHERE tenant_id = ? AND number = ?').get(...key);
  const lockedNow = row?.locked_until && Date.parse(`${row.locked_until}Z`) > Date.now();
  if (lockedNow) {
    db.prepare('UPDATE hotdesk_attempts SET blocked = 1, last_at = datetime(\'now\') WHERE tenant_id = ? AND number = ?').run(...key);
    await driver?.setHotDeskLock?.(tenant.id, number, Math.floor(Date.parse(`${row.locked_until}Z`) / 1000)).catch?.(() => {});
    return { locked: true };
  }
  const failures = (row && !row.locked_until ? row.failures : 0) + 1;
  const lock = failures >= LOCK_AFTER;
  db.prepare(
    `INSERT INTO hotdesk_attempts (tenant_id, number, failures, last_at, locked_until, blocked)
     VALUES (?, ?, ?, datetime('now'), ${lock ? `datetime('now', '+${LOCK_MINUTES} minutes')` : 'NULL'}, 0)
     ON CONFLICT (tenant_id, number) DO UPDATE SET failures = excluded.failures, last_at = excluded.last_at,
       locked_until = excluded.locked_until, blocked = 0`,
  ).run(...key, failures);
  if (lock) {
    const line = lineByNumber(tenant.id, number);
    audit({ user: { id: null, email: 'hot desk sign-in', role: 'system' } }, {
      action: 'hotdesk.locked',
      entity: 'extension',
      entityId: line?.id ?? '',
      tenantId: tenant.id,
      detail: { extension: String(number), calls: failures, minutes: LOCK_MINUTES },
    });
    const until = Math.floor(Date.now() / 1000) + LOCK_MINUTES * 60;
    await driver?.setHotDeskLock?.(tenant.id, number, until).catch?.(() => {});
  }
  return { locked: false, failures };
}

/** Whether a sign-in for this extension must be refused for the lock. */
function blockedNow(tenantId, number) {
  const row = db.prepare('SELECT * FROM hotdesk_attempts WHERE tenant_id = ? AND number = ?').get(Number(tenantId), String(number));
  return Boolean(row?.blocked) && Boolean(row?.locked_until) && Date.parse(`${row.locked_until}Z`) > Date.now();
}

/** An administrator lifting a lock early. */
export async function unlock({ tenant, number, by, driver = null }) {
  const gone = db.prepare('DELETE FROM hotdesk_attempts WHERE tenant_id = ? AND number = ?').run(tenant.id, String(number)).changes;
  await driver?.setHotDeskLock?.(tenant.id, number, 0).catch?.(() => {});
  if (gone) audit(by, { action: 'hotdesk.unlocked', entity: 'extension', entityId: String(number), tenantId: tenant.id, detail: { extension: String(number) } });
  return gone > 0;
}

// --------------------------------------------------- the switch's events ---

/**
 * A HotDesk UserEvent from the dialplan (renderHotDesk below): HStep is
 * 'try' (the PIN is about to be asked for), 'in' (the switch accepted the
 * PIN) or 'out' (the sign-out code). The phone is found by the endpoint name
 * inside the account the event names, and nowhere else.
 *
 * Never throws: this runs on the AMI event loop.
 */
export async function hotDeskEvent(e, driver = null) {
  const r = await decide(e, driver);
  // Tell the call what was decided: the dialplan waits for this before it
  // asks for a PIN ('try') and before it says "logged in" ('in') or "logged
  // off" ('out'), and treats no answer as no. So a lock holds even if the switch lost its own copy of
  // it, a server that is not hearing these events lets nobody guess PINs, and
  // nobody is told they are signed in when they are not.
  const step = String(e.HStep ?? '');
  if (step === 'try' || step === 'in' || step === 'out') {
    // A phone nobody is signed in to is signed out, which is what was asked for.
    const verdict = step === 'try' ? (r.ok && !r.locked ? 'go' : 'no') : r.ok || r.already ? 'ok' : 'no';
    const endpoint = safeEndpoint(e.HEndpoint);
    if (endpoint && Number(e.HTenant)) {
      await Promise.resolve(driver?.setHotDeskResult?.(Number(e.HTenant), endpoint, verdict)).catch(() => {});
    }
  }
  return r;
}

async function decide(e, driver) {
  try {
    const tenantId = Number(e.HTenant) || 0;
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant) return { ok: false, reason: 'no such account' };
    const device = deviceOf(tenantId, { endpoint: e.HEndpoint });
    if (!device) return { ok: false, reason: 'no such phone on this account' };
    const number = String(e.HExt ?? '').replace(/\D/g, '').slice(0, 20);
    switch (String(e.HStep ?? '')) {
      case 'try':
        if (!number) return { ok: false, reason: 'no extension' };
        return { ok: true, ...(await attempted({ tenant, number, driver })) };
      case 'in': {
        if (!number) return { ok: false, reason: 'no extension' };
        if (blockedNow(tenantId, number)) {
          audit({ user: { id: null, email: 'hot desk sign-in', role: 'system' } }, {
            action: 'hotdesk.sign_in_refused', entity: 'device', entityId: device.id, tenantId,
            detail: { extension: number, reason: 'locked after repeated wrong PINs' },
          });
          return { ok: false, reason: 'locked' };
        }
        const r = signIn({ tenant, device, number, driver });
        if (!r.ok) {
          audit({ user: { id: null, email: 'hot desk sign-in', role: 'system' } }, {
            action: 'hotdesk.sign_in_refused', entity: 'device', entityId: device.id, tenantId,
            detail: { extension: number, reason: r.reason },
          });
        }
        return r;
      }
      case 'out':
        return signOut({ tenant, device, why: 'phone code', driver });
      default:
        return { ok: false, reason: 'unknown step' };
    }
  } catch (err) {
    console.error(`[hotdesk] ${err.message}`);
    return { ok: false, reason: err.message };
  }
}

// ---------------------------------------------------- automatic sign-out ---

/** The wall-clock parts of an instant in a zone. */
function partsIn(zone, at) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute };
}

/** The instant a wall-clock time in a zone falls at (to the minute). */
function instantOf(zone, y, m, d, h, min) {
  const wanted = Date.UTC(y, m - 1, d, h, min);
  // The zone's offset is read at a guess and the guess corrected; twice,
  // because the first guess can sit on the other side of a clock change from
  // the answer (east of UTC the offset at the UTC-read time is the wrong one).
  let at = wanted;
  for (let i = 0; i < 2; i++) {
    const seen = partsIn(zone, new Date(at));
    at += wanted - Date.UTC(seen.y, seen.m - 1, seen.d, seen.h, seen.min);
  }
  return new Date(at);
}

/**
 * The last time the account's sign-out time came round, or null when it has
 * none. "17:30" in the account's zone: today's if it has passed, else
 * yesterday's.
 */
export function lastSignOutTime(tenant, now = new Date()) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(tenant?.hotdesk_signout_time ?? ''));
  if (!m) return null;
  let zone = tenant.timezone || 'America/New_York';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = 'America/New_York';
  }
  const local = partsIn(zone, now);
  const today = instantOf(zone, local.y, local.m, local.d, +m[1], +m[2]);
  if (today <= now) return today;
  const y = new Date(Date.UTC(local.y, local.m - 1, local.d) - 86_400_000);
  return instantOf(zone, y.getUTCFullYear(), y.getUTCMonth() + 1, y.getUTCDate(), +m[1], +m[2]);
}

/**
 * Signs out every hot desk that should no longer be signed in: those signed
 * in before the account's sign-out time last came round, those of an account
 * that turned hot desking off, those that are no longer hot desks, and those
 * whose person's line has gone or been switched off. Run every minute.
 */
export function sweepHotDesks({ now = new Date(), driver = null } = {}) {
  let signedOut = 0;
  const rows = db
    .prepare(
      `SELECT d.*, e.status AS line_status, u.status AS holder_status
         FROM devices d
         LEFT JOIN extensions e ON e.id = d.hotdesk_extension_id
         LEFT JOIN users u ON u.id = e.user_id
        WHERE d.hotdesk_extension_id IS NOT NULL`,
    )
    .all();
  const tenants = new Map();
  for (const d of rows) {
    if (!tenants.has(d.tenant_id)) tenants.set(d.tenant_id, db.prepare('SELECT * FROM tenants WHERE id = ?').get(d.tenant_id));
    const tenant = tenants.get(d.tenant_id);
    let why = '';
    const ready = tenant ? readiness(tenant, d) : { ok: false };
    if (!tenant || !hotdeskOn(tenant)) why = 'hot desking was turned off';
    else if (!Number(d.hotdesk)) why = 'the phone is no longer a hot desk';
    else if (d.line_status !== 'active' || (d.holder_status && d.holder_status !== 'active')) why = 'the line was removed or switched off';
    // Whatever allowed the sign-in has to go on holding: a phone that has lost
    // its own line or its registered 911 address, been switched off or
    // stopped being a desk phone is signed out, not left as it was.
    else if (!ready.ok) why = ready.reason.replace(/\.$/, '').replace(/^This phone/, 'the phone');
    else {
      const at = lastSignOutTime(tenant, now);
      const since = d.hotdesk_signed_in_at ? new Date(`${String(d.hotdesk_signed_in_at).replace(' ', 'T')}Z`) : null;
      if (at && since && since < at) why = `the account's sign-out time (${tenant.hotdesk_signout_time})`;
    }
    if (!why || !tenant) continue;
    signOut({ tenant, device: d, why, driver });
    signedOut++;
  }
  return signedOut;
}

// ------------------------------------------------------------ the dialplan ---

const safeEndpoint = (s) => String(s ?? '').replace(/[^A-Za-z0-9._-]/g, '');

/**
 * The sign-in and sign-out codes, for the account's own context. Nothing at
 * all for an account with hot desking off or with no hot desk phones, so
 * every other account's configuration is exactly what it was.
 *
 * [hotdesk-<tenant>] (renderHotDeskList) lists the phones that may be
 * signed in to now -- hot desks with a registered 911 address -- one
 * extension per endpoint name, which DIALPLAN_EXISTS checks; any other phone
 * dialling the code is told the code does not work there.
 */
export function renderHotDesk(tenant) {
  if (!hotdeskOn(tenant)) return [];
  const desks = db
    .prepare(`SELECT * FROM devices WHERE tenant_id = ? AND hotdesk = 1 ORDER BY sip_username`)
    .all(tenant.id);
  if (!desks.length) return [];
  const t = tenant.id;
  const endpoint = keep('name', '${CHANNEL(endpoint)}');
  const result = `hotdesk/${t}/result-\${HD_ENDPOINT}`;
  const event = (step, ext) =>
    `UserEvent(HotDesk,HTenant: ${t},HStep: ${step},HExt: ${ext},HEndpoint: \${HD_ENDPOINT})`;
  return [
    '; ---- hot desking: sign in to a shared desk phone, and out again',
    `exten => ${SIGN_IN_CODE},1,NoOp(hot desk sign-in from \${CHANNEL(endpoint)})`,
    ' same => n,Answer()',
    ` same => n,Set(HD_ENDPOINT=${endpoint})`,
    ` same => n,GotoIf($[\${DIALPLAN_EXISTS(hotdesk-${t},\${HD_ENDPOINT},1)}]?ask)`,
    // Not a hot desk, or one with no registered 911 address.
    ' same => n,Playback(pbx-invalid)',
    ' same => n,Hangup()',
    ' same => n(ask),Read(HD_EXT,vm-extension&vm-then-pound,10,,1,8)',
    ' same => n,Set(HD_EXT=${FILTER(0-9,${HD_EXT})})',
    ' same => n,GotoIf($["${HD_EXT}" = ""]?bad)',
    // Locked after repeated wrong PINs: turned away before any PIN is asked.
    ` same => n,GotoIf($[\${DB_EXISTS(hotdesk/${t}/lock-\${HD_EXT})}]?locked:try)`,
    ' same => n(locked),GotoIf($[0${DB_RESULT} > ${EPOCH}]?refused:try)',
    // The portal answers each step in the switch's database (hotDeskEvent);
    // no answer within four seconds is a no.
    ` same => n(try),NoOp(\${DB_DELETE(${result})})`,
    ` same => n,${event('try', '${HD_EXT}')}`,
    ' same => n,Gosub(verdict)',
    ' same => n,GotoIf($["${HD_VERDICT}" != "go"]?refused)',
    // The switch checks the PIN itself, three tries, and hangs up after.
    ` same => n,VMAuthenticate(\${HD_EXT}@tenant-${t})`,
    ` same => n,${event('in', '${HD_EXT}')}`,
    ' same => n,Gosub(verdict)',
    ' same => n,GotoIf($["${HD_VERDICT}" != "ok"]?refused)',
    ' same => n,Playback(agent-loginok)',
    ' same => n,Hangup()',
    ' same => n(verdict),Set(HD_VERDICT=)',
    ' same => n,Set(HD_I=0)',
    ' same => n(wait),Wait(0.5)',
    ' same => n,Set(HD_I=$[${HD_I} + 1])',
    ` same => n,GotoIf($[\${DB_EXISTS(${result})}]?heard)`,
    ' same => n,GotoIf($[${HD_I} < 8]?wait)',
    ' same => n,Return()',
    ` same => n(heard),Set(HD_VERDICT=\${DB_DELETE(${result})})`,
    ' same => n,Return()',
    ' same => n(refused),Playback(beeperr&vm-goodbye)',
    ' same => n,Hangup()',
    ' same => n(bad),Playback(pbx-invalid)',
    ' same => n,Hangup()',
    '',
    `exten => ${SIGN_OUT_CODE},1,NoOp(hot desk sign-out from \${CHANNEL(endpoint)})`,
    ' same => n,Answer()',
    ` same => n,Set(HD_ENDPOINT=${endpoint})`,
    ` same => n,NoOp(\${DB_DELETE(${result})})`,
    ` same => n,${event('out', '')}`,
    ` same => n,Gosub(${SIGN_IN_CODE},verdict)`,
    ' same => n,GotoIf($["${HD_VERDICT}" != "ok"]?notdone)',
    ' same => n,Playback(agent-loggedoff)',
    ' same => n,Hangup()',
    // Nobody confirmed it: whoever signed in is still at this phone.
    ' same => n(notdone),Playback(beeperr&im-sorry&please-try-again)',
    ' same => n,Hangup()',
    '',
  ];
}

/**
 * The list the sign-in code checks, as a context of its own, written after
 * the account's context. Empty in the same cases as renderHotDesk.
 */
export function renderHotDeskList(tenant) {
  if (!hotdeskOn(tenant)) return [];
  const desks = db
    .prepare(`SELECT * FROM devices WHERE tenant_id = ? AND hotdesk = 1 ORDER BY sip_username`)
    .all(tenant.id);
  if (!desks.length) return [];
  const ready = desks.filter((d) => readiness(tenant, d).ok);
  return [
    '',
    `[hotdesk-${tenant.id}]  ; the phones that can be signed in to now: hot desks with a registered 911 address`,
    ...(ready.length
      ? ready.map((d) => `exten => ${safeEndpoint(d.sip_username)},1,NoOp(${safeEndpoint(d.sip_username)})`)
      : ['exten => none,1,NoOp(no hot desk is ready)']),
    '',
  ];
}
