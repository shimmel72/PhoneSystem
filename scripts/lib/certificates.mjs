/**
 * Whether the certificate Asterisk serves is one a phone will accept.
 *
 * Asterisk cannot read /etc/letsencrypt, so it serves a copy, in
 * /etc/asterisk/keys, that a certbot deploy hook refreshes on each renewal
 * (deploy/asterisk/certbot-deploy-hook.sh). On the live switch the hook
 * never copied anything, the copy expired on the day with its renewal
 * sitting in /etc/letsencrypt/live, and every app sat on "Registering...":
 * the WebSocket on 8089 still answered, and every TLS handshake with it
 * failed. Nothing in Asterisk's log says so, and the renewal looked like a
 * success from certbot's side.
 *
 * So four things are compared: the copy's dates; the copy against the
 * certificate certbot has for the same host, which is newer when a renewal
 * was never copied; whether the hook that copies it is there to run; and
 * the certificate Asterisk actually hands out, which is still the old one
 * until it re-reads the file.
 *
 * Kept apart from asterisk-doctor.mjs so it can be tested: nothing here reads
 * a file, and servedCertificate() is the one function that touches the
 * network, connecting only where it is told to.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const DAY = 24 * 60 * 60_000;

/** Within this many days of running out is a warning. certbot renews at 30. */
export const EXPIRING_DAYS = 14;

/** What the checks need from a certificate. */
function describe(x509) {
  return {
    notBefore: new Date(x509.validFrom),
    notAfter: new Date(x509.validTo),
    names: String(x509.subjectAltName ?? '')
      .split(/,\s*/)
      .filter((n) => n.startsWith('DNS:'))
      .map((n) => n.slice(4)),
    issuer: x509.issuer,
    fingerprint: x509.fingerprint256,
    x509,
  };
}

/**
 * The first certificate in a PEM file's text -- the server's own, in a full
 * chain -- or null when there is none that parses.
 */
export function parseCertificate(pem) {
  const block = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(String(pem ?? ''));
  if (!block) return null;
  try {
    return describe(new crypto.X509Certificate(block[0]));
  } catch {
    return null;
  }
}

/**
 * Whether a certificate is good for a host, by TLS's own rules: a wildcard
 * covers one label, a SAN counts whether or not it is the common name, and a
 * parent domain covers nothing below it. A wildcard name itself (from the
 * names of a certificate, when that is all there is to go by) is looked for as
 * it is written, as the hook does.
 */
export function covers(cert, host) {
  if (!cert || !host) return false;
  if (host.startsWith('*.')) return cert.names.some((n) => n.toLowerCase() === host.toLowerCase());
  return cert.x509.checkHost(host) !== undefined;
}

/**
 * The hosts Asterisk's certificate has to cover, the way the hook decides
 * them: the registrar host the portal gives phones, when it is a name, or
 * else every name in the certificate Asterisk has now.
 */
export function certificateHosts({ registrarHost, copy }) {
  const host = String(registrarHost ?? '').trim();
  if (host && !net.isIP(host.replace(/^\[|\]$/g, ''))) return [host];
  return copy?.names ?? [];
}

/**
 * Of certbot's lineages ({ dir, cert } each), the one that covers every host,
 * and of those the one that runs out last -- an older lineage certbot no
 * longer renews can still be lying there. Null when none does.
 */
export function findLineage(lineages, hosts) {
  if (!hosts?.length) return null;
  let best = null;
  for (const l of lineages ?? []) {
    if (!l?.cert || !hosts.every((h) => covers(l.cert, h))) continue;
    if (!best || l.cert.notAfter > best.cert.notAfter) best = l;
  }
  return best;
}

/**
 * The command that copies the certificate to Asterisk now.
 *
 * The installed hook when it is one that will: there, executable, and not
 * the old one, which looks for sip.example.com and copies nothing -- telling
 * somebody to run that is telling them to do nothing and call it fixed.
 * Otherwise the repository's own hook, run by sh so its mode does not
 * matter, and told where the portal's settings are, since only update.sh
 * writes that into the installed one.
 *
 * @param {object|null} hook  { path, present, executable, old }, or null
 *   when the host has no /etc/letsencrypt
 * @param {object} p
 * @param {string} p.envFile   the portal's .env, for SIP_REGISTRAR_HOST
 * @param {string} p.repoHook  deploy/asterisk/certbot-deploy-hook.sh in this checkout
 */
export function copyNowCommand(hook, { envFile, repoHook }) {
  return hook?.present && hook.executable && !hook.old
    ? `sudo ${hook.path}`
    : `sudo PORTAL_ENV=${envFile} sh ${repoHook}`;
}

