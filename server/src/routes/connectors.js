import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { addressOf, pageBrand } from '../lib/brand-page.js';
import { brandColor, portalName } from '../lib/brand.js';
import { whyNotHere } from '../lib/calling-browsers.js';
import { HttpError, parse, wrap } from '../lib/http.js';
import { account, isOwnAdministrator, mayLeave, unchecked } from '../lib/integration-access.js';
import { challengeFor, randomToken } from '../lib/oidc.js';
import { carriesPhi } from '../lib/phi.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { tabFilesHere, teamsApp, teamsAppZip } from '../lib/teams-app.js';
import { lookAgain } from '../services/connectors/microsoft.js';
import { calendarApp, isCalendar, saveOwnApp, shownOwnApps } from '../services/calendars.js';
import { isPersonal } from '../lib/personal-portal.js';
import { requireRole } from '../middleware/auth.js';
import { throttle } from '../middleware/throttle.js';
import { resellerAt } from '../services/branding.js';
import { ensureCursors } from '../services/webhooks.js';
import {
  CALENDARS, NOTICES, PROVIDERS, appFor, appNamed, connect, connectionOf, connectionsOf, disconnect, kindsOf, notConnected, offered, portalAddress, providerNamed, redirectAddress, saveApp,
  settingsOf, shownApp, shownConnection, whyNothingLeaves,
} from '../services/connectors/index.js';
import { UNKNOWN, chosenOwners, ownerFor } from '../services/connectors/crm.js';
import { activityOf, retryJob, sendTest } from '../services/connectors/jobs.js';

/**
 * Connected services, under Settings → Integrations. docs/integrations.md.
 *
 * Connecting is for the account's own administrators and nobody above them:
 * it decides that who rings the account is told to another company. Whoever
 * looks after the account sees what is connected and whether it works, and can
 * disconnect it.
 *
 * Nothing here ever answers with what opens a connection, or a client secret.
 */
export const router = Router();

const WHAT = 'Connected services';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** For what only the account itself may decide. */
function ownAccount(req) {
  const tenant = account(req);
  if (!isOwnAdministrator(req, tenant)) throw new HttpError(403, "Only one of the account's own administrators can do this: it sends the account's calls to another company.");
  return tenant;
}

function assertOffered(tenant, id) {
  mayLeave(tenant, WHAT);
  if (whyNothingLeaves(tenant.id)) throw new HttpError(403, 'The account is not in service.');
  if (!offered(providerNamed(id).id)) throw new HttpError(404, 'There is no such service');
}

const log = (req, tenant, action, c, detail = {}) =>
  audit(req, { action: `connection.${action}`, entity: 'connection', entityId: c.id, tenantId: tenant.id, detail: { service: c.provider, name: c.name, ...detail } });

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = account(req);
    const own = isOwnAdministrator(req, tenant);
    const available = !carriesPhi(tenant.id);
    // Only what an account connects here: the Teams app is downloaded (below).
    const services = Object.values(PROVIDERS).filter((p) => offered(p.id) && (p.authorizeUrl || p.addressProblem));
    const connections = connectionsOf(tenant.id);
    res.json({
      data: {
        available,
        checked: !unchecked(tenant),
        can_connect: own,
        services: services.map((p) => ({ id: p.id, name: p.name, max: p.max, by_approval: Boolean(redirectAddress()), by_address: Boolean(p.addressProblem), crm: Boolean(p.crm), ...(p.placeOf && { by_place: true }), ...(p.placeChoices && { place_choices: p.placeChoices }), ...(p.presence && { presence: true }) })),
        connections,
        notices: NOTICES,
        // To choose from. Only for somebody who can.
        lines: own && available && (services.length || connections.length)
          ? {
              dids: db.prepare("SELECT id, e164 AS number, label AS name FROM dids WHERE tenant_id = ? AND status = 'active' ORDER BY e164").all(tenant.id),
              extensions: db.prepare("SELECT id, number, display_name AS name FROM extensions WHERE tenant_id = ? AND status = 'active' ORDER BY CAST(number AS INTEGER), id").all(tenant.id),
            }
          : { dids: [], extensions: [] },
      },
    });
  }),
);

