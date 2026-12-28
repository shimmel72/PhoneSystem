import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { db, migrate, DB_PATH } from './index.js';
import { generateInvoice, payInvoice, monthStart, addMonths } from '../services/billing.js';
import { rateCall, defaultDeckFor, taxPctFor } from '../services/rating.js';
import { stamp } from '../lib/switch-time.js';
import { applyTenantTax } from '../services/tenant-tax.js';
import fs from 'node:fs';
import path from 'node:path';
import { settingsFor, storageRoot } from '../services/recording.js';
import { decide, recordSimulated, resolveExtension } from '../services/recording-store.js';
import { storageRoot as voicemailRoot, syncBoxes } from '../services/voicemail.js';
import { DEFAULT_DEVICE_CODECS } from '../lib/sip.js';
import { leaveSimulated } from '../services/voicemail-store.js';
import { faxRoot, receiveSimulated } from '../services/fax-store.js';
import { sipSecret } from '../lib/slug.js';

/**
 * Demo data loader. Builds a believable multi-tenant platform: two
 * resellers plus a house account, eight customers, real-looking call
 * history, and three months of invoices.
 *
 *   npm run seed          -- only if the database is empty
 *   npm run seed -- --force  -- wipe and rebuild
 *
 * --force refuses a database that holds anybody but the demo's own people.
 * The guides say not to run this on a real install; this is for the day
 * somebody does.
 */

const FORCE = process.argv.includes('--force');
const PASSWORD = process.env.DEMO_PASSWORD || 'demo1234';
const hash = bcrypt.hashSync(PASSWORD, 10);

// Deterministic PRNG so every demo run tells the same story.
let seed = 1337;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const between = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

migrate();

// Both sign-in tables: a new server's only account is its administrator, who is
// in `staff`, and counting `users` alone called that an empty database.
const existing = db
  .prepare('SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM staff) AS n')
  .get().n;
if (existing && !FORCE) {
  console.log(`[seed] ${existing} users already exist -- pass --force to rebuild`);
  process.exit(0);
}

