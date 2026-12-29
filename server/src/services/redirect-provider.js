import { HttpError } from '../lib/http.js';
import { createHash, randomBytes } from 'node:crypto';
import { signedHeaders } from '../lib/yealink-sig.js';

/**
 * Registering a phone's MAC with the vendor's redirection service.
 *
 * The one thing that makes a phone you will never touch, at a site you cannot
 * reach, provision itself: the vendor's cloud knows the MAC (it is their
 * hardware) and, when the phone phones home on first boot, tells it where to
 * fetch its configuration. The portal's job here is to put that pointer there
 * -- MAC, this account's provisioning URL, and the per-phone credentials that
 * make the URL safe to leave permanently reachable.
 *
 * Every driver answers the same three questions, so the portal never learns
 * which vendor it is talking to:
 *
 *   register({ mac, url, user, password, model })  point this MAC at this URL
 *   unregister({ mac })                            stop pointing it anywhere
 *   test()                                         are these credentials good?
 *
 * `test()` earns its place: this is an integration against a third party the
 * portal cannot exercise from its own tests, so the operator needs a way to
 * find out that a key is for the wrong region -- which fails exactly like a
 * wrong key -- before a customer plugs in a phone that then comes up blank.
 */

/**
 * Whether two provisioning URLs are the same address.
 *
 * Compared loosely on the parts a cloud is entitled to normalise and strictly
 * on the part that identifies the account. Yealink echoes back what it stored,
 * not what was sent -- a trailing slash dropped, a host lower-cased, a default
 * port removed -- and #ensureServer decides from this whether a server entry
 * already exists.
 *
 * An exact string compare is what that used to be, and the failure is silent
 * and cumulative: the match misses, a second server entry is created, and it
 * happens again on every registration. An account slowly fills with near
 * identical entries and each phone points at whichever one was made that day.
 * That is precisely what keeping one server per URL exists to prevent.
 *
 * The path is compared exactly apart from its trailing slash, because the
 * account's provisioning token lives in it and two accounts differ only there.
 */
export function sameProvisioningUrl(a, b) {
  const parse = (raw) => {
    try {
      const u = new URL(String(raw ?? ''));
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      // Not a URL at all -- compare what we were given rather than throwing on
      // a malformed row the far end sent us.
      return String(raw ?? '').replace(/\/+$/, '');
    }
  };
  return Boolean(a) && Boolean(b) && parse(a) === parse(b);
}

/**
 * How long to wait on the vendor's cloud before giving up.
 *
 * Bounded because these calls now happen on the path of an ordinary portal
 * action -- adding a phone -- and node's fetch has no timeout of its own. A
 * cloud that accepts a connection and never answers would otherwise hold the
 * request open until something upstream gave up, which on a proxy is usually
 * sixty seconds of a spinner and then an error that says nothing.
 */
const REDIRECT_TIMEOUT_MS = Number(process.env.REDIRECT_TIMEOUT_MS || 10_000);

/**
 * What YMCS calls the serial number on its device record.
 *
 * `sn`, and this is no longer a guess. It was `machineId` -- their console
 * labels the field "Machine ID" and asks for the serial from the body sticker
 * -- and that was written down at the time as unverified, with the note that a
 * wrong name here is invisible in the worst way. It was.
 *
 * A live account settled it by naming the field in its own refusal:
 *
 *   Can not be empty -- sn: Can not be empty
 *
 * which is YMCS's error envelope carrying `details: [{field: 'sn', ...}]`. So
 * a handset whose serial *was* recorded here had it sent under a name YMCS
 * does not read, and YMCS then refused the add for the field it does read
 * being absent. Everything on this side looked correct.
 *
 * Still configurable, because one account's wording is not every account's --
 * but the default is now the one a real account asked for by name.
 */
const YMCS_SERIAL_FIELD = process.env.YMCS_SERIAL_FIELD || 'sn';

/**
 * Whether a vendor is refusing because the serial is missing, rather than
 * because it did not recognise the field it was sent.
 *
 * The two need telling apart and the wording does not make it obvious. YMCS
 * says "Can not be empty" with the field in a detail; Yealink's RPS says "the
 * serial number is empty". Either way the remedy is a number typed into the
 * device record here, and *not* a retry without the field -- which is what the
 * unknown-field fallback does, and which against an account that requires the
 * serial is a second call guaranteed to be refused exactly as the first was.
 */
export function looksLikeMissingSerial(message) {
  return /(^|\W)(sn|serial(?: ?number)?|machine ?id)\W{0,3}(can ?not be empty|is empty|is required|must not be (?:null|empty)|required|missing)/i
    .test(String(message ?? ''));
}

/**
 * What to call the server entry an account's phones are pointed at.
 *
 * One per account, and it has to *look* like one per account in the vendor's
 * console. `Skyway <hostname>` was the name every account got, because the
 * hostname is the deployment's and only the token in the path differs -- so a
 * reseller with thirty customers had thirty entries with one name between
 * them, and no way to tell from the console which row belonged to whom.
 *
 * That is bad on its own and worse when something is wrong: the question asked
 * at that point is "which of these is this customer's, and is the phone
 * pointed at it", and a list of identical names cannot answer it.
 *
 * The credential is the identifier used, because it already carries the
 * account -- ensureTenantCredentials makes it `prov-<slug>` -- so the entry
 * reads as the customer it belongs to rather than as an opaque id. A hash of
 * the URL is the fallback, for the same reason Fanvil's group name is one:
 * unique without depending on anything a person types.
 *
 * Only new entries are affected. #ensureServer matches on the URL, so an entry
 * made under the old name keeps being found and reused; nothing is renamed
 * underneath a fleet that is working.
 */
export function redirectServerName({ url, user } = {}) {
  if (user) return `Skyway ${user}`;
  let host = 'portal';
  try {
    host = new URL(String(url)).hostname;
  } catch {
    // Not a URL. The hash below still distinguishes it.
  }
  return `Skyway ${host} ${createHash('sha256').update(String(url ?? '')).digest('hex').slice(0, 8)}`;
}

/** An AbortSignal that fires at the timeout, for a fetch that would otherwise hang. */
const deadline = () => AbortSignal.timeout(REDIRECT_TIMEOUT_MS);

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_VENDOR_HOPS = 3;
const VENDOR_NAMES = {
  yealink: 'Yealink', ymcs: 'YMCS', fanvil: 'Fanvil', polycom: 'Poly', grandstream: 'Grandstream',
};

/**
 * `fetch`, for a vendor's API, that does not go wherever it is told.
 *
 * The address an account is saved with is checked to be the vendor's own
 * (vendorUrlProblem). That check is worth nothing if the answer from that
 * address can be "ask over there instead" and the portal does: `fetch`
 * follows a redirect on its own, to any address, and the reply comes back
 * as though the vendor had sent it. One open redirect anywhere under the
 * vendor's domain would be the same hole the address check closed.
 *
 * So a redirect is followed by hand, and only to somewhere the address
 * itself would have been accepted: the same origin, or another address that
 * passes the same check. Anywhere else nothing is sent and the call fails,
 * naming where it was being sent.
 *
 * The rest is what `fetch` does for a redirect: a 303, or a POST answered
 * with 301 or 302, is repeated as a GET with no body; a 307 or 308 is
 * repeated as it was; and the Authorization header does not travel to a
 * different origin.
 */
export async function vendorFetch(vendor, url, init = {}, hops = 0) {
  const answer = await fetch(url, { ...init, redirect: 'manual' });
  const location = REDIRECT_STATUS.has(answer.status) ? answer.headers.get('location') : null;
  if (!location) return answer;

  const name = VENDOR_NAMES[vendor] ?? 'The vendor';
  const from = new URL(url);
  let next;
  try {
    next = new URL(location, from);
  } catch {
    throw new Error(`${name} answered with a redirect that is not an address`);
  }
  const sameOrigin = next.origin === from.origin;
  if (!sameOrigin && (!/^https?:$/.test(next.protocol) || vendorUrlProblem(vendor, next.origin))) {
    throw new Error(
      `${name} answered by sending the request on to ${next.host || next.protocol}, which is not one of `
        + 'its addresses. Nothing was sent there.',
    );
  }
  if (hops >= MAX_VENDOR_HOPS) throw new Error(`${name} kept redirecting the request and never answered it`);
  // The body of a redirect is nothing anybody reads; leaving it unread holds
  // the connection open.
  await answer.body?.cancel().catch(() => {});

  const method = String(init.method || 'GET').toUpperCase();
  const asGet = answer.status === 303
    ? method !== 'GET' && method !== 'HEAD'
    : (answer.status === 301 || answer.status === 302) && method === 'POST';
  const headers = { ...(init.headers ?? {}) };
  const drop = (wanted) => {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === wanted) delete headers[key];
  };
  const onward = { ...init, headers };
  if (asGet) {
    onward.method = 'GET';
    delete onward.body;
    drop('content-type');
    drop('content-md5');
  }
  if (!sameOrigin) drop('authorization');
  return vendorFetch(vendor, next.href, onward, hops + 1);
}

/**
 * REDIRECT_TRACE=true writes every request to a vendor cloud, and its answer,
 * to the log -- with the credentials struck out.
 *
 * For one question there is no other way to get an answer: "the serial is
 * recorded here and the vendor says it is empty". Everything on this side of
 * the wire can look right and the field can still be going out under a name
 * the vendor does not read, or not going out at all; what was sent is the
 * only evidence, and until now nothing kept it. The doctor's --register
 * turns this on for one attempt.
 *
 * Read at call time rather than at import, so a script can switch it on
 * after the module has loaded.
 */
const tracing = () => /^(1|true|yes|on)$/i.test(String(process.env.REDIRECT_TRACE ?? ''));

/**
 * The fields in a vendor request or reply that are credentials. Struck out by
 * name in the serialised JSON, so the trace can be pasted into a ticket. The
 * list errs long: a field this misses goes into a log, so anything that has
 * ever carried a secret on either cloud is here.
 */
const SECRET_FIELD = /"(password|apPassword|authPassword|secret|access_key|accessKey|access_key_secret|client_secret|token|access_token|accessToken|refresh_token|authorization)"\s*:\s*"[^"]*"/gi;

/** The same, where they travel in an address or a form, or in XML. */
const SECRET_PARAMETER = /([?&]|^)(access_token|refresh_token|signature|client_secret|password)=[^&\s"']*/gi;
const SECRET_ATTRIBUTE = /(\spassword\s*=\s*)("[^"]*"|'[^']*')/gi;

export function redactForTrace(text) {
  return String(text ?? '')
    .replace(SECRET_FIELD, (_m, key) => `"${key}":"<redacted>"`)
    .replace(SECRET_PARAMETER, (_m, before, key) => `${before}${key}=<redacted>`)
    .replace(SECRET_ATTRIBUTE, (_m, before) => `${before}"<redacted>"`);
}

/**
 * A secret in any spelling an answer may have it in, character by character:
 * as it is, behind a backslash, or as an entity (named, decimal or hex, with
 * any zeros in front, escaped once more or not), \\u or per cent. A web server
 * has its own idea of which to use, and mixes them.
 */
function anySpelling(plain) {
  const named = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };
  const each = [...plain].map((c) => {
    const hex = c.codePointAt(0).toString(16);
    const bytes = [...Buffer.from(c)].map((b) => `%(?:25)*${b.toString(16).padStart(2, '0')}`).join('');
    const itself = c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
    return `(?:&(?:amp;)*(?:#0*${c.codePointAt(0)}|#x0*${hex}${named[c] ? `|${named[c]}` : ''});|\\\\+[ux]0*${hex}|${bytes}${c === ' ' ? '|\\+' : ''}|\\\\*${itself})`;
  });
  return new RegExp(each.join(''), 'gi');
}

/** What is the same in base64 whatever stands before and after it, for each way it can fall. */
const inBase64 = (plain) => [0, 1, 2].flatMap((shift) => {
  const bytes = Buffer.concat([Buffer.alloc(shift), Buffer.from(plain)]);
  const text = bytes.toString('base64').slice(Math.ceil((shift * 4) / 3), Math.floor((bytes.length * 4) / 3));
  return [text, text.replaceAll('+', '-').replaceAll('/', '_')];
});

/**
 * The same, for a maker's own words on their way to a person, and with the
 * secrets themselves struck out wherever they stand.
 *
 * What a maker answers is put on the phone's row, in the account's activity log
 * and in front of whoever pressed the button, who may be a customer; the
 * account is the platform's. A service that cannot read a request often quotes
 * it, and nothing says it will do it in a form a list of field names catches.
 */
function withoutSecrets(text, secrets) {
  // First, and by field name after: a password with a quote in it ends the
  // field early, and leaves its other half standing.
  let out = String(text ?? '');
  for (const secret of secrets) {
    const plain = String(secret ?? '');
    // Too short to be told from an ordinary word.
    if (plain.length < 4) continue;
    // A token is longer than a pattern can be, and has little in it to escape.
    if (plain.length <= 200) out = out.replace(anySpelling(plain), '<redacted>');
    for (const w of [plain, xmlText(plain), encodeURIComponent(plain), ...inBase64(plain)]) out = out.replaceAll(w, '<redacted>');
  }
  return redactForTrace(out);
}

/**
 * A maker's own words without the name of the profile it was sent. A person
 * chose that name, so it may be shorter than any secret: one of a letter or
 * two is taken out where it stands as a word, and not from inside another.
 */
function withoutProfile(text, name) {
  const plain = String(name ?? '');
  if (plain.length >= 4) return withoutSecrets(text, [plain]);
  if (!plain) return text;
  return String(text ?? '').replace(new RegExp(`(?<![a-z0-9])${anySpelling(plain).source}(?![a-z0-9])`, 'gi'), '<redacted>');
}

