import net from 'node:net';
import tls from 'node:tls';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { HttpError } from '../lib/http.js';
import { rebootEvent } from '../lib/reboot-event.js';
import { TEST_PHONE } from '../lib/ring-set.js';
import { isEncrypted, registrarHost, sdesTransport, sipPort, switchHasTls } from '../lib/sip.js';
import { askBeforeChanging, sameHandset } from '../lib/transport-stage.js';
import { asterisk, driverKind } from './asterisk.js';
import { configurationTouched } from './auto-apply.js';
import { justCalled911 } from './protected-calls.js';
import { renderForDevice } from './provisioning.js';
import { explainTls } from './sip-phone.js';
import { switchHosts } from './test-phones.js';

/**
 * Moving phones that sign in without encryption to an encrypted connection.
 *
 * Only when somebody asks, phone by phone, and only so that a phone can call at
 * every moment of it. lib/transport-stage.js says what makes that true; this
 * is the order it is done in:
 *
 *   waiting    chosen
 *   preparing  the switch takes the phone's calls either way. Its file is what
 *              it was. Nothing goes further until the switch itself says so
 *   sent       its file has both connections in it, and it was told to restart
 *   checking   it signed in on the encrypted one. It has both still, until it
 *              has made a call from it that the switch heard was encrypted: a
 *              phone can sign in and not be able to encrypt, and after this it
 *              would be refused every call, 911 with them
 *   moved      done. It keeps its old connection in reserve and the switch
 *              goes on taking it either way, so the day the encrypted one is
 *              closed to it, it is on its old one, and 911 goes out from it
 *   put_back   what it had before, because it was not on the encrypted one for
 *              ten minutes, at first or on any later day, because its template
 *              was changed to one that cannot hold two connections, or because
 *              somebody said so
 *
 * No step is taken on a guess. Every pass asks the switch how the phone stands,
 * and one that cannot ask decides nothing, so a portal or a switch that was
 * away for an hour picks up where it was. It is all in the one table.
 */

export const LIMITS = { at_once: 5, minutes: 10, hours: 24 };

const SYSTEM = { user: { id: null, email: 'moving phones to encryption', role: 'system' } };
const MINUTE = 60_000;
/** How long the switch must have been answering before a phone not being on it counts. */
const WATCHED = 3 * MINUTE;
/** A phone reads its file once a day; one that has not in two is not reading it. */
const READS_WITHIN = 48 * 60 * MINUTE;

const ENCRYPTED = 'transport-tls';
const at = (stamp) => (stamp ? Date.parse(`${stamp.replace(' ', 'T')}Z`) : NaN);

/* ----------------------------------------- whether anything can be moved -- */

/** Connects to the switch as a phone would, by the name phones use. */
const certificateFrom = (host, name) => new Promise((resolve, reject) => {
  const socket = tls.connect({ host, port: sipPort(ENCRYPTED), servername: name, minVersion: 'TLSv1.2' });
  const finish = (fn, value) => {
    clearTimeout(timer);
    socket.removeAllListeners();
    socket.on('error', () => {});
    socket.destroy();
    fn(value);
  };
  const timer = setTimeout(() => finish(reject, Object.assign(new Error('nothing answered'), { code: 'ETIMEDOUT' })), 4000);
  socket.on('error', (err) => finish(reject, err));
  socket.on('secureConnect', () => finish(resolve, socket.getPeerCertificate()));
});

