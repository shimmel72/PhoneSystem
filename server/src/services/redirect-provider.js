import { HttpError } from '../lib/http.js';
import { randomBytes } from 'node:crypto';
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
 * Their console labels the field "Machine ID" and asks for the serial from the
 * body sticker, so that is the default. Configurable because this has not been
 * run against a live YMCS account here and a wrong guess is invisible in the
 * worst way -- an unknown field is quietly ignored, the device is created
 * without its Machine ID, and everything reports success until a phone that
 * needed one refuses to redirect. An operator who finds that should be able to
 * correct a name rather than wait for a release.
 */
const YMCS_SERIAL_FIELD = process.env.YMCS_SERIAL_FIELD || 'machineId';

/** An AbortSignal that fires at the timeout, for a fetch that would otherwise hang. */
const deadline = () => AbortSignal.timeout(REDIRECT_TIMEOUT_MS);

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

  async test() {
    return { ok: true, simulated: true, detail: 'Simulated redirection service -- no phone is really registered.' };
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

    let res;
    try {
      res = await fetch(url, {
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
        server_name: `Skyway ${new URL(url).hostname}`,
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
  async register({ mac, url, user, password, model, serial, replace = false }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    const serverId = await this.#ensureServer({ url, user, password });
    try {
      await this.#addDevice({ mac, serverId, model, serial });
      return { ok: true, mac, url, server_id: serverId };
    } catch (err) {
      if (!replace || err.details?.retry) throw err;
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
    return { known, detail: found };
  }

  /** The server entries Yealink holds, for the link check. */
  async listServers() {
    const list = await this.#call('POST', this.paths.serverList, { body: { key: '' } });
    return Array.isArray(list) ? list : (list?.list ?? list?.servers ?? []);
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
      res = await fetch(url, {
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

    let res;
    try {
      res = await fetch(url, { method, headers, signal: deadline(), ...(payload ? { body: payload } : {}) });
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
      serverName: `Skyway ${new URL(url).hostname}`,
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
   * redirected at all. If YMCS *answered* and refused a request carrying the
   * serial, try once more without it: a handset pointed here without its
   * Machine ID is a smaller problem than an estate that stops registering
   * because of a spelling.
   *
   * Only on an answer, never on a network failure -- retrying a timeout
   * without a field diagnoses nothing and doubles the wait.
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
      await this.#call('POST', '/v2/rps/devices', { mac, serverId });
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
   * @param replace  This MAC already has a record at YMCS and the details have
   *   changed. Whether their API treats a second add as an update or refuses
   *   it as a duplicate is not something this can know, so it does not guess:
   *   the add is tried, and only if YMCS refuses it *because a record is
   *   already there* is the old one removed and a new one put in its place.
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
      if (!replace || err.details?.retry) throw err;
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
    const rows = found?.data ?? [];
    return { known: rows.length > 0, detail: found };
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
function ymcsMessage(json) {
  if (!json) return '';
  const detail = Array.isArray(json.details)
    ? json.details.map((d) => `${d.field}: ${d.message}`).join('; ')
    : '';
  return [json.message || json.msg || '', detail].filter(Boolean).join(' -- ');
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

/** Builds the driver for a vendor and a set of credentials. */
export function redirectDriver({ vendor, keyId, secret, baseUrl } = {}) {
  let kind = (vendor || 'yealink').toLowerCase();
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