export function traceRequest(vendor, method, url, body) {
  if (!tracing()) return;
  console.log(`[redirect:trace] ${vendor} -> ${method} ${redactForTrace(url)}${body ? ` ${redactForTrace(body)}` : ''}`);
}

export function traceResponse(vendor, status, text) {
  if (!tracing()) return;
  console.log(`[redirect:trace] ${vendor} <- HTTP ${status} ${redactForTrace(text).slice(0, 800)}`);
}

/** The URL a server row carries, whichever spelling the cloud uses. */
const serverUrlOf = (s) => s?.url ?? s?.serverUrl ?? s?.server_url ?? '';

/** The HTTP username on a server row, whichever spelling the cloud uses. */
const serverAuthOf = (s) =>
  s?.authName ?? s?.auth_name ?? s?.username ?? s?.userName ?? s?.provision_username ?? '';

/**
 * Whether a vendor's refusal is "there is already a record for this MAC".
 *
 * Deliberately a narrow string match, and deliberately the *only* thing that
 * permits a delete. Every other refusal -- a rejected field, a permission, an
 * outage, a MAC that is not in the account -- leaves the existing record
 * exactly where it is.
 *
 * The direction of the mistake is what matters here. Matching too little means
 * a stale record at the vendor and a loud failure on the row: recoverable, and
 * the phone still redirects. Matching too much means deleting a record and
 * then failing to put it back, because whatever refused the first add refuses
 * the second one identically -- the handset disappears from the vendor's
 * console and stops provisioning. So this errs toward doing nothing, and no
 * amount of new vendor wording can make it delete something it should not.
 */
function looksLikeDuplicate(err) {
  return /already|duplicate|exist/i.test(String(err?.message ?? ''));
}

/**
 * A vendor's refusal, in words that name the thing to do about it.
 *
 * The vendor's own sentence is kept -- it is the ground truth and the thing to
 * quote at a supplier -- and what is added is the part only this portal knows:
 * which field it means here, and where somebody types it.
 *
 * The serial is the one that matters in practice. Yealink's RPS record is a
 * MAC *and* a Machine ID, the number on the label underneath the phone, and an
 * account configured to require it answers "the serial number is empty". That
 * is accurate and leads nowhere: it does not say the field lives on the device
 * record in this portal, it does not say the number is on the sticker, and it
 * does not say that filling it in is enough because the sweep will pick the
 * row up again on its own.
 *
 * Deliberately *not* pre-empted by refusing to register a handset with no
 * serial. Not every Yealink account requires one -- devices that predate the
 * field register perfectly well on most -- and turning one form field into an
 * estate that stops provisioning is a far worse failure than a clear message.
 * See "a device recorded before serials were collected still registers".
 */
export function redirectFailure(message, { serial = '' } = {}) {
  const said = String(message ?? '').trim();
  if (looksLikeMissingSerial(said)) {
    // Two different situations answer to the same vendor sentence, and the
    // advice for one is wrong for the other. This used to say "no serial
    // number recorded here" whatever the row held, which sent an operator
    // back to type in a number that was already there -- twice, and then to
    // report that the portal "keeps losing" it.
    if (String(serial ?? '').trim()) {
      return (
        `${said} -- yet a serial number is recorded here (${String(serial).trim()}), so either this `
        + 'refusal is from before it was saved and nothing has been sent since, or it went out under '
        + 'a field the vendor does not read. Run scripts/phone-doctor.mjs --register <mac> to see '
        + 'which: it sends the registration now and prints the request and the answer.'
      );
    }
    return (
      `${said} -- this handset has no serial number recorded here. It is on the label underneath `
      + 'the phone, printed as SN or Machine ID; add it to the device under Devices and this will '
      + 'register itself within the quarter hour, without anything being pressed.'
    );
  }
  return said;
}

/**
 * Whether an existing server entry is the one we would have made.
 *
 * The URL alone used to decide, and that was enough while the credential on
 * the entry was fixed. It is not: an entry created before the credential
 * became the account's carries some individual handset's password, and reusing
 * it means the vendor keeps handing that out -- every phone but one is
 * redirected correctly and then refused, which is indistinguishable from a
 * redirect that never happened.
 *
 * The username is only compared when the cloud actually returns one. Treating
 * an absent field as a mismatch would create a fresh entry on every single
 * registration, which is precisely the runaway that matching on URL exists to
 * prevent -- so when they do not tell us, we reuse, exactly as before.
 */
function serverMatches(row, url, user) {
  if (!sameProvisioningUrl(serverUrlOf(row), url)) return false;
  const theirs = String(serverAuthOf(row) || '');
  if (!theirs || !user) return true;
  return theirs === String(user);
}

/**
 * The simulated service, for tests and for a fresh install with no vendor
 * account. It remembers what it was told in memory so the portal can be walked
 * end to end -- register, see it registered, unregister -- and marks
 * everything so nothing mistakes it for a phone that will really find its way
 * home.
 */
export class SimulatedRedirect {
  get vendor() {
    return 'simulated';
  }

  constructor() {
    this.registered = new Map();
  }

  async register({ mac, url }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    this.registered.set(mac, { url, at: Date.now() });
    return { ok: true, simulated: true, mac, url };
  }

  async unregister({ mac }) {
    return { ok: this.registered.delete(mac), simulated: true, mac };
  }

  async listDevices() {
    return [...this.registered.entries()].map(([mac, held]) => ({
      mac,
      model: 'simulated',
      groupName: held.url,
    }));
  }

  async test() {
    return { ok: true, simulated: true, detail: 'Simulated redirection service — no phone is really registered.' };
  }
}

/**
 * Yealink's RPS / device-management cloud.
 *
 * Written to Yealink's published open API -- the Alibaba API Gateway signing
 * scheme in lib/yealink-sig.js, and the RPS server/device endpoints below --
 * and it has not been run against a live account here, because there is none
 * to run it against. So two things are true of it by design:
 *
 *   - the base URL and every path is configurable. Yealink runs regional
 *     clouds and has revised these paths across API versions, and an operator
 *     whose account differs should be able to correct a URL rather than wait
 *     for a code change.
 *   - test() exists and the operator is pointed at it. It makes one real,
 *     cheap, authenticated call, so "the signature is wrong" or "this key is
 *     for the EU cloud" is discovered against the live service the moment the
 *     account is set up, not months later at a customer site.
 *
 * The model Yealink uses is a *server* (a provisioning URL plus its
 * credentials) that devices are assigned to. So registering a phone is two
 * steps -- ensure a server exists for this account's URL, then point the MAC
 * at it -- and this keeps one server per URL rather than one per phone, which
 * is what stops a thousand-handset account from becoming a thousand near
 * identical server entries in the console.
 */
export class YealinkRedirect {
  get vendor() {
    return 'yealink';
  }

  constructor({ keyId, secret, baseUrl } = {}) {
    this.keyId = keyId;
    this.secret = secret;
    // Yealink's own reference client and their Postman collection both use
    // https://dm.yealink.com, no port. The previous default here was
    // api-dm.yealink.com:8443, taken from a docs page; that host and port
    // appear in some of their material and answer for some accounts, so it is
    // kept as a probe candidate rather than as the default.
    //
    // Regional clouds exist besides, and a key issued in one is refused in
    // another exactly as though it were wrong -- so this is a default, not a
    // fact, and `npm run yealink-rps -- --probe` tries the known candidates
    // with the real key and says which one this account answers on.
    this.baseUrl = (baseUrl || process.env.YEALINK_RPS_BASE_URL || 'https://dm.yealink.com').replace(/\/+$/, '');
    // v1. The paths were written as v2 from inference and Yealink's published
    // API is v1 throughout -- a v2 path answers 404, which surfaces as the
    // non-JSON branch below rather than as anything naming the version.
    this.paths = {
      serverList: process.env.YEALINK_RPS_SERVER_LIST || '/api/open/v1/server/list',
      serverAdd: process.env.YEALINK_RPS_SERVER_ADD || '/api/open/v1/server/add',
      deviceAdd: process.env.YEALINK_RPS_DEVICE_ADD || '/api/open/v1/device/add',
      deviceDelete: process.env.YEALINK_RPS_DEVICE_DELETE || '/api/open/v1/device/delete',
      // Asks whether Yealink knows a MAC at all. Worth its own call: a phone
      // bought outside your Yealink channel is not in your account, and
      // "device/add refused" does not distinguish that from a bad key.
      deviceCheck: process.env.YEALINK_RPS_DEVICE_CHECK || '/api/open/v1/device/checkMac',
      // Everything this account holds, for the platform console. Configurable
      // like the rest and, unlike the rest, not exercised by anything else --
      // so if this path is wrong for an account it fails only here, loudly,
      // rather than affecting a registration.
      deviceList: process.env.YEALINK_RPS_DEVICE_LIST || '/api/open/v1/device/list',
    };
  }

  async #call(method, path, { query = {}, body = null } = {}) {
    if (!this.keyId || !this.secret) {
      throw new HttpError(500, 'Yealink RPS is selected but its access key is not set');
    }
    // Serialised once. The Content-MD5 is over these exact bytes, so anything
    // that re-serialised the object between signing and sending would change
    // the digest and nothing anywhere would say so.
    const payload = body ? JSON.stringify(body) : '';
    const headers = signedHeaders({
      method,
      path,
      keyId: this.keyId,
      secret: this.secret,
      query,
      body: payload,
    });