/** Whether a phone would accept the switch's encrypted connection, and if not, why. */
export async function checkCertificate(now = Date.now()) {
  if (driverKind() !== 'ami') return { ok: false, reason: 'This portal is running with a simulated switch, so there is nothing to move a phone to.' };
  if (!switchHasTls()) {
    return { ok: false, reason: 'The switch has no encrypted (TLS) connection for phones yet. docs/deploy-centos10.md, section 7.9, says how to add one.' };
  }
  const { host: name, problem } = registrarHost();
  if (!name || problem) return { ok: false, reason: 'SIP_REGISTRAR_HOST has to be set to the name phones connect to.' };
  if (net.isIP(name)) return { ok: false, reason: `Phones are given the address ${name}. A certificate is for a name, so SIP_REGISTRAR_HOST has to be one.` };

  let last;
  for (const host of switchHosts()) {
    try {
      const days = Math.floor((Date.parse((await certificateFrom(host, name)).valid_to) - now) / 86_400_000);
      if (!(days >= 7)) return { ok: false, reason: `The switch’s certificate ends in ${Math.max(0, days)} days. Renew it and restart Asterisk first.` };
      return { ok: true, reason: '' };
    } catch (err) {
      const why = explainTls(err, name);
      if (why) return { ok: false, reason: `${why.text} ${why.advice}` };
      last = err;
    }
  }
  return { ok: false, reason: `Nothing answers on the switch’s encrypted port, ${sipPort(ENCRYPTED)} (${last?.code ?? 'no address to try'}).` };
}

let checked = null;
/** The same, asked at most once a minute. */
export async function certificateReady() {
  if (!checked || Date.now() - checked.at > MINUTE) checked = { at: Date.now(), result: checkCertificate() };
  return checked.result;
}

/* ------------------------------------------------------- which phones can -- */

const PHONES = `
  SELECT d.*, m.vendor AS make, m.model AS template, m.format,
         e.number AS extension, v.status AS move, v.open, v.note, v.step_at, v.asked_by, v.fetched_stage
    FROM devices d
    LEFT JOIN phone_models m    ON m.id = d.phone_model_id
    LEFT JOIN extensions e      ON e.id = d.extension_id
    LEFT JOIN transport_moves v ON v.device_id = d.id AND v.mac_address = d.mac_address
   WHERE d.kind NOT IN ('${TEST_PHONE}', 'mobile', 'webrtc')`;

/**
 * The models whose maker says, in its guide for administrators, that they have
 * a second server with a connection of its own and go to it by themselves. The
 * T7 and T8 desk phones are newer than the guides that say so.
 */
const DOCUMENTED = /^(?:SIP-)?(?:T[2345]\d|CP9[236]\d|W[6789]0B)/i;

const notSure = (phone) => `It is not certain that ${phone} would go back to its old connection by itself if the new one did not work, and it would then have no service, 911 included. Move it by hand, standing beside it.`;

/**
 * Why this phone cannot be moved from here, in words, or null. Everything that
 * can be told without asking the switch.
 */
export function whyNot(d, now = Date.now()) {
  if (d.status !== 'active') return 'It is not in service.';
  if (d.kind === 'softphone') return 'It is a program on a computer, not a phone this portal sets up. Change the connection in the program.';
  if (!['desk_phone', 'conference'].includes(d.kind)) return 'Only desk and conference phones are moved from here.';
  if (!d.phone_model_id || !d.mac_address) return 'This portal does not set it up: it has no template or no MAC address. Change its connection by hand.';
  if (!/^yealink$/i.test(d.make ?? '')) {
    return notSure(`a ${d.make || 'phone of this make'}`);
  }
  if (d.max_contacts !== 1) return 'More than one phone may sign in as it, so there is no telling them apart.';
  if (!d.provisioned_at || now - at(d.provisioned_at) > READS_WITHIN) return 'It has not fetched its settings from here in the last two days, so it would not get the new ones.';
  const [, model, version] = /Yealink\s+(\S+)\s+\d+\.(\d+)\./i.exec(d.provisioned_agent ?? '') ?? [];
  if (!model) return 'It has not said which model and firmware it is.';
  if (!DOCUMENTED.test(model)) return notSure(`a Yealink ${model}`);
  if (Number(version) < 81) return `Its firmware is too old (version ${version}; 81 or newer is needed). Update the phone first.`;
  const file = renderForDevice(d.id, { stage: 'both' });
  if (file.problems.length) {
    const plain = renderForDevice(d.id);
    return plain.problems[0] ?? 'Its template sets up the connection in a way of its own, so a second one cannot be added to it.';
  }
  return null;
}

