import { db } from '../db/index.js';
import { AmiClient } from './ami.js';
import { rateCall, defaultDeckFor } from './rating.js';
import { locationFor, isDispatchable, formatAddress, callerName } from './e911.js';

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
      db.prepare(
        `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                           disposition, duration, billsec, rate_millicents, cost_cents)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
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
    } catch (err) {
      console.error('[asterisk:mock] cdr write failed', err.message);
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
    db.prepare(
      `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                         disposition, duration, billsec, rate_millicents, cost_cents)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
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

  for (const e of exts) {
    const targets = devicesFor.all(e.id).map((d) => `PJSIP/${d.sip_username}`);
    L.push(`exten => ${e.number},1,NoOp(${e.display_name})`);
    if (e.dnd) L.push(` same => n,Goto(vm-${e.number},1)`);
    if (e.call_forward) L.push(` same => n,Dial(PJSIP/${e.call_forward}@outbound,30)`);
    if (targets.length) {
      L.push(` same => n,Dial(${targets.join('&')},20,tT)`);
    } else {
      // A line with no device cannot ring anywhere. Straight to voicemail is
      // the honest outcome; silence would look like a broken switch.
      L.push(` same => n,NoOp(no device registered for ${e.number})`);
    }
    if (e.voicemail_enabled) L.push(` same => n,VoiceMail(${e.number}@tenant-${tenant.id},u)`);
    L.push(' same => n,Hangup()', '');
  }

  for (const g of groups) {
    const members = JSON.parse(g.members || '[]')
      .map((m) => `PJSIP/${endpointId(tenant.slug, m)}`)
      .join('&');
    L.push(
      `exten => ${g.number},1,NoOp(Ring group ${g.name})`,
      ` same => n,Dial(${members},${g.ring_time})`,
      ` same => n,Goto(fallback-${g.id},1)`,
      '',
    );
  }

  for (const q of queues) {
    L.push(
      `exten => ${q.number},1,NoOp(Queue ${q.name})`,
      ' same => n,Answer()',
      ` same => n,Queue(${tenant.slug}-${q.number},t,,,${q.max_wait})`,
      ' same => n,Hangup()',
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
        d.destination_type === 'unrouted'
          ? ' same => n,Playback(ss-noservice)'
          : ` same => n,Goto(tenant-${tenant.id},${d.destination_id},1)`,
        ' same => n,Hangup()',
        '',
      );
    }
  }

  // The location table lives in its own context, after the tenant's own.
  L.push(...renderEmergencyLocations(tenant));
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
