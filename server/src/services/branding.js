import { db } from '../db/index.js';
import { SKYWAY, brandFrom } from '../lib/email-layout.js';

/**
 * Whose name goes on an email.
 *
 * The same rule the sidebar follows, in one place, so a customer's voicemail
 * notification and the portal it links to never disagree about who sent it.
 *
 * A customer account's emails carry the brand of the reseller who sold it:
 * their brand name if they set one, otherwise their company name -- never
 * the platform's, because a white-labelled reseller's customer has not
 * heard of it. Staff-facing mail carries the reseller's brand if they set
 * one and the platform's otherwise, which is exactly what their own
 * sidebar shows them.
 */

// Prepared on first use, not at import: this module is loaded by the seed
// and by migrations before the tables it reads exist.
const RESELLER_FOR_TENANT = `SELECT r.name, r.brand_name, r.brand_color, r.support_email, r.support_phone,
          t.id AS tenant_id, t.name AS tenant_name
     FROM tenants t JOIN resellers r ON r.id = t.reseller_id
    WHERE t.id = ?`;
const RESELLER_BY_ID = `SELECT name, brand_name, brand_color, support_email, support_phone FROM resellers WHERE id = ?`;

/** The brand a customer account's people see, and the account's name for the corner of the page. */
export function brandForTenant(tenantId) {
  const row = tenantId ? db.prepare(RESELLER_FOR_TENANT).get(Number(tenantId)) : null;
  if (!row) return { brand: SKYWAY, tenant: null };
  return {
    brand: brandFrom(row, { fallback: row.name }),
    tenant: { id: row.tenant_id, name: row.tenant_name },
  };
}

/** The brand a reseller's own staff see. */
export function brandForReseller(resellerId) {
  const row = resellerId ? db.prepare(RESELLER_BY_ID).get(Number(resellerId)) : null;
  return row ? brandFrom(row, { fallback: 'Skyway' }) : SKYWAY;
}
