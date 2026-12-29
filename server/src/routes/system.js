import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { fail2banStatus, unban } from '../services/fail2ban.js';
import { mailer, mailAdvice } from '../services/mailer.js';
import { testEmail } from '../services/email-templates.js';
import { wrap, parse, optionalId, HttpError } from '../lib/http.js';
import { placeCall, placedCall } from '../lib/click-call.js';
import { audit, auditLogState } from '../lib/audit.js';
import { csvRow } from '../lib/csv.js';
import { HIDDEN_IN_LOG_ROWS, logRowForLimitedRole } from '../lib/platform-policy.js';
import { TRIMMED_FOR_CUSTOMER, TRIMMED_FOR_RESELLER, logRowForCustomer, logRowForReseller, logRowsFor } from '../lib/own-lines.js';
import { throttle } from '../middleware/throttle.js';
import {
  asterisk, renderPjsipConf, renderDialplan, renderFeatures, renderFromPstn, renderOutbound,
  renderVoicemailConf, renderParkingConf,
} from '../services/asterisk.js';
import { applyConfiguration } from '../services/apply-config.js';
import { settingsFor, onDemandAllowed, relativePathFor, storageRoot } from '../services/recording.js';
import { extensionForChannel } from '../services/recording-store.js';
import { setRecordingPaused } from '../services/recording-key.js';
import { qualityReport } from '../services/call-quality.js';
import { endpointOf } from '../services/protected-calls.js';
import { orbitView } from '../lib/parking.js';
import { watchdogView } from '../lib/watchdog-state.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { topicRegion } from '../lib/sns-message.js';
import { dismissBounce, listBounces } from '../services/mail-bounces.js';
import { publicBase } from '../services/payments.js';

export const router = Router();

// server/, which is what a relative WATCHDOG_STATE_FILE is relative to: the
// same directory the watchdog itself resolves it against.
const SERVER_DIR = path.join(import.meta.dirname, '..', '..');

/** PBX health. Everyone sees it; only the counts are scope-filtered. */
router.get(
  '/status',
  wrap(async (req, res) => {
    const pbx = asterisk();
    const status = await pbx.status();
    const ids = req.scope.unbounded ? null : req.scope.tenantIds();
    // A switch that cannot be asked has no channel list, and that must not
    // fail the whole request: this endpoint is how every screen finds out the
    // switch is unreachable, so throwing here left the dashboard showing an
    // error where it should have been showing "unreachable" -- the one thing
    // it exists to say. `connected: false` travels in the same payload, so a
    // zero here is read as "not known" rather than "none in progress".
    const channels = await pbx.listChannels(ids).catch(() => []);
    res.json({
      data: {
        ...status,
        // Super admin sees the whole switch; others see their slice.
        active_channels: req.scope.unbounded ? status.active_channels : channels.length,
        scoped_channels: channels.length,
      },
    });
  }),
);

/**
 * The park orbits, and who is sitting in them.
 *
 * Its own endpoint rather than part of /channels, because a parked call is
 * not a channel anybody is on: it holds no conversation, appears in no
 * channel list, and the Live calls page could truthfully report an idle
 * switch while three callers waited in an orbit.
 *
 * The grid is the database's and the occupancy is the switch's, so a switch
 * that cannot be reached shows the orbit standing empty rather than showing
 * no orbit at all -- "nothing is parked" and "we cannot ask" look identical
 * otherwise, and only one of them means somebody is being kept waiting.
 */
router.get(
  '/parked',
  wrap(async (req, res) => {
    const ids = req.scope.unbounded && !req.query.tenantId ? null : req.scope.tenantIds();
    if (req.query.tenantId) req.scope.assertTenant(req.query.tenantId);
    const scope = req.query.tenantId ? [Number(req.query.tenantId)] : ids;

    let reachable = true;
    const parked = await asterisk()
      .listParkedCalls(scope)
      .catch(() => {
        reachable = false;
        return [];
      });
    res.json({ data: orbitView(scope, parked), switch_answered: reachable });
  }),
);

