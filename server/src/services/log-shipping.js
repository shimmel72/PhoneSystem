import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { mailer } from './mailer.js';
import { platformAlertEmail } from './ceiling-alerts.js';

/**
 * The activity log, sent as it grows to a log system the operator runs, so
 * that a copy exists where nobody with this server's root password can change
 * it. Off until a platform administrator sets it up.
 *
 * Two ways: syslog over TLS (RFC 5425, one RFC 5424 message per entry), or
 * HTTPS, a batch of entries as JSON in one POST.
 *
 * It reads the audit_log table from the id it got to, not audit.log from a
 * byte: the file is rewritten whenever it is trimmed, which moves every byte
 * in it, and can be switched off; the table's ids only go up, and a restored
 * backup brings back the position that goes with its rows. The position moves
 * only after the other side has taken a batch. So while it is down nothing is
 * lost, and after a break in the middle of a batch the batch is sent again:
 * each entry carries its `id`, by which a second copy is known.
 *
 * Nothing here runs while a change is being made. A timer reads what was
 * written, and a log system that is slow or gone costs the portal one waiting
 * connection.
 */

const BATCH_ENTRIES = 500;
const BATCH_BYTES = 1024 * 1024;
/** Many syslog servers cut a message at 8 KB unless told otherwise. */
const SYSLOG_BYTES = 7900;
const TIMEOUT = () => Number(process.env.LOG_SHIPPING_TIMEOUT_MS) || 15_000;
/** Told by email once when nothing has been taken for this long. */
const TELL_AFTER_MS = 60 * 60_000;
const RUN_LIMIT_MS = 25_000;

const OFF = { on: false, kind: 'https', url: '', header: 'Authorization', format: 'ndjson', host: '', port: 6514, certificate: '' };
const json = (key, fallback) => {
  try {
    return { ...fallback, ...JSON.parse(platformSetting(key) || '{}') };
  } catch {
    return { ...fallback };
  }
};
export const shippingSettings = () => json('log_shipping', OFF);
const status = () => json('log_shipping_status', { last_ok_at: null, last_error: '', failing_since: null, told: false });
const setStatus = (s) => setPlatformSetting('log_shipping_status', JSON.stringify(s), 'log shipping');
const position = () => Number(platformSetting('log_shipping_position')) || 0;
const newest = () => db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM audit_log').get().id;

/** Where it goes, as one line for a page or an entry in the log. */
export const targetOf = (s) => (s.kind === 'syslog' ? `${s.host}:${s.port} (syslog over TLS)` : s.url);

/** What the page shows. The key is said to be there, and never given back. */
export function shippingState() {
  const s = shippingSettings();
  const st = status();
  const at = position();
  return {
    ...s,
    has_secret: Boolean(platformSetting('log_shipping_secret')),
    started: platformSetting('log_shipping_position') !== '',
    waiting: s.on ? db.prepare('SELECT count(*) AS n FROM audit_log WHERE id > ?').get(at).n : null,
    last_ok_at: st.last_ok_at,
    last_error: st.last_error,
    failing_since: st.failing_since,
  };
}

// ---------------------------------------------------------------- settings ---

const bad = (field, text) => new HttpError(422, 'Validation failed', { [field]: text });

/** The settings as they will be used, or a sentence about which box is wrong. */
function checked(input) {
  const s = { ...OFF, ...input };
  if (s.certificate) {
    try {
      // Every certificate in it, or the connection would fail later with a
      // sentence nobody can act on.
      for (const pem of s.certificate.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [null]) new X509Certificate(pem);
    } catch {
      throw bad('certificate', 'That is not a certificate. It starts with -----BEGIN CERTIFICATE-----');
    }
    if (/PRIVATE KEY/.test(s.certificate)) throw bad('certificate', 'That has a private key in it. Paste only the certificate.');
  }
  if (s.kind === 'syslog') {
    const host = String(s.host).trim().replace(/^\[|\]$/g, '');
    if (!net.isIP(host) && !/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(host)) throw bad('host', 'A name or an address, without https:// or a port');
    return { ...s, host };
  }
  let u;
  try {
    u = new URL(s.url);
  } catch {
    throw bad('url', 'The whole address, starting with https://');
  }
  if (u.protocol !== 'https:') throw bad('url', 'It has to start with https://');
  if (u.username || u.password) throw bad('url', 'Put the key in the box for it, not in the address');
  if (s.header && !/^[A-Za-z0-9-]{1,60}$/.test(s.header)) throw bad('header', 'The name of one header, such as Authorization');
  if (/^(host|content-length|content-type|connection|transfer-encoding)$/i.test(s.header)) throw bad('header', 'That header is not one a key goes in');
  return { ...s, url: u.href };
}

const sameTarget = (a, b) => a.kind === b.kind && (a.kind === 'syslog' ? a.host === b.host : hostOf(a.url) === hostOf(b.url));
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/**
 * The key to use: the one typed, or else the saved one when it is still the
 * same machine. A key saved for one place is never sent to another because
 * its box was left empty.
 */
