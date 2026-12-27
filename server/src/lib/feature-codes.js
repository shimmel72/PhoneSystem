import { db } from '../db/index.js';

/** What services/recording.js falls back to. Pinned to it by a test. */
const DEFAULT_RECORD_CODE = '*3';

/**
 * The star codes, in one place.
 *
 * They were scattered across the dialplan generator as literals -- `*8` in the
 * pickup renderer, `**` in the hints, `*97` in the voicemail block -- which
 * was survivable while a code appeared once. It stopped being survivable the
 * moment a *key* had to dial one: a line key that sends `*8` and a dialplan
 * that answers on `*88` is a button that does nothing, and the two halves are
 * eight hundred lines apart.
 *
 * So: one table, imported by both. Changing a code changes the dialplan and
 * every phone that carries a key for it, together, on the next sync.
 *
 * Kept short and star-prefixed because these are typed on a keypad in a hurry,
 * and deliberately clear of the ranges accounts use for extensions -- a
 * feature code that collides with somebody's extension is an extension that
 * cannot be dialled, and the person who finds out is the one being called.
 */
export const FEATURE_CODES = {
  /** Answer the call ringing at one particular desk: `**1001`. */
  pickup_direct: '**',
  /** Answer the oldest call in any pickup group this phone is in. */
  pickup_any_group: '*8',
  /** Answer the oldest call in one named pickup group: `*81` for group 1. */
  pickup_group: '*8',
  /** Answer anything ringing anywhere on the account. */
  pickup_company: '*88',
  /** Your own mailbox, from your own handset. */
  voicemail_own: '*97',
  /** Any mailbox: `*981001`. */
  voicemail_any: '*98',
  /** Sign in and out of a ring group: `*471` for group 1. */
  hunt_toggle: '*47',
  /** Sign in and out of a queue: `*481`. */
  queue_toggle: '*48',
  /** Open the account, close it, and light a lamp while it is closed. */
  night_mode: '*28',
  /** The company directory. */
  directory: '*411',
  /** A break in every queue you answer, and back. */
  queue_break: '*46',
  /**
   * Hot desking: sign in to a shared desk phone as yourself, and out again.
   * Only answered on an account with hot desking on and a hot desk phone
   * (services/hotdesk.js). *60 and *61 begin no other code here.
   */
  hotdesk_in: '*60',
  hotdesk_out: '*61',
  /**
   * Forwarding and do-not-disturb from the phone, the codes most phone
   * systems in North America use. Only on an account that has switched them
   * on (tenants.star_codes_enabled). None begins any other code here, and
   * none is a number anybody dials for help: 911, 933, 988 and 711 are
   * matched before any code.
   */
  forward_on: '*72',
  forward_off: '*73',
  dnd_on: '*78',
  dnd_off: '*79',
  /**
   * In front of an outside number, for one call that does not show the caller's:
   * `*6712125550143`. The code North American phone companies use for it. In
   * front of 911, 933, 988 or 711 it is ignored: the number is reached as if
   * dialled alone, with everything it is sent with.
   */
  hide_number: '*67',
};

/**
 * Codes that vary per account rather than being fixed.
 *
 * One-touch recording is the only one so far, and it is genuinely different
 * from the rest: it is not an extension anybody dials, it is a *DTMF feature*
 * the switch listens for inside a live call, and the account's recording
 * settings choose it. A key for it has to send digits into the call rather
 * than place one -- which is a different kind of key on every handset, and the
 * reason resolveKey marks it `dtmf`.
 */
export function featureCode(name, tenantId) {
  if (name === 'record') return recordCode(tenantId);
  return FEATURE_CODES[name] ?? '';
}

/**
 * The account's one-touch recording code, read straight from its settings.
 *
 * Read here rather than through services/recording.js on purpose: that module
 * pulls in the whole media stack -- the vault, the archive, the stores -- and
 * this one is imported by the key vocabulary, which the key editor loads on
 * every page view. The validation is the same three characters as touchCode(),
 * and the test pins the two together so they cannot drift.
 */
export function recordCode(tenantId) {
  const row = db
    .prepare('SELECT on_demand_code FROM recording_settings WHERE tenant_id = ?')
    .get(Number(tenantId));
  const raw = String(row?.on_demand_code ?? DEFAULT_RECORD_CODE).trim();
  return /^[*#0-9]{1,6}$/.test(raw) ? raw : DEFAULT_RECORD_CODE;
}

/**
 * A code and everything that could collide with it.
 *
 * Not used to refuse anything -- an account that has already numbered a ring
 * group *47 has a working system and does not need this to break it -- but the
 * doctor and the key editor both want to be able to say so.
 */
export const featureCodeList = () =>
  Object.entries(FEATURE_CODES).map(([name, code]) => ({ name, code }));