/** The same, and whether it is signed in where it is expected to be. */
const whyNotNow = (d, driver) => {
  const why = whyNot(d);
  if (why) return why;
  const contact = driver.contacts?.get(d.sip_username);
  if (!contact?.registered || !contact.reachable) return 'It is not signed in now. Switch it on first.';
  return null;
};

const ON_ITS_WAY = ['waiting', 'preparing', 'sent', 'checking'];

/** What the page shows for one account. */
export async function overview(tenant) {
  const driver = asterisk();
  const ready = await certificateReady();
  const phones = db.prepare(`${PHONES} AND d.tenant_id = ? AND d.status IN ('active', 'emergency_only') ORDER BY e.number, d.id`).all(tenant.id);
  const listed = phones
    .filter((d) => !isEncrypted(d.transport) || (d.move && d.move !== 'put_back'))
    .map((d) => {
      const reason = ON_ITS_WAY.includes(d.move) || d.move === 'moved' ? null : whyNotNow(d, driver);
      return {
        device_id: d.id,
        label: d.label,
        extension: d.extension ?? '',
        phone: [d.make || d.vendor, /Yealink\s+(\S+)/i.exec(d.provisioned_agent ?? '')?.[1] ?? d.model].filter(Boolean).join(' '),
        status: d.move ?? '',
        note: d.note ?? '',
        since: d.step_at ?? null,
        asked_by: d.asked_by ?? '',
        // Has not yet read the file that puts it back.
        settling: Boolean(d.open) && d.fetched_stage === 'both',
        // Signed in nowhere after being told: somebody has to go and look. One
        // that was moved long ago and is off is a phone that is off.
        silent: Boolean(d.open) && d.move !== 'moved' && !driver.contacts?.get(d.sip_username)?.reachable,
        can_move: reason === null && (!d.move || d.move === 'put_back'),
        reason,
      };
    });
  return { ready, limits: LIMITS, encrypted: phones.filter((d) => isEncrypted(d.transport)).length, total: phones.length, phones: listed };
}

/* ------------------------------------------------- what somebody presses -- */

export async function startMoves(req, tenant, ids) {
  const ready = await certificateReady();
  if (!ready.ok) throw new HttpError(409, ready.reason);
  const driver = asterisk();
  const wanted = ids.map((id) => {
    const d = db.prepare(`${PHONES} AND d.id = ? AND d.tenant_id = ?`).get(id, tenant.id);
    if (!d) throw new HttpError(404, 'No such phone on this account');
    if (ON_ITS_WAY.includes(d.move)) throw new HttpError(409, `${d.label} is being moved already.`);
    if (sdesTransport(d.transport)) throw new HttpError(409, `${d.label} is on an encrypted connection already.`);
    const why = whyNotNow(d, driver);
    if (why) throw new HttpError(409, `${d.label} cannot be moved. ${why}`);
    return d;
  });
  // `open` and what it last read stay as they were on a phone tried before.
  const put = db.prepare(
    `INSERT INTO transport_moves (device_id, tenant_id, phone_model_id, mac_address, from_transport, asked_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (device_id) DO UPDATE SET phone_model_id = excluded.phone_model_id, mac_address = excluded.mac_address,
       from_transport = excluded.from_transport, asked_by = excluded.asked_by, status = 'waiting', note = '', call_encrypted = NULL,
       asked_at = datetime('now'), step_at = datetime('now')`,
  );
  db.transaction(() => { for (const d of wanted) put.run(d.id, tenant.id, d.phone_model_id, d.mac_address, d.transport, req.user.email); })();
  audit(req, { action: 'device.encryption_move_started', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { phones: wanted.map((d) => d.label) } });
  sweepSoon();
  return wanted.length;
}