    const qs = new URLSearchParams(query).toString();
    const url = `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
    this.lastRequest = { method, url, headers, body: payload };
    traceRequest('Yealink RPS', method, url, payload);

    let res;
    try {
      res = await vendorFetch(this.vendor, url, {
        method,
        headers,
        signal: deadline(),
        ...(payload ? { body: payload } : {}),
      });
    } catch (err) {
      // A reachability problem says nothing about the account, so it must not
      // be recorded as one -- it is worth trying again, a wrong key is not.
      throw new HttpError(502, `Could not reach Yealink (${this.baseUrl}): ${err.message}`, { retry: true });
    }

    const text = await res.text();
    traceResponse('Yealink RPS', res.status, text);
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // HTML from a proxy, or an error page: the status and a snippet are more
      // use than a parse error that hides both.
      throw new HttpError(502, `Yealink returned a non-JSON response (${res.status}): ${text.slice(0, 200)}`);
    }

    // Yealink's envelope has shifted across versions between {ret,error} and
    // {code,msg}; a success is 0 in whichever field carries it. Read both, and
    // carry the vendor's own words rather than inventing a message.
    const code = json.ret ?? json.code ?? (res.ok ? 0 : res.status);
    const message = json.error || json.msg || json.message || '';
    if (code !== 0) {
      throw new HttpError(502, message || `Yealink refused the request (code ${code})`, {
        vendor_code: code,
        // The HTTP status as well as their code. The two say different things
        // -- a 200 carrying a non-zero code is the API refusing the call,
        // while a 401 or 403 is the gateway refusing the credentials before
        // the API saw it -- and telling them apart is most of diagnosing this.
        http_status: res.status,
        // Which call it was. "Invalid request header" with no path attached
        // sends somebody checking the wrong one of five endpoints.
        path,
      });
    }
    return json.data ?? json.result ?? json;
  }

  /** The server entry for this URL, created once and reused. */
  async #ensureServer({ url, user, password }) {
    // POST, not GET. Yealink's own Postman collection posts to server/list
    // with a body; asking for it with GET returns something that is not the
    // list, and the "no server matched" path then silently creates a second
    // entry on every registration.
    const list = await this.#call('POST', this.paths.serverList, { body: { key: '' } }).catch(() => null);
    const rows = Array.isArray(list) ? list : (list?.list ?? list?.servers ?? []);
    const found = (rows || []).find((s) => serverMatches(s, url, user));
    if (found) return String(found.id ?? found.server_id);

    const made = await this.#call('POST', this.paths.serverAdd, {
      body: {
        // Yealink names this field `url` in current docs and `server_url` in
        // older ones; send both so the field it reads is present either way.
        url,
        server_url: url,
        server_name: redirectServerName({ url, user }),
        // The credentials the phone will present back to us. Both spellings,
        // same reason.
        username: user || '',
        password: password || '',
        provision_username: user || '',
        provision_password: password || '',
      },
    });
    const id = made.id ?? made.server_id ?? made.serverId;
    if (!id) throw new HttpError(502, 'Yealink created a server without returning an id');
    return String(id);
  }

  /** @param replace  See YmcsRedirect.register -- same reasoning, same order. */
  /* eslint-disable-next-line no-unused-vars -- kept for the callers' sake; see below. */
  async register({ mac, url, user, password, model, serial, replace = false }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    const serverId = await this.#ensureServer({ url, user, password });
    try {
      await this.#addDevice({ mac, serverId, model, serial });
      return { ok: true, mac, url, server_id: serverId };
    } catch (err) {
      // Not gated on `replace`, and that is the point of it.
      //
      // `replace` says only what *this portal's row* believes. The vendor
      // refusing the add as a duplicate is the vendor itself saying a record
      // exists, which is better evidence than our own guess -- and gating on
      // the row meant a MAC the vendor already held could never be reconciled
      // at all. Phones bought through a Yealink or Fanvil channel are often
      // already in the account when they arrive, so the very first add is
      // refused, the row is written `failed`, and every later attempt reads
      // that row, declines to replace, and fails identically. Reported from a
      // live deployment as zero-touch stuck on "resource already exists" with
      // Retry doing nothing.
      //
      // The two conditions that actually make this safe are still both here
      // and still both required: the refusal has to be about a record that
      // already exists, and the vendor has to confirm it holds this MAC. They
      // are what stopped an unrelated refusal deleting a device, and nothing
      // below is reached without them.
      if (err.details?.retry) throw err;
      // Only when the refusal is about a duplicate and Yealink really does
      // hold this MAC -- see YmcsRedirect.register for what deleting on a
      // guess cost.
      if (!looksLikeDuplicate(err)) throw err;
      const held = await this.checkMac(mac).catch(() => ({ known: false }));
      if (!held.known) throw err;
      await this.unregister({ mac });
      await this.#addDevice({ mac, serverId, model, serial });
      return { ok: true, mac, url, server_id: serverId, replaced: true };
    }
  }

  async #addDevice({ mac, serverId, model, serial }) {
    await this.#call('POST', this.paths.deviceAdd, {
      body: {
        mac,
        server_id: serverId,
        // The serial from the sticker -- Yealink's second identifier for the
        // same handset, and the one a pre-2018 phone will not redirect
        // without. Both spellings, as with the server fields above, and only
        // when we have one.
        ...(serial ? { sn: serial, device_sn: serial } : {}),
        // Yealink wants a model on the device; it is cosmetic in the console
        // but rejected as missing on some tenants, so it is sent when known.
        ...(model ? { device_model: model } : {}),
      },
    });
  }

  async unregister({ mac }) {
    if (!mac) return { ok: false };
    await this.#call('POST', this.paths.deviceDelete, { body: { mac } });
    return { ok: true, mac };
  }

  /** Whether Yealink has this MAC in the account at all. */
  async checkMac(mac) {
    if (!mac) return { known: false, detail: 'no MAC given' };
    const found = await this.#call('GET', this.paths.deviceCheck, { query: { mac } });
    // Their answer shape varies; anything truthy that is not an explicit
    // negative counts as known, and the raw answer is carried for the report.
    const known = found === true || found?.exist === true || found?.result === true ||
      (typeof found === 'object' && found !== null && Object.keys(found).length > 0 && found.exist !== false);
    // `known: false` is "nothing here says they hold it", which is what the
    // check after registering wants: anything short of a yes is a failure.
    // It is not "they said they do not". An answer with no verdict in it is
    // also not known, and a caller about to treat a failed removal as done
    // needs the difference. `absent` is only ever their explicit no.
    const absent = found === false || found?.exist === false || found?.result === false;
    return { known, absent, detail: found };
  }

  /** The server entries Yealink holds, for the link check. */
  async listServers() {
    const list = await this.#call('POST', this.paths.serverList, { body: { key: '' } });
    return Array.isArray(list) ? list : (list?.list ?? list?.servers ?? []);
  }

  /**
   * Every device in the account, for the platform console.
   *
   * The body is the paged-list shape Yealink's own RPS demo uses --
   * `ServerProtocol.GetPagedList.Input` is `{key, status, limit, skip,
   * autoCount}`, and server/list is posted with exactly that. So the shape
   * here is not a guess; it is the one this API takes for a list.
   *
   * The *path* is. Yealink's demo ships only server/list and device/checkMac,
   * and their JSON API document is not reachable from this environment, so
   * `device/list` is inferred from `server/list` rather than read. That is why
   * it has its own env override and why the console has a second way to answer
   * the same question: see checkMac and vendorDevicesFor(). A wrong path here
   * costs the orphan half of one screen, not a registration.
   */
  async listDevices({ limit = 2000 } = {}) {
    const per = 500;
    const rows = [];
    while (rows.length < limit) {
      const page = await this.#call('POST', this.paths.deviceList, {
        body: { key: '', skip: rows.length, limit: per, autoCount: true },
      });
      const batch = Array.isArray(page) ? page : (page?.list ?? page?.devices ?? page?.data ?? []);
      rows.push(...batch);
      // The caller's limit is the bound that has to hold: a cloud that ignored
      // `skip` would answer a full page for ever.
      if (batch.length < per) break;
    }
    return rows.slice(0, limit);
  }

  async test() {
    // The cheapest authenticated call there is: list the servers. It touches
    // signing, the key, and the region all at once, and returns nothing
    // sensitive.
    const rows = await this.listServers();
    return { ok: true, detail: `Yealink accepted the key. ${(rows || []).length} server(s) configured.` };
  }
}

/**
 * Yealink Management Cloud Service (YMCS), which is a different product.
 *
 * -------------------------------------------------------------------------
 * There are two Yealink clouds and they share almost nothing but a vendor
 * name. Telling them apart is the whole of this class:
 *
 *   RPS JSON API      dm.yealink.com / api-dm.yealink.com:8443
 *                     per-request HMAC over X-Ca-* headers -- YealinkRedirect
 *
 *   YMCS              {us,eu,au}-api.ymcs.yealink.com
 *                     OAuth2 client credentials, Bearer token -- this class
 *
 * An account on one is not an account on the other. Pointing the HMAC driver
 * at a YMCS host produces HTTP 401, code 500401, "Invalid request header" --
 * which reads like a signing bug and is not one: YMCS is looking for an
 * Authorization header and finding X-Ca-Signature. That message is why the
 * signer was rewritten twice before the host was read properly, and it is
 * worth writing down that no amount of correcting the signature could ever
 * have fixed it.
 *
 * The exchange, from Yealink's V4 open API as implemented by the n8n
 * community node (github.com/dszp/n8n-nodes-yealinkymcs):
 *
 *   POST {base}/v2/token
 *     Authorization: Basic base64(accessKeyId:accessKeySecret)
 *     timestamp: {ms}    nonce: {32 hex}
 *     {"grant_type":"client_credentials"}
 *   -> { access_token, ... }
 *
 * and then every call carries `Authorization: Bearer {token}` with its own
 * fresh timestamp and nonce -- YMCS refuses a repeated nonce with code 500403,
 * so they cannot be hoisted out and reused with the token.
 * -------------------------------------------------------------------------
 */
export class YmcsRedirect {
  get vendor() {
    return 'ymcs';
  }

  constructor({ keyId, secret, baseUrl } = {}) {
    this.keyId = keyId;
    this.secret = secret;
    this.baseUrl = (baseUrl || process.env.YMCS_BASE_URL || 'https://us-api.ymcs.yealink.com')
      .replace(/\/+$/, '');
    this.token = null;
    this.tokenExpires = 0;
  }

  /** A fresh 32-hex nonce. Reusing one inside the window is refused as a replay. */
  #nonce() {
    return randomBytes(16).toString('hex');
  }

  /** The headers every YMCS request carries, token aside. */
  #common() {
    return {
      'Content-Type': 'application/json',
      timestamp: String(Date.now()),
      nonce: this.#nonce(),
    };
  }

  /**
   * A bearer token, fetched once and reused until it is nearly expired.
   *
   * The 60-second margin is not tidiness: a token that expires between the
   * check and the call fails as a 401, which is indistinguishable from a
   * revoked key on the screen it reaches.
   */
  async #accessToken(force = false) {
    if (!force && this.token && Date.now() < this.tokenExpires) return this.token;
    if (!this.keyId || !this.secret) {
      throw new HttpError(500, 'YMCS is selected but its access key is not set');
    }

    const basic = Buffer.from(`${this.keyId}:${this.secret}`).toString('base64');
    const url = `${this.baseUrl}/v2/token`;
    const body = JSON.stringify({ grant_type: 'client_credentials' });
    this.lastRequest = {
      method: 'POST',
      url,
      // The credential is redacted rather than omitted, so the diagnostic can
      // show the shape of the request without printing the secret.
      headers: { ...this.#common(), Authorization: 'Basic <redacted>' },
      body,
    };

    let res;
    try {
      res = await vendorFetch(this.vendor, url, {
        method: 'POST',
        headers: { ...this.#common(), Authorization: `Basic ${basic}` },
        signal: deadline(),
        body,
      });
    } catch (err) {
      throw new HttpError(502, `Could not reach YMCS (${this.baseUrl}): ${err.message}`, { retry: true });
    }

    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new HttpError(502, `YMCS returned a non-JSON response (${res.status}): ${text.slice(0, 200)}`);
    }
    const token = json.access_token ?? json.accessToken ?? json.data?.access_token;
    if (!token) {
      throw new HttpError(502, ymcsMessage(json) || `YMCS refused the access key (${res.status})`, {
        vendor_code: json.code ?? null,
        http_status: res.status,
        path: '/v2/token',
      });
    }
    this.token = token;
    // expires_in is seconds. Default to an hour if they stop sending it.
    const seconds = Number(json.expires_in ?? json.expiresIn ?? 3600);
    this.tokenExpires = Date.now() + Math.max(0, seconds - 60) * 1000;
    return this.token;
  }

  async #call(method, path, body, { retried = false } = {}) {
    const token = await this.#accessToken();
    const url = `${this.baseUrl}${path}`;
    // YMCS answers a bodyless POST with 412 but accepts {} and applies its own
    // defaults, so an empty object has to go out as literally "{}".
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { ...this.#common(), Authorization: `Bearer ${token}` };
    this.lastRequest = {
      method,
      url,
      headers: { ...headers, Authorization: 'Bearer <redacted>' },
      body: payload ?? '',
    };
    traceRequest('YMCS', method, url, payload);

    let res;
    try {
      res = await vendorFetch(this.vendor, url, { method, headers, signal: deadline(), ...(payload ? { body: payload } : {}) });
    } catch (err) {
      throw new HttpError(502, `Could not reach YMCS (${this.baseUrl}): ${err.message}`, { retry: true });
    }

    // A token can expire mid-flight or be invalidated at the far end. One
    // silent retry with a fresh one, then the error stands -- retrying twice
    // on a genuinely bad key is just a slower refusal.
    if (res.status === 401 && !retried) {
      this.token = null;
      return this.#call(method, path, body, { retried: true });
    }

    const text = await res.text();
    traceResponse('YMCS', res.status, text);
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new HttpError(502, `YMCS returned a non-JSON response (${res.status}): ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      throw new HttpError(502, ymcsMessage(json) || `YMCS refused the request (${res.status})`, {
        vendor_code: json.code ?? null,
        http_status: res.status,
        path,
        // Which fields the refusal is about, as YMCS names them. Kept
        // structurally rather than read back out of the sentence, because
        // "is this about the serial" is a decision that deletes nothing or
        // retries nothing depending on the answer -- see #addDevice.
        fields: Array.isArray(json.details) ? json.details.map((d) => String(d?.field ?? '')) : [],
      });
    }
    return json;
  }

  /** The server entry for this URL, created once and reused. */
  async #ensureServer({ url, user, password }) {
    const list = await this.#call('POST', '/v2/rps/listServers', {
      skip: 0,
      limit: 500,
      autoCount: true,
    }).catch(() => null);
    const rows = list?.data ?? list?.list ?? [];
    const found = (rows || []).find((s) => serverMatches(s, url, user));
    if (found) return String(found.id ?? found.serverId);

    const made = await this.#call('POST', '/v2/rps/servers', {
      serverName: redirectServerName({ url, user }),
      url,
      ...(user ? { authName: user } : {}),
      ...(password ? { password } : {}),
    });
    const id = made.id ?? made.data?.id ?? made.serverId;
    if (!id) throw new HttpError(502, 'YMCS created a server without returning an id');
    return String(id);
  }

  /**
   * One device record, with the serial dropped if YMCS will not take the field.
   *
   * The field name is the one thing here that could not be verified against a
   * live account, and getting it wrong must not be able to stop a phone being
   * redirected at all. If YMCS *answered* and refused the serial field by
   * name, try once more without it: a handset pointed here without its
   * Machine ID is a smaller problem than an estate that stops registering
   * because of a spelling.
   *
   * Only on an answer, never on a network failure -- retrying a timeout
   * without a field diagnoses nothing and doubles the wait. And only on a
   * refusal that is *about the serial field*. This used to retry on any
   * refusal at all, and a live account showed what that costs: YMCS answered
   * "Resource already exists" for a MAC it held, the retry went out without
   * the serial, YMCS -- which checks the serial before the duplicate -- then
   * answered "sn: Can not be empty", and that second answer was recorded on
   * the row. The operator read that the serial was missing, of a phone whose
   * serial was on the screen; the replace path, which was the right answer,
   * was never reached because the duplicate refusal had been swapped for
   * another one. A refusal that is not about the serial stands as itself.
   */
  async #addDevice({ mac, serverId, serial }) {
    try {
      await this.#call('POST', '/v2/rps/devices', {
        mac,
        serverId,
        ...(serial ? { [YMCS_SERIAL_FIELD]: serial } : {}),
      });
      return {};
    } catch (err) {
      if (!serial || err.details?.retry) throw err;
      // The fallback is for a field YMCS did not *recognise*. It must not fire
      // when YMCS is refusing because the serial is *required*: retrying
      // without it is a second call guaranteed to be refused exactly as the
      // first was, and if it somehow succeeded it would register the handset
      // without the number the account demands. Let the real reason stand.
      if (looksLikeMissingSerial(err.message)) throw err;
      if (!refusesSerialField(err)) throw err;
      try {
        await this.#call('POST', '/v2/rps/devices', { mac, serverId });
      } catch {
        // The first answer is the one about what was actually sent; the
        // second is about a request this made up. Report the first.
        throw err;
      }
      return {
        // Carried back rather than swallowed. The phone is redirected, so this
        // is not a failure -- but a pre-2018 handset needs the Machine ID and
        // will refuse without it, and nothing else would ever say why.
        warning:
          `YMCS refused "${YMCS_SERIAL_FIELD}" (${err.message}), so ${mac} is registered without its `
          + 'serial number. Set YMCS_SERIAL_FIELD to the name your account uses.',
      };
    }
  }

  /**
   * @param replace  A hint from the caller that this MAC is expected to have a
   *   record already. It is no longer what *permits* the replacement, and the
   *   distinction cost a live deployment its zero-touch: it is set from this
   *   portal's own `redirect_status`, so a MAC the vendor already held was
   *   refused on the very first add, written `failed`, and then read back as
   *   "not registered, so do not replace" by every attempt after it. Stuck for
   *   good, with Retry doing nothing. Phones bought through a vendor channel
   *   frequently arrive already in the account, so this was not an edge case.
   *
   *   What permits the replacement is the vendor's own answer: the add is
   *   tried, and only if YMCS refuses it *because a record is already there*,
   *   and only if YMCS then confirms it holds the MAC, is the old one removed
   *   and a new one put in its place.
   *
   * That last clause is load-bearing and was missing. Any refusal used to be
   * treated as "it must already exist", so a MAC the add was failing on for an
   * entirely different reason -- a rejected field, a permission, an outage --
   * got deleted and then not re-added, because the second add failed exactly
   * like the first. Editing a phone made it vanish from the vendor's console
   * altogether: strictly worse than the stale record the replacement was for.
   *
   * So the question is asked rather than assumed. If YMCS does not hold this
   * MAC, the refusal is about something else and must stand with nothing
   * deleted. If the re-add still fails after a delete, the row is recorded
   * failed and the sweep puts it back within the quarter hour -- it is no
   * longer `registered`, so it comes back as a plain add.
   */
  async register({ mac, url, user, password, serial, replace = false }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    const serverId = await this.#ensureServer({ url, user, password });

    try {
      const { warning } = await this.#addDevice({ mac, serverId, serial });
      return { ok: true, mac, url, server_id: serverId, ...(warning ? { warning } : {}) };
    } catch (err) {
      // Not gated on `replace`, and that is the point of it.
      //
      // `replace` says only what *this portal's row* believes. The vendor
      // refusing the add as a duplicate is the vendor itself saying a record
      // exists, which is better evidence than our own guess -- and gating on
      // the row meant a MAC the vendor already held could never be reconciled
      // at all. Phones bought through a Yealink or Fanvil channel are often
      // already in the account when they arrive, so the very first add is
      // refused, the row is written `failed`, and every later attempt reads
      // that row, declines to replace, and fails identically. Reported from a
      // live deployment as zero-touch stuck on "resource already exists" with
      // Retry doing nothing.
      //
      // The two conditions that actually make this safe are still both here
      // and still both required: the refusal has to be about a record that
      // already exists, and the vendor has to confirm it holds this MAC. They
      // are what stopped an unrelated refusal deleting a device, and nothing
      // below is reached without them.
      if (err.details?.retry) throw err;
      // Two conditions, both required, and both erring toward doing nothing.
      // The refusal has to actually be about a record that already exists, and
      // YMCS has to confirm it holds this MAC. A checkMac that itself fails
      // answers "no", which leaves the existing record alone.
      if (!looksLikeDuplicate(err)) throw err;
      const held = await this.checkMac(mac).catch(() => ({ known: false }));
      if (!held.known) throw err;

      await this.unregister({ mac });
      const { warning } = await this.#addDevice({ mac, serverId, serial });
      return { ok: true, mac, url, server_id: serverId, replaced: true, ...(warning ? { warning } : {}) };
    }
  }

  async unregister({ mac }) {
    if (!mac) return { ok: false };
    await this.#call('POST', '/v2/rps/deleteDevices', { ids: [mac], idType: 'mac' });
    return { ok: true, mac };
  }

  /** Whether YMCS holds this MAC in the RPS list at all. */
  async checkMac(mac) {
    if (!mac) return { known: false, detail: 'no MAC given' };
    const found = await this.#call('POST', '/v2/rps/listDevices', {
      filter: { mac },
      skip: 0,
      limit: 1,
      autoCount: true,
    });
    // An answer with no list in it says nothing either way: not known, and
    // not confirmed absent. Only a list that came back empty is YMCS saying
    // it does not hold the MAC.
    const rows = Array.isArray(found?.data) ? found.data : null;
    return { known: Boolean(rows?.length), absent: rows !== null && rows.length === 0, detail: found };
  }

  /**
   * Every device in the account, for the platform console.
   *
   * Paged with `skip`, and bounded twice: by the caller's limit and by a page
   * that comes back short. A cloud that ignored `skip` and answered the same
   * rows forever would otherwise loop until something ran out of memory, so
   * the limit is the one that has to hold, not the short page.
   */
  async listDevices({ limit = 2000 } = {}) {
    const per = 500;
    const rows = [];
    while (rows.length < limit) {
      const page = await this.#call('POST', '/v2/rps/listDevices', {
        skip: rows.length,
        limit: per,
        autoCount: true,
      });
      const batch = page?.data ?? [];
      rows.push(...batch);
      if (batch.length < per) break;
    }
    return rows.slice(0, limit);
  }

  /** The server entries YMCS holds, for the link check. */
  async listServers() {
    const list = await this.#call('POST', '/v2/rps/listServers', {
      skip: 0,
      limit: 500,
      autoCount: true,
    });
    return list?.data ?? list?.list ?? [];
  }

  async test() {
    const list = await this.#call('POST', '/v2/rps/listServers', {
      skip: 0,
      limit: 1,
      autoCount: true,
    });
    const total = list?.total ?? (list?.data ?? []).length;
    return { ok: true, detail: `YMCS accepted the key. ${total} RPS server(s) configured.` };
  }
}