/**
 * The certificate a TLS server hands out, without judging it: an expired or
 * mismatched one is exactly what this is asked to find. Resolves to { cert }
 * or { error }, never rejects.
 */
export function servedCertificate({ host, port, servername, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    let socket;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      socket?.destroy();
      resolve(result);
    };
    socket = tls.connect({
      host,
      port,
      // SNI is a name, never an address (RFC 6066).
      servername: servername && !net.isIP(servername) ? servername : undefined,
      rejectUnauthorized: false,
    });
    socket.setTimeout(timeoutMs, () => finish({ error: `no answer in ${timeoutMs / 1000}s` }));
    socket.once('secureConnect', () => {
      const peer = socket.getPeerX509Certificate();
      finish(peer ? { cert: describe(peer) } : { error: 'no certificate was offered' });
    });
    socket.once('error', (err) => finish({ error: err.code || err.message }));
  });
}

const day = (d) => d.toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.floor((to - from) / DAY);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * What to say about all of it, as { level, name, detail, fix } entries in
 * the doctor's form.
 *
 * @param {object} p
 * @param {Date}   p.now
 * @param {string} p.file           Asterisk's copy (http.conf's tlscertfile)
 * @param {object|null} p.copy      parseCertificate() of it
 * @param {'ok'|'missing'|'denied'|'invalid'} p.copyState
 * @param {string[]} p.hosts        certificateHosts()
 * @param {object} p.letsencrypt    { present, readable, live, lineage }:
 *   whether /etc/letsencrypt is there, whether live/ could be read, its path,
 *   and findLineage()'s answer
 * @param {object} [p.hook]         { path, present, executable, old }
 * @param {object} [p.served]       { endpoint, servername, cert | error }
 * @param {object} p.fixes          { copyNow, update, doctor }: commands
 */
