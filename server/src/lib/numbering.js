import { db } from '../db/index.js';
import { HttpError } from './http.js';

/**
 * Extensions, ring groups, queues and IVRs all live in one dialable
 * numbering space per tenant -- Asterisk resolves a dialled number against a
 * single context, so 600 cannot be both a seat and a ring group. Every
 * creation path must go through here or the dialplan silently shadows one.
 */
const SPACES = [
  ['extensions', 'an extension'],
  ['ring_groups', 'a ring group'],
  ['queues', 'a queue'],
  ['ivrs', 'an IVR menu'],
];

export function assertNumberFree(tenantId, number, { ignore } = {}) {
  for (const [table, description] of SPACES) {
    const row = db
      .prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND number = ?`)
      .get(tenantId, String(number));
    if (!row) continue;
    // Allow a row to keep its own number when being edited.
    if (ignore && ignore.table === table && ignore.id === row.id) continue;
    throw new HttpError(409, `${number} is already used by ${description}`);
  }
}