router.get(
  '/channels',
  wrap(async (req, res) => {
    const ids = req.scope.unbounded && !req.query.tenantId ? null : req.scope.tenantIds();
    let channels = await asterisk().listChannels(ids);
    if (req.query.tenantId) {
      const tenant = req.scope.assertTenant(req.query.tenantId);
      channels = channels.filter((c) => c.tenant_id === tenant.id);
    }
    // Whether this caller may start recording each call, worked out here
    // rather than left for the page to guess -- the same reason the recordings
    // list says which rows are playable. A record button that 403s is worse
    // than one that is not there, and a plain user sees their colleagues'
    // calls on this page without being entitled to record them.
    const settingsCache = new Map();
    const data = channels.map(({ phones, ...c }) => {
      if (!settingsCache.has(c.tenant_id)) settingsCache.set(c.tenant_id, settingsFor(c.tenant_id));
      const settings = settingsCache.get(c.tenant_id);
      const extension = extensionForChannel(c.tenant_id, c.channel);
      const mine = extension?.user_id === req.user.id;
      const allowed =
        settings.on_demand === 'on' &&
        (!extension || onDemandAllowed(extension, settings)) &&
        (req.user.role !== 'customer_user' || mine);
      // Pausing: the account has to allow it, and the person has to be one
      // who could stop this call's recording.
      const canPause = Boolean(settings.pause_allowed) && (req.user.role !== 'customer_user' || mine);
      // Ending: the same answer the hangup route below gives, so the page
      // offers no button that would be refused and can say why. `end_refused`
      // is the sentence, or null.
      const notTheirs = req.user.role === 'customer_user' && !theirLegs(req.user, { ...c, phones }).length;
      const refused = c.end_refused ?? (notTheirs ? 'You can end only your own calls.' : null);
      return { ...c, mine, can_record: allowed, can_pause: canPause, can_end: !refused, end_refused: refused };
    });
    res.json({ data });
  }),
);

router.get(
  '/registrations',
  wrap(async (req, res) => {
    const ids = req.scope.unbounded && !req.query.tenantId ? null : req.scope.tenantIds();
    let regs = await asterisk().listRegistrations(ids);
    if (req.query.tenantId) {
      const tenant = req.scope.assertTenant(req.query.tenantId);
      regs = regs.filter((r) => r.tenant_id === tenant.id);
    }
    res.json({ data: regs });
  }),
);

/**
 * Click-to-call. The rules -- whose phone, which numbers, how often -- are in
 * lib/click-call.js. `from` and `to` are held to what a keypad can dial,
 * because they become headers of a request on the switch's manager
 * connection, where a line break in one is a header of the caller's choosing;
 * see AmiClient.action, which refuses those as well.
 */
router.post(
  '/originate',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const body = parse(
      z.object({
        from: z.string().regex(/^[0-9]{2,10}$/, 'Pick one of your extensions'),
        to: z.string().max(64, 'Enter a number to call'),
        device_id: optionalId().optional(),
        tenant_id: z.coerce.number().optional(),
      }),
      req.body,
    );
    res.json({ data: await placeCall({ req, tenant, line: body.from, to: body.to, deviceId: body.device_id }) });
  }),
);

/**
 * How a click-to-call went. The answer to placing one comes back while the
 * phone is still ringing, so it cannot say whether anybody picked it up.
 */
router.get(
  '/originate/:id',
  wrap((req, res) => {
    res.json({ data: placedCall({ req, id: req.params.id }) });
  }),
);

/** Whether a phone is this person's now: at a shared desk it is of whoever is signed in, not of the one whose desk it is. */
const isTheirPhone = (user, endpoint) =>
  Boolean(
    db
      .prepare(
        `SELECT 1 FROM devices d JOIN extensions e ON e.id = coalesce(d.hotdesk_extension_id, d.extension_id)
          WHERE d.sip_username = ? AND e.user_id = ?`,
      )
      .get(endpoint, user.id),
  );

/**
 * What a plain user's End hangs up: the leg on their own phone and never
 * anybody else's, so it can be offered without asking who else is on the
 * call. Between two people that ends it; out of a conference it takes only
 * them.
 *
 * A call they placed to an outside number is listed only as the carrier's
 * leg, so on a leg that is on nobody's phone it means their own leg of the
 * same call. On a colleague's it means nothing.
 */
const theirLegs = (user, { uniqueid, phones }) => {
  const own = phones.filter((leg) => isTheirPhone(user, endpointOf(leg.channel))).map((leg) => leg.uniqueid);
  return phones.some((leg) => leg.uniqueid === uniqueid) ? own.filter((id) => id === uniqueid) : own;
};

/**
 * Ends a call.
 *
 * Nobody, whatever their role, ends a call to 911, 933, 988 or 711 from here,
 * or the dispatcher ringing back: services/protected-calls.js decides which
 * those are and says why. A plain user hangs up their own phone and nobody
 * else's.
 */
