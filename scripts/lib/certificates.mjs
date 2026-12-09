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
 * And a fifth, found once the hook was mended and there was still nothing
 * for it to copy: whether certbot can renew the certificate at all. Both on
 * the switch had been issued with `certbot certonly --manual`, somebody
 * putting a DNS record in by hand, and certbot cannot do that for itself:
 * every `certbot renew` failed on them, with "An authentication script must
 * be provided with --manual-auth-hook", from the day each was due until the
 * day it ran out. certbot's renewal configuration for a lineage says how it
 * was issued, so that is read as well.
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

const unquote = (s) => (/^(["']).*\1$/s.test(s) ? s.slice(1, -1) : s);

/**
 * Where a value in triple quotes `q` ends on `line`, as configobj finds it:
 * at the first `q` with nothing after it but blanks and a comment. So a
 * value with a quote at its end -- certbot writes '''/a.sh "x" 'y'''' for a
 * hook with both kinds in it -- keeps it. -1 when there is none.
 */
function tripleEnd(line, q) {
  for (let at = line.indexOf(q); at !== -1; at = line.indexOf(q, at + 1)) {
    if (/^\s*(#.*)?$/.test(line.slice(at + 3))) return at;
  }
  return -1;
}

/**
 * A certbot renewal configuration, /etc/letsencrypt/renewal/<name>.conf,
 * read the way certbot reads it, which is with configobj: `key = value`
 * lines, the certificate's files at the top and how it was issued under
 * [renewalparams]; # comments, on a line of their own or after a value that
 * is not quoted; a value in quotes, or in triple quotes over several lines.
 *
 * A line that is none of those, or a setting or a section given twice, is a
 * file configobj refuses -- and certbot with it, which calls it a "parse
 * failure" and renews nothing in it. So that is an answer here as well, as
 * { error }, and never a throw.
 *
 * @returns {{ top: object, sections: object } | { error: string }} with
 *   each [section]'s settings in sections, by name. A [[subsection]]'s are
 *   not its parent's, and certbot writes none, so they are left out.
 */
export function parseRenewalConf(text) {
  const top = {};
  const sections = {};
  let into = top;
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const at = `line ${i + 1}`;
    if (!line || line.startsWith('#')) continue;

    const section = /^(\[+)\s*([^\]]*?)\s*(\]+)\s*(?:#.*)?$/.exec(line);
    if (section) {
      const [, open, name, close] = section;
      if (open.length !== close.length || !name) return { error: `${at} is not a section certbot can read: ${line}` };
      if (open.length > 1) {
        into = {};
      } else if (Object.hasOwn(sections, name)) {
        return { error: `${at}: [${name}] is there twice` };
      } else {
        into = sections[name] = {};
      }
      continue;
    }

    // Blanks after a value are kept until it is known whether they are in it:
    // in a triple-quoted one going on to the next line, they are.
    const setting = /^("[^"]*"|'[^']*'|[^'"=\s][^=]*?)\s*=\s*(.*)$/.exec(lines[i].trimStart());
    if (!setting) return { error: `${at} is neither a setting nor a section: ${line}` };
    const key = unquote(setting[1]);
    if (Object.hasOwn(into, key)) return { error: `${at}: ${key} is set twice` };
    let value = setting[2];
    const triple = /^("""|''')/.exec(value)?.[1];
    if (triple) {
      // On one line, or else up to the first line after it with the quotes
      // in, as configobj reads it: those lines are the value whatever they
      // look like, and quotes anywhere else on the first line are an error.
      const first = value.slice(3);
      const end = tripleEnd(first, triple);
      if (end !== -1) {
        value = first.slice(0, end);
      } else if (first.includes(triple)) {
        return { error: `${at}: ${key}'s value has something after its closing ${triple}` };
      } else {
        let rest = first;
        while (i + 1 < lines.length && !lines[i + 1].includes(triple)) rest += `\n${lines[++i]}`;
        if (i + 1 >= lines.length) return { error: `${at}: ${key}'s value has no closing ${triple}` };
        const last = lines[++i];
        const close = tripleEnd(last, triple);
        if (close === -1) return { error: `line ${i + 1}: ${key}'s value has something after its closing ${triple}` };
        value = `${rest}\n${last.slice(0, close)}`;
      }
    } else if (/^["']/.test(value)) {
      const end = value.indexOf(value[0], 1);
      if (end === -1) return { error: `${at}: ${key}'s value has no closing quote` };
      value = value.slice(1, end);
    } else {
      value = value.replace(/#.*$/, '').trim();
    }
    into[key] = value;
  }
  return { top, sections };
}

/** The files every renewal configuration names; certbot skips one without them. */
const LINEAGE_FILES = ['cert', 'privkey', 'chain', 'fullchain'];

/**
 * How certbot renews a lineage, from its renewal configuration as the doctor
 * read it: { file, text }, or { file } with missing, denied or error when it
 * could not be read.
 *
 * `state` is one of
 *   ok          certbot renews it by itself, and `how` says with what
 *   manual      issued with --manual and no --manual-auth-hook. certbot
 *               renews non-interactively, even run from a terminal, and the
 *               manual plugin will not start that way without a hook, so
 *               every renewal fails on it
 *   disabled    issued with --no-autorenew: `autorenew` (as written) is
 *               False, and certbot renew passes the lineage over as "not yet
 *               due for renewal", every time, however it proves the names.
 *               `byHand` is whether it would be `manual` besides
 *   missing     there is none, so `certbot renew` never sees the lineage
 *   invalid     one certbot cannot use either, so it skips the lineage as a
 *               "parse failure" on every renewal; `problem` says why
 *   unreadable  one this could not read, which says nothing about certbot
 *
 * And, when they are set, what a renewal is handed to: `installer`, a
 * plugin that puts the certificate in its server and reloads it (nginx, for
 * one issued with certbot --nginx), and `deployHook`, a command run after
 * each renewal of this lineage (written as renew_hook). One issued with
 * certonly has neither, and whatever serves it goes on serving the old one.
 */
export function renewalConfig({ file, text, missing, denied, error }) {
  if (missing) return { file, state: 'missing' };
  if (denied || error !== undefined || typeof text !== 'string') {
    return { file, state: 'unreadable', problem: denied ? 'permission denied' : String(error ?? 'not read') };
  }
  const conf = parseRenewalConf(text);
  if (conf.error) return { file, state: 'invalid', problem: conf.error };
  const absent = LINEAGE_FILES.filter((k) => !conf.top[k]);
  if (absent.length) return { file, state: 'invalid', problem: `it names no ${absent.join(', ')} file` };
  const params = conf.sections.renewalparams;
  if (!params) return { file, state: 'invalid', problem: 'it has no [renewalparams] section' };
  const authenticator = params.authenticator ?? '';
  if (!authenticator) return { file, state: 'invalid', problem: 'it names no authenticator' };
  const renewBefore = conf.top.renew_before_expiry || undefined;
  // An older certbot wrote some plugins' names with where they came from in
  // front, as in certbot-dns-cloudflare:dns-cloudflare. And it reads "None"
  // back as no value at all.
  const set = (v) => (v && v !== 'None' ? v : undefined);
  const manual = /(^|:)manual$/.test(authenticator);
  const hook = manual ? set(params.manual_auth_hook) : undefined;
  const handedTo = {
    installer: set(params.installer),
    deployHook: set(params.renew_hook) ?? set(params.deploy_hook),
  };
  // Before any of that is tried, certbot asks whether the lineage is to be
  // renewed at all, reading autorenew as configobj's as_bool does.
  if (/^(false|no|off|0)$/i.test(params.autorenew ?? '')) {
    return {
      file, state: 'disabled', autorenew: params.autorenew, byHand: manual && !hook, authenticator, renewBefore, ...handedTo,
    };
  }
  if (manual && !hook) return { file, state: 'manual', authenticator, renewBefore, ...handedTo };
  return { file, state: 'ok', authenticator, how: hook ? `manual, with ${hook}` : authenticator, renewBefore, ...handedTo };
}

const UNIT = { s: 1000, mi: 60_000, h: 60 * 60_000, d: DAY, w: 7 * DAY, mo: 30 * DAY, y: 365 * DAY };

/**
 * When certbot starts renewing a certificate. renew_before_expiry ahead of
 * its end, when the renewal configuration sets it ("30 days", "2 weeks", a
 * bare number of days); otherwise two thirds of the way through its life,
 * or half of it for one shorter than ten days, which is certbot's own
 * default -- 30 days ahead, for a certificate good for 90. certbot asks
 * Let's Encrypt first (ACME renewal info), which answers much the same.
 */
export function renewalDue(cert, renewBefore) {
  const text = String(renewBefore ?? '').trim().toLowerCase();
  if (text) {
    let ms = /^\d+$/.test(text) ? Number(text) * DAY : 0;
    for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(s|mi|h|d|w|mo|y)[a-z]*/g)) ms += Number(m[1]) * UNIT[m[2]];
    if (ms > 0) return new Date(cert.notAfter.getTime() - ms);
  }
  const life = cert.notAfter - cert.notBefore;
  return new Date(cert.notBefore.getTime() + (life < 10 * DAY ? life / 2 : (life * 2) / 3));
}

/**
 * A way for certbot to prove a name with nobody there: a DNS plugin, which
 * works for a switch with no web server on port 80 and for a wildcard.
 * Cloudflare's is the one these fixes name; docs/deploy-centos10.md says
 * what to do with another provider.
 */
export const CLOUDFLARE_INI = '/etc/letsencrypt/cloudflare.ini';
export const DNS_CLOUDFLARE =
  `-a dns-cloudflare --dns-cloudflare-credentials ${CLOUDFLARE_INI} --dns-cloudflare-propagation-seconds 30`;
const DNS_SETUP = [
  'sudo dnf install python3-certbot-dns-cloudflare    (from EPEL)',
  `a Cloudflare API token that can edit DNS in the one zone, in ${CLOUDFLARE_INI} as ` +
    `dns_cloudflare_api_token = <token>; then sudo chmod 0600 ${CLOUDFLARE_INI}`,
];
const OTHER_DNS = 'Another DNS provider has its own certbot-dns-* plugin: docs/deploy-centos10.md, 7.9, ' +
  '"A certificate that renews itself"';

/**
 * For a lineage that is not Asterisk's -- the portal's, as like as not --
 * when nothing in its renewal configuration hands a renewal on. nginx serves
 * the certificate it read until it is reloaded, and certbot reloads it only
 * through an installer, which a certificate issued with certonly does not
 * have: without this, the renewal a fix makes possible would never reach it,
 * and the portal's certificate would run out in nginx all the same.
 */
export const RELOAD_NGINX = "--deploy-hook 'systemctl reload nginx'";
const RELOAD_WHY = '(the deploy hook is for the portal\'s nginx, which serves the certificate it read until it is ' +
  'reloaded; nothing else would reload it after a renewal. Another server: its own reload command)';

/** A lineage's name, which is its directory's in live/ and its renewal configuration's. */
const lineageName = (dir) => dir.split('/').filter(Boolean).pop();

/**
 * Of `lineages`, the one with every name lineage `l` has that runs out last,
 * later than `l` does; null when there is none. Most often `l` issued again
 * under a name of its own, as the fixes here do when certbot cannot renew it
 * where it is -- findLineage() has turned to that one for Asterisk already.
 */
export function supersededBy(l, lineages) {
  if (!l?.cert?.names.length) return null;
  let best = null;
  for (const m of lineages ?? []) {
    if (!m?.cert || m.dir === l.dir || m.cert.notAfter <= l.cert.notAfter) continue;
    if (!l.cert.names.every((n) => covers(m.cert, n))) continue;
    if (!best || m.cert.notAfter > best.cert.notAfter) best = m;
  }
  return best;
}

/** Why certbot will not renew a lineage, in a few words; null when it will, or when that is not known. */
function renewalTrouble(renewal) {
  switch (renewal?.state) {
    case 'manual': return 'it was issued with certbot --manual and has no auth hook';
    case 'disabled': return `its renewal configuration says autorenew = ${renewal.autorenew}, so certbot renew passes it over`;
    case 'missing': return 'certbot has no renewal configuration for it';
    case 'invalid': return 'certbot cannot read its renewal configuration';
    default: return null;
  }
}

/**
 * What to say about a lineage certbot will not renew, or null when it will.
 *
 * `asterisks` is whether it is the one Asterisk's copy comes from. That one
 * is broken once its renewal is due and cannot happen -- certbot is failing
 * on it already, and the copy runs out with it -- and a warning before
 * that, while there is time. Any other lineage is a warning at most: it is
 * not the switch's, though it may well be the portal's, whose running out
 * stops everybody signing in.
 *
 * Issued again, a lineage needs a name of its own: certbot will not make one
 * whose live/ or archive/ directory is there already, which it is for a
 * lineage with no renewal configuration. `taken` is the names in live/.
 *
 * And then the old one is still there, never renewed. `newer` is the lineage
 * that has every name it has and runs out later (supersededBy()), when there
 * is one: the old one is then left over, and what to do is take it away once
 * nothing points at it -- not issue it again, which would only leave another
 * like it, and the same warning, the next time.
 */
function renewalProblem({ lineage, now, asterisks, fixes, restart, taken = [], newer = null }) {
  const { dir, cert, renewal } = lineage;
  if (!renewal || renewal.state === 'ok') return null;
  const name = lineageName(dir);
  if (renewal.state === 'unreadable') {
    return {
      level: 'warn',
      detail: `could not read ${renewal.file} (${renewal.problem}) -- run this as root to see whether certbot can ` +
        `renew ${dir}`,
      fix: fixes.doctor,
    };
  }

  const manual = renewal.state === 'manual';
  const disabled = renewal.state === 'disabled';
  // Issued by hand, whether or not certbot would try to renew it.
  const byHand = manual || (disabled && renewal.byHand);
  const reissue = renewal.state === 'missing' || renewal.state === 'invalid';
  const expired = !!cert && cert.notAfter <= now;
  const due = cert ? renewalDue(cert, renewal.renewBefore) : null;
  const overdue = expired || (!!due && due <= now);
  let detail = {
    manual: `certbot cannot renew ${dir} by itself: it was issued with certbot --manual, a DNS record put in ` +
      `by hand, and ${renewal.file} names no --manual-auth-hook`,
    disabled: `certbot renew never renews ${dir}: ${renewal.file} says autorenew = ${renewal.autorenew} (it was ` +
      'issued with --no-autorenew), so certbot renew passes it over as "not yet due for renewal"' +
      (renewal.byHand ? ' -- and, issued with certbot --manual and no --manual-auth-hook, it could not if it tried' : ''),
    missing: `certbot renew never renews ${dir}: certbot has no renewal configuration for it (${renewal.file} ` +
      'is missing)',
    invalid: `certbot renew skips ${dir} every time, as a "parse failure": it cannot read ${renewal.file} ` +
      `either (${renewal.problem})`,
  }[renewal.state];
  if (expired) {
    const ago = daysBetween(cert.notAfter, now);
    detail += `. It ran out on ${day(cert.notAfter)}${ago ? ` (${plural(ago, 'day')} ago)` : ''}`;
    if (manual) detail += `, and every certbot renew since ${day(due)} has failed on it`;
  } else if (cert) {
    const runsOut = `${day(cert.notAfter)}, in ${plural(daysBetween(now, cert.notAfter), 'day')}`;
    if (overdue) {
      detail += manual
        ? `. Every certbot renew since ${day(due)} has failed on it, and it runs out on ${runsOut}`
        : `. It was due for renewal on ${day(due)}, and runs out on ${runsOut}`;
    } else {
      detail += `. It runs out on ${runsOut}, ` +
        (manual ? `and from ${day(due)} every certbot renew will fail on it` : `and was to be renewed from ${day(due)}`);
    }
    if (asterisks) detail += ' -- when it runs out, every app sits on "Registering..."';
  }

  // How to take it away once nothing uses it. certbot delete finds a lineage
  // by its renewal configuration: with none it refuses, and with one it
  // cannot read it removes that and stops, leaving live/ and archive/.
  const archive = /\/live\/[^/]+\/*$/.test(dir) ? dir.replace(/\/live\/([^/]+)\/*$/, '/archive/$1') : null;
  const remove = reissue
    ? `sudo rm -r ${[dir, archive, renewal.state === 'invalid' ? renewal.file : null].filter(Boolean).join(' ')}`
    : `sudo certbot delete --cert-name ${name}`;
  if (newer && !asterisks) {
    detail += `. ${newer.dir} has every name it has and runs out later, on ${day(newer.cert.notAfter)}, so this one ` +
      'is left over: whatever still points at it runs out with it';
    return {
      level: 'warn',
      detail,
      fix: `point anything that still uses it at ${newer.dir} -- sudo grep -rl ${dir}/ /etc/nginx lists nginx's ` +
        `files that do -- then take it away:\n${remove}`,
    };
  }
  if (!asterisks) {
    detail += `. It is not Asterisk's, but if it is the portal's, nobody can sign in${expired ? '' : ' once it runs out'}`;
  }

  // Asterisk's gets each renewal from the hook in renewal-hooks/deploy. Any
  // other is handed on only by an installer or a deploy hook of its own, so
  // one with neither is given a hook by the same command that mends it.
  const reload = !asterisks && !renewal.installer && !renewal.deployHook ? ` ${RELOAD_NGINX}` : '';
  const fix = [];
  if (disabled) {
    // certbot has no option that turns it back on: reconfigure keeps it.
    fix.push(`take autorenew = ${renewal.autorenew} out of ${renewal.file}, so that certbot renew stops passing it over:`,
      `sudo sed -i '/^[[:space:]]*autorenew[[:space:]]*=/d' ${renewal.file}`);
  }
  if (byHand) {
    fix.push(`${disabled ? 'and, ' : ''}with DNS at Cloudflare, so that certbot proves the name itself from now on:`,
      ...DNS_SETUP);
    fix.push(`sudo certbot reconfigure --cert-name ${name} ${DNS_CLOUDFLARE}${reload}`);
    if (reload) fix.push(RELOAD_WHY);
  } else if (disabled && reload) {
    fix.push(`sudo certbot reconfigure --cert-name ${name}${reload}`, RELOAD_WHY);
  }
  let fresh = null;
  if (reissue) {
    fix.push('issue it again, with DNS at Cloudflare, and certbot keeps a renewal configuration it can use:',
      ...DNS_SETUP);
    let n = 1;
    const free = () => `${name}-${String(n).padStart(4, '0')}`;
    while (taken.includes(free())) n++;
    fresh = free();
    fix.push(`sudo certbot certonly --cert-name ${fresh} ${DNS_CLOUDFLARE}${reload} ` +
      (cert?.names ?? [name]).map((d) => `-d ${d}`).join(' '));
    if (reload) fix.push(RELOAD_WHY);
  } else if (overdue) {
    // The deploy hook or the installer hands this renewal on, as every one after it.
    fix.push('sudo certbot renew');
  }
  if (asterisks && (overdue || reissue)) fix.push(`${fixes.copyNow}; ${restart}`);
  if (!asterisks && reissue) {
    // Under a name of its own, the new one is in a directory of its own.
    fix.push(`then point whatever serves it at ${dir.replace(/[^/]+\/*$/, fresh)} -- for the portal's nginx, its ` +
      'ssl_certificate and ssl_certificate_key -- and sudo systemctl reload nginx');
  }
  if (!asterisks) fix.push(`Or, if nothing uses it any more: ${remove}`);
  if (byHand || reissue) fix.push(OTHER_DNS);
  return { level: asterisks && overdue ? 'bad' : 'warn', detail, fix: fix.join('\n') };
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
 * @param {object} p.letsencrypt    { present, readable, live, lineage, lineages }:
 *   whether /etc/letsencrypt is there, whether live/ could be read, its path,
 *   findLineage()'s answer, and every lineage in live/. A lineage is
 *   { dir, cert, renewal }, renewal being renewalConfig()'s answer for it
 *   when its renewal configuration was looked for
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
  // Why certbot will not renew the switch's certificate, when that is known:
  // said in full under "Certificate renewal", and pointed to from the copy's
  // own line, where "run certbot renew" would only show the same failure.
  const stuck = lineage ? renewalTrouble(lineage.renewal) : null;
  const seeRenewal = `${stuck} -- see "Certificate renewal" below`;
  // How to get a certificate certbot does not have, without the one way
  // that cannot be renewed.
  const howToIssue = 'with a DNS plugin, never --manual, which certbot cannot renew: docs/deploy-centos10.md, 7.9';
  const taken = (letsencrypt?.lineages ?? []).map((l) => lineageName(l.dir));

  // ---- Asterisk's copy, by its own dates.
  if (copyState === 'denied') {
    say('warn', 'TLS certificate', `could not read ${file} -- run this as root to check it`, fixes.doctor);
  } else if (copyState === 'missing') {
    say('bad', 'TLS certificate',
      `${file} does not exist, so Asterisk has no certificate for the app's WebSocket on 8089 or for TLS on 5061`,
      lineage
        ? renewedFix
        : `certbot has no certificate for ${forHosts}: sudo certbot certonly -d ${hosts[0] ?? '<the SIP host>'} ` +
          `(${howToIssue}), then ${fixes.copyNow}`);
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
        : stuck
          ? `certbot has not renewed it either, and cannot: ${seeRenewal}`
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
        : stuck
          ? `certbot cannot renew it by itself: ${seeRenewal}`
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
        `sudo certbot certonly -d ${hosts[0]} (or certbot --expand with it added; ${howToIssue}), ` +
          `then ${fixes.copyNow}`);
    }

    // Whether certbot can renew the switch's certificate at all. Asked of
    // the lineage found even when some other one in live/ could not be read:
    // this one's own files were, and the copy's line above already points
    // here when the answer is no.
    const problem = lineage ? renewalProblem({ lineage, now, asterisks: true, fixes, restart, taken }) : null;
    if (problem) say(problem.level, 'Certificate renewal', problem.detail, problem.fix);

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
      } else if (lineage && !renewed && !stuck) {
        say('ok', 'Certificate renewal', lineage.renewal?.state === 'ok'
          ? `certbot renews ${lineage.dir} by itself (${lineage.renewal.how}), and ${hook.path} copies each ` +
            'renewal to Asterisk'
          : `${hook.path} copies each renewal of ${lineage.dir} to Asterisk`);
      }
    }

    // And every other certificate on the host. Not the switch's, so a
    // warning at most; but one may be the portal's, issued the same way.
    // Each that could be read, whether or not they all could.
    for (const other of letsencrypt.lineages ?? []) {
      if (other.dir === lineage?.dir) continue;
      const newer = supersededBy(other, letsencrypt.lineages);
      const r = renewalProblem({ lineage: other, now, asterisks: false, fixes, restart, taken, newer });
      if (r) say(r.level, 'Certificate renewal', r.detail, r.fix);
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
