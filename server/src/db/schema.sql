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

-- ---------------------------------------------------------- reseller plans
-- How a reseller chooses to earn. A reseller picks one of these when they
-- sign up, and it decides what the platform bills them and what they keep.
-- This is the reseller's own commercial agreement -- not something a
-- customer is ever on, and not the same thing as a `plans` row.
--
--   markup       they set retail freely; they keep retail - wholesale
--   discount     they pay list price minus rate%, and keep the difference
--   fixed_margin they keep a flat amount per subscribed user, any plan
--   revshare     they keep rate% of what is actually collected
CREATE TABLE IF NOT EXISTS reseller_plans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  model       TEXT    NOT NULL,  -- markup | discount | fixed_margin | revshare
  description TEXT    NOT NULL DEFAULT '',
  -- percent for discount/revshare, cents per user for fixed_margin,
  -- ignored for markup
  rate        REAL    NOT NULL DEFAULT 0,
  status      TEXT    NOT NULL DEFAULT 'active',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------- resellers
CREATE TABLE IF NOT EXISTS resellers (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT    NOT NULL,
  slug                  TEXT    NOT NULL UNIQUE,
  brand_name            TEXT    NOT NULL DEFAULT '',
  brand_color           TEXT    NOT NULL DEFAULT '#4f46e5',
  support_email         TEXT    NOT NULL DEFAULT '',
  support_phone         TEXT    NOT NULL DEFAULT '',
  -- which earning model they are on
  reseller_plan_id      INTEGER REFERENCES reseller_plans(id) ON DELETE SET NULL,
  -- Fallback for a reseller with no reseller_plan_id yet: treated as a
  -- `discount` agreement at this percentage. Every seeded reseller has a
  -- plan, so this only covers rows predating reseller_plans.
  wholesale_discount_pct REAL   NOT NULL DEFAULT 30,
  status                TEXT    NOT NULL DEFAULT 'active',  -- active | suspended
  created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------- reseller payouts
--
-- What a Co-Op reseller has earned, and what they have been paid.
--
-- Under Co-Op the platform holds the customer's contract, bills them and
-- collects; the reseller sets the price and is paid the difference between
-- what the customer paid and the reseller's buy price. That is money the
-- platform owes somebody, so it is a ledger and not a figure worked out on
-- a dashboard each time it is looked at.
--
-- A line is written when money is collected on an invoice, for the
-- reseller's share of that money, and a line the other way when money goes
-- back (a refund). Lines are only ever added. The total for an invoice is
-- the sum of its lines, which is what lets the same check run any number of
-- times and write nothing the second time.
--
-- The invoice and the account are named on the line as well as pointed at:
-- an account that closes takes its invoices with it, and a statement paid
-- last spring still has to say what it was for.
CREATE TABLE IF NOT EXISTS reseller_statements (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id    INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  number         TEXT    NOT NULL UNIQUE,
  -- The month it was cut in, YYYY-MM.
  period         TEXT    NOT NULL,
  total_cents    INTEGER NOT NULL,
  status         TEXT    NOT NULL DEFAULT 'due',   -- due | paid
  issued_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  due_date       TEXT    NOT NULL,
  paid_at        TEXT,
  -- How it was paid: a transfer's reference, a cheque number. The money
  -- moves outside the portal, and this is the link to where.
  paid_reference TEXT    NOT NULL DEFAULT '',
  paid_by        TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_reseller_statements_reseller ON reseller_statements(reseller_id, id);

CREATE TABLE IF NOT EXISTS reseller_earnings (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id     INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  -- Not foreign keys, on purpose: see above.
  tenant_id       INTEGER,
  invoice_id      INTEGER,
  tenant_name     TEXT    NOT NULL DEFAULT '',
  invoice_number  TEXT    NOT NULL DEFAULT '',
  kind            TEXT    NOT NULL DEFAULT 'margin',  -- margin | reversal
  -- What the line was worked out from, as it stood: the invoice before tax,
  -- what that cost the reseller, the invoice in full and how much of it had
  -- been collected.
  retail_cents    INTEGER NOT NULL DEFAULT 0,
  wholesale_cents INTEGER NOT NULL DEFAULT 0,
  total_cents     INTEGER NOT NULL DEFAULT 0,
  collected_cents INTEGER NOT NULL DEFAULT 0,
  amount_cents    INTEGER NOT NULL,
  -- NULL until a statement takes it: that is what "not yet paid out" is.
  statement_id    INTEGER REFERENCES reseller_statements(id) ON DELETE SET NULL,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reseller_earnings_invoice ON reseller_earnings(invoice_id);
CREATE INDEX IF NOT EXISTS idx_reseller_earnings_open ON reseller_earnings(reseller_id, statement_id);

-- -------------------------------------------------------------------- plans
-- A subscription one *user* holds -- not an account-wide package. It is
-- all-inclusive: the monthly price covers that person, every line they hold
-- and their calling. There is no minute allowance, no overage and no minute
-- cap; minutes are never billed to a customer.
--
-- reseller_id NULL => platform-wide plan, offerable by any reseller.
CREATE TABLE IF NOT EXISTS plans (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id           INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  name                  TEXT    NOT NULL,
  description           TEXT    NOT NULL DEFAULT '',
  -- what the end customer pays for one user, per month
  monthly_price_cents   INTEGER NOT NULL DEFAULT 0,
  -- what the reseller pays the platform for that user
  wholesale_price_cents INTEGER NOT NULL DEFAULT 0,
  -- how many lines one user on this plan may hold (desk phone + softphone...)
  max_extensions        INTEGER NOT NULL DEFAULT 3,
  status                TEXT    NOT NULL DEFAULT 'active',
  created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------------ tenants
CREATE TABLE IF NOT EXISTS tenants (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id     INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  -- The account's *default* plan: what a newly added user is put on. The
  -- subscription that gets billed lives on users.plan_id, one per person.
  plan_id         INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  name            TEXT    NOT NULL,
  slug            TEXT    NOT NULL UNIQUE,
  sip_domain      TEXT    NOT NULL DEFAULT '',
  billing_email   TEXT    NOT NULL DEFAULT '',
  phone           TEXT    NOT NULL DEFAULT '',
  address         TEXT    NOT NULL DEFAULT '',
  timezone        TEXT    NOT NULL DEFAULT 'America/New_York',
  status          TEXT    NOT NULL DEFAULT 'active',  -- active | suspended | trial | cancelled
  -- Kari's Law: dialling 911 must also alert someone on site. Email address
  -- or internal extension that gets told a 911 call was placed, and by whom.
  emergency_notify TEXT   NOT NULL DEFAULT '',
  -- What the account presents on an outbound call when the line placing it
  -- has no number of its own. Stored as E.164 rather than a foreign key so
  -- the dialplan can use it directly -- but it is re-checked against the
  -- account's own numbers every time the config is generated, because a
  -- number that has since been moved to another customer must stop being
  -- presented rather than quietly keep going out.
  default_outbound_cid TEXT NOT NULL DEFAULT '',
  -- Where this account may dial. Off by default, both of them.
  --
  -- International is off because there is no rate deck priced for it: the
  -- United States deck covers the 48 states, Alaska, Hawaii, toll-free and the
  -- US Virgin Islands, and nothing else -- not Canada, not Puerto Rico. Selling
  -- unlimited calling to a destination whose cost you do not know is the
  -- mistake the whole pricing model exists to avoid.
  --
  -- Premium is separate rather than folded into international, because these
  -- are US numbers and turning international on later must not quietly turn
  -- 1-900 on with it. See lib/dial-permissions.js.
  international_enabled INTEGER NOT NULL DEFAULT 0,
  premium_enabled       INTEGER NOT NULL DEFAULT 0,
  -- Loop protection. See ADDED_COLUMNS in db/index.js for why this exists:
  -- routing is a graph the customer draws, nothing stops them drawing a
  -- cycle, and Asterisk has no hop count of its own. 0 disables the cap.
  max_hops        INTEGER NOT NULL DEFAULT 15,
  hop_limit_type  TEXT    NOT NULL DEFAULT '',
  hop_limit_id    INTEGER,
  -- Night mode. `auto` follows business_hours; open/closed is a person
  -- overriding it, and that override lives in Asterisk's database rather than
  -- the dialplan so it takes effect on the next call, not the next sync.
  night_mode      TEXT    NOT NULL DEFAULT 'auto',
  after_hours_type TEXT   NOT NULL DEFAULT '',
  after_hours_id  INTEGER,
  max_channels    INTEGER NOT NULL DEFAULT 20,
  balance_cents   INTEGER NOT NULL DEFAULT 0,         -- negative => owes money
  -- This account's calls may carry protected health information, so the
  -- platform is a Business Associate for it and several ordinary conveniences
  -- become disclosures. Per account and not per platform: a switch will have
  -- one medical practice and forty businesses that are not, and a global
  -- setting would either cripple the forty or protect nobody.
  --
  -- What it changes is in lib/phi.js. Nothing here is a claim of compliance --
  -- see docs/hipaa.md, which is mostly about the parts that are not code.
  phi_mode        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tenants_reseller ON tenants(reseller_id);

-- ----------------------------------------------------------------- sessions
--
-- One row per sign-in, so a session is a thing that exists rather than a
-- signature that has not expired yet.
--
-- A bearer token on its own cannot be ended. Signing out throws the token away
-- on the client and the token goes on being valid for the rest of its twelve
-- hours; an administrator revoking somebody's access waits for the same clock;
-- and "automatic logoff" -- 45 CFR 164.312(a)(2)(iii) -- cannot be implemented
-- at all, because nothing on the server knows when the browser was last
-- touched.
--
-- So the token carries a jti, this is the row it names, and both the idle
-- clock and revocation live here. See lib/sessions.js.
CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT    PRIMARY KEY,          -- the token's jti, 256 random bits
  actor         TEXT    NOT NULL,             -- user | staff, i.e. which table actor_id is in
  actor_id      INTEGER NOT NULL,
  audience      TEXT    NOT NULL DEFAULT 'portal',
  ip            TEXT    NOT NULL DEFAULT '',
  user_agent    TEXT    NOT NULL DEFAULT '',
  -- Whether the second factor has been presented. A session created by the
  -- password alone is good for the enrolment and verification routes and for
  -- nothing else.
  mfa_ok        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  last_seen_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  ended_at      TEXT,
  ended_reason  TEXT    NOT NULL DEFAULT ''   -- signed_out | idle | revoked | password_changed
);
CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions(actor, actor_id, ended_at);

-- ------------------------------------------------------- remembered devices
--
-- "Don't ask me for a code on this browser again."
--
-- A row here converts *password correct* into *second factor satisfied*, for
-- one browser, for a limited time. It is deliberately not a session and not a
-- bearer credential: it is presented alongside the password at sign-in and
-- reaches nothing on its own, so a stolen one is worth exactly one factor --
-- the same amount as a stolen authenticator, and less than a stolen session
-- token.
--
-- The secret is stored hashed, like a password, and the id is a separate
-- lookup handle. Storing the token itself would make this table a list of
-- working credentials, which is the thing that makes "remember me" a bad idea
-- when it is done badly.
CREATE TABLE IF NOT EXISTS trusted_devices (
  id           TEXT    PRIMARY KEY,          -- selector, sent in the clear
  actor        TEXT    NOT NULL,             -- user | staff
  actor_id     INTEGER NOT NULL,
  secret_hash  TEXT    NOT NULL,             -- sha-256 of the half never stored
  label        TEXT    NOT NULL DEFAULT '',
  ip           TEXT    NOT NULL DEFAULT '',
  user_agent   TEXT    NOT NULL DEFAULT '',
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  expires_at   TEXT    NOT NULL,
  revoked_at   TEXT,
  revoked_reason TEXT  NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_trusted_actor ON trusted_devices(actor, actor_id, revoked_at);

-- ---------------------------------------------------- forgotten passwords
--
-- The one live "forgot password" link each account may have.
--
-- The link itself is a set-password token (lib/setup-token.js), which is
-- already single-use and already expires. What that token cannot do on its
-- own is be cancelled by a newer one: it is a signature, and two signatures
-- are both valid until each runs out. So a reset link also carries a random
-- value, only its hash is kept here, and asking again replaces the row --
-- the link in the older email then no longer matches anything.
--
-- One row per account at most, so the table never grows past the number of
-- accounts and needs no clean-up job.
CREATE TABLE IF NOT EXISTS password_resets (
  actor        TEXT    NOT NULL,             -- user | staff, i.e. which table actor_id is in
  actor_id     INTEGER NOT NULL,
  nonce_hash   TEXT    NOT NULL,             -- sha-256 of the value in the link, never the value
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (actor, actor_id)
);

-- ------------------------------------------------------------ the outbox
--
-- Every text this platform has ever asked the carrier to send.
--
-- Written because "the send succeeded" and "the text arrived" are different
-- facts, and only the first one is knowable at the moment of sending. A US
-- long code that is not registered for messaging accepts the API call and
-- delivers nothing; a handset that has blocked the sender does the same. With
-- no row anywhere, both look exactly like a customer who did not check their
-- phone -- and the person investigating has the carrier's console and a guess.
--
-- `status` is therefore two facts in one column, and the order matters:
--
--   queued -> sent      we handed it to Telnyx and it took it
--          -> delivered the handset acknowledged it (webhook)
--          -> failed    the carrier refused it, or gave up (webhook)
--
-- **`body` is not always the message.** A second-factor code written down here
-- would put a live credential in the database and in every backup of it, for
-- the ten minutes it is worth stealing -- so those rows store a description
-- instead and `redacted` says so. A column that is *sometimes* a secret is
-- worse than one that never is.
CREATE TABLE IF NOT EXISTS sms_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Which account this was on behalf of. Null for platform business -- a
  -- second factor for a staff login belongs to nobody's account.
  tenant_id   INTEGER,
  purpose     TEXT    NOT NULL DEFAULT '',   -- voicemail | mfa | ...
  to_number   TEXT    NOT NULL,
  from_number TEXT    NOT NULL DEFAULT '',
  body        TEXT    NOT NULL DEFAULT '',
  redacted    INTEGER NOT NULL DEFAULT 0,
  segments    INTEGER NOT NULL DEFAULT 1,
  provider    TEXT    NOT NULL DEFAULT '',
  provider_id TEXT    NOT NULL DEFAULT '',   -- the carrier's message id
  status      TEXT    NOT NULL DEFAULT 'queued',
  error       TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  sent_at     TEXT,
  settled_at  TEXT                            -- delivered or failed, from the carrier
);
CREATE INDEX IF NOT EXISTS idx_sms_provider_id ON sms_messages(provider_id);
CREATE INDEX IF NOT EXISTS idx_sms_created ON sms_messages(created_at);
CREATE INDEX IF NOT EXISTS idx_sms_tenant ON sms_messages(tenant_id, created_at);

-- ----------------------------------------------------- second-factor codes
--
-- The six digits texted to somebody signing in.
--
-- Stored as a SHA-256 digest and never in the clear, for the same reason the
-- backup codes are: this table is read by anybody who can read the database,
-- and a live code sitting in it is a working second factor. The digest is
-- enough to check one and useless for producing one.
--
-- `attempts` is the field that makes six digits safe. A million combinations
-- is a lot for a person and nothing for a script, so a code that could be
-- guessed at indefinitely inside its ten-minute life is not a factor at all.
-- Five wrong answers and the row is spent, exactly as if it had been used.
CREATE TABLE IF NOT EXISTS mfa_codes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor       TEXT    NOT NULL,               -- user | staff
  actor_id    INTEGER NOT NULL,
  purpose     TEXT    NOT NULL,               -- login | enrol
  code_hash   TEXT    NOT NULL,
  to_number   TEXT    NOT NULL,
  sms_id      INTEGER,                        -- the outbox row, for tracing a code nobody got
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT    NOT NULL,
  consumed_at TEXT,
  spent_reason TEXT   NOT NULL DEFAULT ''     -- used | superseded | too many attempts
);
CREATE INDEX IF NOT EXISTS idx_mfa_codes_actor ON mfa_codes(actor, actor_id, purpose, consumed_at);

-- ------------------------------------------------- outbound ceiling hits
--
-- Every call the outbound ceiling refused.
--
-- Two readers with different needs. A person wants "did this account hit its
-- ceiling, when, and dialling what" -- which is the difference between a
-- ceiling set too low and a compromised extension walking a premium number
-- range. The alerting wants to know when it last emailed about an account, so
-- a fraud burst producing hundreds of refusals a minute produces one message
-- rather than hundreds; an alert that floods is an alert that gets filtered
-- into a folder nobody opens, which is the same silent failure as no alert.
CREATE TABLE IF NOT EXISTS outbound_ceiling_hits (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL,
  ceiling     INTEGER NOT NULL,
  dialled     TEXT    NOT NULL DEFAULT '',
  caller_id   TEXT    NOT NULL DEFAULT '',
  endpoint    TEXT    NOT NULL DEFAULT '',
  at          TEXT    NOT NULL DEFAULT (datetime('now')),
  -- When an email actually went out for this one. Most rows carry nothing:
  -- they were inside the cooldown of an earlier alert.
  alerted_at  TEXT,
  alert_error TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_ceiling_hits ON outbound_ceiling_hits(tenant_id, at);

-- Every 911 call placed from the platform, and what became of the on-site
-- notice Kari's Law requires for it (47 CFR 9.16).
--
-- Written by the portal when the emergency block of the dialplan raises its
-- event -- see services/emergency-notice.js. Before this there was no record
-- in the portal that a 911 call had happened, and whether anybody on site was
-- told was a line in syslog on the switch, if that. The row is the evidence
-- either way: who dialled, from where, who was told, by which path, and what
-- the mail server or the switch said about it.
--
-- `kind` is 911, or 933 for the carrier's read-back test, which goes through
-- the same notice so an administrator can prove it works. `caller_id` is the
-- name the emergency block sent with the call and `location` the registered
-- address it held, both as the switch reported them; `caller_name`,
-- `extension` and `device_label` are the portal's own record of the phone
-- that dialled. No foreign key to the account, like the table above: this is
-- a record of something that happened, and it outlives whatever it names.
CREATE TABLE IF NOT EXISTS emergency_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL,
  kind          TEXT    NOT NULL DEFAULT '911',   -- '911', or '933' for a test
  uniqueid      TEXT    NOT NULL DEFAULT '',      -- the call's id on the switch
  endpoint      TEXT    NOT NULL DEFAULT '',
  device_id     INTEGER,
  device_label  TEXT    NOT NULL DEFAULT '',
  extension     TEXT    NOT NULL DEFAULT '',
  caller_name   TEXT    NOT NULL DEFAULT '',
  caller_id     TEXT    NOT NULL DEFAULT '',
  location      TEXT    NOT NULL DEFAULT '',
  at            TEXT    NOT NULL DEFAULT (datetime('now')),
  -- Who was to be told, how, and what came of it. notify_path is 'email',
  -- 'extension' or 'none'; notify_status is sent, filed, ringing, answered,
  -- unanswered, no_target or failed, with the reason in notify_error.
  notify_target TEXT    NOT NULL DEFAULT '',
  notify_path   TEXT    NOT NULL DEFAULT '',
  notify_status TEXT    NOT NULL DEFAULT '',
  notify_error  TEXT    NOT NULL DEFAULT '',
  -- When the people who run the platform were emailed because the notice
  -- above did not happen. Most rows carry nothing: the notice worked, or an
  -- earlier row inside the cooldown already told them.
  operator_alerted_at  TEXT,
  operator_alert_error TEXT NOT NULL DEFAULT '',
  -- What became of the call itself, which is a different question from the
  -- notice above and used not to be asked. call_outcome is '' when nothing is
  -- known -- every row written before this was recorded, and every call the
  -- switch did not report on -- and 'failed' when the switch said that no
  -- attempt connected it. 'retried' is a call the carrier refused as the
  -- phone is registered, which the switch then offered again as an
  -- unregistered caller: a fault, and not a call known to have failed.
  -- call_status and call_cause are what the attempt reported on ended with
  -- (Asterisk's DIALSTATUS and hangup cause), call_reason the same in plain
  -- words. call_alerted_at is when the people who run the platform were
  -- emailed about it.
  call_outcome     TEXT NOT NULL DEFAULT '',
  call_status      TEXT NOT NULL DEFAULT '',
  call_cause       TEXT NOT NULL DEFAULT '',
  call_reason      TEXT NOT NULL DEFAULT '',
  call_alerted_at  TEXT,
  call_alert_error TEXT NOT NULL DEFAULT '',
  -- The number a dispatcher would ring back for this call, as far as the
  -- portal can know it: for a phone that dialled as registered, the number
  -- the carrier was given with its endpoint; for any other, the number the
  -- call presented. Worked out from the portal's own record when the call is
  -- announced -- the switch does not report it -- and replaced with the plain
  -- number when the call is offered again as an unregistered caller. Empty on
  -- every row written before it was recorded. caller_id above is the NAME the
  -- call carried, whatever it is called.
  callback_number  TEXT NOT NULL DEFAULT '',
  -- A call the portal was not told about as it was placed, found afterwards in
  -- the switch's own records: when it was listed, and when its late notice was
  -- sent. at is still when the call was placed. NULL on every other row. See
  -- services/late-emergency.js.
  recorded_late_at TEXT,
  late_notified_at TEXT,
  -- The same two messages to the people who run the platform, by text to
  -- ALERT_SMS: when it was taken by the carrier, or what stopped it. Beside the
  -- email's columns because each way has its own result.
  operator_texted_at  TEXT,
  operator_text_error TEXT NOT NULL DEFAULT '',
  call_texted_at      TEXT,
  call_text_error     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_emergency_calls ON emergency_calls(tenant_id, at);

-- Mobile numbers texted when 911 is dialled, beside the account's alert email
-- or extension and never instead of it (services/notice-text.js).
CREATE TABLE IF NOT EXISTS emergency_text_recipients (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number     TEXT    NOT NULL,               -- E.164
  name       TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- What became of each of those texts, one row for each number and call. Kept
-- with the call, which outlives the account. sms_id is the outbox row, where
-- the carrier's later word on delivery arrives. status: sending | sent |
-- simulated | failed | skipped, with the reason in error.
CREATE TABLE IF NOT EXISTS emergency_notice_texts (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id   INTEGER NOT NULL REFERENCES emergency_calls(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL,
  number    TEXT    NOT NULL,
  name      TEXT    NOT NULL DEFAULT '',
  status    TEXT    NOT NULL DEFAULT 'sending',
  error     TEXT    NOT NULL DEFAULT '',
  sms_id    INTEGER,
  at        TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_emergency_notice_texts ON emergency_notice_texts(call_id);

-- ------------------------------------------------------------ the cluster
--
-- Which copies of the portal are running, and which one does the work that
-- must only happen once.
--
-- Seven periodic sweeps and the AMI event stream are singleton work. Two
-- nodes running the billing sweep draft two invoices; two on AMI send two
-- fraud alerts for one event. None of that errors -- it just happens. The
-- lease below is what stops it: one conditional UPDATE, atomic here and in
-- Postgres, and the holder is the only node that sweeps.
--
-- See lib/cluster.js, and read the note there about the database itself not
-- being shareable yet.
CREATE TABLE IF NOT EXISTS cluster_nodes (
  id           TEXT    PRIMARY KEY,          -- CLUSTER_NODE_ID, or host-pid-rand
  host         TEXT    NOT NULL DEFAULT '',
  pid          INTEGER NOT NULL DEFAULT 0,
  version      TEXT    NOT NULL DEFAULT '',
  started_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT    NOT NULL DEFAULT (datetime('now')),
  stopped_at   TEXT
);

-- ------------------------------------------------------------ rate limits
--
-- The fixed-window counters, shared so a limit means the same thing however
-- many nodes are answering.
--
-- In memory this counted per process, which is fine on one node and stops
-- being fine the moment there are two: a limit of ten becomes twenty, and it
-- does so silently. Written here only when the cluster is on -- a single node
-- keeps the in-memory version, because paying a database write on every
-- throttled request buys nothing when there is only one counter anyway.
CREATE TABLE IF NOT EXISTS rate_limits (
  key      TEXT PRIMARY KEY,
  count    INTEGER NOT NULL DEFAULT 0,
  reset_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS cluster_leases (
  name        TEXT PRIMARY KEY,              -- 'singleton-work'
  owner       TEXT NOT NULL DEFAULT '',      -- cluster_nodes.id
  acquired_at TEXT,
  renewed_at  TEXT,
  -- The only field that decides anything. A node holds the lease while this
  -- is in the future and it is the owner; everything else is for reading.
  expires_at  TEXT NOT NULL
);

-- -------------------------------------------------------------------- staff
--
-- Who runs the platform: the operator and their resellers. A separate table
-- from `users` rather than a role on it.
--
-- The two populations were one table with a role column, and every screen had
-- to remember which kind it was looking at. They are not the same thing and
-- they do not do the same job: staff sell and provision accounts and never
-- appear in a company's directory, while a user is somebody at a customer who
-- holds a line and answers a phone. Sharing a table meant a reseller admin
-- turned up in customer lists, could be handed an extension, and occupied an
-- email address in a namespace shared with every customer on the platform --
-- so the same person could not be a reseller here and a phone user there.
--
-- Consequence, deliberately accepted: a reseller admin can no longer hold a
-- desk phone on a customer account. An administrator *of a customer* still
-- can -- that is a customer_admin, and they stay in `users`.
--
-- role: super_admin | reseller_admin | reseller_tech, and three of the
-- platform's own who may do part of what a super_admin may:
-- platform_support | platform_billing | platform_readonly. Those are kept as
-- status 'limited' while on, never 'active' -- lib/platform-policy.js says why.
CREATE TABLE IF NOT EXISTS staff (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  email          TEXT    NOT NULL UNIQUE,
  name           TEXT    NOT NULL,
  password_hash  TEXT    NOT NULL,
  role           TEXT    NOT NULL DEFAULT 'reseller_admin',
  -- NULL for the platform operator; a reseller's own staff carry theirs.
  reseller_id    INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  -- Whether a technician may see margin and send quotes. Off by default.
  can_price      INTEGER NOT NULL DEFAULT 0,
  status         TEXT    NOT NULL DEFAULT 'active',
  last_login_at  TEXT,
  -- Where this row came from when the two tables were split, so an audit
  -- entry written before the split can still be traced to a person.
  legacy_user_id INTEGER,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_staff_reseller ON staff(reseller_id);

-- -------------------------------------------------------------------- users
-- People at a customer: customer_admin | customer_user.
--
-- super_admin and reseller_admin used to live here too; they are in `staff`
-- now. The roles are still accepted on this table so a database written
-- before the split can be read, and the migration moves them across.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT    NOT NULL UNIQUE,
  name          TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL,
  reseller_id   INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  tenant_id     INTEGER REFERENCES tenants(id)   ON DELETE CASCADE,
  -- The subscription this person holds. NULL = a login that is not billed:
  -- staff of the reseller or platform, or a customer login with no seat yet.
  plan_id       INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  status        TEXT    NOT NULL DEFAULT 'active',
  last_login_at TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_users_tenant   ON users(tenant_id);
CREATE INDEX IF NOT EXISTS idx_users_reseller ON users(reseller_id);

-- ----------------------------------------------------------- endpoint users
-- An account, listed under a company as somebody who may hold a line there.
--
-- This is the *only* way an account becomes eligible for an extension. It
-- exists because an administrator who needs a phone should not have to hold a
-- second account to get one: their one login is added here, under the company
-- whose phone system they are on, and from that moment a line can be assigned
-- to them. Take the row away and they are an administrator again, with no
-- lines -- the login itself is untouched either way.
--
-- Deliberately not a column on users: a reseller's administrator is not *in*
-- a customer account, they administer several. Membership is the relationship
-- between an account and a company, so it is a row of its own rather than a
-- field that could only ever name one.
--
-- A plain customer login is added here automatically when it is created --
-- that is what a phone account is for -- so for an ordinary user nothing
-- about this is visible.
--
-- The seat is unchanged by any of it: the subscription still lives on
-- users.plan_id and billing still counts logins. This says who may be given a
-- number, not who is paid for.
CREATE TABLE IF NOT EXISTS endpoint_users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  -- What to call them on this company's phone system, when that differs from
  -- the name on the login. Blank means "use the account's name".
  display_name TEXT  NOT NULL DEFAULT '',
  status     TEXT    NOT NULL DEFAULT 'active',   -- active | disabled
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_endpoint_users_tenant ON endpoint_users(tenant_id);
CREATE INDEX IF NOT EXISTS idx_endpoint_users_user   ON endpoint_users(user_id);

-- --------------------------------------------------------------- extensions
CREATE TABLE IF NOT EXISTS extensions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Who this line belongs to. NULL = a shared line (lobby, conference room)
  -- that no single person owns. One user may hold several extensions -- a
  -- desk phone and a softphone are two lines, one person.
  --
  -- Only meaningful when assigned_type = 'user'; see below. A person may only
  -- be named here if they are an endpoint user of this tenant.
  user_id            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- What answers when this number is dialled.
  --
  -- An extension is a number in the tenant's dialplan, and a number can land
  -- on anything the switch can reach -- not only on a person's handsets. A
  -- company that wants 100 to reach the front desk group, 200 to open the
  -- menu and 300 to drop straight into the shared mailbox is describing three
  -- extensions, and before this the only one of them that could exist was a
  -- person with phones.
  --
  --   user       the devices registered on this extension ring (the default,
  --              and what every line was before this column existed)
  --   ring_group assigned_id -> ring_groups.id
  --   queue      assigned_id -> queues.id
  --   ivr        assigned_id -> ivrs.id
  --   voicemail  assigned_id -> voicemail_boxes.id -- straight to the mailbox
  --   fax        assigned_id -> fax_lines.id
  --   external   assigned_value holds an E.164 number the call goes out to
  --   unassigned nothing answers yet, and the dialplan says so out loud
  --
  -- 'user' with a NULL user_id is still a shared line: the phones ring, no
  -- one person owns them. 'unassigned' is the different thing -- there is
  -- nowhere for the call to go at all.
  assigned_type      TEXT    NOT NULL DEFAULT 'user',
  assigned_id        INTEGER,
  -- Only used by 'external'. Kept out of assigned_id because it is a dialled
  -- number rather than a row, and putting a phone number in a column that
  -- every other type reads as a foreign key is how a call ends up dialling a
  -- primary key.
  assigned_value     TEXT    NOT NULL DEFAULT '',
  number             TEXT    NOT NULL,
  display_name       TEXT    NOT NULL,
  -- What this line is for, which is not something the system can infer.
  --
  --   user    -- a person, with handsets that ring
  --   virtual -- deliberately has no device: a forward-only number, a
  --              voicemail-only line, a hunt target
  --   fax     -- carries fax, not speech
  --
  -- The distinction that matters is `virtual` versus a user line nobody has
  -- provisioned yet. Both have no device; only one of them is a gap. Without
  -- this the readiness screens cannot tell them apart, and every empty line
  -- looks like an unfinished setup.
  --   user    -- somebody's line, rung by the handsets they hold
  --   virtual -- a number with no handset, on purpose: forwards or takes messages
  --   fax     -- a fax machine on an adapter; carries fax, never speech
  --   paging  -- overhead speakers on an adapter; answers rather than rings
  kind               TEXT    NOT NULL DEFAULT 'user',
  email              TEXT    NOT NULL DEFAULT '',
  -- SIP credentials are not here: they belong to the devices that register
  -- as this extension. See the devices table.
  outbound_cid       TEXT    NOT NULL DEFAULT '',
  voicemail_enabled  INTEGER NOT NULL DEFAULT 1,
  voicemail_pin      TEXT    NOT NULL DEFAULT '1234',
  vm_to_email        INTEGER NOT NULL DEFAULT 1,
  call_forward       TEXT    NOT NULL DEFAULT '',
  dnd                INTEGER NOT NULL DEFAULT 0,
  -- inherit | off | inbound | outbound | all
  --
  -- 'inherit' is the default and means "whatever the account records" -- so
  -- an account switching recording on actually reaches its extensions. 'off'
  -- is the opposite: this line is excluded even when the account records
  -- everything, which is how a legal or HR line stays off the tape.
  call_recording     TEXT    NOT NULL DEFAULT 'inherit',
  status             TEXT    NOT NULL DEFAULT 'active',
  created_at         TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);
CREATE INDEX IF NOT EXISTS idx_ext_tenant ON extensions(tenant_id);
-- idx_ext_user (and idx_users_plan) are created in migrate() instead: on a
-- database predating those columns, this file runs before the ALTER that
-- adds them.

-- ----------------------------------------------------------------- devices
-- A thing that registers: a desk phone, a softphone, a mobile app, an ATA.
--
-- The SIP credential lives here rather than on the extension, because the
-- credential belongs to the thing doing the registering. One person with a
-- desk phone and a laptop has two devices and one number, so losing the
-- laptop means revoking one device -- not changing the password on their
-- line and re-provisioning the handset on their desk as well.
--
-- extension_id is the number the device rings as. Several devices on one
-- extension all ring together, which is what makes a desk phone and a
-- softphone behave like one person. NULL = provisioned but not yet pointed
-- at a line, so it registers and can be configured but takes no calls.
--
-- user_id is who the device belongs to. NULL = a shared handset that no
-- individual is responsible for.
CREATE TABLE IF NOT EXISTS devices (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  extension_id   INTEGER REFERENCES extensions(id) ON DELETE SET NULL,
  label          TEXT    NOT NULL DEFAULT '',      -- "Dana's desk phone"
  kind           TEXT    NOT NULL DEFAULT 'desk_phone', -- desk_phone|softphone|mobile|ata|fax_ata|paging|conference|test_phone
  -- How fax travels on this device, for an ATA with a fax machine on it.
  -- Empty for anything that carries speech.
  --
  --   t38         -- fax is demodulated and carried as T.38 packets. What a
  --                  carrier wants, and what survives a lossy path.
  --   passthrough -- the fax tones ride inside the audio as G.711. Works
  --                  only on a clean path with no transcoding, and fails in
  --                  a way that looks like a broken fax machine.
  fax_mode       TEXT    NOT NULL DEFAULT '',
  vendor         TEXT    NOT NULL DEFAULT '',
  model          TEXT    NOT NULL DEFAULT '',
  -- Which phone_models row builds this handset's config file. NULL means
  -- nobody has said what it is, and vendor/model above stay as free text --
  -- they describe the hardware, this decides what can be generated for it.
  phone_model_id INTEGER REFERENCES phone_models(id) ON DELETE SET NULL,
  mac_address    TEXT    NOT NULL DEFAULT '',      -- for zero-touch provisioning
  sip_username   TEXT    NOT NULL UNIQUE,
  sip_password   TEXT    NOT NULL,
  transport      TEXT    NOT NULL DEFAULT 'transport-udp',
  -- Order is the setting: PJSIP answers with the first entry both ends have,
  -- so opus at the end of this list is opus that never gets used. G.711 stays
  -- last so nothing can fail to negotiate. Fax adapters and paging amplifiers
  -- are written 'ulaw,alaw' where they are created and must stay there.
  codecs         TEXT    NOT NULL DEFAULT 'opus,ulaw,alaw',
  max_contacts   INTEGER NOT NULL DEFAULT 1,
  -- active | disabled | emergency_only: still on the switch, and able to dial
  -- 911, 933, 988 and 711 and nothing else (lib/emergency-only.js).
  status         TEXT    NOT NULL DEFAULT 'active',
  -- Who switched it off, while it is off: 'signed_out' (the person, on the
  -- app; signing in brings it back) or 'admin' (somebody on the Devices page;
  -- signing in is refused until they switch it back on), or 'login_off' and
  -- 'line_off' (the person or the line it was on was switched off, and
  -- switching that back on brings it back: lib/leaver.js). Empty on a device
  -- that is on, and on one switched off before this was recorded -- which
  -- signing in still brings back, as it always did.
  disabled_by    TEXT    NOT NULL DEFAULT '',
  -- For an app install: the session its app is signed in by, the `sessions`
  -- row the app's token names. When that session ends other than by signing
  -- out -- ended by somebody, run out, idle -- the install is signed out with
  -- it, as /mobile/logout would have (lib/sessions.js, signOutInstallsOf in
  -- lib/mobile.js). Empty on every other device, on an install that is signed
  -- out, and on one signed in before this was recorded until its app next
  -- names it. Also in ADDED_COLUMNS, for databases made before it existed.
  session_id     TEXT    NOT NULL DEFAULT '',
  -- No longer read. It made an app ring instead of the desk phone beside it,
  -- or not at all; every device on a line now rings, and an app's own Do Not
  -- Disturb (dnd, below) is what silences it. Kept so an older app that still
  -- sets it does no harm.
  call_controller INTEGER NOT NULL DEFAULT 0,
  -- Do Not Disturb for this device alone, set from the mobile app: on, the
  -- line does not ring or wake this app and every other phone on the line
  -- still rings. Not the line's own extensions.dnd, which sends every call to
  -- the mailbox. Read by ringable() in lib/ring-set.js and the
  -- ast_queue_members view below.
  dnd INTEGER NOT NULL DEFAULT 0,
  last_seen_at   TEXT,
  -- Where the device has been seen from, for the SIP jail's exemption of our
  -- own phones (lib/known-addresses.js): the registered contact's address,
  -- and the address the app last reached the portal from. Also in
  -- ADDED_COLUMNS, for databases made before they existed.
  contact_ip     TEXT    NOT NULL DEFAULT '',
  app_seen_ip    TEXT    NOT NULL DEFAULT '',
  -- For a test phone (kind test_phone, services/test-phones.js): which phone it
  -- is standing in for, from data/virtual-phones.js, and when it is taken away
  -- again. Empty on everything else.
  virtual_phone  TEXT    NOT NULL DEFAULT '',
  virtual_until  TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
-- ------------------------------------------------------ the keys on a phone
-- What each programmable key on a handset does.
--
-- A desk phone has eight to sixteen of these beside the screen, and on every
-- system anybody has used they are how a receptionist works: a lamp per
-- colleague, lit when that person is on a call, pressed to call them or to
-- answer a call ringing at their desk.
--
-- Stored per device rather than per person, because the keys belong to the
-- hardware: the ten buttons a receptionist needs are not the two an engineer
-- wants, and moving a handset to another desk moves its keys with it.
--
-- `position` is the key number on the phone, from 1. Nothing here checks how
-- many keys the model has -- the portal does not know, and a phone ignores a
-- key it does not have -- but the editor says what a typical handset carries.
CREATE TABLE IF NOT EXISTS phone_keys (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  device_id  INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  -- blf        -- watch a colleague's line: lit when busy, flashing when
  --               ringing, pressed to call them or to answer their call.
  -- speed_dial -- dial something. No lamp, because nothing is watched.
  -- park       -- one parking slot, watched the same way as a line.
  kind       TEXT    NOT NULL DEFAULT 'blf',
  -- An extension number for blf, any number for speed_dial, a slot for park.
  value      TEXT    NOT NULL DEFAULT '',
  -- What the phone prints beside the key. Blank takes the name of whatever
  -- the key points at, which is right almost always.
  label      TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  -- One thing per key. Two rows for key 3 is a file whose second entry wins,
  -- silently, and which of the two that is depends on row order.
  UNIQUE (device_id, position)
);
CREATE INDEX IF NOT EXISTS idx_phone_keys_device ON phone_keys(device_id);

CREATE INDEX IF NOT EXISTS idx_devices_tenant ON devices(tenant_id);
CREATE INDEX IF NOT EXISTS idx_devices_user   ON devices(user_id);
CREATE INDEX IF NOT EXISTS idx_devices_ext    ON devices(extension_id);

-- ---------------------------------------------------------------- push tokens
-- Where to knock so a sleeping phone wakes up and takes the call.
--
-- A mobile softphone is not a desk phone with a smaller screen. The operating
-- system suspends it when it is not in front of somebody, which closes the
-- socket it was registered on -- so by the time a call arrives there is no
-- registration to send an INVITE to, and the caller hears it ring out while
-- the phone in somebody's pocket stays dark. The fix is out of band: the
-- switch asks Apple or Google to wake the app, the app registers, and only
-- then is the call dialled.
--
-- One row per app install, keyed to the device row that install registers as.
-- Not per person: somebody with a phone and a tablet has two installs, two
-- credentials and two things to wake, exactly as a desk phone and a softphone
-- on the same line are two devices.
--
-- The token is encrypted (see lib/secrets.js). It is a credential in the only
-- sense that matters here -- anyone holding it can make that handset ring, and
-- push payloads are how a call is announced -- so it is not left in clear in a
-- database dump. It cannot be hashed, because it has to be presented to Apple
-- or Google on every call.
CREATE TABLE IF NOT EXISTS push_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  -- The install this token belongs to. CASCADE, because revoking a lost phone
  -- deletes the device, and a token that outlived its credential would keep
  -- ringing a handset that can no longer answer.
  device_id    INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  platform     TEXT    NOT NULL,                    -- ios | android
  token        TEXT    NOT NULL,                    -- encrypted at rest
  -- A fingerprint of the token, so "is this token already registered
  -- somewhere else" can be answered without decrypting every row. The
  -- encryption is randomised per write, so two rows holding the same token
  -- have entirely different ciphertext and cannot be compared directly.
  token_hash   TEXT    NOT NULL,
  -- Which app Apple is being asked to deliver to. APNs requires it on every
  -- request and rejects a mismatch outright.
  bundle_id    TEXT    NOT NULL DEFAULT '',
  -- A VoIP push (PushKit on iOS) rather than an ordinary notification. The
  -- difference matters: only a VoIP push is delivered to a suspended app with
  -- enough priority to register and answer in time.
  voip         INTEGER NOT NULL DEFAULT 1,
  app_version  TEXT    NOT NULL DEFAULT '',
  -- The last call wake sent to this token, and what the handset said it did
  -- with it. The id is the wake's own call_id, which only the handset the
  -- push reached can know -- so a receipt quoting it needs no session, and
  -- the state it describes is one where restoring a session may be exactly
  -- what failed. See /mobile/wake-receipt.
  last_wake_id          TEXT    NOT NULL DEFAULT '',
  last_wake_at          TEXT,
  last_wake_report      TEXT    NOT NULL DEFAULT '',
  last_wake_reported_at TEXT,
  -- The last time this install tried to send a receipt, whatever became of
  -- it. A refused one still proves the build has the code and can reach the
  -- portal, which a missing receipt on its own cannot say.
  last_receipt_attempt_at    TEXT,
  last_receipt_attempt_error TEXT    NOT NULL DEFAULT '',
  -- When the switch last woke this install for a call and the app never
  -- registered in the wait. The one fact about a phone that missed a call
  -- that needs nothing from the phone: raised by the dialplan when its wait
  -- runs out, see wakeEntry in services/asterisk.js.
  last_wake_missed_at TEXT,
  -- When the app itself last handed this token over -- at launch, when the
  -- system rotates it, or once a day while it is used. updated_at moves on
  -- every failure as well, so it cannot say whether the app is still there;
  -- this can. A token the app has not confirmed for days belongs to a phone
  -- that has not opened the app in days.
  confirmed_at TEXT,
  -- active until the far end tells us otherwise. Apple and Google both report
  -- a token that has been uninstalled or rotated, and a platform that ignores
  -- that keeps paying to push at handsets that are gone.
  status       TEXT    NOT NULL DEFAULT 'active',   -- active | rejected
  last_error   TEXT    NOT NULL DEFAULT '',
  last_push_at TEXT,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
-- One token per install. The app hands over a new one when the OS rotates it,
-- and that replaces the old rather than accumulating.
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_token_device ON push_tokens(device_id);
-- And one install per token: an OS reissues a token to exactly one install, so
-- the same token turning up twice means the first install is gone.
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_token_hash ON push_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_push_token_user ON push_tokens(user_id);

-- -------------------------------------------------------------- phone models
-- A make and model of handset, and the config file it expects.
--
-- Auto-provisioning is one idea implemented differently by every vendor:
-- the phone boots, asks a server for a file named after its own MAC address,
-- and configures itself from what comes back. What differs is only the file
-- name and the syntax inside it -- Yealink wants `<mac>.cfg` holding
-- `account.1.auth_name = ...`, Grandstream wants `cfg<mac>.xml` holding
-- numbered `<P35>` elements, Polycom wants `<mac>-phone.cfg` holding
-- attributes on a `<reg>` element.
--
-- So the model is the unit: one row per make and model, holding the template
-- and the name the phone will ask for. Rendering it for a device is
-- substitution and nothing more.
--
-- reseller_id NULL means the platform's own, offered to everybody. A row with
-- a reseller is that reseller's alone -- they support their own hardware and
-- their template is not something another reseller should inherit, or edit.
CREATE TABLE IF NOT EXISTS phone_models (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id  INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  vendor       TEXT    NOT NULL,                     -- "Yealink"
  model        TEXT    NOT NULL,                     -- "T54W"
  -- What the phone asks the provisioning server for. {mac} is substituted,
  -- and its absence is allowed: some deployments serve one file to a whole
  -- fleet from a directory named per customer.
  file_pattern TEXT    NOT NULL DEFAULT '{mac}.cfg',
  -- Decides the content type and, more importantly, how a substituted value
  -- is escaped. An unescaped `&` in an XML config file makes the phone
  -- discard the whole file, which it reports as nothing at all.
  format       TEXT    NOT NULL DEFAULT 'text',      -- text | xml
  template     TEXT    NOT NULL DEFAULT '',
  -- Anything the person provisioning it has to know: which firmware this was
  -- written against, where the phone's provisioning URL field lives.
  notes        TEXT    NOT NULL DEFAULT '',
  status       TEXT    NOT NULL DEFAULT 'active',    -- active | disabled
  created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
-- One row per make and model per owner. COALESCE because SQLite treats every
-- NULL as distinct in a UNIQUE index, which would allow any number of
-- platform-wide duplicates of the same handset.
CREATE UNIQUE INDEX IF NOT EXISTS idx_phone_model_unique
  ON phone_models(COALESCE(reseller_id, 0), vendor, model);

-- Which starter templates this install has ever been offered.
--
-- The starters used to be loaded only into a database that had none at all,
-- which got the two rules that matter half right. Deleting one is a decision
-- and an upgrade must not put it back -- that part worked. But it also meant a
-- starter added in a later release reached nobody: every install that had ever
-- run had templates, so the load was skipped forever, and a new handset's
-- template shipped in the source and existed on no running system.
--
-- One row per starter, written the first time it is offered whether or not the
-- row is actually inserted. So a template arrives exactly once, and what
-- happens to it afterwards -- edited, disabled, deleted -- is the operator's.
CREATE TABLE IF NOT EXISTS phone_model_starters (
  -- 'Yealink|T58W / T58W Pro'. Vendor and model, which is what identifies a
  -- starter; the phone_models id would not survive a delete and re-add.
  key        TEXT PRIMARY KEY,
  offered_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------- redirect accounts
-- The credentials for a vendor's redirection service, which is the only way
-- to provision a phone you will never physically touch, at a site whose
-- network you do not control.
--
-- Every phone vendor bakes into its firmware the address of a service it
-- phones home to on first boot -- Yealink's RPS, Grandstream's GDMS, Poly's
-- ZTP. That service answers with one line: the provisioning URL to fetch
-- from. Registering a MAC there ahead of time, pointing it at this portal, is
-- what makes a phone shipped in a box configure itself when the customer plugs
-- it in on the other side of the country.
--
-- So this holds the account that lets the portal do that registration. The
-- secret is encrypted (see lib/secrets.js): it is a credential the portal
-- presents to the vendor, not one it verifies, so it cannot be hashed.
--
-- reseller_id NULL is the platform's own account, used for any device whose
-- reseller has not set up one of their own -- the platform operator ships the
-- hardware on a fresh install. A reseller's row is theirs, for the Yealink
-- account they registered their own stock under.
CREATE TABLE IF NOT EXISTS redirect_accounts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id    INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  vendor         TEXT    NOT NULL DEFAULT 'yealink',   -- yealink | grandstream | ...
  -- The API credential pair issued in the vendor's management console. The id
  -- travels in a header on every request; the secret only ever signs one and
  -- is never sent.
  access_key_id  TEXT    NOT NULL DEFAULT '',
  access_key     TEXT    NOT NULL DEFAULT '',          -- encrypted
  -- The API base, because the vendor runs regional clouds and a key issued in
  -- one is refused in another. Blank means "use the driver's default".
  base_url       TEXT    NOT NULL DEFAULT '',
  -- What two makers ask for beyond that pair. Poly: the company ID it gives
  -- with the API account. Grandstream: the GDMS user name, and what its API
  -- takes in place of that user's password (encrypted).
  login_name     TEXT    NOT NULL DEFAULT '',
  login_secret   TEXT    NOT NULL DEFAULT '',          -- encrypted
  -- What the last Test connection found, so the screen can say whether these
  -- credentials actually work rather than only that they are filled in.
  status         TEXT    NOT NULL DEFAULT 'unchecked', -- unchecked | ok | error
  last_error     TEXT    NOT NULL DEFAULT '',
  last_tested_at TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
-- One account per vendor per owner.
CREATE UNIQUE INDEX IF NOT EXISTS idx_redirect_account_unique
  ON redirect_accounts(COALESCE(reseller_id, 0), vendor);

-- MACs the vendor's cloud should stop pointing at us, kept until it agrees.
--
-- A handset that is deleted here, or whose MAC is corrected, has to be
-- unregistered at the vendor -- otherwise their cloud goes on redirecting a
-- phone we no longer control to this account's URL. The obvious place to do
-- that is in the delete itself, and it half works: the call is made, and if the
-- vendor is down or slow it is logged and dropped, because refusing to delete
-- our own row because a supplier said no would be worse.
--
-- Dropped is the problem. The device row is gone, so nothing remembers the MAC,
-- and no retry is possible however long the vendor stays down -- the pointer is
-- stale forever and nothing anywhere says so. So the MAC is written here first
-- and removed only once the vendor has confirmed; the sweep drains what is
-- left.
--
-- Deliberately not a foreign key to devices: the whole point is that it
-- outlives the row.
CREATE TABLE IF NOT EXISTS redirect_orphans (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  vendor     TEXT    NOT NULL,
  mac        TEXT    NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT    NOT NULL DEFAULT '',
  -- When it was last tried and refused. What gives a row that has failed its
  -- turn again: the drain keeps part of each pass for whatever has waited
  -- longest since it was last looked at.
  tried_at   TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
-- One pending forget per MAC. A phone deleted, re-added and deleted again is
-- still one thing to tell the vendor.
CREATE UNIQUE INDEX IF NOT EXISTS idx_redirect_orphan_unique
  ON redirect_orphans(tenant_id, vendor, mac);

-- ------------------------------------------------------- E911 locations
-- Where a *device* physically is, so an emergency call can be dispatched to
-- whoever is using it.
--
-- Per device rather than per person, because that is the thing that has a
-- location at all. Someone with a desk phone at the office and a softphone
-- on their laptop at home is in two places, and one address for both would
-- be wrong for one of them -- which is exactly the case that gets somebody
-- hurt. A number's billing address is no better: it says nothing about where
-- the human holding the handset is sitting.
--
-- Since RAY BAUM'S Act s.506 what has to reach the PSAP is a *dispatchable
-- location*: a validated street address plus enough detail (floor, suite,
-- room) to actually find the caller in the building. Non-fixed devices move,
-- so whoever holds the device may update its record. Every change is written
-- to the audit log, since "who changed this address and when" is the question
-- asked after an incident.
--
-- What reaches the PSAP is caller_name + the address below. caller_name
-- defaults to "Company - Person" so a dispatcher hears the organisation and
-- the individual, and can be overridden where a site trades under another
-- name.
CREATE TABLE IF NOT EXISTS e911_locations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  device_id    INTEGER NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE,
  caller_name  TEXT    NOT NULL DEFAULT '',
  company_name TEXT    NOT NULL DEFAULT '',
  street       TEXT    NOT NULL DEFAULT '',   -- house number and street
  unit         TEXT    NOT NULL DEFAULT '',   -- floor / suite / room: the dispatchable part
  city         TEXT    NOT NULL DEFAULT '',
  state        TEXT    NOT NULL DEFAULT '',
  postal_code  TEXT    NOT NULL DEFAULT '',
  country      TEXT    NOT NULL DEFAULT 'US',
  -- unverified until the carrier's address validation accepts it; pending
  -- while the carrier is still validating (provider_address_id holds the
  -- address it is validating); a rejected address must not be treated as
  -- usable
  status       TEXT    NOT NULL DEFAULT 'unverified', -- unverified|pending|verified|rejected
  -- What a PSAP dials back if the call drops. Must be a real number that
  -- reaches this caller -- an internal extension is no use to a dispatcher.
  callback_number TEXT NOT NULL DEFAULT '',
  -- Who chose callback_number: 'typed' when a person typed it for this phone,
  -- 'rule' when the portal chose it (emergencyCallback in services/e911.js),
  -- and '' on every row written before this was recorded, where nobody can
  -- say. A typed number is kept when the phone is registered again; any other
  -- is chosen afresh.
  callback_source TEXT NOT NULL DEFAULT '',
  -- What the carrier was given with the endpoint it holds now: the number its
  -- 933 recording reads back and a dispatcher rings, and the name it shows.
  -- They are fixed at the carrier when the phone is registered and change
  -- only when it is registered again, so they are kept beside what the portal
  -- would send today and the two can be compared. Empty on a row registered
  -- before they were recorded: there the number is taken to be
  -- callback_number, and the name is not known.
  registered_callback TEXT NOT NULL DEFAULT '',
  registered_name     TEXT NOT NULL DEFAULT '',
  -- Carrier provisioning. An address sitting in this table that the carrier
  -- has never been told about will not reach a PSAP, so the ids it hands
  -- back are what proves the location is actually live.
  provider          TEXT NOT NULL DEFAULT '',
  provider_address_id  TEXT NOT NULL DEFAULT '',
  provider_endpoint_id TEXT NOT NULL DEFAULT '',
  -- Travel on the INVITE: sip_from_id in From/P-Asserted-Identity, and
  -- sip_geolocation_id in the Geolocation header.
  sip_from_id        TEXT NOT NULL DEFAULT '',
  sip_geolocation_id TEXT NOT NULL DEFAULT '',
  provider_error     TEXT NOT NULL DEFAULT '',
  provisioned_at     TEXT,
  notes        TEXT    NOT NULL DEFAULT '',
  verified_at  TEXT,
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_e911_tenant ON e911_locations(tenant_id);

-- 911 registrations of deleted devices that are still at the carrier.
--
-- Deleting a device takes its e911_locations row with it (ON DELETE CASCADE),
-- and that row held the only record of the address and the endpoint the
-- carrier keeps -- and bills for -- until somebody removes them. So before a
-- device goes, its carrier ids are written here; the carrier is then asked to
-- remove them, and the row is deleted once it has. One the carrier could not
-- be reached about, or refused, stays here, on the account's Emergency page,
-- with a button to try again (services/e911-leftovers.js).
--
-- tenant_id is not a foreign key on purpose: the account going does not take
-- the carrier's copy with it either.
CREATE TABLE IF NOT EXISTS e911_carrier_leftovers (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id            INTEGER,
  device_id            INTEGER,              -- the device that was deleted
  device_label         TEXT NOT NULL DEFAULT '',
  address              TEXT NOT NULL DEFAULT '',
  provider             TEXT NOT NULL DEFAULT '',
  provider_endpoint_id TEXT NOT NULL DEFAULT '',
  provider_address_id  TEXT NOT NULL DEFAULT '',
  reason               TEXT NOT NULL DEFAULT '',   -- what deleted the device, in words
  status               TEXT NOT NULL DEFAULT 'pending', -- pending (not yet asked) | failed
  error                TEXT NOT NULL DEFAULT '',   -- the carrier's words, or why it could not be asked
  attempts             INTEGER NOT NULL DEFAULT 0,
  tried_at             TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_e911_leftovers_tenant ON e911_carrier_leftovers(tenant_id);

-- The phones in service whose 911 call would carry no address, since when, and
-- whether anybody has been emailed about each (services/e911-missing.js). A
-- phone leaves the list when it has an address, so losing it again is news
-- again. Nothing about a call is decided from this.
CREATE TABLE IF NOT EXISTS e911_missing (
  device_id  INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  since      TEXT NOT NULL DEFAULT (datetime('now')),
  told_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_e911_missing_tenant ON e911_missing(tenant_id);

-- When each account was last emailed about those, and since when its on-site
-- alert has had nowhere to go.
CREATE TABLE IF NOT EXISTS e911_missing_mail (
  tenant_id      INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  sent_at        TEXT,
  tried_at       TEXT,
  error          TEXT NOT NULL DEFAULT '',
  notice_since   TEXT,
  notice_told_at TEXT
);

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
  -- What the customer pays for this number each month, on the account's
  -- invoice, beside the seats. Set when the number is bought or handed to
  -- the account, shown beside the number on the customer's numbers page,
  -- and quoted to a prospect as a recurring line -- so it has to be billed,
  -- and it is: see numberLines in services/billing.js.
  monthly_price_cents INTEGER NOT NULL DEFAULT 100,
  -- What the reseller pays the platform for it, the way a plan carries a
  -- wholesale price beside its retail one. Reseller earnings on numbers are
  -- worked out from the two, under whichever agreement the reseller is on.
  wholesale_price_cents INTEGER NOT NULL DEFAULT 100,

  -- ---- caller name (CNAM)
  --
  -- In North America the name is *not* sent with the call. The terminating
  -- carrier looks it up in a CNAM/LIDB database keyed by the calling number,
  -- and displays whatever it finds there -- so the only way to change what a
  -- called party sees is to publish the name to that database. Setting
  -- CALLERID(name) on the way out is close to decorative.
  --
  -- Hence the split below. `cnam` is what this account wants published;
  -- `cnam_registered` is what the database is actually serving right now.
  -- They differ for the 24-72 hours a listing takes to propagate, and
  -- collapsing them into one field is how a portal ends up telling somebody
  -- their new name is live when every carrier is still serving the old one.
  cnam_enabled        INTEGER NOT NULL DEFAULT 0,
  cnam                TEXT    NOT NULL DEFAULT '',  -- max 15 chars, upper case
  cnam_registered     TEXT    NOT NULL DEFAULT '',  -- what the database holds
  -- unset | pending | registered | rejected
  cnam_status         TEXT    NOT NULL DEFAULT 'unset',
  cnam_provider       TEXT    NOT NULL DEFAULT '',
  cnam_provider_id    TEXT    NOT NULL DEFAULT '',
  cnam_error          TEXT    NOT NULL DEFAULT '',
  cnam_submitted_at   TEXT,
  cnam_registered_at  TEXT,

  -- No longer read or written. A 911 address belongs to the device that
  -- dialled (e911_locations), never to a number, and nothing ever sent this
  -- one anywhere. Kept so an older database and anything reading `dids.*`
  -- go on working; new rows leave it empty.
  e911_address        TEXT    NOT NULL DEFAULT '',
  status              TEXT    NOT NULL DEFAULT 'active',
  created_at          TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_dids_tenant   ON dids(tenant_id);
CREATE INDEX IF NOT EXISTS idx_dids_reseller ON dids(reseller_id);

-- ------------------------------------------------------------- port orders
-- Bringing numbers in from a losing carrier. One order covers the numbers
-- moving together off a single account with that carrier, because that is
-- the unit the carrier and the FCC both work in: one Letter of Authorisation,
-- one bill copy, one firm order commitment date.
--
-- Statuses follow the industry flow rather than being invented here, so the
-- upstream provider's states map onto them without translation loss:
--
--   draft        being filled in, nothing submitted
--   submitted    sent to the carrier, awaiting their review
--   pending      accepted, working through validation
--   foc          firm order commitment -- carrier has agreed a cutover date
--   completed    numbers now live on this platform
--   rejected     carrier refused; reason recorded, may be corrected and resent
--   cancelled    withdrawn by us
--
-- A number is only usable here once the order completes; until then it still
-- rings on the losing carrier's network.
CREATE TABLE IF NOT EXISTS port_orders (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id       INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  tenant_id         INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
  reference         TEXT    NOT NULL UNIQUE,     -- our own PORT-xxxx handle
  provider          TEXT    NOT NULL DEFAULT 'telnyx',
  -- The provider's own id for this order. Empty until submitted; this is the
  -- handle used to poll status once the integration is live.
  provider_order_id TEXT    NOT NULL DEFAULT '',
  status            TEXT    NOT NULL DEFAULT 'draft',
  -- Who the numbers belong to at the losing carrier. Has to match their
  -- records exactly or the port is rejected, which is why it is captured
  -- separately from the customer account's own details.
  losing_carrier    TEXT    NOT NULL DEFAULT '',
  account_number    TEXT    NOT NULL DEFAULT '',
  account_pin       TEXT    NOT NULL DEFAULT '',
  authorized_name   TEXT    NOT NULL DEFAULT '', -- the person signing the LOA
  business_name     TEXT    NOT NULL DEFAULT '',
  service_street    TEXT    NOT NULL DEFAULT '',
  service_city      TEXT    NOT NULL DEFAULT '',
  service_state     TEXT    NOT NULL DEFAULT '',
  service_postal    TEXT    NOT NULL DEFAULT '',
  requested_date    TEXT,                        -- desired cutover
  foc_date          TEXT,                        -- date the carrier committed to
  completed_at      TEXT,
  -- What the carrier calls the documents it was sent. The files themselves
  -- are in port_documents: the carrier deletes one that is not attached to an
  -- order within half an hour, so they are sent when the order is.
  loa_document_id     TEXT  NOT NULL DEFAULT '',
  invoice_document_id TEXT  NOT NULL DEFAULT '',
  notes             TEXT    NOT NULL DEFAULT '',
  last_error        TEXT    NOT NULL DEFAULT '', -- rejection reason, verbatim
  -- When the carrier was last asked where this order is. A status board
  -- without it shows a number with no idea whether it is from a minute ago
  -- or a fortnight ago, and on a port that difference is the whole question.
  last_checked_at   TEXT,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_port_reseller ON port_orders(reseller_id);
CREATE INDEX IF NOT EXISTS idx_port_tenant   ON port_orders(tenant_id);

-- The numbers on an order. Kept per number rather than as a list on the
-- order, because carriers routinely accept some and reject others.
CREATE TABLE IF NOT EXISTS port_numbers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES port_orders(id) ON DELETE CASCADE,
  e164       TEXT    NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'pending', -- pending|accepted|rejected|ported
  -- Result of the portability check. NULL = never asked; 0 = the carrier says
  -- this one cannot move, which is much better known before an LOA is signed.
  portable   INTEGER,
  portability_note TEXT NOT NULL DEFAULT '',
  -- Set when the number lands and a DID row is created for it.
  did_id     INTEGER REFERENCES dids(id) ON DELETE SET NULL,
  note       TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (order_id, e164)
);
CREATE INDEX IF NOT EXISTS idx_portnum_order ON port_numbers(order_id);

-- The signed LOA and the losing carrier's bill, as they were uploaded. The
-- file is on disk, always encrypted (services/port-documents.js); one row per
-- kind and order, replaced when a better scan is uploaded.
CREATE TABLE IF NOT EXISTS port_documents (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id     INTEGER NOT NULL REFERENCES port_orders(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL,                -- loa | invoice
  filename     TEXT    NOT NULL DEFAULT '',
  content_type TEXT    NOT NULL DEFAULT '',
  path         TEXT    NOT NULL,                -- inside PORTING_DIR
  bytes        INTEGER NOT NULL DEFAULT 0,
  sha256       TEXT    NOT NULL DEFAULT '',
  uploaded_by  TEXT    NOT NULL DEFAULT '',
  uploaded_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  sent_at      TEXT                             -- when the carrier last took it
);
CREATE INDEX IF NOT EXISTS idx_portdoc_order ON port_documents(order_id, kind);

-- Every status transition, ours or the carrier's. A port is a slow
-- conversation with a third party, so "what happened and when" is the whole
-- support story when a customer asks why their number has not moved yet.
CREATE TABLE IF NOT EXISTS port_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES port_orders(id) ON DELETE CASCADE,
  status     TEXT    NOT NULL,
  source     TEXT    NOT NULL DEFAULT 'portal',  -- portal | provider | webhook
  message    TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_portevent_order ON port_events(order_id, created_at);

-- --------------------------------------------------------- port-out requests
-- Numbers leaving us for another carrier.
--
-- Tracked because the FCC expects a losing carrier not to obstruct a port,
-- and because "a customer's number stopped working and nobody knew a port was
-- in flight" is a support disaster. We do not approve these -- the winning
-- carrier and Telnyx do -- but we must know, so the account can be told and
-- billing can stop on the right day.
CREATE TABLE IF NOT EXISTS port_out_requests (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id       INTEGER REFERENCES resellers(id) ON DELETE SET NULL,
  tenant_id         INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
  provider_order_id TEXT    NOT NULL UNIQUE,
  carrier_name      TEXT    NOT NULL DEFAULT '',  -- who is taking them
  status            TEXT    NOT NULL DEFAULT 'pending',
  foc_date          TEXT,
  numbers           TEXT    NOT NULL DEFAULT '[]', -- JSON array of E.164
  subscriber        TEXT    NOT NULL DEFAULT '',
  notes             TEXT    NOT NULL DEFAULT '',
  created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_portout_tenant ON port_out_requests(tenant_id);

-- ------------------------------------------------------------------- trunks
-- owner_type: platform | reseller
CREATE TABLE IF NOT EXISTS trunks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  -- platform | reseller | tenant. A tenant-owned trunk is the customer's own
  -- carrier connection, created with the account: an inbound call on it can
  -- only be theirs, so the switch lands it straight in their context.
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
  -- Whether ring_time is applied at all. 0 rings until somebody answers or
  -- the caller gives up, which is what a small office usually wants and what
  -- a group could not be made to do.
  ring_timeout_enabled INTEGER NOT NULL DEFAULT 1,
  -- Callers allowed to wait when every member is busy. 0 = do not hold.
  max_waiting  INTEGER NOT NULL DEFAULT 0,
  -- Seconds a member is left alone after a call before being rung again.
  wrap_up_seconds INTEGER NOT NULL DEFAULT 0,
  -- Keys a caller may press while the announcement plays, in the same shape
  -- as an IVR's options. Empty means the group is not a menu.
  options      TEXT    NOT NULL DEFAULT '[]',
  -- How long to wait for a key after the announcement, when there are options.
  menu_timeout INTEGER NOT NULL DEFAULT 5,
  members      TEXT    NOT NULL DEFAULT '[]',      -- JSON array of extension numbers
  fallback_type TEXT   NOT NULL DEFAULT 'voicemail',
  fallback_id  INTEGER,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------------ call blocks
-- Callers this account does not want to hear from.
--
-- Five ways to say who, because "block this number" is only ever the first
-- request. A business plagued by one robocaller blocks a number; a business
-- plagued by a dialler blocks the block it dials from; one that never expects
-- an overseas call blocks a country code; one that will not take a call from
-- somebody hiding their number blocks anonymous.
--
--   number     one caller, exactly
--   prefix     everything starting with these digits -- a country code, an
--              area code, an exchange, a dialler's block
--   area_code  the NPA, matched wherever the carrier puts the 1
--   pattern    an Asterisk pattern, for the case the other four cannot say
--   anonymous  no caller ID, or one that says withheld
--
-- The action is per rule rather than per account, because they are not the
-- same decision: a known nuisance gets hung up on, a whole country goes to a
-- recording saying to email instead, and a suspected mistake goes to voicemail
-- so there is something to check.
CREATE TABLE IF NOT EXISTS call_blocks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL,               -- number|prefix|area_code|pattern|anonymous
  value      TEXT    NOT NULL DEFAULT '',    -- empty for anonymous
  -- hangup  drop it without answering -- the caller hears ringing then nothing
  -- busy    engaged tone, which a dialler reads as "try later"
  -- message play something and hang up
  -- voicemail take a message, so a wrongly blocked caller is not lost
  action     TEXT    NOT NULL DEFAULT 'hangup',
  action_id  INTEGER,                        -- mailbox, for voicemail
  prompt     TEXT    NOT NULL DEFAULT '',    -- sound file, for message
  note       TEXT    NOT NULL DEFAULT '',
  -- What it has actually caught. A block list nobody can see the effect of is
  -- one that quietly grows until it is blocking customers.
  hits       INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, kind, value)
);
CREATE INDEX IF NOT EXISTS idx_call_blocks_tenant ON call_blocks(tenant_id);

-- ----------------------------------------------------------- call quality
-- What the audio was actually like, per leg.
--
-- Asterisk knows this and never told anybody: res_rtp_asterisk keeps RTCP
-- statistics for every stream and `CHANNEL(rtpqos,audio,all)` hands them over
-- at hangup. Without something reading that, "the calls are choppy" is a
-- support conversation with no evidence on either side -- and the answer is
-- nearly always a network somebody can fix, if only they knew which one.
--
-- One row per *leg*, not per call, and that distinction is the useful part. A
-- call has two ends and they are on different networks: the trunk to the
-- carrier and the handset on somebody's desk or somebody's home broadband. A
-- single per-call figure averages away the only thing worth knowing, which is
-- which end was bad.
CREATE TABLE IF NOT EXISTS call_quality (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  -- The channel's own id, so this can be joined to the CDR for the same call.
  uniqueid    TEXT    NOT NULL DEFAULT '',
  linkedid    TEXT    NOT NULL DEFAULT '',
  channel     TEXT    NOT NULL DEFAULT '',
  -- The PJSIP endpoint, which is what says *which phone* -- the whole point
  -- of per-leg rows.
  endpoint    TEXT    NOT NULL DEFAULT '',
  direction   TEXT    NOT NULL DEFAULT '',
  -- Jitter in milliseconds, loss as a count and as a fraction, round trip in
  -- milliseconds. Received and transmitted kept apart: a phone with bad
  -- upstream and fine downstream is a different fault from the reverse, and
  -- the caller only hears one of them.
  rx_jitter   REAL,
  tx_jitter   REAL,
  rx_lost     INTEGER,
  tx_lost     INTEGER,
  rx_count    INTEGER,
  tx_count    INTEGER,
  rtt         REAL,
  -- 1.0 to 4.5. From the switch when it reports one, otherwise derived here
  -- from loss, jitter and round trip -- `mos_derived` says which, because a
  -- number somebody might quote at a carrier should not be silently ours.
  mos         REAL,
  mos_derived INTEGER NOT NULL DEFAULT 0,
  -- The paging group, when the leg was a page (direction = 'page'). Page
  -- legs are the one kind kept even when no audio flowed, because a paged
  -- phone that exchanged nothing is the evidence a silent page leaves.
  group_id    INTEGER,
  -- Where the switch was sending this leg's audio when it ended, and where
  -- the leg's SIP came from. A private audio address beside a public SIP one
  -- is a phone behind NAT that never taught the switch the way back.
  rtp_dest    TEXT    NOT NULL DEFAULT '',
  sip_remote  TEXT    NOT NULL DEFAULT '',
  -- 1 when the audio was SRTP, 0 when it was not, NULL when the switch did
  -- not say.
  secure      INTEGER,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_call_quality_tenant ON call_quality(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_call_quality_endpoint ON call_quality(endpoint);
-- The index on group_id is created in migrate(), after the column is added:
-- on an install from before it, this table already exists without the column,
-- and an index here would stop the portal starting.

-- -------------------------------------------------------- account contacts
-- The people behind an account, as distinct from the logins on it.
--
-- A login is somebody who uses the phone system. A contact is somebody the
-- provider deals with, and the two overlap much less than a portal usually
-- assumes: the person who pays the bill has never signed in, the IT company
-- that manages the handsets is not an employee, and the after-hours number for
-- a burst pipe belongs to a facilities manager who does not have an extension.
-- Modelling those as logins means either giving them access they do not need
-- or losing them entirely -- and what actually happens is they get written on
-- a sticky note.
--
-- `authority` is the field that earns this table its keep. When somebody rings
-- support asking to port a number away, cancel the account, or reset an
-- administrator's password, the question is not "are they in the system" but
-- "are they allowed to ask for this". Written down in advance, by the account,
-- it is answerable. Not written down, it is answered by whoever picks up.
CREATE TABLE IF NOT EXISTS account_contacts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  title      TEXT    NOT NULL DEFAULT '',
  email      TEXT    NOT NULL DEFAULT '',
  phone      TEXT    NOT NULL DEFAULT '',
  -- What they are for. JSON array: billing, technical, emergency, legal.
  -- Several, because one person is usually more than one of them and forcing
  -- a choice means the same name entered three times.
  roles      TEXT    NOT NULL DEFAULT '[]',
  -- What support may do on their say-so, in increasing order:
  --   none      recognised, and authorises nothing. For a name on file.
  --   info      may be told how the account is set up and what it costs.
  --   changes   may ask for configuration changes -- add a user, move a
  --             number, change routing.
  --   contract  may ask for anything, including cancelling the account and
  --             porting numbers away. The irreversible ones.
  authority  TEXT    NOT NULL DEFAULT 'info',
  -- The account's own login for this person, when they have one. Optional and
  -- deliberately not the other way round: most contacts have no login, and a
  -- login is not evidence of authority.
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Where support should start. One per account, enforced in the route rather
  -- than by a constraint, because "who is primary" changes by editing somebody
  -- else and a unique index would refuse the first half of that.
  is_primary INTEGER NOT NULL DEFAULT 0,
  notes      TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_account_contacts_tenant ON account_contacts(tenant_id);

-- ------------------------------------------------------------ spam filter
-- What the account does about calls that look like spam.
--
-- Three levels, because they are three different claims and deserve three
-- different answers:
--
--   fraud     STIR/SHAKEN validation failed, which means somebody signed this
--             call and the signature did not check out: a false number, or a
--             genuine caller whose phone company has a certificate fault.
--   spam      a number known to be a nuisance: on the platform's list, on the
--             account's own, or the carrier said so.
--   possible  nothing is provably wrong, but nothing vouches for it either --
--             no attestation, or the weakest one (gateway attestation, which
--             says only that the call entered the network somewhere).
--
-- The label is not optional and is not the action. Every call at every level
-- is labelled on the handset and in the history; what the account chooses is
-- whether it rings anyway, goes to voicemail, or is refused. A filter that
-- silently drops calls is one nobody trusts, and a business that loses a real
-- customer to it will switch the whole thing off.
CREATE TABLE IF NOT EXISTS spam_settings (
  tenant_id       INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  enabled         INTEGER NOT NULL DEFAULT 0,
  -- ring | voicemail | reject
  fraud_action    TEXT    NOT NULL DEFAULT 'ring',
  fraud_action_id INTEGER,
  -- `ring` and not `voicemail`, though voicemail is what most accounts end up
  -- choosing. A default that needs a second decision cannot be a default:
  -- switching the filter on would be refused until somebody picked a mailbox
  -- for a level they had not yet looked at. Choosing voicemail is one click
  -- and is then deliberate.
  spam_action     TEXT    NOT NULL DEFAULT 'ring',
  spam_action_id  INTEGER,
  possible_action TEXT    NOT NULL DEFAULT 'ring',
  possible_action_id INTEGER,
  -- What goes in front of the caller's name on the handset. Configurable
  -- because the display is 16-20 characters on most phones and a long prefix
  -- pushes the number off the screen.
  fraud_label     TEXT    NOT NULL DEFAULT 'FRAUD',
  spam_label      TEXT    NOT NULL DEFAULT 'SPAM',
  possible_label  TEXT    NOT NULL DEFAULT 'MAYBE SPAM',
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Numbers known to be a nuisance.
--
-- tenant_id NULL is the platform's own list, shared by every account -- one
-- reseller's customers reporting a robocaller protects the rest. A row with a
-- tenant is that account's own opinion, which beats the platform's: a debt
-- collector is spam to most people and a supplier to one of them.
CREATE TABLE IF NOT EXISTS spam_numbers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  e164        TEXT    NOT NULL,
  -- spam | fraud | clean. `clean` is how an account says "not for us" about a
  -- number the platform lists -- the exception has to live somewhere, and
  -- deleting the platform row for everybody is not it.
  level       TEXT    NOT NULL DEFAULT 'spam',
  reason      TEXT    NOT NULL DEFAULT '',
  -- Who said so, as an email rather than an id, and with no foreign key.
  -- Platform and reseller logins live in `staff` and customer logins in
  -- `users`, so there is no one table to point at -- audit_log solves the same
  -- problem the same way. An id here would fail outright for every report made
  -- by the platform.
  reported_by TEXT    NOT NULL DEFAULT '',
  hits        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, e164)
);
CREATE INDEX IF NOT EXISTS idx_spam_numbers_e164 ON spam_numbers(e164);

-- ---------------------------------------------------------- business hours
-- When the office is open, one row per weekday.
--
-- A missing row means closed all day, which is the right default for a table
-- somebody has only half filled in: an account that has entered Monday to
-- Friday and nothing else is closed at weekends, not open around the clock.
--
-- Times are local to the account's timezone and stored as they were typed.
-- Asterisk's GotoIfTime takes a timezone of its own, so the conversion happens
-- there rather than here -- storing UTC would be wrong twice a year, and the
-- account that says "we open at nine" means nine where they are.
CREATE TABLE IF NOT EXISTS business_hours (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  weekday    INTEGER NOT NULL,               -- 0 = Sunday .. 6 = Saturday
  open_time  TEXT    NOT NULL DEFAULT '09:00',
  close_time TEXT    NOT NULL DEFAULT '17:00',
  -- Explicitly shut, as distinct from having no row at all. Both are closed;
  -- this one says somebody decided it.
  closed     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, weekday)
);

-- ---------------------------------------------------------------- holidays
-- Days the normal schedule does not apply.
--
-- `on_date` is YYYY-MM-DD for a one-off (Easter, a shutdown week) or MM-DD for
-- one that recurs every year (Christmas). Recurring is stored without a year
-- rather than as a repeat rule, because that is the only recurrence a holiday
-- list actually needs and a rule engine here would be a way to get the
-- fourth Thursday of November wrong.
--
-- The destination is optional and falls back to the account's after-hours
-- one. Worth having, because "closed for Christmas, back on the 2nd" and
-- "closed for the evening" want different greetings and a business that
-- cannot say the first ends up saying neither.
CREATE TABLE IF NOT EXISTS holidays (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  on_date    TEXT    NOT NULL,               -- YYYY-MM-DD or MM-DD
  recurring  INTEGER NOT NULL DEFAULT 0,
  -- Open late / close early rather than shut. A half day is a holiday too.
  closed     INTEGER NOT NULL DEFAULT 1,
  open_time  TEXT    NOT NULL DEFAULT '',
  close_time TEXT    NOT NULL DEFAULT '',
  dest_type  TEXT    NOT NULL DEFAULT '',
  dest_id    INTEGER,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, on_date)
);

-- ----------------------------------------------------------- pickup groups
-- Answering somebody else's ringing phone.
--
-- Two ways, and an office wants both. *8 answers whatever is ringing in your
-- own group -- you hear a phone, you pick it up, you do not need to know
-- whose it is. **<extension> answers that one line specifically, for when you
-- do. Both are PJSIP `named_call_group` / `named_pickup_group` underneath: a
-- line's *call* group is who may answer it, its *pickup* group is what it may
-- answer, and a member of one group here gets both, which is what makes the
-- feature reciprocal the way people expect.
--
-- No number of its own. A pickup group is not somewhere you dial.
CREATE TABLE IF NOT EXISTS pickup_groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  members    TEXT    NOT NULL DEFAULT '[]',   -- JSON array of extension numbers
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);

-- ------------------------------------------------------------- park groups
-- A parking lot: somewhere to put a call down and pick it up elsewhere.
--
-- One res_parking.conf section per row. `parkext` is what you transfer a call
-- to; Asterisk answers with the slot it landed in, and anybody dials that
-- slot to collect it. `slots` is how many calls can be parked at once, so the
-- range is start_slot .. start_slot + slots - 1.
--
-- `timeout` is the part that matters and the part every system gets asked
-- about: a call left parked is a caller sitting in silence, and after this
-- many seconds it goes back to `return_type` -- normally the extension that
-- parked it, which is what `comebacktoorigin` does. Pointing it somewhere
-- definite instead is for the office where the person who parked it has gone
-- home.
CREATE TABLE IF NOT EXISTS park_groups (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  -- What you transfer a call to in order to park it.
  park_ext     TEXT    NOT NULL DEFAULT '70',
  -- The slots calls land in, and are collected from.
  start_slot   INTEGER NOT NULL DEFAULT 71,
  slots        INTEGER NOT NULL DEFAULT 10,
  -- Seconds a call may sit parked before it comes back.
  timeout      INTEGER NOT NULL DEFAULT 120,
  -- origin = back to whoever parked it. Anything else names a destination.
  return_type  TEXT    NOT NULL DEFAULT 'origin',
  return_id    INTEGER,
  -- And when it goes back to whoever parked it and they do not answer.
  -- Asterisk's own answer there is to hang up on the caller; see the note in
  -- db/index.js. 'operator' sends them wherever pressing 0 goes.
  no_answer_type TEXT  NOT NULL DEFAULT 'operator',
  no_answer_id   INTEGER,
  music_class  TEXT    NOT NULL DEFAULT 'default',
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, park_ext)
);

-- Which accounts have been offered a park orbit of their own.
--
-- Every account gets one when it is created, and every account that existed
-- before that was true is given one once. Once is the point: an account that
-- deletes its orbit has decided something -- most often that 71 is somebody's
-- desk -- and a platform that recreates it on the next restart is arguing
-- with its operator. The row is written when the offer is made, whether or
-- not it produced an orbit, so an account whose numbering had no room is not
-- retried every morning either.
CREATE TABLE IF NOT EXISTS park_orbit_starters (
  tenant_id  INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  offered_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ----------------------------------------------------------- paging groups
-- One-way announcement to a set of phones, which answer without being picked
-- up.
--
-- Distinct from the paging *adapter* under Resources: that is one overhead
-- speaker on an ATA, this is a group of desk phones. Both auto-answer by the
-- same mechanism -- an Alert-Info header the handset is configured to obey --
-- and a phone that has not been told to obey it simply rings, which is the
-- usual reason a page reaches nobody.
--
-- duplex turns it into an intercom: off, the paged phones are muted and only
-- the pager is heard, which is what "paging" means. On, everybody can talk,
-- which is a conference and is almost never what somebody wants from a page.
CREATE TABLE IF NOT EXISTS paging_groups (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  number       TEXT    NOT NULL,
  members      TEXT    NOT NULL DEFAULT '[]',   -- JSON array of extension numbers
  duplex       INTEGER NOT NULL DEFAULT 0,
  -- Skip a phone that is already on a call rather than interrupting it.
  skip_busy    INTEGER NOT NULL DEFAULT 1,
  -- Play a tone to the pager before the announcement opens, so they know the
  -- phones have answered and their first word will not be clipped.
  announce     INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, name)
);

-- ------------------------------------------------------------------- queues
-- A call queue, with the option surface app_queue actually has.
--
-- Nearly every column maps to a queues.conf setting of the same meaning, and
-- the ast_queues view at the bottom of this file renames them to what
-- app_queue expects. Keeping our names readable here and doing the
-- translation once, in the view, beats scattering `penaltymemberslimit`
-- through the API and the UI.
CREATE TABLE IF NOT EXISTS queues (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  number        TEXT    NOT NULL,
  description   TEXT    NOT NULL DEFAULT '',

  -- ---- distribution
  -- ringall     every free agent at once
  -- leastrecent the agent idle longest
  -- fewestcalls the agent who has taken fewest
  -- random      any free agent
  -- rrmemory    round robin, remembering where it got to
  -- rrordered   round robin in the configured order
  -- linear      always from the top of the list, in penalty order
  -- wrandom     random, weighted by penalty
  strategy      TEXT    NOT NULL DEFAULT 'leastrecent',
  -- How long one agent's phone rings before moving on.
  timeout       INTEGER NOT NULL DEFAULT 30,
  -- Pause between one agent not answering and trying the next.
  retry         INTEGER NOT NULL DEFAULT 5,
  -- Breathing space after a call before the same agent is offered another.
  wrapup_time   INTEGER NOT NULL DEFAULT 10,
  -- Offer calls to an agent already on one. Off is nearly always right for
  -- phones; on suits agents whose device handles its own call waiting.
  ring_in_use   INTEGER NOT NULL DEFAULT 0,
  -- Hand waiting callers to free agents in parallel rather than one at a
  -- time. Off is app_queue's historical default and surprises people.
  autofill      INTEGER NOT NULL DEFAULT 1,
  -- Pause before the agent's phone actually rings, so they can settle.
  member_delay  INTEGER NOT NULL DEFAULT 0,
  -- Stop descending the penalty ladder once this many agents have been
  -- tried. 0 = no limit.
  penalty_limit INTEGER NOT NULL DEFAULT 0,

  -- ---- what the caller hears
  music_class   TEXT    NOT NULL DEFAULT 'default',
  -- Played to the caller once, on joining.
  join_announce TEXT    NOT NULL DEFAULT '',
  -- no | yes | limit | more
  announce_position TEXT NOT NULL DEFAULT 'yes',
  -- Stop reading positions out past this place in the line. 0 = always.
  announce_position_limit INTEGER NOT NULL DEFAULT 0,
  -- no | yes | once
  announce_hold_time TEXT NOT NULL DEFAULT 'no',
  -- How often position/hold time is repeated, in seconds. 0 = only on entry.
  announce_frequency INTEGER NOT NULL DEFAULT 0,
  min_announce_frequency INTEGER NOT NULL DEFAULT 15,
  -- Rounds spoken hold times, so callers hear "about two minutes".
  announce_round_seconds INTEGER NOT NULL DEFAULT 10,
  -- "Your call is important to us", on a loop.
  periodic_announce TEXT NOT NULL DEFAULT '',
  periodic_announce_frequency INTEGER NOT NULL DEFAULT 0,
  -- Read to the *agent* when the call connects, so they know which queue it
  -- came from before they speak.
  agent_announce TEXT NOT NULL DEFAULT '',
  -- Tells the agent how long the caller has been holding.
  report_hold_time INTEGER NOT NULL DEFAULT 0,

  -- ---- limits and overflow
  -- Longest a caller waits before the queue gives up on them.
  max_wait      INTEGER NOT NULL DEFAULT 300,
  -- Most callers allowed to wait at once. 0 = unlimited.
  max_callers   INTEGER NOT NULL DEFAULT 0,
  -- What happens to a caller arriving when no agent could take the call.
  -- yes | no | strict | loose | unavail
  join_empty    TEXT    NOT NULL DEFAULT 'yes',
  -- Whether a caller already waiting is ejected when the last agent goes.
  leave_when_empty TEXT NOT NULL DEFAULT 'no',
  -- The line the service level is measured against: answered within this
  -- many seconds. Drives the SLA figure on the queue's stats.
  service_level INTEGER NOT NULL DEFAULT 20,
  -- Priority against other queues competing for the same agent.
  weight        INTEGER NOT NULL DEFAULT 0,

  -- Where a caller goes when the queue gives up on them -- timed out, full,
  -- or nobody logged in. Without somewhere to go they are simply hung up on,
  -- which is the worst answer available.
  overflow_type TEXT    NOT NULL DEFAULT 'voicemail', -- voicemail|extension|ring_group|queue|hangup
  overflow_id   INTEGER,

  -- ---- agents
  -- no | yes | all. Pauses an agent who misses a call, so the queue stops
  -- offering to a phone nobody is sitting at.
  autopause     TEXT    NOT NULL DEFAULT 'no',
  autopause_delay INTEGER NOT NULL DEFAULT 0,

  -- Queue calls do not pass through the agent's own extension block, so the
  -- per-extension recording policy never sees them. This is the only place
  -- a queue call can be recorded from.
  record_calls  INTEGER NOT NULL DEFAULT 0,

  status        TEXT    NOT NULL DEFAULT 'active',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- Who answers a queue, and on what terms.
--
-- A row rather than a name in a JSON array, because an agent has state: a
-- penalty that decides when they are reached, and whether they are paused.
-- Both change during a shift, and neither fits in a list of numbers.
CREATE TABLE IF NOT EXISTS queue_members (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id      INTEGER NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  extension_id  INTEGER NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
  -- Lower is reached first. Agents at the same penalty are picked between by
  -- the queue's strategy; the next penalty up is only tried when everybody
  -- below is busy -- which is how an escalation tier is built.
  penalty       INTEGER NOT NULL DEFAULT 0,
  -- Paused agents stay in the queue and are not offered calls: on a break,
  -- in a meeting, or auto-paused for missing one.
  paused        INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT    NOT NULL DEFAULT '',
  paused_at     TEXT,
  -- Position for the strategies that care (linear, rrordered).
  position      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (queue_id, extension_id)
);
CREATE INDEX IF NOT EXISTS idx_qmember_queue ON queue_members(queue_id);

-- One row per call that entered a queue. What makes a queue manageable:
-- how long people waited, how many gave up, and whether the service level
-- was met. Written by the AMI driver from app_queue's own events, and by the
-- simulator so the screens have something true to show.
CREATE TABLE IF NOT EXISTS queue_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  queue_id      INTEGER NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  uniqueid      TEXT    NOT NULL DEFAULT '',
  caller_num    TEXT    NOT NULL DEFAULT '',
  caller_name   TEXT    NOT NULL DEFAULT '',
  entered_at    TEXT    NOT NULL,
  -- answered | abandoned | timeout | full | joinempty | leaveempty, and two
  -- that the reports leave out: waiting (still in the queue) and unknown (the
  -- portal never heard how it ended -- the switch or the connection was down).
  outcome       TEXT    NOT NULL DEFAULT 'answered',
  -- Seconds on hold before it was answered or given up on. The number the
  -- service level is measured against.
  wait_seconds  INTEGER NOT NULL DEFAULT 0,
  talk_seconds  INTEGER NOT NULL DEFAULT 0,
  -- Which agent took it, where one did.
  extension_id  INTEGER REFERENCES extensions(id) ON DELETE SET NULL,
  agent_number  TEXT    NOT NULL DEFAULT '',
  -- Place in the line on arrival, so "we were 9 deep" is answerable.
  position      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_qcall_queue ON queue_calls(queue_id, entered_at);
CREATE INDEX IF NOT EXISTS idx_qcall_tenant ON queue_calls(tenant_id, entered_at);
-- An account's own hold music and recorded prompts, uploaded in the portal
-- and converted to what Asterisk plays. The file is at a path made from the
-- account and the name (services/media.js); nothing stores a path. A queue,
-- a menu or an account setting refers to one as `prompt:<name>` or
-- `moh:<name>`, always resolved within that account.
CREATE TABLE IF NOT EXISTS media_files (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind          TEXT    NOT NULL,               -- prompt | moh
  name          TEXT    NOT NULL,               -- a-z, 0-9 and hyphens
  original_name TEXT    NOT NULL DEFAULT '',
  seconds       REAL    NOT NULL DEFAULT 0,
  bytes         INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, kind, name)
);

-- How a queue event finds the call it is about: the queue and the caller's
-- channel. Written from AMI (services/queue-events.js), which looks the row up
-- before every change so an event seen twice changes nothing twice.
CREATE INDEX IF NOT EXISTS idx_qcall_uniqueid ON queue_calls(queue_id, uniqueid);

-- Every call that reached a ring group, and what became of it.
--
-- The same shape as queue_calls so the two report the same way, but written
-- from a different place: a ring group is a Dial in the dialplan rather than
-- app_queue, so nothing raises events for it on its own. The generated
-- dialplan pushes a hangup handler onto the caller when they reach the group
-- and it raises one UserEvent at hangup with the outcome, whichever way the
-- call ended -- answered, given up on, held and then dropped, or sent through
-- the menu. See renderDialplan and services/ring-groups.js.
CREATE TABLE IF NOT EXISTS ring_group_calls (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ring_group_id  INTEGER NOT NULL REFERENCES ring_groups(id) ON DELETE CASCADE,
  uniqueid       TEXT    NOT NULL DEFAULT '',
  caller_num     TEXT    NOT NULL DEFAULT '',
  caller_name    TEXT    NOT NULL DEFAULT '',
  entered_at     TEXT    NOT NULL,
  -- answered | abandoned | unanswered | busy | full | nobody | menu
  outcome        TEXT    NOT NULL DEFAULT 'answered',
  -- Seconds from reaching the group to being answered or giving up: the
  -- announcement, the ringing and any time on hold, all of it.
  wait_seconds   INTEGER NOT NULL DEFAULT 0,
  talk_seconds   INTEGER NOT NULL DEFAULT 0,
  -- Who took it, where somebody did.
  extension_id   INTEGER REFERENCES extensions(id) ON DELETE SET NULL,
  agent_number   TEXT    NOT NULL DEFAULT '',
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_rgcall_group ON ring_group_calls(ring_group_id, entered_at);
CREATE INDEX IF NOT EXISTS idx_rgcall_tenant ON ring_group_calls(tenant_id, entered_at);

-- Everything that happens inside an IVR menu, one row each: a caller
-- arriving, a key that meant something, an extension dialled straight
-- through, a replay, a key that meant nothing, a silence. Raised by the
-- generated dialplan as a UserEvent and written from AMI -- see
-- services/ivrs.js. What "which keys do callers actually press" is made from.
CREATE TABLE IF NOT EXISTS ivr_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ivr_id      INTEGER NOT NULL REFERENCES ivrs(id) ON DELETE CASCADE,
  uniqueid    TEXT    NOT NULL DEFAULT '',
  -- enter | option | direct | repeat | invalid | timeout
  kind        TEXT    NOT NULL,
  key         TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ivrev_ivr ON ivr_events(ivr_id, created_at);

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
  -- Seconds the switch waits after a key that is also the start of an
  -- extension -- "press 1" beside extension 1001 -- before acting on the
  -- key. Both have to work, and this is what a caller pays for it. Two,
  -- not Asterisk's own five: five seconds of silence after a keypress is
  -- what callers report as a menu that ignores them.
  digit_timeout   INTEGER NOT NULL DEFAULT 2,
  -- A key that plays the menu again, which does not count as a wrong key.
  -- Empty means the menu has none.
  repeat_digit    TEXT    NOT NULL DEFAULT '',
  options         TEXT    NOT NULL DEFAULT '[]', -- JSON [{digit,dest_type,dest_id,label}]
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------- AI receptionists
--
-- A receptionist a caller talks to, rather than a menu they press their way
-- through. The row is not the agent: the speech happens at a provider, and
-- what lives here is everything the platform has to know to hand a call over
-- and to act on what comes back.
--
-- Deliberately the same shape as an IVR -- tenant, dialable number, a list of
-- options, somewhere to send a caller when it does not work out -- because it
-- is the same job. What changes is how the caller says which option they want.
CREATE TABLE IF NOT EXISTS ai_receptionists (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  number          TEXT    NOT NULL,
  -- What it says when it picks up. Text rather than a sound file: the agent
  -- speaks it, so there is nothing to record.
  greeting        TEXT    NOT NULL DEFAULT '',
  -- Who it is and what it knows -- opening hours, how to describe the
  -- company, what it must never promise. The part that decides whether this
  -- sounds like the business or like a robot.
  instructions    TEXT    NOT NULL DEFAULT '',
  voice           TEXT    NOT NULL DEFAULT '',
  language        TEXT    NOT NULL DEFAULT 'en',
  -- The provider's own id for the agent, when the provider hosts it. Empty
  -- means the platform default, which is what a single-agent deployment uses.
  assistant_id    TEXT    NOT NULL DEFAULT '',
  -- A hard ceiling on one conversation. An agent that stops responding must
  -- not hold a call open indefinitely -- it is somebody waiting, a channel
  -- held, and on a metered provider it is money.
  max_seconds     INTEGER NOT NULL DEFAULT 300,
  -- What a caller can ask for, and where each of those goes.
  -- JSON [{intent, label, digit, dest_type, dest_id, dest_value}] -- `intent`
  -- is the name the agent transfers to, `digit` an optional key that reaches
  -- the same place without speaking.
  options         TEXT    NOT NULL DEFAULT '[]',
  -- The agent could not be reached at all: no credentials, provider down,
  -- SIP refused. Empty means hang up, which is the worst possible answer to
  -- an outage -- every caller gets silence and nobody is told.
  fallback_dest   TEXT    NOT NULL DEFAULT '',
  -- The agent answered, talked, and ended without choosing an option.
  unresolved_dest TEXT    NOT NULL DEFAULT '',
  status          TEXT    NOT NULL DEFAULT 'active',
  -- The assistant the *portal* created at the provider for this receptionist.
  -- Deliberately a different column from assistant_id: that one is the
  -- customer's own agent, typed in by hand, and the portal must never write
  -- to it -- it may be shared, and updating it here would rewrite an agent
  -- that answers for somebody else. This one is ours: created on save,
  -- updated on save, deleted with the row.
  managed_assistant_id TEXT NOT NULL DEFAULT '',
  -- Whether the agent at the provider matches this row.
  --   ''       -- never pushed (or nothing to push to)
  --   synced   -- the provider's agent was written from this row
  --   external -- assistant_id is set, so the customer's own agent answers
  --               and the portal keeps its hands off it
  --   skipped  -- no provider/API key configured when this was saved
  --   failed   -- the provider refused; agent_sync_error says why
  agent_sync        TEXT NOT NULL DEFAULT '',
  agent_sync_error  TEXT NOT NULL DEFAULT '',
  agent_synced_at   TEXT,
  -- Where the switch dials to reach the agent, on a provider that gives each
  -- assistant an address of its own (Telnyx: ai@<subdomain>.sip.telnyx.com).
  -- Arranged by the sync from the assistant's telephony application and
  -- recorded here, so the dialplan carries a plain string and a receptionist
  -- with no address fails at save time, in words, not as a dead call.
  agent_sip_uri     TEXT NOT NULL DEFAULT '',
  -- Everything else the agent can be told, in Telnyx's own shape: the model,
  -- how it greets, dynamic variables, voice, transcription and turn-taking,
  -- idle and noise handling, insights, retention, and its extra tools
  -- (webhooks, DTMF, skip turn). JSON, validated on the way in against a
  -- list of what a receptionist may set -- see AGENT_SETTINGS in
  -- services/ai-receptionist.js for what is allowed and why the rest is not.
  agent_settings    TEXT NOT NULL DEFAULT '',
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

-- A call summary emailed on a schedule, set up by an account's administrator.
-- None exists until somebody makes one. `recipients` is a JSON list of user
-- ids; only those still active administrators of the account are mailed.
-- `last_period` names the last period sent (e.g. weekly:2026-12-07), so a
-- period is never sent twice whatever restarts in between.
CREATE TABLE IF NOT EXISTS call_reports (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  frequency       TEXT    NOT NULL DEFAULT 'weekly',  -- daily | weekly | monthly
  recipients      TEXT    NOT NULL DEFAULT '[]',
  enabled         INTEGER NOT NULL DEFAULT 1,
  last_period     TEXT    NOT NULL DEFAULT '',
  last_sent_at    TEXT,
  last_attempt_at TEXT,
  last_error      TEXT    NOT NULL DEFAULT '',
  created_by      TEXT    NOT NULL DEFAULT '',
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_call_reports_tenant ON call_reports(tenant_id);

-- One email per account, per day, per level: threshold | limit about its
-- international and premium calling (services/toll-guard.js), total-threshold |
-- total-limit about every outside call (services/spend-guard.js). The row is the
-- claim, written before the mail goes, so two calls ending together send one.
CREATE TABLE IF NOT EXISTS toll_alerts (
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day        TEXT    NOT NULL,
  level      TEXT    NOT NULL,
  sent_at    TEXT,
  error      TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, day, level)
);

-- ------------------------------------------------------------- voicemail
-- A mailbox. Normally one per extension, but not always: a DID can drop
-- straight into a general mailbox nobody's handset rings on, and a ring
-- group's fallback needs somewhere to land that is not one member's line.
--
-- Asterisk's app_voicemail reads these through the `voicemail` realtime view
-- at the bottom of this file, so the PIN and the email settings here are the
-- ones the switch actually uses -- there is no second copy in voicemail.conf
-- to drift out of step.
CREATE TABLE IF NOT EXISTS voicemail_boxes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- The line this mailbox belongs to. NULL = a general mailbox: a DID that
  -- goes to voicemail out of hours, or a department box.
  extension_id  INTEGER REFERENCES extensions(id) ON DELETE CASCADE,
  -- What the caller dialled to reach it, and what app_voicemail keys on.
  mailbox       TEXT    NOT NULL,
  name          TEXT    NOT NULL DEFAULT '',
  pin           TEXT    NOT NULL DEFAULT '1234',
  email         TEXT    NOT NULL DEFAULT '',
  -- Send the message as an email attachment. Convenient, and it puts a copy
  -- of the audio outside every control this system has -- so it is a choice
  -- rather than a default, and `delete_after_email` decides whether the
  -- mailbox copy then goes.
  attach_audio  INTEGER NOT NULL DEFAULT 1,
  delete_after_email INTEGER NOT NULL DEFAULT 0,
  -- Read back before the message: helps whoever picks it up ring back
  -- without writing the number down.
  say_caller_id INTEGER NOT NULL DEFAULT 1,
  timezone      TEXT    NOT NULL DEFAULT 'America/New_York',
  max_messages  INTEGER NOT NULL DEFAULT 100,
  max_seconds   INTEGER NOT NULL DEFAULT 300,
  -- Greeting recorded by the holder, relative to the voicemail root. Empty
  -- means the standard "the person at extension N is unavailable".
  greeting_path TEXT    NOT NULL DEFAULT '',
  -- A temporary greeting overrides the normal one while it is set -- on
  -- holiday, off sick. Kept separate so turning it off restores the old one
  -- rather than losing it.
  temp_greeting_path TEXT NOT NULL DEFAULT '',
  temp_greeting_until TEXT,
  status        TEXT    NOT NULL DEFAULT 'active',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, mailbox)
);
CREATE INDEX IF NOT EXISTS idx_vmbox_tenant ON voicemail_boxes(tenant_id);

-- The PIN a mailbox had before its owner's login was switched off, kept so
-- that switching the login on again gives it back (lib/leaver.js). `stand_in`
-- is the one nobody knows that took its place: if the mailbox no longer has
-- that, somebody has chosen another meanwhile and it is theirs that stands.
-- Both encrypted, like the PIN they stand beside. In a table of its own, so
-- that nothing which reads out a mailbox can come to read these out with it.
CREATE TABLE IF NOT EXISTS voicemail_pins_held (
  box_id   INTEGER PRIMARY KEY REFERENCES voicemail_boxes(id) ON DELETE CASCADE,
  pin      TEXT NOT NULL,
  stand_in TEXT NOT NULL DEFAULT '',
  held_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per message left. The audio is a file; this is the index, the
-- access control and the retention clock for it -- the same split as
-- recordings, and for the same reasons.
CREATE TABLE IF NOT EXISTS voicemail_messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  box_id        INTEGER NOT NULL REFERENCES voicemail_boxes(id) ON DELETE CASCADE,
  -- Asterisk's own message id within the folder, so a message the switch
  -- writes and one the portal reads are known to be the same message.
  msg_id        TEXT    NOT NULL DEFAULT '',
  folder        TEXT    NOT NULL DEFAULT 'INBOX',  -- INBOX | Old | Urgent | Deleted
  caller_id_num TEXT    NOT NULL DEFAULT '',
  caller_id_name TEXT   NOT NULL DEFAULT '',
  -- Which of our numbers they rang, when the mailbox is reachable on more
  -- than one -- "they called the sales line" is worth knowing.
  called_number TEXT    NOT NULL DEFAULT '',
  duration      INTEGER NOT NULL DEFAULT 0,
  -- Relative to the voicemail root. Never absolute: an absolute path in the
  -- database is a path traversal waiting for somebody to write it there.
  path          TEXT    NOT NULL,
  format        TEXT    NOT NULL DEFAULT 'wav',
  bytes         INTEGER NOT NULL DEFAULT 0,
  sha256        TEXT    NOT NULL DEFAULT '',
  transcript    TEXT    NOT NULL DEFAULT '',
  status        TEXT    NOT NULL DEFAULT 'stored',  -- stored | missing | deleted
  -- Unheard until somebody plays it. This is what drives the message-waiting
  -- lamp on the handset, so it is a stored fact rather than a derived one.
  listened_at   TEXT,
  listened_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  expires_at    TEXT,
  deleted_at    TEXT,
  deleted_by    TEXT    NOT NULL DEFAULT '',
  received_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, path)
);
CREATE INDEX IF NOT EXISTS idx_vmmsg_box     ON voicemail_messages(box_id, received_at);
CREATE INDEX IF NOT EXISTS idx_vmmsg_tenant  ON voicemail_messages(tenant_id, received_at);
CREATE INDEX IF NOT EXISTS idx_vmmsg_expires ON voicemail_messages(expires_at);

-- ------------------------------------------------------- recording settings
-- How one account records calls. One row per tenant; absent means the
-- defaults in services/recording.js, which are the cautious ones.
--
-- `mode` is the account default. An extension's own call_recording overrides
-- it, so a company can record the sales desk and not the rest of the office.
--
-- Consent is the part that is law rather than preference. Federal law
-- (18 U.S.C. s.2511(2)(d)) needs one party to consent, and the recording
-- party counts. Around a dozen states require *every* party to consent, and
-- an interstate call can reach one of them from anywhere -- so the default
-- here is all_party with the announcement on, which is the setting that is
-- lawful in all of them. Turning it down is a decision the account has to
-- make deliberately, and it is audited.
CREATE TABLE IF NOT EXISTS recording_settings (
  tenant_id       INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  mode            TEXT    NOT NULL DEFAULT 'off',  -- off | inbound | outbound | all
  consent_mode    TEXT    NOT NULL DEFAULT 'all_party', -- all_party | one_party
  -- Plays "this call may be recorded" before the call connects.
  announcement    INTEGER NOT NULL DEFAULT 1,
  announcement_sound TEXT NOT NULL DEFAULT 'beep',  -- prompt file, sans extension
  -- Periodic tone for the duration, which some states accept in place of a
  -- spoken notice and which several call centres use as well as one.
  beep            INTEGER NOT NULL DEFAULT 0,
  -- Whether a person on a call may start recording it themselves, part-way
  -- through -- the feature code below on their handset, or the button on the
  -- live calls page. On by default, because the calls it covers are the ones
  -- automatic recording deliberately does not: the one that turned difficult,
  -- the one where somebody started reading out an address.
  --
  -- It never applies to a call already being recorded automatically, and never
  -- to a line whose own policy is an explicit 'off' -- that setting is how an
  -- HR or legal line stays off the tape, and a feature code must not defeat it.
  on_demand       TEXT    NOT NULL DEFAULT 'on',   -- off | on
  -- What to dial. *3 is Asterisk's own default for automixmon; it is per
  -- account here because a dial plan already using *3 for something else is
  -- a real thing and it is the account that knows.
  on_demand_code  TEXT    NOT NULL DEFAULT '*3',
  -- Days a recording is kept before the sweep deletes it. 0 = keep forever,
  -- which is a choice an account can make and not one it falls into.
  retention_days  INTEGER NOT NULL DEFAULT 90,
  -- Whether the reseller and the platform may *listen*. Off by default: the
  -- audio contains this account's own customers, who never agreed to be heard
  -- by their supplier's supplier. Metadata stays visible either way, so
  -- support can still see that a call was recorded.
  allow_provider_playback INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------------- recordings
-- One row per recorded call. The audio itself is a file on disk (or in
-- object storage); this table is the index, the access control and the
-- retention clock for it.
--
-- user_id is who the recording belongs to -- the holder of the extension
-- that was recorded. It is what lets a plain user play their own calls back
-- and not a colleague's.
CREATE TABLE IF NOT EXISTS recordings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cdr_id        INTEGER REFERENCES cdrs(id)      ON DELETE SET NULL,
  extension_id  INTEGER REFERENCES extensions(id) ON DELETE SET NULL,
  user_id       INTEGER REFERENCES users(id)     ON DELETE SET NULL,
  uniqueid      TEXT    NOT NULL DEFAULT '',     -- the call this came from
  direction     TEXT    NOT NULL DEFAULT 'outbound',
  src           TEXT    NOT NULL DEFAULT '',
  dst           TEXT    NOT NULL DEFAULT '',
  extension_number TEXT NOT NULL DEFAULT '',
  started_at    TEXT    NOT NULL,
  duration      INTEGER NOT NULL DEFAULT 0,      -- seconds of audio
  -- Relative to the recordings root. Never absolute: an absolute path in the
  -- database is a path traversal waiting for somebody to write it there.
  path          TEXT    NOT NULL,
  format        TEXT    NOT NULL DEFAULT 'wav',
  bytes         INTEGER NOT NULL DEFAULT 0,
  -- Proves the file is the one that was recorded. A recording offered as
  -- evidence is worth much less if nobody can say it was not edited.
  sha256        TEXT    NOT NULL DEFAULT '',
  -- stored   -- the file is there
  -- archived -- past its retention date and moved to long-term storage
  --             instead of being deleted. Still playable, still restorable,
  --             and charged for -- see recording_settings.archive_enabled.
  -- missing  -- the row is there and the file is not, which is worth showing
  --             rather than hiding behind a broken player
  -- deleted  -- retention or a person removed it; the row stays as the record
  --             that a call was recorded and is now gone
  status        TEXT    NOT NULL DEFAULT 'stored',
  archive_path  TEXT    NOT NULL DEFAULT '',
  archived_at   TEXT,
  -- What the parties actually heard, recorded at the time: an announcement
  -- setting changed next year does not tell you what happened on this call.
  consent       TEXT    NOT NULL DEFAULT 'none', -- announced | beep | announced+beep | none
  -- How the recording came to exist. 'automatic' is the account's standing
  -- policy; 'on_demand' is somebody deciding part-way through a call that this
  -- one should be kept. Worth distinguishing: the second is a deliberate act by
  -- a named person, and it is the one asked about afterwards.
  trigger_type  TEXT    NOT NULL DEFAULT 'automatic', -- automatic | on_demand
  -- Who started it. Empty for an automatic recording (nobody did -- the policy
  -- did), 'handset' for a feature code pressed on a phone, or the email of the
  -- person who pressed the button in the portal.
  started_by    TEXT    NOT NULL DEFAULT '',
  -- Blocks deletion, including by retention. For a call under litigation or
  -- a regulatory hold, where deleting on schedule is itself the problem.
  legal_hold    INTEGER NOT NULL DEFAULT 0,
  hold_reason   TEXT    NOT NULL DEFAULT '',
  expires_at    TEXT,                            -- NULL = kept indefinitely
  deleted_at    TEXT,
  deleted_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  -- One row per file. Makes ingest idempotent: re-reading the spool directory
  -- after a restart updates rather than duplicating.
  UNIQUE (tenant_id, path)
);

-- When a recording was silent, and who made it so: the button on Live calls, or
-- the key on a phone (services/recording-key.js). Kept here and not in memory,
-- so that a second press of the key means "start again" after a restart of the
-- portal too, and so the recording can say afterwards which part is missing.
CREATE TABLE IF NOT EXISTS recording_pauses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- The channel the recording runs on, which can be the other end of the call.
  uniqueid     TEXT    NOT NULL,
  -- The file, as recordings.path has it. Empty where the switch did not say.
  path         TEXT    NOT NULL DEFAULT '',
  paused_at    TEXT    NOT NULL,
  paused_by    TEXT    NOT NULL DEFAULT '',
  resumed_at   TEXT,
  resumed_by   TEXT    NOT NULL DEFAULT '',
  -- When it starts again by itself. Empty: it does not.
  resume_due   TEXT,
  -- When the recording was over. What the place in the file is counted back from.
  ended_at     TEXT,
  -- Over, and nobody was listening when: the place cannot be told.
  end_unheard  INTEGER NOT NULL DEFAULT 0,
  -- Seconds of audio in the finished file.
  file_seconds INTEGER
);
CREATE INDEX IF NOT EXISTS idx_recording_pauses_now ON recording_pauses(uniqueid) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_recording_pauses_file ON recording_pauses(tenant_id, path);

-- ---------------------------------------------------------------- fax lines
--
-- A fax number, with or without a fax machine behind it.
--
-- Two shapes, and they are genuinely different things rather than a setting:
--
--   ata -- a fax machine plugged into an analogue adapter. Real paper comes
--          out. The device carries it, so this row is mostly the fax
--          settings the ATA needs; see devices.fax_mode.
--
--   web -- no hardware at all. The switch answers, receives the fax itself
--          (ReceiveFax) and emails the result. Most "we still have a fax
--          number" requirements are satisfied by this, and it is the one
--          people actually want once they learn it exists.
--
-- Kept out of extensions because a fax line need not be dialable internally:
-- plenty are reached only from the outside, by DID, and inventing an
-- extension number for them would put a number in the dialplan that exists
-- solely to satisfy a foreign key.
CREATE TABLE IF NOT EXISTS fax_lines (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Reachable internally, when somebody wanted that. Usually NULL.
  extension_id  INTEGER REFERENCES extensions(id) ON DELETE SET NULL,
  -- The number the outside world sends to. A fax line with no number can be
  -- configured and cannot receive anything, which the readiness check says.
  did_id        INTEGER REFERENCES dids(id) ON DELETE SET NULL,
  name          TEXT    NOT NULL DEFAULT '',
  mode          TEXT    NOT NULL DEFAULT 'web',   -- web | ata
  -- Where a received fax is delivered. Required for a web fax -- without it
  -- the switch answers, spends a minute receiving, and has nowhere to put
  -- the result.
  deliver_to    TEXT    NOT NULL DEFAULT '',
  -- Who the fax is from, for the line across the top of a page. The switch
  -- gives it to a sending machine when it receives a fax. It is NOT printed on
  -- faxes sent from the portal: Telnyx has no field for it, so the document
  -- itself has to say who sent it and on what number.
  header        TEXT    NOT NULL DEFAULT '',
  status        TEXT    NOT NULL DEFAULT 'active',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fax_tenant ON fax_lines(tenant_id);

-- ------------------------------------------------------------ fax messages
--
-- One row per fax in either direction. The log is the point: a fax is a
-- delivery somebody is waiting on, and "did it go" is the only question
-- anybody asks about one. Without a record the answer is a shrug.
--
-- Both directions live in one table because the questions are the same --
-- when, to whom, how many pages, did it arrive -- and splitting them would
-- mean two screens to answer one question.
CREATE TABLE IF NOT EXISTS fax_messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  fax_line_id   INTEGER REFERENCES fax_lines(id) ON DELETE SET NULL,
  direction     TEXT    NOT NULL,               -- inbound | outbound
  from_number   TEXT    NOT NULL DEFAULT '',
  to_number     TEXT    NOT NULL DEFAULT '',
  pages         INTEGER NOT NULL DEFAULT 0,
  -- queued    -- accepted here, not yet handed to the carrier
  -- sending   -- the carrier has it and is dialling
  -- delivered -- the far machine confirmed receipt
  -- received  -- an inbound fax that arrived
  -- failed    -- it will not be retried; `error` says why
  --
  -- Deliberately not collapsed into a boolean. A fax that is still dialling
  -- and a fax that failed look identical to anyone who only stored "sent",
  -- and the difference is whether to send it again.
  status        TEXT    NOT NULL DEFAULT 'queued',
  error         TEXT    NOT NULL DEFAULT '',
  -- The image, relative to the fax root. Inbound is what the switch received;
  -- outbound is what was submitted, kept so it can be resent without asking
  -- somebody to find the original again.
  path          TEXT    NOT NULL DEFAULT '',
  bytes         INTEGER NOT NULL DEFAULT 0,
  provider      TEXT    NOT NULL DEFAULT '',
  provider_id   TEXT    NOT NULL DEFAULT '',
  -- Who pressed send. Empty for an inbound fax, where nobody here did.
  sent_by       TEXT    NOT NULL DEFAULT '',
  -- Where an inbound fax was emailed, and whether that happened. Separate
  -- from `status`: a fax can arrive perfectly and still not reach the person
  -- waiting for it, and those are different failures with different fixes.
  delivered_to  TEXT    NOT NULL DEFAULT '',
  delivery_status TEXT  NOT NULL DEFAULT '',    -- '' | pending | sent | filed | skipped | failed
  delivery_error  TEXT  NOT NULL DEFAULT '',
  -- Retry state, kept on the row rather than in memory so a restart in the
  -- middle of a backoff neither drops the delivery nor restarts the clock.
  delivery_attempts        INTEGER NOT NULL DEFAULT 0,
  delivery_next_attempt_at TEXT,
  delivered_at             TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  completed_at  TEXT,
  UNIQUE (tenant_id, path)
);
CREATE INDEX IF NOT EXISTS idx_faxmsg_tenant ON fax_messages(tenant_id, created_at);
-- The index over the delivery columns is in migrate(), not here: this file
-- runs before the ALTERs that add them, so an existing database would fail on
-- an index over a column it does not have yet.
CREATE INDEX IF NOT EXISTS idx_faxmsg_line   ON fax_messages(fax_line_id);

CREATE INDEX IF NOT EXISTS idx_rec_tenant_date ON recordings(tenant_id, started_at);
CREATE INDEX IF NOT EXISTS idx_rec_expires     ON recordings(expires_at);
CREATE INDEX IF NOT EXISTS idx_rec_user        ON recordings(user_id);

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

-- Notices from the card processor that have been acted on, by the
-- processor's own id for each. It sends a notice again when it is not sure
-- the first arrived, and a payment must not be recorded twice for it.
CREATE TABLE IF NOT EXISTS processor_events (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- -------------------------------------------------------------- tax rates
--
-- Sales/communications tax by US state, as a rate and a per-line fee.
--
-- Two columns rather than one because telecom is not taxed like a coffee.
-- A percentage covers state sales and communications tax; 911 is levied per
-- *line*, per month, as a flat amount -- so a portal that modelled it as a
-- percentage would under-bill a cheap plan and over-bill an expensive one,
-- and be wrong in opposite directions at the same time.
--
-- This is an estimate and is labelled as one everywhere it is shown. Real
-- communications tax is federal USF plus state USF plus state and local
-- surcharges, varies below state level, and depends on how a service is
-- classified. Anyone billing at scale wires in a tax engine; this table is
-- what makes a quote approximately honest until they do.
CREATE TABLE IF NOT EXISTS tax_rates (
  state         TEXT    PRIMARY KEY,       -- two-letter code
  name          TEXT    NOT NULL,
  -- Applied to the recurring subtotal.
  tax_pct       REAL    NOT NULL DEFAULT 0,
  -- Per seat, per month, on top.
  e911_cents    INTEGER NOT NULL DEFAULT 0,
  note          TEXT    NOT NULL DEFAULT '',
  -- What the percentage is actually a measure of. The seeded table mostly
  -- approximates telecom tax with the general *sales* tax rate, which is the
  -- wrong basis in several states -- New Hampshire has no sales tax and does
  -- tax communications; Florida's CST is roughly double its sales tax. A rate
  -- that cannot say what it is cannot be reviewed.
  basis         TEXT    NOT NULL DEFAULT 'sales-tax proxy',
  -- Null until a person has actually checked this against a current source.
  -- The whole point: a seeded estimate must not be able to pass for a
  -- verified rate simply because it has been sitting in the table a while.
  verified_at   TEXT,
  verified_by   TEXT    NOT NULL DEFAULT '',
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- -------------------------------------------------------------- surcharges
--
-- The itemised version of the tax above, for a state that has been set up
-- properly (tax_rates.itemised = 1; Ohio is the first). One row per charge
-- that goes on a bill as its own line:
--
--   federal  state 'US'. The Federal Universal Service Fund: the FCC's
--            contribution factor, on the share of the bill the FCC treats as
--            interstate (applies_to_pct -- 64.9 for interconnected VoIP).
--   state    a state universal service fund, the state's sales tax, any
--            state fee.
--   county   what the customer's county adds; `jurisdiction` is the county.
--   city     what their city adds, where one does; `jurisdiction` is the city.
--
-- `kind` is percent (of the bill's subtotal) or per_line (cents per seat per
-- month). The per-line 911 fee stays on tax_rates, where it has always been.
--
-- `seed_rate` is what the platform shipped for the row. A row whose rate
-- still equals it has not been edited, and moves when the shipped figure does
-- (a county changes its rate, the FCC sets a new quarter's factor); a row
-- somebody set by hand is theirs and is left alone. Null on a row somebody
-- added.
CREATE TABLE IF NOT EXISTS tax_surcharges (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  code           TEXT    NOT NULL UNIQUE,   -- 'US:fusf', 'OH:sales', 'OH:county:Jefferson'
  state          TEXT    NOT NULL,          -- 'US' for federal, else the state
  level          TEXT    NOT NULL,          -- federal | state | county | city
  jurisdiction   TEXT    NOT NULL DEFAULT '',
  name           TEXT    NOT NULL,          -- as it reads on the invoice
  kind           TEXT    NOT NULL DEFAULT 'percent',  -- percent | per_line
  rate           REAL    NOT NULL DEFAULT 0,          -- percent, or cents per line
  applies_to_pct REAL    NOT NULL DEFAULT 100,
  enabled        INTEGER NOT NULL DEFAULT 1,
  -- 'quarterly' for a rate that is reset every quarter, so the page can say
  -- when a new quarter has begun and nobody has looked.
  review         TEXT    NOT NULL DEFAULT '',
  note           TEXT    NOT NULL DEFAULT '',
  seed_rate      REAL,
  verified_at    TEXT,
  verified_by    TEXT    NOT NULL DEFAULT '',
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_surcharge_place ON tax_surcharges(state, level, jurisdiction);

-- What each invoice was charged, line by line, as it was charged. Kept with
-- the invoice because the rates move: this is what is owed to each
-- jurisdiction for that bill, whatever the table says today.
CREATE TABLE IF NOT EXISTS invoice_surcharges (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id     INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  code           TEXT    NOT NULL,
  level          TEXT    NOT NULL,
  state          TEXT    NOT NULL DEFAULT '',
  jurisdiction   TEXT    NOT NULL DEFAULT '',
  name           TEXT    NOT NULL,
  kind           TEXT    NOT NULL DEFAULT 'percent',
  rate           REAL    NOT NULL DEFAULT 0,
  applies_to_pct REAL    NOT NULL DEFAULT 100,
  base_cents     INTEGER NOT NULL DEFAULT 0,
  quantity       REAL    NOT NULL DEFAULT 0,
  amount_cents   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_invoice_surcharges ON invoice_surcharges(invoice_id);

-- A one-time charge waiting for an account's next invoice: an installation,
-- a handset, a quoted set-up fee. Added by whoever bills the account, or
-- carried from a quote when it becomes the account. `invoice_id` is the
-- invoice that billed it, and NULL while it waits; one billed on an invoice
-- that was later voided waits again, because voiding takes that bill back.
-- A charge is removed (deleted, and the removal audited) only while it waits.
-- Whole cents, like every other price.
CREATE TABLE IF NOT EXISTS billing_charges (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  description     TEXT    NOT NULL,
  quantity        INTEGER NOT NULL DEFAULT 1,
  unit_cents      INTEGER NOT NULL,
  -- Whether the account's tax applies to it. A quoted one-time line is not
  -- taxed on the quote, so one carried from a quote is not either.
  taxable         INTEGER NOT NULL DEFAULT 1,
  -- What the whole charge is worth to the platform -- the reseller's cost of
  -- it -- for the Co-Op margin, the way invoice_items.wholesale_cents is.
  wholesale_cents INTEGER NOT NULL DEFAULT 0,
  -- The quote it came from, when it came from one. Not a foreign key: the
  -- charge outlives a quote nobody needs any more.
  quote_id        INTEGER,
  created_by      TEXT    NOT NULL DEFAULT '',
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  invoice_id      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_billing_charges_tenant ON billing_charges(tenant_id, invoice_id);

-- Money given back to an account. It comes off the account's next invoice,
-- before tax and never below zero, with what is left carried to the one
-- after; or it is applied to an invoice already issued, as a payment whose
-- method is 'credit'. What is left of a credit is worked out from where it
-- was used (invoice_items.credit_id, payments.credit_id), never stored, so
-- deleting or voiding the invoice it went on gives it back by itself.
CREATE TABLE IF NOT EXISTS account_credits (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  amount_cents  INTEGER NOT NULL,
  reason        TEXT    NOT NULL,
  -- Who gives the money up: 'platform' when the platform issued it, which
  -- leaves a Co-Op reseller's margin where it was, or 'reseller' when the
  -- reseller did, which comes out of theirs -- the rule the agreed discount
  -- follows. Or 'customer': nobody gave it, it is money the account paid that
  -- its invoice did not need. It pays bills after tax, as the payment it is,
  -- where the other two come off them before tax.
  funded_by     TEXT    NOT NULL DEFAULT 'platform',
  -- Set when an invoice made the credit: prorated credits that came to more
  -- than the bill they were on. It counts only while that invoice does.
  from_invoice_id INTEGER,
  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_account_credits_tenant ON account_credits(tenant_id);

-- What leaves a customer's credit other than by paying a bill: money given
-- back to them ('returned'), or money that never arrived, because the payment
-- it came from was recorded by mistake ('payment_undone'). It records what a
-- person did; nothing here moves money. A mistake in it is taken back by a
-- second row of minus the amount, naming the first, and never by deleting.
CREATE TABLE IF NOT EXISTS credit_returns (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  credit_id     INTEGER NOT NULL,
  kind          TEXT    NOT NULL DEFAULT 'returned',
  amount_cents  INTEGER NOT NULL,
  returned_on   TEXT    NOT NULL DEFAULT '',
  method        TEXT    NOT NULL DEFAULT '',
  reference     TEXT    NOT NULL DEFAULT '',
  -- The payments row that took the payment back, for 'payment_undone'.
  payment_id    INTEGER,
  undoes_id     INTEGER UNIQUE,
  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_credit_returns_credit ON credit_returns(credit_id);

-- Every time a person starts or stops being a paid seat on an account, with
-- the plan's price at that moment. Written by triggers on `users` (see
-- migrate() in db/index.js), so no path that adds, moves, suspends or
-- removes somebody can be missed. Read only for proration, which is off
-- until somebody turns it on; `invoice_id` is the invoice whose snapshot
-- had already counted the change, so each change is looked at once.
-- tenant_id is not a foreign key: a row is written while an account's people
-- are being deleted with it.
CREATE TABLE IF NOT EXISTS seat_events (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id            INTEGER NOT NULL,
  user_id              INTEGER,
  plan_id              INTEGER,
  plan_name            TEXT    NOT NULL DEFAULT '',
  change               INTEGER NOT NULL,          -- +1 started, -1 stopped
  unit_cents           INTEGER NOT NULL DEFAULT 0,
  wholesale_unit_cents INTEGER NOT NULL DEFAULT 0,
  occurred_at          TEXT    NOT NULL DEFAULT (datetime('now')),
  invoice_id           INTEGER
);
CREATE INDEX IF NOT EXISTS idx_seat_events_tenant ON seat_events(tenant_id, invoice_id);

-- Minutes that cost the platform something besides the carrier, recorded
-- where they happen: an AI receptionist's conversation (services/ai-usage.js)
-- and a voicemail turned into text. Billed only on an account whose
-- plan bills usage; recorded for every account so the figure is there the
-- day somebody turns that on. `ref` names what it was, once.
CREATE TABLE IF NOT EXISTS usage_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL,
  kind        TEXT    NOT NULL,                 -- ai_receptionist | transcription
  seconds     INTEGER NOT NULL DEFAULT 0,
  ref         TEXT    NOT NULL,                 -- 'ai:1767.12' or 'cdr:123', 'voicemail:45'
  occurred_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_usage_events_tenant ON usage_events(tenant_id, occurred_at);

-- What an invoice's usage lines were made of, one row per call or minute
-- record: the detail its CSV is downloaded from, and how a call is kept from
-- being billed twice.
CREATE TABLE IF NOT EXISTS invoice_usage (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id   INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL,                -- calls | ai_receptionist | transcription
  ref          TEXT    NOT NULL,
  occurred_at  TEXT    NOT NULL DEFAULT '',
  detail       TEXT    NOT NULL DEFAULT '',
  seconds      INTEGER NOT NULL DEFAULT 0,
  amount_cents REAL    NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_invoice_usage_invoice ON invoice_usage(invoice_id);
CREATE INDEX IF NOT EXISTS idx_invoice_usage_ref ON invoice_usage(kind, ref);

-- ---------------------------------------------------------- tax exemption
--
-- An account that does not pay some of the taxes on its bill, and the
-- certificate that says so (services/tax-exemptions.js). One row per account
-- that has ever had one; no row is an account taxed as every account always
-- was. Each kind of charge is exempted on its own, because a certificate
-- that covers sales tax almost never covers the 911 fee or the universal
-- service funds:
--
--   exempt_sales  the state's tax (or its estimate), and the county and city
--                 lines, in the certificate's issuing state
--   exempt_e911   that state's per-line 911 fee
--   exempt_usf    the federal and state universal service funds
--
-- The exemption counts on an invoice made on or before `expires_on` (NULL is
-- a certificate with no end date) and only with a certificate number and an
-- issuing state. `warned_for` is the expiry date the provider was last
-- emailed about, so the warning thirty days ahead goes once per certificate.
CREATE TABLE IF NOT EXISTS tax_exemptions (
  tenant_id          INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  exempt_sales       INTEGER NOT NULL DEFAULT 0,
  exempt_e911        INTEGER NOT NULL DEFAULT 0,
  exempt_usf         INTEGER NOT NULL DEFAULT 0,
  certificate_number TEXT    NOT NULL DEFAULT '',
  issuing_state      TEXT    NOT NULL DEFAULT '',
  expires_on         TEXT,
  note               TEXT    NOT NULL DEFAULT '',
  certificate_id     INTEGER,
  warned_for         TEXT    NOT NULL DEFAULT '',
  updated_at         TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_by         TEXT    NOT NULL DEFAULT ''
);

-- The certificate files themselves: a PDF or a picture of the signed form.
-- Kept in the database rather than beside the recordings because they are
-- tax records the account's invoices rest on: the nightly database backup
-- always carries them, where recordings are copied only when a media
-- destination is set. Small by rule (the upload is refused over 5 MB), and
-- never replaced: a new upload is a new row, and the account points at it,
-- so the certificate an older invoice was exempted under is still here.
CREATE TABLE IF NOT EXISTS tax_exemption_certificates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  filename     TEXT    NOT NULL DEFAULT '',
  content_type TEXT    NOT NULL,
  size_bytes   INTEGER NOT NULL,
  sha256       TEXT    NOT NULL,
  content      BLOB    NOT NULL,
  uploaded_by  TEXT    NOT NULL DEFAULT '',
  uploaded_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tax_exemption_certificates_tenant ON tax_exemption_certificates(tenant_id);

-- ------------------------------------------------------------- collections
--
-- The platform's own billing switches that are set from the portal rather
-- than the server's settings file: emailing invoices with a PDF, the words
-- on how to pay, reminders, a late fee and restricting calling for
-- non-payment (services/billing-settings.js). One row per setting, its value
-- as JSON. An empty table is every default, and every default is off: a
-- server updated to this sends nobody anything and restricts nobody.
CREATE TABLE IF NOT EXISTS billing_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by  TEXT NOT NULL DEFAULT ''
);

-- Reminders that an account's contract term is nearly up, once each
-- (services/contracts.js): `step` is how many days before `ends_on` it was
-- for, `audience` whether the provider or the customer was told. The UNIQUE
-- is what sends each once; a changed contract has a new end, and starts again.
CREATE TABLE IF NOT EXISTS contract_notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ends_on     TEXT    NOT NULL,
  step        INTEGER NOT NULL,
  audience    TEXT    NOT NULL,
  sent        INTEGER NOT NULL DEFAULT 0,
  sent_to     TEXT    NOT NULL DEFAULT '',
  detail      TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, ends_on, step, audience)
);

-- What the operator files with the FCC and others, and when
-- (services/filings.js). Nothing here files anything. A date is only a
-- suggestion, and nobody is reminded of it, until somebody confirms it.
CREATE TABLE IF NOT EXISTS filings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT    UNIQUE,                    -- one of ours, or NULL for one the operator added
  name          TEXT    NOT NULL,
  note          TEXT    NOT NULL DEFAULT '',
  link          TEXT    NOT NULL DEFAULT '',
  due_on        TEXT,
  every_months  INTEGER NOT NULL DEFAULT 12,       -- 0 is once
  status        TEXT    NOT NULL DEFAULT 'suggested', -- suggested | confirmed | not_ours | done
  confirmed_by  TEXT    NOT NULL DEFAULT '',
  confirmed_at  TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS filing_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filing_id   INTEGER NOT NULL REFERENCES filings(id) ON DELETE CASCADE,
  due_on      TEXT    NOT NULL,
  filed_on    TEXT    NOT NULL,
  reference   TEXT    NOT NULL DEFAULT '',
  recorded_by TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_filing_history ON filing_history(filing_id, due_on);

-- Reminders the operator has been sent, so each goes once: a filing date, or
-- an account about to be billed on tax rates nobody has checked.
CREATE TABLE IF NOT EXISTS operator_notices (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  sent_to    TEXT NOT NULL DEFAULT '',             -- empty while it is being sent
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, subject)
);

-- Outages, written down by hand while the facts are fresh.
CREATE TABLE IF NOT EXISTS outages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    TEXT    NOT NULL,                  -- UTC
  discovered_at TEXT,
  ended_at      TEXT,                              -- NULL while it goes on
  what          TEXT    NOT NULL,
  cause         TEXT    NOT NULL DEFAULT '',
  lines         INTEGER NOT NULL DEFAULT 0,
  numbers       INTEGER NOT NULL DEFAULT 0,
  complete_loss INTEGER NOT NULL DEFAULT 0,
  affected_911  TEXT    NOT NULL DEFAULT 'unknown', -- yes | no | unknown
  told          TEXT    NOT NULL DEFAULT '',
  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_by    TEXT    NOT NULL DEFAULT '',
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Lines by state as they stood on June 30 and December 31, the two days the
-- FCC asks about. Kept because neither can be counted afterwards.
CREATE TABLE IF NOT EXISTS subscriber_counts (
  as_of    TEXT PRIMARY KEY,
  taken_at TEXT NOT NULL DEFAULT (datetime('now')),
  counted  TEXT NOT NULL DEFAULT '[]'
);

-- An account whose calls of one day (UTC) were unlike its last thirty
-- (services/unusual-calls.js). A report: nothing is refused because of a row.
CREATE TABLE IF NOT EXISTS unusual_calls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day        TEXT    NOT NULL,
  reasons    TEXT    NOT NULL DEFAULT '[]',
  figures    TEXT    NOT NULL DEFAULT '{}',
  looked_by  TEXT    NOT NULL DEFAULT '',
  looked_at  TEXT,
  note       TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, day)
);

-- A month of our call records held against the carrier's own
-- (services/carrier-comparison.js). `report` is the whole answer as JSON. It
-- is only ever read: nothing here changes a call or a bill.
CREATE TABLE IF NOT EXISTS carrier_comparisons (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  month       TEXT    NOT NULL,                       -- YYYY-MM, in UTC
  status      TEXT    NOT NULL DEFAULT 'running',     -- running | done | failed
  automatic   INTEGER NOT NULL DEFAULT 0,
  started_by  TEXT    NOT NULL DEFAULT '',
  started_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  progress    TEXT    NOT NULL DEFAULT '',
  progress_at TEXT    NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  error       TEXT    NOT NULL DEFAULT '',
  findings    INTEGER NOT NULL DEFAULT 0,
  report      TEXT    NOT NULL DEFAULT '{}',
  told_to     TEXT    NOT NULL DEFAULT '',            -- who was emailed, once they were
  told_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_carrier_comparisons_month ON carrier_comparisons(month, id);

-- The calls that comparison could not pair up, or whose lengths disagree.
-- They go with the account they belong to, and with the call records' own age
-- limit (services/cdr-retention.js).
CREATE TABLE IF NOT EXISTS carrier_comparison_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  comparison_id INTEGER NOT NULL REFERENCES carrier_comparisons(id) ON DELETE CASCADE,
  tenant_id     INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  kind          TEXT    NOT NULL,                     -- carrier_only | ours_only | length
  direction     TEXT    NOT NULL,
  call_at       TEXT    NOT NULL,
  from_number   TEXT    NOT NULL DEFAULT '',
  to_number     TEXT    NOT NULL DEFAULT '',
  our_seconds   INTEGER,
  carrier_seconds INTEGER,
  billed_seconds  INTEGER,
  cost_cents    REAL
);
CREATE INDEX IF NOT EXISTS idx_carrier_comparison_calls ON carrier_comparison_calls(comparison_id, kind);
CREATE INDEX IF NOT EXISTS idx_carrier_comparison_calls_tenant ON carrier_comparison_calls(tenant_id);

-- What collections did about one invoice, once each: a reminder sent N days
-- after it fell due (`step` is N), the late fee put on the account, the
-- notice that calling would be restricted, and the restriction itself.
-- The UNIQUE is what makes each happen once however often the hourly run
-- comes round. `sent` is whether a message went: a reminder that could not
-- be delivered for good (no address, refused) is recorded too, so it is not
-- tried every hour for ever, and a notice that did not go is never the start
-- of a restriction.
CREATE TABLE IF NOT EXISTS billing_notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL,                -- reminder | late_fee | restrict_notice | restricted
  step        INTEGER NOT NULL DEFAULT 0,
  sent        INTEGER NOT NULL DEFAULT 0,
  sent_to     TEXT    NOT NULL DEFAULT '',
  detail      TEXT    NOT NULL DEFAULT '',
  charge_id   INTEGER,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (invoice_id, kind, step)
);
CREATE INDEX IF NOT EXISTS idx_billing_notices_tenant ON billing_notices(tenant_id);

-- One trace of the switch's calls, asked for by a super administrator
-- (services/call-trace.js). `report` is one encrypt() value: it has no
-- passwords in it, and it does have who called whom. Deleted after 7 days.
CREATE TABLE IF NOT EXISTS call_traces (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token       TEXT    NOT NULL UNIQUE,         -- names its files in the request folder
  status      TEXT    NOT NULL DEFAULT 'waiting', -- waiting | recording | done | failed | no_helper
  seconds     INTEGER NOT NULL,
  packets     INTEGER NOT NULL DEFAULT 0,
  wanted      TEXT    NOT NULL DEFAULT '',  -- only calls with this in them
  asked_by    TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  ends_at     TEXT,                            -- when a recording trace stops, UTC
  finished_at TEXT,
  calls       INTEGER,
  report      TEXT    NOT NULL DEFAULT '',
  error       TEXT    NOT NULL DEFAULT ''
);

-- "We are working on the phones on Saturday": shown at the top of the portal
-- and on the sign-in page between the two times (routes/maintenance.js).
-- Plain text. With no reseller it is for everybody.
CREATE TABLE IF NOT EXISTS maintenance_notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER REFERENCES resellers(id) ON DELETE CASCADE,
  message     TEXT    NOT NULL,
  starts_at   TEXT    NOT NULL,                -- UTC
  ends_at     TEXT    NOT NULL,
  created_by  TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- An address mail could not be delivered to: as the mail server said at the
-- moment of sending (a 5xx refusal of that recipient), or as Amazon or Telnyx
-- said afterwards (routes/mail-webhooks.js). It holds nothing back.
-- `cleared_at` is set when the address takes mail again, or by hand.
CREATE TABLE IF NOT EXISTS mail_bounces (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  address     TEXT    NOT NULL,                -- lower case
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL DEFAULT 'bounce',   -- bounce | complaint
  source      TEXT    NOT NULL DEFAULT '',     -- smtp: refused as it was sent | amazon | telnyx
  detail      TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  cleared_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_mail_bounces_address ON mail_bounces(address, cleared_at);

-- ------------------------------------------------------------------ quotes
--
-- What a deal would cost before it exists. Sits alongside billing rather than
-- inside it: an invoice is a demand for money owed on service delivered, and
-- a quote is an offer for service not yet sold. They share arithmetic and
-- nothing else, and conflating them would put unsold business in the revenue
-- figures.
--
-- Only resellers and the platform have these. A customer does not quote.
CREATE TABLE IF NOT EXISTS quotes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reference     TEXT    NOT NULL UNIQUE,
  -- Who is selling. Always set: the platform sells through its own house
  -- account, so there is no quote without a reseller behind it.
  reseller_id   INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  -- Who is being sold to. A prospect is a name and an email and nothing
  -- else -- creating an account for somebody who has not agreed to buy is
  -- how a customer list fills with accounts that were never customers.
  prospect_name    TEXT NOT NULL,
  prospect_contact TEXT NOT NULL DEFAULT '',
  prospect_email   TEXT NOT NULL DEFAULT '',
  -- Set when quoting more service for somebody who is already a customer.
  tenant_id     INTEGER REFERENCES tenants(id) ON DELETE SET NULL,

  status        TEXT    NOT NULL DEFAULT 'draft', -- draft|sent|accepted|declined
  -- An offer with no end is a price somebody can hold you to next year.
  valid_until   TEXT,
  term_months   INTEGER NOT NULL DEFAULT 12,
  -- Where the service is billed, which is what decides the tax. Empty means
  -- the quote shows no tax and says so, rather than quietly applying
  -- somebody else's rate.
  billing_state TEXT    NOT NULL DEFAULT '',
  -- A deal-level concession, on top of whatever the plan already prices at.
  discount_pct  REAL    NOT NULL DEFAULT 0,
  notes         TEXT    NOT NULL DEFAULT '',

  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  -- When somebody marked it sent. Deliberately separate from the columns
  -- below: "I emailed this from my own client" and "the portal handed it to
  -- a mail server" are different claims, and only the second is ours to
  -- make. A status that meant either would mean neither.
  sent_at       TEXT,
  delivery_status TEXT  NOT NULL DEFAULT '',  -- '' | pending | sent | filed | skipped | failed
  delivery_error  TEXT  NOT NULL DEFAULT '',
  delivery_attempts        INTEGER NOT NULL DEFAULT 0,
  delivery_next_attempt_at TEXT,
  emailed_at    TEXT,
  emailed_to    TEXT    NOT NULL DEFAULT '',

  -- The link a prospect uses to read and answer the quote.
  --
  -- Stored rather than signed, because the useful properties here are the
  -- ones a signed blob cannot have: it must be revocable, and it must be
  -- revoked automatically when the offer changes. 256 bits of randomness, so
  -- guessing is not a threat and a lookup by equality is fine.
  --
  -- Kept in plaintext deliberately. Hashing it would protect nothing: it
  -- unlocks exactly one quote, and anyone holding this table already has that
  -- quote's contents. What it would cost is the seller's ability to re-send
  -- the same link, which is the common case.
  accept_token  TEXT    UNIQUE,
  link_issued_at TEXT,
  -- Who answered, from the link. The evidence a seller needs if the deal is
  -- later disputed: a typed name, when, and from where.
  decided_by_name TEXT  NOT NULL DEFAULT '',
  decided_ip      TEXT  NOT NULL DEFAULT '',
  -- Expiry nudges already sent, as a count of stages passed.
  reminders_sent   INTEGER NOT NULL DEFAULT 0,
  last_reminded_at TEXT,
  decided_at    TEXT,
  -- Accepting is a commercial answer; converting is a provisioning act. They
  -- are recorded separately because a deal can be won weeks before anybody
  -- builds the account, and "sold" and "live" are different questions.
  converted_tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
  converted_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_quotes_reseller ON quotes(reseller_id, created_at);

-- One line of the offer.
--
-- Prices are copied here rather than read through to `plans` at display time,
-- and that is the point: a quote is a price somebody was given. If list
-- pricing moves next week, a quote in somebody's inbox must not silently move
-- with it -- the same rule the recording notice follows, where what the
-- parties were told is fixed at the time they were told it.
CREATE TABLE IF NOT EXISTS quote_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id      INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  kind          TEXT    NOT NULL DEFAULT 'seat',   -- seat|number|onetime|credit
  -- Set for seat lines, so an accepted quote knows what to subscribe people
  -- to. Null on anything that is not a subscription.
  plan_id       INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  description   TEXT    NOT NULL,
  quantity      REAL    NOT NULL DEFAULT 1,
  unit_cents            REAL NOT NULL DEFAULT 0,
  -- What the platform charges the reseller for the same line. Never leaves
  -- the internal view.
  wholesale_unit_cents  REAL NOT NULL DEFAULT 0,
  -- Monthly, or a one-off. Mixing the two into a single total is how a
  -- $450 install fee turns into $450 a month.
  recurring     INTEGER NOT NULL DEFAULT 1,
  sort_order    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_quote_items ON quote_items(quote_id, sort_order);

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
-- Append-only. An entry is never changed once written -- a log whose rows can
-- be rewritten records what somebody wants it to say. The oldest entries are
-- removed when the log reaches its size limit (lib/audit.js), and that removal
-- is itself an entry.
CREATE TRIGGER IF NOT EXISTS audit_log_append_only BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'the audit log is append-only');
END;

-- ---------------------------------------------------- legal acknowledgements
--
-- The exact text of each version of a document somebody was asked to accept:
-- the 911 limitations notice (docs/legal/911-notice.md) and the service terms
-- once the platform operator publishes them. Kept here as well as in the
-- repository because the terms file is a draft that goes on changing after a
-- version is published, and "what did they accept" has to be answerable from
-- this database alone. A terms row is written when the operator publishes;
-- a notice row the first time somebody accepts that version.
CREATE TABLE IF NOT EXISTS legal_documents (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  document           TEXT NOT NULL,              -- '911-notice' | 'terms'
  version            TEXT NOT NULL,
  content_hash       TEXT NOT NULL,              -- sha256 of the exact text, hex
  title              TEXT NOT NULL DEFAULT '',
  markdown           TEXT NOT NULL,
  -- Who published it. Empty for a notice, which is published by being
  -- committed to the repository.
  published_by_id    INTEGER,
  published_by_email TEXT NOT NULL DEFAULT '',
  published_by_name  TEXT NOT NULL DEFAULT '',
  published_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_legal_documents ON legal_documents(document, id);

-- Every acceptance, one row each, never changed and never removed.
--
-- 47 CFR 9.11(b)(5) requires the provider to KEEP a record of each
-- subscriber's acknowledgement of the 911 notice, so there is deliberately no
-- foreign key here: closing an account or deleting a person deletes their
-- rows everywhere else, and a cascade would take the evidence with them. The
-- names, the email and the role are copied in for the same reason -- a row
-- has to say who accepted after the person and the account are gone. An
-- acceptance made on a quote link has no user and, until the quote becomes
-- an account, no account; converting it writes a copy for the new account
-- (source 'quote-carried', carried_from naming the original) rather than
-- editing the original.
CREATE TABLE IF NOT EXISTS legal_acceptances (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER,
  tenant_name   TEXT NOT NULL DEFAULT '',
  reseller_id   INTEGER,
  user_id       INTEGER,                         -- users.id; never a staff login
  user_email    TEXT NOT NULL DEFAULT '',
  user_name     TEXT NOT NULL DEFAULT '',
  user_role     TEXT NOT NULL DEFAULT '',        -- customer_admin | customer_user | '' on a quote
  quote_id      INTEGER,
  document      TEXT NOT NULL,                   -- '911-notice' | 'terms'
  version       TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  typed_name    TEXT NOT NULL DEFAULT '',
  source        TEXT NOT NULL DEFAULT 'portal',  -- portal | quote | quote-carried
  carried_from  INTEGER,
  ip            TEXT NOT NULL DEFAULT '',
  user_agent    TEXT NOT NULL DEFAULT '',
  accepted_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_tenant ON legal_acceptances(tenant_id, document, version);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_user   ON legal_acceptances(user_id, document, version);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_quote  ON legal_acceptances(quote_id);
-- Append-only, like the audit log, and not deletable either: a record of
-- acknowledgement that can be rewritten records what somebody wants it to
-- say. The demo seed's --force drops the tables instead (db/seed.js).
CREATE TRIGGER IF NOT EXISTS legal_acceptances_no_update BEFORE UPDATE ON legal_acceptances
BEGIN
  SELECT RAISE(ABORT, 'acceptances are a permanent record and cannot be changed');
END;
CREATE TRIGGER IF NOT EXISTS legal_acceptances_no_delete BEFORE DELETE ON legal_acceptances
BEGIN
  SELECT RAISE(ABORT, 'acceptances are a permanent record and cannot be deleted');
END;
CREATE TRIGGER IF NOT EXISTS legal_documents_no_update BEFORE UPDATE ON legal_documents
BEGIN
  SELECT RAISE(ABORT, 'a published document cannot be changed; publish a new version');
END;
CREATE TRIGGER IF NOT EXISTS legal_documents_no_delete BEFORE DELETE ON legal_documents
BEGIN
  SELECT RAISE(ABORT, 'a published document cannot be deleted; publish a new version');
END;

-- ------------------------------------------------------------- 933 tests
--
-- What a person heard when they dialled 933 from a phone, written down by an
-- account administrator or by staff. The switch records that a 933 call was
-- made (emergency_calls); only a person can say whether the recording read
-- back the right number and address, so that is recorded here, with who and
-- when.
--
-- The registration the phone had at the time is copied onto the row, so a
-- pass can be told apart from a pass of an address the phone no longer has:
-- the Emergency page flags a phone whose registration changed after its last
-- passing test. No foreign key, like emergency_calls: a test result is part
-- of the 911 record and outlives the phone and the account.
CREATE TABLE IF NOT EXISTS e911_tests (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL,
  device_id           INTEGER NOT NULL,
  device_label        TEXT NOT NULL DEFAULT '',
  emergency_call_id   INTEGER,                   -- the 933 call this is the result of, when known
  result              TEXT NOT NULL,             -- passed | wrong_number | wrong_address | no_routing
  note                TEXT NOT NULL DEFAULT '',
  -- What the portal held for the phone when the result was written down.
  address             TEXT NOT NULL DEFAULT '',
  callback_number     TEXT NOT NULL DEFAULT '',
  endpoint_id         TEXT NOT NULL DEFAULT '',
  registered_at       TEXT,
  recorded_by_id      INTEGER,
  recorded_by_actor   TEXT NOT NULL DEFAULT '',  -- 'user' or 'staff': ids repeat across the two tables
  recorded_by_email   TEXT NOT NULL DEFAULT '',
  recorded_by_name    TEXT NOT NULL DEFAULT '',
  recorded_by_role    TEXT NOT NULL DEFAULT '',
  recorded_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_e911_tests ON e911_tests(tenant_id, device_id, id);

-- ------------------------------------------------------ platform settings
-- Switches the platform operator turns on from the portal rather than in
-- server/.env, one row per setting. A missing row is the default, and every
-- default is "off", so a database that has never seen this table behaves
-- exactly as before.
CREATE TABLE IF NOT EXISTS platform_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by  TEXT NOT NULL DEFAULT ''
);

-- ----------------------------------------------------- do not originate
-- Numbers no call leaving this platform may present as its caller ID:
-- numbers that only ever receive calls (a bank's or a tax agency's inbound
-- lines), numbers that are not assigned to anybody, and numbers a traceback
-- found being spoofed. Kept by platform staff; `source` says where an entry
-- came from (typed by staff, or a list imported from an industry source).
CREATE TABLE IF NOT EXISTS dno_numbers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  e164        TEXT NOT NULL UNIQUE,
  reason      TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'staff',
  created_by  TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A self-service sign-up waiting for its email address to be confirmed. The
-- login stays disabled until the link in the email is followed; a sign-up
-- not confirmed within a day is removed, so nobody can hold an address they
-- do not own.
CREATE TABLE IF NOT EXISTS signup_confirmations (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  tenant_id   INTEGER NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- -------------------------------------------------------- single sign-on
-- An account's own identity provider (Microsoft Entra ID, Google, or any
-- OpenID Connect provider), set up by the account's administrator. People
-- whose email is in one of `domains` can sign in through it; their password
-- keeps working beside it. The client secret is stored encrypted.
CREATE TABLE IF NOT EXISTS tenant_sso (
  tenant_id     INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  provider      TEXT NOT NULL DEFAULT 'oidc',   -- microsoft | google | oidc
  issuer        TEXT NOT NULL DEFAULT '',
  directory     TEXT NOT NULL DEFAULT '',
  client_id     TEXT NOT NULL DEFAULT '',
  client_secret TEXT NOT NULL DEFAULT '',       -- encrypted
  domains       TEXT NOT NULL DEFAULT '',       -- comma separated, lower case
  enabled       INTEGER NOT NULL DEFAULT 0,
  skip_mfa      INTEGER NOT NULL DEFAULT 0,
  updated_by    TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
-- A sign-in in flight: made when the browser is sent to the provider, used
-- once when it comes back, and worthless after ten minutes.
CREATE TABLE IF NOT EXISTS sso_logins (
  state       TEXT PRIMARY KEY,
  tenant_id   INTEGER NOT NULL,
  nonce       TEXT NOT NULL,
  verifier    TEXT NOT NULL,
  binding     TEXT NOT NULL DEFAULT '',   -- hash of the cookie the starting browser was given
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
-- The one-time code the browser trades for a session after the provider
-- has vouched for it. Stored as a hash; lives a minute.
CREATE TABLE IF NOT EXISTS sso_exchanges (
  code_hash   TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  tenant_id   INTEGER NOT NULL,
  binding     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
-- SAML assertions already used to sign in, until they would have expired
-- anyway: the same assertion is never taken twice. The hash is of the
-- provider and the assertion's ID; nothing of the assertion itself is kept.
CREATE TABLE IF NOT EXISTS saml_used (
  tenant_id       INTEGER NOT NULL,
  assertion_hash  TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  PRIMARY KEY (tenant_id, assertion_hash)
);
-- Logins made at somebody's first single sign-on (routes/sso.js), for the
-- daily limit, the administrators' daily list, and the set-password link such
-- a person may ask for until they have chosen a password.
CREATE TABLE IF NOT EXISTS sso_people (
  user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id    INTEGER NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  reported_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_sso_people_tenant ON sso_people(tenant_id, created_at);

-- -------------------------------------------------------- staff directory
-- An account's own Microsoft Entra ID or Okta adding, changing and switching
-- off its people over SCIM 2.0 (routes/scim.js, services/directory.js). Off
-- until the account's administrator sets it up; nothing here deletes a
-- login. A row in scim_settings exists only once somebody has set it up.
CREATE TABLE IF NOT EXISTS scim_settings (
  tenant_id            INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  enabled              INTEGER NOT NULL DEFAULT 0,
  protected_user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,  -- never switched off by the directory
  auto_service         INTEGER NOT NULL DEFAULT 0,   -- 0: a login only, which costs nothing
  service_plan_id      INTEGER REFERENCES plans(id) ON DELETE SET NULL,
  service_max_seats    INTEGER NOT NULL DEFAULT 0,   -- seats the directory may start, at most
  service_price_cents  INTEGER NOT NULL DEFAULT 0,   -- the plan's price the administrator agreed to
  ext_from             TEXT NOT NULL DEFAULT '',
  ext_to               TEXT NOT NULL DEFAULT '',
  service_allowed_by   TEXT NOT NULL DEFAULT '',
  service_allowed_at   TEXT,
  send_welcome         INTEGER NOT NULL DEFAULT 1,
  monthly_price_cents  INTEGER NOT NULL DEFAULT 0,   -- the operator's price, as agreed
  last_contact_at      TEXT,
  updated_by           TEXT NOT NULL DEFAULT '',
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
-- What the directory signs in with. Only a hash is kept: it is never needed back.
CREATE TABLE IF NOT EXISTS scim_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  prefix        TEXT NOT NULL UNIQUE,
  token_hash    TEXT NOT NULL,
  expires_at    TEXT,
  last_used_at  TEXT,
  last_used_ip  TEXT NOT NULL DEFAULT '',
  revoked_at    TEXT,
  revoked_by    TEXT NOT NULL DEFAULT '',
  created_by    TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_scim_tokens_tenant ON scim_tokens (tenant_id);
-- A person as the directory knows them. `listed` is a login that existed
-- before, shown so the directory can match it rather than make a second;
-- `managed` once the directory has changed it; `removed` after its DELETE.
CREATE TABLE IF NOT EXISTS scim_people (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  public_id      TEXT NOT NULL UNIQUE,              -- random; the SCIM id
  external_id    TEXT NOT NULL DEFAULT '',
  user_name      TEXT NOT NULL,
  attributes     TEXT NOT NULL DEFAULT '',          -- encrypted JSON: what is only read back
  state          TEXT NOT NULL DEFAULT 'listed',    -- listed | managed | removed
  wanted_active  INTEGER NOT NULL DEFAULT 1,        -- what the directory last asked for
  pending        TEXT NOT NULL DEFAULT '',          -- why it waits for an administrator
  pending_at     TEXT,
  held           TEXT NOT NULL DEFAULT '',          -- encrypted JSON: the plan and lines put aside
  serviced       INTEGER NOT NULL DEFAULT 0,        -- phone service was started by the directory
  gave_monitor   INTEGER NOT NULL DEFAULT 0,        -- supervisor came from one of its groups
  off_at         TEXT,                              -- when the directory last switched the login off
  off_by         TEXT NOT NULL DEFAULT '',          -- 'directory' while the login is off because the directory said so
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  removed_at     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scim_people_name ON scim_people (tenant_id, lower(user_name)) WHERE state != 'removed';
CREATE UNIQUE INDEX IF NOT EXISTS idx_scim_people_user ON scim_people (user_id) WHERE user_id IS NOT NULL AND state != 'removed';
CREATE INDEX IF NOT EXISTS idx_scim_people_tenant ON scim_people (tenant_id, id);
CREATE TABLE IF NOT EXISTS scim_groups (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  public_id      TEXT NOT NULL UNIQUE,
  external_id    TEXT NOT NULL DEFAULT '',
  display_name   TEXT NOT NULL,
  gives_monitor  INTEGER NOT NULL DEFAULT 0,        -- users.can_monitor, set on the portal's page only
  gives_service  INTEGER NOT NULL DEFAULT 0,        -- set on the portal's page only
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scim_groups_name ON scim_groups (tenant_id, lower(display_name));
CREATE TABLE IF NOT EXISTS scim_group_members (
  group_id   INTEGER NOT NULL REFERENCES scim_groups(id) ON DELETE CASCADE,
  person_id  INTEGER NOT NULL REFERENCES scim_people(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, person_id)
);
-- What the directory asked and what it was told, as a sentence. Never a body.
CREATE TABLE IF NOT EXISTS scim_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  method     TEXT NOT NULL,
  target     TEXT NOT NULL,
  status     INTEGER NOT NULL,
  note       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_scim_log ON scim_log (tenant_id, id);
-- A login deleted in the portal is no longer one the directory can see: its
-- row is marked removed, or the next sync would show a person who is not there.
CREATE TRIGGER IF NOT EXISTS scim_people_login_deleted BEFORE DELETE ON users
BEGIN
  DELETE FROM scim_group_members WHERE person_id IN (SELECT id FROM scim_people WHERE user_id = OLD.id AND state != 'removed');
  UPDATE scim_people SET state = 'removed', external_id = '', attributes = '', held = '', pending = '',
         removed_at = datetime('now'), updated_at = datetime('now')
   WHERE user_id = OLD.id AND state != 'removed';
END;

-- ----------------------------------------------------------------- support
-- A customer asking for help from inside the portal, and the conversation
-- that follows. The account and the page they were on are kept with it, so
-- whoever answers starts from where the customer was.
CREATE TABLE IF NOT EXISTS support_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  reseller_id INTEGER,
  user_id     INTEGER,
  user_email  TEXT NOT NULL DEFAULT '',
  user_name   TEXT NOT NULL DEFAULT '',
  subject     TEXT NOT NULL,
  page        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'open',   -- open | answered | closed
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_tenant ON support_requests(tenant_id, id);
CREATE TABLE IF NOT EXISTS support_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  INTEGER NOT NULL REFERENCES support_requests(id) ON DELETE CASCADE,
  author      TEXT NOT NULL DEFAULT 'customer', -- customer | staff
  author_email TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_support_messages ON support_messages(request_id, id);

-- One row per watchdog run the portal saw: how the service looked from
-- outside at that moment. The public status page's uptime is counted from
-- these. Written only while the status page is switched on.
CREATE TABLE IF NOT EXISTS status_samples (
  ran_at  TEXT PRIMARY KEY,
  status  TEXT NOT NULL            -- operational | degraded | outage
);

-- ------------------------------------------------ reseller agreements
-- Which agreement each reseller signed: the document (a slug from
-- docs/legal), the version, the date, who signed it for them, and which
-- member of staff recorded it. Only added to: a re-signed or newer version
-- is another row, so the history of what they agreed to stays.
CREATE TABLE IF NOT EXISTS reseller_agreements (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id   INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  agreement     TEXT NOT NULL,
  version       TEXT NOT NULL DEFAULT '',
  signed_on     TEXT NOT NULL,
  signed_by     TEXT NOT NULL DEFAULT '',
  signed_title  TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  recorded_by   TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reseller_agreements ON reseller_agreements(reseller_id, signed_on);

-- Where a reseller's payouts are sent. A change is a new row and never an
-- edit, so what they were before it is known: the ones in force are the
-- newest whose hold is over, and a changed set waits out `hold_until` first
-- (services/reseller-payout-details.js). The account number is stored
-- encrypted, and emptied once the row has been replaced.
CREATE TABLE IF NOT EXISTS reseller_payout_details (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id    INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  method         TEXT NOT NULL,                -- ach | wire | check
  account_name   TEXT NOT NULL,
  bank_name      TEXT NOT NULL DEFAULT '',
  account_type   TEXT NOT NULL DEFAULT '',     -- checking | savings, for ach
  routing_number TEXT NOT NULL DEFAULT '',
  account_number TEXT NOT NULL DEFAULT '',     -- encrypted
  account_last4  TEXT NOT NULL DEFAULT '',
  mail_to        TEXT NOT NULL DEFAULT '',     -- where a cheque is posted
  contact_email  TEXT NOT NULL,                -- who hears about payouts
  set_by         TEXT NOT NULL DEFAULT '',
  set_at         TEXT NOT NULL DEFAULT (datetime('now')),
  hold_until     TEXT,                         -- NULL: never held
  withdrawn_at   TEXT,                         -- cancelled or replaced before use
  withdrawn_by   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_reseller_payout_details ON reseller_payout_details(reseller_id, id);

-- The tax form a reseller gave: a W-9, or a W-8 from outside the United
-- States. The file is sealed on disk (services/reseller-tax-forms.js) and the
-- tax number stored encrypted. The newest is the one relied on; earlier ones
-- are kept, because the payments made while they were on file relied on them.
CREATE TABLE IF NOT EXISTS reseller_tax_forms (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id  INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,                  -- w9 | w8
  legal_name   TEXT NOT NULL,
  id_type      TEXT NOT NULL DEFAULT '',       -- ein | ssn | foreign
  tax_id       TEXT NOT NULL DEFAULT '',       -- encrypted
  tax_id_last4 TEXT NOT NULL DEFAULT '',
  signed_on    TEXT NOT NULL,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  path         TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  uploaded_by  TEXT NOT NULL DEFAULT '',
  uploaded_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reseller_tax_forms ON reseller_tax_forms(reseller_id, id);

-- Emails to resellers about their money, one row for each address, so each
-- goes once and one that could not be sent is tried again
-- (services/reseller-notices.js). `ref_id` is the statement, or the row of
-- payout details that was put in place.
CREATE TABLE IF NOT EXISTS reseller_notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  reseller_id INTEGER NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,                   -- statement | payout_details
  ref_id      INTEGER NOT NULL,
  address     TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'waiting', -- waiting | sent | refused | dropped
  detail      TEXT NOT NULL DEFAULT '',
  tried_at    TEXT,
  sent_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, ref_id, address)
);
CREATE INDEX IF NOT EXISTS idx_reseller_notices ON reseller_notices(state, created_at);

-- ------------------------------------------------- know your customer
-- Who an account really is: the business, its identifier, the person
-- answerable for it, and which member of staff checked it and when. One row
-- per account, made the first time somebody records anything. The
-- identifier (an EIN, usually) is stored encrypted, like the SIP passwords.
CREATE TABLE IF NOT EXISTS tenant_kyc (
  tenant_id       INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  business_name   TEXT NOT NULL DEFAULT '',
  id_type         TEXT NOT NULL DEFAULT '',   -- ein | state_registration | sole_proprietor | other
  id_value        TEXT NOT NULL DEFAULT '',   -- encrypted
  id_last4        TEXT NOT NULL DEFAULT '',
  contact_name    TEXT NOT NULL DEFAULT '',
  contact_email   TEXT NOT NULL DEFAULT '',
  contact_phone   TEXT NOT NULL DEFAULT '',
  notes           TEXT NOT NULL DEFAULT '',
  verified_by     TEXT NOT NULL DEFAULT '',
  verified_at     TEXT,
  updated_by      TEXT NOT NULL DEFAULT '',
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- =====================================================================
-- Asterisk realtime (res_config_odbc) compatibility views.
--
-- Point extconfig.conf at this database and Asterisk reads endpoints,
-- auths and AORs straight out of the portal's tables -- no reload, no
-- flat-file generation. See docs/asterisk-integration.md.
-- =====================================================================
-- One PJSIP endpoint per *device*, not per extension: each thing that
-- registers needs its own credential and its own AOR. Several devices on one
-- extension is how a desk phone and a softphone ring together.
--
-- Dropped and recreated rather than CREATE VIEW IF NOT EXISTS, which would
-- leave an existing database on the old definition forever.
DROP VIEW IF EXISTS ps_endpoints;
CREATE VIEW ps_endpoints AS
  SELECT
    d.sip_username                  AS id,
    d.sip_username                  AS aors,
    d.sip_username                  AS auth,
    -- A test phone may call its account's extensions and nothing else: see
    -- renderTestPhones in services/asterisk.js.
    -- And one kept for emergency calls may dial those: see renderEmergencyOnly.
    CASE WHEN d.kind = 'test_phone' THEN 'testphone-' WHEN d.status = 'emergency_only' THEN 'emergency-only-'
         ELSE 'tenant-' END || d.tenant_id AS context,
    d.codecs                        AS allow,
    'all'                           AS disallow,
    coalesce(e.display_name, d.label) AS callerid,
    'yes'                           AS force_rport,
    'yes'                           AS rewrite_contact,
    'yes'                           AS rtp_symmetric,
    d.transport                     AS transport,
    -- The message-waiting lamp. Empty when the line has no mailbox, which
    -- PJSIP reads as "no MWI" rather than as a mailbox called nothing.
    coalesce(
      (SELECT b.mailbox || '@tenant-' || b.tenant_id
         FROM voicemail_boxes b
        WHERE b.extension_id = d.extension_id AND b.status = 'active'),
      ''
    )                               AS mailboxes,
    'yes'                           AS mwi_subscribe_replaces_unsolicited,
    -- The effective policy, not the extension's own field: 'inherit' means
    -- the account decides, so the account has to be consulted here too.
    CASE
      WHEN e.call_recording IN ('inbound', 'outbound', 'all') THEN 'yes'
      WHEN e.call_recording = 'off' THEN 'no'
      WHEN coalesce(rs.mode, 'off') = 'off' THEN 'no'
      ELSE 'yes'
    END                             AS record_calls,
    -- A device on a disabled extension is disabled with it: the line is off,
    -- so the handset should not be registering either.
    CASE WHEN d.status = 'emergency_only' OR (d.status = 'active' AND coalesce(e.status, 'active') = 'active')
         THEN 'yes' ELSE 'no' END   AS enabled
  FROM devices d
  LEFT JOIN extensions e          ON e.id = d.extension_id
  LEFT JOIN recording_settings rs ON rs.tenant_id = d.tenant_id;

-- ps_auths: removed.
--
-- This was a realtime view: Asterisk could read credentials straight out of
-- the database through it. Credentials are encrypted at rest now (see
-- lib/secrets.js) and Asterisk cannot decrypt, so a realtime lookup returned
-- 'enc:v1:...' as the password -- authentication failing while both ends
-- looked correctly configured.
--
-- Rather than leave a second way to configure the switch that silently
-- disagrees with the first, there is one: generated config files.
-- sync-asterisk.mjs writes them and decrypts on the way out, and
-- asterisk-doctor.mjs checks they are what Asterisk is actually reading.
--
-- The view is dropped rather than merely unused, because a view that exists
-- is a view somebody will point realtime at.
DROP VIEW IF EXISTS ps_auths;

DROP VIEW IF EXISTS ps_aors;
CREATE VIEW ps_aors AS
  SELECT
    d.sip_username AS id,
    d.max_contacts AS max_contacts,
    60             AS default_expiration,
    'yes'          AS remove_existing,
    'yes'          AS qualify_frequency,
    -- Unsolicited MWI, for a handset that does not subscribe. The endpoint
    -- view carries the solicited half.
    coalesce(
      (SELECT b.mailbox || '@tenant-' || b.tenant_id
         FROM voicemail_boxes b
        WHERE b.extension_id = d.extension_id AND b.status = 'active'),
      ''
    )              AS mailboxes
  FROM devices d;

-- voicemail: removed.
--
-- This was a realtime view app_voicemail read mailboxes through. PINs are
-- encrypted at rest now (see lib/secrets.js) and Asterisk cannot decrypt, so
-- the lookup returned 'enc:v1:...' as the password -- a mailbox nobody could
-- enter, while both ends looked correctly configured.
--
-- Rather than leave a second way to configure the switch that silently
-- disagrees with the first, there is one: generated config files.
-- renderVoicemailConf() in services/asterisk.js writes voicemail.conf and
-- decrypts on the way out, sync-asterisk.mjs installs it, and
-- asterisk-doctor.mjs checks it is what Asterisk is actually reading.
--
-- The view is dropped rather than merely unused, because a view that exists
-- is a view somebody will point realtime at -- and extconfig.conf did,
-- until this was fixed, at a view that had already been dropped. Every
-- VoiceMail() in the generated dialplan reached a mailbox that did not
-- exist: the caller was invited to leave a message and the channel hung up
-- on them mid-sentence.
DROP VIEW IF EXISTS voicemail;

-- app_queue realtime. Column names are app_queue's, not ours -- terse and
-- inconsistent because that is queues.conf's schema and it is not ours to
-- tidy. The translation happens here, once, so `penaltymemberslimit` never
-- has to appear in the API or on a screen.
--
-- Mapped in extconfig.conf with an explicit table name, because the family
-- app_queue asks for is also called `queues` and that is our own table:
--   queues        => odbc,portal,ast_queues
--   queue_members => odbc,portal,ast_queue_members
--
-- Without these two lines every Queue() in the generated dialplan joins a
-- queue that does not exist, and the caller is dropped.
DROP VIEW IF EXISTS ast_queues;
CREATE VIEW ast_queues AS
  SELECT
    t.slug || '-' || q.number        AS name,
    q.music_class                    AS musicclass,
    nullif(q.join_announce, '')      AS announce,
    'tenant-' || q.tenant_id         AS context,
    q.timeout                        AS timeout,
    CASE q.ring_in_use WHEN 1 THEN 'yes' ELSE 'no' END AS ringinuse,
    q.strategy                       AS strategy,
    q.retry                          AS retry,
    q.wrapup_time                    AS wrapuptime,
    q.max_wait                       AS timeoutrestart,
    q.max_callers                    AS maxlen,
    q.service_level                  AS servicelevel,
    q.weight                         AS weight,
    q.join_empty                     AS joinempty,
    q.leave_when_empty               AS leavewhenempty,
    q.member_delay                   AS memberdelay,
    q.penalty_limit                  AS penaltymemberslimit,
    CASE q.autofill WHEN 1 THEN 'yes' ELSE 'no' END AS autofill,
    q.autopause                      AS autopause,
    q.autopause_delay                AS autopausedelay,
    q.announce_position              AS announce_position,
    nullif(q.announce_position_limit, 0) AS announce_position_limit,
    q.announce_hold_time             AS announce_holdtime,
    q.announce_frequency             AS announce_frequency,
    q.min_announce_frequency         AS min_announce_frequency,
    q.announce_round_seconds         AS announce_round_seconds,
    nullif(q.periodic_announce, '')  AS periodic_announce,
    q.periodic_announce_frequency    AS periodic_announce_frequency,
    nullif(q.agent_announce, '')     AS queue_callerannounce,
    CASE q.report_hold_time WHEN 1 THEN 'yes' ELSE 'no' END AS reportholdtime,
    -- Queue calls never traverse the agent's extension block, so the
    -- per-extension recording policy cannot see them. This is where a queue
    -- call gets recorded, or does not.
    --
    -- This is *automatic* recording, and it is the only thing that produces
    -- it. The Queue() `x`/`X` options are a different feature entirely -- they
    -- let a person start a recording mid-call -- and using one for the other
    -- gives a queue that records nothing until somebody presses a key.
    CASE q.record_calls WHEN 1 THEN 'MixMonitor' ELSE NULL END AS monitor_type,
    CASE q.record_calls WHEN 1 THEN 'wav' ELSE NULL END        AS monitor_format
  FROM queues q
  JOIN tenants t ON t.id = q.tenant_id
 WHERE q.status = 'active';

DROP VIEW IF EXISTS ast_queue_members;
CREATE VIEW ast_queue_members AS
  SELECT
    -- One member per device, so the key has to be per device too. Asterisk
    -- matches a realtime member by uniqueid: two rows sharing one (the desk
    -- phone and the app of one agent) collapse into a single member, which
    -- rang only whichever sorted first -- usually the app -- and read its
    -- state from the other.
    m.id || '-' || d.id              AS uniqueid,
    t.slug || '-' || q.number        AS queue_name,
    -- The device is what rings. An agent with a desk phone and a softphone
    -- appears once per device, so the queue reaches whichever they are at.
    'PJSIP/' || d.sip_username       AS interface,
    coalesce(e.display_name, e.number) AS membername,
    m.penalty                        AS penalty,
    m.paused                         AS paused,
    'PJSIP/' || d.sip_username       AS state_interface
  FROM queue_members m
  JOIN queues q     ON q.id = m.queue_id
  JOIN extensions e ON e.id = m.extension_id
  JOIN tenants t    ON t.id = q.tenant_id
  JOIN devices d    ON d.extension_id = e.id AND d.status = 'active'
  -- A handset held by a disabled login has no service, wherever it sits:
  -- the same holder rule every other path that rings a line applies.
  LEFT JOIN users u ON u.id = d.user_id
 WHERE q.status = 'active' AND e.status = 'active'
   AND (d.user_id IS NULL OR u.status = 'active')
   -- Only the devices that ring for the line, which is ringable() in
   -- lib/ring-set.js said in SQL: every device but an app whose own Do Not
   -- Disturb is on. Nor a test phone, which is nobody's and rings only for
   -- its own line.
   AND NOT (d.kind = 'mobile' AND d.dnd = 1)
   AND d.kind != 'test_phone';

-- An account's API keys (G34). Only a hash of the key is kept: it is shown
-- once, when made, and cannot be read back. A key acts as the administrator
-- who made it, so it can never do more than they can, and stops when they do.
CREATE TABLE IF NOT EXISTS api_keys (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  prefix        TEXT    NOT NULL UNIQUE,        -- the visible part, to tell keys apart
  key_hash      TEXT    NOT NULL,
  access        TEXT    NOT NULL DEFAULT 'read', -- read | write
  expires_at    TEXT,
  last_used_at  TEXT,
  last_used_ip  TEXT    NOT NULL DEFAULT '',
  revoked_at    TEXT,
  revoked_by    TEXT    NOT NULL DEFAULT '',
  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys (tenant_id);
-- Browsers that may place calls for one person with the extension
-- (lib/calling-browsers.js). Only a fingerprint of what each holds is kept. It
-- belongs to the password the person had then, and an ended one is deleted.
CREATE TABLE IF NOT EXISTS calling_browsers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,               -- "Chrome on Windows", as the browser says it
  token_hash    TEXT    NOT NULL UNIQUE,
  password_mark TEXT    NOT NULL,
  made_by       TEXT    NOT NULL DEFAULT '',    -- who made the code it was connected with
  last_seen_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  last_seen_ip  TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS calling_browsers_by_user ON calling_browsers (user_id);
CREATE INDEX IF NOT EXISTS calling_browsers_by_tenant ON calling_browsers (tenant_id);
-- The codes they are connected with: once, for ten minutes, one per person.
CREATE TABLE IF NOT EXISTS calling_browser_codes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash     TEXT    NOT NULL UNIQUE,
  password_mark TEXT    NOT NULL,
  made_by       TEXT    NOT NULL DEFAULT '',
  expires_at    TEXT    NOT NULL,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Where an account wants to be told when something happens (G34).
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  url           TEXT    NOT NULL,
  secret        TEXT    NOT NULL,                -- enc:v1:, used to sign each delivery
  events        TEXT    NOT NULL DEFAULT '',     -- comma-separated
  enabled       INTEGER NOT NULL DEFAULT 1,
  failures      INTEGER NOT NULL DEFAULT 0,      -- in a row
  last_success_at TEXT,
  disabled_reason TEXT  NOT NULL DEFAULT '',
  created_by    TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_tenant ON webhook_endpoints (tenant_id);

-- Call records gathering into one call, for whoever is told of each call once
-- (services/connectors/calls.js). A row is a call, by the number the switch
-- gives everything that belongs together, and is written only for an account
-- that asked. Times are in milliseconds. Kept two days after it was told.
CREATE TABLE IF NOT EXISTS connector_calls (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_key    TEXT    NOT NULL,
  first_id    INTEGER NOT NULL,              -- the first of its rows in cdrs
  last_row_at INTEGER NOT NULL,              -- when the latest of them was found
  done        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, call_key)
);

-- Connected services (G34): Slack, HubSpot, Zoho CRM, Zendesk, and whatever comes to stand beside it.
-- services/connectors/ and docs/integrations.md.
--
-- What the platform's owner was given on registering this portal at a service.
-- With no tenant_id it is for every account, which is the only kind so far.
CREATE TABLE IF NOT EXISTS connector_apps (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider      TEXT    NOT NULL,                -- slack | hubspot | zoho | zendesk
  tenant_id     INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
  client_id     TEXT    NOT NULL DEFAULT '',
  client_secret TEXT    NOT NULL DEFAULT '',     -- enc:v1:
  enabled       INTEGER NOT NULL DEFAULT 0,
  updated_by    TEXT    NOT NULL DEFAULT '',
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_connector_apps ON connector_apps (provider, COALESCE(tenant_id, 0));

-- An account's own place at a service: of Slack, one channel; of the others, the
-- whole of theirs.
CREATE TABLE IF NOT EXISTS connections (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider      TEXT    NOT NULL,
  external_id   TEXT    NOT NULL DEFAULT '',     -- the same place connected again is the same row
  external_name TEXT    NOT NULL DEFAULT '',     -- the company's name there
  name          TEXT    NOT NULL DEFAULT '',     -- '#support'
  credential    TEXT    NOT NULL,                -- enc:v1:, what opens it. Never shown.
  settings      TEXT    NOT NULL DEFAULT '{}',   -- what it is told of, and for which lines
  status        TEXT    NOT NULL DEFAULT 'ok',   -- ok | reconnect | stopped
  status_reason TEXT    NOT NULL DEFAULT '',     -- a word of ours, never the service's own
  status_at     TEXT,
  told_since    TEXT    NOT NULL DEFAULT (datetime('now')), -- nothing from before is told
  failures      INTEGER NOT NULL DEFAULT 0,      -- in a row
  blocked_until INTEGER NOT NULL DEFAULT 0,      -- milliseconds: it asked for a pause, or is not answering
  dropped       INTEGER NOT NULL DEFAULT 0,      -- not kept, because too much was waiting
  last_ok_at    TEXT,
  connected_by  TEXT    NOT NULL DEFAULT '',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  lease_until   INTEGER NOT NULL DEFAULT 0,      -- milliseconds: somebody is fetching a new key for it
  lease_by      TEXT    NOT NULL DEFAULT '',     -- and who (services/connectors/tokens.js)
  place         TEXT    NOT NULL DEFAULT ''      -- which of the service's addresses: a name of theirs, never an address
);
CREATE INDEX IF NOT EXISTS idx_connections_tenant ON connections (tenant_id, provider);

-- Who of the account is whom in a connected CRM, where the email address does
-- not say so or says it wrongly. Only what an administrator chose.
CREATE TABLE IF NOT EXISTS connection_people (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_id      TEXT    NOT NULL,                -- theirs, or 'none'
  UNIQUE (connection_id, user_id)
);

-- What is to be sent, and what became of it. Kept 14 days, the facts of the
-- call only until they are sent.
CREATE TABLE IF NOT EXISTS connector_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  tenant_id     INTEGER NOT NULL,
  kind          TEXT    NOT NULL,                -- missed | voicemail | text | fax | answered | outbound | test
  dedupe        TEXT    NOT NULL,                -- the event, so that it is told once
  data          TEXT    NOT NULL DEFAULT '',     -- enc:v1:, emptied when finished
  status        TEXT    NOT NULL DEFAULT 'pending', -- pending | sending | done | failed | skipped
  attempts      INTEGER NOT NULL DEFAULT 0,
  started_at    INTEGER,                         -- milliseconds
  reason        TEXT    NOT NULL DEFAULT '',     -- a word of ours
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  finished_at   TEXT,
  unsure        INTEGER NOT NULL DEFAULT 0,      -- it went out, and nobody knows whether it arrived
  UNIQUE (connection_id, dedupe)
);
CREATE INDEX IF NOT EXISTS idx_connector_jobs ON connector_jobs (connection_id, status, id);

-- One attempt to connect, from the button to the way back. Only hashes, ten
-- minutes, once.
CREATE TABLE IF NOT EXISTS connector_logins (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  key_hash    TEXT    NOT NULL UNIQUE,           -- of the ticket, then of the state
  bind_hash   TEXT    NOT NULL DEFAULT '',       -- of the cookie the browser was given
  provider    TEXT    NOT NULL,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  back_to     TEXT    NOT NULL DEFAULT '',       -- the address the person was on
  expires_at  INTEGER NOT NULL,                  -- milliseconds
  place       TEXT    NOT NULL DEFAULT '',       -- as connections.place
  window_hash TEXT    NOT NULL DEFAULT '',       -- of what the page that pressed Connect keeps to itself
  verifier    TEXT    NOT NULL DEFAULT '',       -- enc:v1:, the proof key for a service that takes one, until the code is redeemed
  answer      TEXT    NOT NULL DEFAULT ''        -- what the service said on the way back, then the key it gave, encrypted, until the person who began says yes to it
);

-- A person's own calendar, read for whether they are in a meeting now
-- (services/calendars.js). One of each service per person, and theirs alone:
-- nobody else connects it or sees what it says beyond "In a meeting".
CREATE TABLE IF NOT EXISTS calendar_connections (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      TEXT    NOT NULL,                -- google_calendar | microsoft_calendar
  name          TEXT    NOT NULL DEFAULT '',     -- the address there, where the service says it
  credential    TEXT    NOT NULL,                -- enc:v1:, the keys. Never shown.
  status        TEXT    NOT NULL DEFAULT 'ok',   -- ok | reconnect
  status_reason TEXT    NOT NULL DEFAULT '',     -- a word of ours, never the service's own
  failures      INTEGER NOT NULL DEFAULT 0,      -- in a row, of the kind that may pass
  last_ok_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_calendar_connections_tenant ON calendar_connections (tenant_id);

-- When they are busy in the next 24 hours, and nothing else: no subject, no
-- place, nobody else who is there. Milliseconds. Replaced whole at each look.
CREATE TABLE IF NOT EXISTS calendar_busy (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id INTEGER NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  starts_at     INTEGER NOT NULL,
  ends_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calendar_busy ON calendar_busy (user_id, ends_at);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id   INTEGER NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  tenant_id     INTEGER NOT NULL,
  event         TEXT    NOT NULL,
  event_id      TEXT    NOT NULL,                -- the same on every retry, for de-duplicating
  payload       TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'pending', -- pending | delivered | failed
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT  NOT NULL DEFAULT (datetime('now')),
  response_code INTEGER,
  error         TEXT    NOT NULL DEFAULT '',
  delivered_at  TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON webhook_deliveries (endpoint_id, id);

-- An account's offices and teams (G35), for the directory, for finding people
-- and phones, and for the number a site's calls show (caller_id, added with the
-- parts of its address in db/index.js). A site's address is offered for a
-- phone put there and is never its 911 address until a person has said so for
-- that phone: a 911 address belongs to each phone (devices) alone.
CREATE TABLE IF NOT EXISTS sites (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  address     TEXT    NOT NULL DEFAULT '',
  main_number TEXT    NOT NULL DEFAULT '',
  notes       TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);
CREATE TABLE IF NOT EXISTS departments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  main_number TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);

-- Conference rooms (G32): a number people dial to talk together. The PINs
-- are stored encrypted (they are written into the switch's dialplan, so they
-- cannot be hashed). An optional host PIN marks the host; "wait for host"
-- holds everybody else on music until one joins.
CREATE TABLE IF NOT EXISTS conference_rooms (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number        TEXT    NOT NULL,
  name          TEXT    NOT NULL,
  pin           TEXT    NOT NULL DEFAULT '',
  host_pin      TEXT    NOT NULL DEFAULT '',
  wait_for_host INTEGER NOT NULL DEFAULT 0,
  max_members   INTEGER NOT NULL DEFAULT 20,
  announce_count INTEGER NOT NULL DEFAULT 1,
  status        TEXT    NOT NULL DEFAULT 'active',  -- active | disabled
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, number)
);

-- ------------------------------------------------------- business texting
--
-- Two-way texting from an account's own numbers (services/texting.js). The
-- messages themselves are rows in sms_messages with purpose 'texting' --
-- the same outbox every other text goes through -- so these tables hold only
-- what a conversation needs beside them.
--
-- **10DLC.** A US carrier delivers application texts from a local number
-- only when the business behind it (the brand) and what it sends (the
-- campaign) are registered with The Campaign Registry. A send from an
-- unregistered number is accepted and then filtered, silently. So the
-- registration state lives here and every send is checked against it.
--
-- status is ours, in plain words: not_started | pending | approved |
-- rejected. provider_status is the carrier's own word for it, kept so an
-- operator can see what Telnyx actually said.
CREATE TABLE IF NOT EXISTS sms_brands (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  mode            TEXT    NOT NULL DEFAULT 'telnyx',      -- telnyx | manual
  status          TEXT    NOT NULL DEFAULT 'not_started',
  reason          TEXT    NOT NULL DEFAULT '',
  provider_id     TEXT    NOT NULL DEFAULT '',            -- Telnyx brandId
  provider_status TEXT    NOT NULL DEFAULT '',
  entity_type     TEXT    NOT NULL DEFAULT 'PRIVATE_PROFIT',
  display_name    TEXT    NOT NULL DEFAULT '',
  company_name    TEXT    NOT NULL DEFAULT '',
  ein             TEXT    NOT NULL DEFAULT '',
  first_name      TEXT    NOT NULL DEFAULT '',
  last_name       TEXT    NOT NULL DEFAULT '',
  mobile_phone    TEXT    NOT NULL DEFAULT '',
  stock_symbol    TEXT    NOT NULL DEFAULT '',
  stock_exchange  TEXT    NOT NULL DEFAULT '',
  vertical        TEXT    NOT NULL DEFAULT '',
  website         TEXT    NOT NULL DEFAULT '',
  email           TEXT    NOT NULL DEFAULT '',
  phone           TEXT    NOT NULL DEFAULT '',
  street          TEXT    NOT NULL DEFAULT '',
  city            TEXT    NOT NULL DEFAULT '',
  state           TEXT    NOT NULL DEFAULT '',
  postal_code     TEXT    NOT NULL DEFAULT '',
  country         TEXT    NOT NULL DEFAULT 'US',
  submitted_at    TEXT,
  decided_at      TEXT,
  checked_at      TEXT,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sms_campaigns (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL DEFAULT '',
  mode            TEXT    NOT NULL DEFAULT 'telnyx',
  status          TEXT    NOT NULL DEFAULT 'not_started',
  reason          TEXT    NOT NULL DEFAULT '',
  provider_id     TEXT    NOT NULL DEFAULT '',            -- Telnyx campaignId
  provider_status TEXT    NOT NULL DEFAULT '',
  use_case        TEXT    NOT NULL DEFAULT 'CUSTOMER_CARE',
  description     TEXT    NOT NULL DEFAULT '',
  message_flow    TEXT    NOT NULL DEFAULT '',
  sample1         TEXT    NOT NULL DEFAULT '',
  sample2         TEXT    NOT NULL DEFAULT '',
  help_message    TEXT    NOT NULL DEFAULT '',
  opt_out_message TEXT    NOT NULL DEFAULT '',
  embedded_link   INTEGER NOT NULL DEFAULT 0,
  embedded_phone  INTEGER NOT NULL DEFAULT 0,
  age_gated       INTEGER NOT NULL DEFAULT 0,
  direct_lending  INTEGER NOT NULL DEFAULT 0,
  submitted_at    TEXT,
  decided_at      TEXT,
  checked_at      TEXT,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sms_campaigns_tenant ON sms_campaigns(tenant_id);

-- The form a toll-free number is verified with
-- (services/tollfree-verification.js): one per number, and the account's that
-- wrote it. `details` is the answers, by the names that service gives them;
-- `sent_details` is what Telnyx was last sent. Where the request stands is on
-- the number itself (dids.tollfree_status), which is what a send is checked
-- against. `revision` goes up with each save, so that what is sent is what
-- the person sending was looking at.
CREATE TABLE IF NOT EXISTS sms_tollfree_forms (
  did_id          INTEGER PRIMARY KEY REFERENCES dids(id) ON DELETE CASCADE,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  details         TEXT    NOT NULL DEFAULT '{}',
  revision        INTEGER NOT NULL DEFAULT 1,
  sent_details    TEXT    NOT NULL DEFAULT '{}',
  sent_at         TEXT,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sms_tollfree_forms_tenant ON sms_tollfree_forms(tenant_id);

-- Somebody who texted STOP to one of the account's numbers. Per account,
-- not per number: a person who asked a business to stop texting them asked
-- the business, and the carrier blocks the whole messaging profile anyway.
-- Removed only by that person texting START (or the carrier saying so).
CREATE TABLE IF NOT EXISTS sms_opt_outs (
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number       TEXT    NOT NULL,
  keyword      TEXT    NOT NULL DEFAULT '',
  source       TEXT    NOT NULL DEFAULT 'text',   -- text | carrier | admin
  did_id       INTEGER,
  opted_out_at TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, number)
);

-- Who may text from a number besides the account's administrators.
CREATE TABLE IF NOT EXISTS sms_number_people (
  did_id   INTEGER NOT NULL REFERENCES dids(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (did_id, user_id)
);

-- A picture (or other attachment) on a text, kept on disk beside the other
-- media. remote_url is where the carrier had it, for an inbound one that
-- could not be fetched.
CREATE TABLE IF NOT EXISTS sms_media (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id   INTEGER NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
  tenant_id    INTEGER,
  path         TEXT    NOT NULL DEFAULT '',
  content_type TEXT    NOT NULL DEFAULT '',
  bytes        INTEGER NOT NULL DEFAULT 0,
  remote_url   TEXT    NOT NULL DEFAULT '',
  status       TEXT    NOT NULL DEFAULT 'stored',  -- stored | remote | failed
  created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sms_media_message ON sms_media(message_id);

-- Carrier deliveries already handled, by the carrier's event id. A signed
-- delivery replayed inside the signature's five-minute window is still
-- correctly signed, so the signature alone does not stop it being acted on
-- twice; this does.
CREATE TABLE IF NOT EXISTS webhook_seen (
  source   TEXT NOT NULL,
  event_id TEXT NOT NULL,
  seen_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (source, event_id)
);

-- ------------------------------------------------------------- team chat
--
-- Messages between the people on an account (services/chat.js). What was
-- written is encrypted in `body`; who, when and in which conversation is not,
-- and neither is a conversation's name or topic.
--
-- kind is dm (two people, `dm_key` their ids, lowest first), group (the people
-- it was started with, and whoever is added) or channel. is_private is only
-- ever 0 on a channel: anybody on the account may join that one.
CREATE TABLE IF NOT EXISTS chat_conversations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            TEXT    NOT NULL,
  dm_key          TEXT    NOT NULL DEFAULT '',
  name            TEXT    NOT NULL DEFAULT '',
  topic           TEXT    NOT NULL DEFAULT '',
  is_private      INTEGER NOT NULL DEFAULT 1,
  archived_at     TEXT,
  last_message_id INTEGER,
  last_message_at TEXT,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_conversations_tenant ON chat_conversations(tenant_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_dm ON chat_conversations(tenant_id, dm_key) WHERE dm_key <> '';

-- Who is in a conversation, and so who may read it: nobody without a row here
-- with an empty left_at. from_message_id is the last message somebody added
-- later does not see.
CREATE TABLE IF NOT EXISTS chat_members (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT    NOT NULL DEFAULT 'member',  -- member | manager
  from_message_id INTEGER NOT NULL DEFAULT 0,
  last_read_id    INTEGER NOT NULL DEFAULT 0,
  notify          TEXT    NOT NULL DEFAULT 'all',     -- all | mentions | none
  hidden          INTEGER NOT NULL DEFAULT 0,
  left_at         TEXT,
  joined_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id);

-- body is encrypt(JSON.stringify({ t: text })) and never the bare text: a
-- person may type something that looks encrypted already. Empty once deleted.
-- author_name is for when the person is gone. client_key is the page's own
-- name for a message, so that one sent again after a lost answer is one message.
CREATE TABLE IF NOT EXISTS chat_messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name     TEXT    NOT NULL DEFAULT '',
  kind            TEXT    NOT NULL DEFAULT 'text',    -- text | system
  body            TEXT    NOT NULL DEFAULT '',
  reply_to        INTEGER,
  client_key      TEXT    NOT NULL DEFAULT '',
  edited_at       TEXT,
  deleted_at      TEXT,
  deleted_by      INTEGER,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages(conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_age ON chat_messages(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_messages_user ON chat_messages(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_client
  ON chat_messages(conversation_id, user_id, client_key) WHERE client_key <> '';

-- Who a message calls by name. user_id 0 is everybody in the conversation.
CREATE TABLE IF NOT EXISTS chat_mentions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL,
  message_id      INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL,
  UNIQUE (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_mentions_person ON chat_mentions(conversation_id, user_id, message_id);
CREATE INDEX IF NOT EXISTS idx_chat_mentions_tenant ON chat_mentions(tenant_id);

CREATE TABLE IF NOT EXISTS chat_reactions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction   TEXT    NOT NULL,                        -- one of REACTIONS in services/chat.js
  UNIQUE (message_id, user_id, reaction)
);
CREATE INDEX IF NOT EXISTS idx_chat_reactions_user ON chat_reactions(user_id);
CREATE INDEX IF NOT EXISTS idx_chat_reactions_tenant ON chat_reactions(tenant_id);
-- For looking through an account's messages newest first (services/chat-search.js).
CREATE INDEX IF NOT EXISTS idx_chat_messages_tenant ON chat_messages(tenant_id, id);

-- Files sent in chat (services/chat-files.js). The bytes are on disk, always
-- encrypted, at `path` under the chat folder; `name` is encrypted as a message
-- is. A file belongs to whoever is uploading it until it is sent with a
-- message, and from then on to whoever may read that message.
--
-- status: uploading, stored, held or removed. A held one was deleted with its
-- message while a legal hold covered it: nobody in the conversation is given it,
-- and it is there for the hold. A removed one keeps its size for a day, for
-- the most one person may upload in one, and its path until the file is really
-- gone.
CREATE TABLE IF NOT EXISTS chat_files (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL,
  message_id      INTEGER,
  user_id         INTEGER,
  name            TEXT    NOT NULL DEFAULT '',
  content_type    TEXT    NOT NULL DEFAULT '',
  bytes           INTEGER NOT NULL,
  sha256          TEXT    NOT NULL DEFAULT '',
  path            TEXT    NOT NULL,
  width           INTEGER NOT NULL DEFAULT 0,
  height          INTEGER NOT NULL DEFAULT 0,
  status          TEXT    NOT NULL DEFAULT 'uploading',
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_files_message ON chat_files(message_id);
CREATE INDEX IF NOT EXISTS idx_chat_files_conversation ON chat_files(conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_files_tenant ON chat_files(tenant_id, user_id);

-- Who could read what, and when: a row for each time somebody was in a
-- conversation, kept by the triggers in db/index.js and not by any route.
-- chat_members forgets it when somebody leaves and comes back, and altogether
-- when their login is deleted; a legal hold on a person has to know it still.
-- person_id is a login's number, which is never given out twice, and not a
-- reference, so that the row stays when the login goes.
CREATE TABLE IF NOT EXISTS chat_periods (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  person_id       INTEGER NOT NULL,
  name            TEXT    NOT NULL DEFAULT '',
  from_message_id INTEGER NOT NULL DEFAULT 0,
  until_id        INTEGER,                            -- the last one they could read; empty while they are in it
  joined_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  left_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_periods_person ON chat_periods(conversation_id, person_id);
CREATE INDEX IF NOT EXISTS idx_chat_periods_tenant ON chat_periods(tenant_id, person_id);

-- Legal holds (services/chat-retention.js). scope is account, person (what they
-- wrote and what they could read) or conversation; ref_id is which.
CREATE TABLE IF NOT EXISTS chat_holds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope       TEXT    NOT NULL,
  ref_id      INTEGER NOT NULL DEFAULT 0,
  reason      TEXT    NOT NULL,
  by_platform INTEGER NOT NULL DEFAULT 0,
  placed_by   TEXT    NOT NULL DEFAULT '',
  placed_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  released_by TEXT    NOT NULL DEFAULT '',
  released_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_holds_tenant ON chat_holds(tenant_id, released_at);

-- What a message said before it was changed or deleted. Written only while a
-- hold covers it, and gone when none does. body as in chat_messages.
CREATE TABLE IF NOT EXISTS chat_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  what       TEXT    NOT NULL,                        -- edited | deleted: what was done to it then
  body       TEXT    NOT NULL DEFAULT '',
  done_by    INTEGER,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_versions_message ON chat_versions(message_id);
CREATE INDEX IF NOT EXISTS idx_chat_versions_tenant ON chat_versions(tenant_id);

-- Copies of messages an administrator asked for (services/chat-export.js).
-- parts is a list of { file, bytes, sha256 }, encrypted on disk, and gone after
-- a week. status: building, ready, failed, or gone.
CREATE TABLE IF NOT EXISTS chat_exports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL,
  asked_by    TEXT    NOT NULL DEFAULT '',
  reason      TEXT    NOT NULL,
  scope       TEXT    NOT NULL,                       -- account | people | conversation
  ref_ids     TEXT    NOT NULL DEFAULT '[]',
  from_date   TEXT    NOT NULL DEFAULT '',
  to_date     TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'building',
  why         TEXT    NOT NULL DEFAULT '',
  messages    INTEGER NOT NULL DEFAULT 0,
  files       INTEGER NOT NULL DEFAULT 0,
  parts       TEXT    NOT NULL DEFAULT '[]',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  beat_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  ready_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_exports_tenant ON chat_exports(tenant_id, id);

-- What happened, by number and never in words, for a page that was away to ask
-- what it missed. user_id: only that person is told. Kept a week.
CREATE TABLE IF NOT EXISTS chat_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL,
  user_id         INTEGER,
  kind            TEXT    NOT NULL,  -- message | edited | deleted | reaction | conversation | read | removed
  ref_id          INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_events_tenant ON chat_events(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_events_age ON chat_events(created_at);

-- What somebody chose to show their colleagues about themselves
-- (services/presence.js): '', 'away' or 'dnd', a few words, and until when.
-- The row goes when that time comes or they clear it; there is no history.
CREATE TABLE IF NOT EXISTS presence_status (
  user_id   INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  manual    TEXT    NOT NULL DEFAULT '',
  text      TEXT    NOT NULL DEFAULT '',
  until     TEXT
);

-- Hot-desk sign-in calls that never got the PIN right, per extension, and the
-- lock that follows too many in a row (services/hotdesk.js). `blocked` marks
-- a call that arrived while locked, so a right PIN on it signs nobody in.
CREATE TABLE IF NOT EXISTS hotdesk_attempts (
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number       TEXT    NOT NULL,
  failures     INTEGER NOT NULL DEFAULT 0,
  last_at      TEXT,
  locked_until TEXT,
  blocked      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, number)
);

-- Voicemail PINs tried from a telephone in the last hour, by call, and the
-- locks that follow too many wrong ones (services/mailbox-lock.js). door is
-- 'own' (*97 on the mailbox's own line) or 'phone' (any other way in). By the
-- mailbox's number and not its row, because the number is what the switch has.
CREATE TABLE IF NOT EXISTS voicemail_pin_tries (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mailbox   TEXT    NOT NULL,
  door      TEXT    NOT NULL,
  call_id   TEXT    NOT NULL,
  tries     INTEGER NOT NULL DEFAULT 1,
  at        TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, mailbox, door, call_id)
);
-- locks counts them in a row, which is what makes the next one longer.
CREATE TABLE IF NOT EXISTS voicemail_pin_locks (
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mailbox      TEXT    NOT NULL,
  door         TEXT    NOT NULL,
  locks        INTEGER NOT NULL DEFAULT 1,
  locked_until TEXT    NOT NULL,
  told_at      TEXT,
  PRIMARY KEY (tenant_id, mailbox, door)
);

-- Named opening-hours schedules (services/schedules.js): "Boston office",
-- "Support line". Each has its own week, holidays and special days, time
-- zone ('' = the account's), open/closed button (written to the switch's
-- database as nightmode/schedule-<id>, like the account's), and optionally
-- its own place for callers while closed ('' = the account's after-hours
-- setting). Given to sites, departments, numbers, menus and queues through
-- their schedule_id columns; the account's own hours (business_hours,
-- holidays) stay the default for everything else.
CREATE TABLE IF NOT EXISTS schedules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  timezone    TEXT    NOT NULL DEFAULT '',
  override    TEXT    NOT NULL DEFAULT 'auto',
  closed_type TEXT    NOT NULL DEFAULT '',
  closed_id   INTEGER,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name)
);
-- A schedule's week: as business_hours, one row per open day.
CREATE TABLE IF NOT EXISTS schedule_hours (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  weekday     INTEGER NOT NULL,
  open_time   TEXT    NOT NULL DEFAULT '09:00',
  close_time  TEXT    NOT NULL DEFAULT '17:00',
  closed      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (schedule_id, weekday)
);
-- A schedule's holidays and special days: as holidays, closed all day or
-- open different hours on that date, optionally with their own destination.
CREATE TABLE IF NOT EXISTS schedule_holidays (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  on_date     TEXT    NOT NULL,
  recurring   INTEGER NOT NULL DEFAULT 0,
  closed      INTEGER NOT NULL DEFAULT 1,
  open_time   TEXT    NOT NULL DEFAULT '',
  close_time  TEXT    NOT NULL DEFAULT '',
  dest_type   TEXT    NOT NULL DEFAULT '',
  dest_id     INTEGER,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (schedule_id, on_date)
);
-- The one-time addresses a softphone is set up from by scanning a picture
-- (lib/setup-code.js). Only a fingerprint of each is kept, never the address.
-- One row per device: making another replaces it. The row outlives the code
-- by a week or more, so that the page can say when it was used and from where.
CREATE TABLE IF NOT EXISTS setup_codes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  device_id   INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  user_id     INTEGER,                      -- whose the device was then; a code dies when it changes hands
  code_hash   TEXT    NOT NULL UNIQUE,
  made_by     TEXT    NOT NULL DEFAULT '',
  expires_at  TEXT    NOT NULL,
  used_at     TEXT,
  used_ip     TEXT    NOT NULL DEFAULT '',
  used_agent  TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS setup_codes_by_device ON setup_codes(device_id);
-- Names and numbers everybody on an account may want to ring and that belong
-- to nobody on it: suppliers, the other branch, the front desk. Kept on the
-- Directory page, and sent to desk phones with the people when the account has
-- that on (services/phonebook.js). Not account_contacts, which are who the
-- operator writes to about the account and are nobody else's business.
CREATE TABLE IF NOT EXISTS shared_contacts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  number      TEXT    NOT NULL,             -- only what a phone can dial: digits, * and #
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS shared_contacts_by_tenant ON shared_contacts(tenant_id);