/** YMCS's error envelope: { code, requestId, message, details:[{field,message}] }. */
/**
 * Whether a YMCS refusal is about the serial field itself -- the field named
 * in its details, or, for an envelope without details, in its sentence.
 *
 * Exported for the test that pins the distinction. A refusal about the MAC
 * ("Resource already exists", field = the MAC), the server, or a permission
 * is not about the serial, however the sentence reads.
 */
export function refusesSerialField(err) {
  const fields = err?.details?.fields;
  if (Array.isArray(fields) && fields.length) {
    return fields.some((f) => String(f).toLowerCase() === YMCS_SERIAL_FIELD.toLowerCase());
  }
  return new RegExp(`(^|\\W)${YMCS_SERIAL_FIELD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\W|$)`, 'i')
    .test(String(err?.message ?? ''));
}

function ymcsMessage(json) {
  if (!json) return '';
  const detail = Array.isArray(json.details)
    ? json.details.map((d) => `${d.field}: ${d.message}`).join('; ')
    : '';
  return [json.message || json.msg || '', detail].filter(Boolean).join(' -- ');
}

/**
 * Fanvil's Device Provisioning Service (FDPS).
 *
 * -------------------------------------------------------------------------
 * Written to the FDPS OpenAPI document, and shaped by the one way Fanvil
 * differs from both Yealink clouds.
 *
 * Yealink's model is a *server*: a provisioning URL and the credentials that
 * go with it, which devices are then assigned to. Fanvil's is a
 * *configuration group*, which is the same idea with the URL taken apart --
 * the group holds `pfProt` (the protocol as a number), `pfIp` (the address)
 * and `pfPort` separately, plus `apUsername`/`apPassword`, the credentials the
 * phone presents when it fetches its file.
 *
 * So this driver puts the URL back together in their vocabulary rather than
 * sending it whole, and the shape of that translation is in fanvilServerParts.
 *
 * The exchange:
 *
 *   POST {base}/oapi/oauth/token
 *     {"grantType":"client_credentials","clientId":...,"clientSecret":...}
 *   -> {"code":200,"msg":"success","data":{"access_token":...,"expires_in":7200}}
 *
 * and then every call carries `Authorization: Bearer {access_token}`. There is
 * no nonce and no per-request signature -- unlike either Yealink cloud.
 *
 * Note the envelope: success is code **200**, not 0. Reading it as Yealink's
 * would make every successful call look like a refusal, and every refusal
 * (code 400, 401, 403) look like a success.
 * -------------------------------------------------------------------------
 */
/**
 * What FDPS will take in `apPassword`, from the refusal it sends back:
 * "apPassword exceeds maximum limit of 22". Kept beside the driver that has to
 * honour it; what the portal *generates* is VENDOR_PASSWORD_MAX, which is
 * lower so there is room for the next cloud's limit.
 */
export const FANVIL_AP_PASSWORD_MAX = 22;

/**
 * The phone's Update Mode, as FDPS stores it on a group: `pfMode`.
 *
 * A group carries the handset's whole Auto Provision page, not only the five
 * fields this driver used to write, and FDPS fills the rest in itself. Read
 * back from a live account, a group made here held pfMode=0 -- Disable --
 * so every phone in it was redirected, bound, handed the right address, and
 * told never to fetch from it. From every screen on this side that was a
 * redirect that had never happened.
 *
 * 1 is Update After Reboot, and it is not from a manual: the same group was
 * edited to "Update After Reboot" in the Fanvil console and read back, and
 * 0 had become 1. It is what every group is created with from now on. The
 * environment override exists for the day a firmware wants a different
 * number, and for nothing else.
 */
export const FANVIL_PF_MODE_DISABLED = '0';
export const FANVIL_PF_MODE_AFTER_REBOOT = '1';

/**
 * Whether the phone keeps the download username and password FDPS hands it:
 * `apSaveAuto`, the "Save Auto Provision Information" switch on the phone's
 * Auto Provision page.
 *
 * The second field FDPS filled in for us, found the same way as the first.
 * With the update mode written, the live phone reached the portal for the
 * first time -- and asked with no credentials at all, so it was refused 401.
 * The group carried apSaveAuto=0: the phone had been given the account's
 * credentials, and by the time it rebooted into its fetch had forgotten them.
 * 1 keeps them. Fanvil documents the switch as storing the auto-provision
 * username and password on the phone so they need not be entered again.
 */
export const FANVIL_AP_SAVE_AUTO = '1';

/**
 * The Update Mode written into every group this driver creates: Update After
 * Reboot, unless FANVIL_PF_MODE in server/.env says otherwise.
 *
 * Anything but a small number is refused rather than sent: a value Fanvil
 * does not recognise is not an error on their side, it is a mode the phone
 * silently applies as something else.
 */
export function fanvilUpdateMode() {
  const raw = String(process.env.FANVIL_PF_MODE ?? '').trim();
  if (!raw) return FANVIL_PF_MODE_AFTER_REBOOT;
  if (!/^\d{1,2}$/.test(raw)) {
    throw new HttpError(
      500,
      `FANVIL_PF_MODE is "${raw}", and Fanvil's update mode is a number: ${FANVIL_PF_MODE_AFTER_REBOOT} is `
        + '"Update After Reboot", which is the default and almost certainly what you want. Leave it unset, '
        + 'or set it to the number FDPS shows as pfMode on a group edited to the mode you need. Nothing '
        + 'has been sent to Fanvil.',
    );
  }
  return raw;
}

/**
 * Everything the portal writes into a configuration group, except the
 * password. This is the group's identity: fanvilGroupName hashes it, so that
 * any change to what the portal writes -- a field it did not use to set, a
 * value it now sets differently -- is a new group rather than an old one
 * that FDPS will not let anybody edit.
 */
export function fanvilGroupFields({ url, user = '', mode }) {
  return {
    ...fanvilServerParts(url),
    pfMode: mode,
    apSaveAuto: FANVIL_AP_SAVE_AUTO,
    apUsername: user || '',
  };
}

export class FanvilRedirect {
  get vendor() {
    return 'fanvil';
  }

  constructor({ keyId, secret, baseUrl } = {}) {
    // Fanvil calls these clientId and clientSecret. They are the same two
    // fields the portal stores for every vendor, so they keep their names here
    // and are spelled Fanvil's way only on the wire.
    this.keyId = keyId;
    this.secret = secret;
    // Fanvil documents two regional servers and no global one:
    // fdps-eu.fanvil.com and fdps-hk.fanvil.com. An account exists on one of
    // them, and a key issued for the other is refused exactly as though it
    // were wrong -- so this is a default to be corrected, not a fact.
    this.baseUrl = (baseUrl || process.env.FANVIL_FDPS_BASE_URL || 'https://fdps-eu.fanvil.com')
      .replace(/\/+$/, '');
    this.token = null;
    this.tokenExpires = 0;
  }

  /**
   * A bearer token, fetched once and reused until it is nearly expired.
   *
   * The 60-second margin is the same one YmcsRedirect keeps and for the same
   * reason: a token that expires between the check and the call comes back as
   * a 401, which on screen is indistinguishable from a revoked key.
   */
  async #accessToken(force = false) {
    if (!force && this.token && Date.now() < this.tokenExpires) return this.token;
    if (!this.keyId || !this.secret) {
      throw new HttpError(500, 'Fanvil FDPS is selected but its client credentials are not set');
    }

    const url = `${this.baseUrl}/oapi/oauth/token`;
    const body = JSON.stringify({
      grantType: 'client_credentials',
      clientId: this.keyId,
      clientSecret: this.secret,
    });
    this.lastRequest = {
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/json' },
      // The shape of the request without the secret in it -- this is carried
      // into diagnostics, and the whole point of a diagnostic is that it can
      // be pasted somewhere.
      body: JSON.stringify({ grantType: 'client_credentials', clientId: this.keyId, clientSecret: '<redacted>' }),
    };

