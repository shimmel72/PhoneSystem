import { VIRTUAL_PHONES, findVirtualPhone, phonesFor } from '../data/virtual-phones.js';
import { STARTER_PHONE_MODELS } from '../data/phone-models.js';
import { isSecret } from '../data/phone-parameters.js';
import { db } from '../db/index.js';
import { parseCodecs } from '../lib/codecs.js';
import { checkFile, tally } from '../lib/phone-file-checks.js';
import { DIALECTS, readPhoneFile } from '../lib/phone-file-readers.js';
import { interpret } from '../lib/phone-state.js';
import { fullKeyPlan } from '../lib/phone-keys.js';
import { deviceCodecs, sdesTransport, srtpRequired } from '../lib/sip.js';
import {
  deviceVariables, fileName, provisioningCredential, provisioningUrl, render, templateVariables, unknownPlaceholders,
} from './provisioning.js';
import { decideFetch, documentFor, mayCarryPassword } from './provisioning-access.js';

/**
 * A phone nobody had to buy.
 *
 * Takes a make and model and does what that phone does when it is plugged in:
 * asks for its files by the names and in the order its maker documents, reads
 * what comes back by that maker's rules, and says what the phone would then be.
 *
 * It is a simulation written from the makers' published documents, not their
 * firmware, and LIMITS says what that leaves out. Anything showing a result
 * has to show LIMITS with it.
 *
 * ---------------------------------------------------------------- to use it --
 *
 *   rehearseDevice(deviceId, { phone, fetcher, credential })
 *       A device on this portal, with the template it is really set to. As a
 *       dry run unless given a fetcher: the same decisions the public endpoint
 *       makes (services/provisioning-access.js), with nothing recorded.
 *
 *   rehearseTemplate({ template, format, file_pattern, phone, transport,
 *                      codecs, keys, zone })
 *       A template on a phone that exists nowhere. Saved or not makes no
 *       difference, so the editor can try one while it is being written.
 *
 *   rehearseAll({ transports })
 *       Every shipped template on every model it claims.
 *
 *   httpFetcher({ base, token, phone, authorization, headers })
 *       Asks a real server, as the phone would. This one is a real visit and
 *       leaves the marks of one: the portal cannot tell it from a handset.
 *
 *   phoneFor({ vendor, model, starter, dialect })
 *       Which virtual phone best stands for a device, and whether that is a
 *       guess. VIRTUAL_PHONES, findVirtualPhone and phonesFor are passed on
 *       from data/virtual-phones.js.
 *
 * All three rehearsals are async and answer the same shape:
 *
 *   {
 *     phone:    { id, vendor, name, line_keys, codecs, agent, … }
 *     phone_guessed   true when the device does not say which model it is
 *     template: { vendor, model } or null
 *     mode:     'dry' | 'http' | 'sample'
 *     transport, mac
 *     steps:    [{ name, why, status, outcome, note }]   what it asked for
 *     files:    [{ name, kind, text }]                   text has no passwords
 *     state:    see lib/phone-state.js                   nor has this
 *     checks:   see lib/phone-file-checks.js
 *     verdict:  'pass' | 'not_known' | 'warning' | 'problem', and counts
 *     limits:   LIMITS
 *   }
 *
 * What a virtual phone needs in order to register is on the same object as
 * `secrets` -- { lines: { 1: password }, fetch, admin } -- read out of the file
 * the phone was given and not looked up in the database, so a file with the
 * wrong password in it fails to register as the real phone would. It is
 * deliberately not enumerable: JSON, a spread and a log line all leave it out,
 * and whoever wants it has to ask for it by name.
 *
 * Two things a report does carry: the account's provisioning address, token and
 * all, in `state.fetch.url` and in the file. The Devices page shows that address
 * to whoever may set up phones, and a report is for the same people.
 */

