import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { HttpError, parse, wrap } from '../lib/http.js';
import { ownPhones } from '../lib/click-call.js';
import { FORWARD_FIELDS } from '../lib/forwarding.js';
import { isPersonal } from '../lib/personal-portal.js';
import { boxForExtension } from '../services/voicemail.js';
import { presentableNumbers, presentedBy } from '../services/caller-id.js';
import { deviceEmergency } from '../services/e911.js';
import { ringNotices } from '../services/ring-notice.js';
import { CALENDARS, offered, portalAddress, redirectAddress } from '../services/connectors/index.js';
import { lookAgain } from '../services/connectors/microsoft.js';
import { randomToken } from '../lib/oidc.js';
import { decrypt } from '../lib/secrets.js';
import { calendarApp, calendarOf, calendarsFor, keepCalendar, letCalendarGo, lookAtCalendar, shownCalendars, whyNoCalendars } from '../services/calendars.js';
import { isLeader } from '../lib/cluster.js';
import { resellerAt } from '../services/branding.js';

export const router = Router();

/**
 * Everything an ordinary person's own web page shows about them, in one
 * answer: who they are, the lines they hold and what those lines do with a
 * call, the numbers that reach them, and their phones with the address a 911
 * call from each would send.
 *
 * Written out field by field rather than handed over as rows. The pages an
 * administrator uses answer with a line's whole row, its mailbox PIN as stored
 * and every phone's SIP name among it, and none of that is a person's to have
 * on a web page. Only ever about the caller: there is no id to ask with.
 */

/** Said on the page, because "does this cost us anything?" is the first question asked about it. */
export const BROWSER_PHONE_COST =
  'A browser phone adds nothing to your account’s bill. Calls to outside numbers count like calls from any other phone.';

const KINDS = {
  desk_phone: 'Desk phone',
  ata: 'Adapter for an ordinary phone',
  conference: 'Conference phone',
  softphone: 'Desktop app',
  mobile: 'Mobile app',
  webrtc: 'Browser phone',
};

/**
 * The caller's own phones, for the numbers in the portal that call when they
 * are pressed. For everybody on an account, an administrator with a line too;
 * staff of the platform or a reseller have no phone there and get none.
 */
router.get(
  '/phones',
  wrap((req, res) => {
    res.json({ data: ownPhones(req.user) });
  }),
);

/**
 * Who is calling, on the open page: whether the caller has it on, whether they
 * hold a line at all, and what rings on it now. For everybody on an account, as
 * the phones above, and about nobody but the one who asks.
 */
const ringNotice = ({ id, tenant_id: tenantId, is_staff: staff }) => {
  const row = !staff && tenantId ? db.prepare('SELECT ring_notice FROM users WHERE id = ? AND tenant_id = ?').get(id, tenantId) : null;
  const line = Boolean(row && db.prepare("SELECT 1 FROM extensions WHERE user_id = ? AND tenant_id = ? AND status = 'active'").get(id, tenantId));
  return { on: Boolean(row?.ring_notice), line, ringing: row?.ring_notice ? ringNotices.now(id, tenantId) : [] };
};

router.get('/ring-notice', wrap((req, res) => res.json({ data: ringNotice(req.user) })));

router.put(
  '/ring-notice',
  wrap((req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body ?? {});
    // A login of the platform's or a reseller's has no line, and its number may be a customer's.
    if (req.user.is_staff || !req.user.tenant_id) throw new HttpError(403, 'Only for somebody with a line on this account');
    db.prepare('UPDATE users SET ring_notice = ? WHERE id = ? AND tenant_id = ?').run(on ? 1 : 0, req.user.id, req.user.tenant_id);
    audit(req, { action: on ? 'ring_notice.on' : 'ring_notice.off', entity: 'user', entityId: req.user.id, tenantId: req.user.tenant_id });
    res.json({ data: ringNotice(req.user) });
  }),
);

/**
 * "In a call" in Microsoft Teams, while this person is on one of their phones
 * (services/connectors/microsoft.js). Whether their account shows it, whether
 * they are matched to somebody there, and whether they have it on themselves.
 */