router.post(
  '/channels/:uniqueid/hangup',
  wrap(async (req, res) => {
    const channels = await asterisk().listChannels(req.scope.unbounded ? null : req.scope.tenantIds());
    const target = channels.find((c) => c.uniqueid === req.params.uniqueid);
    const ends = !target ? [] : req.user.role === 'customer_user' ? theirLegs(req.user, target) : [target.uniqueid];
    if (!ends.length) {
      throw new HttpError(404, 'That call is not up, or is not on this account');
    }
    if (target.end_refused) throw new HttpError(409, target.end_refused);
    // More than one where a call is ringing several phones of theirs.
    let result;
    for (const id of ends) {
      const done = await asterisk().hangup(id);
      if (!result?.success) result = done;
      audit(req, { action: 'call.hangup', entity: 'channel', entityId: id, tenantId: target.tenant_id });
    }
    res.json({ data: result });
  }),
);

/**
 * Starts recording a call that is already in progress.
 *
 * The same act as pressing the feature code on a handset, from a page instead
 * -- for the person on a headset with no keypad in reach, and for the
 * supervisor watching a call go wrong. It produces the same kind of recording,
 * on the same terms.
 *
 * Three things have to be true, and all of them are the account's decision
 * rather than this route's:
 *
 *   the account allows on-demand recording at all;
 *   the line is not one whose own policy is an explicit 'off', which is how a
 *   legal or HR line stays off the tape;
 *   the caller is entitled to this particular call -- a plain user may record
 *   their own and nobody else's, exactly as they may play back their own and
 *   nobody else's.
 *
 * A call already being recorded is refused rather than doubled: the recording
 * the account asked for is already running, and starting a second MixMonitor
 * on the channel would give two files of the same conversation.
 */
router.post(
  '/channels/:uniqueid/record',
  wrap(async (req, res) => {
    const { target, tenant, extension, settings } = await recordable(req);

    const relative = relativePathFor({
      tenantId: tenant.id,
      extensionNumber: extension?.number ?? target.caller,
      direction: target.direction === 'inbound' ? 'inbound' : 'outbound',
      startedAt: new Date().toISOString(),
      uniqueid: target.uniqueid,
      suffix: 'otr',
    });
    // MixMonitor will not create the directory it is asked to write into, and
    // the tree is sharded by month -- so the first recording of a new month
    // would fail silently without this.
    fs.mkdirSync(path.dirname(path.join(storageRoot(), relative)), { recursive: true });

    const result = await asterisk().recordChannel({
      uniqueid: target.uniqueid,
      channel: target.channel,
      // The driver appends the format; the row is indexed under the full name.
      file: relative.replace(/\.wav$/, ''),
      format: 'wav',
      startedByUserId: req.user.id,
      startedBy: req.user.email,
    });
    if (!result.success) throw new HttpError(409, result.message || 'Could not start recording');

    audit(req, {
      action: 'recording.on_demand_started',
      entity: 'channel',
      entityId: target.uniqueid,
      tenantId: tenant.id,
      detail: {
        call: `${target.caller} -> ${target.connected}`,
        extension: extension?.number ?? null,
        seconds_into_call: target.duration,
        path: relative,
        // Both parties hear the recording start. Worth stating in the log:
        // it is the answer to "was anybody told", and for a recording that
        // begins mid-conversation that is the whole question.
        announced: true,
      },
    });
    res.json({ data: { ...result, path: relative, announced_to_both_parties: true } });
  }),
);

router.post(
  '/channels/:uniqueid/record/stop',
  wrap(async (req, res) => {
    const { target, tenant } = await recordable(req, { starting: false });
    const result = await asterisk().stopRecordChannel({
      uniqueid: target.uniqueid,
      channel: target.channel,
    });
    if (!result.success) throw new HttpError(409, result.message || 'Could not stop recording');

    audit(req, {
      action: 'recording.on_demand_stopped',
      entity: 'channel',
      entityId: target.uniqueid,
      tenantId: tenant.id,
      detail: { call: `${target.caller} -> ${target.connected}` },
    });
    res.json({ data: result });
  }),
);

/**
 * Pauses or resumes the recording on a call -- for the minute somebody reads
 * out a card number. Silence is recorded for the paused stretch, so the file
 * still runs the length of the call and the gap is plain to anybody playing
 * it. Allowed only where the account has turned pausing on, and to the same
 * people who may record the call; every pause and resume is in the activity
 * log with how far into the call it came.
 */