export const LIMITS =
  'This is a simulation built from the maker’s published documentation, not the phone’s own software, so it cannot '
  + 'show a firmware bug, how the screen really looks, or how the handset and speaker sound: '
  + 'try one real phone of each family before a large roll-out.';

export { VIRTUAL_PHONES, findVirtualPhone, phonesFor };

/* --------------------------------------------------------------- booting -- */

/**
 * What a phone makes of an answer that is not a file.
 *
 * A 401 is where most phones stop: they put a sign-in on the screen, and wait
 * at a desk with nobody at it.
 */
const refusedNote = {
  yealink: 'The phone asks for a user name and password on its screen and goes no further until somebody types them.',
  polycom: 'The phone has no way past this without the server user and password being typed into it.',
  grandstream: 'The phone gives up on this file.',
  snom: 'The phone gives up on this file.',
  cisco: 'The phone shows its account sign-in screen.',
  fanvil: 'The phone gives up on this file.',
};

/** The last part of an include, which may be a whole address. */
const baseName = (path) => String(path).split(/[?#]/)[0].split('/').pop();

/**
 * Asks for files in the order one phone does, until it has its settings.
 *
 * `fetcher(name)` answers `{ status, body, outcome?, note? }`. The sequences
 * are the makers' own, from the guides named in data/phone-parameters.js.
 *
 * @returns {{ steps: object[], files: object[], problem: string|null, unknowns: string[] }}
 */
export async function walkBoot({ model, mac, fetcher }) {
  const steps = [];
  const files = [];
  const unknowns = [];
  const { kind } = model.boot;
  let refused = false;

  const ask = async (name, why, { missing, take = 'config' } = {}) => {
    const answer = await fetcher(name);
    const ok = answer.status === 200;
    if (answer.status === 401) refused = true;
    const note = answer.note
      ?? (ok ? '' : answer.status === 401 ? refusedNote[kind]
        : answer.status !== 404 ? `The server answered ${answer.status}, which is neither a file nor "not found".` : missing ?? '');
    steps.push({ name, why, status: answer.status, outcome: answer.outcome ?? null, note });
    if (ok && take) files.push({ name, kind: take, body: answer.body });
    return ok ? answer.body : null;
  };
  const done = (problem = null) => ({ steps, files, problem, unknowns });
  const nothing = () => done(refused
    ? 'The server refused the phone’s user name and password, so it got no file.'
    : 'No file the phone asked for was there, so it would start up blank.');

  if (kind === 'yealink') {
    for (const [name, why] of [
      [`${mac}.boot`, 'Its own list of files to read, which it asks for before anything else.'],
      ['y000000000000.boot', 'The list shared by every Yealink, asked for only when it has none of its own.'],
    ]) {
      const body = await ask(name, why, { missing: 'It moves on to the next name.', take: 'boot' });
      if (refused) return nothing();
      if (body === null) continue;
      const list = readPhoneFile('yealink', body, { model });
      if (!list.ok || !list.includes.length) {
        return done('The phone was given a boot file that lists nothing, so it read no settings and stopped there.');
      }
      for (const file of list.includes) {
        // [MODEL] and $MAC are the two things the guide lets a boot file leave open.
        const wanted = baseName(file.replace(/\$MAC/gi, mac));
        if ((await ask(wanted, 'Listed in the boot file.')) === null) {
          return refused ? nothing() : done(`The boot file sends the phone to ${wanted}, which is not there.`);
        }
      }
      return done();
    }
    if (model.boot.common) {
      await ask(model.boot.common, `The file shared by every ${model.name}.`, { missing: 'Not having one is normal.' });
      if (refused) return nothing();
    } else unknowns.push(`The name of the file shared by every ${model.name}, which it asks for before its own, is not in the guide at hand.`);
    await ask(`${mac}.cfg`, 'Its own settings.');
    return files.some((f) => f.kind === 'config') ? done() : nothing();
  }

  if (kind === 'polycom') {
    let master = null;
    for (const [name, why] of [
      [`${mac}.cfg`, 'Its master file: a list of the files to read, not settings.'],
      ['000000000000.cfg', 'The master file shared by every phone, asked for only when it has none of its own.'],
    ]) {
      master = await ask(name, why, { missing: 'It moves on to the next name.', take: 'master' });
      if (refused) return nothing();
      if (master !== null) break;
    }
    if (master === null) return nothing();
    const list = readPhoneFile('polycom', master, { model });
    if (!list.master) {
      return done(list.ok
        ? 'The phone asked for its master file and was given settings instead. It looks there only for a list of files, finds none, and applies nothing.'
        : `The master file cannot be read: ${list.errors[0].message}`);
    }
    if (!list.includes.length) return done('The master file lists no files, so the phone read no settings.');
    for (const file of list.includes) {
      const wanted = baseName(file.replace(/\[(?:PHONE_)?MAC_ADDRESS\]/g, mac));
      if ((await ask(wanted, 'Listed in the master file.')) === null) {
        return refused ? nothing() : done(`The master file sends the phone to ${wanted}, which is not there. The phone keeps the settings it had.`);
      }
    }
    return done();
  }

  if (kind === 'grandstream') {
    const old = await ask(`cfg${mac}`, 'Its settings in the older binary form.', { missing: 'It moves on to the XML form.', take: null });
    if (refused) return nothing();
    if (old !== null) {
      unknowns.push(`The server answers cfg${mac}, which the phone expects to be binary, with XML. What the phone makes of that is not documented; it is taken here to ask for the XML file next.`);
    }
    for (const [name, why] of [
      [`cfg${mac}.xml`, 'Its own settings.'],
      [model.boot.model, `The file shared by every ${model.name}.`],
      ['cfg.xml', 'The file shared by every Grandstream.'],
    ]) {
      if ((await ask(name, why, { missing: 'It moves on to the next name.' })) !== null) return done();
      if (refused) return nothing();
    }
    return nothing();
  }

  if (kind === 'snom') {
    // Told a directory, as the template's notes say to, the phone builds the
    // names itself.
    await ask(`${model.boot.type}.htm`, `The file shared by every ${model.name}.`, { missing: 'Not having one is normal.' });
    if (refused) return nothing();
    await ask(`${model.boot.type}-${mac.toUpperCase()}.htm`, 'Its own settings.');
    return files.length ? done() : nothing();
  }

  if (kind === 'cisco') {
    await ask(`${mac}.xml`, 'The name its Profile Rule gives, with $MA replaced by its own address.', {
      missing: 'It reports a resync failure and tries again after its retry delay.',
    });
    return files.length ? done() : nothing();
  }

  // Fanvil.
  unknowns.push(`Fanvil’s older specification has the phone ask for a file named after its hardware first. What the ${model.name} calls that file was not found, so it was not asked for here.`);
  await ask(`${mac}.cfg`, 'Its own settings.');
  return files.length ? done() : nothing();
}

/* ------------------------------------------------------- three fetchers -- */

const basic = ({ user, password } = {}) =>
  (user && password ? `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` : '');

/** What each answer of the endpoint's means, for the person watching. */
const OUTCOMES = {
  unknown_token: 'No account has this provisioning address.',
  cancelled: 'The account is cancelled, so its phones are given nothing.',
  no_mac: 'The name has no MAC address in it, so the portal cannot tell which phone is asking. It answers "not found", which is what the phone needs to move on.',
  unknown_device: 'No active device on the account has this MAC address.',
};

/**
 * The public endpoint's decision, without the visit.
 *
 * Nothing is recorded: not a fetch, not a refusal, not a line in the activity
 * log. The scheme rule sits outside decideFetch because the endpoint has to
 * apply it before looking anything up, so it is applied here the same way.
 */
export function dryFetcher({ token, authorization = '', scheme = 'https' }) {
  return async (file) => {
    if (!mayCarryPassword(scheme)) {
      return { status: 403, body: '', outcome: 'plain_http', note: 'The provisioning address is not https, and the answer would contain a SIP password.' };
    }
    const answer = decideFetch({ token, file, authorization });
    return {
      status: answer.status,
      body: answer.body,
      outcome: answer.outcome,
      note: answer.outcome === 'not_ready' ? answer.refusal.reason : OUTCOMES[answer.outcome],
    };
  };
}

/** A real request, as this phone would send it. `base` ends before the token. */
export function httpFetcher({ base, token, phone, authorization = '', headers = {}, timeoutMs = 15_000 }) {
  const root = `${String(base).replace(/\/+$/, '')}/${token}/`;
  return async (file) => {
    const res = await fetch(root + encodeURIComponent(file), {
      headers: { 'user-agent': phone.agent, ...(authorization ? { authorization } : {}), ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, body: await res.text() };
  };
}

/** For a phone that is not on the portal: the same documents, and nobody to refuse. */
const sampleFetcher = ({ result, mac, label }) => async (file) => {
  if (!file.toLowerCase().includes(mac)) return { status: 404, body: '', outcome: 'no_mac', note: OUTCOMES.no_mac };
  const document = documentFor({ result, file, mac, label });
  return { status: 200, body: document.body, outcome: document.kind === 'config' ? 'served' : `${document.kind}_served` };
};

/* ----------------------------------------------------- putting it together -- */

/**
 * A file as it may be shown to anybody: every password in it struck out, and
 * anything in `also`, which are passwords wherever a template has put them.
 */
export function withoutPasswords(dialect, text, { model, also = [] } = {}) {
  const lines = String(text).split('\n');
  const strike = (at, value) => {
    // As written in the file, where XML has its own spelling of five characters.
    const escaped = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    for (const form of new Set([escaped, escaped.replace(/&apos;/g, "'"), value])) {
      const from = lines[at]?.lastIndexOf(form) ?? -1;
      if (from >= 0) {
        lines[at] = `${lines[at].slice(0, from)}********${lines[at].slice(from + form.length)}`;
        return;
      }
    }
    // Written in some way this does not recognise: better a hole than a password.
    if (lines[at] !== undefined) lines[at] = '********';
  };
  const read = readPhoneFile(dialect, text, { model });
  // A file that cannot be read cannot be searched for passwords either.
  if (!read.ok) return `(${lines.length} lines, not shown: the file could not be read, so the passwords in it could not be found and hidden)`;
  // Yealink writes admin:password in one value; the rest hold only the password.
  const hidden = read.settings.filter((s) => s.value && isSecret(dialect, s.name));
  for (const s of hidden) strike(s.line - 1, s.value);
  // And anywhere else the same value turns up: a comment, a setting this
  // project does not know to be a password. Short ones are left, because
  // striking every "1" out of a file would leave nothing to read.
  const values = [...hidden.map((s) => s.value.replace(/^admin:/, '')), ...also].filter((v) => v.length >= 6);
  return [...new Set(values)].reduce((out, v) => out.replaceAll(v, '********'), lines.join('\n'));
}

/** Which dialect a template is written in, by its first element or its first line. */
export function dialectOf(text) {
  const start = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/<\?xml[^>]*\?>/, '').trim();
  if (start.startsWith('#') || /^[\w.[\]]+\s*=/.test(start)) return 'yealink';
  const root = /^<([\w-]+)/.exec(start)?.[1];
  return {
    PHONE_CONFIG: 'polycom', polycomConfig: 'polycom', APPLICATION: 'polycom', gs_provision: 'grandstream', sysConf: 'fanvil',
    VOIP_CONFIG_FILE: 'fanvil-legacy', settings: 'snom', 'phone-settings': 'snom', 'flat-profile': 'cisco', device: 'cisco',
  }[root] ?? null;
}

/**
 * The virtual phone that best stands for a device.
 *
 * By the model somebody typed on it, if that names one; else the first one the
 * template covers, which is a guess and is said to be.
 */
export function phoneFor({ vendor = '', model = '', starter = null, dialect = null } = {}) {
  const named = findVirtualPhone(`${vendor} ${model}`) ?? findVirtualPhone(model);
  if (named) return { phone: named, guessed: false };
  const covered = starter ? phonesFor(starter.vendor, starter.model) : [];
  const phone = covered[0] ?? VIRTUAL_PHONES.find((p) => p.dialect === dialect) ?? null;
  return { phone, guessed: Boolean(phone) };
}

/** The portal's side of the comparison, out of the variables a file is made from. */
const expectation = ({ vars, transport, keys }) => ({
  transport: vars.transport,
  port: Number(vars.port),
  srtp: sdesTransport(transport) ? (srtpRequired() ? 'required' : 'optional') : 'off',
  server: vars.server,
  user: vars.sip_username,
  // For comparing with the one in the file, and never part of a report.
  password: vars.sip_password,
  codecs: parseCodecs(vars.codecs),
  zone: vars.timezone,
  voicemail: vars.voicemail_number,
  fetch_url: vars.provisioning_url,
  mac: vars.mac,
  keys,
});

/**
 * A report with the line's password struck out of it wherever it is. A
 * template can put {{sip_password}} where the name goes, and then the file,
 * what the phone became and "it registers as ..." would all repeat it.
 */
function struck(report, password) {
  if (!password || password.length < 6) return report;
  const written = JSON.stringify(password).slice(1, -1);
  return JSON.parse(JSON.stringify(report).replaceAll(written, '********'));
}

/** Boot, read, interpret, check. The one path every rehearsal goes down. */
async function rehearse({ phone, mac, fetcher, expect, extra = [], ...about }) {
  const boot = await walkBoot({ model: phone, mac, fetcher });
  const checks = [...extra];
  const configs = boot.files.filter((f) => f.kind === 'config');
  const reads = configs.map((f) => readPhoneFile(phone.dialect, f.body, { model: phone }));

  if (boot.problem || !configs.length) {
    const last = boot.steps.at(-1);
    checks.push({
      id: 'boot', result: 'problem', title: 'The phone would not get its settings',
      detail: [boot.problem, last?.note].filter(Boolean).join(' '),
    });
  } else {
    checks.push({
      id: 'boot', result: 'pass', title: 'It finds its file',
      detail: `Asked for ${boot.steps.map((s) => s.name).join(', then ')}.`, source: phone.source,
    });
  }
  for (const detail of boot.unknowns) {
    checks.push({ id: 'boot_names', result: 'not_known', title: 'Part of how it asks for files is not known', detail });
  }

  // Several files make one phone. Kept in the order they were read, which is
  // the order both rules about repeated settings are written in terms of.
  const bad = reads.find((r) => !r.ok);
  const read = bad ?? (reads.length
    ? { ...reads[0], settings: reads.flatMap((r) => r.settings), errors: reads.flatMap((r) => r.errors) }
    : null);
  let state = null;
  let secrets = { lines: {}, fetch: '', admin: '' };
  if (read && !boot.problem) {
    checks.push(...checkFile({ read, model: phone, expect }));
    ({ state, secrets } = interpret(read));
  }

  const report = {
    phone,
    ...about,
    mac,
    ...struck({
      steps: boot.steps,
      files: boot.files.map((f) => ({
        name: f.name,
        kind: f.kind,
        text: f.kind === 'config' ? withoutPasswords(phone.dialect, f.body, { model: phone }) : f.body,
      })),
      state,
      checks,
    }, expect.password),
    ...tally(checks),
    limits: LIMITS,
  };
  Object.defineProperty(report, 'secrets', { value: secrets, enumerable: false });
  return report;
}

/**
 * One device on this portal. See the note at the top.
 *
 * `credential` is what the phone is taken to present: 'stored' is what it
 * would have after the vendor's cloud sent it here or after one good fetch,
 * and 'none' is a phone out of its box pointed here by hand.
 *
 * @returns the report, or null when there is no such device
 */
export async function rehearseDevice(deviceId, { phone: wanted = null, fetcher = null, credential = 'stored' } = {}) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(deviceId));
  if (!device) return null;
  const tenant = db.prepare('SELECT provisioning_token FROM tenants WHERE id = ?').get(device.tenant_id);
  const template = device.phone_model_id
    ? db.prepare('SELECT vendor, model, template FROM phone_models WHERE id = ?').get(device.phone_model_id)
    : null;

  const extra = [];
  const { phone, guessed } = wanted
    ? { phone: typeof wanted === 'string' ? findVirtualPhone(wanted) : wanted, guessed: false }
    : phoneFor({ vendor: device.vendor, model: device.model, starter: template, dialect: dialectOf(template?.template) });
  if (!phone) {
    throw new Error(wanted ? `There is no virtual ${wanted}.` : 'Nothing says what make of phone this is. Set its template, or choose a model to try it as.');
  }

  const mac = String(device.mac_address || '').toLowerCase();
  const url = provisioningUrl(tenant?.provisioning_token);
  let presents = { user: '', password: '' };
  let loaded = null;
  // A stored password this key cannot read. The boot below meets the same
  // fault and reports it the way the portal would.
  try {
    if (credential !== 'none') presents = provisioningCredential(device);
  } catch { /* reported below */ }
  try {
    loaded = deviceVariables(device.id);
  } catch { /* reported below */ }

  if (guessed) {
    extra.push({
      id: 'model', result: 'not_known', title: `Tried as a ${phone.vendor} ${phone.name}`,
      detail: 'The device does not say which model it is, so key counts and codecs are that phone’s. Choose the right one to be sure.',
    });
  }
  if (!mac) {
    extra.push({ id: 'mac', result: 'problem', title: 'No MAC address', detail: 'A phone asks for a file named after its own. It is on the label underneath the phone.' });
  }
  if (!url && !fetcher) {
    extra.push({
      id: 'address', result: tenant?.provisioning_token ? 'warning' : 'problem', title: 'There is no address to send the phone to',
      detail: tenant?.provisioning_token
        ? 'PUBLIC_BASE_URL is not set in server/.env, so the portal cannot tell a phone where it is. The rest was tried as if it could.'
        : 'This account has no provisioning address. Turn it on under Phone provisioning.',
    });
  }

  const keys = fullKeyPlan(device.id);
  const report = await rehearse({
    phone,
    phone_guessed: guessed,
    template: template && { vendor: template.vendor, model: template.model },
    mode: fetcher ? 'http' : 'dry',
    transport: device.transport,
    credential: presents.user ? (presents.user === device.provisioning_user ? 'device' : 'account') : 'none',
    mac: mac || '000000000000',
    fetcher: fetcher ?? dryFetcher({
      token: tenant?.provisioning_token ?? '',
      authorization: basic(presents),
      scheme: url ? new URL(url).protocol.replace(':', '') : 'https',
    }),
    expect: loaded ? expectation({ vars: loaded.vars, transport: device.transport, keys }) : {},
    extra,
  });
  return report;
}

/** The Authorization header a device's phone would present. For httpFetcher. */
export function deviceAuthorization(deviceId) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(deviceId));
  return device ? basic(provisioningCredential(device)) : '';
}

