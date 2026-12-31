import { Router } from 'express';
import { db } from '../db/index.js';
import { HttpError, wrap } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { can } from '../middleware/auth.js';
import { csvRow } from '../lib/csv.js';
import { zipFiles } from '../lib/zip.js';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { creditsFor } from '../services/account-billing.js';
import { connectionsOf } from '../services/connectors/index.js';
import { browsersOn } from '../lib/calling-browsers.js';
import { callCostFor } from '../lib/call-cost.js';
import { LOG_ROWS_FOR_CUSTOMER, logRowForCustomer } from '../lib/own-lines.js';
import { TOLLFREE_ANSWERS, tollFreeAnswers } from '../services/tollfree-verification.js';
import { chatKept } from '../services/chat-retention.js';

export const router = Router();

/**
 * Everything an account holds, in one download.
 *
 * An account's administrator asks for their data -- to keep a copy, to move
 * to another provider, to answer a request from one of their own people --
 * and gets a zip of plain files: the account, its people, lines, devices,
 * numbers, sites, shared contacts, toll-free forms, call records, invoices,
 * payments, browsers that place calls and activity log, as CSV a spreadsheet opens and JSON for the account itself. Platform staff and the
 * reseller administrator who looks after the account can produce the same
 * for it.
 *
 * Never in it: passwords or their hashes, second-factor secrets, SIP and
 * provisioning credentials, voicemail PINs, card details, and what the
 * account costs its reseller wholesale. The content of calls -- recordings,
 * voicemail, faxes -- is not in it either; those are downloaded from their
 * own pages, one at a time, each download recorded.
 *
 * Each download is recorded in the activity log.
 */

/** Rows past which a file is cut short, and the README says so. */
const ROW_CAP = 500_000;

/** Who may: the account's own administrator, or staff with the commercial side. */
function mayExport(req) {
  const role = req.user.role;
  if (role === 'customer_admin' || role === 'super_admin' || role === 'reseller_admin') return true;
  // A reseller's technical staff see the phone system and not its money, and
  // this has the invoices in it.
  if (role === 'reseller_tech') return can(req.user, 'pricing');
  return false;
}

/** A CSV of rows, in the given columns, and whether it was cut short. */
function csvOf(columns, rows) {
  const lines = [csvRow(columns)];
  for (const r of rows) lines.push(csvRow(columns.map((c) => r[c])));
  return `${lines.join('\r\n')}\r\n`;
}

const PICK = {
  users: ['id', 'email', 'name', 'role', 'account_kind', 'status', 'job_title', 'timezone', 'created_at', 'last_login_at', 'password_changed_at', 'mfa_enabled', 'site', 'ring_notice', 'teams_presence'],
  extensions: ['id', 'number', 'display_name', 'kind', 'status', 'holder_email', 'email', 'outbound_cid', 'voicemail_enabled', 'call_forward', 'dnd', 'call_recording', 'timezone', 'created_at'],
  devices: ['id', 'label', 'kind', 'vendor', 'model', 'mac_address', 'serial_number', 'sip_username', 'transport', 'status', 'extension_number', 'holder_email', 'last_seen_at', 'created_at', 'site'],
  numbers: ['id', 'e164', 'label', 'status', 'destination_type', 'destination_id', 'monthly_price_cents', 'cnam', 'sms_enabled', 'created_at'],
  sites: ['id', 'name', 'address', 'street', 'unit', 'city', 'state', 'postal_code', 'country', 'main_number', 'caller_id', 'notes', 'created_at'],
  contacts: ['id', 'name', 'number', 'created_at'],
  tollFree: ['number', 'status', 'reason', 'saved_at', 'sent_at', ...TOLLFREE_ANSWERS],
  calls: ['calldate', 'src', 'dst', 'direction', 'disposition', 'line_extension', 'clid', 'duration', 'billsec', 'cost_cents', 'uniqueid'],
  invoices: ['id', 'number', 'period_start', 'period_end', 'status', 'subtotal_cents', 'tax_cents', 'total_cents', 'issued_at', 'due_date', 'paid_at'],
  invoiceItems: ['invoice_number', 'kind', 'description', 'quantity', 'unit_cents', 'amount_cents'],
  payments: ['id', 'invoice_number', 'amount_cents', 'method', 'reference', 'status', 'created_at'],
  credits: ['id', 'reason', 'amount_cents', 'used_cents', 'returned_cents', 'undone_cents', 'remaining_cents', 'created_at'],
  connected: ['service', 'name', 'company', 'told_of', 'for', 'shows_in_teams', 'status', 'connected_by', 'created_at'],
  matched: ['service', 'connection', 'user_id', 'email', 'matched_to'],
  browsers: ['id', 'person', 'name', 'made_by', 'last_seen_at', 'last_seen_ip', 'created_at'],
  directoryPeople: ['email', 'name', 'user_name', 'external_id', 'state', 'directory_says', 'waiting_for', 'created_at', 'updated_at', 'removed_at'],
  directoryGroups: ['display_name', 'external_id', 'members', 'gives_supervisor', 'gives_service', 'created_at', 'updated_at'],
  activity: ['created_at', 'actor_email', 'actor_role', 'action', 'entity', 'entity_id', 'ip', 'detail'],
};

