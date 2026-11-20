import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';

/**
 * What a handset did with a call wake, told back to the switch.
 *
 * Unauthenticated, and mounted ahead of the gated mobile routes on purpose.
 * The wake path runs headless, and restoring the session is one of the things
 * it can fail at; a receipt that needed a session would go missing in exactly
 * the case it exists to describe. The wake's own call_id stands in for one.
 * It is a random UUID minted per wake, stamped on the token the push went to,
 * and known to nothing but the handset that received it. A receipt has to
 * quote it, for the install it was sent to, and only the latest wake counts,
 * so a stale or guessed one changes nothing.
 *
 * Nothing here is trusted beyond that. The report is stored as an opaque,
 * capped string for the doctor to print, and nothing acts on it.
 */
export const router = Router();

const receiptSchema = z.object({
  install_id: z.string().min(1).max(200),
  call_id: z.string().min(1).max(64),
  // Optional in so many words: a receipt with no report is still a receipt.
  report: z.unknown().optional(),
});

router.post(
  '/wake-receipt',
  wrap(async (req, res) => {
    const body = parse(receiptSchema, req.body);
    const token = db
      .prepare(
        `SELECT t.id, t.last_wake_id FROM push_tokens t
           JOIN devices d ON d.id = t.device_id
          WHERE d.install_id = ? AND d.kind = 'mobile'
          ORDER BY t.id DESC LIMIT 1`,
      )
      .get(body.install_id);
    if (!token) throw new HttpError(404, 'No such install.');
    if (!token.last_wake_id || token.last_wake_id !== body.call_id) {
      // Recorded before it is refused. A refusal still says the build has
      // the receipt code and could reach the portal, which is most of what a
      // missing receipt leaves in doubt -- and the doctor reads it.
      db.prepare(
        `UPDATE push_tokens SET last_receipt_attempt_at = datetime('now'), last_receipt_attempt_error = ? WHERE id = ?`,
      ).run(
        token.last_wake_id
          ? 'the wake id did not match the last wake sent to this install'
          : 'no wake has been sent to this install',
        token.id,
      );
      throw new HttpError(404, 'No wake with that id was sent to that install.');
    }

    let report = '';
    try {
      report = JSON.stringify(body.report ?? null).slice(0, 4000);
    } catch {
      report = '';
    }
    db.prepare(
      `UPDATE push_tokens
          SET last_wake_report = ?, last_wake_reported_at = datetime('now'),
              last_receipt_attempt_at = datetime('now'), last_receipt_attempt_error = ''
        WHERE id = ?`,
    ).run(report, token.id);
    res.json({ data: { ok: true } });
  }),
);