const teamsPresence = ({ id, tenant_id: tenantId, is_staff: staff }) => {
  const row = !staff && tenantId ? db.prepare('SELECT teams_presence FROM users WHERE id = ? AND tenant_id = ?').get(id, tenantId) : null;
  const c = row && db.prepare("SELECT id, settings FROM connections WHERE tenant_id = ? AND provider = 'microsoft' AND status = 'ok' ORDER BY id LIMIT 1").get(tenantId);
  const shown = Boolean(c && JSON.parse(c.settings || '{}').presence === true && offered('microsoft'));
  return { account: shown, on: Boolean(row?.teams_presence) };
};

router.get('/teams-presence', wrap((req, res) => res.json({ data: teamsPresence(req.user) })));

router.put(
  '/teams-presence',
  wrap((req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body ?? {});
    if (req.user.is_staff || !req.user.tenant_id) throw new HttpError(403, 'Only for somebody with a line on this account');
    db.prepare('UPDATE users SET teams_presence = ? WHERE id = ? AND tenant_id = ?').run(on ? 1 : 0, req.user.id, req.user.tenant_id);
    audit(req, { action: on ? 'teams_presence.on' : 'teams_presence.off', entity: 'user', entityId: req.user.id, tenantId: req.user.tenant_id });
    // Taken away in Teams now, not at the next look.
    lookAgain();
    res.json({ data: teamsPresence(req.user) });
  }),
);

// ------------------------------------------------------------ calendars ---

/**
 * Their own calendar, for "In a meeting" beside their name and nothing else
 * (services/calendars.js). Only ever their own: there is no id of anybody
 * else's to ask with, and no administrator connects or sees one for them.
 */
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const TICKET_MS = 60_000;

function onAccount(req) {
  if (req.user.is_staff || !req.user.tenant_id) throw new HttpError(403, 'Only for somebody with a login on an account');
  return req.user;
}

const calendarsAnswer = (me) => {
  const why = whyNoCalendars(me.tenant_id);
  return { available: !why, why, services: calendarsFor(me.tenant_id), connections: shownCalendars(me) };
};

router.get('/calendars', wrap((req, res) => res.json({ data: calendarsAnswer(onAccount(req)) })));