/** Nothing more is started. A phone already told goes on: it has both connections either way. */
export function stopMoves(req, tenant) {
  const rows = db.prepare(`SELECT * FROM transport_moves WHERE tenant_id = ? AND status IN ('waiting', 'preparing')`).all(tenant.id);
  for (const row of rows) takeOff(row, 'Stopped before it was told.');
  audit(req, { action: 'device.encryption_move_stopped', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { not_started: rows.length } });
  configurationTouched();
  return rows.length;
}

export function putBack(req, tenant, deviceId) {
  const row = db.prepare('SELECT * FROM transport_moves WHERE device_id = ? AND tenant_id = ?').get(deviceId, tenant.id);
  if (!row) throw new HttpError(404, 'That phone is not being moved');
  if (row.status === 'put_back') throw new HttpError(409, 'This phone has its old setting already.');
  if (['waiting', 'preparing'].includes(row.status)) takeOff(row, 'Stopped before it was told.');
  else goBack(row, `Put back by ${req.user.email}.`, req);
  configurationTouched();
}

/** A change to the phone itself while it is being moved, refused in words. */
export function assertNotMoving(device, body) {
  const row = db.prepare('SELECT * FROM transport_moves WHERE device_id = ?').get(device.id);
  if (!row) return;
  const changed = ['transport', 'phone_model_id', 'mac_address', 'max_contacts'].some((k) => body[k] !== undefined && (body[k] ?? null) !== (device[k] ?? null));
  if (changed && ['preparing', 'sent', 'checking'].includes(row.status)) {
    throw new HttpError(409, 'This phone is being moved to an encrypted connection. Put it back first, under Phone provisioning.');
  }
}

/** Its connection was changed by hand after a move: that is what it goes back to now. */
export function changedByHand(device, transport) {
  db.prepare(`UPDATE transport_moves SET from_transport = CASE WHEN ? THEN from_transport ELSE ? END, status = 'put_back', note = 'Its connection was changed by hand.', step_at = datetime('now')
               WHERE device_id = ? AND status IN ('moved', 'put_back')`).run(sdesTransport(transport) ? 1 : 0, transport, device.id);
}

/* ------------------------------------------------------------- the steps -- */

const setTransport = (row, transport) => db.prepare('UPDATE devices SET transport = ? WHERE id = ?').run(transport, row.device_id);

function step(row, status, { note = '', open = row.open, on_tls = row.on_tls } = {}) {
  Object.assign(row, { status, note, open, on_tls });
  db.prepare("UPDATE transport_moves SET status = ?, note = ?, open = ?, on_tls = ?, step_at = datetime('now') WHERE device_id = ?").run(status, note, open, on_tls, row.device_id);
}

const record = (row, action, detail = {}, by = SYSTEM) =>
  audit(by, { action, entity: 'device', entityId: row.device_id, tenantId: row.tenant_id, detail });

/**
 * Off the list before it was told anything. A phone tried before keeps its row,
 * because its file goes on needing the second server put back to match.
 */
function takeOff(row, note) {
  if (row.fetched_stage) step(row, 'put_back', { note, open: row.fetched_stage === 'both' ? 1 : 0 });
  else db.prepare('DELETE FROM transport_moves WHERE device_id = ?').run(row.device_id);
}

/** Its old setting again. The switch goes on taking it either way until it has read that. */
function goBack(row, note, by) {
  setTransport(row, row.from_transport);
  step(row, 'put_back', { note });
  record(row, 'device.encryption_put_back', { why: note }, by);
}

/** Whether a phone must not be told anything now, nor given other settings. */
const held = (device, driver = asterisk()) => Boolean(driver.onThePhone?.(device.sip_username)) || justCalled911(device.tenant_id);
askBeforeChanging((device) => held(device));

