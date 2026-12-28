import { db } from '../db/index.js';
import { PLATFORM_BRAND, brandFrom } from '../lib/email-layout.js';
import { resellerAgreement } from './billing.js';
import { brandColor, hexColor, hostname, mfaIssuer, portalName } from '../lib/brand.js';

/**
 * Whose name goes on an email.
 *
 * And on the portal itself, which has to agree with it (portalBrand below).
 *
 * The platform's, almost always. Every message the portal sends carries
 * the platform's template -- the operator is the provider, and the email says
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
const PLATFORM_IS_PROVIDER = new Set(['revshare', 'coop', 'house']);

/**
 * Whether a reseller is its customers' provider.
 *
 * Under revenue share and Co-Op the platform is the provider, and so it is
 * for the customers it sold itself (house). Every other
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

export const logoUrl = (r) => (r.logo_type && r.logo_updated_at ? `/api/brand/reseller-logo/${r.id}?v=${encodeURIComponent(r.logo_updated_at)}` : null);

const platformBrand = () => ({ platform: true, name: portalName(), color: brandColor(), logo_url: null });

/**
 * The name on a person's emails, in the form the web app draws.
 *
 * `account` is anybody with a tenant_id, a reseller_id or neither.
 */
export function providerBrand(account) {
  const row = account?.tenant_id
    ? db.prepare(RESELLER_FOR_TENANT).get(Number(account.tenant_id))
    : account?.reseller_id
      ? db.prepare(RESELLER_BY_ID).get(Number(account.reseller_id))
      : null;
  if (row && isWholesale(row)) {
    const brand = brandFrom(row, { fallback: row.name });
    const logo = logoUrl(row);
    // The house reseller is often called by the platform's own name, and is
    // the platform -- unless it has a picture of its own to show.
    if (!brand.platform || logo) {
      return { platform: false, name: brand.platform ? row.brand_name || row.name : brand.name, color: hexColor(row.brand_color), logo_url: logo };
    }
  }
  return platformBrand();
}

/**
 * Whose name the portal wears for a person.
 *
 * For a customer's people, whoever their emails are from. It used to be the
 * reseller whenever the reseller had typed a brand name, so somebody whose
 * contract and bill come from the platform read the platform's name in their
 * inbox and the reseller's in the corner of the page.
 *
 * A reseller's own staff keep the name and logo they put on their own
 * console, whatever their terms: nobody is misled about who they work for.
 */
export function portalBrand(account) {
  if (account?.tenant_id || !account?.reseller_id) return providerBrand(account);
  const row = db.prepare(RESELLER_BY_ID).get(Number(account.reseller_id));
  const logo = row ? logoUrl(row) : null;
  if (!row || !(row.brand_name || logo)) return platformBrand();
  return { platform: false, name: row.brand_name || row.name, color: hexColor(row.brand_color), logo_url: logo };
}

/**
 * The reseller whose own address a request came in on, when they are their
 * customers' provider. Under Co-Op and revenue share the platform is, so
 * their address shows the platform's name, as the emails do.
 */
export function resellerAt(host) {
  const name = hostname(host);
  if (!name) return null;
  try {
    const row = db.prepare("SELECT * FROM resellers WHERE custom_domain != '' AND custom_domain = ?").get(name);
    return row && isWholesale(row) ? row : null;
  } catch {
    return null;
  }
}

/**
 * What an authenticator app, and the text that carries a code, call this
 * sign-in for one person. MFA_ISSUER, where the operator has set it, is an
 * answer they have already given for everybody.
 */
export function signInName(account) {
  if (String(process.env.MFA_ISSUER ?? '').trim()) return mfaIssuer();
  const brand = providerBrand(account);
  return brand.platform ? mfaIssuer() : brand.name;
}