function secretFor(next, typed) {
  if (next.kind !== 'https') return '';
  if (typed) {
    if (/[\r\n]/.test(typed)) throw bad('secret', 'The key has to be on one line');
    return typed;
  }
  const saved = platformSetting('log_shipping_secret');
  return saved && sameTarget(shippingSettings(), next) ? decrypt(saved) : '';
}

export function saveShipping({ secret = '', from, ...input }, by) {
  const next = input.on || input.url || input.host ? { ...checked(input), on: Boolean(input.on) } : { ...OFF };
  const key = secretFor(next, secret);
  // Where to begin is asked when it is switched on or pointed elsewhere, and
  // left alone otherwise.
  if (from === 'beginning') setPlatformSetting('log_shipping_position', '0', by);
  else if (from === 'now' || (next.on && platformSetting('log_shipping_position') === '')) setPlatformSetting('log_shipping_position', String(newest()), by);
  setPlatformSetting('log_shipping', JSON.stringify(next), by);
  setPlatformSetting('log_shipping_secret', key ? encrypt(key) : '', by);
  setStatus({ ...status(), last_error: '', failing_since: null, told: false });
  wait = 0;
  failures = 0;
  most = BATCH_ENTRIES;
  return shippingState();
}

// ------------------------------------------------------------------- sending ---

const entryOf = (row) => {
  let detail = row.detail;
  try {
    detail = JSON.parse(row.detail);
  } catch {
    // Written as a sentence.
  }
  const { created_at: at, ...rest } = row;
  return { ...rest, at: `${at.replace(' ', 'T')}Z`, server: serverName(), detail };
};
/** Which portal, for a log system that hears from several. */
const serverName = () => hostOf(process.env.PUBLIC_BASE_URL ?? '') || os.hostname();

/** An entry too large for the other side. The whole of it stays in the portal, and it says that it was cut. */
const cut = (entry) => ({ ...entry, detail: `${JSON.stringify(entry.detail).slice(0, 1500)}... (cut short; the rest is in the portal)` });

/** One entry as an RFC 5424 message: facility 13 (log audit), severity 6. */
export function syslogMessage(entry) {
  let text = JSON.stringify(entry);
  if (Buffer.byteLength(text) > SYSLOG_BYTES) text = JSON.stringify(cut(entry));
  const host = entry.server.replace(/[^\x21-\x7e]/g, '').slice(0, 255) || '-';
  return Buffer.from(`<110>1 ${entry.at} ${host} phonesystem - audit - ${text}`);
}

const trust = (s) => (s.certificate ? { ca: [...tls.rootCertificates, s.certificate] } : {});
const reason = (err) => ({
  ECONNREFUSED: 'nothing is listening at that address and port',
  ENOTFOUND: 'there is no such name',
  EAI_AGAIN: 'the name could not be looked up',
  ETIMEDOUT: 'it did not answer in time',
  EHOSTUNREACH: 'it could not be reached',
  ECONNRESET: 'it closed the connection part way',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its certificate is self-signed. Paste that certificate into its box',
  SELF_SIGNED_CERT_IN_CHAIN: 'its certificate is from a private authority. Paste that authority\'s certificate into its box',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its certificate is not from an authority this server trusts. Paste the authority\'s certificate into its box',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'its certificate is not from an authority this server trusts. Paste the authority\'s certificate into its box',
  ERR_TLS_CERT_ALTNAME_INVALID: 'its certificate is for another name',
  CERT_HAS_EXPIRED: 'its certificate has expired',
}[err.code] ?? err.message);

