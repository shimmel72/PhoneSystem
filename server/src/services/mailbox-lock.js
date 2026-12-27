import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { keep } from '../lib/dialplan-filter.js';
import { brandForTenant } from './branding.js';
import { sendQuietly } from './account-notices.js';
import { mailboxLockedEmail } from './email-templates.js';

/**
 * Wrong voicemail PINs, counted from one call to the next, and the lock that
 * follows too many.
 *
 * Asterisk's voicemail allows three tries on a call, hangs up, and forgets. A
 * four-digit PIN has ten thousand answers, the way in is open to any telephone
 * in the world (press * at a greeting), and a program that rings all night has
 * them all by the end of the week. So every way in asks for the mailbox number
 * first and goes through one place ([vm-login-<account>], renderMailboxLogins
 * below), which says which mailbox is being tried before the PIN is asked for
 * and how the call ended after it.
 *
 * Two counts for each mailbox, and each has a lock of its own:
 *
 *   own     *97 from a phone on the line the mailbox belongs to. Nobody
 *           outside the office can reach it, so nobody outside can lock a
 *           person out of their own messages on their own phone.
 *   phone   every other way in by telephone: *98, *98 with a number after it,
 *           and * at a greeting or a menu.
 *
 * The portal and the mobile app ask for no PIN and are never locked.
 *
 * What counts. Three wrong PINs end the call and count as three. The switch
 * does not say how many a caller keyed who hung up sooner, so that is counted
 * from how long they were at the prompt: as many as there was time for (see
 * couldHaveTried), and on the person's own phone fewer, because there it is
 * somebody who thought better of it far more often than a guesser. A right PIN
 * counts for nothing, and on the person's own phone it clears the count,
 * because whoever is at it knows the PIN.
 *
 * The lock is a time in the switch's own database, where the next call is
 * turned away before it is asked for a PIN. So it holds while the portal is
 * being restarted. The counting needs the portal; while it is down a caller
 * has the three tries a call that everybody had before.
 */

/** Wrong PINs within WINDOW_MINUTES before the way in is locked. */
export const LOCK_AFTER = 10;
export const WINDOW_MINUTES = 60;
/** The first lock. Each one after it is twice as long, to MAX_LOCK_MINUTES. */
export const FIRST_LOCK_MINUTES = 15;
export const MAX_LOCK_MINUTES = 240;
/** A day without a lock and the next is a first one again. */
const FORGET_HOURS = 24;
/** The owner is written to once for a run of locks; again only when it is still going on a week later. */
const TELL_AGAIN_DAYS = 7;
/**
 * Calls at the PIN prompt of one mailbox at one time. The count above moves
 * when a call ends, so without this a hundred calls at once would each have
 * their three tries before the first of them was counted.
 */
export const CALLS_AT_ONCE = 3;
/**
 * The most PINs a caller can have tried who was at the prompt this many whole
 * seconds. "Login incorrect" lasts a second and a half and cannot be keyed
 * over, so a program that hangs up the moment it has its third answer needs
 * three seconds and a bit.
 */
const couldHaveTried = (door, seconds) => (door === 'own' ? (seconds >= 3 ? 2 : 1) : seconds >= 3 ? 3 : seconds >= 1 ? 2 : 1);

const DOORS = new Set(['own', 'phone']);

/** A mailbox in use, by the number the switch knows it by. */
const boxOf = (tenantId, mailbox) =>
  db.prepare("SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ? AND status = 'active'").get(Number(tenantId), String(mailbox));

const lockRow = (tenantId, mailbox, door) =>
  db.prepare("SELECT *, locked_until > datetime('now') AS locked FROM voicemail_pin_locks WHERE tenant_id = ? AND mailbox = ? AND door = ?")
    .get(Number(tenantId), String(mailbox), door);

const epoch = (stamp) => Math.floor(Date.parse(`${String(stamp).replace(' ', 'T')}Z`) / 1000);

/** The locks on a mailbox now, for the screen: [{ door, until }]. Empty nearly always. */
export function locksOn(tenantId, mailbox) {
  return db
    .prepare("SELECT door, locked_until AS until FROM voicemail_pin_locks WHERE tenant_id = ? AND mailbox = ? AND locked_until > datetime('now') ORDER BY door")
    .all(Number(tenantId), String(mailbox));
}

/** Tells the switch. A switch that cannot be told now is told by the next call that tries (see 'try' below). */
async function tellSwitch(driver, tenantId, mailbox, door, until) {
  try {
    await driver?.setMailboxLock?.(Number(tenantId), String(mailbox), door, until);
  } catch (err) {
    console.error(`[voicemail] the switch was not told about the lock on mailbox ${mailbox}: ${err.message}`);
  }
}