    let res;
    try {
      res = await vendorFetch(this.vendor, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: deadline(),
        body,
      });
    } catch (err) {
      throw new HttpError(502, `Could not reach Fanvil (${this.baseUrl}): ${err.message}`, { retry: true });
    }

    const json = await fanvilJson(res, '/oapi/oauth/token');
    const data = json.data ?? {};
    const token = data.access_token ?? data.accessToken ?? json.access_token;
    if (!token) {
      throw new HttpError(502, json.msg || json.message || `Fanvil refused the client credentials (${res.status})`, {
        vendor_code: json.code ?? null,
        http_status: res.status,
        path: '/oapi/oauth/token',
      });
    }
    this.token = token;
    const seconds = Number(data.expires_in ?? data.expiresIn ?? 7200);
    this.tokenExpires = Date.now() + Math.max(0, seconds - 60) * 1000;
    return this.token;
  }

  async #call(method, path, { query = {}, body = undefined, retried = false } = {}) {
    const token = await this.#accessToken();
    const qs = new URLSearchParams(query).toString();
    const url = `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    this.lastRequest = {
      method,
      url,
      headers: { ...headers, Authorization: 'Bearer <redacted>' },
      body: payload ?? '',
    };
    traceRequest('Fanvil FDPS', method, url, payload);

    let res;
    try {
      res = await vendorFetch(this.vendor, url, { method, headers, signal: deadline(), ...(payload ? { body: payload } : {}) });
    } catch (err) {
      throw new HttpError(502, `Could not reach Fanvil (${this.baseUrl}): ${err.message}`, { retry: true });
    }

    // One silent retry with a fresh token, then the refusal stands -- retrying
    // twice on a genuinely dead credential is only a slower no.
    if (res.status === 401 && !retried) {
      this.token = null;
      return this.#call(method, path, { query, body, retried: true });
    }

    const json = await fanvilJson(res, path);
    traceResponse('Fanvil FDPS', res.status, JSON.stringify(json));
    // Success is 200 in their envelope, and the envelope is the authority: FDPS
    // answers HTTP 200 carrying code 400 for a rejected field, so trusting the
    // status alone would read a refusal as a registration that worked.
    const code = Number(json.code ?? (res.ok ? 200 : res.status));
    if (code !== 200) {
      throw new HttpError(502, json.msg || json.message || `Fanvil refused the request (code ${code})`, {
        vendor_code: code,
        http_status: res.status,
        path,
      });
    }
    return json.data;
  }

  /** The group by that name, or null if Fanvil does not have one. */
  async #groupByName(groupName) {
    const found = await this.#call('GET', '/oapi/groups/byName', { query: { groupName } }).catch((err) => {
      // "No such group" is an answer, not a failure -- but a network problem
      // is not an answer, and treating one as "no group" would create a second
      // group every time the link flapped.
      if (err.details?.retry) throw err;
      return null;
    });
    if (!found || typeof found !== 'object') return null;
    return found.id ? found : null;
  }

  /**
   * The configuration group for this URL, created once and reused.
   *
   * Fanvil looks a group up by *name*, so the name has to be unique to the
   * account whose URL it carries -- see fanvilGroupName. Two accounts sharing
   * one name would mean the second account's phones being sent to the first
   * account's URL, where their MACs are unknown and every fetch is a 404: a
   * handset that redirects perfectly and comes up blank.
   *
   * Read back after creation rather than taken from the response. Fanvil
   * documents the group-add response as a bare result with no fields, so there
   * is no id in it to use, and the id is what a device is bound to.
   */
  async #ensureGroup({ url, user, password }) {
    // Read before anything is named or sent: a bad setting stops here.
    const mode = fanvilUpdateMode();
    const groupName = fanvilGroupName(url, { user, mode });
    const want = fanvilServerParts(url);

    /*
     * A backstop, not the fix.
     *
     * The fix is in ensureTenantCredentials, which replaces an over-long
     * account credential before any of this is reached -- automatically,
     * because telling somebody to do it by hand is an instruction I got wrong
     * twice, and the portal is better placed to carry it out than a person is.
     *
     * This stays because the check is cheap and the alternative is FDPS
     * answering
     *
     *     apPassword exceeds maximum limit of 22
     *
     * which names a field of Fanvil's and nothing anybody can see in this
     * portal, does not say the password is the account's provisioning
     * credential, and arrives on the Devices screen looking like Fanvil is
     * down. A driver handed a credential from somewhere that skipped the
     * replacement should say so in our own words.
     */
    if (String(password || '').length > FANVIL_AP_PASSWORD_MAX) {
      throw new HttpError(
        502,
        `Fanvil will not accept this account's provisioning password: it is `
          + `${String(password).length} characters and FDPS allows at most ${FANVIL_AP_PASSWORD_MAX}. `
          + 'A credential that long is replaced automatically before a registration is attempted, so '
          + 'reaching this means something handed the driver one directly. Nothing has been sent to '
          + 'Fanvil.',
      );
    }

    const existing = await this.#groupByName(groupName);
    if (existing) return this.#useGroup(existing, groupName, want, user);

    await this.#call('POST', '/oapi/groups', {
      body: {
        groupName,
        json: {
          // The address in pieces, the update mode without which the phone
          // never fetches, the switch without which it forgets the password
          // below, and the download username. See fanvilGroupFields.
          ...fanvilGroupFields({ url, user, mode }),
          // The password the phone presents back to us when it fetches its
          // file, with the username above. Fanvil's own field descriptions
          // call these the download username and password.
          //
          // Not optional in practice: provisioning-public.js requires HTTP
          // Basic from any handset whose account has a credential, so a group
          // without these is an estate of phones that are redirected correctly
          // and then answered 401.
          apPassword: password || '',
        },
      },
    });

    const made = await this.#groupByName(groupName);
    if (!made) {
      throw new HttpError(
        502,
        `Fanvil accepted the configuration group "${groupName}" but does not return it by name, so `
          + 'there is no group id to bind this phone to.',
      );
    }
    return this.#useGroup(made, groupName, want, user);
  }

  /**
   * Checks a group is really ours before anything is bound to it.
   *
   * The address is compared because binding a phone to somebody else's group
   * sends it somewhere else entirely -- so that is refused rather than
   * warned about. The download username is only reported, because a group
   * carrying the wrong one still points the phone here and the fix is a
   * console action this API has no endpoint for: FDPS can add and delete a
   * group but not edit one.
   *
   * Anything Fanvil does not tell us about counts as a match. Treating an
   * absent field as a mismatch would refuse to use a group on every
   * registration, which is worse than the thing being guarded against.
   */
  #useGroup(row, groupName, want, user) {
    const value = row.configGroupValue ?? row.json ?? {};
    const theirAddress = String(value.pfIp ?? '');
    if (theirAddress && theirAddress !== want.pfIp) {
      throw new HttpError(
        502,
        `Fanvil already has a configuration group named "${groupName}" pointing at ${theirAddress}, `
          + `not ${want.pfIp}. Nothing has been bound to it. Rename or delete that group in the Fanvil `
          + 'console and register again.',
      );
    }

    const theirUser = String(value.apUsername ?? '');
    const warnings = [];
    if (theirUser && user && theirUser !== user) {
      warnings.push(
        `Fanvil's configuration group "${groupName}" carries the download username "${theirUser}", but this `
          + `account provisions as "${user}". The phone will be sent here and then refused. FDPS has no `
          + 'endpoint for editing a group: delete it in the Fanvil console and register again.',
      );
    }
    /*
     * The update mode, which decides whether the address is ever used.
     *
     * A group carries more than the five fields this driver writes. Read back
     * from a live account, one created here held pfMode=0 -- the phone's
     * "Update Mode" under Static Provisioning Server, and 0 is Disable. FDPS
     * filled it in because nothing here set it, and the phone honoured it:
     * redirected, bound, handed the address, and told never to fetch. From
     * every screen on this side that was a redirect that had never happened.
     *
     * Every group is created with the mode now, and named for it, so this is
     * reached only for a group somebody has since edited in the Fanvil console
     * -- which is also where it is put right, since this API can add and
     * delete a group but not edit one.
     */
    if (String(value.pfMode ?? '') === FANVIL_PF_MODE_DISABLED) {
      warnings.push(
        `Fanvil's configuration group "${groupName}" has its update mode set to disable (pfMode=0), so the `
          + 'phone is handed this address and told not to fetch from it. Open the group in the Fanvil console '
          + '(Group → Edit → Phone Flash), set Update Mode to "Update After Reboot", then factory-reset the '
          + 'phone -- or set Update Mode on the phone itself under Auto Provision → Static Provisioning Server.',
      );
    }
    /*
     * The other switch a group has to carry, found the same way: with the
     * update mode written the phone reached the portal, and asked with no
     * credentials because it had not kept the ones FDPS gave it.
     */
    if (String(value.apSaveAuto ?? '') === '0') {
      warnings.push(
        `Fanvil's configuration group "${groupName}" has "Save Auto Provision Information" off (apSaveAuto=0), `
          + 'so the phone forgets the download username and password FDPS gives it and asks with none -- '
          + 'refused 401. Open the group in the Fanvil console, turn the switch on, then factory-reset the '
          + 'phone; or enter the account credential on the phone under Auto Provision and tick the switch there.',
      );
    }
    return { id: String(row.id), warning: warnings.join(' ') };
  }

  /**
   * @param replace  A hint, not the permission -- see YmcsRedirect.register.
   *   As with the Yealink drivers the add is tried first and the refusal has
   *   to actually be about a duplicate, confirmed by the vendor, before
   *   anything is disturbed. Deleting on a guess is what once made editing a
   *   phone remove it from the vendor's console altogether.
   *
   * Where this differs, and better: Fanvil has an edit endpoint. A MAC that is
   * already there is *moved* to the right group with one PUT, so there is no
   * window in which the handset is registered nowhere. The Yealink drivers
   * have to delete and re-add, and a failure between the two leaves the phone
   * unregistered.
   */
  async register({ mac, url, user, password, replace = false }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    const address = fanvilMac(mac);
    const { id, warning } = await this.#ensureGroup({ url, user, password });
    const carry = warning ? { warning } : {};

    try {
      await this.#call('POST', '/oapi/devices', { body: { mac: address, configId: Number(id) } });
      return { ok: true, mac, url, server_id: id, ...carry };
    } catch (err) {
      // Not gated on `replace`, and that is the point of it.
      //
      // `replace` says only what *this portal's row* believes. The vendor
      // refusing the add as a duplicate is the vendor itself saying a record
      // exists, which is better evidence than our own guess -- and gating on
      // the row meant a MAC the vendor already held could never be reconciled
      // at all. Phones bought through a Yealink or Fanvil channel are often
      // already in the account when they arrive, so the very first add is
      // refused, the row is written `failed`, and every later attempt reads
      // that row, declines to replace, and fails identically. Reported from a
      // live deployment as zero-touch stuck on "resource already exists" with
      // Retry doing nothing.
      //
      // The two conditions that actually make this safe are still both here
      // and still both required: the refusal has to be about a record that
      // already exists, and the vendor has to confirm it holds this MAC. They
      // are what stopped an unrelated refusal deleting a device, and nothing
      // below is reached without them.
      if (err.details?.retry) throw err;
      if (!looksLikeDuplicate(err)) throw err;
      const held = await this.checkMac(mac).catch(() => ({ known: false }));
      if (!held.known) throw err;

      await this.#call('PUT', `/oapi/devices/${address}`, { body: { configId: Number(id) } });
      return { ok: true, mac, url, server_id: id, replaced: true, ...carry };
    }
  }

  async unregister({ mac }) {
    if (!mac) return { ok: false };
    await this.#call('DELETE', `/oapi/devices/${fanvilMac(mac)}`);
    return { ok: true, mac };
  }

  /** Whether Fanvil holds this MAC in the account at all. */
  async checkMac(mac) {
    if (!mac) return { known: false, detail: 'no MAC given' };
    const found = await this.#call('GET', `/oapi/devices/${fanvilMac(mac)}/exists`);
    // Their answer shape is documented only as a result, so read it the way
    // YealinkRedirect.checkMac reads its own: an explicit no is a no, and
    // anything else truthy counts as known.
    const known =
      found === true ||
      found === 'true' ||
      found?.exist === true ||
      found?.exists === true ||
      (typeof found === 'object' && found !== null && Object.keys(found).length > 0 &&
        found.exist !== false && found.exists !== false);
    // Their explicit no, and nothing else: an empty answer is not one.
    const absent =
      found === false || found === 'false' || found?.exist === false || found?.exists === false;
    return { known, absent, detail: found };
  }

  /**
   * Every device in the account, for the platform console.
   *
   * FDPS is the only one of the three with a properly paginated device list,
   * and it reports a total, so this can stop when it has them all rather than
   * when a page comes back short. Both bounds are kept anyway: a `total` that
   * disagrees with what is actually returned would otherwise decide how many
   * times this loops.
   */
  async listDevices({ limit = 2000 } = {}) {
    // Their documented range is 1..1000.
    const per = 500;
    const rows = [];
    for (let page = 1; rows.length < limit; page += 1) {
      const res = await this.#call('GET', '/oapi/devices', { query: { page, limit: per } });
      const batch = Array.isArray(res) ? res : (res?.list ?? []);
      rows.push(...batch);
      const total = Number(res?.total ?? 0);
      if (batch.length < per) break;
      if (total && rows.length >= total) break;
    }
    return rows.slice(0, limit);
  }

  /** The configuration groups Fanvil holds, for the link check. */
  async listGroups() {
    const list = await this.#call('GET', '/oapi/groups');
    return Array.isArray(list) ? list : (list?.list ?? []);
  }

  async test() {
    // Forced, so a token cached on this instance cannot let a credential that
    // has since been changed or revoked report as good.
    //
    // The token exchange is the real check: /oapi/ping is documented as one of
    // the two endpoints that do *not* require authentication, so a driver that
    // tested with a ping would answer "connected" to any key at all.
    await this.#accessToken(true);
    const groups = await this.listGroups();
    return { ok: true, detail: `Fanvil accepted the key. ${groups.length} configuration group(s) configured.` };
  }
}