// ------------------------------------------------------- the Teams app ---

/**
 * The app for Microsoft Teams (lib/teams-app.js): whether there is one, and
 * whether the people on the account can use its tab, which is a browser that
 * places their calls like the extension and is switched on with it.
 */
router.get(
  '/teams',
  wrap(async (req, res) => {
    const tenant = account(req);
    if (!teamsApp() || !tabFilesHere()) return res.json({ data: { offered: false } });
    return res.json({ data: { offered: true, calling_on: Boolean(tenant.browser_calling), problem: whyNotHere(tenant), download: '/api/connectors/teams-app.zip' } });
  }),
);

/** The app itself, with this portal's name and address in it. It holds nothing secret. */
router.get(
  '/teams-app.zip',
  wrap(async (req, res) => {
    account(req);
    if (!tabFilesHere()) throw new HttpError(404, 'There is no app for Microsoft Teams on this portal.');
    const brand = pageBrand(req);
    const file = teamsAppZip({ name: brand?.name || portalName(), address: addressOf(req), color: brand?.color || brandColor() });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${file.name}"` }).send(file.data);
  }),
);

// ------------------------------------------------- the account's own app ---

/**
 * An account on Google Workspace can have its people's calendars read with an
 * app of its own (type Internal), which Google need not check and which the
 * platform's limits do not reach (services/calendars.js). For its own
 * administrators; whoever looks after the account sees whether there is one.
 */
router.get(
  '/calendar-apps',
  wrap(async (req, res) => {
    const tenant = account(req);
    res.json({ data: { can_change: isOwnAdministrator(req, tenant), redirect_address: redirectAddress(), apps: shownOwnApps(tenant.id) } });
  }),
);

router.put(
  '/calendar-apps/:provider',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    if (whyNothingLeaves(tenant.id)) throw new HttpError(403, 'The account is not in service.');
    const body = parse(appSchema, req.body ?? {});
    const saved = saveOwnApp(tenant.id, req.params.provider, body, req.user.email);
    audit(req, { action: 'calendar_app.updated', entity: 'connector', entityId: saved.provider, tenantId: tenant.id, detail: { on: saved.enabled, client_id: saved.client_id, secret: body.client_secret ? 'changed' : 'unchanged' } });
    res.json({ data: saved });
  }),
);

// ------------------------------------------------------------ connecting ---

const TICKET_MS = 60_000;
const LOGIN_MS = 10 * 60_000;

/** The address the person is on, if it is one of ours: they are sent back to it, because that is where they are signed in. */
function whereFrom(req) {
  const host = String(req.get('host') ?? '').toLowerCase();
  return resellerAt(host) ? `https://${host.replace(/:\d+$/, '')}` : portalAddress();
}

const placeSchema = z.object({ place: z.string().trim().max(200).optional().default('') });

router.post(
  '/:provider/start',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const provider = providerNamed(req.params.provider);
    assertOffered(tenant, provider.id);
    if (!redirectAddress()) {
      throw new HttpError(409, `${provider.name} cannot send you back here, because this portal has not been told its own address. Ask your provider${provider.addressProblem ? ', or paste an address instead' : ''}.`);
    }
    // A service where every customer has an address of their own is told theirs
    // first. Only the name in it is kept: the provider makes the address.
    const place = provider.placeOf ? provider.placeOf(parse(placeSchema, req.body ?? {}).place) : '';
    if (provider.placeOf && !place) throw new HttpError(422, 'Validation failed', { place: provider.placeProblem });
    const ticket = randomToken();
    // Kept by the window that asked and in no address, so that whoever is sent
    // the address of the way there does not have it.
    const windowSecret = randomToken();
    const backTo = whereFrom(req);
    db.prepare('INSERT INTO connector_logins (key_hash, window_hash, provider, tenant_id, user_id, back_to, place, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sha(ticket), sha(windowSecret), provider.id, tenant.id, req.user.id, backTo, place, Date.now() + TICKET_MS);
    audit(req, { action: 'connection.started', entity: 'connection', tenantId: tenant.id, detail: { service: provider.id } });
    res.json({ data: { url: `${portalAddress()}/api/connectors/go?ticket=${ticket}`, back_to: backTo, window_secret: windowSecret } });
  }),
);

