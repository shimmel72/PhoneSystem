import net from 'node:net';
import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { FORWARD_FIELDS } from '../lib/forwarding.js';
import { HttpError } from '../lib/http.js';
import { MADE_UP_MAC } from '../lib/mac.js';
import { holderOf } from '../lib/numbering.js';
import { effective, readPhoneFile } from '../lib/phone-file-readers.js';
import { TEST_PHONE, isTestPhone } from '../lib/ring-set.js';
import { randomText, sipSecret, webSecret } from '../lib/slug.js';
import { encrypt } from '../lib/secrets.js';
import { deviceCodecs, registrarHost, sipPort, switchKnowsEndpoint } from '../lib/sip.js';
import { formatMessage, token } from '../lib/sip-message.js';
import { asterisk, driverKind } from './asterisk.js';
import { configurationTouched } from './auto-apply.js';
import { ensureDeviceCredentials } from './device-redirect.js';
import { deviceVariables } from './provisioning.js';
import { SipPhone } from './sip-phone.js';
import { SAMPLE_MAC, findVirtualPhone, rehearseDevice } from './virtual-phone.js';

/**
 * Virtual phones that are really plugged in.
 *
 * services/virtual-phone.js reads a phone's file and says what the phone would
 * be. This takes the next step: it registers with the switch as that phone,
 * rings, answers and passes sound (services/sip-phone.js), so a make, a model
 * and a template can be tried on a live account with no phone on the desk.
 *
 * It runs beside real customers' phones, so most of what is here is what it
 * may not do:
 *
 *   It never takes a real phone's place. The usual way in is a *test phone*:
 *   a device row of its own (devices.kind 'test_phone'), with its own account
 *   on the switch, made for this and removed after a few hours. Trying a real
 *   device is allowed only while nobody is registered on it, which is asked of
 *   the switch before anything is sent and again for as long as it runs.
 *
 *   It only ever talks to this deployment's own switch. What the phone's file
 *   says is compared with that, and a difference is reported, not followed.
 *
 *   It registers only as the device it was started for, whatever the file says.
 *
 *   It calls nobody but an extension on its own account or that account's
 *   voicemail: see allowedCall. The list is of what is allowed, so a number
 *   nobody thought of is refused.
 *
 *   It stops by itself. Nothing about a running phone is stored, so a restart
 *   leaves none, and registrations are short enough to be gone in two minutes
 *   if the portal dies without saying goodbye.
 */

export const TEST_PHONE_HOURS = 4;
export const LIVE_LIMITS = { test_phones: 5, account: 3, platform: 10, minutes: 10, max_minutes: 30 };

/** Said beside LIMITS (services/virtual-phone.js) wherever the live half is shown. */
export const LIVE_LIMIT =
  'It runs on this server, beside the switch, so it cannot show a problem with an office’s internet, firewall or router.';

const SYSTEM = { user: { id: null, email: 'test phones', role: 'system' } };

/* ------------------------------------------------------- the device row -- */

/** Fields safe to send to the page, for one test phone. */
const PUBLIC = `SELECT d.id, d.tenant_id, d.label, d.kind, d.vendor, d.model, d.transport, d.virtual_phone, d.virtual_until,
                       d.created_at, d.phone_model_id, d.extension_id, e.number AS extension_number, e.display_name AS extension_name,
                       m.vendor || ' ' || m.model AS template_name
                  FROM devices d
                  LEFT JOIN extensions e ON e.id = d.extension_id
                  LEFT JOIN phone_models m ON m.id = d.phone_model_id`;

export const testPhones = (tenantId) =>
  db.prepare(`${PUBLIC} WHERE d.tenant_id = ? AND d.kind = '${TEST_PHONE}' ORDER BY d.id`).all(Number(tenantId));

const testPhone = (id) => db.prepare(`${PUBLIC} WHERE d.id = ? AND d.kind = '${TEST_PHONE}'`).get(Number(id));

const madeUpMac = () => {
  for (;;) {
    const mac = MADE_UP_MAC + randomBytes(3).toString('hex');
    if (mac !== SAMPLE_MAC && !db.prepare('SELECT 1 FROM devices WHERE mac_address = ?').get(mac)) return mac;
  }
};

