import fs from 'node:fs';
import { db } from '../db/index.js';
import { encrypt } from '../lib/secrets.js';
import { randomPin } from '../lib/slug.js';
import { PIN_DIGITS } from '../lib/pins.js';
import { HttpError } from '../lib/http.js';
import { boxFor, mailboxDir } from './voicemail.js';

/**
 * The mailbox that holds a routing object's number.
 *
 * A ring group and an IVR menu both say things to callers, and both follow
 * the same rule for where those recordings live: in the mailbox numbered like
 * them. That is what lets a greeting be re-recorded from any handset through
 * the ordinary voicemail menu, because app_voicemail writes into that
 * mailbox's folder and the dialplan reads the same folder at call time.
 *
 * The rule is the same for both, so the code is. What differs is the noun in
 * the sentences a refusal produces, which is the `what` argument.
 */

/**
 * The mailbox numbered like this row, if there is one that is not an
 * extension's. Null rather than a throw for the extension case, because the
 * dialplan renderer asks this too and a broken row must not take an
 * account's dialplan down.
 */
export function numberedMailbox(row) {
  const box = db
    .prepare('SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?')
    .get(row.tenant_id, String(row.number));
  if (!box || box.extension_id !== null) return null;
  return box;
}

/**
 * Creates the row's mailbox if it has none, and returns it.
 *
 * Adopts a general mailbox already on that number -- somebody made one by
 * hand for exactly this, and it should keep its messages -- and refuses one
 * that belongs to an extension, which the numbering check should have made
 * impossible and which would otherwise hand a department's greetings to a
 * person's line. The PIN is minted like an extension's: random, encrypted,
 * never the 1234 a hand-made box starts on.
 */
export function ensureNumberedBox(row, { what = 'ring group' } = {}) {
  const held = db
    .prepare('SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?')
    .get(row.tenant_id, String(row.number));
  if (held && held.extension_id !== null) {
    throw new HttpError(
      409,
      `Mailbox ${row.number} belongs to an extension, so the ${what} cannot use it for its greetings. `
        + `Give the ${what} a number no extension has.`,
    );
  }
  if (held) return held;

  const info = db
    .prepare(
      `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, pin)
       VALUES (?, NULL, ?, ?, ?)
       ON CONFLICT(tenant_id, mailbox) DO NOTHING`,
    )
    .run(row.tenant_id, String(row.number), row.name ?? '', encrypt(randomPin(PIN_DIGITS)));
  return info.changes ? boxFor(info.lastInsertRowid) : numberedMailbox(row);
}

/**
 * Moves the row's mailbox to a new number, spool folder and all.
 *
 * The folder is the part that matters. app_voicemail keys everything on the
 * mailbox number -- the greetings somebody recorded, the messages waiting --
 * so renumbering the row alone would leave every recording behind under the
 * old number, where nothing will ever read it.
 */
export function renumberNumberedBox(row, newNumber, { what = 'ring group' } = {}) {
  const to = String(newNumber);
  if (to === String(row.number)) return numberedMailbox(row);
  const box = numberedMailbox(row);
  if (!box) return null;

  const taken = db
    .prepare('SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?')
    .get(row.tenant_id, to);
  if (taken) {
    throw new HttpError(
      409,
      `Mailbox ${to} already exists on this account, so the ${what}'s greetings and messages cannot `
        + 'move there with it. Remove that mailbox first, or pick another number.',
    );
  }

  const from = mailboxDir(box);
  const dest = mailboxDir({ ...box, mailbox: to });
  db.prepare('UPDATE voicemail_boxes SET mailbox = ? WHERE id = ?').run(to, box.id);
  try {
    if (from && dest && fs.existsSync(from)) fs.renameSync(from, dest);
  } catch (err) {
    // The row moved and the folder did not: say so rather than let the menu
    // or group open on a mailbox with nothing in it and no explanation.
    throw new HttpError(
      500,
      `The mailbox was renumbered but its recordings could not be moved (${err.message}). `
        + `Move ${from} to ${dest} by hand, or the greetings will not play.`,
    );
  }
  return boxFor(box.id);
}