if (FORCE) {
  // The demo's people are at *.demo.com and *.example, an ending reserved so
  // that nobody can own an address there. Both tables: migrate() moves the
  // platform's and resellers' own sign-ins into `staff`, and on a new server
  // the owner's may be the only one there is.
  const real = db
    .prepare(
      `SELECT count(*) AS n FROM (SELECT email FROM users UNION ALL SELECT email FROM staff)
        WHERE lower(email) NOT LIKE '%.demo.com' AND lower(email) NOT LIKE '%.example'`,
    )
    .get().n;
  if (real && !process.argv.includes('--delete-real-accounts')) {
    console.error(
      `[seed] Nothing was changed. ${DB_PATH} holds ${real} sign-in(s) that are not demo accounts, `
      + 'so rebuilding the demo would delete a real system: its accounts, numbers, invoices and call history.\n'
      + '[seed] To build a demo beside it, make a new, empty folder, set DB_PATH to a new file in it, and set '
      + 'RECORDINGS_DIR, VOICEMAIL_DIR and FAX_DIR to new folders inside it. If every account in this one '
      + 'really should be deleted, add --delete-real-accounts.',
    );
    process.exit(1);
  }

  const tables = [
    'audit_log', 'billing_notices', 'contract_notices', 'carrier_comparison_calls', 'carrier_comparisons',
    'filing_history', 'filings', 'operator_notices', 'outages', 'subscriber_counts', 'unusual_calls',
    'mail_bounces', 'billing_settings',
    'tax_exemption_certificates', 'tax_exemptions',
    'invoice_usage', 'usage_events', 'billing_charges', 'credit_returns', 'account_credits',
    'payments', 'payment_methods', 'invoice_items', 'invoices', 'recordings',
    'recording_settings', 'voicemail_messages', 'voicemail_boxes', 'queue_calls',
    'queue_members', 'cdrs', 'fax_messages', 'fax_lines', 'quote_items', 'quotes',
    'rates', 'rate_decks', 'ivrs', 'queues', 'ring_groups', 'port_events', 'port_numbers',
    'port_orders', 'dids', 'e911_carrier_leftovers', 'e911_locations', 'devices', 'extensions', 'trunks', 'users', 'staff', 'tenants',
    'plans', 'reseller_notices', 'reseller_payout_details', 'reseller_tax_forms', 'resellers',
    // Last: emptying `users` writes a row here for every seat it removes.
    'seat_events',
  ];
  db.exec('PRAGMA foreign_keys = OFF');
  for (const t of tables) db.exec(`DELETE FROM ${t}; DELETE FROM sqlite_sequence WHERE name='${t}';`);
  db.exec('PRAGMA foreign_keys = ON');
  // The acceptances of the 911 notice and the terms refuse DELETE by design
  // (see schema.sql), and the ids they name are about to be handed out again
  // to new demo accounts. Dropped and recreated rather than emptied, so a
  // rebuilt demo does not inherit the old one's acknowledgements. The 933
  // results go with them for the same reason.
  db.exec('DROP TABLE IF EXISTS legal_acceptances; DROP TABLE IF EXISTS legal_documents; DROP TABLE IF EXISTS e911_tests;');
  migrate();

  // The audio is on disk, not in the database, so clearing the rows on their
  // own would leave orphaned recordings that nothing can reach or expire.
  // Foreign keys are off for the truncation above, so nothing cascades --
  // every table with rows has to be named, or a re-seed leaves them pointing
  // at accounts that no longer exist.
  //
  // Only the audio that belongs to THIS database, though. DB_PATH can name a
  // new practice file while the folders still come from server/.env, and on a
  // real server VOICEMAIL_DIR there is every customer's voicemail. So: nothing
  // is removed when the database was empty (it seeded no audio), nor from a
  // folder that is not kept beside it. Two seeds of separate databases also no
  // longer empty the shared folder under each other.
  const besideDatabase = (dir) => {
    const inside = path.relative(path.dirname(DB_PATH), dir);
    return inside !== '' && !inside.startsWith('..') && !path.isAbsolute(inside);
  };
  // Beside it is not enough either. A practice file put in the folder of the
  // real database is beside the real recordings too, in the layout
  // server/.env.example gives, and rebuilding it a second time emptied them.
  // So a folder that another database is kept with is that database's.
  const isDatabase = (file) => {
    try {
      const head = Buffer.alloc(15);
      const fd = fs.openSync(file, 'r');
      fs.readSync(fd, head, 0, 15, 0);
      fs.closeSync(fd);
      return head.toString('latin1') === 'SQLite format 3';
    } catch {
      return true; // It could not be looked at, so it may be one.
    }
  };
  const sharedWith = (dir) => {
    const home = path.dirname(DB_PATH);
    for (let at = path.dirname(dir); ; at = path.dirname(at)) {
      const other = fs.readdirSync(at, { withFileTypes: true })
        .filter((f) => f.isFile() || f.isSymbolicLink())
        .map((f) => path.join(at, f.name))
        .find((f) => ![DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`].includes(f) && isDatabase(f));
      if (other || at === home) return other;
    }
  };
  for (const [label, dir] of [
    ['recordings', storageRoot()],
    ['voicemail', voicemailRoot()],
    ['faxes', faxRoot()],
  ]) {
    if (!existing || !fs.existsSync(dir)) continue;
    if (!besideDatabase(dir)) {
      console.log(`[seed] left the ${label} in ${dir} alone: that folder is not kept with this database`);
      continue;
    }
    const other = sharedWith(dir);
    if (other) {
      console.log(`[seed] left the ${label} in ${dir} alone: they may belong to ${other}`);
      continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`[seed] removed previously seeded ${label}`);
  }
  console.log('[seed] cleared existing data');
}

const insert = (sql) => db.prepare(sql);

// ------------------------------------------------------------- rate decks ---

// One deck, for everybody. What separates two accounts is not the rate but
// the tax on top of it -- the state each is billed in, resolved onto the
// account when its trunk is created.
const platformDeck = insert(
  `INSERT INTO rate_decks (owner_type, owner_id, name, active) VALUES ('platform', NULL, ?, 1)`,
).run('Platform wholesale').lastInsertRowid;

const RATES = [
  ['1', 'US & Canada', 850, 6],
  ['1800', 'US Toll-Free (inbound paid)', 0, 6],
  ['1888', 'US Toll-Free (inbound paid)', 0, 6],
  ['1900', 'US Premium', 9500, 60],
  ['44', 'United Kingdom', 1400, 6],
  ['52', 'Mexico', 2100, 6],
  ['91', 'India', 1600, 6],
  ['61', 'Australia', 1900, 6],
  ['49', 'Germany', 1500, 6],
  ['33', 'France', 1500, 6],
];
const rateStmt = insert(
  `INSERT INTO rates (deck_id, prefix, description, millicents_per_min, increment_sec) VALUES (?,?,?,?,?)`,
);
for (const [prefix, desc, price, inc] of RATES) rateStmt.run(platformDeck, prefix, desc, price, inc);

// --------------------------------------------------- reseller agreements ---
//
// Seeded by migrate() and part of the platform's terms rather than demo data,
// so the demo picks from the same two a real deployment offers instead of
// inventing a shelf of its own. Looked up by model, since that is the part
// the earnings arithmetic keys on.
const agreementByModel = Object.fromEntries(
  db.prepare('SELECT model, id FROM reseller_plans').all().map((r) => [r.model, r.id]),
);
const agreements = {
  markup: agreementByModel.markup,
  revshare: agreementByModel.revshare,
};

// --------------------------------------------------------------- resellers ---

const resellerStmt = insert(
  `INSERT INTO resellers (name, slug, brand_name, brand_color, support_email, support_phone,
                          reseller_plan_id, wholesale_discount_pct, status)
   VALUES (?,?,?,?,?,?,?,?,?)`,
);

const resellers = [
  {
    name: 'Northwind Communications',
    slug: 'northwind',
    brand: 'Northwind Voice',
    color: '#0f766e',
    email: 'support@northwindvoice.com',
    phone: '+18005550142',
    agreement: agreements.revshare,
    discount: 35,
  },
  {
    name: 'Beacon Telecom Partners',
    slug: 'beacon',
    brand: 'Beacon Cloud PBX',
    color: '#b45309',
    email: 'help@beacontel.com',
    phone: '+18005550188',
    // Beacon prices its own book, so it earns the spread rather than a cut.
    agreement: agreements.markup,
    discount: 28,
  },
  {
    name: 'House Accounts (Direct)',
    slug: 'direct',
    brand: 'Skyway Direct',
    color: '#4f46e5',
    email: 'support@skyway.example',
    phone: '+18005550100',
    agreement: agreements.revshare,
    discount: 0,
  },
];
for (const r of resellers) {
  r.id = resellerStmt.run(
    r.name, r.slug, r.brand, r.color, r.email, r.phone, r.agreement, r.discount, 'active',
  ).lastInsertRowid;
}

// ------------------------------------------------------------------- plans ---
//
// One price per user per month, covering that person, their lines and their
// calling. No minute allowance and no cap: minutes are a platform cost, not
// a customer charge.

const planStmt = insert(
  `INSERT INTO plans (reseller_id, name, description, monthly_price_cents,
                      wholesale_price_cents, source_plan_id, max_extensions)
   VALUES (?,?,?,?,?,?,?)`,
);
const plans = {
  starter: planStmt.run(
    null, 'Starter', 'Two devices, unlimited US & Canada calling, voicemail to email', 1995, 1200, null, 2,
  ).lastInsertRowid,
  business: planStmt.run(
    null, 'Business', 'Desk phone and softphone, unlimited calling, call recording', 2995, 1800, null, 3,
  ).lastInsertRowid,
  enterprise: planStmt.run(
    null, 'Enterprise', 'Up to five devices, contact centre features, SLA', 4495, 2600, null, 5,
  ).lastInsertRowid,
};
// A reseller's plan is built on one of the platform's and pays that plan's
// wholesale. Northwind sells Enterprise at $34.95 against a $26.00 cost, so
// their markup is $8.95 a seat -- the number their agreement pays out on.
plans.northwindPro = planStmt.run(
  resellers[0].id, 'Northwind Pro', 'Northwind bundled seat, unlimited calling',
  3495, 2600, plans.enterprise, 4,
).lastInsertRowid;

// ------------------------------------------------------------------ trunks ---

const trunkStmt = insert(
  `INSERT INTO trunks (owner_type, owner_id, name, provider, host, port, username, password,
                       max_channels, status)
   VALUES (?,?,?,?,?,?,?,?,?,?)`,
);
trunkStmt.run('platform', null, 'Bandwidth Primary', 'Bandwidth', 'sip.bandwidth.example', 5060, 'ps-primary', sipSecret(), 500, 'registered');
trunkStmt.run('platform', null, 'Telnyx Failover', 'Telnyx', 'sip.telnyx.example', 5060, 'ps-backup', sipSecret(), 250, 'registered');
trunkStmt.run('reseller', resellers[1].id, 'Beacon Direct SIP', 'Level3', 'sbc.beacontel.example', 5060, 'beacon01', sipSecret(), 120, 'offline');

// ----------------------------------------------------------------- tenants ---

const tenantStmt = insert(
  `INSERT INTO tenants (reseller_id, plan_id, name, slug, sip_domain, billing_email, phone,
                        address, timezone, status, max_channels, emergency_notify)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
);

// `arrears` decides whether last month's invoice is still owed, so the demo
// tells the same story every run instead of depending on the calendar.
// `site` is the registered street address of the main office. Most people are
// put there; a few are deliberately left without a location, because an
// account where every last seat is registered is not what the E911 screens
// have to cope with in practice.
const TENANTS = [
  { r: 0, plan: plans.business,    name: 'Acme Manufacturing',    slug: 'acme',      exts: 24, city: 'Cleveland, OH',  status: 'active',    arrears: true,  site: { street: '1400 Carnegie Ave', city: 'Cleveland',  state: 'OH', zip: '44115' } },
  { r: 0, plan: plans.northwindPro,name: 'Sunrise Dental Group',  slug: 'sunrise',   exts: 12, city: 'Columbus, OH',   status: 'active',    arrears: false, site: { street: '88 E Broad St',     city: 'Columbus',   state: 'OH', zip: '43215' } },
  { r: 0, plan: plans.starter,     name: 'Vertex Legal LLP',      slug: 'vertex',    exts: 6,  city: 'Toledo, OH',     status: 'active',    arrears: false, site: { street: '405 Madison Ave',   city: 'Toledo',     state: 'OH', zip: '43604' } },
  { r: 0, plan: plans.enterprise,  name: 'Lakeshore Logistics',   slug: 'lakeshore', exts: 48, city: 'Detroit, MI',    status: 'active',    arrears: false, site: { street: '2000 Woodward Ave', city: 'Detroit',    state: 'MI', zip: '48226' } },
  { r: 1, plan: plans.business,    name: 'Copper Ridge Realty',   slug: 'copper',    exts: 15, city: 'Austin, TX',     status: 'active',    arrears: false, site: { street: '600 Congress Ave',  city: 'Austin',     state: 'TX', zip: '78701' } },
  { r: 1, plan: plans.starter,     name: 'Bluebird Cafe Group',   slug: 'bluebird',  exts: 8,  city: 'Nashville, TN',  status: 'trial',     arrears: true,  site: { street: '209 10th Ave S',    city: 'Nashville',  state: 'TN', zip: '37203' } },
  { r: 1, plan: plans.business,    name: 'Fairview Property Mgmt',slug: 'fairview',  exts: 10, city: 'Dallas, TX',     status: 'suspended', arrears: true,  site: { street: '1717 Main St',      city: 'Dallas',     state: 'TX', zip: '75201' } },
  { r: 2, plan: plans.enterprise,  name: 'Orion Health Partners', slug: 'orion',     exts: 36, city: 'Boston, MA',     status: 'active',    arrears: false, site: { street: '800 Boylston St',   city: 'Boston',     state: 'MA', zip: '02199' } },
];

const userStmt = insert(
  `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, plan_id,
                      status, last_login_at)
   VALUES (?,?,?,?,?,?,?,?, datetime('now', ?))`,
);
const extStmt = insert(
  `INSERT INTO extensions (tenant_id, number, display_name, email, outbound_cid,
                           voicemail_enabled, voicemail_pin, call_recording, status)
   VALUES (?,?,?,?,?,?,?,?,?)`,
);
// A device is the thing that registers; the credential lives with it.
const deviceStmt = insert(
  `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, vendor, model, mac_address,
                        sip_username, sip_password, transport, codecs, max_contacts, status, last_seen_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, datetime('now', ?))`,
);
const HANDSETS = [
  ['Yealink', 'T54W'], ['Polycom', 'VVX 450'], ['Grandstream', 'GXP2170'], ['Cisco', '8841'],
];
const randomMac = () => Array.from({ length: 6 }, () => between(0, 255).toString(16).padStart(2, '0')).join('');
const didStmt = insert(
  `INSERT INTO dids (reseller_id, tenant_id, e164, label, destination_type, destination_id,
                     monthly_price_cents, cnam_enabled, status)
   VALUES (?,?,?,?,?,?,?,?,?)`,
);

const FIRST = ['Dana', 'Marcus', 'Priya', 'Owen', 'Sofia', 'Ellis', 'Naomi', 'Grant', 'Reyna', 'Theo',
  'Camila', 'Jonah', 'Aisha', 'Felix', 'Maya', 'Desmond', 'Lena', 'Rafael', 'Iris', 'Kwame',
  'Nadia', 'Simon', 'Talia', 'Victor'];
const LAST = ['Whitfield', 'Okoro', 'Nakamura', 'Delgado', 'Brennan', 'Castellano', 'Vaughn', 'Adeyemi',
  'Lindqvist', 'Moreau', 'Barros', 'Hollis'];
const DEPTS = ['Sales', 'Support', 'Billing', 'Operations', 'Front Desk', 'Dispatch', 'Clinical', 'Legal'];

let didCounter = 100;
const tenants = [];

for (const t of TENANTS) {
  const reseller = resellers[t.r];
  const tenantId = tenantStmt.run(
    reseller.id,
    t.plan,
    t.name,
    t.slug,
    `${t.slug}.sip.skyway.example`,
    `billing@${t.slug}.example`,
    `+1${between(200, 989)}555${String(between(100, 999)).padStart(4, '0')}`,
    t.city,
    'America/New_York',
    t.status,
    Math.max(10, Math.ceil(t.exts / 2)),
    // Kari's Law on-site alert. Bluebird is left without one on purpose, so
    // the compliance panel has a real warning to show.
    t.slug === 'bluebird' ? '' : `frontdesk@${t.slug}.example`,
  ).lastInsertRowid;

  // --- extensions
  const extensions = [];
  for (let i = 0; i < t.exts; i++) {
    const number = String(1001 + i);
    const name = `${pick(FIRST)} ${pick(LAST)}`;
    const status = rnd() < 0.05 ? 'disabled' : 'active';
    const id = extStmt.run(
      tenantId,
      number,
      name,
      `${name.split(' ')[0].toLowerCase()}@${t.slug}.example`,
      '',
      1,
      String(between(1000, 9999)),
      // Most lines follow the account. A few are set by hand either way, so
      // the screens have both an explicit opt-in on a non-recording account
      // and an explicit opt-out on a recording one.
      rnd() < 0.08 ? 'all' : rnd() < 0.08 ? 'off' : 'inherit',
      status,
    ).lastInsertRowid;

    // Every line gets the handset on the desk. Owners are attached later,
    // once the logins exist, so the device follows whoever holds the line.
    const [vendor, model] = pick(HANDSETS);
    deviceStmt.run(
      tenantId, null, id, `${name} desk phone`, 'desk_phone', vendor, model, randomMac(),
      `${t.slug}-${number}`, sipSecret(), 'transport-udp', DEFAULT_DEVICE_CODECS, 1, status,
      `-${between(1, 300)} minutes`,
    );
    extensions.push({ id, number, name });
  }

  // --- ring groups, queue, IVR
  const salesGroup = insert(
    `INSERT INTO ring_groups (tenant_id, name, number, strategy, ring_time, members)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    tenantId, 'Sales Team', '600', 'ringall', 25,
    JSON.stringify(extensions.slice(0, Math.min(4, extensions.length)).map((e) => e.number)),
  ).lastInsertRowid;

  const supportGroup = insert(
    `INSERT INTO ring_groups (tenant_id, name, number, strategy, ring_time, members)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    tenantId, 'Support Team', '601', 'hunt', 20,
    JSON.stringify(extensions.slice(2, Math.min(7, extensions.length)).map((e) => e.number)),
  ).lastInsertRowid;

  // Queues, deliberately not identical: a front-line queue with a tiered
  // escalation and a support queue on a different strategy, so the screens
  // have to cope with penalties, pauses and two ways of picking an agent.
  const queueIds = [];
  let queueId = null;
  if (t.exts >= 12) {
    const queueStmt = insert(
      `INSERT INTO queues (tenant_id, name, number, description, strategy, timeout, retry,
                           wrapup_time, max_wait, max_callers, service_level, music_class,
                           announce_position, announce_hold_time, announce_frequency,
                           periodic_announce, periodic_announce_frequency, join_empty,
                           leave_when_empty, autopause, record_calls, ring_in_use, autofill)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const memberStmt = insert(
      `INSERT OR IGNORE INTO queue_members (queue_id, extension_id, penalty, position, paused, paused_reason)
       VALUES (?,?,?,?,?,?)`,
    );

    queueId = queueStmt.run(
      tenantId, `${pick(DEPTS)} Queue`, '700',
      'Front line — everything that is not already with somebody',
      'leastrecent', 25, 5, 15, 300, 0, 20, 'default',
      'yes', 'once', 60, `custom/${t.slug}-hold`, 90, 'yes', 'no', 'no', 1, 0, 1,
    ).lastInsertRowid;
    queueIds.push(queueId);

    // Two tiers: the front line, then whoever picks up what they cannot.
    // Penalty is what makes that an escalation rather than a bigger pool.
    extensions.slice(0, Math.min(6, extensions.length)).forEach((e, i) => {
      memberStmt.run(queueId, e.id, 0, i, 0, '');
    });
    extensions.slice(6, Math.min(9, extensions.length)).forEach((e, i) => {
      memberStmt.run(queueId, e.id, 1, i, 0, '');
    });
    // Somebody is always on a break, and a queue whose screens never show a
    // paused agent has not been tested against a real shift. An UPDATE, not
    // another INSERT: they are already in the tier above, and OR IGNORE would
    // silently drop the pause.
    const onBreak = extensions[1];
    if (onBreak) {
      insert(
        `UPDATE queue_members SET paused = 1, paused_reason = 'Lunch', paused_at = datetime('now')
          WHERE queue_id = ? AND extension_id = ?`,
      ).run(queueId, onBreak.id);
    }

    if (t.exts >= 24) {
      const second = queueStmt.run(
        tenantId, 'Support Queue', '701',
        'Second line — round robin so the same person is not always first',
        'rrmemory', 30, 10, 30, 600, 12, 45, 'default',
        'limit', 'yes', 45, '', 0, 'strict', 'loose', 'yes', 0, 0, 1,
      ).lastInsertRowid;
      queueIds.push(second);
      extensions.slice(9, Math.min(15, extensions.length)).forEach((e, i) => {
        memberStmt.run(second, e.id, 0, i, 0, '');
      });
    }
  }

  const ivrId = insert(
    `INSERT INTO ivrs (tenant_id, name, number, greeting, timeout, options) VALUES (?,?,?,?,?,?)`,
  ).run(
    tenantId, 'Main Menu', '500', `custom/${t.slug}-welcome`, 8,
    JSON.stringify([
      { digit: '1', dest_type: 'ring_group', dest_id: salesGroup, label: 'Sales' },
      { digit: '2', dest_type: 'ring_group', dest_id: supportGroup, label: 'Support' },
      ...(queueId ? [{ digit: '3', dest_type: 'queue', dest_id: queueId, label: 'Billing queue' }] : []),
      { digit: '0', dest_type: 'extension', dest_id: extensions[0].id, label: 'Operator' },
    ]),
  ).lastInsertRowid;

  // --- DIDs: a main number on the IVR, a couple of direct lines
  //
  // The main number carries the account's published caller name, and every
  // line falls back to it -- which is how a real account is set up, and it
  // means the demo shows a listing that is actually reachable from the
  // extensions rather than a badge on a number nobody presents.
  const mainNumber = `+1216555${String(didCounter++).padStart(4, '0')}`;
  const mainDidId = didStmt.run(
    reseller.id, tenantId, mainNumber, `${t.name} main line`, 'ivr', ivrId, 100, 1, 'active',
  ).lastInsertRowid;
  db.prepare('UPDATE tenants SET default_outbound_cid = ? WHERE id = ?').run(mainNumber, tenantId);
  for (let i = 0; i < Math.min(3, Math.ceil(t.exts / 8)); i++) {
    const ext = extensions[i];
    didStmt.run(
      reseller.id, tenantId, `+1216555${String(didCounter++).padStart(4, '0')}`,
      `Direct - ${ext.name}`, 'extension', ext.id, 100, 0, 'active',
    );
  }

  // --- portal logins, each owning the line they answer
  //
  // Not every extension gets an owner: the leftovers stand in for shared
  // lines (lobby, conference room) that no single person is responsible for.
  const assign = db.prepare('UPDATE extensions SET user_id = ? WHERE id = ?');

  // E911: where each *device* physically is. Most sit at the registered main
  // office; some are deliberately left unregistered; and one person's laptop
  // and phone are at their house while their desk phone stays at work, which
  // is the case the whole per-device model exists for.
  const e911Stmt = insert(
    `INSERT INTO e911_locations (tenant_id, device_id, caller_name, company_name, street, unit,
                                 city, state, postal_code, country, status, callback_number,
                                 provider, provider_address_id, provider_endpoint_id,
                                 sip_from_id, sip_geolocation_id, verified_at, provisioned_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'US', ?,?,?,?,?,?,?,?,?)`,
  );
  // An address typed into the portal is not the same thing as an address the
  // carrier knows about, so the seed distinguishes them: most are registered
  // with ids Telnyx would have returned, and some are left recorded-only --
  // which is the state that looks finished and is not.
  const registerDevice = (deviceId, personName, where, status = 'verified', provisioned = true) => {
    const tag = `${t.slug}-${deviceId}`;
    const now = new Date().toISOString();
    e911Stmt.run(
      tenantId, deviceId, `${t.name} - ${personName}`, t.name,
      where.street, where.unit ?? '', where.city, where.state, where.zip,
      status,
      `+1216555${String(between(1000, 9999))}`,
      provisioned ? 'simulated' : '',
      provisioned ? `sim-addr-${tag}` : '',
      provisioned ? `sim-ep-${tag}` : '',
      provisioned ? `sim-from-${tag}` : '',
      provisioned ? `sim-geo-${tag}` : '',
      status === 'verified' ? now : null,
      provisioned ? now : null,
    );
  };
  // Devices are created with the extension, before the holder exists, so
  // locations are registered by looking the device up from its line.
  const devicesOnLine = db.prepare('SELECT id, kind, label FROM devices WHERE extension_id = ?');
  const registerLine = (extensionId, personName, where, status = 'verified', provisioned = true) => {
    for (const d of devicesOnLine.all(extensionId)) {
      registerDevice(d.id, personName, where, status, provisioned);
    }
  };

  const adminId = userStmt.run(
    `admin@${t.slug}.demo.com`, `${extensions[0].name}`, hash, 'customer_admin',
    reseller.id, tenantId, t.plan, 'active', `-${between(0, 5)} hours`,
  ).lastInsertRowid;
  assign.run(adminId, extensions[0].id);
  registerLine(extensions[0].id, extensions[0].name, { ...t.site, unit: 'Suite 200' });

  const staffId = userStmt.run(
    `user@${t.slug}.demo.com`, `${extensions[1]?.name ?? 'Staff User'}`, hash, 'customer_user',
    reseller.id, tenantId, t.plan, 'active', `-${between(1, 20)} hours`,
  ).lastInsertRowid;
  if (extensions[1]) assign.run(staffId, extensions[1].id);

  // A second line for the same person -- a desk phone and a softphone are two
  // extensions, one user. The Users page should show both.
  if (extensions[2]) assign.run(staffId, extensions[2].id);

  // Their desk phone stays at the office; the softphone and mobile app are
  // at their house. One address for the person would be wrong for two of the
  // three, which is exactly why the location hangs off the device.
  const home = {
    street: `${between(100, 4800)} ${pick(['Maple', 'Cedar', 'Ridgeway', 'Linden', 'Ashford'])} ${pick(['St', 'Ave', 'Ln'])}`,
    unit: rnd() < 0.4 ? `Apt ${between(2, 40)}` : '',
    city: t.site.city,
    state: t.site.state,
    zip: t.site.zip,
  };
  if (extensions[1]) registerLine(extensions[1].id, extensions[1].name, { ...t.site, unit: 'Floor 2' });
  if (extensions[2]) registerLine(extensions[2].id, extensions[2].name, { ...t.site, unit: 'Floor 2' });

  // A few more colleagues, so the directory is not just two rows. Most are on
  // the account's default plan; a couple sit on Starter, because a mixed bill
  // is what a real account looks like and the invoice should show both lines.
  for (let i = 3; i < Math.min(8, extensions.length); i++) {
    const person = extensions[i];
    const handle = person.name.toLowerCase().replace(/[^a-z]+/g, '.');
    const id = userStmt.run(
      `${handle}.${person.number}@${t.slug}.example`, person.name, hash, 'customer_user',
      reseller.id, tenantId, rnd() < 0.3 ? plans.starter : t.plan,
      rnd() < 0.1 ? 'disabled' : 'active', `-${between(1, 200)} hours`,
    ).lastInsertRowid;
    assign.run(id, person.id);

    // Not everyone: roughly one in five is left unregistered, and one address
    // is left waiting on carrier validation. A demo where every device is
    // covered would never show the screen that matters.
    const roll = rnd();
    if (roll < 0.2) continue;
    // roll < 0.3 leaves the address typed in but never pushed to the carrier.
    registerLine(
      person.id, person.name, { ...t.site, unit: `Floor ${between(1, 4)}` },
      roll < 0.3 ? 'unverified' : 'verified',
      roll >= 0.3,
    );
  }

  // Caller ID follows the holder, so an assigned line shows the name of the
  // person who answers it.
  db.prepare(
    `UPDATE extensions
        SET display_name = (SELECT u.name FROM users u WHERE u.id = extensions.user_id)
      WHERE tenant_id = ? AND user_id IS NOT NULL`,
  ).run(tenantId);

  // A device belongs to whoever holds the line it rings on, and its label
  // follows the person rather than the number.
  db.prepare(
    `UPDATE devices
        SET user_id = (SELECT e.user_id FROM extensions e WHERE e.id = devices.extension_id),
            label = (SELECT e.display_name FROM extensions e WHERE e.id = devices.extension_id) || ' desk phone'
      WHERE tenant_id = ?
        AND (SELECT e.user_id FROM extensions e WHERE e.id = devices.extension_id) IS NOT NULL`,
  ).run(tenantId);

  // The point of devices: one person, several things that ring. The staff
  // user gets a softphone on their laptop and an app on their phone, both on
  // the same line as their desk phone, so all three ring together.
  if (extensions[1]) {
    const softId = deviceStmt.run(
      tenantId, staffId, extensions[1].id, `${extensions[1].name} softphone`, 'softphone',
      'Zoiper', 'Desktop', '', `${t.slug}-${extensions[1].number}-soft`, sipSecret(),
      'transport-wss', 'opus,ulaw', 1, 'active', `-${between(1, 120)} minutes`,
    ).lastInsertRowid;
    const mobileId = deviceStmt.run(
      tenantId, staffId, extensions[1].id, `${extensions[1].name} mobile app`, 'mobile',
      'Acrobits', 'iOS', '', `${t.slug}-${extensions[1].number}-mob`, sipSecret(),
      'transport-tls', 'opus,ulaw', 1, 'active', `-${between(1, 2000)} minutes`,
    ).lastInsertRowid;

    // Both live at their house, while the desk phone on the same line stays
    // at the office. Three devices, one number, two addresses -- and an
    // ambulance sent to the right one of them.
    registerDevice(softId, extensions[1].name, home);
    registerDevice(mobileId, extensions[1].name, home);
  }

  // A conference phone in a meeting room: a device nobody owns, which is why
  // user_id is nullable.
  if (extensions[9]) {
    const confId = deviceStmt.run(
      tenantId, null, extensions[9].id, 'Boardroom conference phone', 'conference',
      'Polycom', 'Trio 8800', randomMac(), `${t.slug}-conf-${extensions[9].number}`, sipSecret(),
      'transport-udp', 'ulaw,alaw', 1, 'active', `-${between(10, 4000)} minutes`,
    ).lastInsertRowid;
    // Nobody owns it, but the boardroom is still somewhere -- a shared device
    // needs a location as much as a person's does.
    registerDevice(confId, 'Boardroom', { ...t.site, unit: 'Boardroom, Floor 3' });
  }

  // Shared handsets are somewhere too, and a business that registers its
  // people but not its lobby phone has a gap it cannot see. They sit at the
  // main office; one is left recorded-but-not-registered, which is the state
  // that looks finished on screen and would reach a PSAP with nothing.
  const sharedDevices = db
    .prepare(`SELECT id FROM devices WHERE tenant_id = ? AND user_id IS NULL ORDER BY id`)
    .all(tenantId);
  sharedDevices.forEach((d, i) => {
    if (db.prepare('SELECT 1 FROM e911_locations WHERE device_id = ?').get(d.id)) return;
    registerDevice(
      d.id, 'Shared handset', { ...t.site, unit: 'Reception, Ground floor' },
      i % 7 === 3 ? 'unverified' : 'verified',
      i % 7 !== 3,
    );
  });

  // Lines nobody owns are shared handsets, not people.
  const SHARED = ['Conference Room', 'Front Desk', 'Break Room', 'Warehouse',
    'Loading Dock', 'Reception', 'Boardroom', 'Kitchen', 'Workshop', 'Stockroom'];
  const orphans = db
    .prepare('SELECT id FROM extensions WHERE tenant_id = ? AND user_id IS NULL ORDER BY number')
    .all(tenantId);
  const rename = db.prepare('UPDATE extensions SET display_name = ?, email = ? WHERE id = ?');
  // The handset on a shared line is named after the room, not after whoever
  // the line was originally generated as -- these devices were created before
  // the line was known to be shared.
  const renameDevice = db.prepare(
    `UPDATE devices SET label = ? WHERE extension_id = ? AND user_id IS NULL`,
  );
  orphans.forEach((row, i) => {
    const label = SHARED[i % SHARED.length];
    const suffix = i >= SHARED.length ? ` ${Math.floor(i / SHARED.length) + 1}` : '';
    rename.run(`${label}${suffix}`, '', row.id);
    renameDevice.run(`${label}${suffix} phone`, row.id);
  });

  tenants.push({ ...t, id: tenantId, resellerId: reseller.id, extensions, mainNumber, queueIds });
}

// Spare inventory each reseller can assign to a new customer.
for (const r of resellers.slice(0, 2)) {
  for (let i = 0; i < 6; i++) {
    didStmt.run(r.id, null, `+1216555${String(didCounter++).padStart(4, '0')}`, 'Available inventory',
      'unrouted', null, 100, 0, 'active');
  }
}

// ------------------------------------------------------- caller name (CNAM) ---
//
// Every state a listing can be in, because each one looks different on the
// screen and only one of them is "done":
//
//   registered  -- live, and what callers actually see
//   pending     -- accepted and still propagating, which takes 24-72 hours
//   unset       -- a name typed in and never published, the failure that
//                  looks finished and reaches nobody
//   rejected    -- refused, with the reason kept
//
// A demo where every listing is green is a demo that never shows the two
// states somebody has to act on.
function shortenForCnam(name) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 &.'-]/g, '').split(/\s+/).filter(Boolean);
  while (words.length > 1 && words.join(' ').length > 15) words.pop();
  return words.join(' ').slice(0, 15);
}

// SQLite datetime('now') form, which is what the CNAM columns hold.
const daysAgo = (n) =>
  new Date(Date.now() - n * 86400000).toISOString().replace('T', ' ').slice(0, 19);

const cnamStates = [
  ['registered', true], ['registered', true], ['pending', true],
  ['unset', true], ['rejected', true], ['registered', true], ['unset', false],
];
const listingStmt = insert(
  `UPDATE dids SET cnam_enabled=?, cnam=?, cnam_registered=?, cnam_status=?,
                   cnam_provider=?, cnam_provider_id=?, cnam_error=?,
                   cnam_submitted_at=?, cnam_registered_at=?
     WHERE e164 = ?`,
);
tenants.forEach((t, i) => {
  const [status, enabled] = cnamStates[i % cnamStates.length];
  // Fifteen characters, upper case -- the shape of a real LIDB record. Whole
  // words are dropped from the end until it fits, rather than the string
  // being cut, because that is what somebody setting this up would do:
  // "ORION HEALTH" reads as a company and "ORION HEALTH PA" reads as a bug.
  const listing = shortenForCnam(t.name);
  // A pending listing is seeded as submitted *just now*, not a day ago: the
  // propagation sweep runs at startup and would rightly promote anything
  // older, and then the demo would never show the state people actually ring
  // up about. It goes live on its own after
  // CNAM_SIMULATED_PROPAGATION_SECONDS, which is the whole point of it.
  const submitted = status === 'unset' ? null : daysAgo(status === 'pending' ? 0 : 40);
  listingStmt.run(
    enabled ? 1 : 0,
    enabled ? listing : '',
    // Only a registered listing has anything live. A pending one is the
    // interesting case: the account asked for a name and callers still see
    // nothing, which is exactly what the screen has to be able to say.
    status === 'registered' ? listing : '',
    status,
    status === 'unset' ? '' : 'simulated',
    status === 'unset' ? '' : `sim-cnam-${t.mainNumber.replace(/\D/g, '')}`,
    status === 'rejected'
      ? 'The listing was refused by the LIDB administrator: the business name does not match the registered subscriber for this number'
      : '',
    submitted,
    status === 'registered' ? daysAgo(38) : null,
    t.mainNumber,
  );
});

// ------------------------------------------------------------ port orders ---
//
// One order at each interesting stage, because the states that matter to a
// support person are the awkward ones: waiting on a carrier, rejected for a
// mismatched account number, and half-ported.

const portStmt = insert(
  `INSERT INTO port_orders (reseller_id, tenant_id, reference, provider, provider_order_id, status,
                            losing_carrier, account_number, account_pin, authorized_name, business_name,
                            service_street, service_city, service_state, service_postal,
                            requested_date, foc_date, completed_at, last_error, notes)
   VALUES (?,?,?,'simulated',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
);
const portNumStmt = insert(`INSERT INTO port_numbers (order_id, e164, status, did_id) VALUES (?,?,?,?)`);
const portEventStmt = insert(
  `INSERT INTO port_events (order_id, status, source, message, created_at)
   VALUES (?,?,?,?, datetime('now', ?))`,
);

const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const PORTS = [
  {
    slug: 'acme', status: 'foc', carrier: 'Verizon Business', numbers: 4,
    requested: day(6), foc: day(6), age: 9,
    trail: [['draft', -9, 'Order created'], ['submitted', -8, 'Submitted to the carrier'],
            ['pending', -7, 'Carrier validating the account details'], ['foc', -4, `Carrier committed to ${day(6)}`]],
  },
  {
    slug: 'sunrise', status: 'pending', carrier: 'AT&T', numbers: 2,
    requested: day(12), age: 3,
    trail: [['draft', -3, 'Order created'], ['submitted', -2, 'Submitted to the carrier'],
            ['pending', -1, 'Carrier validating the account details']],
  },
  {
    // The failure everyone meets eventually, and the one the screens have to
    // explain without a phone call.
    slug: 'copper', status: 'rejected', carrier: 'Spectrum Business', numbers: 3,
    requested: day(-2), age: 6,
    error: 'Account number does not match the losing carrier’s records',
    trail: [['draft', -6, 'Order created'], ['submitted', -5, 'Submitted to the carrier'],
            ['rejected', -3, 'Carrier rejected the order']],
  },
  {
    slug: 'vertex', status: 'completed', carrier: 'Comcast Business', numbers: 2,
    requested: day(-10), foc: day(-10), completed: true, age: 21,
    trail: [['draft', -21, 'Order created'], ['submitted', -20, 'Submitted to the carrier'],
            ['pending', -18, 'Carrier validating the account details'],
            ['foc', -14, `Carrier committed to ${day(-10)}`], ['completed', -10, 'Numbers ported']],
  },
  { slug: 'lakeshore', status: 'draft', carrier: '', numbers: 1, age: 1, trail: [['draft', -1, 'Order created']] },
];

let portCounter = 1;
for (const p of PORTS) {
  const t = tenants.find((x) => x.slug === p.slug);
  if (!t) continue;
  const reference = `PORT-${String(portCounter++).padStart(5, '0')}`;
  const orderId = portStmt.run(
    t.resellerId, t.id, reference, p.status === 'draft' ? '' : `SIM-${reference}`, p.status,
    p.carrier, p.status === 'draft' ? '' : String(between(10000000, 99999999)),
    p.status === 'draft' ? '' : String(between(1000, 9999)),
    p.status === 'draft' ? '' : `${pick(FIRST)} ${pick(LAST)}`,
    t.name, t.site.street, t.site.city, t.site.state, t.site.zip,
    p.requested ?? null, p.foc ?? null,
    p.completed ? new Date(Date.now() - 10 * 86400000).toISOString() : null,
    p.error ?? '', '',
  ).lastInsertRowid;

  for (let i = 0; i < p.numbers; i++) {
    const e164 = `+1216555${String(didCounter++).padStart(4, '0')}`;
    if (p.completed) {
      // A completed port leaves real DIDs behind, sitting unrouted in the
      // customer's inventory until somebody points them somewhere.
      const didId = didStmt.run(
        t.resellerId, t.id, e164, `Ported ${reference}`, 'unrouted', null, 100, 0, 'active',
      ).lastInsertRowid;
      portNumStmt.run(orderId, e164, 'ported', didId);
    } else {
      portNumStmt.run(orderId, e164, p.status === 'rejected' ? 'rejected' : 'pending', null);
    }
  }

  for (const [status, offset, message] of p.trail) {
    portEventStmt.run(orderId, status, status === 'draft' ? 'portal' : 'provider', message, `${offset} days`);
  }
}

// ------------------------------------------------------------ admin logins ---

// Staff of the platform and of a reseller hold no subscription -- they are
// logins, not seats, and nothing is billed for them.
userStmt.run('super@platform.demo.com', 'Alex Rivera', hash, 'super_admin', null, null, null, 'active', '-2 hours');
userStmt.run('admin@northwind.demo.com', 'Jamie Chen', hash, 'reseller_admin', resellers[0].id, null, null, 'active', '-6 hours');
userStmt.run('admin@beacon.demo.com', 'Priya Raman', hash, 'reseller_admin', resellers[1].id, null, null, 'active', '-1 days');

// --------------------------------------------------------------- call tax ---
//
// What the live portal does when a trunk is created: work out where the
// account is billed and write that state's rate onto it. Done here so the
// seeded call history costs the way real traffic will -- one wholesale rate
// for everybody, and the state tax on top of it.

for (const t of tenants) {
  const row = db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id);
  applyTenantTax({ db, tenant: row });
}

// -------------------------------------------------------------------- CDRs ---

const cdrStmt = insert(
  `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                     disposition, duration, billsec, rate_millicents, cost_cents, tax_cents,
                     line_extension)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
);

const DAYS = 90;
const now = Date.now();
const areaCodes = [212, 312, 415, 469, 512, 615, 617, 702, 813, 917, 216, 440];

const writeCdrs = db.transaction(() => {
  for (const t of tenants) {
    const tenantRow = db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id);
    const deck = defaultDeckFor(tenantRow);
    for (let d = DAYS; d >= 0; d--) {
      const date = new Date(now - d * 86400000);
      const dow = date.getUTCDay();
      // Business phones: quiet weekends, and a growth trend over the quarter.
      const weekday = dow === 0 || dow === 6 ? 0.12 : 1;
      const growth = 1 + (DAYS - d) / (DAYS * 2.5);
      const volume = Math.round(t.exts * 1.6 * weekday * growth * (0.7 + rnd() * 0.6));

      for (let c = 0; c < volume; c++) {
        const ext = pick(t.extensions);
        const roll = rnd();
        const direction = roll < 0.45 ? 'inbound' : roll < 0.85 ? 'outbound' : 'internal';
        const answered = rnd() < (direction === 'inbound' ? 0.78 : 0.86);
        const hour = 8 + Math.floor(rnd() * 10);
        const calldate = new Date(
          Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, between(0, 59), between(0, 59)),
        );
        const billsec = answered ? between(15, 900) : 0;
        const duration = billsec + between(4, 25);

        const external = `1${pick(areaCodes)}${String(between(2000000, 9999999))}`;
        const src = direction === 'inbound' ? external : ext.number;
        const dst =
          direction === 'inbound' ? t.mainNumber
          : direction === 'internal' ? pick(t.extensions).number
          : rnd() < 0.06 ? `${pick(['44', '52', '91', '61'])}${between(1000000, 9999999)}`
          : external;

        const priced = deck
          ? rateCall({ deckId: deck.id, dialed: dst, billsec, direction, taxPct: taxPctFor(tenantRow), calldate: stamp(calldate) })
          : { millicentsPerMin: 0, costCents: 0, taxCents: 0 };
        cdrStmt.run(
          t.id,
          `${t.slug}-${d}-${c}-${between(1000, 9999)}`,
          stamp(calldate),
          `"${src}" <${src}>`,
          src,
          dst,
          direction,
          `PJSIP/${t.slug}-${ext.number}-${between(100000, 999999).toString(16)}`,
          answered ? 'ANSWERED' : pick(['NO ANSWER', 'BUSY', 'NO ANSWER']),
          duration,
          billsec,
          priced.millicentsPerMin,
          priced.costCents,
          priced.taxCents,
          // The line the call belongs to. Written here as well as in the live
          // ingest so the demo database exercises the same query a real one
          // does -- without it, seeded inbound rows have the extension in no
          // column and a demo Recents tab shows outgoing calls only, which is
          // the shape of the bug this column exists to fix.
          String(ext.number),
        );
      }
    }
  }
});
writeCdrs();

// ------------------------------------------------------------- recordings ---

// Recording policy per account, chosen to give the compliance screens
// something real to say rather than eight identical rows:
//
//   acme    records everything and announces it -- the uncomplicated case
//   orion   records with the announcement off, and its phones are in
//           Massachusetts, an all-party consent state. That combination is
//           what the warning on the settings page exists for.
//   vertex  a law firm: records, and keeps for seven years
//   copper  inbound only, beep instead of a spoken notice
//   others  off, which is the default
const RECORDING_POLICY = {
  acme:    { mode: 'all',      announcement: 1, beep: 0, retention_days: 90,   consent_mode: 'all_party' },
  orion:   { mode: 'all',      announcement: 0, beep: 0, retention_days: 30,   consent_mode: 'one_party' },
  vertex:  { mode: 'all',      announcement: 1, beep: 1, retention_days: 2555, consent_mode: 'all_party' },
  copper:  { mode: 'inbound',  announcement: 0, beep: 1, retention_days: 60,   consent_mode: 'all_party' },
};

const recSettingsStmt = insert(
  `INSERT INTO recording_settings
     (tenant_id, mode, consent_mode, announcement, announcement_sound, beep,
      retention_days, allow_provider_playback)
   VALUES (?,?,?,?,?,?,?,?)
   ON CONFLICT(tenant_id) DO UPDATE SET
     mode=excluded.mode, consent_mode=excluded.consent_mode,
     announcement=excluded.announcement, beep=excluded.beep,
     retention_days=excluded.retention_days`,
);
for (const t of tenants) {
  const p = RECORDING_POLICY[t.slug];
  recSettingsStmt.run(
    t.id,
    p?.mode ?? 'off',
    p?.consent_mode ?? 'all_party',
    p?.announcement ?? 1,
    'beep',
    p?.beep ?? 0,
    p?.retention_days ?? 90,
    // One account has let its reseller listen, so the permission is
    // exercised in the demo rather than only described.
    t.slug === 'copper' ? 1 : 0,
  );
}

// Audio for the recent calls those policies cover. Real WAVs, not empty
// files: a recordings page whose player does nothing looks finished and is
// not, and the player is where these screens actually break.
//
// Only the last few days, and capped per account -- ninety days of demo
// audio would be thousands of files for no extra insight.
const RECORDING_DAYS = 5;
const RECORDINGS_PER_TENANT = 24;

let recordingCount = 0;
for (const t of tenants) {
  const settings = settingsFor(t.id);
  if (settings.mode === 'off') continue;

  // The window is measured back from this account's most recent call, not
  // from the wall clock. Anchoring it to `now` made the demo depend on the
  // calendar twice over: a weekend generates about a tenth of a weekday's
  // traffic, so a window ending on a Sunday held few eligible calls, and
  // whether a given person appeared among them was luck. Measured from the
  // data it just generated, the seed tells the same story on any date.
  const calls = db
    .prepare(
      `SELECT * FROM cdrs
        WHERE tenant_id = ? AND disposition = 'ANSWERED' AND billsec > 20
          AND calldate >= datetime((SELECT max(calldate) FROM cdrs WHERE tenant_id = ?), ?)
        ORDER BY calldate DESC LIMIT ?`,
    )
    .all(t.id, t.id, `-${RECORDING_DAYS} days`, RECORDINGS_PER_TENANT * 3);

  let made = 0;
  // Which line each call belongs to, and whether it would have been
  // recorded. Resolved from the channel the way the live drivers do it --
  // reading the number off an inbound call would attribute every one of them
  // to whoever the DID happens to point at.
  const recordable = [];
  for (const call of calls) {
    const extension = resolveExtension({
      tenantId: t.id,
      direction: call.direction,
      channel: call.channel,
      src: call.src,
      dst: call.dst,
    });
    if (!extension) continue;
    if (!decide({ tenantId: t.id, extension, direction: call.direction }).record) continue;
    recordable.push({ call, extension });
  }

  // One per line first, then fill by recency.
  //
  // Taking the newest calls and stopping made the demo depend on the
  // calendar. Recordings are drawn from the last few days, and a weekend
  // generates about a tenth of a weekday's traffic -- so when that window
  // was weekend-heavy there were few eligible calls, and whether any of them
  // belonged to a given person was luck. A plain user had recordings on one
  // date and none on the next, which told a different story day to day and
  // failed the tests that check what a plain user can see, on dates nobody
  // had changed anything.
  //
  // Every line that records gets one, so the demo shows the same thing on a
  // Tuesday as on a Sunday. The rest are the most recent, as before.
  // Keyed on the number, not on the resolved object -- resolveExtension
  // returns a fresh row per call, so a Set of those dedupes nothing and every
  // call counts as a new line.
  const seen = new Set();
  const covering = [];
  const filler = [];
  for (const entry of recordable) {
    if (seen.has(entry.extension.number)) filler.push(entry);
    else (seen.add(entry.extension.number), covering.push(entry));
  }

  for (const { call, extension } of [...covering, ...filler]) {
    if (made >= RECORDINGS_PER_TENANT) break;
    recordSimulated({
      tenantId: t.id,
      extension,
      uniqueid: call.uniqueid,
      direction: call.direction,
      src: call.src,
      dst: call.dst,
      startedAt: new Date(`${call.calldate.replace(' ', 'T')}Z`).toISOString(),
      duration: call.billsec,
    });
    made++;
    recordingCount++;
  }

  // Any line held by a person that still has none, from further back.
  //
  // Covering first is not enough on its own. The window is a few days, and on
  // some dates a given line simply has no answered call in it -- so the demo
  // showed a plain user with recordings on a Wednesday and none on a
  // Thursday, and the tests for what a plain user may see failed by the
  // calendar. Widening the window for everybody would mean thousands of audio
  // files for no extra insight, so only the uncovered lines reach further,
  // and only for one call each.
  const uncovered = db
    .prepare(
      `SELECT e.number FROM extensions e
        WHERE e.tenant_id = ? AND e.status = 'active' AND e.user_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM recordings r
             WHERE r.tenant_id = e.tenant_id AND r.extension_number = e.number
          )
        ORDER BY e.number`,
    )
    .all(t.id);

  const eligibleFor = db.prepare(
    `SELECT * FROM cdrs
      WHERE tenant_id = ? AND disposition = 'ANSWERED' AND billsec > 20 AND channel LIKE ?
      ORDER BY calldate DESC LIMIT 40`,
  );

  for (const { number } of uncovered) {
    for (const call of eligibleFor.all(t.id, `%-${number}%`)) {
      const extension = resolveExtension({
        tenantId: t.id,
        direction: call.direction,
        channel: call.channel,
        src: call.src,
        dst: call.dst,
      });
      if (extension?.number !== number) continue;
      if (!decide({ tenantId: t.id, extension, direction: call.direction }).record) break;
      recordSimulated({
        tenantId: t.id,
        extension,
        uniqueid: call.uniqueid,
        direction: call.direction,
        src: call.src,
        dst: call.dst,
        startedAt: new Date(`${call.calldate.replace(' ', 'T')}Z`).toISOString(),
        duration: call.billsec,
      });
      recordingCount++;
      break;
    }
  }

  // One call under legal hold per recording account, so the screens that
  // have to refuse a deletion have something to refuse.
  const first = db
    .prepare(`SELECT id FROM recordings WHERE tenant_id=? ORDER BY started_at DESC LIMIT 1`)
    .get(t.id);
  if (first) {
    db.prepare(`UPDATE recordings SET legal_hold=1, hold_reason=? WHERE id=?`).run(
      'Retained for a customer billing dispute -- do not delete',
      first.id,
    );
  }
}

// -------------------------------------------------------------- voicemail ---

// migrate() creates mailboxes for the extensions that exist when it runs --
// which, in a seed, is none of them yet. So they are created here, once the
// extensions are in, by the same function the migration calls.
const mailboxes = syncBoxes();
console.log(`[seed] created ${mailboxes.created} voicemail mailbox(es)`);

// Messages in some of them. Real WAVs, like the recordings, so the player and
// the unheard badge are exercised rather than just the plumbing behind them.
const VOICEMAIL_CALLERS = [
  ['Dana Whitfield', 'Can you call me back about the invoice?'],
  ['Marcus Okoro', 'Following up on the quote from last week'],
  ['Priya Nakamura', 'Running late for the 2pm'],
  ['', 'No caller id'],
  ['Owen Delgado', 'Need to reschedule Thursday'],
  ['Sofia Brennan', 'Question about the new handsets'],
];

let voicemailCount = 0;
for (const t of tenants) {
  const boxes = db
    .prepare(`SELECT * FROM voicemail_boxes WHERE tenant_id = ? ORDER BY mailbox LIMIT 6`)
    .all(t.id);

  for (const box of boxes) {
    // Not every mailbox has messages -- an inbox that is empty is a state the
    // screens have to handle, and every mailbox being full is not real.
    if (rnd() < 0.3) continue;
    const howMany = between(1, 4);
    for (let i = 0; i < howMany; i++) {
      const [name] = pick(VOICEMAIL_CALLERS);
      const ago = between(1, 14 * 24 * 60); // within a fortnight
      const message = leaveSimulated({
        tenantId: t.id,
        box,
        callerName: name,
        callerNumber: `1${pick(areaCodes)}${String(between(2000000, 9999999))}`,
        calledNumber: t.mainNumber,
        duration: between(8, 95),
        receivedAt: new Date(now - ago * 60000).toISOString(),
      });
      // Older ones have generally been listened to; the recent ones are what
      // the unheard badge is counting.
      if (message && ago > 3 * 24 * 60 && rnd() < 0.8) {
        db.prepare(
          `UPDATE voicemail_messages SET listened_at = datetime('now', ?) WHERE id = ?`,
        ).run(`-${Math.floor(ago / 2)} minutes`, message.id);
      }
      voicemailCount++;
    }
  }
}

// -------------------------------------------------------------------- fax ---

// A fax line on the accounts that would plausibly have one, and faxes that
// actually arrived on them. Without this the Resources tab is a list of
// mailboxes and the fax log only ever shows what the demo sent -- so the
// received half, which is where email delivery lives, was never visible.
//
// Real TIFFs behind the rows, like the recordings and the voicemail: the page
// count is read out of the file and the browser has to render it.
const FAX_SENDERS = [
  '+12165550188', '+13305550142', '+12165550101', '+16145550170', '+12165550199',
];

let faxLineCount = 0;
let faxCount = 0;
for (const t of tenants) {
  // Manufacturing and a dental practice both still fax. Two of the eight, so
  // an account with no fax line at all is on screen somewhere too.
  if (!['acme', 'sunrise'].includes(t.slug)) continue;

  // A number of its own rather than one of the account's routed DIDs. A fax
  // line and a phone line cannot share a number: whichever answers first
  // wins, and a fax that lands on the auto attendant is lost.
  const e164 = `+1216555${String(didCounter++).padStart(4, '0')}`;
  const didId = Number(
    didStmt.run(
      t.resellerId, t.id, e164, `${t.name} fax line`, 'unrouted', null, 100, 0, 'active',
    ).lastInsertRowid,
  );
  const did = { id: didId, e164 };

  const lineId = Number(
    db
      .prepare(
        `INSERT INTO fax_lines (tenant_id, name, mode, did_id, deliver_to, header, status)
         VALUES (?,?,?,?,?,?, 'active')`,
      )
      .run(
        t.id,
        `${t.name} fax`,
        'web',
        did.id,
        // Acme's goes to a person; Sunrise's has nowhere to go, which is the
        // gap the Resources tab is meant to point at.
        t.slug === 'acme' ? `faxes@${t.slug}.demo.com` : '',
        t.name.slice(0, 30),
      ).lastInsertRowid,
  );
  db.prepare(`UPDATE dids SET destination_type = 'fax', destination_id = ? WHERE id = ?`)
    .run(lineId, did.id);
  faxLineCount++;

  const line = db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(lineId);
  for (let i = 0; i < between(3, 6); i++) {
    const ago = between(30, 12 * 24 * 60); // within a fortnight
    receiveSimulated({
      tenantId: t.id,
      line,
      from: pick(FAX_SENDERS),
      pages: between(1, 4),
      receivedAt: new Date(now - ago * 60000).toISOString(),
    });
    faxCount++;
  }
}
console.log(`[seed] created ${faxLineCount} fax line(s) and ${faxCount} received fax(es)`);

// ----------------------------------------------------------------- quotes ---

// Deals in every state, because each one looks different on the screen and
// only two of them are anybody's to act on: a draft still being built, one
// sent and waiting, one that expired while nobody chased it, one declined,
// and one accepted that opened an account.
const QUOTE_DEALS = [
  { reseller: 0, name: 'Meridian Dental Partners', contact: 'Erin Vasquez', status: 'sent',
    seats: 18, plan: 'business', numbers: 20, setup: 45000, days: 21, discount: 0 },
  { reseller: 0, name: 'Halcyon Legal LLP', contact: 'Tom Bright', status: 'draft',
    seats: 6, plan: 'starter', numbers: 6, setup: 0, days: 30, discount: 0 },
  { reseller: 1, name: 'Pinebrook Realty Group', contact: 'Alicia Moss', status: 'accepted',
    seats: 32, plan: 'business', numbers: 34, setup: 90000, days: 14, discount: 10 },
  { reseller: 1, name: 'Castlegate Manufacturing', contact: 'Ray Okonkwo', status: 'sent',
    // Already lapsed: the state somebody has to notice and chase.
    seats: 12, plan: 'business', numbers: 12, setup: 30000, days: -9, discount: 0 },
  { reseller: 2, name: 'Rowan & Fisk Advisory', contact: 'Nina Rowan', status: 'declined',
    seats: 9, plan: 'enterprise', numbers: 10, setup: 25000, days: -30, discount: 5 },
];

const quoteStmt = insert(
  `INSERT INTO quotes (reference, reseller_id, prospect_name, prospect_contact, prospect_email,
                       status, valid_until, term_months, discount_pct, notes, created_by,
                       created_at, sent_at, decided_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
);
const quoteItemStmt = insert(
  `INSERT INTO quote_items (quote_id, kind, plan_id, description, quantity,
                            unit_cents, wholesale_unit_cents, recurring, sort_order)
   VALUES (?,?,?,?,?,?,?,?,?)`,
);

let quoteCount = 0;
QUOTE_DEALS.forEach((deal, i) => {
  const reseller = resellers[deal.reseller];
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(plans[deal.plan]);
  const madeAt = new Date(now - between(3, 40) * 24 * 60 * 60 * 1000);
  const validUntil = new Date(now + deal.days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const stamp = (d) => d.toISOString().replace('T', ' ').slice(0, 19);
  const decided = deal.status === 'accepted' || deal.status === 'declined';

  const id = quoteStmt.run(
    `QUO-${madeAt.getUTCFullYear()}-${String(i + 1).padStart(4, '0')}`,
    reseller.id,
    deal.name,
    deal.contact,
    `${deal.contact.split(' ')[0].toLowerCase()}@${deal.name.split(' ')[0].toLowerCase()}.example`,
    deal.status,
    validUntil,
    12,
    deal.discount,
    '',
    `admin@${reseller.slug}.demo.com`,
    stamp(madeAt),
    deal.status === 'draft' ? null : stamp(madeAt),
    decided ? stamp(new Date(madeAt.getTime() + 5 * 24 * 60 * 60 * 1000)) : null,
  ).lastInsertRowid;

  // Prices copied onto the line, the way the service does it: a quote is a
  // price somebody was given, not a live lookup.
  quoteItemStmt.run(id, 'seat', plan.id, `${plan.name} — per user, per month`,
    deal.seats, plan.monthly_price_cents, plan.wholesale_price_cents, 1, 0);
  quoteItemStmt.run(id, 'number', null, 'Local numbers', deal.numbers, 100, 40, 1, 1);
  if (deal.setup) {
    quoteItemStmt.run(id, 'onetime', null, 'Installation and number porting', 1, deal.setup, 0, 0, 2);
  }
  quoteCount++;
});
console.log(`[seed] created ${quoteCount} quote(s)`);

// ------------------------------------------------------------- queue calls ---

// Overflow destinations, set now that the mailboxes exist. A queue with
// nowhere to send a caller it could not answer just drops them, so every
// seeded queue points somewhere -- which is also what makes the config
// warning on the settings screen mean something when one does not.
const overflowStmt = insert('UPDATE queues SET overflow_type=?, overflow_id=? WHERE id=?');
for (const t of tenants) {
  const box = db
    .prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = ? ORDER BY mailbox LIMIT 1')
    .get(t.id);
  for (const [i, qid] of (t.queueIds ?? []).entries()) {
    // The front line overflows to voicemail; the second queue is deliberately
    // left without one, so the screens have a real gap to complain about.
    if (i === 0 && box) overflowStmt.run('voicemail', box.id, qid);
  }
}

// History, so the service level and the abandon rate are computed from
// something rather than displayed as dashes. Shaped like a real queue day:
// a morning peak, a lunch dip, and abandons that cluster where the waits are
// longest -- which is the correlation the staffing screens exist to show.
const queueCallStmt = insert(
  `INSERT INTO queue_calls (tenant_id, queue_id, uniqueid, caller_num, caller_name, entered_at,
                            outcome, wait_seconds, talk_seconds, extension_id, agent_number, position)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
);

let queueCallCount = 0;
const writeQueueCalls = db.transaction(() => {
  for (const t of tenants) {
    for (const qid of t.queueIds ?? []) {
      const queue = db.prepare('SELECT * FROM queues WHERE id=?').get(qid);
      const agents = db
        .prepare(
          `SELECT m.extension_id, e.number FROM queue_members m
             JOIN extensions e ON e.id = m.extension_id
            WHERE m.queue_id = ? AND m.paused = 0`,
        )
        .all(qid);
      if (!agents.length) continue;

      for (let d = 30; d >= 0; d--) {
        const date = new Date(now - d * 86400000);
        const dow = date.getUTCDay();
        if (dow === 0 || dow === 6) continue; // queues are a working-day thing

        for (let hour = 8; hour < 18; hour++) {
          // Busiest mid-morning and mid-afternoon, quiet over lunch.
          const load = hour === 12 ? 0.35 : hour < 10 || hour > 16 ? 0.6 : 1;
          const volume = Math.round(between(1, 6) * load);

          for (let c = 0; c < volume; c++) {
            const entered = new Date(
              Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, between(0, 59), between(0, 59)),
            );
            // Waits are usually short and occasionally awful, which is what
            // an average alone hides -- hence the long tail.
            const wait = rnd() < 0.75 ? between(0, 25) : between(26, 240);
            // The longer somebody waits the likelier they hang up. Roughly
            // linear past the first half-minute.
            const abandonChance = Math.min(0.85, Math.max(0, (wait - 20) / 260));
            const abandoned = rnd() < abandonChance;
            const timedOut = !abandoned && wait >= queue.max_wait;
            const agent = pick(agents);

            queueCallStmt.run(
              t.id,
              qid,
              `q-${qid}-${d}-${hour}-${c}`,
              `1${pick(areaCodes)}${String(between(2000000, 9999999))}`,
              '',
              entered.toISOString(),
              abandoned ? 'abandoned' : timedOut ? 'timeout' : 'answered',
              wait,
              abandoned || timedOut ? 0 : between(30, 900),
              abandoned || timedOut ? null : agent.extension_id,
              abandoned || timedOut ? '' : agent.number,
              between(1, 9),
            );
            queueCallCount++;
          }
        }
      }
    }
  }
});
writeQueueCalls();

// ---------------------------------------------------------------- invoices ---

const cardStmt = insert(
  `INSERT INTO payment_methods (tenant_id, brand, last4, exp_month, exp_year, holder, is_default)
   VALUES (?,?,?,?,?,?,1)`,
);

const thisMonth = monthStart();
for (const t of tenants) {
  cardStmt.run(
    t.id, pick(['visa', 'mastercard', 'amex']), String(between(1000, 9999)),
    between(1, 12), new Date().getFullYear() + between(1, 4), `${t.name} AP`,
  );

  // Three closed months, then the open current one.
  for (const offset of [-3, -2, -1, 0]) {
    const period = addMonths(thisMonth, offset);
    try {
      const invoice = generateInvoice(t.id, period, { status: offset === 0 ? 'draft' : 'open' });
      // A closed month's invoice went out in that month, not on the day the
      // demo was seeded -- which is what the generator stamps, and which
      // makes anything that asks "issued since when" see four months of
      // invoices all issued this morning.
      if (offset < 0) db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run(period, invoice.id);
      // Older months are always settled. Whether last month is still owed is
      // declared per tenant rather than drawn from the shared PRNG stream --
      // call volume varies with the calendar, which would otherwise shift the
      // stream and silently change which accounts look delinquent.
      if (offset < -1 || (offset === -1 && !t.arrears)) {
        payInvoice(invoice.id, { method: 'card', reference: 'card ****' + between(1000, 9999) });
      } else if (offset === -1) {
        db.prepare(`UPDATE invoices SET status='overdue' WHERE id=?`).run(invoice.id);
      }
    } catch (err) {
      console.warn(`[seed] invoice skipped for ${t.name} ${period}: ${err.message}`);
    }
  }
}

// --------------------------------------------------------------- audit log ---

const auditStmt = insert(
  `INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id, action, entity,
                          entity_id, detail, ip, created_at)
   VALUES (?,?,?,?,?,?,?,?,?,?, datetime('now', ?))`,
);
const SAMPLE_EVENTS = [
  ['tenant.created', 'tenant'], ['extension.created', 'extension'], ['did.updated', 'did'],
  ['invoice.paid', 'invoice'], ['user.created', 'user'], ['extension.secret_rotated', 'extension'],
  ['plan.updated', 'plan'], ['auth.login', 'user'],
];
for (let i = 0; i < 60; i++) {
  const t = pick(tenants);
  const [action, entity] = pick(SAMPLE_EVENTS);
  auditStmt.run(
    null, pick([`admin@${t.slug}.demo.com`, 'super@platform.demo.com', 'admin@northwind.demo.com']),
    pick(['customer_admin', 'super_admin', 'reseller_admin']),
    t.resellerId, t.id, action, entity, String(between(1, 40)), '{}', `203.0.113.${between(2, 250)}`,
    `-${between(1, 720)} hours`,
  );
}

// ------------------------------------------------------------------ report ---

const counts = {
  resellers: db.prepare('SELECT count(*) AS n FROM resellers').get().n,
  tenants: db.prepare('SELECT count(*) AS n FROM tenants').get().n,
  users: db.prepare('SELECT count(*) AS n FROM users').get().n,
  extensions: db.prepare('SELECT count(*) AS n FROM extensions').get().n,
  dids: db.prepare('SELECT count(*) AS n FROM dids').get().n,
  cdrs: db.prepare('SELECT count(*) AS n FROM cdrs').get().n,
  recordings: db.prepare('SELECT count(*) AS n FROM recordings').get().n,
  queues: db.prepare('SELECT count(*) AS n FROM queues').get().n,
  queue_calls: db.prepare('SELECT count(*) AS n FROM queue_calls').get().n,
  mailboxes: db.prepare('SELECT count(*) AS n FROM voicemail_boxes').get().n,
  voicemails: db.prepare('SELECT count(*) AS n FROM voicemail_messages').get().n,
  invoices: db.prepare('SELECT count(*) AS n FROM invoices').get().n,
  quotes: db.prepare('SELECT count(*) AS n FROM quotes').get().n,
};

console.log(`\n[seed] demo data written to ${DB_PATH}`);
console.table(counts);
console.log(`\nSign in with password: ${PASSWORD}\n`);
console.table([
  { role: 'Super admin', email: 'super@platform.demo.com', sees: 'the entire platform' },
  { role: 'Reseller admin', email: 'admin@northwind.demo.com', sees: 'Northwind: 4 customers' },
  { role: 'Reseller admin', email: 'admin@beacon.demo.com', sees: 'Beacon: 3 customers' },
  { role: 'Customer admin', email: 'admin@acme.demo.com', sees: 'Acme Manufacturing only' },
  { role: 'Customer user', email: 'user@acme.demo.com', sees: 'Acme, read-mostly' },
]);

db.close();
