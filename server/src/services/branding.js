import { db } from '../db/index.js';
import { PLATFORM_BRAND, brandFrom } from '../lib/email-layout.js';
import { resellerAgreement } from './billing.js';

/**
 * Whose name goes on an email.
 *
 * The platform's, almost always. Every message the portal sends carries
 * the Skyway template -- the operator is the provider, and the email says
 * so -- except for the customers of a wholesale reseller. A wholesale
 * reseller is its customers' provider: it contracts with them, bills them,
 * supports them and carries the compliance (docs/legal, the wholesale
 * agreement), and its customers have never heard of the platform. Their
 * emails carry the reseller's brand: the brand name they set, or their
 * company name if they set none.
 *
 * Which terms a reseller is on decides it, not whether they typed a brand
 * name: a revenue-share reseller with a brand name is still introducing
 * customers to the platform, and the customer's provider is the platform.
 * The same is true under Co-Op, where the platform holds the customer's
 * contract and sends the bill: its name is the one on it.
 */

const RESELLER_FOR_TENANT = `SELECT r.*, t.id AS tenant_id, t.name AS tenant_name
     FROM tenants t JOIN resellers r ON r.id = t.reseller_id
    WHERE t.id = ?`;
const RESELLER_BY_ID = `SELECT * FROM resellers WHERE id = ?`;

/** The agreements under which the platform, not the reseller, is the customer's provider. */
const PLATFORM_IS_PROVIDER = new Set(['revshare', 'coop']);

/**
 * Whether a reseller is its customers' provider.
 *
 * Under revenue share and Co-Op the platform is the provider. Every other
 * model -- markup, and the legacy discount terms a reseller with no
 * agreement is read as -- has the reseller buying at wholesale and selling
 * as its own.
 */
export function isWholesale(reseller) {
  if (!reseller) return false;
  return !PLATFORM_IS_PROVIDER.has(resellerAgreement(reseller).model);
}

/** The brand a customer account's people see, and the account's name for the corner of the page. */
export function brandForTenant(tenantId) {
  const row = tenantId ? db.prepare(RESELLER_FOR_TENANT).get(Number(tenantId)) : null;
  if (!row) return { brand: PLATFORM_BRAND, tenant: null };
  return {
    brand: isWholesale(row) ? brandFrom(row, { fallback: row.name }) : PLATFORM_BRAND,
    tenant: { id: row.tenant_id, name: row.tenant_name },
  };
}

/** The brand a reseller's own staff see: theirs if they are wholesale, the platform's otherwise. */
export function brandForReseller(resellerId) {
  const row = resellerId ? db.prepare(RESELLER_BY_ID).get(Number(resellerId)) : null;
  return row && isWholesale(row) ? brandFrom(row, { fallback: row.name }) : PLATFORM_BRAND;
}