/**
 * The end of it, asked for by the page the browser came back to. Whoever
 * approved it at the service has to be signed in here as the person who pressed
 * Connect: the address of the way there can be passed on, and a stranger who
 * follows it would otherwise open their own company's service to this account.
 * And it has to be asked by the window they pressed it in: the stranger could
 * send them the address of the way back, and opening it is not approving it.
 *
 * Even then nothing is connected yet. The stranger could send the address of
 * the way back to the window that pressed Connect, and nothing in it tells their
 * approval from one made there. So this only fetches what the service gave, and
 * answers which of its accounts that is; it is connected when the person says
 * yes to that one (/confirm), and given back when they do not.
 */
router.post(
  '/finish',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const { finish, window_secret: windowSecret } = parse(z.object({ finish: z.string().max(100), window_secret: z.string().max(100).optional().default('') }), req.body ?? {});
    const login = takeOwn(req, tenant, finish);
    const fail = failed(req, res, tenant, login);
    if (!login) return fail('expired');
    const { query } = JSON.parse(decrypt(login.answer));
    if (!query) return (notConnected(login), fail('expired'));
    if (sha(windowSecret) !== login.window_hash) return fail('other_browser');
    assertOffered(tenant, login.provider);
    let place;
    try {
      const verifier = login.verifier ? decrypt(login.verifier) : '';
      place = await PROVIDERS[login.provider].redeem({ ...appFor(login.provider), redirectUri: redirectAddress(), code: String(query.code ?? ''), place: login.place, query, verifier });
    } catch (err) {
      console.error(`[connectors] ${login.provider} could not be connected for account ${tenant.id}: ${String(err.message).slice(0, 120)}`);
      // The two a person can mend themselves at the service are said as such.
      return fail(['not_admin', 'not_granted'].includes(err.why) ? err.why : 'failed');
    }
    // Good for what is left of the ten minutes, and in no address.
    const confirm = randomToken();
    db.prepare('INSERT INTO connector_logins (key_hash, answer, provider, tenant_id, user_id, place, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sha(confirm), encrypt(JSON.stringify({ made: place })), login.provider, tenant.id, req.user.id, login.place, login.expires_at);
    return res.json({ data: { confirm, service: PROVIDERS[login.provider].name, name: place.name, company: place.externalName ?? '', account: tenant.name, ...(PROVIDERS[login.provider].presence && { presence: true }) } });
  }),
);

/** Yes or no to the one the service named, by whoever asked for the end of it. */
router.post(
  '/confirm',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const { confirm, connect: yes } = parse(z.object({ confirm: z.string().max(100), connect: z.boolean() }), req.body ?? {});
    const login = takeOwn(req, tenant, confirm);
    const fail = failed(req, res, tenant, login);
    const { made: place } = login ? JSON.parse(decrypt(login.answer)) : {};
    if (!place) return fail('expired');
    if (!yes) return (notConnected(login), fail('declined'));
    try {
      assertOffered(tenant, login.provider);
    } catch (err) {
      notConnected(login);
      throw err;
    }
    let made;
    try {
      made = connect({ tenantId: tenant.id, provider: login.provider, ...place, by: req.user.email });
    } catch (err) {
      if (err.status !== 409) throw err;
      // Approved for nothing: not left lying there.
      notConnected(login);
      return fail(err.taken ? 'taken' : 'full');
    }
    ensureCursors();
    log(req, tenant, made.again ? 'reconnected' : 'made', made.connection, { how: 'approval', company: place.externalName });
    return res.json({ data: { connected: login.provider } });
  }),
);