/**
 * The account's own record: the columns listed here and no others, so a
 * column added to the table later -- a new key, a new provider id -- stays
 * out until somebody decides it belongs in a customer's hands.
 */
const ACCOUNT_FIELDS = [
  'id', 'name', 'slug', 'sip_domain', 'billing_email', 'phone', 'address', 'timezone', 'status', 'created_at',
  'emergency_notify', 'default_outbound_cid', 'international_enabled', 'premium_enabled', 'max_channels',
  'phi_mode', 'fax_retention_days', 'voicemail_retention_days', 'billing_state', 'billing_county', 'billing_city',
  'service_start', 'autopay', 'cancelled_on', 'contract_start', 'contract_term_months', 'contract_renew_months', 'trial_ends',
  // How the account set team chat, who is available and calling from web
  // pages. The switches and the days, never anything written.
  'chat_enabled', 'chat_edit_minutes', 'chat_user_delete', 'chat_who_creates', 'chat_send_files', 'chat_phone_notices',
  'chat_retention_days', 'presence_enabled', 'browser_calling',
];

/**
 * Keys in an activity-log entry that are the provider's business, not the
 * customer's: what a number or a plan costs wholesale, the payment
 * processor's own ids, margins. A route records what it was sent, and staff
 * send these about the account; they are taken out of the copy handed over.
 */
const PROVIDER_ONLY = /wholesale|margin|processor|telnyx_connection|provisioning_(token|password|user)|cost_basis/i;

function scrubDetail(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  const clean = (v, depth = 0) => {
    if (depth > 6 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => clean(x, depth + 1));
    return Object.fromEntries(Object.entries(v).filter(([k]) => !PROVIDER_ONLY.test(k)).map(([k, x]) => [k, clean(x, depth + 1)]));
  };
  return JSON.stringify(clean(value));
}

/** A payment reference, unless it is the processor's own id for the charge. */
const PROCESSOR_ID = /^(pi|ch|re|cs|py|in|pm|seti|evt|txn|po)_[A-Za-z0-9]/;
const customerReference = (p) =>
  !p.reference || p.reference === p.processor_id || PROCESSOR_ID.test(p.reference) ? '' : p.reference;

/** One query, capped; answers the rows and whether there were more. */
function capped(sql, params) {
  const rows = db.prepare(`${sql} LIMIT ${ROW_CAP + 1}`).all(...params);
  return { rows: rows.slice(0, ROW_CAP), cut: rows.length > ROW_CAP };
}

/** Lets the server answer everybody else between the slow parts. */
const breathe = () => new Promise((resolve) => setImmediate(resolve));
const deflate = promisify(zlib.deflateRaw);

/** Accounts with an export being built, so one account cannot run ten at once. */
const building = new Set();

router.get(
  '/:id/export.zip',
  wrap(async (req, res) => {
    // A HEAD would build the whole archive and record a download nobody got.
    if (req.method === 'HEAD') throw new HttpError(405, 'Download it with GET.');
    if (!mayExport(req)) {
      throw new HttpError(403, 'Only an administrator of this account can download its data.');
    }
    const tenant = req.scope.assertTenant(req.params.id);
    const t = tenant.id;
    if (building.has(t)) {
      throw new HttpError(429, 'This account’s data is already being prepared. Wait for that download to finish.');
    }
    building.add(t);
    try {
      await sendExport(req, res, tenant);
    } finally {
      building.delete(t);
    }
  }),
);