/**
 * Makes a test phone on an account. The caller has checked who is asking, and
 * that the line and the template are this account's.
 */
export function createTestPhone({ tenant, phone, templateId, line, transport, sipUsername }) {
  const held = db.prepare(`SELECT count(*) AS n FROM devices WHERE tenant_id = ? AND kind = '${TEST_PHONE}'`).get(tenant.id).n;
  if (held >= LIVE_LIMITS.test_phones) {
    throw new HttpError(409, `This account has ${held} test phones already, which is as many as it can have. Remove one first.`);
  }
  const until = new Date(Date.now() + TEST_PHONE_HOURS * 3_600_000).toISOString();
  const info = db
    .prepare(
      `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, vendor, model, phone_model_id, mac_address,
                            sip_username, sip_password, web_password, transport, codecs, max_contacts, status,
                            virtual_phone, virtual_until)
       VALUES (?, NULL, ?, ?, '${TEST_PHONE}', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
    )
    .run(
      tenant.id, line.id, `Test phone: ${phone.vendor} ${phone.name} on ${line.number}`, phone.vendor, phone.name, templateId, madeUpMac(),
      sipUsername, encrypt(sipSecret()), encrypt(webSecret()), transport, deviceCodecs(), phone.id, until,
    );
  // The password its file is fetched with, which a phone in service has.
  ensureDeviceCredentials(db.prepare('SELECT * FROM devices WHERE id = ?').get(info.lastInsertRowid));
  return testPhone(info.lastInsertRowid);
}

/** Unplugs a test phone and takes it off the account. */
export async function removeTestPhone(device, { by = SYSTEM, why = 'removed' } = {}) {
  const running = sessionOn(device.id);
  if (running) await stopSession(running, 'The test phone was removed.', by);
  const gone = db.prepare(`DELETE FROM devices WHERE id = ? AND kind = '${TEST_PHONE}'`).run(device.id).changes;
  if (gone) audit(by, { action: 'test_phone.removed', entity: 'device', entityId: device.id, tenantId: device.tenant_id, detail: { label: device.label, why } });
  return gone > 0;
}

/** Test phones past their time, or whose line has gone. Returns how many went. */
export async function sweepTestPhones(now = new Date()) {
  const due = db
    .prepare(`SELECT * FROM devices WHERE kind = '${TEST_PHONE}' AND (extension_id IS NULL OR virtual_until IS NULL OR virtual_until <= ?)`)
    .all(now.toISOString());
  let gone = 0;
  for (const device of due) if (await removeTestPhone(device, { why: device.extension_id ? 'its time was up' : 'its line was removed' })) gone += 1;
  // Off the switch too, now rather than at the next minute's sync.
  if (gone) configurationTouched();
  return gone;
}

/* ------------------------------------------------------- who it may call -- */

const NEVER = new Set(['911', '933', '988', '711', '112', '999', '000']);

/** Why a call to this line could leave the building, or ''. */
function leadsOutside(tenantId, number, seen = new Set()) {
  if (seen.has(number)) return '';
  seen.add(number);
  const line = db.prepare('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?').get(Number(tenantId), number);
  if (!line) return `${number} is not an extension.`;
  if (line.assigned_type !== 'user') return `${number} sends its calls somewhere else instead of ringing a phone.`;
  for (const field of ['call_forward', ...FORWARD_FIELDS]) {
    const to = String(line[field] ?? '').trim();
    if (!to) continue;
    // Only another extension can be followed to its end from here. A group, a
    // queue or a menu can lead anywhere, so it counts as outside.
    if (!/^\d{2,6}$/.test(to) || holderOf(tenantId, to)?.table !== 'extensions') return `${number} forwards its calls on, to somewhere that may be outside.`;
    const why = leadsOutside(tenantId, to, seen);
    if (why) return `${number} forwards to ${to}. ${why}`;
  }
  return '';
}

/**
 * The number a virtual phone may dial, or an error saying why not.
 *
 * A list of what is allowed and not of what is forbidden: an extension on the
 * phone's own account that rings phones and forwards nowhere outside, or *97,
 * the line's own voicemail. Asked before a single packet is sent.
 */
export function allowedCall(device, typed) {
  const number = String(typed ?? '').trim();
  const digits = number.replace(/\D/g, '');
  if (NEVER.has(digits) || /^[2-9]11$/.test(digits) || /^[019]*(911|933|988)$/.test(digits)) {
    throw new HttpError(422, `A virtual phone never calls emergency or three-digit service numbers, so ${number} was not dialled. To test 911 from a phone, dial 933 on the real one.`);
  }
  if (number === '*97') return number;
  if (!/^\d{2,6}$/.test(number)) {
    throw new HttpError(422, 'A virtual phone only calls an extension on this account, or *97 for voicemail. It never calls outside numbers.');
  }
  const own = device.extension_id ? db.prepare('SELECT number FROM extensions WHERE id = ?').get(device.extension_id)?.number : null;
  if (number === String(own)) throw new HttpError(422, `${number} is this phone’s own line. Call another extension.`);
  const holder = holderOf(device.tenant_id, number);
  if (holder?.table !== 'extensions') {
    throw new HttpError(422, holder
      ? `${number} is ${holder.description}. A virtual phone only calls an extension, because the others can lead outside.`
      : `${number} is not an extension on this account.`);
  }
  const line = db.prepare('SELECT status, kind FROM extensions WHERE id = ?').get(holder.id);
  if (line.status !== 'active') throw new HttpError(422, `${number} is out of service.`);
  if (!['user', 'virtual'].includes(line.kind)) throw new HttpError(422, `${number} is not a line for talking on.`);
  const outside = leadsOutside(device.tenant_id, number);
  if (outside) throw new HttpError(422, `${outside} A virtual phone never makes a call that could leave the account.`);
  return number;
}

/* --------------------------------------------------- pages and intercom -- */

/**
 * What a phone does with a call that asks to be answered by itself: the
 * headers of a page (renderPageHeaders in services/asterisk.js) against what
 * its file says about them, by its maker's rules where those were found.
 *
 * `null` for an ordinary call. `known: false` where the maker's documents at
 * hand do not say.
 */
export function pageRule(phone, files) {
  const configs = files.filter((f) => f.kind === 'config');
  const settings = new Map(configs.flatMap((f) => [...effective(readPhoneFile(phone.dialect, f.text, { model: phone }))]));
  const get = (name) => settings.get(name)?.value;
  return (headersNamed) => {
    const alert = headersNamed('alert-info').map((v) => v.replace(/^<|>$/g, '').trim());
    const callInfo = headersNamed('call-info').some((v) => /answer-after\s*=\s*0/i.test(v));
    if (!callInfo && !alert.some((v) => /answer|intercom/i.test(v))) return null;

    if (phone.dialect === 'yealink') {
      return get('features.intercom.allow') === '0'
        ? { answer: false, known: true, why: 'This is a page, and the phone’s file turns answering pages off, so it only rings.' }
        : { answer: true, known: true, why: 'This is a page. The phone answers it by itself.' };
    }
    if (phone.dialect === 'polycom') {
      const n = [...settings.keys()].map((k) => /^voIpProt\.SIP\.alertInfo\.(\d+)\.value$/.exec(k)?.[1]).find((i) => i && alert.includes(get(`voIpProt.SIP.alertInfo.${i}.value`)));
      return /^(ringAutoAnswer|autoAnswer|answerMute|ringAnswerMute)$/i.test(get(`voIpProt.SIP.alertInfo.${n}.class`) ?? '')
        ? { answer: true, known: true, why: 'This is a page. The phone’s file says to answer it, so it does.' }
        : { answer: false, known: true, why: 'This is a page, and nothing in the phone’s file says to answer one, so it only rings.' };
    }
    if (phone.dialect === 'cisco') {
      const set = [...settings].find(([name]) => /^Auto_Answer_Page/i.test(name))?.[1].value;
      return /^no$/i.test(set ?? '')
        ? { answer: false, known: true, why: 'This is a page, and the phone’s file turns answering pages off, so it only rings.' }
        : { answer: true, known: true, why: 'This is a page. The phone answers it by itself, which is how it comes.' };
    }
    const off = get('Enable_Intercom') ?? [...settings].find(([name]) => /Enable_?Intercom$/i.test(name))?.[1].value;
    return off === '0'
      ? { answer: false, known: false, why: 'This is a page, and the phone’s file turns intercom off, so it probably only rings. Its maker’s documents at hand do not say.' }
      : { answer: true, known: false, why: 'This is a page. It is answered here, but the maker’s documents at hand do not say the phone would. Try one real phone.' };
  };
}

/* ------------------------------------------------------ this deployment -- */

/** Whether there is a switch to plug in to, and if not, why. */
export function liveReady() {
  if (process.env.VIRTUAL_PHONE_SWITCH || driverKind() === 'ami') return { ok: true, reason: '' };
  return { ok: false, reason: 'This portal is running with a simulated switch, so there is nothing to register with. The phone’s file is still read and checked.' };
}

const LOOPBACK = /^(localhost|127\.|::1$|\[::1\]$)/i;

/**
 * Where the switch is from here, best first. Beside the portal, on almost every
 * install, and asked for at 127.0.0.1 so that nothing depends on the machine
 * being able to reach itself by its public name. Never from a phone's file.
 */
function switchHosts() {
  const set = String(process.env.VIRTUAL_PHONE_SWITCH ?? '').trim();
  if (set) return [set];
  const registrar = registrarHost().host;
  return [...new Set([LOOPBACK.test(process.env.AMI_HOST || '127.0.0.1') ? '127.0.0.1' : '', registrar].filter(Boolean))];
}

/** Whether anything answers SIP there. An OPTIONS over UDP; a connection for the others. */
const answers = (host, port, transport) => new Promise((resolve) => {
  const socket = transport === 'udp' ? dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4') : net.connect({ host, port });
  const finish = (yes) => {
    clearTimeout(timer);
    socket.removeAllListeners();
    socket.on('error', () => {});
    if (transport === 'udp') socket.close();
    else socket.destroy();
    resolve(yes);
  };
  const timer = setTimeout(() => finish(false), 1500);
  socket.on('error', () => finish(false));
  if (transport !== 'udp') {
    socket.on('connect', () => finish(true));
    return;
  }
  socket.on('message', () => finish(true));
  socket.connect(port, host, (err) => {
    if (err) return finish(false);
    const at = socket.address();
    return socket.send(formatMessage(`OPTIONS sip:${host}:${port} SIP/2.0`, [
      ['Via', `SIP/2.0/UDP ${at.address}:${at.port};branch=z9hG4bK${token()};rport`], ['Max-Forwards', '1'],
      ['From', `<sip:ping@${at.address}>;tag=${token(4)}`], ['To', `<sip:${host}>`], ['Call-ID', token()], ['CSeq', '1 OPTIONS'],
      ['Contact', `<sip:ping@${at.address}:${at.port}>`],
    ]), () => {});
  });
});

/* ------------------------------------------------------------- sessions -- */

const sessions = new Map();
const KEEP_ENDED_MS = 15 * 60_000;

const running = () => [...sessions.values()].filter((s) => s.status !== 'ended');
const sessionOn = (deviceId) => running().find((s) => s.device.id === deviceId) ?? null;
export const findSession = (id) => sessions.get(String(id)) ?? null;
export const sessionsOf = (tenantId) => running().filter((s) => s.device.tenant_id === Number(tenantId));

function note(session, result, text, extra = {}) {
  session.steps.push({ at: new Date().toISOString(), result, text, sip: extra.sip ?? '', advice: extra.advice ?? '' });
  // A phone left plugged in for half an hour on a busy line.
  if (session.steps.length > 200) session.steps.splice(20, 1);
}

/** One running phone as the page gets it. No password is on any of these objects. */
export function sessionView(session) {
  return {
    id: session.id,
    device_id: session.device.id,
    device_label: session.device.label,
    test_phone: isTestPhone(session.device),
    phone: session.phone && { id: session.phone.id, vendor: session.phone.vendor, name: session.phone.name },
    line: session.line,
    extension: session.extension,
    status: session.status,
    ended: session.ended,
    started_at: session.startedAt,
    ends_at: session.endsAt,
    started_by: session.startedBy,
    steps: session.steps,
    live: session.sip?.snapshot() ?? null,
  };
}

const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/**
 * The account in the phone's file, if it is one this may register.
 *
 * Read out of the file and nowhere else, so a wrong password there fails here
 * as it would on a desk. But only compared with where this deployment's switch
 * is and with whose device this is: those two decide where packets go and whose
 * registration is touched, and a template is something a person typed.
 */
function accountIn(report, device) {
  const line = report.state?.lines.find((l) => l.enabled !== false && l.user);
  if (!line) return { problem: 'The phone’s file sets up no line, so there is nothing to register.', advice: 'Look at the results above for what the file is missing.' };
  const { vars } = deviceVariables(device.id);
  const wrong = [
    [line.user, vars.sip_username, 'registers as', 'this device is'],
    [line.auth_user || line.user, vars.sip_username, 'signs in as', 'this device is'],
    [line.server, vars.server, 'connects to', 'this system’s switch is'],
    [line.transport ?? vars.transport, vars.transport, 'connects over', 'this device is set to'],
    [line.port ?? vars.port, vars.port, 'connects to port', 'the switch’s port for this device is'],
  ].find(([has, should]) => !same(has, should));
  if (wrong) {
    return {
      problem: `The phone’s file ${wrong[2]} ${wrong[0] || 'nothing'}, and ${wrong[3]} ${wrong[1]}. A virtual phone only ever registers as its own device with this system’s own switch, so it stopped here.`,
      advice: 'A real phone would follow the file. Put the template’s placeholder back in place of what was typed, such as {{server}} or {{sip_username}}.',
    };
  }
  const unknown = [line.srtp === null && 'whether the sound is encrypted', line.transport === null && 'how it connects', line.port === null && 'the port'].filter(Boolean);
  const codecs = line.codecs.length ? line.codecs : report.phone.codecs ?? ['ulaw', 'alaw'];
  return {
    unknown,
    line,
    account: {
      user: line.user,
      auth_user: line.auth_user,
      password: report.secrets.lines[line.index] ?? '',
      display_name: line.display_name,
      server: line.server,
      port: Number(vars.port),
      transport: vars.transport,
      srtp: line.srtp ?? 'optional',
      codecs,
      expires: line.expires,
    },
  };
}

/** Whether the switch says a phone is on this device now. Unknown counts as no: the phone asks again itself. */
async function registeredNow(device) {
  if (driverKind() !== 'ami') return false;
  try {
    const rows = await asterisk().listRegistrations([device.tenant_id]);
    const row = rows.find((r) => r.device_id === device.id);
    return Boolean(row && (row.registered || row.contact || ['Reachable', 'Unreachable'].includes(row.state)));
  } catch {
    return false;
  }
}

/**
 * Plugs a phone in: reads its file, then registers in the background.
 *
 * @returns {{ session, report }} at once; the session says how it goes
 */
export async function startSession({ device, phone = null, minutes = LIVE_LIMITS.minutes, by, who = '' }) {
  if (sessionOn(device.id)) throw new HttpError(409, `${device.label} is plugged in already. Unplug it first.`);
  if (device.status !== 'active') throw new HttpError(409, `${device.label} is switched off, so the switch would turn it away.`);
  if (sessionsOf(device.tenant_id).length >= LIVE_LIMITS.account) {
    throw new HttpError(409, `This account has ${LIVE_LIMITS.account} virtual phones plugged in, which is as many as it can have at once. Unplug one first.`);
  }
  if (running().length >= LIVE_LIMITS.platform) throw new HttpError(409, 'As many virtual phones are plugged in as this system runs at once. Try again in a few minutes.');

  const wait = Math.min(Math.max(1, minutes), LIVE_LIMITS.max_minutes) * 60_000;
  const session = {
    id: randomBytes(12).toString('hex'),
    device,
    phone: null,
    line: null,
    extension: db.prepare('SELECT number FROM extensions WHERE id = ?').get(device.extension_id)?.number ?? '',
    status: 'reading',
    ended: '',
    startedAt: new Date().toISOString(),
    endsAt: new Date(Date.now() + wait).toISOString(),
    startedBy: who,
    steps: [],
    sip: null,
    over: false,
  };
  // Held before the first wait, so two presses of the button are not two phones.
  sessions.set(session.id, session);
  let report;
  try {
    report = await rehearseDevice(device.id, { phone: phone ?? (device.virtual_phone ? findVirtualPhone(device.virtual_phone) : null) });
  } catch (err) {
    sessions.delete(session.id);
    throw new HttpError(422, err.message);
  }
  session.phone = report.phone;
  for (const step of report.steps) {
    note(session, step.status === 200 ? 'pass' : step.status === 404 ? 'info' : 'problem', step.status === 200 ? `Asked for ${step.name} and got it.` : `Asked for ${step.name}: ${step.status === 404 ? 'not there' : `refused (${step.status})`}. ${step.note}`.trim());
  }
  audit(by, { action: 'test_phone.plugged_in', entity: 'device', entityId: device.id, tenantId: device.tenant_id, detail: { label: device.label, as: `${report.phone.vendor} ${report.phone.name}` } });
  session.timer = setTimeout(() => stopSession(session, 'Its time was up, so it was unplugged.'), wait);
  session.timer.unref?.();
  run(session, report).catch((err) => {
    console.error(`[test-phones] ${device.label}: ${err.message}`);
    note(session, 'problem', 'The virtual phone stopped because of a fault in the portal, not in the phone’s file.', { advice: err.message });
    finish(session, 'It stopped because of a fault.');
  });
  return { session, report };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

async function run(session, report) {
  const { device } = session;
  const guard = !isTestPhone(device);
  if (!report.state) {
    note(session, 'problem', 'It has no settings it can use, so it does not register.', { advice: 'The results say what is wrong with the file.' });
    return finish(session, 'It got no settings.');
  }
  note(session, report.verdict === 'problem' ? 'warning' : 'pass', report.verdict === 'problem' ? 'Read its file, which has problems. They are in the results.' : 'Read its file.');
  const found = accountIn(report, device);
  if (found.problem) {
    note(session, 'problem', found.problem, { advice: found.advice });
    return finish(session, report.state.lines.length ? 'Its file is not for this device.' : 'It has no line.');
  }
  const { account, line } = found;
  session.line = { user: line.user, label: line.label || line.display_name || report.state.label, transport: account.transport, srtp: line.srtp };
  if (found.unknown.length) note(session, 'not_known', `The file does not say ${found.unknown.join(' or ')}, and what the phone does then is not in its maker’s documents at hand.`);

  const ready = liveReady();
  if (!ready.ok) {
    note(session, 'info', ready.reason);
    return finish(session, 'There is no switch to register with.');
  }
  if (guard && (await registeredNow(device))) {
    note(session, 'problem', 'A real phone is registered on this device now, so the virtual one stayed off. Registering as well could knock the real one off its line.', {
      advice: 'Make a test phone instead: it has an account of its own and can never be in a real phone’s way.',
    });
    return finish(session, 'A real phone is registered.');
  }

  // A phone made a moment ago is not on the switch until its configuration has
  // been written and read, which is a matter of seconds, or a minute at worst.
  const fresh = Date.now() - Date.parse(`${String(device.created_at).replace(' ', 'T')}Z`) < 120_000;
  if (switchKnowsEndpoint(device.sip_username) === false) {
    session.status = 'waiting';
    note(session, 'info', 'Waiting for the switch to learn about this phone. That takes up to a minute.');
    configurationTouched();
    for (let i = 0; i < 80 && !session.over && switchKnowsEndpoint(device.sip_username) === false; i++) await pause(1000);
    if (session.over) return undefined;
    if (switchKnowsEndpoint(device.sip_username) === false) {
      note(session, 'problem', 'The switch has still not been told about this phone.', { advice: 'Press Apply changes to the switch. If that does not help, look at the phonesystem-sync service on the server.' });
      return finish(session, 'The switch does not know this phone.');
    }
  }

  session.status = 'registering';
  const hosts = switchHosts();
  let host = hosts[0];
  for (const h of hosts.length > 1 ? hosts : []) {
    if (await answers(h, account.port, account.transport)) {
      host = h;
      break;
    }
  }
  if (session.over) return undefined;

  const lamps = report.state.keys.filter((k) => ['blf', 'park'].includes(k.type) && /^[\w*#+.-]{1,32}$/.test(k.target));
  const until = Date.now() + (fresh ? 30_000 : 0);
  for (;;) {
    const sip = new SipPhone({
      account,
      target: { host, port: sipPort(device.transport), ...(LOOPBACK.test(host) ? { media: host } : {}) },
      lamps: lamps.map(({ position, label, target }) => ({ position, label, target })),
      agent: report.phone.agent,
      guard,
      autoAnswer: pageRule(report.phone, report.files),
    });
    const held = [];
    let settled = false;
    sip.on('log', (entry) => (settled ? note(session, entry.result, entry.text, entry) : held.push(entry)));
    sip.on('end', (reason) => settled && finish(session, reason));
    session.sip = sip;
    const ok = await sip.start();
    if (session.over) {
      // Unplugged while it was registering: it must not stay on the switch.
      await sip.stop();
      return undefined;
    }
    // The switch has the file and may not have read it yet.
    if (!ok && [401, 403, 404].includes(sip.lastRefusal) && Date.now() < until) {
      await pause(2000);
      if (session.over) return undefined;
      continue;
    }
    settled = true;
    for (const entry of held) note(session, entry.result, entry.text, entry);
    if (!ok) return finish(session, sip.ended ?? 'It could not register.');
    session.status = 'ready';
    return undefined;
  }
}

function finish(session, reason) {
  if (session.status === 'ended') return;
  clearTimeout(session.timer);
  session.over = true;
  session.status = 'ended';
  session.ended = reason;
  session.endsAt = new Date().toISOString();
  const forget = setTimeout(() => sessions.delete(session.id), KEEP_ENDED_MS);
  forget.unref?.();
  // Where the last thing said is what went wrong, that is the ending.
  if (session.steps.at(-1)?.result !== 'problem') note(session, 'info', reason);
  audit(session.stoppedBy ?? SYSTEM, {
    action: 'test_phone.unplugged', entity: 'device', entityId: session.device.id, tenantId: session.device.tenant_id, detail: { label: session.device.label, why: reason },
  });
}

/** Unplugs a phone, hanging up and unregistering first. */
export async function stopSession(session, reason = 'Unplugged.', by = SYSTEM) {
  if (session.status === 'ended') return;
  session.over = true;
  session.stoppedBy = by;
  await session.sip?.stop(reason);
  finish(session, reason);
}

/** Every phone unplugged, for a server that is stopping. */
export const unplugAll = () => Promise.all(running().map((s) => stopSession(s, 'The portal is restarting.')));

/** The phone behind a session, while it is on the line. */
export function onTheLine(session) {
  if (session.status !== 'ready' || !session.sip) throw new HttpError(409, 'This virtual phone is not plugged in any more.');
  return session.sip;
}

/**
 * Presses Hang up. On a call still ringing, a line with other phones on it is
 * left to ring them: a real phone's "decline" ends the call for all of them,
 * and a test must not do that to somebody's caller.
 */
export function hangUp(session, callId) {
  const others = db
    .prepare(
      `SELECT count(*) AS n FROM devices WHERE id != ? AND status = 'active'
          AND (extension_id = (SELECT extension_id FROM devices WHERE id = ?) OR hotdesk_extension_id = (SELECT extension_id FROM devices WHERE id = ?))`,
    )
    .get(session.device.id, session.device.id, session.device.id).n;
  return onTheLine(session).hangup(callId, { quietly: others > 0 });
}

export const newTestSipUsername = (slug) => {
  for (let i = 0; i < 50; i++) {
    const candidate = `${slug}-test-${randomText(6).toLowerCase()}`;
    if (!db.prepare('SELECT 1 FROM devices WHERE sip_username = ?').get(candidate)) return candidate;
  }
  throw new HttpError(500, 'Could not allocate a SIP username');
};