for (const [action, paused] of [['pause', true], ['resume', false]]) {
  router.post(
    `/channels/:uniqueid/record/${action}`,
    wrap(async (req, res) => {
      const { target, tenant, settings } = await recordable(req, { starting: false });
      if (!settings.pause_allowed) {
        throw new HttpError(403, 'This account does not allow recordings to be paused. An administrator can turn it on under Call recordings.');
      }
      const result = await setRecordingPaused({ driver: asterisk(), tenantId: tenant.id, uniqueid: target.uniqueid, channel: target.channel, paused, by: req.user.email });
      if (!result.success) throw new HttpError(409, result.message || `Could not ${action} the recording`);
      audit(req, {
        action: `recording.${paused ? 'paused' : 'resumed'}`,
        entity: 'channel',
        entityId: target.uniqueid,
        tenantId: tenant.id,
        detail: { call: `${target.caller} -> ${target.connected}`, seconds_into_call: target.duration },
      });
      res.json({ data: { ...result, paused } });
    }),
  );
}

/**
 * The channel this request is about, and whether the caller may record it.
 *
 * Shared by start and stop so the two cannot drift: being allowed to start a
 * recording and being allowed to stop one are the same permission, and a stop
 * that checked less would let a passer-by end somebody else's.
 */
async function recordable(req, { starting = true } = {}) {
  const channels = await asterisk().listChannels(req.scope.unbounded ? null : req.scope.tenantIds());
  const target = channels.find((c) => c.uniqueid === req.params.uniqueid);
  // 404 rather than 403 across the boundary, as everywhere else -- the API
  // never confirms that somebody else's call is in progress.
  if (!target) throw new HttpError(404, 'That call is not up, or is not on this account');

  const tenant = req.scope.assertTenant(target.tenant_id);
  const settings = settingsFor(tenant.id);
  const extension = extensionForChannel(tenant.id, target.channel);

  // A plain user records their own calls and nobody else's, which is the same
  // rule that governs playing them back afterwards.
  if (req.user.role === 'customer_user' && extension?.user_id !== req.user.id) {
    throw new HttpError(404, 'That call is not up, or is not on this account');
  }

  if (starting) {
    if (settings.on_demand !== 'on') {
      throw new HttpError(403, 'This account does not allow calls to be recorded on demand');
    }
    // An extension set to 'off' is deliberately off the tape. 'inherit' on an
    // account that records nothing is not the same thing -- that line has
    // simply never been configured, and this is what it is for.
    if (extension && !onDemandAllowed(extension, settings)) {
      throw new HttpError(
        403,
        `Extension ${extension.number} is set never to be recorded, so this call cannot be recorded either`,
      );
    }
  }
  return { target, tenant, extension, settings };
}

/**
 * Apply the configuration to the switch, now, without dropping a call.
 *
 * Any administrator. The switch takes changes on its own within a minute,
 * and every route that changes the phone system is open to every admin of
 * it -- so the button that makes a change live now is theirs as well. It
 * was platform-only and reloaded PJSIP alone; a reseller who had rebuilt a
 * ring group could not make it live, and a platform admin who pressed it
 * got the endpoints re-read and the dialplan left as it was.
 *
 * Graceful by construction -- module reloads, never a restart -- so the
 * cost of the button being pressed on a busy switch is a reload the switch
 * would have done on the timer anyway. Throttled per person: it is a switch
 * wide action, and a finger held on the button is not a reason to reload
 * four times a second.
 *
 * Templates are not in this: what a phone is provisioned with stays with
 * the reseller or the platform that owns the template.
 */
router.post(
  '/reload',
  requireRole('customer_admin'),
  throttle({ name: 'apply-config', limit: 4, windowMs: 60_000, keyBy: (req) => `user:${req.user?.id ?? req.ip}` }),
  wrap(async (req, res) => {
    const result = await applyConfiguration({ driver: asterisk() });
    audit(req, {
      action: 'asterisk.reload',
      entity: 'system',
      detail: {
        via: result.via,
        ok: result.ok,
        written: result.written,
        reloads: (result.reloads ?? []).map((r) => `${r.command}${r.ok ? '' : ' FAILED'}`),
      },
    });
    res.json({ data: result });
  }),
);

/**
 * Generated Asterisk config. Useful for file-based deployments and for
 * showing a customer exactly what their settings produce.
 */