async function sendExport(req, res, tenant) {
  const t = tenant.id;
  const now = new Date();

  const account = Object.fromEntries(ACCOUNT_FIELDS.filter((k) => k in tenant).map((k) => [k, tenant[k]]));
  // How much there is of it, and not a word: what was written is an
  // administrator's to ask for, with a reason (services/chat-export.js).
  const { messages, files: sentFiles } = chatKept(t);
  account.team_chat = { messages, files: sentFiles };
  const users = capped(
    `SELECT u.*, s.name AS site FROM users u LEFT JOIN sites s ON s.id = u.site_id AND s.tenant_id = u.tenant_id
      WHERE u.tenant_id = ? ORDER BY u.id`,
    [t],
  );
  const extensions = capped(
    `SELECT e.*, u.email AS holder_email FROM extensions e LEFT JOIN users u ON u.id = e.user_id
      WHERE e.tenant_id = ? ORDER BY CAST(e.number AS INTEGER), e.id`,
    [t],
  );
  const devices = capped(
    `SELECT d.*, e.number AS extension_number, u.email AS holder_email, s.name AS site FROM devices d
       LEFT JOIN extensions e ON e.id = d.extension_id LEFT JOIN users u ON u.id = d.user_id
       LEFT JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
      WHERE d.tenant_id = ? AND d.kind != 'test_phone' ORDER BY d.id`,
    [t],
  );
  const numbers = capped('SELECT * FROM dids WHERE tenant_id = ? ORDER BY e164', [t]);
  const sites = capped('SELECT * FROM sites WHERE tenant_id = ? ORDER BY name COLLATE NOCASE, id', [t]);
  const tollFree = { rows: tollFreeAnswers(t), cut: false };
  const contacts = capped('SELECT * FROM shared_contacts WHERE tenant_id = ? ORDER BY name COLLATE NOCASE, id', [t]);
  const calls = capped('SELECT * FROM cdrs WHERE tenant_id = ? ORDER BY calldate DESC, id DESC', [t]);
  const cost = callCostFor(req);
  if (cost.shown) for (const c of calls.rows) c.cost_cents = cost.cents(c.cost_cents);
  const invoices = capped('SELECT * FROM invoices WHERE tenant_id = ? ORDER BY period_start DESC, id DESC', [t]);
  const items = capped(
    `SELECT ii.*, i.number AS invoice_number FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
      WHERE i.tenant_id = ? ORDER BY i.id, ii.id`,
    [t],
  );
  const payments = capped(
    `SELECT p.*, i.number AS invoice_number FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id
      WHERE p.tenant_id = ? ORDER BY p.created_at DESC, p.id DESC`,
    [t],
  );
  const credits = { rows: creditsFor(t), cut: false };
  const connected = {
    rows: connectionsOf(t).map((c) => ({
      ...c, told_of: c.events.join(' '), for: c.lines ? 'chosen numbers and lines' : 'every number and line', shows_in_teams: 'presence' in c ? (c.presence ? 'yes' : 'no') : '',
    })),
    cut: false,
  };
  // Who an administrator matched to whom there, by hand: a CRM's owners, or a person in Teams.
  const matched = capped(
    `SELECT cn.provider AS service, cn.name AS connection, p.user_id, u.email, p.owner_id AS matched_to
       FROM connection_people p JOIN connections cn ON cn.id = p.connection_id JOIN users u ON u.id = p.user_id AND u.tenant_id = cn.tenant_id
      WHERE cn.tenant_id = ? ORDER BY p.connection_id, p.user_id`,
    [t],
  );
  // Only those that still open something; the fingerprint of the key is not here.
  const browsers = { rows: browsersOn(t), cut: false };
  // Who the staff directory manages, and its groups. Never a token, its hash,
  // or what was put aside for somebody's return.
  const directoryPeople = capped(
    `SELECT u.email, u.name, p.user_name, p.external_id, p.state, CASE p.wanted_active WHEN 1 THEN 'on' ELSE 'off' END AS directory_says,
            p.pending AS waiting_for, p.created_at, p.updated_at, p.removed_at
       FROM scim_people p JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
      WHERE p.tenant_id = ? AND p.state != 'listed' ORDER BY p.id`,
    [t],
  );
  const directoryGroups = capped(
    `SELECT g.display_name, g.external_id, (SELECT count(*) FROM scim_group_members m WHERE m.group_id = g.id) AS members,
            g.gives_monitor AS gives_supervisor, g.gives_service, g.created_at, g.updated_at
       FROM scim_groups g WHERE g.tenant_id = ? ORDER BY g.id`,
    [t],
  );
  await breathe();
  const activity = capped(`SELECT * FROM audit_log a WHERE tenant_id = ? AND ${LOG_ROWS_FOR_CUSTOMER} ORDER BY id DESC`, [t]);
  for (const r of activity.rows) r.detail = scrubDetail(logRowForCustomer(r).detail);
  for (const p of payments.rows) p.reference = customerReference(p);

  const files = [
    ['users.csv', PICK.users, users, 'Everybody who can sign in to the account.'],
    ['extensions.csv', PICK.extensions, extensions, 'The lines, and who holds each one.'],
    ['devices.csv', PICK.devices, devices, 'Phones, apps and adapters, and the line each rings as.'],
    ['numbers.csv', PICK.numbers, numbers, 'The telephone numbers on the account and where each one goes.'],
    ['sites.csv', PICK.sites, sites, 'The account’s offices, and the number each one’s calls show. An address here is not a 911 address.'],
    ['toll-free-forms.csv', PICK.tollFree, tollFree, 'What was answered to have each toll-free number verified for texting.'],
    ['shared-contacts.csv', PICK.contacts, contacts, 'The names and numbers the account shares on its Directory page.'],
    [
      'call-records.csv', cost.shown ? PICK.calls : PICK.calls.filter((c) => c !== 'cost_cents'), calls,
      `Every call, newest first. Times are UTC${cost.shown ? '; cost_cents is in cents' : ''}.`,
    ],
    ['invoices.csv', PICK.invoices, invoices, 'Invoices. Amounts are in cents.'],
    ['invoice-items.csv', PICK.invoiceItems, items, 'The lines on each invoice. Amounts are in cents.'],
    ['payments.csv', PICK.payments, payments, 'Payments recorded against the account. Amounts are in cents; to_credit is money moved off an invoice that did not need it, into credits.csv, credit is money or credit from there used on an invoice, and undone takes back a payment recorded by mistake.'],
    ['credits.csv', PICK.credits, credits, 'Credit on the account, what has been used, what was returned to you, what came from a payment since undone, and what is left. Amounts are in cents.'],
    ['connected-services.csv', PICK.connected, connected, 'Services such as Slack that are told of calls, and what each is told of. What opens them is not here.'],
    ['connected-people.csv', PICK.matched, matched, 'Who on the account an administrator matched to whom in a connected service, or chose to leave out.'],
    ['calling-browsers.csv', PICK.browsers, browsers, 'Browsers connected to place somebody’s calls from any web page, and whose. What opens them is not here.'],
    ['directory-people.csv', PICK.directoryPeople, directoryPeople, 'The people the account’s staff directory added or changed, and what it last said about each.'],
    ['directory-groups.csv', PICK.directoryGroups, directoryGroups, 'The groups the staff directory sent, and what each gives.'],
    ['activity-log.csv', PICK.activity, activity, 'Every change made to the account in the portal, who made it and when (UTC).'],
  ];
  const cut = files.filter(([, , set]) => set.cut).map(([name]) => name);
  const callCount = calls.rows.length;
  const readme = [
    `Data held for ${tenant.name}, downloaded ${now.toISOString().replace('T', ' ').slice(0, 19)} UTC by ${req.user.email}.`,
    '',
    'account.json        The account itself: name, address, time zone, settings.',
    ...files.map(([name, , set, what]) => `${name.padEnd(20)}${what} (${set.rows.length} rows)`),
    '',
    ...(cut.length
      ? [`Cut short at ${ROW_CAP} rows: ${cut.join(', ')}. Ask your provider for the rest.`, '']
      : []),
    'Not included: passwords, sign-in secrets, phone and provisioning credentials, voicemail PINs,',
    'card details, and the content of calls (recordings, voicemail and faxes are downloaded from',
    'their own pages in the portal).',
    ...(messages ? [`Nor what people wrote to each other in Team chat (${messages} messages, ${sentFiles} files): an administrator of`, 'the account makes a copy of that under Settings, Calls, Team chat.'] : []),
    '',
  ].join('\r\n');

  // Each file written out and compressed off the main thread in turn, with
  // a pause between, so a large account does not hold every other request.
  const entries = [
    { name: 'README.txt', data: readme },
    { name: 'account.json', data: `${JSON.stringify(account, null, 2)}\n` },
  ];
  for (const [name, columns, set] of files) {
    await breathe();
    const data = Buffer.from(csvOf(columns, set.rows), 'utf8');
    set.rows = null;
    entries.push({ name, data, packed: await deflate(data) });
  }
  const zip = zipFiles(entries, { now });

  audit(req, {
    action: 'account.exported',
    entity: 'tenant',
    entityId: t,
    tenantId: t,
    detail: { files: files.length + 2, bytes: zip.length, calls: callCount, cut },
  });
  const slug = String(tenant.slug || `account-${t}`).replace(/[^A-Za-z0-9_-]/g, '');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-data-${now.toISOString().slice(0, 10)}.zip"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(zip);
}
