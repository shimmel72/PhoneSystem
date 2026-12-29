import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import {
  CODE_MINUTES, MOST_BROWSERS, browserHolder, browsersOf, browsersOn, connectBrowser, disconnectBrowser, makeCode, switchForAccount, whyNotHere, whyNotThem, wrongCode,
} from '../lib/calling-browsers.js';
import { extensionZip } from '../lib/browser-extension.js';
import { portalName } from '../lib/brand.js';
import { pageBrand } from '../lib/brand-page.js';
import { outsideNumber, ownPhones, placeCall, placedCall } from '../lib/click-call.js';
import { HttpError, optionalId, parse, wrap } from '../lib/http.js';
import { account, isOwnAdministrator } from '../lib/integration-access.js';
import { openBrowserStream } from '../lib/live-stream.js';
import { countHit, usedUp } from '../middleware/throttle.js';
import { resellerAt } from '../services/branding.js';
import { ringNotices } from '../services/ring-notice.js';

/**
 * Calling from any web page, with the browser extension. docs/browser-extension.md.
 *
 * Two routers. `clickRouter` is all that a connected browser's key opens, and
 * stands in front of the session check, so that nothing behind it ever sees one
 * (lib/calling-browsers.js). `router` is the pages of the portal where people
 * connect their browser and administrators switch it on and end it; it takes a
 * session like everything else.
 */
export const clickRouter = Router();

/** Wrong codes of one address in an hour. Right ones are not counted: an office shares an address. */
const GUESSES = { name: 'calling-browser-code', limit: 20, windowMs: 3_600_000 };

clickRouter.post(
  '/connect',
  wrap(async (req, res) => {
    if (usedUp(GUESSES, req.ip)) throw new HttpError(429, 'Too many wrong codes from this address. Try again in an hour.');
    const body = parse(z.object({ code: z.string().max(40), name: z.string().max(200).optional() }), req.body ?? {});
    const made = connectBrowser(body.code, { name: body.name, ip: req.ip });
    if (!made) {
      countHit(GUESSES, req.ip);
      throw wrongCode();
    }
    const { user, browser, token } = made;
    audit({ user, ip: req.ip }, {
      action: 'calling_browser.connected', entity: 'user', entityId: user.id, tenantId: user.tenant_id,
      detail: { browser: browser.name, code_made_by: browser.made_by },
    });
    res.status(201).json({ data: { token, ...aboutPerson(user, browser) } });
  }),
);

/**
 * Where this portal is, for the extension to have filled in. A provider's own
 * address where it was asked for there; otherwise the one the server was told,
 * and without that the one it was asked at.
 */
function addressOf(req) {
  const asked = `${req.protocol}://${req.headers.host}`;
  const told = String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
  if (told && !resellerAt(req.headers.host)) return told;
  return /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(asked) ? asked : '';
}

/** The extension itself. It holds nothing secret and people without a login need it too. */
clickRouter.get(
  '/extension.zip',
  wrap(async (req, res) => {
    const file = extensionZip({ name: pageBrand(req)?.name || portalName(), address: addressOf(req) });
    if (!file) throw new HttpError(404, 'The extension is not on this server. Ask whoever runs it to update.');
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${file.name}"`, 'Cache-Control': 'no-store' }).send(file.data);
  }),
);

/**
 * What everything below asks first. `req.user` is the person, as for a session,
 * and `req.callingBrowser` says that it is not one.
 */
function holder(req, _res, next) {
  const { user, browser } = browserHolder(req.headers.authorization, { ip: req.ip });
  req.user = user;
  req.callingBrowser = browser;
  next();
}

/** Who this is and what they can call from: their own phones, by name. */
const aboutPerson = (user, browser) => ({
  person: user.name,
  account: db.prepare('SELECT name FROM tenants WHERE id = ?').get(user.tenant_id).name,
  browser: browser.name,
  ...ownPhones(user),
});

clickRouter.get('/me', holder, wrap((req, res) => res.json({ data: aboutPerson(req.user, req.callingBrowser) })));

clickRouter.delete(
  '/me',
  holder,
  wrap((req, res) => {
    disconnectBrowser(req.user.tenant_id, req.callingBrowser.id, req.user.id);
    audit(req, {
      action: 'calling_browser.disconnected', entity: 'user', entityId: req.user.id, tenantId: req.user.tenant_id, detail: { browser: req.callingBrowser.name, by: 'the browser itself' },
    });
    res.json({ ok: true });
  }),
);

clickRouter.post(
  '/call',
  holder,
  wrap(async (req, res) => {
    const body = parse(z.object({ to: z.string().max(64), device_id: optionalId().optional() }), req.body ?? {});
    const to = outsideNumber(body.to);
    // Never the line of anybody else, whatever this person may do in the portal:
    // it is taken from their own phones and cannot be asked for.
    const { line: own, phones } = ownPhones(req.user);
    const chosen = body.device_id ? phones.find((p) => p.id === body.device_id) : null;
    if (body.device_id && !chosen) throw new HttpError(422, 'That phone is not one of yours, or is switched off. Pick another.');
    const line = chosen?.line ?? own ?? phones[0]?.line;
    if (!line || !phones.length) throw new HttpError(409, 'No phone is set up for you, so there is nothing to ring.');
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.user.tenant_id);
    // On a line that is not theirs, only the phone they carry.
    const deviceId = chosen?.id ?? (own ? null : phones[0].id);
    res.json({ data: await placeCall({ req, tenant, line: String(line), to, deviceId }) });
  }),
);