router.get(
  '/config/:kind',
  wrap(async (req, res) => {
    // Asked for before the tenant is resolved: featuremap is global in
    // Asterisk, so this one file belongs to the switch and not to an account
    // -- requiring a tenantId for it would be asking which account's copy of a
    // thing there is only one of.
    if (req.params.kind === 'features') {
      // It names every account with a code of its own, so only the platform
      // may read it.
      if (req.user.role !== 'super_admin') {
        throw new HttpError(403, 'Feature codes are configured for the whole switch');
      }
      return res.type('text/plain').send(renderFeatures());
    }

    // Also switch-wide, and for the same reason: one entry context carries
    // every account's numbers, so there is no tenant whose copy this is. Only
    // the platform may read it -- the file maps each DID to the account that
    // owns it, which is the customer list of every reseller on the platform.
    // Also switch-wide: one context carries every account's outbound calls,
    // dispatching by accountcode. It names each account and the trunk its
    // calls leave by, so only the platform may read it.
    if (req.params.kind === 'outbound') {
      if (req.user.role !== 'super_admin') {
        throw new HttpError(403, 'The outbound context spans every account on the platform');
      }
      return res.type('text/plain').send(renderOutbound());
    }

    if (req.params.kind === 'from-pstn') {
      if (req.user.role !== 'super_admin') {
        throw new HttpError(403, 'The inbound entry context spans every account on the platform');
      }
      return res.type('text/plain').send(renderFromPstn());
    }

    // Every mailbox on the switch, and every PIN in clear -- app_voicemail
    // needs the digits, so there is no version of this file that is safe for
    // a customer to read. Switch-wide as well: voicemail.conf has no
    // #include, so one file carries every account's contexts.
    if (req.params.kind === 'voicemail') {
      if (req.user.role !== 'super_admin') {
        throw new HttpError(403, 'The mailbox file carries every account on the platform, and their PINs');
      }
      return res.type('text/plain').send(renderVoicemailConf());
    }

    // Switch-wide as well: res_parking has no #include, so one file carries
    // every account's lots. It names each account's slot ranges, so only the
    // platform may read it.
    if (req.params.kind === 'parking') {
      if (req.user.role !== 'super_admin') {
        throw new HttpError(403, 'The parking file carries every account on the platform');
      }
      return res.type('text/plain').send(renderParkingConf());
    }

    const tenant = req.scope.resolveTenant(req);
    if (req.params.kind === 'pjsip') {
      // SIP secrets live in this output, so admins only.
      if (req.user.role === 'customer_user') throw new HttpError(403, 'Administrator access required');
      return res.type('text/plain').send(renderPjsipConf(tenant.id));
    }
    if (req.params.kind === 'dialplan') return res.type('text/plain').send(renderDialplan(tenant.id));
    throw new HttpError(
      404,
      'Unknown config type -- try pjsip, dialplan, voicemail, parking, features, from-pstn or outbound',
    );
  }),
);

/**
 * The audit log, scoped: platform-wide, reseller book, or one account.
 *
 * Administrators only. A plain user reading it would see every colleague's
 * changes and the address each was made from -- the log is the account's
 * record of its own administration, not a feed for everyone in it.
 *
 * Filters: `q` (any text in the action, who, object or detail), `action`
 * (a prefix: "routing." is everything in call routing), `actor`, `from` and
 * `to` (dates, inclusive). `format=csv` downloads what the filters match.
 */
