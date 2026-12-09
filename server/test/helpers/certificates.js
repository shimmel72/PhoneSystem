import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Certificates for tests, with the names and the dates a case needs.
 *
 * What these tests are about is dates -- a copy that expired, one that is
 * about to, a renewal never copied -- and `openssl req -x509` will only start
 * a certificate now and refuses a negative lifetime. `openssl ca` takes a
 * start and an end, so each certificate is signed by its own key as a
 * one-off CA. Dates are given relative to now by the callers, so the tests
 * mean the same thing whenever they run.
 */

const DAY = 24 * 60 * 60_000;

/** A Date `days` from now (negative for the past). */
export const daysFromNow = (days) => new Date(Date.now() + days * DAY);

/** The form `openssl ca -startdate` takes: YYYYMMDDHHMMSSZ. */
const stamp = (date) => date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';

function openssl(args, cwd) {
  const r = spawnSync('openssl', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`openssl ${args[0]} failed: ${r.stderr}`);
  return r.stdout;
}

/**
 * Writes fullchain.pem and privkey.pem into `dir` (made if missing), for
 * `names`, valid from `from` until `until`. Returns the certificate's PEM.
 */
export function makeCertificate(dir, { names, from = daysFromNow(-10), until = daysFromNow(80) }) {
  fs.mkdirSync(dir, { recursive: true });
  const work = fs.mkdtempSync(path.join(dir, '.ca-'));
  try {
    fs.writeFileSync(
      path.join(work, 'ca.cnf'),
      [
        '[ca]', 'default_ca = d',
        '[d]', 'database = index.txt', 'new_certs_dir = .', 'serial = serial', 'default_md = sha256',
        'policy = p', 'unique_subject = no',
        '[p]', 'commonName = supplied',
        '[ext]', `subjectAltName = ${names.map((n) => `DNS:${n}`).join(',')}`,
        '',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(work, 'index.txt'), '');
    // Each is its own CA, so every one can be serial 1.
    fs.writeFileSync(path.join(work, 'serial'), '01\n');
    const key = path.join(dir, 'privkey.pem');
    openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', key, '-out', 'req.csr', '-subj', `/CN=${names[0]}`], work);
    openssl(['ca', '-batch', '-config', 'ca.cnf', '-selfsign', '-keyfile', key, '-in', 'req.csr',
      '-out', path.join(dir, 'fullchain.pem'), '-startdate', stamp(from), '-enddate', stamp(until),
      '-extensions', 'ext', '-notext'], work);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return fs.readFileSync(path.join(dir, 'fullchain.pem'), 'utf8');
}

/**
 * How certbot was told to prove the names, as its renewal configuration
 * keeps it under [renewalparams]: the hand-run --manual of the live switch,
 * --manual with the hook that lets it run unattended, and the Cloudflare
 * DNS plugin that replaced it.
 */
export const HOW = {
  manual: ['pref_challs = dns-01,', 'authenticator = manual'],
  manualWithHook: [
    'pref_challs = dns-01,', 'authenticator = manual',
    'manual_auth_hook = /usr/local/bin/dns-auth.sh', 'manual_cleanup_hook = /usr/local/bin/dns-cleanup.sh',
  ],
  cloudflare: [
    'authenticator = dns-cloudflare',
    'dns_cloudflare_credentials = /etc/letsencrypt/cloudflare.ini',
    'dns_cloudflare_propagation_seconds = 30',
  ],
};

/**
 * certbot's renewal configuration for the lineage `name`, the text of
 * /etc/letsencrypt/renewal/<name>.conf, with `params` under [renewalparams].
 * Laid out as certbot 5.11 writes it, with the two comments older releases
 * put in as well, so that a reader has to step over them.
 */
export function renewalConf(name, params, { top = [] } = {}) {
  return [
    '# renew_before_expiry = 30 days',
    'version = 5.11.0',
    `archive_dir = /etc/letsencrypt/archive/${name}`,
    ...['cert', 'privkey', 'chain', 'fullchain'].map((k) => `${k} = /etc/letsencrypt/live/${name}/${k}.pem`),
    ...top,
    '',
    '# Options used in the renewal process',
    '[renewalparams]',
    'account = 0123456789abcdef0123456789abcdef',
    ...params,
    'server = https://acme-v02.api.letsencrypt.org/directory',
    'key_type = ecdsa',
    '',
  ].join('\n');
}