/** Reads FDPS's JSON, or says what came back instead of it. */
async function fanvilJson(res, path) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(502, `Fanvil returned a non-JSON response (${res.status}): ${text.slice(0, 200)}`, {
      http_status: res.status,
      path,
    });
  }
}

/**
 * A MAC in the shape FDPS's own examples use: colon separated, upper case.
 *
 * Built from the hex digits rather than by inserting separators into whatever
 * was passed, which is what makes it safe to put in a URL path -- there is
 * nothing left in it that could be a path segment of its own.
 */
export function fanvilMac(mac) {
  const hex = String(mac ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return (hex.match(/.{1,2}/g) ?? []).join(':');
}

/**
 * A provisioning URL in Fanvil's vocabulary.
 *
 * They do not store a URL. A configuration group holds the protocol as a
 * number, the address, and the port as three fields, so this takes the URL
 * apart the way their console would.
 *
 *   pfProt   1 FTP, 2 TFTP, 4 HTTP, 5 HTTPS -- from their own field notes
 *   pfIp     host *and path*. The name says IP and the field is the phone's
 *            "Server Address", which takes a path: every account here is
 *            distinguished only by the token in its path, so a host alone
 *            would send every customer's handsets to the same place, where
 *            each would be a MAC the account does not own and a 404.
 *   pfPort   kept separate, so the host must not carry it as well
 *
 * The scheme is deliberately not left on the front of pfIp: it is already
 * pfProt, and a phone handed "https://host" for an address it will prefix with
 * a scheme of its own fetches nothing.
 */
export function fanvilServerParts(raw) {
  const u = new URL(String(raw));
  const https = u.protocol === 'https:';
  return {
    pfProt: https ? '5' : '4',
    // hostname, not host -- host carries the port, and the port has its own
    // field below. Sending both spells the address host:443:443.
    pfIp: `${u.hostname}${u.pathname.replace(/\/+$/, '')}`,
    pfPort: u.port || (https ? '443' : '80'),
  };
}

/**
 * The name of the configuration group that carries one account's URL.
 *
 * Derived from the URL rather than from anything a person types, because
 * Fanvil looks groups up by name and the name is therefore a key. Two accounts
 * that agreed on a name would share a group, and the second one's phones would
 * be sent to the first one's URL.
 *
 * A hash rather than the account's name for the same reason -- two customers
 * may be called the same thing, and a hash of the URL cannot collide unless
 * the URLs are the same, in which case sharing the group is correct.
 *
 * The name is a hash of everything the portal writes into the group except
 * the password -- see fanvilGroupFields -- so that a group is never
 * *edited*, which FDPS cannot do, only superseded. That is what migrates an
 * estate off the groups made before the mode was written: the next
 * registration on each account finds no group under the new name, creates
 * one carrying the mode, and binds the phone to it; the old group is left
 * behind, empty of any phone registered from then on. It is also what makes
 * a re-minted account credential take effect at Fanvil, which under a name
 * that ignored the username it never did.
 *
 * With no mode given the name is the original hash of the URL alone, which
 * is what those earlier groups are called -- how the tooling finds them.
 */
export function fanvilGroupName(url, { user = '', mode = '' } = {}) {
  const hash = (key) => createHash('sha256').update(key).digest('hex').slice(0, 12);
  if (!mode) return `skyway-${hash(String(url))}`;
  const fields = fanvilGroupFields({ url, user, mode });
  // Canonical: sorted, so the name does not depend on the order the fields
  // happen to be written in.
  return `skyway-${hash(JSON.stringify(Object.keys(fields).sort().map((k) => [k, fields[k]])))}`;
}

/**
 * What the portal calls a customer in a maker's cloud, and how it knows its own
 * records there again.
 *
 * Poly keeps phones under a reference that must be unlike everybody else's, and
 * Grandstream gives each phone a name. Both are written by the portal and read
 * back before anything is changed or deleted: one sign-in covers every
 * customer, so a phone typed in on one account must not be able to move, or
 * take away, a phone that belongs to another, or one the owner added by hand.
 *
 * The slug is there for whoever reads the maker's console. The end is what
 * decides, and comes from the account's provisioning address, which is never
 * reissued -- so renaming a customer does not orphan its phones.
 */
export function makerReference(tenant) {
  const token = String(tenant?.provisioning_token || '');
  if (!token) return '';
  const slug = String(tenant.slug || 'account').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20) || 'account';
  return `skyway-${slug}-${createHash('sha256').update(token).digest('hex').slice(0, 10)}`;
}

const MAKER_REFERENCE = /^skyway-[a-z0-9-]+-([0-9a-f]{10})$/;

/** Whether a name read back from a maker's cloud is this customer's. */
export function sameMakerReference(theirs, ours) {
  const a = MAKER_REFERENCE.exec(String(theirs ?? ''));
  const b = MAKER_REFERENCE.exec(String(ours ?? ''));
  return Boolean(a && b && a[1] === b[1]);
}

/**
 * A phone the maker holds that this customer's portal account did not put
 * there. Marked, so that a queued removal is dropped: asking again every
 * quarter of an hour would never change the answer.
 */
function notOurs(message) {
  return new HttpError(502, message, { not_ours: true });
}

/**
 * The same, for a phone the maker holds under a name that is not this
 * account's. The name is not said: one the portal wrote has another customer in
 * it, one the owner wrote may too, and whoever typed in this MAC may be anybody.
 * A full administrator reads it in the vendor console, or with the commands.
 */
function heldElsewhere(maker, name) {
  return notOurs(MAKER_REFERENCE.test(String(name ?? ''))
    ? 'This phone is registered from another account on this portal, so it was left alone. Deregister it there first.'
    : `${maker} already holds this phone, and this portal did not put it there, so it was left alone. `
      + `Whoever runs the ${maker} account has to delete it there before it can be registered here.`);
}

const xmlText = (value) =>
  String(value ?? '')
    // Characters XML 1.0 has no way to carry at all.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const fromXml = (value) =>
  String(value ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/** One attribute out of a tag, whichever quotes the far end uses. */
function xmlAttribute(text, tag, name) {
  const found = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b[^>]*?\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(text);
  return found ? fromXml(found[1] ?? found[2]) : null;
}

/**
 * Whether Poly's sentence means "there is no such thing here".
 *
 * Its guide prints one code, 0000 for success, and none of the others, so the
 * words are all there is to go on. Only used where being wrong is safe: an
 * answer this does not recognise is reported as not known, never as absent.
 */
function saysNoSuchThing(message) {
  return /not (been )?(found|exist|registered|available)|does ?n['o]t exist|no (such|account|subscriber|device|record|data)|unknown (mac|device|account|subscriber)/i
    .test(String(message ?? ''));
}

function saysBadLogin(message) {
  return /authenti|authoriz|authoris|credential|password|login|log in|user ?id|access denied|permission/i
    .test(String(message ?? ''));
}

/**
 * Poly's Zero Touch Provisioning (ZTP).
 *
 * Written to Poly's own "ZTP API Developer Guide" and not run against a live
 * account, because there is none here. Three things about it shape this driver:
 *
 *   *The API cannot make a profile.* The profile is what holds the address and
 *   the login a phone is sent, and Poly only lets a person make one, in the ZTP
 *   console. So the driver is told the profile's name, and the portal will not
 *   call it for a customer until somebody has said that profile exists.
 *
 *   *Phones hang off a reference, one per customer here.* A new reference needs
 *   three calls before a phone can be added to it: create-subscriber,
 *   set-location and add-package. They are only made when adding a phone
 *   without them is refused, which is the first phone of each customer.
 *
 *   *There is no list.* It can be asked who holds one phone and nothing wider,
 *   so the vendor console asks about the phones this portal knows.
 *
 * The guide spells the reference `account-id` in its field lists and its newer
 * examples and `accountid` in its older ones. The first is sent; if it is
 * refused for a command whose example uses the second, that is tried once.
 */
export class PolyZtp {
  get vendor() {
    return 'polycom';
  }

  constructor({ keyId, secret, companyId, baseUrl } = {}) {
    this.keyId = keyId;
    this.secret = secret;
    this.companyId = companyId;
    this.baseUrl = (baseUrl || process.env.POLY_ZTP_BASE_URL || 'https://ztpconsole.polycom.com').replace(/\/+$/, '');
    this.sent = 0;
  }

  // The user name and the company ID with it: they are the platform's own, and
  // the reader may be a customer. What the profile is called there as well,
  // which a refusal of it is likely to quote.
  #clean(text) {
    return withoutSecrets(withoutProfile(text, this.profile), [this.secret, this.keyId, this.companyId]);
  }

  /** One command. Resolves with the answer's text, or throws Poly's own words. */
  async #call(command, inner) {
    if (!this.keyId || !this.secret) {
      throw new HttpError(500, 'Poly ZTP is selected but its API user name and password are not set');
    }
    const url = `${this.baseUrl}/inboundservlet/GenericServlet`;
    this.sent += 1;
    const body = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + `<request xmlns="http://schemas.alopa.com/Inbound" userid="${xmlText(this.keyId)}" `
      + `password="${xmlText(this.secret)}" message-id="${Date.now()}${this.sent}">${inner}</request>`;
    const headers = { 'Content-Type': 'text/xml; charset=UTF-8', Accept: 'text/xml' };
    this.lastRequest = { method: 'POST', url, headers, body: redactForTrace(body) };
    traceRequest('Poly ZTP', 'POST', url, body);

    let res;
    let text;
    try {
      res = await vendorFetch(this.vendor, url, { method: 'POST', headers, body, signal: deadline() });
      text = await res.text();
    } catch (err) {
      throw new HttpError(502, `Could not reach Poly (${this.baseUrl}): ${this.#clean(err.message)}`, { retry: true });
    }
    traceResponse('Poly ZTP', res.status, this.#clean(text));

    const code = xmlAttribute(text, 'status', 'ErrorCode');
    if (code === null) {
      // Not one of its answers: a web page, a gateway's error, nothing at all.
      // Never a success, and never "it does not hold this phone".
      throw new HttpError(
        502,
        res.status === 401 || res.status === 403
          ? `Poly refused the API user name or password (HTTP ${res.status})`
          // Not what it said, which may be the request, password and all. That is in the trace.
          : `Poly's answer was not one its guide describes (HTTP ${res.status})`,
        { http_status: res.status, path: command, retry: res.status >= 500 },
      );
    }
    if (!/^0+$/.test(code)) {
      const number = this.#clean(code).slice(0, 40);
      // Before it is taken out of the answer as well: a quote mark in the
      // password would end the sentence there, with half of it said.
      const said = this.#clean(xmlAttribute(this.#clean(text), 'status', 'ErrorMessage') || `code ${number}`).trim();
      throw new HttpError(502, `Poly refused ${command}: ${said}`, {
        vendor_code: number, http_status: res.status, path: command, said,
      });
    }
    return text;
  }

  /** The same, for a command the guide spells the reference two ways in. */
  async #callFor(command, reference, inner) {
    const send = (name) => this.#call(command, `<${command} ${name}="${xmlText(reference)}">${inner}</${command}>`);
    try {
      return await send('account-id');
    } catch (err) {
      if (!err.details?.vendor_code) throw err;
      try {
        return await send('accountid');
      } catch (again) {
        // The first refusal is the one about what was asked for. The second
        // may only be about the spelling.
        throw again.details?.vendor_code ? err : again;
      }
    }
  }

  #device(mac) {
    const id = bareMac(mac);
    // The guide's own example sends the MAC as the serial number too.
    return `<device-params><deviceId>${id}</deviceId><serialNo>${id}</serialNo>`
      + '<vendor>Polycom</vendor><vendorModel>Polycom_UCS_Device</vendorModel></device-params>';
  }

  /** The reference that holds a MAC: `{ reference }`, `{ absent }`, or `{ unsure: why }`. */
  async #holderOf(mac) {
    let text;
    try {
      text = await this.#call(
        'query-accountid-by-mac',
        `<query-accountid-by-mac mac-address="${bareMac(mac)}"></query-accountid-by-mac>`,
      );
    } catch (err) {
      if (!err.details?.vendor_code) throw err;
      return saysNoSuchThing(err.details.said) ? { absent: true } : { unsure: err.message };
    }
    const reference = xmlAttribute(text, 'standard-response', 'accountid')
      ?? xmlAttribute(text, 'standard-response', 'account-id');
    if (reference) return { reference };
    // An empty one is an answer. None at all is an answer nobody can read.
    return reference === '' ? { absent: true } : { unsure: 'Poly did not say who holds this phone' };
  }

  async register({ mac, reference, profile }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    if (!reference || !profile) throw new HttpError(422, 'Poly needs the name of the ZTP profile that points here');
    this.profile = profile;

    const profileParts = `<sip-device-common-params><templateCriteria>${xmlText(profile)}</templateCriteria>`
      + '</sip-device-common-params>';
    const packageData = '<package-data><base-package-name>default</base-package-name></package-data>';

    const held = await this.#holderOf(mac);
    if (held.reference) {
      if (!sameMakerReference(held.reference, reference)) throw heldElsewhere('Poly', held.reference);
      await this.#callFor('modify-sip-device', held.reference, `${this.#device(mac)}${profileParts}${packageData}`);
      return { ok: true, mac, server_id: held.reference, replaced: true };
    }

    const add = () => this.#call(
      'add-sip-device',
      `<add-sip-device account-id="${xmlText(reference)}">${this.#device(mac)}${profileParts}${packageData}</add-sip-device>`,
    );
    try {
      await add();
    } catch (err) {
      if (!err.details?.vendor_code || saysBadLogin(err.details.said)) throw err;
      if (looksLikeDuplicate(err) && !saysNoSuchThing(err.details.said)) {
        throw new HttpError(
          502,
          `${err.message}. Poly will not say under which reference, so look for this phone in the ZTP console`,
          err.details,
        );
      }
      // Most likely the customer's first phone, whose reference does not exist
      // yet. Making one that is already there is refused and harmless.
      const made = await this.#makeReference(reference);
      try {
        await add();
      } catch (again) {
        if (!again.details?.vendor_code) throw again;
        throw new HttpError(
          502,
          `${again.message}. The reference "${reference}" ${made ? 'was made' : 'was already there'}, so check that `
            + 'the ZTP profile is called in Poly\'s console exactly what Phone provisioning says, and that this phone is not in somebody else\'s ZTP account.',
          again.details,
        );
      }
    }
    return { ok: true, mac, server_id: reference };
  }

  /** The three calls a new customer needs. True when it was new. */
  async #makeReference(reference) {
    let made = true;
    try {
      await this.#call(
        'create-subscriber',
        `<create-subscriber account-id="${xmlText(reference)}" isp-name="${xmlText(this.companyId)}"></create-subscriber>`,
      );
    } catch (err) {
      if (!err.details?.vendor_code || !/already|duplicate|exist|in use/i.test(err.details.said)
        || saysNoSuchThing(err.details.said)) throw err;
      made = false;
    }
    const steps = [
      ['set-location', '<location-data location-name="default"/>'],
      ['add-package', '<package-data><base-package-name>default</base-package-name></package-data>'],
    ];
    for (const [command, inner] of steps) {
      try {
        await this.#call(command, `<${command} account-id="${xmlText(reference)}">${inner}</${command}>`);
      } catch (err) {
        // Refused on a reference that was already complete, which is fine. On
        // a new one it is the reason the phone cannot be added.
        if (made || !err.details?.vendor_code) throw err;
      }
    }
    return made;
  }

  async unregister({ mac, reference }) {
    if (!mac) return { ok: false };
    const held = await this.#holderOf(mac);
    if (held.absent) return { ok: true, mac };
    if (held.unsure) throw new HttpError(502, held.unsure, { path: 'query-accountid-by-mac' });
    if (!sameMakerReference(held.reference, reference)) throw heldElsewhere('Poly', held.reference);
    await this.#callFor('delete-sip-device', held.reference, this.#device(mac));
    return { ok: true, mac };
  }

  async checkMac(mac) {
    if (!mac) return { known: false, detail: 'no MAC given' };
    const held = await this.#holderOf(mac);
    return {
      known: Boolean(held.reference),
      absent: held.absent === true,
      detail: held.reference ? { mac: bareMac(mac), groupName: held.reference } : held.unsure ?? 'not held',
    };
  }

  /**
   * One harmless question, about a MAC no phone has.
   *
   * "Never heard of it" is the good answer: it means the login was read and
   * accepted. Poly does not publish its refusals, so one this does not
   * recognise is shown as it came and not called a success.
   */
  async test() {
    const held = await this.#holderOf('0004f2000000');
    if (held.unsure) throw new HttpError(502, held.unsure);
    if (!this.companyId) throw new HttpError(422, 'Poly answered, but the company ID is missing. Poly gives it with the API account.');
    return {
      ok: true,
      detail: 'Poly accepted the API user name and password. The company ID is only used when a customer\'s first '
        + 'phone is registered, so it is not checked until then.',
    };
  }
}