/* ------------------------------------------------------- the sample phone -- */

/**
 * A MAC no real phone has: the "02" at the front marks it as made up on the
 * spot, which is what that bit of the address is for.
 */
export const SAMPLE_MAC = '02005e100001';

/** Enough keys to exercise every way a key is written, however few the phone has. */
const SAMPLE_KEYS = [
  { label: 'Sam & Co', watch: '1002', dial: '1002', pickup: '**1002', kind: 'blf' },
  { label: 'Front desk', dial: '1003', kind: 'speed_dial' },
  { label: 'Park 701', watch: '701', dial: '701', park: true, kind: 'park_slot' },
  { label: 'Warehouse', watch: '1004', dial: '1004', pickup: '**1004', kind: 'blf' },
];

/** The keys a sample phone is given: from 2, since 1 is its line, to its last. */
export function sampleKeys(phone) {
  const last = phone.line_keys ?? SAMPLE_KEYS.length + 1;
  return SAMPLE_KEYS.slice(0, Math.max(0, last - 1)).map((key, i) => ({ position: i + 2, mailbox: '', ...key }));
}

/**
 * A template on a phone that is not in the database. See the note at the top.
 *
 * Every name and password in it is made up, and there is nothing at the
 * addresses: example.com is set aside for exactly this.
 */