clickRouter.get('/call/:call', holder, wrap((req, res) => res.json({ data: placedCall({ req, id: req.params.call }) })));

/** Who is ringing its person, as it happens (services/ring-notice.js). */
clickRouter.get(
  '/stream',
  holder,
  wrap((req, res) => {
    if (req.method === 'HEAD') return res.end();
    const { user, headers: { authorization } } = req;
    openBrowserStream(res, {
      user,
      check: () => browserHolder(authorization),
      first: [{ event: 'ring', data: { ringing: ringNotices.onOpening(user.id, user.tenant_id) } }],
    });
  }),
);

// ----------------------------------------------------- in the portal ---

export const router = Router();

const ownBrowsers = (user) => {
  const why = whyNotThem(user);
  return { problem: why, most: MOST_BROWSERS, minutes: CODE_MINUTES, has_phone: ownPhones(user).phones.length > 0, browsers: user.is_staff ? [] : browsersOf(user) };
};

router.get('/', wrap((req, res) => res.json({ data: ownBrowsers(req.user) })));

function codeFor(req, person) {
  const made = makeCode(person, req.user.email);
  audit(req, { action: 'calling_browser.code_made', entity: 'user', entityId: person.id, tenantId: person.tenant_id, detail: { person: person.email } });
  return made;
}

router.post(
  '/code',
  wrap((req, res) => {
    const why = whyNotThem(req.user);
    if (why) throw new HttpError(403, why);
    res.status(201).json({ data: codeFor(req, req.user) });
  }),
);

const ended = (req, row) => {
  const person = db.prepare('SELECT email FROM users WHERE id = ?').get(row.user_id);
  audit(req, { action: 'calling_browser.disconnected', entity: 'user', entityId: row.user_id, tenantId: row.tenant_id, detail: { person: person?.email ?? '', browser: row.name } });
};

/** The account: whether it is on, who could have one, and every browser that is connected. */
const accountView = (tenant) => ({
  on: Boolean(tenant.browser_calling),
  problem: whyNotHere(tenant),
  minutes: CODE_MINUTES,
  people: db
    .prepare(
      `SELECT u.id, u.name, EXISTS (SELECT 1 FROM extensions e WHERE e.user_id = u.id AND e.tenant_id = u.tenant_id AND e.status = 'active') AS line
         FROM users u WHERE u.tenant_id = ? AND u.status = 'active' ORDER BY u.name COLLATE NOCASE, u.id`,
    )
    .all(tenant.id)
    .filter((u) => u.line)
    .map(({ id, name }) => ({ id, name })),
  browsers: browsersOn(tenant.id),
});
const again = (tenant) => accountView(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id));

router.get('/account', wrap((req, res) => res.json({ data: accountView(account(req)) })));

/**
 * On or off for the account: the customer's to choose, and a full platform
 * administrator's. Not a reseller's staff, who can still end one browser that
 * should not have it (below).
 */
router.put(
  '/account',
  wrap((req, res) => {
    const tenant = account(req);
    if (!isOwnAdministrator(req, tenant) && !(req.user.is_staff && req.user.role === 'super_admin')) {
      throw new HttpError(403, "Only the account's own administrators can switch this on or off: it lets everybody on the account place calls from their browser.");
    }
    const { on } = parse(z.object({ on: z.boolean() }), req.body ?? {});
    const why = on && whyNotHere(tenant);
    if (why) throw new HttpError(403, why);
    const gone = switchForAccount(tenant.id, on);
    audit(req, { action: on ? 'calling_browsers.on' : 'calling_browsers.off', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: gone ? { disconnected: gone } : {} });
    res.json({ data: again(tenant) });
  }),
);

/**
 * A code for somebody else, for the people who have a phone and no page of
 * their own. Only an administrator of the account: whoever uses the code can
 * place calls as that person, and people outside the account have no business to.
 */
router.post(
  '/account/code',
  wrap((req, res) => {
    const tenant = account(req);
    if (!isOwnAdministrator(req, tenant)) throw new HttpError(403, "Only one of the account's own administrators can make a code: whoever uses it can place that person's calls.");
    const { user_id: id } = parse(z.object({ user_id: z.coerce.number().int().positive() }), req.body ?? {});
    const person = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(id, tenant.id);
    if (!person) throw new HttpError(404, 'User not found');
    res.status(201).json({ data: codeFor(req, person) });
  }),
);

router.delete(
  '/account/:id',
  wrap((req, res) => {
    const tenant = account(req);
    ended(req, disconnectBrowser(tenant.id, req.params.id));
    res.json({ data: again(tenant) });
  }),
);

router.delete(
  '/:id',
  wrap((req, res) => {
    // Staff are numbered in a table of their own, and one may share a customer's number.
    if (req.user.is_staff || !req.user.tenant_id) throw new HttpError(404, 'That browser is not connected any more');
    ended(req, disconnectBrowser(req.user.tenant_id, req.params.id, req.user.id));
    res.json({ data: ownBrowsers(req.user) });
  }),
);