function auditQuery(req) {
  const s = req.scope;
  if (req.user.role === 'customer_user') throw new HttpError(403, 'The activity log is for administrators');
  const where = [];
  const params = [];
  if (s.byReseller) {
    where.push('(a.reseller_id = ? OR a.tenant_id IN (SELECT id FROM tenants WHERE reseller_id = ?))');
    params.push(s.resellerId, s.resellerId);
  } else if (s.isCustomer) {
    where.push('a.tenant_id = ?');
    params.push(s.tenantId);
  }
  const theirs = logRowsFor(req.user, s);
  if (theirs) where.push(theirs);
  if (req.query.tenantId) {
    s.assertTenant(req.query.tenantId);
    where.push('a.tenant_id = ?');
    params.push(Number(req.query.tenantId));
  }
  const text = (v) => String(v ?? '').trim().slice(0, 200);
  const like = (v) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  // Support, let through by middleware/platform-gate.js.
  const limited = Boolean(req.user.platform_role);
  const trimmed = s.isCustomer ? TRIMMED_FOR_CUSTOMER : s.byReseller ? TRIMMED_FOR_RESELLER : limited ? HIDDEN_IN_LOG_ROWS : '';
  const q = text(req.query.q);
  if (q) {
    where.push(`(a.action LIKE ? ESCAPE '\\' OR a.actor_email LIKE ? ESCAPE '\\' OR a.entity LIKE ? ESCAPE '\\'
                 OR a.entity_id LIKE ? ESCAPE '\\' OR a.ip LIKE ? ESCAPE '\\'
                 OR (a.detail LIKE ? ESCAPE '\\'${trimmed ? ` AND NOT (${trimmed})` : ''}))`);
    params.push(...Array(6).fill(like(q)));
  }
  const action = text(req.query.action);
  if (action) {
    where.push(`a.action LIKE ? ESCAPE '\\'`);
    params.push(`${action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  const actor = text(req.query.actor);
  if (actor) {
    where.push(`a.actor_email LIKE ? ESCAPE '\\'`);
    params.push(like(actor));
  }
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(text(v)) ? text(v) : null);
  if (day(req.query.from)) {
    where.push('a.created_at >= ?');
    params.push(`${day(req.query.from)} 00:00:00`);
  }
  if (day(req.query.to)) {
    where.push('a.created_at <= ?');
    params.push(`${day(req.query.to)} 23:59:59`);
  }
  return { where: where.length ? where.join(' AND ') : '1=1', params, seen: s.isCustomer ? logRowForCustomer : s.byReseller ? logRowForReseller : limited ? logRowForLimitedRole : (row) => row };
}

router.get(
  '/audit',
  wrap(async (req, res) => {
    const { where, params, seen } = auditQuery(req);
    if (req.query.format === 'csv') {
      const rows = db
        .prepare(
          `SELECT a.*, t.name AS tenant_name FROM audit_log a
             LEFT JOIN tenants t ON t.id = a.tenant_id
            WHERE ${where} ORDER BY a.id DESC LIMIT 50000`,
        )
        .all(...params);
      const head = ['when (UTC)', 'who', 'role', 'action', 'object', 'object id', 'account', 'ip', 'detail'];
      const lines = [head.join(',')].concat(
        rows.map(seen).map((r) =>
          // The detail is whatever was sent to the route that was audited, and
          // the account's name is its reseller's to choose: see lib/csv.js.
          csvRow([r.created_at, r.actor_email, r.actor_role, r.action, r.entity, r.entity_id, r.tenant_name ?? '', r.ip, r.detail]),
        ),
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="activity-log-${new Date().toISOString().slice(0, 10)}.csv"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(`${lines.join('\r\n')}\r\n`);
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const rows = db
      .prepare(
        `SELECT a.*, t.name AS tenant_name FROM audit_log a
           LEFT JOIN tenants t ON t.id = a.tenant_id
          WHERE ${where} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    // The count is what makes a page number mean anything. Without it the
    // screen could only report the rows it happened to be handed, which on a
    // truncated query is a smaller number than the truth.
    const total = db.prepare(`SELECT count(*) AS n FROM audit_log a WHERE ${where}`).get(...params).n;
    res.json({ data: rows.map(seen), total, limit, offset });
  }),
);

/**
 * How big the log is against its limit (AUDIT_LOG_MAX_MB) and when it was
 * last trimmed. The size is the whole platform's log, so it is shown to the
 * operator; the file's path on the server only to them as well.
 */
router.get(
  '/audit/state',
  wrap(async (req, res) => {
    if (req.user.role !== 'super_admin') throw new HttpError(403, 'Only the platform operator sees the log as a whole');
    res.json({ data: auditLogState() });
  }),
);

/**
 * What fail2ban is blocking right now.
 *
 * Platform operator only. It is infrastructure state for the switch as a
 * whole -- one jail protects every account on it -- and the banned list is a
 * running commentary on who is attacking the platform, which is not a
 * reseller's or a customer's business.
 */
router.get(
  '/security/bans',
  requireRole('super_admin'),
  wrap(async (_req, res) => res.json({ data: await fail2banStatus() })),
);

/**
 * What the watchdog last found.
 *
 * scripts/watchdog.mjs runs from a timer of its own, as root, and tells a
 * person when the service breaks. This shows the same findings to whoever is
 * already looking at the portal -- and says so, as a problem, when the
 * watchdog itself has stopped or was never installed, which is the one
 * failure it cannot report.
 *
 * Read from the file it leaves behind, never by running anything: a missing,
 * old, damaged or unreadable file is an answer here, not an error.
 *
 * Platform operator only, for the reason the bans are: it is the state of
 * the one server every account is on.
 */