export async function rehearseTemplate({
  template, format = 'text', file_pattern: pattern = '{mac}.cfg', vendor = '', model = '',
  phone: wanted, transport = 'transport-udp', codecs = deviceCodecs(), keys = null, zone = 'America/New_York',
}) {
  const phone = typeof wanted === 'string' ? findVirtualPhone(wanted) : wanted
    ?? phoneFor({ starter: { vendor, model }, dialect: dialectOf(template) }).phone;
  if (!phone) throw new Error(`There is no virtual ${wanted ?? 'phone for this template'}.`);
  const plan = keys ?? sampleKeys(phone);

  const vars = templateVariables({
    device: {
      mac_address: SAMPLE_MAC,
      sip_username: 'sample-1001',
      sip_password: 'sample-line-password',
      extension_number: '1001',
      // An ampersand and an accent, because that is what breaks files.
      extension_name: 'Zoë & Sam',
      label: 'Sample phone',
      transport,
      codecs: parseCodecs(codecs).join(','),
      tenant_name: 'Sample account',
      sip_domain: 'pbx.example.com',
    },
    zone,
    server: 'pbx.example.com',
    creds: { user: 'sample-phone', password: 'sample-fetch-password' },
    plan,
    adminPassword: 'sample-admin-password',
    url: 'https://portal.example.com/prov/00000000000000000000000000000000/',
  });
  const { text } = render(template, vars, { format });
  const result = {
    body: text,
    filename: fileName(pattern, vars),
    contentType: format === 'xml' ? 'application/xml' : 'text/plain',
  };
  const misnamed = unknownPlaceholders(template);

  return rehearse({
    phone,
    phone_guessed: !wanted,
    template: vendor || model ? { vendor, model } : null,
    mode: 'sample',
    transport,
    credential: 'none',
    mac: SAMPLE_MAC,
    fetcher: sampleFetcher({ result, mac: SAMPLE_MAC, label: 'Sample phone' }),
    expect: expectation({ vars, transport, keys: plan }),
    extra: misnamed.length
      ? [{
        id: 'variables', result: 'problem', title: 'The template asks for something the portal does not have',
        detail: `${misnamed.map((n) => `{{${n}}}`).join(', ')}: check the spelling against the list beside the editor.`,
      }]
      : [],
  });
}

/** Every shipped template on every model it claims, over each transport. */
export async function rehearseAll({ transports = ['transport-udp', 'transport-tls'], only = null, ...options } = {}) {
  const reports = [];
  for (const starter of STARTER_PHONE_MODELS) {
    for (const phone of phonesFor(starter.vendor, starter.model)) {
      if (only && phone.id !== only.id) continue;
      for (const transport of transports) {
        reports.push(await rehearseTemplate({ ...starter, ...options, phone, transport }));
      }
    }
  }
  return reports;
}

/** Whether every dialect the catalogue names has a reader. A typing mistake there would otherwise surface on somebody's screen. */
export const unreadable = () => VIRTUAL_PHONES.filter((p) => !DIALECTS.includes(p.dialect));