const TOLD = ['sent', 'checking', 'moved'];
const NO_ROOM = 'Its template was changed to one that cannot hold two connections.';
const noRoom = (row) => renderForDevice(row.device_id, { stage: 'both' }).no_room === true;
/** The template each phone was last found to have room in, so that hundreds of files are not built at every pass. */
const roomIn = new Map();

/** How many phones a template, as it stands now, takes back to their old connection. */
export const takenBackBy = (modelId) => db
  .prepare(`SELECT v.*, d.mac_address = v.mac_address AS same_handset FROM transport_moves v JOIN devices d ON d.id = v.device_id WHERE d.phone_model_id = ? AND v.status IN ('${TOLD.join("', '")}')`)
  .all(modelId)
  .filter((row) => row.same_handset && noRoom(row)).length;

/** When this process first got an answer about each phone, without a gap since. */
const watched = new Map();

/** One phone that has been started, or moved, or has not yet read that it was put back. */
async function tend(row, { driver, now, ready }) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(row.device_id);
  if (!sameHandset(row, device)) {
    // Another phone stands there now, with the ordinary file for its device.
    db.prepare('DELETE FROM transport_moves WHERE device_id = ?').run(row.device_id);
    return configurationTouched();
  }

  let seen;
  try {
    seen = await driver.phoneConnections(device.sip_username);
  } catch {
    watched.delete(row.device_id);
    return undefined;
  }
  if (!watched.has(row.device_id)) watched.set(row.device_id, now);
  // Answered in the meantime by a person pressing something.
  const current = db.prepare('SELECT * FROM transport_moves WHERE device_id = ?').get(row.device_id);
  if (!current || current.status !== row.status) return undefined;
  Object.assign(row, current);

  // One that does not answer is not there, unless it is on the other kind of
  // connection from the one the switch has for it: then the switch is asking
  // where the phone no longer is, and will until it has been told.
  const contacts = (seen?.contacts ?? []).filter((c) => c.answers || c.encrypted !== (seen.transport === ENCRYPTED));
  const on = contacts.length ? Number(contacts.some((c) => c.encrypted)) : null;
  if (row.open && on !== null && on !== row.on_tls) {
    // First, and whatever else is going on: until the switch has this, calls
    // to the phone are sent where it no longer is.
    db.prepare('UPDATE transport_moves SET on_tls = ? WHERE device_id = ?').run(on, row.device_id);
    row.on_tls = on;
    configurationTouched();
    sweepSoon(3000);
  } else if (row.open && seen?.contacts.some((c) => !c.known)) {
    await driver.askIfThere?.(device.sip_username);
  }
  const late = now - at(row.step_at) > LIMITS.minutes * MINUTE;

  if (row.status === 'preparing') {
    if (seen?.either_way && seen.transport === row.from_transport && on === 0 && contacts.length === 1 && seen.idle && ready.ok && !held(device, driver)) {
      return tell(row, device, driver);
    }
    if (late) {
      step(row, 'waiting', { open: row.fetched_stage === 'both' ? 1 : 0, note: seen?.either_way ? 'Waiting for a moment to tell it.' : 'The switch has not taken its new settings yet.' });
      configurationTouched();
    }
    return undefined;
  }

  if (row.status === 'sent') {
    if (on === 1) {
      setTransport(row, ENCRYPTED);
      step(row, 'checking', { note: 'Make a call from it, to its voicemail for example, to finish.' });
      record(row, 'device.encryption_signed_in');
      return configurationTouched();
    }
    if (late && now - watched.get(row.device_id) > WATCHED) {
      goBack(row, on === null
        ? 'It has not signed in since it was told to restart. Check that it has power and network. When it is back it will use its old connection.'
        : row.fetched_stage === 'both'
          ? 'It could not sign in over the encrypted connection, and went back to its old one by itself. The usual reasons are a firewall that blocks port '
            + `${sipPort(ENCRYPTED)} and firmware that does not know the switch’s certificate authority.`
          : 'It did not fetch its new settings, so nothing about it has changed.');
      // What stopped this one may stop the others: the same office, the same firewall.
      const rest = db.prepare(`SELECT * FROM transport_moves WHERE tenant_id = ? AND status IN ('waiting', 'preparing')`).all(row.tenant_id);
      for (const other of rest) takeOff(other, 'Not started, because another phone on the account could not be moved.');
      return configurationTouched();
    }
    return undefined;
  }

  if (['checking', 'moved'].includes(row.status) && on === 0) {
    // Whenever it happens. The ten minutes start again, so it is put back if it
    // stays there.
    setTransport(row, row.from_transport);
    step(row, 'sent', { note: 'It lost the encrypted connection and is on its old one. It is trying again.' });
    return configurationTouched();
  }
  if (row.status === 'moved') return undefined;

  if (row.status === 'checking') {
    if (row.call_encrypted === 1) {
      step(row, 'moved');
      record(row, 'device.encryption_moved');
      return configurationTouched();
    }
    return undefined;
  }

  // Put back. Closed once it has read the file that says so, is where that file
  // puts it, and has answered the switch there: nothing asks it again before
  // the switch's own once a minute, and until it has answered it does not ring.
  if (row.fetched_stage !== 'both' && on === Number(sdesTransport(device.transport)) && contacts.some((c) => c.known)) {
    db.prepare('UPDATE transport_moves SET open = 0 WHERE device_id = ?').run(row.device_id);
    watched.delete(row.device_id);
    configurationTouched();
  }
  return undefined;
}

