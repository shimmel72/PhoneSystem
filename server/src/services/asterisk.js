import { db } from '../db/index.js';
import { AmiClient } from './ami.js';
import { rateCall, defaultDeckFor } from './rating.js';
import { locationFor, isDispatchable, formatAddress, callerName } from './e911.js';
import { settingsFor, policyFor, storageRoot } from './recording.js';
import { decide, resolveExtension, record, recordSimulated } from './recording-store.js';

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

// ------------------------------------------------------------------ mock ---

class MockDriver {
  constructor() {
    this.name = 'mock';
    this.channels = new Map();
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
      uptime_seconds: uptime,
      active_channels: this.channels.size,
      active_calls: Math.ceil(this.channels.size / 2),
      reload_pending: false,
    };
  }

  async listChannels(tenantIds = null) {
    const all = [...this.channels.values()];
    if (!tenantIds) return all;
    const set = new Set(tenantIds);
    return all.filter((c) => set.has(c.tenant_id));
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
        device_label: r.label,
        extension: r.number ?? '',
        display_name: r.display_name ?? r.label,
        state: online ? 'Reachable' : 'Unreachable',
        contact: online ? `sip:${r.sip_username}@${192 + (r.id % 60)}.0.2.${10 + (r.id % 200)}:5060` : '',
        latency_ms: online ? 8 + ((r.id * 13) % 60) : null,
        user_agent: online
          ? [r.vendor, r.model].filter(Boolean).join(' ') ||
            ['Yealink T54W', 'Polycom VVX 450', 'Zoiper', 'Grandstream GXP2170'][r.id % 4]
          : '',
      };
    });
  }

  async originate({ tenantId, from, to }) {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
    const id = `mock-${Date.now().toString(36)}`;
    this.channels.set(id, {
      uniqueid: id,
      tenant_id: tenantId,
      tenant: tenant?.name ?? '',
      channel: `PJSIP/${endpointId(tenant?.slug ?? 'x', from)}-${id.slice(-6)}`,
      caller: from,
      connected: to,
      direction: 'outbound',
      state: 'Ring',
      started_at: new Date().toISOString(),
      duration: 0,
    });
    return { success: true, uniqueid: id };
  }

  async hangup(uniqueid) {
    const existed = this.channels.delete(uniqueid);
    return { success: existed };
  }

  async reload() {
    return { success: true, message: 'pjsip reload issued (simulated)' };
  }

  /** Churns simulated channels: age the live ones, start a few new ones. */
  #tick() {
    for (const [id, ch] of this.channels) {
      ch.duration += 3;
      if (ch.state === 'Ring' && ch.duration > 4) ch.state = 'Up';
      const maxLife = 40 + ((id.length * 17) % 200);
      if (ch.duration > maxLife) {
        this.channels.delete(id);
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
        state: 'Ring',
        started_at: new Date().toISOString(),
        duration: 0,
      });
    }
  }

  #writeCdr(ch) {
    try {
      const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(ch.tenant_id);
      if (!tenant) return;
      const deck = defaultDeckFor(tenant);
      const billsec = Math.max(0, ch.duration - 4);
      const r = deck
        ? rateCall({ deckId: deck.id, dialed: ch.connected, billsec, direction: ch.direction })
        : { millicentsPerMin: 0, costCents: 0 };
      const info = db
        .prepare(
          `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                             disposition, duration, billsec, rate_millicents, cost_cents)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ch.tenant_id,
          ch.uniqueid,
          new Date().toISOString().replace('T', ' ').slice(0, 19),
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
        );
      this.#maybeRecord(ch, Number(info.lastInsertRowid), billsec);
    } catch (err) {
      console.error('[asterisk:mock] cdr write failed', err.message);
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

class AmiDriver {
  constructor(config) {
    this.name = 'ami';
    this.client = new AmiClient(config);
    this.live = new Map();
    this.ready = this.client
      .connect()
      .then(() => {
        this.client.on('event', (e) => this.#onEvent(e));
        console.log(`[asterisk] AMI connected to ${config.host}:${config.port}`);
      })
      .catch((err) => {
        console.error('[asterisk] AMI connection failed:', err.message);
      });
  }

  get connected() {
    return this.client.connected;
  }

  #onEvent(e) {
    switch (e.Event) {
      case 'Newchannel':
        this.live.set(e.Uniqueid, {
          uniqueid: e.Uniqueid,
          channel: e.Channel,
          caller: e.CallerIDNum,
          connected: e.Exten,
          context: e.Context,
          state: e.ChannelStateDesc,
          started_at: new Date().toISOString(),
          tenant_id: tenantIdFromContext(e.Context),
          direction: 'outbound',
          duration: 0,
        });
        break;
      case 'Newstate': {
        const ch = this.live.get(e.Uniqueid);
        if (ch) ch.state = e.ChannelStateDesc;
        break;
      }
      case 'Hangup':
        this.live.delete(e.Uniqueid);
        break;
      case 'Cdr':
        this.#storeCdr(e);
        break;
    }
  }

  #storeCdr(e) {
    const tenantId = tenantIdFromContext(e.DestinationContext || e.Context);
    if (!tenantId) return;
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
    const deck = tenant && defaultDeckFor(tenant);
    const billsec = Number(e.BillableSeconds || 0);
    const direction = /^\d{7,}$/.test(e.Destination || '') ? 'outbound' : 'internal';
    const r = deck
      ? rateCall({ deckId: deck.id, dialed: e.Destination, billsec, direction })
      : { millicentsPerMin: 0, costCents: 0 };
    const info = db
      .prepare(
        `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                           disposition, duration, billsec, rate_millicents, cost_cents)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId,
        e.UniqueID || e.Uniqueid || '',
        e.StartTime || new Date().toISOString(),
        e.CallerID || '',
        e.Source || '',
        e.Destination || '',
        direction,
        e.Channel || '',
        e.Disposition || 'ANSWERED',
        Number(e.Duration || 0),
        billsec,
        r.millicentsPerMin,
        r.costCents,
      );

    this.#indexRecording(e, { tenantId, cdrId: Number(info.lastInsertRowid), direction, billsec });
  }

  /**
   * Indexes the recording this call produced, if it produced one.
   *
   * The dialplan puts the path on the CDR user field (`rec:<relative path>`)
   * when it starts MixMonitor, because the portal cannot reconstruct the
   * filename afterwards -- it contains the channel's own uniqueid and the
   * second the recording started.
   *
   * The path is treated as untrusted even though we generated it: it has
   * been through a config file and a PBX, and resolveFile() in the store is
   * what stops a doctored one reading outside the recordings directory.
   */
  #indexRecording(e, { tenantId, cdrId, direction, billsec }) {
    const field = String(e.UserField || '');
    if (!field.startsWith('rec:')) return;
    const relative = field.slice(4).trim();
    if (!relative) return;

    try {
      const extension = resolveExtension({
        tenantId,
        direction,
        channel: e.Channel,
        destChannel: e.DestinationChannel,
        src: e.Source,
        dst: e.Destination,
      });
      record({
        tenantId,
        cdrId,
        extension,
        uniqueid: e.UniqueID || e.Uniqueid || '',
        direction,
        src: e.Source || '',
        dst: e.Destination || '',
        startedAt: e.StartTime || new Date().toISOString(),
        duration: billsec,
        relativePath: relative,
      });
    } catch (err) {
      // A recording that exists on disk and not in the database is invisible
      // to retention and to the people entitled to it, so this is loud.
      console.error(`[asterisk] could not index recording ${relative}: ${err.message}`);
    }
  }

  async status() {
    if (!this.client.connected) {
      return { driver: 'ami', connected: false, active_channels: 0, active_calls: 0 };
    }
    const core = await this.client.action({ Action: 'CoreStatus' });
    const chans = await this.client.action({ Action: 'CoreShowChannels' });
    return {
      driver: 'ami',
      connected: true,
      version: core.AsteriskVersion || 'unknown',
      uptime_seconds: null,
      started: core.CoreStartupTime ? `${core.CoreStartupDate} ${core.CoreStartupTime}` : null,
      active_channels: chans.rows?.length ?? this.live.size,
      active_calls: Math.ceil((chans.rows?.length ?? this.live.size) / 2),
    };
  }

  async listChannels(tenantIds = null) {
    const res = await this.client.action({ Action: 'CoreShowChannels' });
    const rows = (res.rows || []).map((r) => ({
      uniqueid: r.Uniqueid,
      tenant_id: tenantIdFromContext(r.Context),
      channel: r.Channel,
      caller: r.CallerIDNum,
      connected: r.ConnectedLineNum || r.Exten,
      state: r.ChannelStateDesc,
      duration: Number(r.Duration?.split(':').reduce((a, b) => a * 60 + Number(b), 0) || 0),
      direction: 'unknown',
    }));
    if (!tenantIds) return rows;
    const set = new Set(tenantIds);
    return rows.filter((r) => set.has(r.tenant_id));
  }

  async listRegistrations(tenantIds = null) {
    const res = await this.client.action({ Action: 'PJSIPShowEndpoints' });
    const rows = (res.rows || [])
      .filter((r) => r.Event === 'EndpointList')
      .map((r) => {
        const [slug, number] = String(r.ObjectName).split(/-(?=\d+$)/);
        const tenant = db.prepare('SELECT id FROM tenants WHERE slug=?').get(slug);
        return {
          endpoint: r.ObjectName,
          tenant_id: tenant?.id ?? null,
          extension: number,
          display_name: r.ObjectName,
          state: r.DeviceState === 'Not in use' ? 'Reachable' : r.DeviceState,
          contact: r.Contacts || '',
        };
      });
    if (!tenantIds) return rows;
    const set = new Set(tenantIds);
    return rows.filter((r) => set.has(r.tenant_id));
  }

  async originate({ tenantId, from, to }) {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
    const res = await this.client.action({
      Action: 'Originate',
      Channel: `PJSIP/${endpointId(tenant.slug, from)}`,
      Context: `tenant-${tenantId}`,
      Exten: to,
      Priority: 1,
      CallerID: from,
      Async: 'true',
    });
    return { success: /success/i.test(res.Response || ''), message: res.Message };
  }

  async hangup(uniqueid) {
    const res = await this.client.action({ Action: 'Hangup', Channel: uniqueid });
    return { success: /success/i.test(res.Response || '') };
  }

  async reload() {
    const res = await this.client.action({ Action: 'Command', Command: 'pjsip reload' });
    return { success: true, message: res.Output || res.Message || 'reload issued' };
  }
}