/** One step of an attempt of this person's, on this account, once. */
const takeOwn = (req, tenant, key) =>
  db.prepare("DELETE FROM connector_logins WHERE key_hash = ? AND answer != '' AND user_id = ? AND tenant_id = ? AND expires_at >= ? RETURNING *").get(sha(key), req.user.id, tenant.id, Date.now());

/** Nothing was connected, and why, in one of our own words. */
const failed = (req, res, tenant, login) => (why) => {
  audit(req, { action: 'connection.not_made', entity: 'connection', tenantId: tenant.id, detail: { service: login?.provider ?? '', why } });
  res.json({ data: { connect_error: why } });
};

router.post(
  '/:provider/address',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const provider = providerNamed(req.params.provider);
    assertOffered(tenant, provider.id);
    if (!provider.addressProblem) throw new HttpError(404, `${provider.name} is connected by approving it there`);
    // Named as the secret it is, so that no log of what was sent has it.
    const body = parse(
      z.object({
        name: z.string().trim().min(1, 'The channel, so you know which one it is').max(80),
        webhook_secret: z.string().trim().max(300).superRefine((v, ctx) => {
          const problem = provider.addressProblem(v);
          if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
        }),
      }),
      req.body ?? {},
    );
    const externalId = `address:${sha(body.webhook_secret)}`;
    const { connection, again } = connect({ tenantId: tenant.id, provider: provider.id, externalId, name: body.name, credential: body.webhook_secret, by: req.user.email });
    ensureCursors();
    log(req, tenant, again ? 'reconnected' : 'made', connection, { how: 'address' });
    res.status(201).json({ data: shownConnection(connection) });
  }),
);

// ------------------------------------------------------------- one of them ---

const ids = z.array(z.number().int().positive()).max(1000);
const lineSchema = z.object({ dids: ids, extensions: ids }).nullable();
const crmSchema = z.object({ unknown: z.enum(UNKNOWN), recording_link: z.boolean(), words: z.boolean() });
const settingsSchema = (c) =>
  z.object({
    events: z.array(z.enum(kindsOf(c.provider))),
    lines: lineSchema,
    ...(PROVIDERS[c.provider].crm && { crm: crmSchema }),
    ...(PROVIDERS[c.provider].presence && { presence: z.boolean().optional() }),
  });

