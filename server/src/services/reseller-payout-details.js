import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { decrypt, encrypt } from '../lib/secrets.js';

/**
 * Where each reseller's payouts are sent.
 *
 * The portal moves no money: the operator pays from their bank, and this is
 * the account they pay into. That makes it the thing worth changing for
 * somebody who has got into a reseller's sign-in or its email, and changed
 * bank details are the usual way such payments are stolen. So:
 *
 *   A change is a new row and never an edit. The details in force stay in
 *   force for three days while the new ones wait, a payout is not recorded
 *   as sent to the new ones before then, and the new account number is not
 *   shown to anybody in the meantime.
 *
 *   Whoever was hearing about payouts before the change is told of it at
 *   once, at the address they had (services/reseller-notices.js). Three days
 *   is for them to say it was not them.
 *
 *   The account number is encrypted, shown everywhere as its last four
 *   digits, and shown whole only to a platform administrator who types their
 *   password again. Each time is in the activity log.
 *
 * The one set not held is the first a platform administrator types for a
 * reseller that had none: there is nothing it replaces.
 */

export const HOLD_DAYS = 3;

export const METHODS = { ach: 'Bank transfer (ACH)', wire: 'Wire transfer', check: 'Cheque by post' };

/** The database's own time, as a Date. */
export const utc = (stored) => new Date(`${String(stored).replace(' ', 'T')}Z`);

const LATEST = 'SELECT * FROM reseller_payout_details WHERE reseller_id = ? AND withdrawn_at IS NULL';

/** The details payouts go to now: the newest whose hold is over. */
export const detailsInForce = (resellerId) =>
  db.prepare(`${LATEST} AND (hold_until IS NULL OR hold_until <= datetime('now')) ORDER BY id DESC LIMIT 1`).get(Number(resellerId)) ?? null;

/** Changed details still waiting out their hold, or null. */
export const heldDetails = (resellerId) =>
  db.prepare(`${LATEST} AND hold_until > datetime('now') ORDER BY id DESC LIMIT 1`).get(Number(resellerId)) ?? null;

/** Details as a screen may have them: the account number is never among them. */
export function shownDetails(row) {
  if (!row) return null;
  const { account_number, withdrawn_at, withdrawn_by, ...rest } = row;
  return { ...rest, method_name: METHODS[row.method] ?? row.method, has_account_number: Boolean(account_number) };
}

/** In a few words, for a table: how, the last four, and until when a change is on hold. */
export function detailsSummary(resellerId) {
  const now = detailsInForce(resellerId);
  const held = heldDetails(resellerId);
  return {
    method: now?.method ?? null,
    method_name: now ? METHODS[now.method] : null,
    last4: now?.account_last4 ?? '',
    hold_until: held?.hold_until ?? null,
  };
}

/** A US bank routing number, by the check digit every one of them carries. */
function isRoutingNumber(value) {
  if (!/^\d{9}$/.test(value)) return false;
  const d = [...value].map(Number);
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0 && value !== '000000000';
}

/**
 * The end of an account or tax number, to know it by: four digits of one
 * that is long enough for that, and never more than half of a short one.
 */
export const lastFour = (value) => {
  const shown = Math.min(4, Math.floor(String(value).length / 2));
  return shown ? String(value).slice(-shown) : '';
};

/** What was typed, checked and tidied for its method, or a 422 naming the field. */
function checked(body, inForce) {
  const bad = {};
  const text = (name) => String(body[name] ?? '').trim();
  const out = {
    method: body.method,
    account_name: text('account_name'),
    contact_email: text('contact_email'),
    bank_name: '',
    account_type: '',
    routing_number: '',
    mail_to: '',
    account_number: '',
  };
  if (out.method === 'check') {
    out.mail_to = text('mail_to');
    if (out.mail_to.length < 10) bad.mail_to = 'The address the cheque is posted to';
  } else {
    out.bank_name = text('bank_name');
    out.routing_number = text('routing_number').replace(/[\s-]/g, '').toUpperCase();
    out.account_number = text('account_number').replace(/[\s-]/g, '').toUpperCase();
    if (!out.bank_name) bad.bank_name = 'The name of the bank';
    if (out.method === 'ach') {
      out.account_type = body.account_type === 'savings' ? 'savings' : 'checking';
      if (!isRoutingNumber(out.routing_number)) bad.routing_number = 'That is not a US routing number. It is nine digits; check each one.';
      if (out.account_number && !/^\d{4,17}$/.test(out.account_number)) bad.account_number = 'A US account number is 4 to 17 digits';
    } else {
      if (!isRoutingNumber(out.routing_number) && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(out.routing_number)) {
        bad.routing_number = 'A nine-digit US routing number, or a SWIFT code of 8 or 11 letters and digits';
      }
      if (out.account_number && !/^[A-Z0-9]{4,34}$/.test(out.account_number)) bad.account_number = 'An account number or IBAN: 4 to 34 letters and digits';
    }
    // Saved again without retyping it, the number stays -- but only for the
    // same bank. The number belongs with the routing number it was given with.
    // And only the number in use, never one on hold: whoever corrects an
    // email address must not put a thief's account number in under their own
    // name without having seen it.
    if (!out.account_number) {
      const same = inForce?.account_number && inForce.method === out.method && inForce.routing_number === out.routing_number;
      if (same) out.account_number = decrypt(inForce.account_number);
      else bad.account_number = 'The account number';
    }
  }
  if (Object.keys(bad).length) throw new HttpError(422, 'Validation failed', bad);
  return out;
}