/** The MAC as twelve lower-case digits, which is how Poly's examples write it. */
const bareMac = (mac) => String(mac ?? '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();

/**
 * What Grandstream takes in place of the password: sha256 of its md5.
 *
 * Worked out once, when it is typed, and only the result is kept. The token
 * call is the only use for it, and the password somebody signs in with is not
 * the portal's to hold.
 */
export function gdmsPasswordDigest(password) {
  const md5 = createHash('md5').update(String(password)).digest('hex');
  return createHash('sha256').update(md5).digest('hex');
}

/**
 * GDMS's signature, as its API reference describes it.
 *
 * Every parameter, with the client ID and secret among them though neither is
 * sent, sorted by name and joined; then the sha256 of a JSON body, if there is
 * one; the whole between ampersands, hashed. A form's fields join the
 * parameters, and a file among them is its md5.
 */
export function gdmsSignature({ params, clientId, clientSecret, body = null }) {
  const all = { ...params, client_id: clientId, client_secret: clientSecret };
  const joined = Object.keys(all).sort().map((key) => `${key}=${all[key]}`).join('&');
  const tail = body === null ? '' : `${createHash('sha256').update(body).digest('hex')}&`;
  return createHash('sha256').update(`&${joined}&${tail}`).digest('hex');
}

/** GDMS's numbers for a refusal, in words that say what to do. */
const GDMS_CODES = {
  30003: 'Grandstream asks for the serial number, and none was sent',
  30010: 'Grandstream says the serial number does not belong to this MAC. Check both against the label under the phone',
  30011: 'this phone is in another company\'s GDMS account. They have to delete it there first',
  30012: 'GDMS does not manage this model',
  30006: 'GDMS would not take the name the portal gives this phone',
  30014: 'GDMS does not have this phone',
  40002: 'GDMS says the time is wrong. Check this server\'s clock',
  40003: 'GDMS did not accept the signature. Check the API client ID and secret',
  50007: 'GDMS says that is not one of its MAC addresses',
};

/**
 * The four settings a Grandstream needs to come here, by the numbers
 * Grandstream gives them in its own configuration templates, which are the
 * same on the GXP21xx and GRP26xx phones the starter template covers.
 */
export function grandstreamPointer({ url, user, password }) {
  const at = new URL(url);
  // P237 is written without the scheme: P212 says which, 1 HTTP and 2 HTTPS.
  const path = `${at.host}${at.pathname}`.replace(/\/+$/, '');
  const values = { P212: at.protocol === 'https:' ? '2' : '1', P237: path, P1360: user, P1361: password };
  return '<?xml version="1.0" encoding="UTF-8"?>\n<gs_provision version="1">\n  <config version="1">\n'
    + `${Object.entries(values).map(([name, value]) => `    <${name}>${xmlText(value)}</${name}>\n`).join('')}`
    + '  </config>\n</gs_provision>\n';
}

/**
 * Grandstream's Device Management System (GDMS).
 *
 * Written to Grandstream's published API reference and not run against a live
 * account. It is a management service rather than a redirector, so pointing a
 * phone here is two steps: add the phone, by MAC *and* serial number, then give
 * GDMS the four settings that send it to this portal.
 *
 * The serial is not optional there, and a wrong one is refused. A phone already
 * in the owner's GDMS is never taken over, right serial or not: the serial is
 * printed under the phone, and the owner may be running that phone by hand, 911
 * with it. Deleting it there first is the owner saying it may come here.
 */
export class GrandstreamGdms {
  get vendor() {
    return 'grandstream';
  }

  constructor({ keyId, secret, userName, passwordDigest, baseUrl } = {}) {
    this.keyId = keyId;
    this.secret = secret;
    this.userName = userName;
    this.passwordDigest = passwordDigest;
    this.baseUrl = (baseUrl || process.env.GRANDSTREAM_GDMS_BASE_URL || 'https://www.gdms.cloud').replace(/\/+$/, '');
    this.token = null;
    this.tokenExpires = 0;
    this.place = null;
  }

  // The client ID and the user name with it, which is somebody's email address:
  // a refused sign-in often names one of them, and the reader may be a customer.
  #clean(text) {
    return withoutSecrets(text, [this.secret, this.passwordDigest, this.token, this.signature, this.handing, this.userName, this.keyId]);
  }

  async #send(url, init, path) {
    this.lastRequest = {
      method: init.method, url: redactForTrace(url), headers: init.headers ?? {},
      body: typeof init.body === 'string' ? redactForTrace(init.body) : '',
    };
    traceRequest('Grandstream GDMS', init.method, url, typeof init.body === 'string' ? init.body : '');
    let res;
    let text;
    try {
      res = await vendorFetch(this.vendor, url, { ...init, signal: deadline() });
      text = await res.text();
    } catch (err) {
      throw new HttpError(502, `Could not reach Grandstream (${this.baseUrl}): ${this.#clean(err.message)}`, { retry: true });
    }
    traceResponse('Grandstream GDMS', res.status, this.#clean(text));
    try {
      const json = text ? JSON.parse(text) : {};
      if (json === null || typeof json !== 'object') throw new Error('not an answer');
      return { res, json };
    } catch {
      // As with Poly: what it said is in the trace.
      throw new HttpError(
        502,
        `Grandstream's answer could not be read (HTTP ${res.status})`,
        { http_status: res.status, path, retry: res.status >= 500 },
      );
    }
  }

  async #accessToken(force = false) {
    if (!force && this.token && Date.now() < this.tokenExpires) return this.token;
    if (!this.keyId || !this.secret || !this.userName || !this.passwordDigest) {
      throw new HttpError(500, 'Grandstream GDMS needs a client ID, a client secret, a user name and a password, and one of them is not set');
    }
    const path = '/oapi/oauth/token';
    // In the body, as Grandstream's guide sends it. Its reference also allows
    // them in the address, where a proxy on the way would log them.
    const { res, json } = await this.#send(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'password',
        username: this.userName,
        password: this.passwordDigest,
        client_id: this.keyId,
        client_secret: this.secret,
      }).toString(),
    }, path);
    const token = json.access_token ?? json.data?.access_token;
    if (!token) {
      const said = this.#clean(json.error_description || json.msg || json.error || `HTTP ${res.status}`);
      const code = json.error ?? json.retCode;
      throw new HttpError(502, `Grandstream refused the sign-in: ${said}`, {
        vendor_code: code === undefined || code === null ? null : this.#clean(code).slice(0, 40), http_status: res.status, path,
      });
    }
    this.token = token;
    this.tokenExpires = Date.now() + Math.max(0, Number(json.expires_in ?? json.data?.expires_in ?? 3600) - 60) * 1000;
    return this.token;
  }

  async #call(method, path, { query = {}, body, form, retried = false } = {}) {
    const access_token = await this.#accessToken();
    const params = { ...query, access_token, timestamp: String(Date.now()) };
    const init = { method, headers: { Accept: 'application/json' } };
    let signed = params;
    let text = null;
    if (form) {
      const data = new FormData();
      signed = { ...params };
      for (const [name, value] of Object.entries(form)) {
        if (value?.file !== undefined) {
          signed[name] = createHash('md5').update(value.file).digest('hex');
          data.append(name, new Blob([value.file], { type: 'text/xml' }), value.name);
        } else {
          signed[name] = String(value);
          data.append(name, String(value));
        }
      }
      init.body = data;
    } else if (body !== undefined) {
      text = JSON.stringify(body);
      init.body = text;
      init.headers['Content-Type'] = 'application/json';
    }
    const signature = gdmsSignature({ params: signed, clientId: this.keyId, clientSecret: this.secret, body: text });
    this.signature = signature;
    const url = `${this.baseUrl}${path}?${new URLSearchParams({ ...params, signature })}`;
    const { res, json } = await this.#send(url, init, path);

    // Once, with a fresh token. An expired one and a dead key look the same
    // from here, and the second try is what tells them apart.
    if (!retried && (res.status === 401 || json.error === 'invalid_token')) {
      this.token = null;
      return this.#call(method, path, { query, body, form, retried: true });
    }
    const code = Number(json.retCode ?? (res.ok && !json.error ? NaN : res.status));
    if (code !== 0) throw this.#refusal(json.retCode ?? json.error ?? res.status, json.msg || json.error_description, res.status, path);
    return json.data;
  }

  #refusal(number, message, status, path) {
    const code = typeof number === 'number' ? number : this.#clean(number).slice(0, 40);
    const said = this.#clean(message);
    const words = GDMS_CODES[code];
    return new HttpError(
      502,
      words ? words[0].toUpperCase() + words.slice(1) : `Grandstream refused the request: ${said || `code ${code}`}`,
      { vendor_code: code, http_status: status, path },
    );
  }

  /** The organisation and site phones are added to: the ones GDMS calls default. */
  async #where() {
    if (this.place) return this.place;
    const list = (data) => (Array.isArray(data?.result) ? data.result : Array.isArray(data) ? data : []);
    const orgs = list(await this.#call('GET', '/oapi/v1.0.0/org/list'));
    const org = orgs.find((o) => Number(o.isDefault) === 1) ?? orgs[0];
    if (!org) throw new HttpError(502, 'Grandstream lists no organization in this GDMS account, so there is nowhere to add a phone');
    const sites = list(await this.#call('GET', '/oapi/v1.0.0/site/list', { query: { orgId: org.id } }));
    const site = sites.find((s) => Number(s.isDefault) === 1) ?? sites[0];
    if (!site) throw new HttpError(502, 'Grandstream lists no site in this GDMS account, so there is nowhere to add a phone');
    this.place = { orgId: org.id, siteId: site.id, orgName: String(org.organization ?? ''), siteName: String(site.siteName ?? '') };
    return this.place;
  }

  /** Every phone GDMS holds, the portal's and the owner's own. */
  async #everything(limit = 20000) {
    const { orgId } = await this.#where();
    const per = 100;
    const rows = [];
    for (let page = 1; rows.length < limit; page += 1) {
      const data = await this.#call('POST', '/oapi/v1.0.0/device/list', {
        body: { pageNum: page, pageSize: per, order: '', type: '', orgId },
      });
      const total = Number(data?.total ?? 0);
      const batch = Array.isArray(data?.result) ? data.result : null;
      // Not being on this list is what makes a phone "gone" and its removal
      // done, so half a list and one nobody can read are not a list.
      if (!batch ? Number(data?.total ?? NaN) !== 0 : !batch.length && rows.length < total) {
        throw new HttpError(502, 'Grandstream\'s list of phones could not be read, so it is not known whether this phone is on it. Nothing was changed.', { path: '/oapi/v1.0.0/device/list' });
      }
      if (!batch) break;
      rows.push(...batch);
      // By the total when there is one: a page may be shorter than was asked for.
      if (!batch.length || (total ? rows.length >= total : batch.length < per)) break;
    }
    return rows.slice(0, limit);
  }

  async #record(mac) {
    const wanted = bareMac(mac);
    return (await this.#everything()).find((row) => bareMac(row.mac) === wanted) ?? null;
  }

  async register({ mac, serial = '', reference, url, user, password, inService = false }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    const sn = String(serial).trim();
    this.handing = password;
    if (!sn) throw this.#refusal(30003, '', undefined, '/oapi/v1.0.0/device/add');
    const { orgId, siteId } = await this.#where();
    const address = fanvilMac(mac);
    const entry = { deviceName: reference, mac: address, sn, siteId, orgId };

    let already = false;
    const added = await this.#call('POST', '/oapi/v1.0.0/device/add', { body: [entry] });
    // The envelope says 0, "fine", even when the phone in it was refused.
    const refused = Array.isArray(added?.errorDeviceList) ? added.errorDeviceList[0] : null;
    if (refused || Number(added?.failure) > 0) {
      const code = Number(refused?.errorMsg);
      const err = this.#refusal(code || refused?.errorMsg || 'unknown', refused?.errorMsg, 200, '/oapi/v1.0.0/device/add');
      if (code !== 30007) throw err;
      const held = await this.#record(mac);
      if (!held) throw new HttpError(502, 'Grandstream says it already has this phone, and does not list it in this GDMS account', err.details);
      if (!sameMakerReference(held.deviceName, reference)) throw heldElsewhere('GDMS', held.deviceName);
      if (String(held.sn ?? '').trim().toLowerCase() !== sn.toLowerCase()) {
        throw notOurs(
          'This phone is already in GDMS with a different serial number, so it was left alone. '
            + 'Check the serial against the label under the phone.',
        );
      }
      already = true;
    }

    // A phone that is working and already points here is not sent its address
    // again: every save of its form comes through here, and GDMS hands a phone
    // that is online its settings at once.
    if (!(already && inService)) {
      await this.#call('POST', '/oapi/v1.0.0/device/config/xml', {
        form: {
          mac: address,
          orgId,
          xml: { file: grandstreamPointer({ url, user, password }), name: `${bareMac(mac)}.xml` },
        },
      });
    }
    return { ok: true, mac, url, server_id: reference, ...(already ? { replaced: true } : {}) };
  }

  async unregister({ mac, reference }) {
    if (!mac) return { ok: false };
    const held = await this.#record(mac);
    if (!held) return { ok: true, mac };
    if (!sameMakerReference(held.deviceName, reference)) throw heldElsewhere('GDMS', held.deviceName);
    const { orgId } = await this.#where();
    const data = await this.#call('POST', '/oapi/v1.0.0/device/delete', { body: { macList: [fanvilMac(mac)], orgId } });
    const refused = Array.isArray(data?.errorMacList) ? data.errorMacList[0] : null;
    if (refused) {
      const code = refused?.errorMsg ?? 'unknown';
      if (Number(code) !== 30014) throw this.#refusal(code, code, 200, '/oapi/v1.0.0/device/delete');
    }
    return { ok: true, mac };
  }

  async checkMac(mac) {
    if (!mac) return { known: false, detail: 'no MAC given' };
    const held = await this.#record(mac);
    return { known: Boolean(held), absent: !held, detail: held ? this.#shown(held) : 'not held' };
  }

  #shown(row) {
    return {
      mac: row.mac, model: row.deviceType, sn: row.sn, ip: row.publicIp,
      groupName: row.deviceName, ours: MAKER_REFERENCE.test(String(row.deviceName ?? '')),
    };
  }

  /**
   * The phones the portal put there. GDMS also manages phones that have
   * nothing to do with this portal, and those are not pointed here: listed,
   * every one of them would read as a phone somebody forgot.
   */
  async listDevices({ limit = 20000 } = {}) {
    return (await this.#everything(limit)).map((row) => this.#shown(row)).filter((row) => row.ours);
  }

  async test() {
    this.place = null;
    await this.#accessToken(true);
    const { orgName, siteName } = await this.#where();
    return { ok: true, detail: `Grandstream accepted the sign-in. Phones go to the organization "${orgName}", site "${siteName}".` };
  }
}