router.post(
  '/calendars',
  wrap((req, res) => {
    const me = onAccount(req);
    const { provider } = parse(z.object({ provider: z.enum(Object.keys(CALENDARS)) }), req.body ?? {});
    const why = whyNoCalendars(me.tenant_id);
    if (why) throw new HttpError(409, why);
    if (!calendarApp(provider, me.tenant_id)) throw new HttpError(404, 'There is no such service');
    if (!redirectAddress()) throw new HttpError(409, 'Your calendar cannot send you back here, because this portal has not been told its own address. Ask your administrator.');
    const ticket = randomToken();
    // Kept by the window that asked, so that whoever is sent the address of the way back cannot finish it.
    const windowSecret = randomToken();
    const host = String(req.get('host') ?? '').toLowerCase();
    const backTo = resellerAt(host) ? `https://${host.replace(/:\d+$/, '')}` : portalAddress();
    db.prepare('INSERT INTO connector_logins (key_hash, window_hash, provider, tenant_id, user_id, back_to, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sha(ticket), sha(windowSecret), provider, me.tenant_id, me.id, backTo, Date.now() + TICKET_MS);
    audit(req, { action: 'calendar.started', entity: 'calendar', tenantId: me.tenant_id, detail: { service: provider } });
    res.json({ data: { url: `${portalAddress()}/api/connectors/go?ticket=${ticket}`, back_to: backTo, window_secret: windowSecret } });
  }),
);

/** The end of it, from the page the browser came back to, by the window that began it. */
router.post(
  '/calendars/finish',
  wrap(async (req, res) => {
    const me = onAccount(req);
    const { finish, window_secret: windowSecret } = parse(z.object({ finish: z.string().max(100), window_secret: z.string().max(100).optional().default('') }), req.body ?? {});
    const login = db.prepare("DELETE FROM connector_logins WHERE key_hash = ? AND answer != '' AND user_id = ? AND tenant_id = ? AND expires_at >= ? RETURNING *")
      .get(sha(finish), me.id, me.tenant_id, Date.now());
    const fail = (why) => {
      audit(req, { action: 'calendar.not_connected', entity: 'calendar', tenantId: me.tenant_id, detail: { service: login?.provider ?? '', why } });
      return res.json({ data: { calendar_error: why } });
    };
    if (!login || !Object.hasOwn(CALENDARS, login.provider)) return fail('expired');
    if (sha(windowSecret) !== login.window_hash) return fail('other_browser');
    const app = calendarApp(login.provider, me.tenant_id);
    if (!app || whyNoCalendars(me.tenant_id)) return fail('off');
    const { query } = JSON.parse(decrypt(login.answer));
    let made;
    try {
      made = await CALENDARS[login.provider].redeem({ ...app, redirectUri: redirectAddress(), code: String(query?.code ?? ''), verifier: login.verifier ? decrypt(login.verifier) : '' });
    } catch (err) {
      console.error(`[calendars] ${login.provider} could not be connected for user ${me.id}: ${String(err.message).slice(0, 120)}`);
      return fail('failed');
    }
    const c = keepCalendar({ user: me, provider: login.provider, app, made });
    audit(req, { action: 'calendar.connected', entity: 'calendar', entityId: c.id, tenantId: me.tenant_id, detail: { service: login.provider, app: app.own ? 'account' : 'platform' } });
    // Read now, so that it shows at once; on the leader only, as every later look.
    if (isLeader()) await lookAtCalendar(c);
    res.json({ data: { connected: login.provider, ...calendarsAnswer(me) } });
  }),
);

router.delete(
  '/calendars/:id',
  wrap(async (req, res) => {
    const me = onAccount(req);
    const c = calendarOf(me, req.params.id);
    await letCalendarGo(c);
    audit(req, { action: 'calendar.disconnected', entity: 'calendar', entityId: c.id, tenantId: me.tenant_id, detail: { service: c.provider } });
    res.json({ data: calendarsAnswer(me) });
  }),
);

router.get(
  '/',
  wrap(async (req, res) => {
    const me = req.user;
    // Anybody else has the portal, and Profile in it, for the same things.
    if (!isPersonal(me)) throw new HttpError(404, 'This page is for people who only have a phone');
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(me.tenant_id);
    if (!tenant) throw new HttpError(404, 'Account not found');

    const lines = db
      .prepare(
        `SELECT * FROM extensions WHERE user_id = ? AND tenant_id = ? AND status = 'active'
          ORDER BY CAST(number AS INTEGER), id`,
      )
      .all(me.id, tenant.id);
    const phones = db
      .prepare(
        `SELECT d.*, e.number AS line FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
          WHERE d.user_id = ? AND d.tenant_id = ? AND d.status = 'active' AND d.kind != 'test_phone'
          ORDER BY d.id`,
      )
      .all(me.id, tenant.id);

    res.json({
      data: {
        person: { id: me.id, name: me.name, email: me.email },
        account: { name: tenant.name },
        lines: lines.map((l) => {
          const shows = presentedBy(l, tenant);
          return {
            id: l.id,
            number: l.number,
            display_name: l.display_name,
            dnd: Boolean(l.dnd),
            call_forward: l.call_forward ?? '',
            ...Object.fromEntries(FORWARD_FIELDS.map((f) => [f, l[f] ?? ''])),
            followme_seconds: l.followme_seconds,
            ring_timeout: l.ring_timeout,
            forward_confirm: Boolean(l.forward_confirm),
            voicemail_enabled: Boolean(l.voicemail_enabled),
            vm_to_email: Boolean(l.vm_to_email),
            outbound_cid: l.outbound_cid ?? '',
            shows: shows.e164 ?? '',
            mailbox_id: boxForExtension(l.id)?.id ?? null,
            // What somebody outside dials to reach this line directly.
            numbers: db
              .prepare(
                `SELECT e164 FROM dids WHERE tenant_id = ? AND destination_type = 'extension'
                    AND destination_id = ? AND status = 'active' ORDER BY e164`,
              )
              .all(tenant.id, l.id)
              .map((d) => d.e164),
          };
        }),
        // The account's own numbers, which are what a line may show.
        caller_ids: presentableNumbers(tenant.id).map((n) => ({ e164: n.e164, label: n.label ?? '' })),
        phones: phones.map((d) => ({
          id: d.id,
          kind: d.kind,
          what: KINDS[d.kind] ?? 'Phone',
          label: d.label,
          line: d.line ?? null,
          emergency: deviceEmergency(d),
        })),
        browser_phone_cost: BROWSER_PHONE_COST,
      },
    });
  }),
);
