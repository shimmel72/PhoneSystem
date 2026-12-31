import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A copy of the real server to try things on, that cannot call, text, email,
 * bill or fetch anything.
 *
 * The copy starts as a restored backup, so on the day it is made it holds
 * every live credential there is. What makes it safe is decided by a list of
 * what may stay and not of what must go: a setting that is not on it is
 * dropped from server/.env, and one that turns up later is reported. A
 * credential added to the portal next year is therefore already covered.
 *
 * Three layers, each enough by itself: the settings, the database, and a rule
 * in the kernel (systemd's IPAddressDeny) that lets the services reach
 * nothing but this machine.
 */

/** Settings with nobody's credential in them and nothing outside this machine at the other end. */
const KEEP = new Set([
  'NODE_ENV', 'PORT', 'DB_PATH', 'SECRET_KEY', 'TOKEN_TTL', 'APP_TOKEN_TTL', 'APP_IDLE_MINUTES', 'TRUST_PROXY',
  'RECORDINGS_DIR', 'RECORDINGS_ARCHIVE_DIR', 'VOICEMAIL_DIR', 'FAX_DIR', 'PORTING_DIR', 'TEXTING_MEDIA_DIR',
  'CHAT_MEDIA_DIR', 'CHAT_MIN_FREE_MB',
  'AUTH_RATE_LIMIT', 'API_RATE_LIMIT', 'LIVE_STREAMS_MAX', 'AUDIT_LOG_MAX_MB', 'AUDIT_LOG_RETENTION_YEARS',
  'TAX_RATE', 'PLATFORM_NAME', 'PLATFORM_TIMEZONE', 'MFA_REQUIRED', 'MFA_APP', 'MFA_ISSUER',
  'IDLE_MINUTES', 'PHI_IDLE_MINUTES', 'SESSION_MAX_HOURS', 'SETUP_LINK_DAYS', 'QUOTE_REMIND_DAYS',
  'BILLING_PRORATION', 'CDR_RETENTION_YEARS', 'ACCOUNT_RECORD_RETENTION_YEARS', 'PAYOUT_MINIMUM_CENTS',
  'RECORDING_BEEP_SECONDS', 'RECORDING_TOUCH_CODE', 'PARK_KEY_START', 'DIAL_988_AS', 'DIAL_711_AS',
]);

/** What each of these has to say on a copy. */
export const REQUIRED = Object.freeze({
  STAGING: 'true',
  DEMO_MODE: 'false',
  ASTERISK_DRIVER: 'mock',
  TRUNK_PROVIDER: 'simulated',
  NUMBER_PROVIDER: 'simulated',
  E911_PROVIDER: 'simulated',
  CNAM_PROVIDER: 'simulated',
  PORTING_PROVIDER: 'simulated',
  FAX_PROVIDER: 'simulated',
  SMS_PROVIDER: 'simulated',
  TRANSCRIPTION_PROVIDER: 'simulated',
  PUSH_PROVIDER: 'simulated',
  AI_PROVIDER: 'none',
  PAYMENT_PROVIDER: 'none',
  MAIL_DRIVER: 'file',
  MFA_SMS: 'false',
  BILLING_AUTO: 'false',
  AUTO_APPLY: 'off',
});
/** Written new for the copy; anything there is right as long as it is not the live one. */
const OWN = new Set(['JWT_SECRET', 'PUBLIC_BASE_URL', 'CORS_ORIGIN', 'MAIL_FROM', 'MAIL_OUTBOX']);

/** The copy's server/.env, and the names (never the values) of what was left out. */
export function stagingEnv(live, url) {
  const kept = Object.entries(live).filter(([k, v]) => KEEP.has(k) && v !== '');
  const left = Object.keys(live).filter((k) => live[k] !== '' && !KEEP.has(k) && !OWN.has(k) && !(k in REQUIRED)).sort();
  const origin = new URL(url).origin;
  const lines = [
    '# A copy for testing, written by scripts/staging.mjs. It reaches nothing outside',
    '# this machine. Do not add a live key here: docs/staging.md.',
    ...Object.entries(REQUIRED).map(([k, v]) => `${k}=${v}`),
    // New, so that nobody signed in to the live portal is signed in here, nor
    // the other way about.
    `JWT_SECRET=${crypto.randomBytes(48).toString('base64url')}`,
    `PUBLIC_BASE_URL=${origin}`,
    `CORS_ORIGIN=${origin}`,
    'MAIL_FROM=Staging <staging@example.invalid>',
    // Beside the database: the one place the portal's unit lets it write.
    `MAIL_OUTBOX=${path.join(path.dirname(live.DB_PATH || './data/phonesystem.db'), 'outbox')}`,
    ...kept.map(([k, v]) => `${k}=${/[\s#'"]/.test(v) ? `"${v}"` : v}`),
  ];
  return { text: `${lines.join('\n')}\n`, left };
}

/** What in a server/.env could reach somebody. Empty is what is wanted. */
export function envProblems(env) {
  const out = [];
  for (const [k, v] of Object.entries(REQUIRED)) {
    if (String(env[k] ?? '').trim().toLowerCase() !== v) out.push(`${k} has to be ${v}, and is ${env[k] ? `"${env[k]}"` : 'not set'}`);
  }
  for (const k of Object.keys(env)) {
    if (env[k] !== '' && !KEEP.has(k) && !OWN.has(k) && !(k in REQUIRED)) out.push(`${k} is set, and is not known to be safe on a copy`);
  }
  if (!env.JWT_SECRET) out.push('JWT_SECRET is not set');
  return out;
}

const has = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
/** The SAML provider's metadata address, fetched daily; a backup made before SAML has no such column. */
const hasMetadataUrl = (db) => has(db, 'tenant_sso') && db.prepare('PRAGMA table_info(tenant_sso)').all().some((c) => c.name === 'idp_metadata_url');
const SETTINGS = [
  'log_shipping', 'log_shipping_secret', 'amazon_mail_topic',
  // The test call out by the carrier, and the machine elsewhere that makes one.
  'probe_outside_did', 'probe_remote_from', 'probe_remote_word',
];

/**
 * Everything in the database that reaches out by itself, or holds a key to
 * somebody else's system: what it is, how many there are, and how it is taken
 * away. The order is the order it is done in.
 */
const REACHES_OUT = [
  ['trunks', 'trunk(s) with a carrier login', "status != 'disabled' OR password != '' OR registration = 1",
    "UPDATE trunks SET status = 'disabled', password = '', registration = 0"],
  ['webhook_endpoints', 'webhook(s) to customers\' systems', 'enabled = 1',
    "UPDATE webhook_endpoints SET enabled = 0, disabled_reason = 'This is a copy for testing'"],
  ['webhook_deliveries', 'webhook message(s) waiting to go', "status IN ('pending', 'sending')",
    "UPDATE webhook_deliveries SET status = 'failed', error = 'This is a copy for testing' WHERE status IN ('pending', 'sending')"],
  ['connector_jobs', 'notice(s) waiting for a connected service', "status IN ('pending', 'sending')", 'DELETE FROM connector_jobs'],
  ['connections', 'connected service(s), such as a Slack channel', '1 = 1', 'DELETE FROM connections'],
  ['connector_logins', 'connection(s) to a service half made, with what it answered', '1 = 1', 'DELETE FROM connector_logins'],
  ['calendar_connections', 'calendar(s) people connected for "In a meeting"', '1 = 1', 'DELETE FROM calendar_connections'],
  ['connector_apps', 'registration(s) at a service customers connect', "enabled = 1 OR client_secret != ''", "UPDATE connector_apps SET enabled = 0, client_secret = ''"],
  ['redirect_accounts', 'phone maker account(s) that say where phones register', '1 = 1', 'DELETE FROM redirect_accounts'],
  ['redirect_orphans', 'phone(s) waiting to be taken off a phone maker\'s service', '1 = 1', 'DELETE FROM redirect_orphans'],
  ['push_tokens', 'mobile app(s) that could be rung', '1 = 1', 'DELETE FROM push_tokens'],
  ['tenant_sso', 'company sign-in(s) with a key', "enabled = 1 OR client_secret != ''", "UPDATE tenant_sso SET enabled = 0, client_secret = ''"],
  ['api_keys', 'API key(s) that open this copy too', '1 = 1', 'DELETE FROM api_keys'],
  // A customer's Entra ID or Okta holds these, and pushes to whatever answers them.
  ['scim_tokens', 'staff-directory token(s) that open this copy too', 'revoked_at IS NULL',
    "UPDATE scim_tokens SET revoked_at = datetime('now'), revoked_by = 'staging' WHERE revoked_at IS NULL"],
  ['scim_settings', 'staff directory(ies) switched on', 'enabled = 1', 'UPDATE scim_settings SET enabled = 0'],
  ['setup_codes', 'code(s) for setting up a softphone that work on this copy too', '1 = 1', 'DELETE FROM setup_codes'],
  ['calling_browsers', 'browser(s) that could place calls through this copy', '1 = 1', 'DELETE FROM calling_browsers'],
  ['calling_browser_codes', 'code(s) for connecting a browser that work on this copy too', '1 = 1', 'DELETE FROM calling_browser_codes'],
];

export function databaseProblems(db) {
  const out = [];
  for (const [table, what, where] of REACHES_OUT) {
    if (!has(db, table)) continue;
    const { n } = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get();
    if (n) out.push(`${n} ${what}`);
  }
  if (db.prepare('PRAGMA table_info(tenants)').all().some((c) => c.name === 'autopay')) {
    const { n } = db.prepare('SELECT count(*) AS n FROM tenants WHERE autopay = 1').get();
    if (n) out.push(`${n} account(s) paid automatically`);
  }
  if (hasMetadataUrl(db)) {
    const { n } = db.prepare("SELECT count(*) AS n FROM tenant_sso WHERE idp_metadata_url != ''").get();
    if (n) out.push(`${n} company sign-in(s) that fetch their provider's details`);
  }
  if (has(db, 'platform_settings')) {
    const { n } = db.prepare(`SELECT count(*) AS n FROM platform_settings WHERE value != '' AND key IN (${SETTINGS.map(() => '?').join(',')})`).get(...SETTINGS);
    if (n) out.push('the activity log, returned mail or the test calls are connected to something outside');
  }
  return out;
}

export function cleanDatabase(db) {
  db.transaction(() => {
    for (const [table, , , sql] of REACHES_OUT) if (has(db, table)) db.prepare(sql).run();
    if (db.prepare('PRAGMA table_info(tenants)').all().some((c) => c.name === 'autopay')) db.prepare('UPDATE tenants SET autopay = 0 WHERE autopay = 1').run();
    if (hasMetadataUrl(db)) db.prepare("UPDATE tenant_sso SET idp_metadata_url = '' WHERE idp_metadata_url != ''").run();
    // What the platform's own Poly console calls each account.
    if (db.prepare('PRAGMA table_info(tenants)').all().some((c) => c.name === 'poly_profile_login')) db.prepare("UPDATE tenants SET poly_profile = '', poly_profile_login = ''").run();
    if (has(db, 'platform_settings')) db.prepare(`DELETE FROM platform_settings WHERE key IN (${SETTINGS.map(() => '?').join(',')})`).run(...SETTINGS);
    // Said at the top of every page and on the sign-in page, so that nobody
    // mistakes it for the live one.
    if (has(db, 'maintenance_notices')) {
      db.prepare('DELETE FROM maintenance_notices').run();
      db.prepare(
        `INSERT INTO maintenance_notices (message, starts_at, ends_at, created_by)
         VALUES ('This is a copy for testing. Nothing here reaches a phone or a customer, and nothing done here is kept.', datetime('now', '-1 day'), datetime('now', '+1 year'), 'staging')`,
      ).run();
    }
  })();
}

/**
 * Whether this is the live server after all, as a sentence, or ''. The one
 * mistake this must never help with is being run on the wrong machine.
 */
export function looksLive({ env, url, active = [], certificates = '/etc/letsencrypt/live' }) {
  if (env.STAGING === 'true') return '';
  const running = active.filter((u) => u);
  if (running.length) return `${running.join(' and ')} ${running.length === 1 ? 'is' : 'are'} running here. Nothing may have been started on a new copy yet; on the live server this would cut every customer off.`;
  let live = '';
  try {
    live = new URL(env.PUBLIC_BASE_URL).hostname;
  } catch {
    // Never set.
  }
  if (live && live === new URL(url).hostname) return `${live} is the live portal's own address. Give the copy another.`;
  if (live && fs.existsSync(path.join(certificates, live))) return `this machine has the certificate for ${live}, so it is the live server.`;
  return '';
}