async function tell(row, device, driver) {
  // The file first. A phone told to restart reads it within seconds.
  step(row, 'sent');
  const event = rebootEvent('Yealink');
  const result = await driver.notifyEndpoint(device.sip_username, event).catch((err) => ({ success: false, message: err.message }));
  record(row, 'provisioning.reboot_sent', { event, success: Boolean(result.success), message: result.message, reason: 'moving to an encrypted connection' });
  if (result.success) return;
  const now = db.prepare('SELECT * FROM transport_moves WHERE device_id = ?').get(row.device_id);
  if (now?.status !== 'sent' || (now.fetched_stage === 'both' && at(now.fetched_at) >= at(now.step_at))) return;
  goBack(now, `It could not be told to restart: ${result.message}`);
  configurationTouched();
}

/** Those next in line, as far as the limits allow. */
function startNext({ driver, now }) {
  const waiting = db.prepare(`SELECT * FROM transport_moves WHERE status = 'waiting' ORDER BY asked_at, device_id`).all();
  const busy = () => db.prepare(`SELECT count(*) AS n FROM transport_moves WHERE status IN ('preparing', 'sent')`).get().n;
  let started = 0;
  for (const row of waiting) {
    if (now - at(row.asked_at) > LIMITS.hours * 60 * MINUTE) {
      takeOff(row, 'Its turn did not come within a day.');
      started += 1;
      continue;
    }
    if (busy() >= LIMITS.at_once) break;
    const d = db.prepare(`${PHONES} AND d.id = ?`).get(row.device_id);
    if (!d || !sameHandset(row, d) || row.phone_model_id !== d.phone_model_id || whyNot(d, now) || d.transport !== row.from_transport) {
      takeOff(row, 'It changed while it was waiting. Look at it and start it again.');
      started += 1;
      continue;
    }
    // One of each model goes all the way, call included, before the rest: what
    // is wrong with one is wrong with all of them.
    const others = db.prepare(`SELECT status, count(*) AS n FROM transport_moves WHERE tenant_id = ? AND phone_model_id = ? AND status IN ('preparing', 'sent', 'checking', 'moved') GROUP BY status`).all(row.tenant_id, row.phone_model_id);
    if (others.length && !others.some((o) => o.status === 'moved')) continue;
    // It had a turn and nothing came of it. The next in line has one first.
    if (row.note && now - at(row.step_at) < LIMITS.minutes * MINUTE) continue;
    if (whyNotNow(d, driver) || held(d, driver)) continue;
    step(row, 'preparing', { open: 1, on_tls: row.open ? row.on_tls : 0 });
    started += 1;
  }
  if (started) configurationTouched();
}