router.get(
  '/watchdog',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    const app = path.join(SERVER_DIR, '..');
    res.json({
      data: watchdogView({
        env: process.env,
        serverDir: SERVER_DIR,
        // Whole commands, with where this checkout really is, because they
        // are shown to be copied.
        commands: {
          update: `cd ${app} && sudo ./scripts/update.sh`,
          look: `sudo node ${path.join(app, 'scripts', 'watchdog.mjs')} --once --verbose`,
        },
      }),
    });
  }),
);

/**
 * Prove the mail configuration works, now, rather than when it matters.
 *
 * SMTP is the last thing in this deployment that is configured and then
 * discovered. Everything about it looks fine from the portal -- the settings
 * are in server/.env, the screens say mail is configured -- and the first
 * time anybody learns the password is wrong is a fax that arrived at three in
 * the morning and was never emailed on, or a quote a customer never got.
 *
 * So: send one to the person asking, and report exactly what the server said.
 * The failure text is the whole value here. "Could not send" sends somebody
 * to read documentation; "535 5.7.8 Username and Password not accepted" is
 * the answer.
 */
/**
 * Which transport mail goes through, and why it was the one picked.
 *
 * Read before the test button is pressed, so "it is still using SES" is
 * something the screen says rather than something a 403 from SES implies.
 * No key material: the driver's description names the transport and the
 * sending address, and `why` names the setting that chose it.
 */
router.get(
  '/mail',
  requireRole('reseller_admin'),
  wrap(async (_req, res) => {
    const driver = mailer();
    res.json({
      data: { driver: driver.name, via: driver.describe, why: driver.why, configured: driver.configured },
    });
  }),
);

/**
 * Mail that came back, and where Amazon or Telnyx is to say so
 * (routes/mail-webhooks.js). The platform's, because an address belongs to
 * whoever's account it is on.
 */
const returnedMail = () => {
  const base = publicBase();
  const driver = mailer().name;
  return {
    driver,
    amazon: {
      url: base ? `${base}/api/mail-webhooks/amazon` : '',
      topic: platformSetting('amazon_mail_topic'),
      confirmed_at: platformSetting('amazon_mail_confirmed_at') || null,
      last_at: platformSetting('amazon_mail_last_at') || null,
    },
    telnyx: {
      url: base ? `${base}/api/mail-webhooks/telnyx` : '',
      key: Boolean(process.env.TELNYX_PUBLIC_KEY),
      last_at: platformSetting('telnyx_mail_last_at') || null,
    },
    addresses: listBounces(),
  };
};

router.get(
  '/mail/returned',
  requireRole('super_admin'),
  wrap(async (_req, res) => res.json({ data: returnedMail() })),
);

router.put(
  '/mail/amazon-topic',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { topic } = parse(
      z.object({
        topic: z.string().trim().max(400).refine((v) => v === '' || topicRegion(v), 'It looks like arn:aws:sns:us-east-2:123456789012:mail-bounces. A FIFO topic cannot be used.'),
      }),
      req.body,
    );
    const before = platformSetting('amazon_mail_topic');
    if (topic !== before) {
      setPlatformSetting('amazon_mail_topic', topic, req.user.email);
      setPlatformSetting('amazon_mail_confirmed_at', '', req.user.email);
      setPlatformSetting('amazon_mail_last_at', '', req.user.email);
      audit(req, { action: 'mail.amazon_topic', entity: 'mail', detail: { before, after: topic } });
    }
    res.json({ data: returnedMail() });
  }),
);

router.post(
  '/mail/returned/:id/clear',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const row = dismissBounce(req.params.id);
    if (!row) throw new HttpError(404, 'That address is no longer on the list');
    audit(req, { action: 'mail.bounce_cleared', entity: 'mail', entityId: row.id, tenantId: row.tenant_id, detail: { address: row.address, kind: row.kind, said: row.detail } });
    res.json({ data: returnedMail() });
  }),
);