/** Wrong PINs for one way in within the window. */
const counted = (key) =>
  db
    .prepare(
      `SELECT coalesce(sum(tries), 0) AS n FROM voicemail_pin_tries
        WHERE tenant_id = ? AND mailbox = ? AND door = ? AND at > datetime('now', '-${WINDOW_MINUTES} minutes')`,
    )
    .get(...key).n;

const count = (key, callId, tries) =>
  db
    .prepare(
      `INSERT INTO voicemail_pin_tries (tenant_id, mailbox, door, call_id, tries) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, mailbox, door, call_id) DO UPDATE SET tries = tries + excluded.tries, at = excluded.at`,
    )
    .run(...key, callId, tries);

async function lock({ box, door, driver }) {
  const key = [box.tenant_id, box.mailbox, door];
  const wrong = counted(key);
  const before = db
    .prepare(`SELECT *, locked_until > datetime('now', '-${FORGET_HOURS} hours') AS recent,
                     told_at > datetime('now', '-${TELL_AGAIN_DAYS} days') AS told
                FROM voicemail_pin_locks WHERE tenant_id = ? AND mailbox = ? AND door = ?`)
    .get(...key);
  const run = before?.recent ? before.locks + 1 : 1;
  const minutes = Math.min(FIRST_LOCK_MINUTES * 2 ** (run - 1), MAX_LOCK_MINUTES);
  const tell = run === 1 || !before?.told;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO voicemail_pin_locks (tenant_id, mailbox, door, locks, locked_until, told_at)
       VALUES (?, ?, ?, ?, datetime('now', ?), CASE WHEN ? THEN datetime('now') END)
       ON CONFLICT (tenant_id, mailbox, door) DO UPDATE SET locks = excluded.locks, locked_until = excluded.locked_until,
         told_at = coalesce(excluded.told_at, told_at)`,
    ).run(...key, run, `+${minutes} minutes`, tell ? 1 : 0);
    // The next lock is for the next ten, not for these again.
    db.prepare('DELETE FROM voicemail_pin_tries WHERE tenant_id = ? AND mailbox = ? AND door = ?').run(...key);
  })();
  // The switch first: the email and the log can wait for it, the guessing cannot.
  await tellSwitch(driver, ...key, epoch(lockRow(...key).locked_until));
  audit({ user: { id: null, email: 'voicemail sign-in', role: 'system' } }, {
    action: 'voicemail.locked',
    entity: 'voicemail_box',
    entityId: box.id,
    tenantId: box.tenant_id,
    detail: {
      mailbox: box.mailbox,
      way_in: door === 'own' ? '*97 on its own phone' : 'every other telephone',
      wrong_pins: wrong,
      minutes,
    },
  });
  if (tell) tellOwner({ box, door, minutes, wrong });
  return minutes;
}

/**
 * Whoever's mailbox it is: the person on the line, at the address they sign in
 * with, or the address the mailbox sends to. A shared mailbox with no address
 * goes to the account's administrators, and so does anything with nobody else
 * to tell: an administrator is who can lift the lock.
 */
function tellOwner({ box, door, minutes, wrong }) {
  try {
    const holder = box.extension_id
      ? db.prepare("SELECT u.name, u.email FROM extensions e JOIN users u ON u.id = e.user_id AND u.status = 'active' WHERE e.id = ?").get(box.extension_id)
      : null;
    const own = String(holder?.email || box.email || '').trim();
    const to = own
      ? [{ email: own, name: holder?.name ?? '' }]
      : db.prepare("SELECT email, name FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id").all(box.tenant_id);
    const { brand, tenant } = brandForTenant(box.tenant_id);
    for (const one of to) {
      sendQuietly(
        mailboxLockedEmail({
          to: one.email, name: one.name, mailbox: box.mailbox, boxName: box.name, account: tenant?.name ?? '', owner: Boolean(own),
          door, minutes, wrong, brand,
        }),
        `voicemail lock on tenant ${box.tenant_id}`,
      );
    }
  } catch (err) {
    console.error(`[voicemail] nobody was told that mailbox ${box.mailbox} is locked: ${err.message}`);
  }
}

/**
 * A MailboxPin UserEvent from [vm-login-<account>]. VStep is:
 *
 *   try     the PIN is about to be asked for
 *   ok      it was right
 *   wrong   it was wrong three times and the switch ended the call
 *   left    the caller hung up, or went back to choose a mailbox, VSecs after
 *           being asked
 *
 * The try is counted before the PIN is keyed and settled when the call ends,
 * so a call whose ending is never heard of still counts for one.
 *
 * Never throws: this runs on the AMI event loop.
 */
export async function mailboxPinEvent(e, driver = null) {
  try {
    const door = String(e.VDoor ?? '');
    const mailbox = String(e.VBox ?? '').replace(/\D/g, '').slice(0, 20);
    const callId = String(e.VCall ?? '').slice(0, 64);
    // Only a mailbox there is: a caller keying numbers at random must not
    // fill a table.
    const box = mailbox && DOORS.has(door) && callId ? boxOf(e.VTenant, mailbox) : null;
    if (!box) return { ok: false };
    const key = [box.tenant_id, box.mailbox, door];

    switch (String(e.VStep ?? '')) {
      case 'try': {
        db.prepare(`DELETE FROM voicemail_pin_tries WHERE at <= datetime('now', '-${WINDOW_MINUTES} minutes')`).run();
        const held = lockRow(...key);
        if (held?.locked) {
          // The call got this far, so the switch has lost its copy: a restart
          // from a backup, or a lock set while it could not be reached.
          await tellSwitch(driver, ...key, epoch(held.locked_until));
          return { ok: true, locked: true };
        }
        count(key, callId, 1);
        return { ok: true, tries: counted(key) };
      }
      case 'ok':
        if (door === 'own') db.prepare('DELETE FROM voicemail_pin_tries WHERE tenant_id = ? AND mailbox = ? AND door = ?').run(...key);
        else db.prepare('DELETE FROM voicemail_pin_tries WHERE tenant_id = ? AND mailbox = ? AND door = ? AND call_id = ?').run(...key, callId);
        return { ok: true, tries: 0 };
      case 'wrong':
      case 'left': {
        // One is already counted, by the try.
        const more = e.VStep === 'wrong' ? 2 : couldHaveTried(door, Number(e.VSecs) || 0) - 1;
        if (more) count(key, callId, more);
        const tries = counted(key);
        if (tries < LOCK_AFTER || lockRow(...key)?.locked) return { ok: true, tries };
        return { ok: true, locked: true, minutes: await lock({ box, door, driver }) };
      }
      default:
        return { ok: false };
    }
  } catch (err) {
    console.error(`[voicemail] a PIN try was not counted: ${err.message}`);
    return { ok: false };
  }
}

/**
 * Lets a mailbox in again: the count and the lock, both ways in. Quiet when
 * there was nothing to lift. Also what a new PIN and a deleted mailbox do, so
 * that nobody waits out the lock of a PIN that is no longer the PIN.
 */
export async function clearLocks({ tenantId, mailbox, by = null, boxId = null, driver = null }) {
  const locked = locksOn(tenantId, mailbox);
  db.transaction(() => {
    for (const table of ['voicemail_pin_tries', 'voicemail_pin_locks']) {
      db.prepare(`DELETE FROM ${table} WHERE tenant_id = ? AND mailbox = ?`).run(Number(tenantId), String(mailbox));
    }
  })();
  for (const { door } of locked) await tellSwitch(driver, tenantId, mailbox, door, 0);
  if (by && locked.length) {
    audit(by, { action: 'voicemail.unlocked', entity: 'voicemail_box', entityId: boxId ?? '', tenantId: Number(tenantId), detail: { mailbox: String(mailbox) } });
  }
  return locked.length;
}

// ------------------------------------------------------------ the dialplan ---

const LOGIN = (tenantId) => `vm-login-${Number(tenantId)}`;
/** Digits only: a phone can dial anything after *98, and this ends up in an event and a database key. */
const digits = (value) => `\${FILTER(0-9,${value})}`;

/** The lines that take a caller to the login, asking which mailbox. */
export const askWhichMailbox = (tenant) => [` same => n,Goto(${LOGIN(tenant.id)},ask,1)`];

/** The same with the mailbox known. `door` is whose count it goes to. */
export const askForPin = (tenant, mailbox, door) => [
  ` same => n,Set(VMP_BOX=${digits(mailbox)})`,
  ` same => n,Set(VMP_DOOR=${DOORS.has(door) ? door : 'phone'})`,
  ` same => n,GotoIf($["\${VMP_BOX}" = ""]?${LOGIN(tenant.id)},ask,1:${LOGIN(tenant.id)},pin,1)`,
];

/**
 * [vm-login-<account>]: the one place a mailbox is opened from a telephone.
 *
 * VMAuthenticate asks for the PIN, three times, and ends the call itself when
 * all three are wrong, so what happened is told by a hangup handler. Whether
 * the caller left or the switch ended it is in CHANNEL(hangupsource): the name
 * of whoever hung up, and nothing when the dialplan simply ran out.
 *
 * `a` is where voicemail goes when * is pressed at the PIN: back to being
 * asked which mailbox. It has to be here. Without it Asterisk goes on with the
 * mailbox of the caller's own number instead, whose PIN could then be tried
 * with the count going to another.
 *
 * The lock is looked at again after a right PIN, for the caller who was
 * already being asked when it was set.
 */
export function renderMailboxLogins(tenant, prompt) {
  const t = Number(tenant.id);
  const where = LOGIN(t);
  const group = `${t}-\${VMP_BOX}-\${VMP_DOOR}`;
  const locked = `$[0\${DB(vmlock/${t}/\${VMP_BOX}-\${VMP_DOOR})} > \${EPOCH}]`;
  const event = (step, more = '') =>
    ` same => n,UserEvent(MailboxPin,VTenant: ${t},VStep: ${step},VBox: \${VMP_BOX},VDoor: \${VMP_DOOR},VCall: ${keep('name', '${UNIQUEID}')}${more})`;
  return [
    `[${where}]  ; opening a mailbox from a telephone: which one, then its PIN, with the wrong ones counted`,
    'exten => ask,1,Set(VMP_DOOR=phone)',
    ' same => n,Set(VMP_ASKED=0)',
    // As long as voicemail's own login waits: ten seconds for the first key,
    // two after the last when nobody presses pound.
    ' same => n,Set(TIMEOUT(response)=10)',
    ' same => n,Set(TIMEOUT(digit)=2)',
    ` same => n(again),Read(VMP_KEYED,${prompt},20,,1)`,
    ` same => n,Set(VMP_BOX=${digits('${VMP_KEYED}')})`,
    ' same => n,GotoIf($["${VMP_BOX}" != ""]?pin,1)',
    // Only pound: the caller's own mailbox, as voicemail has always taken it.
    ` same => n,Set(VMP_BOX=${digits('${CALLERID(num)}')})`,
    ' same => n,GotoIf($["${VMP_BOX}" = ""]?none)',
    ` same => n,GotoIf($["\${VM_INFO(\${VMP_BOX}@tenant-${t},exists)}" = "1"]?pin,1)`,
    ' same => n(none),Set(VMP_ASKED=$[${VMP_ASKED} + 1])',
    ' same => n,GotoIf($[${VMP_ASKED} < 3]?again)',
    ' same => n,Playback(vm-goodbye)',
    ' same => n,Hangup()',
    '',
    'exten => pin,1,NoOp(mailbox ${VMP_BOX})',
    ` same => n,GotoIf(${locked}?locked,1)`,
    ` same => n,Set(GROUP(vmpin)=${group})`,
    ` same => n,GotoIf($[\${GROUP_COUNT(${group}@vmpin)} > ${CALLS_AT_ONCE}]?locked,1)`,
    event('try'),
    ' same => n,Set(VMP_AT=${EPOCH})',
    ` same => n,Set(CHANNEL(hangup_handler_push)=${where},ended,1)`,
    ` same => n,VMAuthenticate(\${VMP_BOX}@tenant-${t},s)`,
    ' same => n,Set(CHANNEL(hangup_handler_pop)=)',
    ' same => n,Set(VMP_AT=)',
    ' same => n,Set(GROUP(vmpin)=)',
    ` same => n,GotoIf(${locked}?locked,1)`,
    event('ok'),
    // `s`, which asks for no PIN: it was asked for on the line above, of this
    // mailbox. Nowhere else.
    ` same => n,VoiceMailMain(\${VMP_BOX}@tenant-${t},s)`,
    ' same => n,Hangup()',
    '',
    'exten => a,1,NoOp(* pressed at the PIN)',
    ' same => n,GotoIf($["${VMP_AT}" = ""]?ask,1)',
    ' same => n,Set(CHANNEL(hangup_handler_pop)=)',
    ' same => n,Set(GROUP(vmpin)=)',
    event('left', ',VSecs: $[${EPOCH} - ${VMP_AT}]'),
    ' same => n,Set(VMP_AT=)',
    ' same => n,Goto(ask,1)',
    '',
    'exten => ended,1,GotoIf($["${CHANNEL(hangupsource)}" = ""]?wrong)',
    event('left', ',VSecs: $[${EPOCH} - ${VMP_AT}]'),
    ' same => n,Return()',
    event('wrong').replace(' same => n,', ' same => n(wrong),'),
    ' same => n,Return()',
    '',
    // Not "locked": there is no stock recording that says so, and this is
    // what to do about it. The same words whoever is calling.
    'exten => locked,1,NoOp(mailbox ${VMP_BOX} is locked after too many wrong PINs)',
    ' same => n,Playback(sorry&please-try-call-later&vm-goodbye)',
    ' same => n,Hangup()',
    '',
  ];
}
