-- =====================================================================
-- Multi-tenant Asterisk platform schema
--
-- Tenancy hierarchy:
--   platform  ->  reseller  ->  tenant (customer account)  ->  users
--
-- Every tenant-owned row carries tenant_id; every reseller-owned row
-- carries reseller_id. The API scopes each query by the caller's role,
-- so isolation is enforced in one place (middleware/scope.js) rather
-- than being re-derived per route.
-- =====================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- resellers
CREATE TABLE IF NOT EXISTS resellers (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT    NOT NULL,
  slug                  TEXT    NOT NULL UNIQUE,
  brand_name            TEXT    NOT NULL DEFAULT '',
  brand_color           TEXT    NOT NULL DEFAULT '#4f46e5',
  support_email         TEXT    NOT NULL DEFAULT '',
  support_phone         TEXT    NOT NULL DEFAULT '',
  -- what the reseller pays the platform, as a discount off list price
  wholesale_discount_pct REAL   NOT NULL DEFAULT 30,
  status                TEXT    NOT NULL DEFAULT 'active',  -- active | suspended
  created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- -------------------------------------------------------------------- plans
-- reseller_id NULL => platform-wide plan, offerable by any reseller.
CREATE TABLE IF NOT EXISTS plans (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id           INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  name                  TEXT    NOT NULL,
  description           TEXT    NOT NULL DEFAULT '',
  monthly_price_cents   INTEGER NOT NULL DEFAULT 0,   -- base platform fee
  extension_price_cents INTEGER NOT NULL DEFAULT 0,   -- per seat / month
  did_price_cents       INTEGER NOT NULL DEFAULT 100, -- per number / month
  included_minutes      INTEGER NOT NULL DEFAULT 0,   -- pooled outbound minutes
  overage_cents_per_min INTEGER NOT NULL DEFAULT 2,
  max_extensions        INTEGER NOT NULL DEFAULT 100,
  status                TEXT    NOT NULL DEFAULT 'active',
  created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------------ tenants
CREATE TABLE IF NOT EXISTS tenants (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id     INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  plan_id         INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  name            TEXT    NOT NULL,
  slug            TEXT    NOT NULL UNIQUE,
  sip_domain      TEXT    NOT NULL DEFAULT '',
  billing_email   TEXT    NOT NULL DEFAULT '',
  phone           TEXT    NOT NULL DEFAULT '',
  address         TEXT    NOT NULL DEFAULT '',
  timezone        TEXT    NOT NULL DEFAULT 'America/New_York',
  status          TEXT    NOT NULL DEFAULT 'active',  -- active | suspended | trial
  max_channels    INTEGER NOT NULL DEFAULT 20,
  balance_cents   INTEGER NOT NULL DEFAULT 0,         -- negative => owes money
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tenants_reseller ON tenants(reseller_id);

-- -------------------------------------------------------------------- users
-- role: super_admin | reseller_admin | customer_admin | customer_user
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT    NOT NULL UNIQUE,
  name          TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL,
  reseller_id   INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  tenant_id     INTEGER REFERENCES tenants(id)   ON DELETE CASCADE,
  status        TEXT    NOT NULL DEFAULT 'active',
  last_login_at TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_users_tenant   ON users(tenant_id);
CREATE INDEX IF NOT EXISTS idx_users_reseller ON users(reseller_id);

-- --------------------------------------------------------------- extensions
CREATE TABLE IF NOT EXISTS extensions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Who this line belongs to. NULL = a shared line (lobby, conference room)
  -- that no single person owns. One user may hold several extensions -- a
  -- desk phone and a softphone are two lines, one person.
  user_id            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  number             TEXT    NOT NULL,
  display_name       TEXT    NOT NULL,
  email              TEXT    NOT NULL DEFAULT '',
  sip_username       TEXT    NOT NULL,
  sip_password       TEXT    NOT NULL,
  transport          TEXT    NOT NULL DEFAULT 'transport-udp',
  codecs             TEXT    NOT NULL DEFAULT 'ulaw,alaw,opus',
  outbound_cid       TEXT    NOT NULL DEFAULT '',
  voicemail_enabled  INTEGER NOT NULL DEFAULT 1,
  voicemail_pin      TEXT    NOT NULL DEFAULT '1234',
  vm_to_email        INTEGER NOT NULL DEFAULT 1,
  call_forward       TEXT    NOT NULL DEFAULT '',
  dnd                INTEGER NOT NULL DEFAULT 0,
  call_recording     TEXT    NOT NULL DEFAULT 'off', -- off | inbound | outbound | all
  max_contacts       INTEGER NOT NULL DEFAULT 2,
  status             TEXT    NOT NULL DEFAULT 'active',
  created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);
CREATE INDEX IF NOT EXISTS idx_ext_tenant ON extensions(tenant_id);
-- idx_ext_user is created in migrate() instead: on a database predating the
-- user_id column, this file runs before the ALTER that adds it.

-- --------------------------------------------------------------------- DIDs
-- A number lives in a reseller's inventory; tenant_id NULL = unassigned.
CREATE TABLE IF NOT EXISTS dids (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id         INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  tenant_id           INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
  e164                TEXT    NOT NULL UNIQUE,
  label               TEXT    NOT NULL DEFAULT '',
  destination_type    TEXT    NOT NULL DEFAULT 'unrouted', -- extension|ivr|ring_group|queue|voicemail|unrouted
  destination_id      INTEGER,
  monthly_price_cents INTEGER NOT NULL DEFAULT 100,
  cnam_enabled        INTEGER NOT NULL DEFAULT 0,
  e911_address        TEXT    NOT NULL DEFAULT '',
  status              TEXT    NOT NULL DEFAULT 'active',
  created_at          TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_dids_tenant   ON dids(tenant_id);
CREATE INDEX IF NOT EXISTS idx_dids_reseller ON dids(reseller_id);

-- ------------------------------------------------------------------- trunks
-- owner_type: platform | reseller
CREATE TABLE IF NOT EXISTS trunks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type    TEXT    NOT NULL DEFAULT 'platform',
  owner_id      INTEGER,
  name          TEXT    NOT NULL,
  provider      TEXT    NOT NULL DEFAULT '',
  host          TEXT    NOT NULL,
  port          INTEGER NOT NULL DEFAULT 5060,
  username      TEXT    NOT NULL DEFAULT '',
  password      TEXT    NOT NULL DEFAULT '',
  transport     TEXT    NOT NULL DEFAULT 'transport-udp',
  max_channels  INTEGER NOT NULL DEFAULT 100,
  registration  INTEGER NOT NULL DEFAULT 1,
  status        TEXT    NOT NULL DEFAULT 'registered', -- registered | offline | disabled
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- -------------------------------------------------------------- ring groups
CREATE TABLE IF NOT EXISTS ring_groups (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  number       TEXT    NOT NULL,
  strategy     TEXT    NOT NULL DEFAULT 'ringall', -- ringall | hunt | memoryhunt
  ring_time    INTEGER NOT NULL DEFAULT 20,
  members      TEXT    NOT NULL DEFAULT '[]',      -- JSON array of extension numbers
  fallback_type TEXT   NOT NULL DEFAULT 'voicemail',
  fallback_id  INTEGER,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------------------- queues
CREATE TABLE IF NOT EXISTS queues (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  number        TEXT    NOT NULL,
  strategy      TEXT    NOT NULL DEFAULT 'leastrecent',
  timeout       INTEGER NOT NULL DEFAULT 30,
  wrapup_time   INTEGER NOT NULL DEFAULT 10,
  max_wait      INTEGER NOT NULL DEFAULT 300,
  music_class   TEXT    NOT NULL DEFAULT 'default',
  announce_position INTEGER NOT NULL DEFAULT 1,
  members       TEXT    NOT NULL DEFAULT '[]',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- --------------------------------------------------------------------- IVRs
CREATE TABLE IF NOT EXISTS ivrs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  number          TEXT    NOT NULL,
  greeting        TEXT    NOT NULL DEFAULT 'custom/welcome',
  timeout         INTEGER NOT NULL DEFAULT 8,
  invalid_retries INTEGER NOT NULL DEFAULT 3,
  direct_dial     INTEGER NOT NULL DEFAULT 1,
  options         TEXT    NOT NULL DEFAULT '[]', -- JSON [{digit,dest_type,dest_id,label}]
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- --------------------------------------------------------------------- CDRs
CREATE TABLE IF NOT EXISTS cdrs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  uniqueid      TEXT    NOT NULL,
  calldate      TEXT    NOT NULL,
  clid          TEXT    NOT NULL DEFAULT '',
  src           TEXT    NOT NULL,
  dst           TEXT    NOT NULL,
  direction     TEXT    NOT NULL DEFAULT 'outbound', -- inbound | outbound | internal
  channel       TEXT    NOT NULL DEFAULT '',
  disposition   TEXT    NOT NULL DEFAULT 'ANSWERED', -- ANSWERED|NO ANSWER|BUSY|FAILED
  duration      INTEGER NOT NULL DEFAULT 0,
  billsec       INTEGER NOT NULL DEFAULT 0,
  rate_millicents INTEGER NOT NULL DEFAULT 0,  -- per minute, 1/1000 cent
  cost_cents    REAL    NOT NULL DEFAULT 0,
  recording_url TEXT    NOT NULL DEFAULT '',
  billed        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cdr_tenant_date ON cdrs(tenant_id, calldate);

-- --------------------------------------------------------------- rate decks
CREATE TABLE IF NOT EXISTS rate_decks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT    NOT NULL DEFAULT 'platform', -- platform | reseller
  owner_id   INTEGER,
  name       TEXT    NOT NULL,
  currency   TEXT    NOT NULL DEFAULT 'USD',
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rates (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  deck_id         INTEGER NOT NULL REFERENCES rate_decks(id) ON DELETE CASCADE,
  prefix          TEXT    NOT NULL,
  description     TEXT    NOT NULL DEFAULT '',
  millicents_per_min INTEGER NOT NULL DEFAULT 900,
  connect_fee_millicents INTEGER NOT NULL DEFAULT 0,
  increment_sec   INTEGER NOT NULL DEFAULT 6
);
CREATE INDEX IF NOT EXISTS idx_rates_deck_prefix ON rates(deck_id, prefix);

-- ----------------------------------------------------------------- billing
CREATE TABLE IF NOT EXISTS invoices (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reseller_id   INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  number        TEXT    NOT NULL UNIQUE,
  period_start  TEXT    NOT NULL,
  period_end    TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'open', -- draft|open|paid|overdue|void
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents     INTEGER NOT NULL DEFAULT 0,
  total_cents   INTEGER NOT NULL DEFAULT 0,
  issued_at     TEXT    NOT NULL DEFAULT (date('now')),
  due_date      TEXT    NOT NULL,
  paid_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_inv_tenant ON invoices(tenant_id);

CREATE TABLE IF NOT EXISTS invoice_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id   INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL DEFAULT 'recurring', -- recurring|usage|onetime|credit
  description  TEXT    NOT NULL,
  quantity     REAL    NOT NULL DEFAULT 1,
  unit_cents   REAL    NOT NULL DEFAULT 0,
  amount_cents REAL    NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payment_methods (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand        TEXT    NOT NULL DEFAULT 'visa',
  last4        TEXT    NOT NULL,
  exp_month    INTEGER NOT NULL,
  exp_year     INTEGER NOT NULL,
  holder       TEXT    NOT NULL DEFAULT '',
  is_default   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invoice_id   INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  amount_cents INTEGER NOT NULL,
  method       TEXT    NOT NULL DEFAULT 'card',
  reference    TEXT    NOT NULL DEFAULT '',
  status       TEXT    NOT NULL DEFAULT 'succeeded',
  created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- --------------------------------------------------------------- audit log
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER,
  actor_email TEXT NOT NULL DEFAULT '',
  actor_role  TEXT NOT NULL DEFAULT '',
  reseller_id INTEGER,
  tenant_id   INTEGER,
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL DEFAULT '',
  entity_id   TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

-- =====================================================================
-- Asterisk realtime (res_config_odbc) compatibility views.
--
-- Point extconfig.conf at this database and Asterisk reads endpoints,
-- auths and AORs straight out of the portal's tables -- no reload, no
-- flat-file generation. See docs/asterisk-integration.md.
-- =====================================================================
CREATE VIEW IF NOT EXISTS ps_endpoints AS
  SELECT
    t.slug || '-' || e.number       AS id,
    t.slug || '-' || e.number       AS aors,
    t.slug || '-' || e.number       AS auth,
    'tenant-' || e.tenant_id        AS context,
    e.codecs                        AS allow,
    'all'                           AS disallow,
    e.display_name                  AS callerid,
    'yes'                           AS force_rport,
    'yes'                           AS rewrite_contact,
    'yes'                           AS rtp_symmetric,
    e.transport                     AS transport,
    CASE e.call_recording WHEN 'off' THEN 'no' ELSE 'yes' END AS record_calls,
    CASE e.status WHEN 'active' THEN 'yes' ELSE 'no' END      AS enabled
  FROM extensions e JOIN tenants t ON t.id = e.tenant_id;

CREATE VIEW IF NOT EXISTS ps_auths AS
  SELECT
    t.slug || '-' || e.number AS id,
    'userpass'                AS auth_type,
    e.sip_username            AS username,
    e.sip_password            AS password,
    t.sip_domain              AS realm
  FROM extensions e JOIN tenants t ON t.id = e.tenant_id;

CREATE VIEW IF NOT EXISTS ps_aors AS
  SELECT
    t.slug || '-' || e.number AS id,
    e.max_contacts            AS max_contacts,
    60                        AS default_expiration,
    'yes'                     AS remove_existing,
    'yes'                     AS qualify_frequency
  FROM extensions e JOIN tenants t ON t.id = e.tenant_id;
