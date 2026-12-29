/**
 * What Support, Billing and Read-only staff may do, on the page.
 *
 * The server decides (server/src/lib/platform-policy.js) and sends its answer
 * with the sign-in: the names of the routes the role may call, as
 * "PATCH /api/dids/:id", and for some of them which fields. The pages ask here
 * before offering something, so nobody is given a button that will be refused.
 * This is about being civil, not about keeping anybody out: the server refuses
 * whatever it is asked, whether or not there was a button.
 *
 * For everybody else there is no list, and the answer is always yes: what they
 * may do is settled by the role checks that were there before.
 *
 * Kept outside React, like the viewer's time zone, because buttons and plain
 * functions ask as well as pages. It changes only with the person signed in,
 * which draws every page again.
 */
export type PlatformAccess = {
  role: string;
  label: string;
  can: string;
  may: string[];
  fields: Record<string, string[]>;
};

let access: PlatformAccess | null = null;
let routes = new Set<string>();

export function setAccess(next: PlatformAccess | null | undefined) {
  access = next ?? null;
  routes = new Set(access?.may ?? []);
}

/**
 * May this person call the route, or all of them where several are named?
 *
 * "PATCH /api/extensions/:id#outbound_cid" asks about one field of it.
 * server/test/platform-roles.test.js reads the names written in these pages
 * and fails on one the server does not have.
 */
export function may(needs: string | string[] | undefined): boolean {
  if (!access || !needs) return true;
  if (Array.isArray(needs)) return needs.every((n) => may(n));
  const [route, field] = needs.split('#');
  if (!routes.has(route)) return false;
  return !field || !access.fields[route] || access.fields[route].includes(field);
}

/**
 * A form's answers without the ones this role may not set. The server refuses
 * a request that names one, even unchanged, and these forms send everything
 * they show. Pair it with `needs` on the field, so that nobody changes a value
 * that is then left behind.
 */
export function onlyWhatMay<T extends Record<string, any>>(route: string, body: T): T {
  const allowed = access?.fields[route];
  if (!allowed) return body;
  const which = route.startsWith('POST ') ? [...allowed, 'tenant_id'] : allowed;
  return Object.fromEntries(Object.entries(body).filter(([k]) => which.includes(k))) as T;
}

/** What each page is about: without it there is nothing on the page to see. */
const PAGES: Record<string, string> = {
  '/dashboard': 'GET /api/dashboard',
  '/resellers': 'GET /api/resellers',
  '/trunks': 'GET /api/platform/trunks',
  '/rates': 'GET /api/platform/rate-decks',
  '/carrier-check': 'GET /api/platform/carrier-comparisons',
  '/provisioning': 'GET /api/provisioning/models',
  '/tax': 'GET /api/platform/tax-rates',
  '/tax-tool': 'GET /api/platform/tax-report',
  '/security': 'GET /api/system/security/bans',
  '/agreements': 'GET /api/platform/agreements',
  '/trust': 'GET /api/trust/dno',
  '/filings': 'GET /api/platform/filings',
  '/email-templates': 'GET /api/platform/email-templates',
  '/staff': 'GET /api/staff',
  '/support': 'GET /api/support/requests',
  '/customers': 'GET /api/tenants',
  '/quotes': 'GET /api/quotes/:id',
  '/plans': 'GET /api/billing/plans',
  '/invoices': 'GET /api/billing/invoices',
  '/payouts': 'GET /api/billing/payouts',
  '/users': 'GET /api/users',
  '/directory': 'GET /api/organisation/directory',
  '/devices': 'GET /api/devices',
  '/phone': 'GET /api/softphone',
  '/texting': 'GET /api/texting/setup',
  '/chat': 'GET /api/chat/me',
  '/opening-hours': 'GET /api/schedules',
  '/hot-desks': 'GET /api/hotdesk',
  '/numbers': 'GET /api/dids',
  '/routing': 'GET /api/routing/:resource',
  '/call-blocking': 'GET /api/call-blocks',
  '/conferences': 'GET /api/conferences',
  '/resources': 'GET /api/resources',
  '/emergency': 'GET /api/e911',
  '/live': 'GET /api/system/channels',
  '/calls': 'GET /api/cdrs',
  '/quality': 'GET /api/system/quality',
  '/voicemail': 'GET /api/voicemail/boxes',
  '/recordings': 'GET /api/recordings',
  '/porting': 'GET /api/porting',
  '/audit': 'GET /api/system/audit',
  '/compliance': 'GET /api/compliance',
};

/** Whether a page has anything on it for this person. `/porting/status` goes with `/porting`. */
export function mayOpen(path: string): boolean {
  if (/^\/queues\/\d+\/wallboard/.test(path)) return may('GET /api/queues/:id/live');
  const own = PAGES[path.replace(/[?#].*$/, '')] ?? PAGES[`/${path.split(/[/?#]/)[1] ?? ''}`];
  return may(own);
}