/**
 * One device row from any of the three clouds, in one shape.
 *
 * The console shows what a vendor holds beside what the portal holds, and it
 * must not have to know which vendor it is looking at to do that. Three clouds
 * name the same seven facts nine different ways, and every one of those
 * spellings is read here rather than in the screen: a field the screen does
 * not recognise renders as an empty column, which reads as "the vendor does
 * not know" when it means "we asked for the wrong key".
 *
 * Nothing is invented. A fact a cloud does not return comes back empty, and
 * the console fills it from the portal's own row where it can -- which is the
 * whole reason the serial number appears at all, since FDPS does not carry
 * one.
 */
export function normaliseVendorDevice(row) {
  const pick = (...keys) => {
    for (const key of keys) {
      const value = row?.[key];
      if (value !== undefined && value !== null && value !== '') return String(value);
    }
    return '';
  };
  return {
    // Bare and lower case, because this is what the portal's own column holds
    // and the join is on it. A vendor that answers colons and another that
    // answers hyphens would otherwise match nothing and every row would read
    // as an orphan.
    mac: pick('mac', 'macAddress', 'mac_address').replace(/[^0-9a-fA-F]/g, '').toLowerCase(),
    model: pick('model', 'deviceModel', 'device_model'),
    ip: pick('ip', 'ipAddress', 'ip_address'),
    // Where the cloud is sending this phone. Fanvil calls it a configuration
    // group, both Yealink clouds call it a server; it is the same fact.
    points_at: pick('groupName', 'cfgName', 'serverName', 'server_name', 'cfg_name'),
    owner: pick('userName', 'username', 'user_name'),
    // FDPS never returns one. YMCS and RPS may, under whichever name the
    // account uses -- see YMCS_SERIAL_FIELD.
    serial: pick('sn', 'deviceSn', 'device_sn', 'machineId', 'machine_id'),
    created: pick('createTime', 'create_time', 'createdAt', 'created_at'),
  };
}

/**
 * Which cloud a base URL belongs to.
 *
 * Read from the host rather than asked for as a separate setting. The two are
 * not a preference -- an account exists on one cloud or the other, and the
 * host is what says which. Making it a dropdown beside the URL would let them
 * disagree, and the failure when they do is the 401 that started all this.
 */
export function cloudForBaseUrl(baseUrl) {
  let host = String(baseUrl || '');
  try {
    // Parse rather than pattern-match the whole string: a path or a query
    // could carry "ymcs.yealink.com" without the request going there, and a
    // bare `ymcs.yealink.com` with no scheme should still be recognised.
    host = new URL(/^[a-z]+:\/\//i.test(host) ? host : `https://${host}`).hostname;
  } catch {
    return 'yealink';
  }
  return /(^|\.)ymcs\.yealink\.com$/i.test(host) ? 'ymcs' : 'yealink';
}

/**
 * Whether a vendor API address is one the portal will send requests to.
 *
 * The address is typed by whoever sets up the vendor account -- a reseller's
 * administrator, for their own -- and every request to it is made by this
 * server, from inside its network, with the answer shown back on the screen.
 * An address that can be anything is therefore a way to make the portal
 * fetch anything: its own loopback services, the switch's management port,
 * a cloud provider's metadata address. So it has to be the vendor's own
 * service: https, on a hostname under the vendor's domain, with no login in
 * it and no unusual port.
 *
 * VENDOR_API_HOSTS names any others, comma-separated, for a deployment that
 * reaches the vendor through a proxy of its own. That is the operator's to
 * set, in the environment, not something a form accepts.
 *
 * Returns '' when the address is acceptable (or absent, which means the
 * vendor's default), otherwise what is wrong with it.
 */
const VENDOR_DOMAINS = {
  yealink: ['yealink.com'],
  ymcs: ['yealink.com'],
  fanvil: ['fanvil.com'],
  polycom: ['polycom.com', 'poly.com'],
  grandstream: ['gdms.cloud', 'grandstream.com'],
};

export function vendorUrlProblem(vendor, raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const kind = String(vendor || 'yealink').toLowerCase();
  let url;
  try {
    url = new URL(value);
  } catch {
    return 'That is not an address. Leave it empty to use the vendor\'s own.';
  }
  if (url.protocol !== 'https:') return 'The address has to start with https://';
  if (url.username || url.password) return 'The address cannot carry a username or password';
  if (url.port && url.port !== '443') return 'The address cannot name a port';
  const host = url.hostname.toLowerCase();
  const extra = String(process.env.VENDOR_API_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const domains = VENDOR_DOMAINS[kind] ?? [];
  const allowed = extra.includes(host) || domains.some((d) => host === d || host.endsWith(`.${d}`));
  if (!allowed) {
    return `That is not one of ${kind === 'ymcs' ? 'Yealink' : VENDOR_NAMES[kind] ?? 'Yealink'}'s addresses. It has to be on ${domains.join(' or ') || 'the vendor\'s own domain'} -- leave it empty to use the default.`;
  }
  return '';
}

/**
 * The driver for an account whose saved address is not the vendor's.
 *
 * It sends nothing anywhere, which is the point of refusing the address, and
 * answers every call the way a vendor that cannot be reached does: with an
 * error that says why. So the address is never fetched from, and whoever
 * asked finds out in the place they already look for a vendor's refusal.
 */
export class RefusedRedirect {
  constructor(vendor, why) {
    this.kind = vendor;
    this.why = why;
  }

  get vendor() {
    return this.kind;
  }

  async refuse() {
    // Marked the way "could not reach the vendor" is, because that is what
    // happened: nothing was asked. Without it the console would fall back to
    // asking about one MAC at a time, be refused each time, and report every
    // phone on the account as missing at the vendor.
    throw new HttpError(422, this.why, { retry: true });
  }

  register() {
    return this.refuse();
  }

  unregister() {
    return this.refuse();
  }

  checkMac() {
    return this.refuse();
  }

  listDevices() {
    return this.refuse();
  }

  listServers() {
    return this.refuse();
  }

  listGroups() {
    return this.refuse();
  }

  test() {
    return this.refuse();
  }
}

/** Builds the driver for a vendor and a set of credentials. */
export function redirectDriver({ vendor, keyId, secret, baseUrl, loginName, loginSecret } = {}) {
  let kind = (vendor || 'yealink').toLowerCase();
  // Checked where the address is saved, and again here where it is about to
  // be used: a row written before the check existed is not exempt from it.
  //
  // Refused by a driver that fails every call, not by throwing from here.
  // Everything that asks a vendor for something already expects the vendor
  // to say no -- the console lists the account as unreadable and goes on to
  // the next, a bulk registration marks that phone failed, the sweep records
  // it on the row, a deletion queues the forget and deletes -- and none of
  // them expects *making* the driver to fail. One bad row would have blanked
  // the console for every reseller and stopped the sweep at the same device
  // every quarter hour.
  const wrong = kind === 'simulated' ? '' : vendorUrlProblem(kind, baseUrl);
  if (wrong) return new RefusedRedirect(kind, `The saved vendor API address cannot be used. ${wrong}`);
  // A yealink account whose base URL is a YMCS host is a YMCS account. This is
  // inferred rather than refused because the URL is the thing the operator was
  // given by Yealink, and it is unambiguous.
  if (kind === 'yealink' && cloudForBaseUrl(baseUrl) === 'ymcs') kind = 'ymcs';
  // A staging or test deployment can exercise the whole flow -- set up an
  // account, register a phone, watch it become servable -- without a real
  // vendor account and without any request leaving the process. Refused in
  // production, where a redirection that only pretends to happen is a phone
  // that will never find its way home.
  if (
    kind !== 'simulated' &&
    process.env.NODE_ENV !== 'production' &&
    String(process.env.REDIRECT_FORCE_SIMULATED || '').toLowerCase() === 'true'
  ) {
    return new SimulatedRedirect();
  }
  if (kind === 'simulated') return new SimulatedRedirect();
  if (kind === 'ymcs') return new YmcsRedirect({ keyId, secret, baseUrl });
  if (kind === 'yealink') return new YealinkRedirect({ keyId, secret, baseUrl });
  if (kind === 'fanvil') return new FanvilRedirect({ keyId, secret, baseUrl });
  if (kind === 'polycom') return new PolyZtp({ keyId, secret, companyId: loginName, baseUrl });
  if (kind === 'grandstream') {
    return new GrandstreamGdms({ keyId, secret, userName: loginName, passwordDigest: loginSecret, baseUrl });
  }
  // A vendor the portal cannot talk to is not an error here -- it is a phone
  // that has to be pointed at us some other way, and the caller decides what
  // to do about that.
  return null;
}

/** Tests replace the driver; nothing else should. */
let override = null;
export function __setRedirectDriver(next) {
  override = next;
}
export function redirectDriverOverride() {
  return override;
}