const COMPARED = ['method', 'account_name', 'bank_name', 'account_type', 'routing_number', 'mail_to', 'contact_email'];

/**
 * Puts new details in place, on hold unless they are the first and typed by
 * the platform. Returns the row and what it replaces.
 */
export function savePayoutDetails(resellerId, body, { by = '', byPlatform = false } = {}) {
  const id = Number(resellerId);
  return db.transaction(() => {
    const inForce = detailsInForce(id);
    const held = heldDetails(id);
    const current = held ?? inForce;
    const next = checked(body, inForce);
    if (
      current &&
      COMPARED.every((k) => String(current[k]) === String(next[k])) &&
      (current.account_number ? decrypt(current.account_number) : '') === next.account_number
    ) {
      throw new HttpError(409, held ? 'Those are the details already waiting' : 'Those are the details already on file: nothing was changed');
    }
    const first = !db.prepare('SELECT 1 FROM reseller_payout_details WHERE reseller_id = ? LIMIT 1').get(id);
    const hold = !(first && byPlatform);
    if (held) withdraw(held.id, by);
    const row = db
      .prepare(
        `INSERT INTO reseller_payout_details (reseller_id, method, account_name, bank_name, account_type, routing_number,
                                              account_number, account_last4, mail_to, contact_email, set_by, hold_until)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, ${hold ? `datetime('now', '+${HOLD_DAYS} days')` : 'NULL'}) RETURNING *`,
      )
      .get(
        id, next.method, next.account_name, next.bank_name, next.account_type, next.routing_number,
        next.account_number ? encrypt(next.account_number) : '', lastFour(next.account_number), next.mail_to, next.contact_email, by,
      );
    return { row, replaces: inForce, withdrew: held };
  })();
}

/** A set that never came into force: kept as a record of what was asked for, without its number. */
function withdraw(rowId, by) {
  db.prepare("UPDATE reseller_payout_details SET withdrawn_at = datetime('now'), withdrawn_by = ?, account_number = '' WHERE id = ?").run(by, rowId);
}

/** Cancels details still on hold. The ones in force stay in force. */
export function cancelHeldDetails(resellerId, by) {
  const held = heldDetails(resellerId);
  if (!held) throw new HttpError(409, 'There is no change waiting');
  withdraw(held.id, by);
  return held;
}

/**
 * The whole account number, for the administrator about to pay into it. The
 * caller has checked their password. Not for details on hold: until the hold
 * is over nobody should be typing them into a bank.
 */
export function accountNumber(resellerId, detailsId) {
  const row = db.prepare('SELECT * FROM reseller_payout_details WHERE id = ? AND reseller_id = ?').get(Number(detailsId), Number(resellerId));
  if (!row || row.withdrawn_at || !row.account_number) throw new HttpError(404, 'There is no account number on file there');
  if (row.id === heldDetails(resellerId)?.id) {
    throw new HttpError(409, 'These details were changed and are on hold. The account number can be shown when the hold is over.');
  }
  return { row, account_number: decrypt(row.account_number) };
}

/**
 * Empties the account numbers of details that have been replaced. The last
 * four digits stay, which is enough to say where a past payment went.
 */
export function forgetReplacedNumbers() {
  return db
    .prepare(
      `UPDATE reseller_payout_details SET account_number = ''
        WHERE account_number != '' AND EXISTS (
          SELECT 1 FROM reseller_payout_details n
           WHERE n.reseller_id = reseller_payout_details.reseller_id AND n.id > reseller_payout_details.id
             AND n.withdrawn_at IS NULL AND (n.hold_until IS NULL OR n.hold_until <= datetime('now')))`,
    )
    .run().changes;
}
