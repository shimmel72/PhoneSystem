import { HttpError } from '../lib/http.js';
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
    const found = (rows || []).find((s) => (s.url ?? s.server_url) === url);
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

  async register({ mac, url, user, password, model }) {
    if (!mac) throw new HttpError(422, 'A MAC address is required to register a phone');
    const serverId = await this.#ensureServer({ url, user, password });
    await this.#call('POST', this.paths.deviceAdd, {
      body: {
        mac,
        server_id: serverId,
        // Yealink wants a model on the device; it is cosmetic in the console
        // but rejected as missing on some tenants, so it is sent when known.
        ...(model ? { device_model: model } : {}),
      },
    });
    return { ok: true, mac, url, server_id: serverId };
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

  async test() {
    // The cheapest authenticated call there is: list the servers. It touches
    // signing, the key, and the region all at once, and returns nothing
    // sensitive.
    const list = await this.#call('POST', this.paths.serverList, { body: { key: '' } });
    const rows = Array.isArray(list) ? list : (list?.list ?? list?.servers ?? []);
    return { ok: true, detail: `Yealink accepted the key. ${(rows || []).length} server(s) configured.` };
  }
}

/** Builds the driver for a vendor and a set of credentials. */
export function redirectDriver({ vendor, keyId, secret, baseUrl } = {}) {
  const kind = (vendor || 'yealink').toLowerCase();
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