router.put(
  '/:id',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const c = connectionOf(tenant.id, req.params.id);
    const body = parse(settingsSchema(c), req.body ?? {});
    let lines = null;
    if (body.lines) {
      const own = (table, list) => {
        const found = [...new Set(list)].filter((id) => db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND tenant_id = ?`).get(id, tenant.id));
        if (found.length !== new Set(list).size) throw new HttpError(422, 'Validation failed', { lines: 'One of those is not on this account any more. Open the page again.' });
        return found;
      };
      lines = { dids: own('dids', body.lines.dids), extensions: own('extensions', body.lines.extensions) };
      if (!lines.dids.length && !lines.extensions.length) throw new HttpError(422, 'Validation failed', { lines: 'Choose at least one number or line, or all of them' });
    }
    const settings = {
      events: kindsOf(c.provider).filter((k) => body.events.includes(k)),
      lines,
      ...(body.crm && { crm: body.crm }),
      // Kept as it was where it was not sent.
      ...(PROVIDERS[c.provider].presence && { presence: body.presence ?? settingsOf(c).presence }),
    };
    db.prepare('UPDATE connections SET settings = ? WHERE id = ?').run(JSON.stringify(settings), c.id);
    log(req, tenant, 'updated', c, { before: settingsOf(c), after: settings });
    // Shown or taken away now, not at the next look.
    if (PROVIDERS[c.provider].presence) lookAgain();
    res.json({ data: shownConnection(connectionOf(tenant.id, c.id)) });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const tenant = account(req);
    const c = connectionOf(tenant.id, req.params.id);
    // What was waiting goes with it, and what was shown in Teams.
    disconnect(c);
    log(req, tenant, 'removed', c);
    res.json({ data: connectionsOf(tenant.id) });
  }),
);

const tests = throttle({ name: 'connector-test', limit: 5, windowMs: 60_000, keyBy: (req) => `${req.user.is_staff ? 'staff' : 'user'}:${req.user.id}` });

router.post(
  '/:id/test',
  tests,
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const c = connectionOf(tenant.id, req.params.id);
    assertOffered(tenant, c.provider);
    const sent = await sendTest(c);
    log(req, tenant, 'tested', c, { result: sent?.status ?? 'disconnected' });
    res.json({ data: sent ?? { status: 'failed', reason: 'gone' } });
  }),
);

router.get(
  '/:id/activity',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    res.json({ data: activityOf(connectionOf(tenant.id, req.params.id).id) });
  }),
);

router.post(
  '/:id/activity/:job/retry',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const c = connectionOf(tenant.id, req.params.id);
    assertOffered(tenant, c.provider);
    if (c.status === 'reconnect') throw new HttpError(409, `${PROVIDERS[c.provider].name} has to be connected again first. Then what waits is sent.`);
    if (c.status !== 'ok') throw new HttpError(409, 'This connection has stopped. Send a test first: if it arrives, everything goes on.');
    const job = retryJob(c.id, req.params.job);
    if (!job) throw new HttpError(404, 'That one cannot be sent again');
    log(req, tenant, 'retried', c, { notice: job.id });
    res.json({ data: job });
  }),
);

// ------------------------------------------------- who is whom, in a CRM ---

const peopleOf = (tenantId) => db.prepare("SELECT id, name, email FROM users WHERE tenant_id = ? AND status = 'active' ORDER BY name, id").all(tenantId);

/** The people of the account beside the people there, as both are at this moment. */
async function whoIsWhom(tenant, c, fresh) {
  let owners;
  try {
    owners = await PROVIDERS[c.provider].owners(c, { fresh });
  } catch (err) {
    if (!err.meaning) throw err;
    throw new HttpError(502, `${PROVIDERS[c.provider].name} did not say who works there. Try again in a minute.`);
  }
  const chosen = chosenOwners(c.id);
  return {
    owners,
    people: peopleOf(tenant.id).map((u) => ({ ...u, chosen: chosen.get(u.id) ?? '', by_email: ownerFor(owners, u, new Map()) })),
  };
}

function crmOf(req) {
  const tenant = ownAccount(req);
  const c = connectionOf(tenant.id, req.params.id);
  if (!PROVIDERS[c.provider].owners) throw new HttpError(404, 'This service has no people to choose from');
  assertOffered(tenant, c.provider);
  if (c.status !== 'ok') throw new HttpError(409, `${PROVIDERS[c.provider].name} has to be connected again first.`);
  return { tenant, c };
}

router.get(
  '/:id/people',
  wrap(async (req, res) => {
    const { tenant, c } = crmOf(req);
    res.json({ data: await whoIsWhom(tenant, c, true) });
  }),
);

const peopleSchema = z.object({ people: z.array(z.object({ user_id: z.number().int().positive(), owner_id: z.string().max(40) })).max(5000) });

router.put(
  '/:id/people',
  wrap(async (req, res) => {
    const { tenant, c } = crmOf(req);
    const { people } = parse(peopleSchema, req.body ?? {});
    const { owners } = await whoIsWhom(tenant, c, false);
    const ours = new Set(peopleOf(tenant.id).map((u) => u.id));
    if (people.some((p) => !ours.has(p.user_id))) throw new HttpError(422, 'Validation failed', { people: 'One of those is not on this account any more. Open the page again.' });
    if (people.some((p) => p.owner_id && p.owner_id !== 'none' && !owners.some((o) => o.id === p.owner_id))) {
      throw new HttpError(422, 'Validation failed', { people: `One of those is not in ${PROVIDERS[c.provider].name} any more. Open the page again.` });
    }
    db.transaction(() => {
      for (const { user_id: user, owner_id: owner } of people) {
        if (owner) db.prepare('INSERT INTO connection_people (connection_id, user_id, owner_id) VALUES (?, ?, ?) ON CONFLICT (connection_id, user_id) DO UPDATE SET owner_id = excluded.owner_id').run(c.id, user, owner);
        else db.prepare('DELETE FROM connection_people WHERE connection_id = ? AND user_id = ?').run(c.id, user);
      }
    })();
    log(req, tenant, 'people', c, { people });
    if (PROVIDERS[c.provider].presence) lookAgain();
    res.json({ data: await whoIsWhom(tenant, c, false) });
  }),
);

// --------------------------------------------------- there and back again ---

/**
 * The two addresses a browser is sent to rather than asked for by the page, so
 * without the session of whoever is behind it. The first knows them by a
 * ticket that is a minute old at most, the second by what it gave the browser
 * itself: a state in the address and a cookie, both needed, both used once.
 * Neither believes an account named in an address, and neither connects
 * anything: that is /finish above, which the page asks for with its session.
 */
export const publicRouter = Router();

const COOKIE = 'connector_bind';
const COOKIE_PATH = '/api/connectors/callback';
const limit = throttle({ name: 'connectors', limit: Number(process.env.AUTH_RATE_LIMIT || 20), windowMs: 60_000 });
const cookieOf = (req) => new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,})`).exec(String(req.headers.cookie ?? ''))?.[1] ?? '';

/** Back to the page, with one of our own words and never one from an address. */
const back = (res, to, result) => res.redirect(302, `${to}/settings?${new URLSearchParams({ tab: 'integrations', ...result })}`);

const takeLogin = (key) =>
  key ? db.prepare('DELETE FROM connector_logins WHERE key_hash = ? AND expires_at >= ? RETURNING *').get(sha(key), Date.now()) : null;

publicRouter.get(
  '/go',
  limit,
  wrap(async (req, res) => {
    const login = takeLogin(String(req.query.ticket ?? ''));
    if (!login || login.bind_hash || login.answer || !redirectAddress()) return back(res, '', { connect_error: 'expired' });
    // A person's own calendar, with their account's app or the platform's (services/calendars.js).
    const calendar = isCalendar(login.provider) ? calendarApp(login.provider, login.tenant_id) : null;
    if (isCalendar(login.provider) && !calendar) return backToPerson(res, login, { calendar_error: 'off' });
    if (!calendar && !offered(login.provider)) return back(res, login.back_to, { connect_error: 'off' });
    const service = calendar ? CALENDARS[login.provider] : PROVIDERS[login.provider];
    const state = randomToken();
    const bind = randomToken();
    // A service that takes a proof key is given its hash now and the key with
    // the code, so that a code read anywhere on the way back is of no use.
    const verifier = calendar || service.pkce ? randomToken(48) : '';
    db.prepare('INSERT INTO connector_logins (key_hash, bind_hash, window_hash, provider, tenant_id, user_id, back_to, place, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sha(state), sha(bind), login.window_hash, login.provider, login.tenant_id, login.user_id, login.back_to, login.place, verifier && encrypt(verifier), Date.now() + LOGIN_MS);
    res.cookie(COOKIE, bind, { httpOnly: true, sameSite: 'lax', secure: portalAddress().startsWith('https://'), path: COOKIE_PATH, maxAge: LOGIN_MS });
    const { clientId } = calendar ?? appFor(login.provider);
    res.redirect(302, service.authorizeUrl({ clientId, redirectUri: redirectAddress(), state, place: login.place, ...(verifier && { challenge: challengeFor(verifier) }) }));
  }),
);

publicRouter.get(
  '/callback',
  limit,
  wrap(async (req, res) => {
    const login = takeLogin(String(req.query.state ?? ''));
    res.clearCookie(COOKIE, { path: COOKIE_PATH });
    if (!login?.bind_hash) return back(res, '', { connect_error: 'expired' });
    const cookie = cookieOf(req);
    if (!cookie || sha(cookie) !== login.bind_hash) return back(res, '', { connect_error: 'other_browser' });
    if (isCalendar(login.provider)) return calendarCallback(req, res, login);
    const fail = (why) => back(res, login.back_to, { connect_error: why });
    if (req.query.error) return fail('refused');
    // Ten minutes is long enough to have lost the right to.
    const user = db.prepare("SELECT * FROM users WHERE id = ? AND tenant_id = ? AND role = 'customer_admin' AND status = 'active'").get(login.user_id, login.tenant_id);
    if (!user || whyNothingLeaves(login.tenant_id)) return fail('not_allowed');
    if (!offered(login.provider)) return fail('off');
    const finish = randomToken();
    // Under a name of its own, so that nothing in an address can pass for what the service gave.
    db.prepare('INSERT INTO connector_logins (key_hash, answer, window_hash, provider, tenant_id, user_id, place, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sha(finish), encrypt(JSON.stringify({ query: req.query })), login.window_hash, login.provider, login.tenant_id, login.user_id, login.place, login.verifier, login.expires_at);
    return back(res, login.back_to, { connect_finish: finish });
  }),
);

/** Where a person's own settings are: the portal's, or the page of somebody who only has a phone. */
const backToPerson = (res, login, result) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(login.user_id, login.tenant_id);
  const page = user && isPersonal(user) ? '/settings?' : '/settings?tab=you&';
  return res.redirect(302, `${login.back_to}${page}${new URLSearchParams(result)}`);
};

/**
 * The way back from a person's own calendar. As for a service an account
 * connects, but for the person themselves: whoever began has to be signed in
 * as them here and still on the account, and it is finished by their page
 * (routes/my.js) with what that window kept.
 */
function calendarCallback(req, res, login) {
  const fail = (why) => backToPerson(res, login, { calendar_error: why });
  if (req.query.error) return fail('refused');
  const user = db.prepare("SELECT id FROM users WHERE id = ? AND tenant_id = ? AND status = 'active'").get(login.user_id, login.tenant_id);
  if (!user) return fail('not_allowed');
  if (!calendarApp(login.provider, login.tenant_id)) return fail('off');
  const finish = randomToken();
  db.prepare('INSERT INTO connector_logins (key_hash, answer, window_hash, provider, tenant_id, user_id, verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sha(finish), encrypt(JSON.stringify({ query: { code: String(req.query.code ?? '').slice(0, 4096) } })), login.window_hash, login.provider, login.tenant_id, login.user_id, login.verifier, login.expires_at);
  return backToPerson(res, login, { calendar_finish: finish });
}

// --------------------------------------------------------- the owner's page ---

/** What this portal was given on being registered at a service. The platform's super administrators only. */
export const platformRouter = Router();
platformRouter.use(requireRole('super_admin'));

platformRouter.get('/', wrap(async (_req, res) => res.json({ data: [...Object.keys(PROVIDERS), ...Object.keys(CALENDARS)].map(shownApp) })));

const appSchema = z.object({
  enabled: z.boolean(),
  client_id: z.string().trim().max(200).regex(/^[\w.-]*$/, 'The client ID has only letters, digits, dots and dashes'),
  client_secret: z.string().trim().max(500).optional(),
});

platformRouter.put(
  '/:provider',
  wrap(async (req, res) => {
    const { id } = appNamed(req.params.provider);
    const body = parse(appSchema, req.body ?? {});
    const saved = saveApp(id, body, req.user.email);
    audit(req, { action: 'connector.updated', entity: 'connector', entityId: id, detail: { on: saved.enabled, client_id: saved.client_id, secret: body.client_secret ? 'changed' : 'unchanged' } });
    res.json({ data: saved });
  }),
);
