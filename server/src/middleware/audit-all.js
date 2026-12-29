import { audit, summariseBody } from '../lib/audit.js';

/**
 * Every change a signed-in person makes is in the audit log -- including the
 * ones no route remembered to record.
 *
 * Most routes call `audit()` themselves, with an action that says what
 * happened in their own words ("port.updated"). That covers most of the
 * portal and none of what somebody forgets: a new route, a branch that
 * returns early, a handler written before the log existed. So this watches
 * every state-changing request, and once the response has gone out
 * successfully, writes an entry for any that the route did not record
 * itself: who, which method and path, the account, the address, and what was
 * sent (secrets masked, long values cut short -- see redact()).
 *
 * Only changes, and only people: a GET changes nothing; a refused request
 * (4xx, 5xx) changed nothing; and a carrier webhook, a phone fetching its
 * configuration or a handset's wake receipt has no signed-in user and is not
 * somebody changing the portal.
 */
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** POSTs that ask a question rather than change anything. */
const NOT_A_CHANGE = [
  /\/routing\/ai-receptionists\/\d+\/chat$/, // a test conversation with the agent
  /\/provisioning\/preview$/, // what a phone's file would look like
  /\/provisioning\/test-phones\/(rehearse\/|matrix$)/, // what a phone would make of its file
  /\/greetings\/[^/]+\/playback-token$/, // a link to listen to a greeting
  /\/e911\/[^/]+\/validate$/, // is this address deliverable
  /\/porting\/\d+\/refresh$/, // what does the carrier say now
  /\/fax-messages\/\d+\/refresh$/,
  // What people write to each other in chat. Recording it would put their words,
  // and who talks to whom, where an administrator and support read. What an
  // administrator does there is recorded by the route (routes/chat.js). Found
  // however Express finds the route: in any case, with a slash at the end or not.
  /^\/api\/chat\/(conversations|messages|files|search)(\/|$)/i,
  // That somebody is at the page, and what they choose to show: a line for each
  // would be the record of people's days that presence does not keep.
  /^\/api\/presence\/(active|me)(\/|$)/i,
  /\/softphone\/browser$/, // where a browser phone is connected; the route records it when that changes
];

const VERB = { POST: 'created', PUT: 'updated', PATCH: 'updated', DELETE: 'deleted' };
const isId = (s) => /^\d+$/.test(s) || /^[0-9a-f-]{16,}$/i.test(s) || /^[A-Za-z0-9_-]{24,}$/.test(s);

/** `PATCH /api/routing/ai-receptionists/5` as action, entity and id. */
export function describeChange(method, url) {
  const parts = String(url).split('?')[0].replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const words = parts.filter((p) => !isId(p));
  const ids = parts.filter(isId);
  const last = parts[parts.length - 1] ?? '';
  // POST /devices/5/push is the action "push" on device 5; POST /devices
  // creates one.
  const action =
    method === 'POST' && !isId(last) && ids.length && words.length > 1
      ? words.join('.')
      : `${words.join('.') || 'api'}.${VERB[method] ?? method.toLowerCase()}`;
  const entity = (ids.length ? parts[parts.lastIndexOf(ids[ids.length - 1]) - 1] : words[words.length - 1]) ?? '';
  return { action, entity: entity.replace(/[^\w-]/g, ''), entityId: ids[ids.length - 1] ?? '' };
}

/** The account a request was about: the one it named, else the person's own. */
function accountOf(req) {
  const named = Number(req.body?.tenant_id ?? req.query?.tenantId ?? req.scope?.tenantId);
  return Number.isInteger(named) && named > 0 ? named : req.user?.tenant_id ?? null;
}

export function auditEveryChange() {
  return (req, res, next) => {
    if (!MUTATING.has(req.method)) return next();
    const url = req.originalUrl;
    res.on('finish', () => {
      try {
        if (!req.user || req.audited || res.statusCode >= 400) return;
        const path = url.split('?')[0];
        if (NOT_A_CHANGE.some((re) => re.test(path))) return;
        const { action, entity, entityId } = describeChange(req.method, path);
        audit(req, {
          action,
          entity,
          entityId,
          tenantId: accountOf(req),
          detail: {
            request: `${req.method} ${path}`,
            status: res.statusCode,
            ...(req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length
              ? { sent: summariseBody(req.body) }
              : {}),
          },
        });
      } catch (err) {
        console.error('[audit] could not record', req.method, url, err.message);
      }
    });
    next();
  };
}