export function certificateChecks({ now = new Date(), file, copy, copyState, hosts, letsencrypt, hook, served, fixes }) {
  const out = [];
  const say = (level, name, detail, fix) => out.push({ level, name, detail, fix });
  const lineage = letsencrypt?.lineage ?? null;
  const restart = 'then, at a quiet moment, sudo systemctl restart asterisk -- TLS on 5061 reads it only at a start';
  const forHosts = hosts.length ? hosts.join(', ') : 'the SIP host';
  const renewed = !!(lineage && copy && lineage.cert.notAfter > copy.notAfter && lineage.cert.fingerprint !== copy.fingerprint);
  const renewedFix = `${fixes.copyNow}; ${restart}`;

  // ---- Asterisk's copy, by its own dates.
  if (copyState === 'denied') {
    say('warn', 'TLS certificate', `could not read ${file} -- run this as root to check it`, fixes.doctor);
  } else if (copyState === 'missing') {
    say('bad', 'TLS certificate',
      `${file} does not exist, so Asterisk has no certificate for the app's WebSocket on 8089 or for TLS on 5061`,
      lineage
        ? renewedFix
        : `certbot has no certificate for ${forHosts}: sudo certbot certonly -d ${hosts[0] ?? '<the SIP host>'} ` +
          `(the way this host gets its certificates), then ${fixes.copyNow}`);
  } else if (copyState === 'invalid' || !copy) {
    say('bad', 'TLS certificate', `${file} holds no certificate that can be read`,
      lineage ? renewedFix : `put the certificate for ${forHosts} there, then: sudo asterisk -rx 'module reload http'`);
  } else if (copy.notAfter <= now) {
    const ago = daysBetween(copy.notAfter, now);
    say('bad', 'TLS certificate',
      `Asterisk's certificate for ${copy.names.join(', ') || file} expired on ${day(copy.notAfter)}` +
        `${ago ? ` (${plural(ago, 'day')} ago)` : ''} -- every app fails its TLS handshake on 8089 and sits on ` +
        '"Registering...", and desk phones on TLS cannot connect',
      renewed
        ? `certbot renewed it (good until ${day(lineage.cert.notAfter)}) and it was never copied: ${renewedFix}`
        : lineage
          ? `certbot has not renewed it either: sudo certbot renew, and read what it says; then ${renewedFix}`
          : `certbot has no newer certificate for ${forHosts} to copy. Renew it, then ${fixes.copyNow}`);
  } else if (copy.notAfter - now <= EXPIRING_DAYS * DAY) {
    const left = daysBetween(now, copy.notAfter);
    say('warn', 'TLS certificate',
      `Asterisk's certificate for ${copy.names.join(', ') || file} runs out on ${day(copy.notAfter)}, in ` +
        `${plural(left, 'day')}; after that no app can connect`,
      renewed
        ? `certbot has renewed it and it was never copied: ${renewedFix}`
        : 'certbot renews thirty days ahead, so it is failing to: sudo certbot renew --dry-run');
  } else {
    say('ok', 'TLS certificate',
      `${copy.names.join(', ') || file}, good until ${day(copy.notAfter)} (${plural(daysBetween(now, copy.notAfter), 'day')})`);
  }

  // ---- certbot's certificate, and the hook that copies it.
  if (letsencrypt?.present) {
    const ours = lineage || /Let's Encrypt/i.test(copy?.issuer ?? '');
    if (!letsencrypt.readable) {
      say('warn', 'Certificate renewal', `could not read ${letsencrypt.live} -- run this as root to compare ` +
        'Asterisk\'s copy with certbot\'s', fixes.doctor);
    } else if (renewed && copy.notAfter > now) {
      // An expired copy has had this said above already.
      say('bad', 'Certificate renewal',
        `certbot renewed the certificate on ${day(lineage.cert.notBefore)} (${lineage.dir}, good until ` +
          `${day(lineage.cert.notAfter)}) and Asterisk still has the one before it -- the renewal hook is missing ` +
          'or broken, and the copy runs out on ' + day(copy.notAfter),
        renewedFix);
    } else if (!lineage && ours && hosts.length) {
      say('warn', 'Certificate renewal',
        `nothing in ${letsencrypt.live} covers ${forHosts}, so no renewal will reach Asterisk`,
        `sudo certbot certonly -d ${hosts[0]} (or certbot --expand with it added), then ${fixes.copyNow}`);
    }

    if (hook && ours) {
      const runsOut = copy
        ? ` -- Asterisk's copy ${copy.notAfter <= now ? 'ran' : 'runs'} out on ${day(copy.notAfter)}`
        : '';
      if (!hook.present) {
        say('bad', 'Certificate renewal',
          `no deploy hook at ${hook.path}, so certbot renews the certificate and Asterisk never gets it${runsOut}`,
          fixes.update);
      } else if (!hook.executable) {
        say('bad', 'Certificate renewal', `${hook.path} is not executable, so certbot skips it${runsOut}`,
          `sudo chmod 0755 ${hook.path}`);
      } else if (hook.old) {
        say('bad', 'Certificate renewal',
          `${hook.path} is the old hook: nothing tells it the SIP host, so it looks for sip.example.com, ` +
            `finds no certificate for it and copies nothing, on every renewal${runsOut}`,
          fixes.update);
      } else if (lineage && !renewed) {
        say('ok', 'Certificate renewal', `${hook.path} copies each renewal of ${lineage.dir} to Asterisk`);
      }
    }
  }

  // ---- what Asterisk actually hands out.
  if (served) {
    const check = `openssl s_client -connect ${served.endpoint}${served.servername ? ` -servername ${served.servername}` : ''} ` +
      '</dev/null 2>/dev/null | openssl x509 -noout -dates';
    if (served.error) {
      say('bad', 'Certificate served',
        `nothing answered TLS on ${served.endpoint} (${served.error}) -- the app's WebSocket cannot connect`,
        'sudo asterisk -rx \'http show status\' -- it should list the TLS address; if not, check tlsenable ' +
          'and the certificate paths in /etc/asterisk/http.conf, then: sudo asterisk -rx \'module reload http\'');
    } else if (copy && served.cert.fingerprint === copy.fingerprint) {
      // The same one. Expired, it has been said already, and a green line
      // beside it would read as something being fine.
      if (copy.notAfter > now) say('ok', 'Certificate served', `${served.endpoint} hands out the certificate in ${file}`);
    } else if (copy) {
      const expired = served.cert.notAfter <= now;
      say(expired ? 'bad' : 'warn', 'Certificate served',
        `${served.endpoint} hands out a certificate ${expired ? 'that expired' : 'good until'} ` +
          `${day(served.cert.notAfter)}, not the one in ${file} (good until ${day(copy.notAfter)}) -- ` +
          'Asterisk has not re-read the copy',
        `sudo asterisk -rx 'module reload http' -- and if it still hands out the old one, ` +
          `sudo systemctl restart asterisk at a quiet moment. To see it: ${check}`);
    } else if (served.cert.notAfter <= now) {
      say('bad', 'Certificate served',
        `${served.endpoint} hands out a certificate that expired on ${day(served.cert.notAfter)}`, check);
    }
  }
  return out;
}