let running = null;
let again = false;

/** One look at every phone on its way. Nothing at all while there are none. */
export async function sweepMoves(options = {}) {
  if (running) {
    again = true;
    return running;
  }
  running = pass(options).finally(() => { running = null; });
  await running;
  if (again) {
    again = false;
    sweepSoon();
  }
  return undefined;
}

/**
 * Moved, and by the switch's last word still answering on the encrypted
 * connection. That is every phone moved so far, for good, so they are not each
 * asked about every time.
 */
function settled(row, driver) {
  const contact = driver.contacts?.get(row.sip_username);
  return row.status === 'moved' && row.on_tls === 1 && Boolean(row.same_handset) && Boolean(contact?.reachable) && /;transport=tls\b/i.test(contact.uri ?? '');
}

async function pass({ driver = asterisk(), now = Date.now(), ready } = {}) {
  const rows = db.prepare(`SELECT v.*, d.sip_username, d.mac_address = v.mac_address AS same_handset, t.provisioning_token || m.template AS template FROM transport_moves v JOIN devices d ON d.id = v.device_id JOIN tenants t ON t.id = d.tenant_id LEFT JOIN phone_models m ON m.id = d.phone_model_id WHERE v.status IN ('waiting', 'preparing', 'sent', 'checking') OR v.open = 1`).all();
  if (!rows.length || !driver.phoneConnections) return;
  listen(driver);
  if (driver.connected === false) {
    watched.clear();
    return;
  }
  for (const row of rows) {
    if (!row.same_handset || ['waiting', 'put_back'].includes(row.status) || roomIn.get(row.device_id) === row.template) continue;
    if (noRoom(row)) {
      // The file it gets is that of its old connection already.
      if (row.status === 'preparing') takeOff(row, NO_ROOM);
      else goBack(row, NO_ROOM);
      configurationTouched();
    } else roomIn.set(row.device_id, row.template);
  }
  const certificate = ready ?? (rows.some((r) => ['waiting', 'preparing'].includes(r.status)) ? await certificateReady() : { ok: false });
  for (const row of rows) if (row.status !== 'waiting' && !settled(row, driver)) await tend(row, { driver, now, ready: certificate });
  if (certificate.ok) startNext({ driver, now });
}

/** What the switch says between passes: a phone signing in, and a call it made being answered. */
function listen(driver) {
  if (driver.onSignIn) return;
  const status = (endpoint) => db.prepare('SELECT v.device_id, v.status, v.open FROM transport_moves v JOIN devices d ON d.id = v.device_id WHERE d.sip_username = ?').get(endpoint);
  driver.onSignIn = (endpoint) => { if (status(endpoint)?.open) sweepSoon(); };
  driver.onAnswered = async (endpoint, channel) => {
    const row = status(endpoint);
    if (row?.status !== 'checking') return;
    const encrypted = await driver.soundEncrypted(channel);
    if (encrypted === null) return;
    db.prepare(`UPDATE transport_moves SET call_encrypted = ?, note = ? WHERE device_id = ? AND status = 'checking'`)
      .run(encrypted ? 1 : 0, encrypted ? '' : 'It signed in over the encrypted connection, but the sound of its last call was not encrypted. Put it back, or look at the phone.', row.device_id);
    sweepSoon();
  };
}

let soon = null;
let sweep = () => sweepMoves();
/** The sweep to use between the timer's, so that only the server in charge runs it. */
export const sweepWith = (fn) => { sweep = fn; };
export function sweepSoon(ms = 400) {
  clearTimeout(soon);
  soon = setTimeout(() => Promise.resolve(sweep()).catch((err) => console.error(`[encryption] ${err.message}`)), ms);
  soon.unref?.();
}