router.post(
  '/mail/test',
  requireRole('reseller_admin'),
  throttle({ name: 'mail-test', limit: 5, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const driver = mailer();
    if (!driver.configured) {
      throw new HttpError(
        422,
        'No mail transport is configured. Set SMTP_HOST in server/.env (with SMTP_PORT, SMTP_USER ' +
          'and SMTP_PASSWORD if your server needs them) and restart the portal.',
      );
    }

    // To themselves, always. A test that can be pointed anywhere is a way to
    // send mail from this deployment to an address of the sender's choosing,
    // which is a spam relay with a confirmation dialog.
    const to = req.user.email;
    if (!to) throw new HttpError(422, 'Your account has no email address to send a test to');

    const sentAt = new Date().toISOString();
    let result;
    try {
      result = await driver.send({
        to,
        ...testEmail({ describe: driver.describe, sentAt, driver: driver.name }),
      });
    } catch (err) {
      audit(req, { action: 'mail.tested', entity: 'mail', detail: { to, ok: false, error: err.message } });
      // 502 rather than 500: the portal did its part and something else
      // refused. The server's own words go first and untouched, because they
      // name the fault and nothing written here could -- and an explanation
      // follows only for the refusals whose wording sends people to the wrong
      // place. See mailAdvice.
      const advice = mailAdvice(err.message);
      throw new HttpError(
        502,
        `${driver.describe} refused it: ${err.message}${advice ? ` — ${advice}` : ''}`,
      );
    }

    audit(req, { action: 'mail.tested', entity: 'mail', detail: { to, ok: true } });
    res.json({
      data: {
        to,
        driver: driver.name,
        via: driver.describe,
        why: driver.why,
        detail: result?.detail ?? 'accepted',
        // Said out loud, because it is the limit of what this can prove.
        // A server accepting a message is not the same as an inbox receiving
        // it, and somebody who does not see it needs to know which half to go
        // and look at.
        note:
          driver.name === 'file'
            ? 'MAIL_DRIVER=file, so this was written to the outbox on disk and not sent anywhere.'
            : 'The mail server accepted it. That is not the same as it arriving -- check the inbox, and ' +
              'the spam folder, before looking any further.',
      },
    });
  }),
);

/**
 * Lift a ban.
 *
 * The platform operator's alone, like the rest of this screen: one jail
 * protects the whole switch, so letting an address back in is a decision about
 * every account on it, not about one customer.
 *
 * Audited with the address, because "who let that back in" is exactly the
 * question asked afterwards -- and unbanning is the one action on this page
 * that makes the platform less safe rather than more.
 */
router.post(
  '/security/unban',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    // Shaped here as well as in the service, so a typo comes back as a 422
    // naming the field rather than as a 500. The service checks it again --
    // it is what hands the address to a root helper, and it does not get to
    // assume this route is the only caller.
    const { ip } = parse(
      z.object({
        ip: z
          .string()
          .min(3)
          .max(45)
          .regex(/^[0-9a-fA-F.:]+$/, 'That does not look like an IP address'),
      }),
      req.body,
    );
    const result = await unban(ip);

    audit(req, {
      action: 'security.unbanned',
      entity: 'ip',
      entityId: ip,
      detail: { lifted: result.lifted, failed: result.failed },
    });

    // A request that changed nothing must not read as success. The address was
    // not banned, or fail2ban could not be reached -- either way saying
    // "unbanned" would be a screen claiming an effect it did not have.
    //
    // 404 is reserved for the one case that is genuinely about the address:
    // every jail was asked and none of them had it. Anything else is the
    // platform failing to carry out an instruction, which is a 503 -- and the
    // difference matters, because one means "nothing to do" and the other
    // means the address is still banned and somebody is still locked out.
    if (!result.lifted.length) {
      if (result.failed.length) {
        throw new HttpError(503, `fail2ban refused: ${result.failed[0].error}`);
      }
      if (result.reason) {
        // The service says how to fix a missing unban mechanism. That belongs
        // on the screen: the operator is standing in front of the button that
        // did not work, and the answer is a one-line install they will
        // otherwise go looking for in the logs.
        throw new HttpError(503, [result.reason, result.fix].filter(Boolean).join(' '));
      }
      throw new HttpError(404, `${ip} is not banned in any running jail`);
    }
    res.json({ data: result });
  }),
);

/**
 * What the audio has been like.
 *
 * On the system routes rather than under an account, because it answers a
 * question about the network rather than about the phone system's
 * configuration -- and because the platform's own view, across every account,
 * is what tells a switch problem apart from one customer's broadband.
 */
router.get(
  '/quality',
  wrap(async (req, res) => {
    const s = req.scope;
    // A customer sees their own; a reseller or the platform sees whichever
    // account they asked about, or everything when they asked about none.
    const tenantId = s.isCustomer
      ? s.tenantId
      : req.query.tenantId
        ? s.assertTenant(req.query.tenantId).id
        : null;

    if (tenantId === null && req.user.role !== 'super_admin') {
      // A reseller's "everything" would include other resellers' customers.
      throw new HttpError(400, 'Choose an account to see quality for');
    }

    res.json({ data: qualityReport({ tenantId, days: req.query.days }) });
  }),
);