function sendHttps(s, secret, entries) {
  const body = s.format === 'json' ? JSON.stringify(entries) : `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  return new Promise((resolve, reject) => {
    const req = https.request(s.url, {
      method: 'POST',
      ...trust(s),
      agent: false,
      headers: {
        'content-type': s.format === 'json' ? 'application/json' : 'application/x-ndjson',
        'content-length': Buffer.byteLength(body),
        'user-agent': 'PhoneSystem-log-shipping',
        ...(secret ? { [s.header || 'Authorization']: secret } : {}),
      },
    }, (res) => {
      // What it says is thrown away: it could be anything, and only the
      // number matters. A redirect is refused, or the key would follow it.
      res.resume();
      res.on('error', () => {});
      if (res.statusCode >= 200 && res.statusCode < 300) resolve();
      else {
        const why = { 401: 'it did not accept the key', 403: 'it did not accept the key', 404: 'there is nothing at that address', 413: 'it says that is too much at once' }[res.statusCode];
        reject(Object.assign(new Error(`it answered ${res.statusCode}${why ? `: ${why}` : ''}`), { tooLarge: res.statusCode === 413 }));
      }
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(), { code: 'ETIMEDOUT' })), TIMEOUT());
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end(body);
  });
}

/**
 * Syslog has no answer. What there is: after the last message this side says
 * that it has finished, and a server that has read everything closes as well.
 * One that keeps the connection open is taken to have read it. One that
 * closes before it was told that this was all is not: it may have read
 * nothing, and a receiver that is shutting down does exactly that.
 */
function sendSyslog(s, entries) {
  const messages = entries.map(syslogMessage);
  const body = Buffer.concat(messages.flatMap((m) => [Buffer.from(`${m.length} `), m]));
  return new Promise((resolve, reject) => {
    let finished = false;
    const later = (fn, ms) => setTimeout(fn, ms).unref();
    const socket = tls.connect({ host: s.host, port: s.port, ...(net.isIP(s.host) ? {} : { servername: s.host }), ...trust(s) }, () => {
      socket.write(body, () => later(() => {
        if (socket.destroyed || socket.readableEnded) return;
        finished = true;
        socket.end();
        later(() => {
          resolve();
          socket.destroy();
        }, 3000);
      }, 250));
    });
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error(), { code: 'ETIMEDOUT' })), TIMEOUT());
    socket.on('data', () => {});
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      if (finished) resolve();
      else reject(Object.assign(new Error(), { code: 'ECONNRESET' }));
    });
  });
}

const send = (s, secret, entries) => (s.kind === 'syslog' ? sendSyslog(s, entries) : sendHttps(s, secret, entries));

/** Sends one made-up entry to what is typed in the form, saved or not. */
export async function testShipping({ secret = '', from: _from, ...input }, by) {
  const s = checked(input);
  const key = secretFor(s, secret);
  const entry = entryOf({
    id: 0, actor_id: null, actor_email: by, actor_role: '', reseller_id: null, tenant_id: null, action: 'log_shipping.test',
    entity: '', entity_id: '', detail: 'A test. Nothing was changed.', ip: '', created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  });
  try {
    await send(s, key, [entry]);
  } catch (err) {
    throw new HttpError(422, `Not sent: ${reason(err)}.`);
  }
}

let running = false;
/** Passes left out after a failure: longer each time, five minutes at most. */
let wait = 0;
let failures = 0;
/** Fewer at a time for a receiver that said a batch was too much. */
let most = BATCH_ENTRIES;

/** Sends what is waiting. From a timer; never throws. */
export async function shipAuditLog() {
  const s = shippingSettings();
  if (!s.on || running) return 0;
  if (wait > 0) {
    wait -= 1;
    return 0;
  }
  running = true;
  let shipped = 0;
  try {
    const secret = s.kind === 'https' && platformSetting('log_shipping_secret') ? decrypt(platformSetting('log_shipping_secret')) : '';
    const page = db.prepare('SELECT * FROM audit_log WHERE id > ? ORDER BY id LIMIT ?');
    for (const started = Date.now(); Date.now() - started < RUN_LIMIT_MS;) {
      const at = position();
      const batch = [];
      let last = at;
      let bytes = 0;
      for (const row of page.iterate(at, most)) {
        bytes += row.detail.length + 300;
        if (batch.length && bytes > BATCH_BYTES) break;
        batch.push(entryOf(row));
        last = row.id;
      }
      if (!batch.length) break;
      try {
        await send(s, secret, batch);
      } catch (err) {
        if (!err.tooLarge) throw err;
        // Fewer at a time from now on; and one that is too much by itself is
        // sent cut short, or it would hold up everything behind it.
        if (batch.length > 1) {
          most = Math.max(1, Math.floor(batch.length / 4));
          continue;
        }
        await send(s, secret, batch.map(cut));
      }
      // Changed while this was on its way: the new settings start where they
      // were told to.
      if (JSON.stringify(shippingSettings()) !== JSON.stringify(s) || position() !== at) break;
      db.transaction(() => {
        setPlatformSetting('log_shipping_position', String(last), 'log shipping');
        setStatus({ last_ok_at: new Date().toISOString(), last_error: '', failing_since: null, told: false });
      })();
      shipped += batch.length;
      failures = 0;
    }
  } catch (err) {
    failures += 1;
    wait = Math.min(29, 2 ** failures - 1);
    await failed(reason(err)).catch((e) => console.error(`[log-shipping] ${e.message}`));
  } finally {
    running = false;
  }
  return shipped;
}

async function failed(why) {
  const now = status();
  const next = { ...now, last_error: why, failing_since: now.failing_since ?? new Date().toISOString() };
  if (!now.failing_since) console.error(`[log-shipping] the activity log was not sent: ${why}. It is kept and tried again.`);
  const due = !now.told && Date.now() - Date.parse(next.failing_since) >= TELL_AFTER_MS;
  setStatus({ ...next, told: now.told || due });
  if (!due) return;
  const to = platformAlertEmail();
  if (!to || !mailer().configured) return;
  await mailer().send({
    to,
    subject: 'The activity log is not reaching your log system',
    text: [
      `Nothing has been accepted by ${targetOf(shippingSettings())} for an hour: ${why}.`,
      'Nothing is lost. The entries are kept, and are sent by themselves when it answers again.',
      'The settings are on the Activity log page. This is the only message about it until it works again.',
    ].join('\n\n'),
  });
}