const tenantIdFromContext = (ctx) => {
  const m = /^tenant-(\d+)/.exec(ctx || '');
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
export function renderPjsipConf(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
  if (!tenant) return '';
  const devices = db
    .prepare(
      `SELECT d.*, e.number, e.display_name, e.call_recording, e.status AS extension_status
         FROM devices d
         LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.tenant_id = ?
        ORDER BY e.number, d.id`,
    )
    .all(tenantId);

  const out = [
    `; ---- ${tenant.name} (${tenant.slug}) -- generated by PhoneSystem portal`,
    `; ${new Date().toISOString()}`,
    '',
  ];
  for (const d of devices) {
    const id = d.sip_username;
    const recording = d.call_recording ?? 'off';
    out.push(
      `; ${d.label || d.kind}${d.number ? ` -- extension ${d.number}` : ' -- no extension assigned'}`,
      `[${id}]`,
      'type=endpoint',
      `context=tenant-${tenant.id}`,
      `disallow=all`,
      `allow=${d.codecs}`,
      `auth=${id}`,
      `aors=${id}`,
      `callerid=${d.display_name ?? d.label} <${d.number ?? ''}>`,
      `transport=${d.transport}`,
      'force_rport=yes',
      'rewrite_contact=yes',
      'rtp_symmetric=yes',
      recording !== 'off' ? `set_var=RECORD=${recording}` : '',
      '',
      `[${id}]`,
      'type=auth',
      'auth_type=userpass',
      `username=${d.sip_username}`,
      `password=${d.sip_password}`,
      '',
      `[${id}]`,
      'type=aor',
      `max_contacts=${d.max_contacts}`,
      'remove_existing=yes',
      'qualify_frequency=60',
      '',
    );
  }
  return out.filter((l) => l !== '').join('\n') + '\n';
}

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
 *   s.506). PIDF-LO is what the carrier wants; the address is also set as a
 *   SIP header so it survives to the trunk either way.
 *
 *   Someone on site is told it happened (Kari's Law again), so a human can
 *   unlock the door and meet the responders.
 *
 * A line whose holder has no dispatchable address still connects -- refusing
 * to place a 911 call would be far worse than placing one with thin location
 * data -- but it is tagged so the carrier and the logs both show the gap.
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
    ' same => n,Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>)',
    ' same => n,Set(PJSIP_HEADER(add,Geolocation-Routing)=yes)',
    // A device we never registered has no ids to send. The call still goes --
    // never block 911 -- but it goes as an unregistered caller, which the
    // carrier treats as a location-unknown call rather than silently sending
    // somebody else's address.
    ' same => n,ExecIf($["${E911_FROM_ID}"=""]?NoOp(WARNING unregistered device placing 911 call))',
  ];

  if (tenant.emergency_notify) {
    L.push(
      ` same => n,System(\${ASTDATADIR}/scripts/notify-911.sh "${sanitize(tenant.emergency_notify)}" "\${CALLERID(num)}" "\${E911_NAME}" "\${E911_ADDRESS}")`,
    );
  }

  L.push(
    // Telnyx terminates emergency calls on a dedicated endpoint. See
    // deploy/asterisk/pjsip-emergency.conf for the endpoint definition.
    ' same => n,Dial(PJSIP/911@telnyx-emergency,,e)',
    ' same => n,Hangup()',
    '',
    // 933 is the carrier's echo test: it reads back the number and the
    // address on file, which is the only safe way to check a location.
    // Never test with 911.
    'exten => 933,1,NoOp(E911 echo test from ${CHANNEL(endpoint)})',
    ` same => n,Gosub(e911-loc-${tenant.id},\${CHANNEL(endpoint)},1)`,
    ' same => n,Set(CALLERID(num)=${E911_FROM_ID})',
    ` same => n,Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:\${E911_FROM_ID}@${trunkHost}>)`,
    ' same => n,Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>)',
    ' same => n,Dial(PJSIP/933@telnyx-emergency,,e)',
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

/**
 * The compiled location table: one entry per *device*, keyed by its endpoint
 * name, setting the two channel variables the emergency block sends on.
 *
 * A device with no dispatchable address still connects -- refusing to place a
 * 911 call would be far worse than placing one with thin location data -- but
 * it is tagged UNREGISTERED so the gap is visible to the carrier and in the
 * logs rather than passing silently.
 */
function renderEmergencyLocations(tenant) {
  const devices = db
    .prepare(
      `SELECT d.id, d.sip_username, d.label, e.number, u.name AS holder
         FROM devices d
         LEFT JOIN extensions e ON e.id = d.extension_id
         LEFT JOIN users u      ON u.id = d.user_id
        WHERE d.tenant_id = ?
        ORDER BY d.sip_username`,
    )
    .all(tenant.id);

  const L = [
    '',
    `[e911-loc-${tenant.id}]  ; dispatchable location per device -- regenerate when an address changes`,
    '',
  ];

  for (const d of devices) {
    const loc = locationFor(d.id);
    const usable = isDispatchable(loc);

    L.push(`exten => ${d.sip_username},1,NoOp(${sanitize(d.label)})`);
    if (usable) {
      L.push(
        ` same => n,Set(E911_NAME=${sanitize(callerName(loc, { company: tenant.name, person: d.holder ?? d.label }))})`,
        // Local channel variable, not a SIP header: Telnyx acts on the ids
        // below, but the on-site alert needs somewhere to say "the call came
        // from Floor 2".
        ` same => n,Set(E911_ADDRESS=${sanitize(formatAddress(loc))})`,
        ` same => n,Set(E911_FROM_ID=${sanitize(loc.sip_from_id)})`,
        ` same => n,Set(E911_GEO_ID=${sanitize(loc.sip_geolocation_id)})`,
      );
    } else {
      L.push(
        ` same => n,Set(E911_NAME=${sanitize(tenant.name)} - LOCATION UNKNOWN)`,
        ' same => n,Set(E911_ADDRESS=UNREGISTERED)',
        ' same => n,Set(E911_FROM_ID=)',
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
    ` same => n,Set(E911_NAME=${sanitize(tenant.name)} - LOCATION UNKNOWN)`,
    ' same => n,Set(E911_ADDRESS=UNREGISTERED)',
    ' same => n,Set(E911_FROM_ID=)',
    ' same => n,Set(E911_GEO_ID=)',
    ' same => n,Return()',
    '',
  );
  return L;
}

/** Keeps generated dialplan values on one line and free of quote breakage. */
function sanitize(value) {
  return String(value ?? '').replace(/["\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Voicemail: the mailbox context, and the two contexts the rest of the
 * dialplan already jumps to and that were never generated.
 *
 * `vm-<number>` is where DND sends a call, and `fallback-<group>` is where a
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

  // One context per line, because DND jumps straight to it by number. `u`
  // plays the unavailable greeting -- the caller was never rung, so "busy"
  // would be a lie.
  for (const e of exts) {
    const box = boxByExtension.get(e.id);
    L.push(`[vm-${e.number}]`);
    if (box) {
      L.push(
        `exten => s,1,NoOp(Voicemail for ${sanitize(e.display_name)})`,
        ' same => n,Answer()',
        ' same => n,Wait(1)',
        ` same => n,VoiceMail(${box.mailbox}@tenant-${tenant.id},u)`,
        ' same => n,Hangup()',
        // Reached by Goto(vm-<n>,1) as well as Goto(vm-<n>,s,1); both work.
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

  // Where a ring group lands when nobody answers.
  for (const g of groups) {
    L.push(`[fallback-${g.id}]  ; ${sanitize(g.name)}`);
    const fallbackBox =
      g.fallback_type === 'voicemail'
        ? boxes.find((b) => b.id === g.fallback_id) ??
          // No box chosen: the first member's, which is where an unanswered
          // group call would go on any system somebody has used before.
          boxByExtension.get(
            exts.find((e) => JSON.parse(g.members || '[]').includes(e.number))?.id,
          )
        : null;

    if (g.fallback_type === 'extension' && g.fallback_id) {
      L.push(`exten => s,1,Goto(tenant-${tenant.id},${g.fallback_id},1)`, '');
    } else if (fallbackBox) {
      L.push(
        `exten => s,1,NoOp(${sanitize(g.name)} unanswered -- voicemail)`,
        ' same => n,Answer()',
        ` same => n,VoiceMail(${fallbackBox.mailbox}@tenant-${tenant.id},u)`,
        ' same => n,Hangup()',
        '',
      );
    } else {
      L.push(
        `exten => s,1,NoOp(${sanitize(g.name)} unanswered -- no fallback configured)`,
        ' same => n,Hangup()',
        '',
      );
    }
    L.push(`exten => _X.,1,Goto(s,1)`, '');
  }

  return L;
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
    return [
      ` same => n,NoOp(WARNING queue ${queue.number} overflows to a ${queue.overflow_type} that no longer exists)`,
      ' same => n,Hangup()',
    ];
  }
  return [` same => n,Goto(tenant-${tenant.id},${row.number},1)`];
}

/**
 * A DID that answers into a mailbox rather than ringing anything. The
 * destination is the mailbox row; a number pointed at a mailbox that has
 * since been deleted says so rather than dropping the caller silently.
 */
function didVoicemail(tenant, did) {
  const box = db
    .prepare(`SELECT * FROM voicemail_boxes WHERE id = ? AND tenant_id = ? AND status = 'active'`)
    .get(did.destination_id, tenant.id);
  if (!box) return ` same => n,NoOp(WARNING ${did.e164} points at a mailbox that no longer exists)`;
  return ` same => n,Answer()\n same => n,VoiceMail(${box.mailbox}@tenant-${tenant.id},u)`;
}

/**
 * Retrieval. *97 checks your own mailbox from your own handset; *98 asks
 * which mailbox, for a shared phone or somebody covering a colleague.
 *
 * Emitted inside the tenant context, so a mailbox number is only ever
 * resolved within the account that dialled.
 */
function renderVoicemailAccess(tenant) {
  return [
    '; ---- voicemail retrieval',
    'exten => *97,1,NoOp(Voicemail for ${CALLERID(num)})',
    ' same => n,Answer()',
    // s skips the mailbox prompt: the handset already says who it is. The
    // PIN is still asked for -- a phone left on a desk is not proof of
    // identity, and the messages are the private part.
    ` same => n,VoiceMailMain(\${CALLERID(num)}@tenant-${tenant.id})`,
    ' same => n,Hangup()',
    '',
    'exten => *98,1,NoOp(Voicemail -- any mailbox)',
    ' same => n,Answer()',
    ` same => n,VoiceMailMain(@tenant-${tenant.id})`,
    ' same => n,Hangup()',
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
  for (const e of exts) {
    const policy = policyFor(e, settings);
    L.push(`exten => ${e.number},1,NoOp(recording policy for ${e.number}: ${policy})`);

    if (policy === 'off') {
      L.push(' same => n,Set(REC_FILE=)', ' same => n,Set(REC_ANNOUNCE=)', ' same => n,Return()', '');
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
      '${FILTER(A-Za-z0-9_-,${UNIQUEID}):-12}.wav';

    L.push(
      ` same => n,Set(REC_REL=\${STRFTIME(\${EPOCH},UTC,%Y/%m)}/tenant-${tenant.id}/${name})`,
      // MixMonitor will not create the directory, and a month rolls over at
      // midnight with nobody watching.
      ` same => n,System(mkdir -p ${dir})`,
      ` same => n,Set(REC_FILE=${root}/\${REC_REL})`,
      // Carried on the CDR so the portal can index the file when the call
      // ends, without having to guess the name back.
      ' same => n,Set(CDR(userfield)=rec:${REC_REL})',
    );

    if (settings.announcement) {
      const sound = sanitize(settings.announcement_sound || 'beep');
      // Two parties, two ways of telling them. The one already on this
      // channel hears it now; the one being called hears it on answer, via
      // the A() option that whoever dials picks up from REC_ANNOUNCE.
      L.push(` same => n,Playback(${sound})`, ` same => n,Set(REC_ANNOUNCE=${sound})`);
    }

    L.push(' same => n,Return()');
    if (policy !== 'all') {
      // The skip path clears both: a call this policy does not cover must not
      // be recorded *and* must not be announced as though it were.
      L.push(' same => n(skip),Set(REC_FILE=)', ' same => n,Set(REC_ANNOUNCE=)', ' same => n,Return()');
    }
    L.push('');
  }

  // An extension not in the table -- added since the last config push --
  // must not silently start recording, and must not fail the call either.
  L.push(
    'exten => _[0-9a-z].,1,NoOp(no recording policy for ${EXTEN})',
    ' same => n,Set(REC_FILE=)',
    ' same => n,Set(REC_ANNOUNCE=)',
    ' same => n,Return()',
    '',
  );

  if (!recorded) {
    L.push('; No extension on this account records calls.', '');
  }
  return L;
}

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

/** Renders the tenant's dialplan context: extensions, groups, queues, IVRs, DIDs. */
export function renderDialplan(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
  if (!tenant) return '';
  const exts = db.prepare('SELECT * FROM extensions WHERE tenant_id=? ORDER BY number').all(tenantId);
  const groups = db.prepare('SELECT * FROM ring_groups WHERE tenant_id=?').all(tenantId);
  const queues = db.prepare('SELECT * FROM queues WHERE tenant_id=?').all(tenantId);
  const ivrs = db.prepare('SELECT * FROM ivrs WHERE tenant_id=?').all(tenantId);
  const dids = db.prepare('SELECT * FROM dids WHERE tenant_id=?').all(tenantId);

  const L = [`[tenant-${tenant.id}]  ; ${tenant.name}`, `; generated ${new Date().toISOString()}`, ''];

  // First in the context, so nothing that follows can shadow it.
  L.push(...renderEmergency(tenant));

  // Every active device on the extension rings at once, so a desk phone and a
  // softphone behave as one person rather than two places to try.
  const devicesFor = db.prepare(
    `SELECT sip_username FROM devices
      WHERE extension_id = ? AND status = 'active' ORDER BY id`,
  );

  const recordingSettings = settingsFor(tenant.id);
  // Whether *anybody* on the account records, not whether this line does.
  //
  // On an internal call the policy that applies is the caller's, so the
  // extension being dialled cannot decide whether to consult it -- a line
  // that never records still has to run the gosub, because the person
  // ringing it may. The rec-<tenant> context is the single place that
  // decides, and it returns an empty REC_FILE when the answer is no.
  const anyRecording = exts.some((e) => policyFor(e, recordingSettings) !== 'off');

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

  for (const e of exts) {
    const targets = devicesFor.all(e.id).map((d) => `PJSIP/${d.sip_username}`);
    L.push(`exten => ${e.number},1,NoOp(${e.display_name})`);
    // Do-not-disturb: straight to the mailbox without ringing anything.
    if (e.dnd) L.push(` same => n,Goto(vm-${e.number},s,1)`);
    if (e.call_forward) L.push(` same => n,Dial(PJSIP/${e.call_forward}@outbound,30)`);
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
    if (targets.length) {
      if (anyRecording) {
        // A() announces to the party being called, who has not heard the
        // notice played to the caller. Read from the variable rather than
        // baked in, so a call the policy did not actually record is not
        // announced as though it had been.
        L.push(
          ' same => n,Set(DIALOPTS=tT${IF($["${REC_ANNOUNCE}"!=""]?A(${REC_ANNOUNCE}))})',
          ` same => n,Dial(${targets.join('&')},20,\${DIALOPTS})`,
        );
      } else {
        L.push(` same => n,Dial(${targets.join('&')},20,tT)`);
      }
    } else {
      // A line with no device cannot ring anywhere. Straight to voicemail is
      // the honest outcome; silence would look like a broken switch.
      L.push(` same => n,NoOp(no device registered for ${e.number})`);
    }
    // `u` is the unavailable greeting -- the phone rang and nobody picked
    // up, which is what "unavailable" means. A line with voicemail enabled
    // but no mailbox row would have sent the caller to a mailbox that does
    // not exist, so the mailbox is what is checked, not the flag.
    if (mailboxes.has(e.id)) {
      L.push(` same => n,VoiceMail(${mailboxes.get(e.id).mailbox}@tenant-${tenant.id},u)`);
    }
    L.push(' same => n,Hangup()', '');
  }

  for (const g of groups) {
    const members = JSON.parse(g.members || '[]')
      .map((m) => `PJSIP/${endpointId(tenant.slug, m)}`)
      .join('&');
    L.push(
      `exten => ${g.number},1,NoOp(Ring group ${g.name})`,
      ` same => n,Dial(${members},${g.ring_time})`,
      ` same => n,Goto(fallback-${g.id},s,1)`,
      '',
    );
  }

  for (const q of queues) {
    if (q.status !== 'active') {
      // A disabled queue still has to answer the number, or the caller hears
      // nothing at all. Straight to the overflow is the honest outcome.
      L.push(
        `exten => ${q.number},1,NoOp(Queue ${sanitize(q.name)} is disabled)`,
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
    // A recorded queue call has to be recorded here: it never traverses the
    // agent's extension block, so the per-extension policy cannot see it.
    if (q.record_calls) options.push('x');
    L.push(
      `exten => ${q.number},1,NoOp(Queue ${sanitize(q.name)})`,
      ' same => n,Answer()',
      ' same => n,Set(__CALL_DIRECTION=inbound)',
      // Which queue the call came through, so an agent's phone and the CDR
      // both say so rather than showing a bare caller id.
      ` same => n,Set(CHANNEL(musicclass)=${sanitize(q.music_class || 'default')})`,
      ` same => n,Set(__QUEUE_NAME=${sanitize(q.name)})`,
      // max_wait 0 means wait indefinitely; app_queue reads an empty timeout
      // that way, and passing a literal 0 would drop the caller at once.
      ` same => n,Queue(${tenant.slug}-${q.number},${options.join('')},,,${q.max_wait > 0 ? q.max_wait : ''})`,
      // Reached when the queue gives up: timed out, full, or nobody able to
      // take it. Without this the caller is hung up on without a word.
      ` same => n,NoOp(Queue ${sanitize(q.name)} did not answer -- QUEUESTATUS=\${QUEUESTATUS})`,
      ...queueOverflow(tenant, q),
      '',
    );
  }

  for (const ivr of ivrs) {
    L.push(`exten => ${ivr.number},1,NoOp(IVR ${ivr.name})`, ' same => n,Answer()', ` same => n,Background(${ivr.greeting})`, ` same => n,WaitExten(${ivr.timeout})`, '');
    for (const opt of JSON.parse(ivr.options || '[]')) {
      L.push(`exten => ${opt.digit},1,Goto(tenant-${tenant.id},${opt.dest_id},1)  ; ${opt.label || ''}`);
    }
    L.push('');
  }

  if (dids.length) {
    L.push(`; ---- inbound DID routing (from [from-pstn])`);
    for (const d of dids) {
      L.push(
        `exten => ${d.e164},1,NoOp(Inbound ${d.label || d.e164})`,
        ` same => n,Set(CHANNEL(language)=en)`,
        // Inherited by the channel (__) so the extension this lands on can
        // tell a call off the street from one desk phone ringing another.
        ' same => n,Set(__CALL_DIRECTION=inbound)',
        d.destination_type === 'unrouted'
          ? ' same => n,Playback(ss-noservice)'
          : d.destination_type === 'voicemail'
            ? // Straight to a mailbox: an out-of-hours line, or a number
              // taking messages with no handset behind it. destination_id is
              // the mailbox row, not an extension number.
              didVoicemail(tenant, d)
            : ` same => n,Goto(tenant-${tenant.id},${d.destination_id},1)`,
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
  // 933 and every internal number keep their own handling.
  //
  // Deliberately specific patterns rather than _X. -- a catch-all would
  // swallow mistyped extensions and send them to the carrier.
  const outboundPatterns = ['_NXXNXXXXXX', '_1NXXNXXXXXX', '_011.', '_+.'];
  L.push('; ---- outbound');
  for (const pattern of outboundPatterns) {
    L.push(
      `exten => ${pattern},1,NoOp(Outbound \${EXTEN} from \${CHANNEL(endpoint)})`,
      ' same => n,Set(__CALL_DIRECTION=outbound)',
      // Which line is dialling, so the recording policy is that extension's
      // and the row lands against the right person.
      ` same => n,Gosub(rec-${tenant.id},\${CALLERID(num)},1(outbound))`,
      ...startRecording(recordingSettings),
      ' same => n,Goto(outbound,${EXTEN},1)',
      '',
    );
  }

  // The location, recording and voicemail tables live in their own contexts,
  // after the tenant's own.
  L.push(...renderEmergencyLocations(tenant));
  L.push(...renderRecording(tenant));
  L.push(...renderVoicemail(tenant));
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------- factory ---

let driver;
export function asterisk() {
  if (!driver) {
    const kind = (process.env.ASTERISK_DRIVER || 'mock').toLowerCase();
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
