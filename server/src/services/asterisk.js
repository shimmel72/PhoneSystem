import { db } from '../db/index.js';
import { AmiClient } from './ami.js';
import { rateCall, defaultDeckFor } from './rating.js';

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

  async listRegistrations(tenantIds = null) {
    const filter = tenantIds?.length
      ? `WHERE e.tenant_id IN (${tenantIds.map(() => '?').join(',')})`
      : '';
    const rows = db
      .prepare(
        `SELECT e.id, e.tenant_id, e.number, e.display_name, e.status, t.slug
           FROM extensions e JOIN tenants t ON t.id = e.tenant_id ${filter}`,
      )
      .all(...(tenantIds ?? []));
    return rows.map((r) => {
      // Deterministic per-extension so the view doesn't flicker each poll.
      const online = r.status === 'active' && (r.id * 7919) % 10 < 8;
      return {
        endpoint: endpointId(r.slug, r.number),
        tenant_id: r.tenant_id,
        extension: r.number,
        display_name: r.display_name,
        state: online ? 'Reachable' : 'Unreachable',
        contact: online ? `sip:${r.number}@${192 + (r.id % 60)}.0.2.${10 + (r.id % 200)}:5060` : '',
        latency_ms: online ? 8 + ((r.id * 13) % 60) : null,
        user_agent: online ? ['Yealink T54W', 'Polycom VVX 450', 'Zoiper', 'Grandstream GXP2170'][r.id % 4] : '',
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

/** Renders the pjsip.conf fragment for a tenant (static-file deployments). */
export function renderPjsipConf(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
  if (!tenant) return '';
  const exts = db.prepare('SELECT * FROM extensions WHERE tenant_id=? ORDER BY number').all(tenantId);
  const out = [
    `; ---- ${tenant.name} (${tenant.slug}) -- generated by PhoneSystem portal`,
    `; ${new Date().toISOString()}`,
    '',
  ];
  for (const e of exts) {
    const id = endpointId(tenant.slug, e.number);
    out.push(
      `[${id}]`,
      'type=endpoint',
      `context=tenant-${tenant.id}`,
      `disallow=all`,
      `allow=${e.codecs}`,
      `auth=${id}`,
      `aors=${id}`,
      `callerid=${e.display_name} <${e.number}>`,
      `transport=${e.transport}`,
      'force_rport=yes',
      'rewrite_contact=yes',
      'rtp_symmetric=yes',
      e.call_recording !== 'off' ? `set_var=RECORD=${e.call_recording}` : '',
      '',
      `[${id}]`,
      'type=auth',
      'auth_type=userpass',
      `username=${e.sip_username}`,
      `password=${e.sip_password}`,
      '',
      `[${id}]`,
      'type=aor',
      `max_contacts=${e.max_contacts}`,
      'remove_existing=yes',
      'qualify_frequency=60',
      '',
    );
  }
  return out.filter((l) => l !== '').join('\n') + '\n';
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

  for (const e of exts) {
    const target = endpointId(tenant.slug, e.number);
    L.push(`exten => ${e.number},1,NoOp(${e.display_name})`);
    if (e.dnd) L.push(` same => n,Goto(vm-${e.number},1)`);
    if (e.call_forward) L.push(` same => n,Dial(PJSIP/${e.call_forward}@outbound,30)`);
    L.push(` same => n,Dial(PJSIP/${target},20,tT)`);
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
