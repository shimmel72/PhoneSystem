import { Router } from 'express';
import { db } from '../db/index.js';
import { HttpError, wrap } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { can } from '../middleware/auth.js';
import { csvRow } from '../lib/csv.js';
import { zipFiles } from '../lib/zip.js';

export const router = Router();

/**
 * Everything an account holds, in one download.
 *
 * An account's administrator asks for their data -- to keep a copy, to move
 * to another provider, to answer a request from one of their own people --
 * and gets a zip of plain files: the account, its people, lines, devices,
 * numbers, call records, invoices, payments and activity log, as CSV a
 * spreadsheet opens and JSON for the account itself. Platform staff and the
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
  users: ['id', 'email', 'name', 'role', 'account_kind', 'status', 'job_title', 'timezone', 'created_at', 'last_login_at', 'password_changed_at', 'mfa_enabled'],
  extensions: ['id', 'number', 'display_name', 'kind', 'status', 'holder_email', 'email', 'outbound_cid', 'voicemail_enabled', 'call_forward', 'dnd', 'call_recording', 'timezone', 'created_at'],
  devices: ['id', 'label', 'kind', 'vendor', 'model', 'mac_address', 'serial_number', 'sip_username', 'transport', 'status', 'extension_number', 'holder_email', 'last_seen_at', 'created_at'],
  numbers: ['id', 'e164', 'label', 'status', 'destination_type', 'destination_id', 'monthly_price_cents', 'cnam', 'sms_enabled', 'created_at'],
  calls: ['calldate', 'src', 'dst', 'direction', 'disposition', 'line_extension', 'clid', 'duration', 'billsec', 'cost_cents', 'uniqueid'],
  invoices: ['id', 'number', 'period_start', 'period_end', 'status', 'subtotal_cents', 'tax_cents', 'total_cents', 'issued_at', 'due_date', 'paid_at'],
  invoiceItems: ['invoice_number', 'kind', 'description', 'quantity', 'unit_cents', 'amount_cents'],
  payments: ['id', 'invoice_number', 'amount_cents', 'method', 'reference', 'status', 'created_at'],
  activity: ['created_at', 'actor_email', 'actor_role', 'action', 'entity', 'entity_id', 'ip', 'detail'],
};

/** The account's own record, without its secrets. */
const ACCOUNT_HIDDEN = new Set([
  'provisioning_token', 'provisioning_user', 'provisioning_password', 'processor_customer_id', 'processor_customer_of',
  'telnyx_connection_id', 'cancelled_by', 'restricted_by',
]);

/** One query, capped; answers the rows and whether there were more. */
function capped(sql, params) {
  const rows = db.prepare(`${sql} LIMIT ${ROW_CAP + 1}`).all(...params);
  return { rows: rows.slice(0, ROW_CAP), cut: rows.length > ROW_CAP };
}

router.get(
  '/:id/export.zip',
  wrap(async (req, res) => {
    if (!mayExport(req)) {
      throw new HttpError(403, 'Only an administrator of this account can download its data.');
    }
    const tenant = req.scope.assertTenant(req.params.id);
    const t = tenant.id;
    const now = new Date();

    const account = Object.fromEntries(Object.entries(tenant).filter(([k]) => !ACCOUNT_HIDDEN.has(k)));
    const users = capped(`SELECT ${PICK.users.join(', ')} FROM users WHERE tenant_id = ? ORDER BY id`, [t]);
    const extensions = capped(
      `SELECT e.*, u.email AS holder_email FROM extensions e LEFT JOIN users u ON u.id = e.user_id
        WHERE e.tenant_id = ? ORDER BY CAST(e.number AS INTEGER), e.id`,
      [t],
    );
    const devices = capped(
      `SELECT d.*, e.number AS extension_number, u.email AS holder_email FROM devices d
         LEFT JOIN extensions e ON e.id = d.extension_id LEFT JOIN users u ON u.id = d.user_id
        WHERE d.tenant_id = ? ORDER BY d.id`,
      [t],
    );
    const numbers = capped('SELECT * FROM dids WHERE tenant_id = ? ORDER BY e164', [t]);
    const calls = capped('SELECT * FROM cdrs WHERE tenant_id = ? ORDER BY calldate DESC, id DESC', [t]);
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
    const activity = capped('SELECT * FROM audit_log WHERE tenant_id = ? ORDER BY id DESC', [t]);

    const files = [
      ['users.csv', PICK.users, users, 'Everybody who can sign in to the account.'],
      ['extensions.csv', PICK.extensions, extensions, 'The lines, and who holds each one.'],
      ['devices.csv', PICK.devices, devices, 'Phones, apps and adapters, and the line each rings as.'],
      ['numbers.csv', PICK.numbers, numbers, 'The telephone numbers on the account and where each one goes.'],
      ['call-records.csv', PICK.calls, calls, 'Every call, newest first. Times are UTC; cost_cents is in cents.'],
      ['invoices.csv', PICK.invoices, invoices, 'Invoices. Amounts are in cents.'],
      ['invoice-items.csv', PICK.invoiceItems, items, 'The lines on each invoice. Amounts are in cents.'],
      ['payments.csv', PICK.payments, payments, 'Payments recorded against the account. Amounts are in cents.'],
      ['activity-log.csv', PICK.activity, activity, 'Every change made to the account in the portal, who made it and when (UTC).'],
    ];
    const cut = files.filter(([, , set]) => set.cut).map(([name]) => name);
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
      '',
    ].join('\r\n');

    const zip = zipFiles(
      [
        { name: 'README.txt', data: readme },
        { name: 'account.json', data: `${JSON.stringify(account, null, 2)}\n` },
        ...files.map(([name, columns, set]) => ({ name, data: csvOf(columns, set.rows) })),
      ],
      { now },
    );

    audit(req, {
      action: 'account.exported',
      entity: 'tenant',
      entityId: t,
      tenantId: t,
      detail: { files: files.length + 2, bytes: zip.length, calls: calls.rows.length, cut },
    });
    const slug = String(tenant.slug || `account-${t}`).replace(/[^A-Za-z0-9_-]/g, '');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${slug}-data-${now.toISOString().slice(0, 10)}.zip"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(zip);
  }),
);
