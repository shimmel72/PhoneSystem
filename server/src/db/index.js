import Database from 'better-sqlite3';
import { guardConfigReads } from '../lib/config-safe.js';
import { encrypt } from '../lib/secrets.js';
import { randomPin } from '../lib/slug.js';
import { PIN_DIGITS } from '../lib/pins.js';
import { webSecret } from '../lib/slug.js';
import { STARTER_PHONE_MODELS } from '../data/phone-models.js';
import { starterFor, templateStanding } from '../lib/template-standing.js';
import { deviceCodecs, SHIPPED_DEVICE_CODECS } from '../lib/sip.js';
import { syncShippedSurcharges } from '../lib/surcharge-seed.js';
import { databasePath } from '../lib/db-path.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The same rule every tool uses; see lib/db-path.js.
const DB_PATH = databasePath();

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
// While the switch's configuration is being generated, nothing read from
// here can carry a line break or a dialplan expression. See lib/config-safe.js.
guardConfigReads(db);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Columns added to a table after it first shipped.
 *
 * schema.sql is all CREATE TABLE IF NOT EXISTS, which is a no-op on a
 * database that already has the table -- so editing a CREATE TABLE does
 * nothing for existing installs. Each later column needs an explicit ALTER.
 */
/**
 * Exported so a diagnostic can ask this database whether it has them, rather
 * than carrying its own copy of the list and going stale against this one.
 * See scripts/schema-check.mjs.
 */
export const ADDED_COLUMNS = [
  // Ownership of a line. Before this, extensions carried a person's name but
  // nothing recorded which login they belonged to.
  ['extensions', 'user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
  // Subscriptions moved from the account to the person holding it.
  ['users', 'plan_id', 'INTEGER REFERENCES plans(id) ON DELETE SET NULL'],
  // What the reseller pays the platform for one user on this plan.
  ['plans', 'wholesale_price_cents', 'INTEGER NOT NULL DEFAULT 0'],
  // Which earning model the reseller is on.
  ['resellers', 'reseller_plan_id', 'INTEGER REFERENCES reseller_plans(id) ON DELETE SET NULL'],
  // Kari's Law: who on site is told when someone dials 911.
  ['tenants', 'emergency_notify', "TEXT NOT NULL DEFAULT ''"],
  // Whether this account's calls may carry protected health information. Off
  // for every existing account, deliberately: turning it on changes what the
  // people there receive -- their voicemail stops arriving with the recording
  // attached -- and that is a conversation to have with them, not a surprise
  // to deliver in an upgrade.
  ['tenants', 'phi_mode', 'INTEGER NOT NULL DEFAULT 0'],
  // A second factor, on both login tables. Empty secret and 0 means the
  // account has none, which is every account until somebody enrols -- turning
  // it on for an estate from a migration would lock every one of them out.
  ['users', 'mfa_secret', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'mfa_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'mfa_backup_codes', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'mfa_enrolled_at', 'TEXT'],
  ['staff', 'mfa_secret', "TEXT NOT NULL DEFAULT ''"],
  ['staff', 'mfa_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['staff', 'mfa_backup_codes', "TEXT NOT NULL DEFAULT ''"],
  ['staff', 'mfa_enrolled_at', 'TEXT'],
  // An administrator took the authenticator off: the next sign-in sets up a
  // new one, whether or not this server asks that of everybody.
  ['users', 'mfa_must_enrol', 'INTEGER NOT NULL DEFAULT 0'],
  ['staff', 'mfa_must_enrol', 'INTEGER NOT NULL DEFAULT 0'],
  // This sign-in gave its text or backup code, and still has to set up an app.
  ['sessions', 'factor_shown', 'INTEGER NOT NULL DEFAULT 0'],
  // A second factor by text, as a channel beside the authenticator rather than
  // a replacement for it. Two columns and not one: the number is stored only
  // once a code sent to it has come back, so `mfa_sms_enabled` means "this
  // handset answered", and a number typed into a form means nothing until it
  // does. Storing the number without that distinction is how a typo becomes a
  // lockout nobody can explain.
  ['users', 'mfa_sms_number', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'mfa_sms_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'mfa_sms_verified_at', 'TEXT'],
  ['staff', 'mfa_sms_number', "TEXT NOT NULL DEFAULT ''"],
  ['staff', 'mfa_sms_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['staff', 'mfa_sms_verified_at', 'TEXT'],
  // A received fax is frequently the most sensitive document in the building,
  // and it was the one kind of stored media with neither a hash nor a
  // retention clock. Both arrive here.
  ['fax_messages', 'sha256', "TEXT NOT NULL DEFAULT ''"],
  ['fax_messages', 'deleted_at', 'TEXT'],
  ['fax_messages', 'deleted_by', "TEXT NOT NULL DEFAULT ''"],
  // 0 keeps them for ever, which is the behaviour every existing deployment
  // has today and is therefore the only safe default -- a migration that
  // started deleting faxes would be the worst possible way to learn this
  // shipped.
  ['tenants', 'fax_retention_days', 'INTEGER NOT NULL DEFAULT 0'],
  // A line key can now point at a thing rather than only at a number. The
  // number is still written to `value` -- it is what the phone dials, and
  // resolving a name at render time would silently break every key on the
  // fleet the moment somebody renamed a ring group -- but the pointer is what
  // the editor shows and what a rename follows.
  ['phone_keys', 'target_type', "TEXT NOT NULL DEFAULT ''"],
  ['phone_keys', 'target_id', 'INTEGER'],
  // Per-kind extras, as JSON: which pickup group, whether a park key takes the
  // next free slot or one particular one, and so on. A column each would be a
  // column per kind, and most kinds need none.
  ['phone_keys', 'options', "TEXT NOT NULL DEFAULT ''"],
  // Pickup groups had a name and no number, so there was no way to dial one in
  // particular -- *8 picked up any of yours and that was the whole feature.
  ['pickup_groups', 'number', "TEXT NOT NULL DEFAULT ''"],
  // Carrier provisioning for a location. Until these are set, the address is
  // recorded here and unknown to the carrier -- which means it would not
  // reach a PSAP.
  ['e911_locations', 'callback_number', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'provider', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'provider_address_id', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'provider_endpoint_id', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'sip_from_id', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'sip_geolocation_id', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'provider_error', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'provisioned_at', 'TEXT'],
  // Documents the losing carrier requires, and whether a number can move.
  ['port_orders', 'loa_document_id', "TEXT NOT NULL DEFAULT ''"],
  ['port_orders', 'invoice_document_id', "TEXT NOT NULL DEFAULT ''"],
  ['port_numbers', 'portable', 'INTEGER'],
  ['port_numbers', 'portability_note', "TEXT NOT NULL DEFAULT ''"],
  // When the carrier was last asked where an order is, so the status board
  // can say how old the answer it is showing actually is.
  ['port_orders', 'last_checked_at', 'TEXT'],
  // Queues gained the option surface app_queue actually has. Every default
  // here is the behaviour an existing queue already had, so a database that
  // predates them keeps working exactly as it did.
  ['queues', 'description', "TEXT NOT NULL DEFAULT ''"],
  ['queues', 'retry', 'INTEGER NOT NULL DEFAULT 5'],
  ['queues', 'ring_in_use', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'autofill', 'INTEGER NOT NULL DEFAULT 1'],
  ['queues', 'member_delay', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'penalty_limit', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'join_announce', "TEXT NOT NULL DEFAULT ''"],
  ['queues', 'announce_position_limit', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'announce_hold_time', "TEXT NOT NULL DEFAULT 'no'"],
  ['queues', 'announce_frequency', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'min_announce_frequency', 'INTEGER NOT NULL DEFAULT 15'],
  ['queues', 'announce_round_seconds', 'INTEGER NOT NULL DEFAULT 10'],
  ['queues', 'periodic_announce', "TEXT NOT NULL DEFAULT ''"],
  ['queues', 'periodic_announce_frequency', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'agent_announce', "TEXT NOT NULL DEFAULT ''"],
  ['queues', 'report_hold_time', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'max_callers', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'join_empty', "TEXT NOT NULL DEFAULT 'yes'"],
  ['queues', 'leave_when_empty', "TEXT NOT NULL DEFAULT 'no'"],
  ['queues', 'service_level', 'INTEGER NOT NULL DEFAULT 20'],
  ['queues', 'weight', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'overflow_type', "TEXT NOT NULL DEFAULT 'voicemail'"],
  ['queues', 'overflow_id', 'INTEGER'],
  ['queues', 'autopause', "TEXT NOT NULL DEFAULT 'no'"],
  ['queues', 'autopause_delay', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'record_calls', 'INTEGER NOT NULL DEFAULT 0'],
  ['queues', 'status', "TEXT NOT NULL DEFAULT 'active'"],
  ['queues', 'updated_at', "TEXT NOT NULL DEFAULT ''"],
  // One-touch recording: a person on the call deciding part-way through that
  // this one should be kept. Defaults to on, which changes nothing about what
  // is recorded automatically -- it only makes the feature code work.
  ['recording_settings', 'on_demand', "TEXT NOT NULL DEFAULT 'on'"],
  ['recording_settings', 'on_demand_code', "TEXT NOT NULL DEFAULT '*3'"],
  // Whether somebody on a recorded call may pause the recording (G44): for
  // card numbers and the like. Off until an account turns it on, because an
  // account that records for compliance may need every second on the file.
  ['recording_settings', 'pause_allowed', 'INTEGER NOT NULL DEFAULT 0'],
  // The key on a phone that does it, and after how many minutes a paused
  // recording starts again by itself. No key and never, until an account says.
  ['recording_settings', 'pause_code', "TEXT NOT NULL DEFAULT ''"],
  ['recording_settings', 'pause_resume_minutes', 'INTEGER NOT NULL DEFAULT 0'],
  // Turning a call recording into text, on request (G44). Off until an
  // account turns it on: the audio goes to the platform's transcription
  // provider, which is a decision for the account to make.
  ['recording_settings', 'transcription_allowed', 'INTEGER NOT NULL DEFAULT 0'],
  ['recordings', 'transcript', "TEXT NOT NULL DEFAULT ''"],
  ['recordings', 'transcript_status', "TEXT NOT NULL DEFAULT ''"],
  ['recordings', 'transcript_error', "TEXT NOT NULL DEFAULT ''"],
  ['recordings', 'transcript_provider', "TEXT NOT NULL DEFAULT ''"],
  ['recordings', 'transcribed_at', 'TEXT'],
  ['recordings', 'transcribed_by', "TEXT NOT NULL DEFAULT ''"],
  // How a recording came to exist, and who decided. Existing rows are all
  // automatic -- that was the only way to make one before this.
  ['recordings', 'trigger_type', "TEXT NOT NULL DEFAULT 'automatic'"],
  ['recordings', 'started_by', "TEXT NOT NULL DEFAULT ''"],
  // Caller name. `cnam_enabled` already existed as a flag nothing acted on;
  // these are the fields that make it mean something. `cnam_registered` is
  // deliberately separate from `cnam` -- see the comment on the table.
  ['dids', 'cnam', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'cnam_registered', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'cnam_status', "TEXT NOT NULL DEFAULT 'unset'"],
  ['dids', 'cnam_provider', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'cnam_provider_id', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'cnam_error', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'cnam_submitted_at', 'TEXT'],
  ['dids', 'cnam_registered_at', 'TEXT'],
  // The number an account presents when the line placing the call has none.
  ['tenants', 'default_outbound_cid', "TEXT NOT NULL DEFAULT ''"],
  // Where an account may dial. Both default to off, and both backfill that way
  // on an existing platform -- which is the safe direction: switching a
  // permission on is a decision somebody makes, switching it off retroactively
  // is a customer discovering their calls stopped working.
  ['tenants', 'international_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'premium_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  // What a line is for. Everything that exists today is a user line -- that
  // was the only kind there was -- so the default backfills correctly and
  // nothing changes behaviour.
  ['extensions', 'kind', "TEXT NOT NULL DEFAULT 'user'"],
  // How fax travels on an ATA. Empty on everything that carries speech.
  ['devices', 'fax_mode', "TEXT NOT NULL DEFAULT ''"],
  // Emailing a received fax on to somebody. Retries are tracked on the row
  // rather than in memory, so a restart mid-backoff does not either lose the
  // delivery or start hammering a mail server that is already struggling.
  ['fax_messages', 'delivery_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['fax_messages', 'delivery_next_attempt_at', 'TEXT'],
  ['fax_messages', 'delivered_at', 'TEXT'],
  // Emailing a quote to the prospect. Same shape as the fax delivery columns
  // and for the same reason -- the retry policy is shared, so the state it
  // reads and writes has to be too.
  ['quotes', 'delivery_status', "TEXT NOT NULL DEFAULT ''"],
  ['quotes', 'delivery_error', "TEXT NOT NULL DEFAULT ''"],
  ['quotes', 'delivery_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['quotes', 'delivery_next_attempt_at', 'TEXT'],
  ['quotes', 'emailed_at', 'TEXT'],
  ['quotes', 'emailed_to', "TEXT NOT NULL DEFAULT ''"],
  // The prospect's own link to read and answer a quote. No NOT NULL here:
  // every quote that predates this has no link, and null is the honest value
  // for that -- an empty string would collide under the unique index the
  // moment a second one existed.
  ['quotes', 'accept_token', 'TEXT'],
  ['quotes', 'link_issued_at', 'TEXT'],
  ['quotes', 'decided_by_name', "TEXT NOT NULL DEFAULT ''"],
  ['quotes', 'decided_ip', "TEXT NOT NULL DEFAULT ''"],
  // Where the service is billed. Decides the tax on the quote, and travels
  // to the account when the quote is converted.
  ['quotes', 'billing_state', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'billing_state', "TEXT NOT NULL DEFAULT ''"],
  // What was actually negotiated. Without this a quoted discount reaches
  // nothing: the account bills at plan list price and the deal somebody
  // signed is not the deal they get.
  ['tenants', 'discount_pct', 'REAL NOT NULL DEFAULT 0'],
  // How many seats the deal was for. Kept so an account opened from a quote
  // can say how much of what was sold has actually been provisioned --
  // otherwise "40 seats" lives only in a quote nobody looks at again.
  ['tenants', 'sold_seats', 'INTEGER NOT NULL DEFAULT 0'],
  // How many expiry nudges a prospect has had. A counter rather than a table
  // of dates, because the only question asked of it is "have they had this
  // one yet".
  ['quotes', 'reminders_sent', 'INTEGER NOT NULL DEFAULT 0'],
  ['quotes', 'last_reminded_at', 'TEXT'],
  // What a tax rate is a measure of, and whether anybody has checked it.
  ['tax_rates', 'basis', "TEXT NOT NULL DEFAULT 'sales-tax proxy'"],
  ['tax_rates', 'verified_at', 'TEXT'],
  ['tax_rates', 'verified_by', "TEXT NOT NULL DEFAULT ''"],
  // What a flat-margin reseller earns per subscribed user per month. On the
  // reseller and not on the agreement because it is negotiated per reseller
  // -- one platform-wide figure would make the agreement unusable for
  // everybody it was not set for.
  ['resellers', 'margin_cents', 'INTEGER NOT NULL DEFAULT 0'],
  // The day a reseller went onto Co-Op. Invoices issued before it were
  // billed under whatever came before, when the reseller may have collected
  // the money themselves, and earn nothing here.
  ['resellers', 'coop_since', 'TEXT'],
  // The platform's own direct sales, kept as a reseller so its customers have
  // somewhere to live. It earns nothing and is never paid; see
  // setHouse in services/reseller-payouts.js. At most one, and none until the operator says.
  ['resellers', 'house', 'INTEGER NOT NULL DEFAULT 0'],
  ['resellers', 'house_since', 'TEXT'],
  // Since when this reseller is emailed each payout statement; empty is not
  // at all, which is every reseller there was before this existed.
  ['resellers', 'statement_emails_since', 'TEXT'],
  // The platform plan a reseller's own plan is built on, and therefore what
  // they pay the platform for it. Without this a reseller-created plan had a
  // wholesale of zero, so on a markup agreement -- retail minus wholesale --
  // the reseller kept the entire price and the platform earned nothing.
  ['plans', 'source_plan_id', 'INTEGER REFERENCES plans(id) ON DELETE SET NULL'],
  // Whether a reseller's technical staff may also see and set prices. Off by
  // default: the role exists to do the technical work without the commercial
  // side, and a default of on would make the distinction decorative.
  ['users', 'can_price', 'INTEGER NOT NULL DEFAULT 0'],
  // Which door this account comes in by. `portal` is somebody who administers
  // the system; `phone` is somebody who has an extension and will sign in to
  // the desktop app. They are different populations that happened to share a
  // table, and sharing a login screen made the difference invisible.
  //
  // Same table on purpose: a phone account is the seat, it holds plan_id, and
  // it is what billing counts. Moving them out would move what a seat is.
  ['users', 'account_kind', "TEXT NOT NULL DEFAULT 'portal'"],
  // What answers when this extension is dialled. Everything that exists today
  // rings the devices on the line -- that was the only thing an extension
  // could do -- so the default backfills every existing row correctly and no
  // dialplan changes shape because of this.
  ['extensions', 'assigned_type', "TEXT NOT NULL DEFAULT 'user'"],
  ['extensions', 'assigned_id', 'INTEGER'],
  ['extensions', 'assigned_value', "TEXT NOT NULL DEFAULT ''"],
  // The carrier's own record of this trunk. Without it the portal cannot tell
  // a trunk it provisioned from one somebody typed in by hand, and every
  // subsequent save would try to create another connection with the same name.
  ['trunks', 'provider_connection_id', "TEXT NOT NULL DEFAULT ''"],
  // How the carrier's half came to exist: created here, adopted from one that
  // already had this name, or never attempted. Worth keeping, because
  // adopting means the portal could not read the password and the trunk needs
  // one filled in by hand.
  ['trunks', 'provider_state', "TEXT NOT NULL DEFAULT ''"],
  // The Telnyx connection this account's numbers terminate on. One per
  // customer and never shared: a connection is where calls for its numbers
  // arrive, so two accounts on one connection means one account's inbound
  // calls reaching the other's switch configuration.
  ['tenants', 'telnyx_connection_id', "TEXT NOT NULL DEFAULT ''"],
  // Which phone_models row builds this handset's provisioning file. The
  // vendor and model columns beside it are free text describing the hardware;
  // this is the thing that can actually be rendered.
  ['devices', 'phone_model_id', 'INTEGER REFERENCES phone_models(id) ON DELETE SET NULL'],

  // ---- serving provisioning files to the phones themselves ---------------
  //
  // The secret in the provisioning URL. Per account rather than platform-wide
  // so one customer's URL can be revoked without re-provisioning every phone
  // on the switch, and so a URL handed to a customer's installer reaches only
  // their own handsets. Empty means this account has no provisioning URL at
  // all, which is the default: a URL that hands out SIP passwords should
  // exist because somebody asked for it.
  ['tenants', 'provisioning_token', "TEXT NOT NULL DEFAULT ''"],
  // Whether phones may fetch at any time, or only inside a window somebody
  // opened. Off by default -- see devices.provisioning_until.
  ['tenants', 'provisioning_always', 'INTEGER NOT NULL DEFAULT 0'],
  // When this handset stops being served, as an ISO timestamp. NULL is
  // closed. The window is what makes the URL safe to have: a phone being
  // installed needs to fetch for the next few minutes, not forever, and a
  // permanent URL is a permanent way to read a SIP password.
  ['devices', 'provisioning_until', 'TEXT'],
  // The last fetch: when, from where, and what said it was. Together they are
  // how you tell a phone that provisioned itself from somebody walking the
  // URL, and the only record that a handset ever collected its file.
  ['devices', 'provisioned_at', 'TEXT'],
  ['devices', 'provisioned_ip', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'provisioned_agent', "TEXT NOT NULL DEFAULT ''"],
  // The MAC that fetch was for, which stops being the row's own when another
  // handset is put on it. '' on a row that fetched before this was kept and
  // whose MAC has not changed since: the fetch was by the MAC it has.
  ['devices', 'provisioned_mac', "TEXT NOT NULL DEFAULT ''"],
  // The password for the handset's own web interface, encrypted.
  //
  // Per device and generated, never typed and never shared. A password set
  // from a template is one password on every handset the platform provisions,
  // living in a file any device on that network can fetch -- which is why the
  // starter templates left the phone's admin password alone for so long. One
  // per device removes both halves of that: the file each phone fetches is
  // only ever its own, and knowing one tells you nothing about the next.
  //
  // Empty means a phone provisioned before this existed, or one whose row was
  // written by something that does not know about it. Backfilled below rather
  // than left to chance: an empty one would render as a blank password into
  // the config file, and a handset told its admin password is the empty
  // string is a handset nobody can log into.
  ['devices', 'web_password', "TEXT NOT NULL DEFAULT ''"],
  // Optional HTTP credentials for the fetch itself, for deployments that keep
  // the URL permanently available. Encrypted like every other secret the
  // switch has to present rather than verify.
  ['devices', 'provisioning_user', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'provisioning_password', "TEXT NOT NULL DEFAULT ''"],
  // The number on the sticker underneath the phone, which Yealink's console
  // calls the Machine ID. Their RPS device form takes MAC *and* this, and a
  // handset built before 2018 will not accept a redirection without it -- so
  // for anything the portal registers with a vendor cloud it is part of
  // identifying the hardware, not an optional note.
  ['devices', 'serial_number', "TEXT NOT NULL DEFAULT ''"],
  // The same thing one level up, for the vendor's redirection service.
  //
  // Both Yealink clouds hold credentials on the *server entry*, which is per
  // URL -- and the URL carries the account's provisioning token, so there is
  // exactly one entry per account however many handsets it has. A per-device
  // credential cannot be expressed there: the first phone registered would set
  // the entry's password and every later phone would be sent that one, present
  // it, and be refused, because the fetch is checked against the row for the
  // MAC that asked. Only the first phone on each account would ever provision.
  //
  // So the credential the vendor is given is the account's. A device's own
  // credential still works and is still preferred for anything the portal
  // hands out directly.
  ['tenants', 'provisioning_user', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'provisioning_password', "TEXT NOT NULL DEFAULT ''"],
  // When a vendor's cloud first accepted a registration carrying the
  // credential above. NULL means nothing recorded it being handed to anybody,
  // which is what lets a registration that failed give back a credential it
  // minted -- and what stops it doing so once another registration has sent
  // the same one. NULL on every account that predates this, which is right:
  // only a credential a call minted itself is ever given back.
  ['tenants', 'provisioning_sent_at', 'TEXT'],
  // The Poly ZTP profile that points at this customer, by the name a person
  // gave it in Poly's console, and the provisioning login it was made with.
  // Poly's API can neither make a profile nor show one, so this is somebody's
  // word that it exists. Empty on every account until then, and no Poly phone
  // is registered while it is.
  ['tenants', 'poly_profile', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'poly_profile_login', "TEXT NOT NULL DEFAULT ''"],
  // What Poly and Grandstream ask for beyond an ID and a secret. See schema.sql.
  ['redirect_accounts', 'login_name', "TEXT NOT NULL DEFAULT ''"],
  ['redirect_accounts', 'login_secret', "TEXT NOT NULL DEFAULT ''"],
  // Whether this handset's MAC has been registered with the vendor's
  // redirection service, so a phone shipped to a site nobody can reach still
  // finds its way here. '' means never attempted; the error is kept because
  // the failure -- a MAC the vendor does not recognise, a key for the wrong
  // region -- is the kind that is otherwise discovered only when a customer
  // plugs a phone in and it comes up blank.
  // '' | pending | registered | failed | blocked | removed. `removed` is the
  // one nothing automatic acts on -- see REDIRECT_REMOVED in device-redirect.js.
  ['devices', 'redirect_status', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'redirect_error', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'redirect_at', 'TEXT'],
  // When this handset last asked for its file and was turned away, and why.
  //
  // Kept on the device rather than only in the audit log because it answers
  // the question somebody actually has -- "is the phone even reaching us?" --
  // and without it a phone knocking every sixty seconds and being refused is
  // indistinguishable on screen from a phone that has never tried. That is a
  // real state: the window closes on the first fetch, so the second boot is
  // refused by design, and the only trace was a log line nobody reads.
  ['devices', 'refused_at', 'TEXT'],
  ['devices', 'refused_reason', "TEXT NOT NULL DEFAULT ''"],

  // ---- what a person's profile needs, and had nowhere to live -------------
  //
  // How long their phones ring before the call goes to voicemail. It was
  // hard-coded in the generated dialplan, so "it goes to voicemail too fast"
  // had no answer anywhere in the portal.
  ['extensions', 'ring_timeout', 'INTEGER NOT NULL DEFAULT 20'],
  // The person's own timezone. voicemail_boxes has one for stamping messages;
  // this is for them, and defaults to the account's when blank.
  ['extensions', 'timezone', "TEXT NOT NULL DEFAULT ''"],
  // A line once had a 911 location of its own here. It is gone: a 911 address
  // belongs to a device and to nothing else -- see REMOVED_COLUMNS.
  // Recording retention and who is told, per person. The account-wide policy
  // says whether to record; these say what happens to it afterwards.
  ['extensions', 'recording_retention_days', 'INTEGER NOT NULL DEFAULT 0'],
  ['extensions', 'recording_notify_email', "TEXT NOT NULL DEFAULT ''"],
  ['extensions', 'recording_notify_sms', "TEXT NOT NULL DEFAULT ''"],
  // Voicemail: how long messages are kept, whether they are transcribed, and
  // where a notification goes. 0 days means keep them until the box is full,
  // which is what every mailbox did before this.
  ['voicemail_boxes', 'retention_days', 'INTEGER NOT NULL DEFAULT 0'],
  ['voicemail_boxes', 'transcribe', 'INTEGER NOT NULL DEFAULT 0'],
  ['voicemail_boxes', 'sms_notify', "TEXT NOT NULL DEFAULT ''"],
  // The account's own default, so retention is a decision an administrator
  // makes once rather than per mailbox. Recording already had one on
  // recording_settings; voicemail had nothing, so 90 days was a constant in
  // the code that nobody could see or change.
  //
  // A person's own setting still wins. -1 on the person means "follow this",
  // which is a different answer from 0 -- 0 is "never", chosen deliberately,
  // and the two must not collapse into each other: reading an existing 0 as
  // "follow the account" would start deleting audio somebody had explicitly
  // asked to keep, once, quietly, on upgrade.
  ['tenants', 'voicemail_retention_days', 'INTEGER NOT NULL DEFAULT 90'],
  // Whether the person the message was left for was actually told about it.
  //
  // A separate axis from `status`, for the same reason a fax has one: a
  // message can arrive perfectly and still never reach the person waiting for
  // it, and those are different failures with different fixes. One is a
  // switch problem, the other is a mail problem, and a single column would
  // have made the second look like the first.
  //
  // '' means there is nobody to tell -- the mailbox has no address. Anything
  // else is pending | sent | filed | failed | skipped.
  ['voicemail_messages', 'delivered_to', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'delivery_status', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'delivery_error', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'delivery_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['voicemail_messages', 'delivery_next_attempt_at', 'TEXT'],
  ['voicemail_messages', 'delivered_at', 'TEXT'],
  // Transcription, on the same principle as delivery: the outcome is recorded
  // rather than inferred from an empty `transcript`. "No text" and "we could
  // not read it" and "this mailbox does not ask for one" are three different
  // answers, and a customer who sees a message with no transcript is owed the
  // right one.
  ['voicemail_messages', 'transcript_status', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'transcript_error', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'transcript_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['voicemail_messages', 'transcript_provider', "TEXT NOT NULL DEFAULT ''"],
  // When the recording was found gone from the switch. Its words go a week
  // after that (services/private-words.js).
  ['voicemail_messages', 'missing_at', 'TEXT'],
  // What zone this person reads times in.
  //
  // Every timestamp the API returns is UTC, and the portal was rendering all
  // of them in whatever zone the *browser* happened to be in. That is right
  // often enough to hide how wrong it is the rest of the time: a support
  // technician in Denver reading a Boston customer's call history is looking
  // at times two hours off the ones the customer is describing down the
  // phone, and nothing on the screen suggests the two are different.
  //
  // Empty means "follow the account", which is the more useful default for a
  // phone system -- the office's zone is the one calls happen in. Both login
  // tables get it, because staff read the same screens.
  ['users', 'timezone', "TEXT NOT NULL DEFAULT ''"],
  ['staff', 'timezone', "TEXT NOT NULL DEFAULT ''"],
  // Which of an owner's decks actually prices their calls.
  //
  // There was no way to say. defaultDeckFor() took `LIMIT 1` with no ORDER BY,
  // which is fine while every owner has exactly one deck and undefined the
  // moment one has two -- the deck that prices a reseller's calls would be
  // whatever SQLite happened to return, and it could change between queries.
  // Nothing surfaced that, so the first person to add a second deck would have
  // priced their customers by coin toss.
  //
  // Defaults to 1 so every existing deck stays in effect exactly as it is
  // today; the backfill below picks a winner where that leaves an owner with
  // more than one.
  ['rate_decks', 'active', 'INTEGER NOT NULL DEFAULT 1'],
  // Where a caller goes when they press 0 rather than leaving a message.
  //
  // One per account rather than per mailbox: it is "who answers the phone
  // here", which is a fact about the company, and a per-mailbox version is a
  // field a hundred people each leave blank. Empty means the escape is off
  // and 0 is ignored, which is what every mailbox did before this.
  //
  // Same shape as a DID destination -- extension | ring_group | queue | ivr --
  // so it resolves through destinationNumber() and cannot drift from how
  // every other destination on the platform is named.
  ['tenants', 'operator_type', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'operator_id', 'INTEGER'],
  // Where a timed-out parked call goes when the person who parked it does not
  // answer being rung back.
  //
  // Its own setting because Asterisk's answer is to hang up on the caller.
  // With comebacktoorigin=yes, res_parking creates one extension in
  // `park-dial` -- `Dial(<parker>,<comebackdialtime>)`, priority 1 and no
  // priority 2 -- so a parker who has walked away means the caller holds for
  // the full parking time, hears a phone ring out, and is cut off in silence.
  // Verified on a live switch: `dialplan show park-dial` is one priority.
  //
  // Defaults to the account's operator, i.e. wherever pressing 0 goes. That
  // is the closest thing to what a receptionist would do with a call nobody
  // claimed, and an account with no operator set falls back to a spoken
  // apology and a clean hangup -- never silence.
  ['park_groups', 'no_answer_type', "TEXT NOT NULL DEFAULT 'operator'"],
  ['park_groups', 'no_answer_id', 'INTEGER'],
  // Who passed this message on, when it did not come from the caller direct.
  //
  // Worth storing rather than inferring: the caller id on a forwarded message
  // is the person who originally rang, which is the useful fact and also the
  // one that makes a forward indistinguishable from a call you missed. The
  // recipient is owed both halves.
  ['voicemail_messages', 'forwarded_by', "TEXT NOT NULL DEFAULT ''"],
  // Whether this number is registered for messaging with the carrier.
  //
  // Not the same as owning it, and the difference is invisible: a US long code
  // that has not been registered for messaging will accept a send and deliver
  // nothing -- carriers filter on the sending number, and the API reports
  // success either way. Off by default, so a number is used for texts only
  // once somebody says it is ready.
  ['dids', 'sms_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  // How a voicemail notification text went, on the same three-column pattern
  // as the email: what was tried, what came back, and how many times.
  ['voicemail_messages', 'sms_to', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'sms_status', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'sms_error', "TEXT NOT NULL DEFAULT ''"],
  ['voicemail_messages', 'sms_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  // The state tax that rides on top of wholesale for this account, resolved
  // and written when its trunk is created.
  //
  // A snapshot, not a lookup, and that is the point of storing it at all.
  // Every account is priced from the one wholesale deck, so what a minute
  // costs to carry differs between two accounts only by where they are
  // billed. Reading the tax table live would mean correcting a typo in a rate
  // silently re-costed every call ever placed from that state; writing it once
  // means an account is costed at the rate that was in force when it was set
  // up, and moving it is a re-rate somebody asked for.
  //
  // tax_state is empty when no rate was found -- distinct from billing_state,
  // which records where the account is regardless of whether the table has a
  // rate for it. tax_set_at is what says the question has been asked at all,
  // so an account provisioned before this existed is told apart from one whose
  // state genuinely resolved to nothing.
  ['tenants', 'tax_state', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'tax_pct', 'REAL NOT NULL DEFAULT 0'],
  ['tenants', 'tax_set_at', 'TEXT'],
  // State tax on the carrier cost of one call, kept beside the cost rather
  // than folded into it. Two accounts in two states pay the same wholesale
  // rate for the same call and cost different amounts to carry; with one
  // column there is nothing on the row to say which part is which.
  ['cdrs', 'tax_cents', 'REAL NOT NULL DEFAULT 0'],
  // Which line the call belongs to, so somebody's own call history can be
  // asked for.
  //
  // Neither src nor dst answers that for an external call, and the app's
  // Recents tab was asking exactly that question. On an inbound PSTN call src
  // is the outside caller and dst is the DID they dialled -- the answering
  // extension appears in no column at all -- so `src = ? OR dst = ?` with
  // somebody's extension matched none of their incoming calls. Outbound is
  // the mirror: the dialplan rewrites CALLERID(num) to the account's
  // presented number before the call leaves, so src is a DID too. Internal
  // calls matched on both ends, which is why the tab looked like it worked.
  //
  // Resolved at ingest with recording-store's resolveExtension(), which the
  // recordings path has used correctly all along -- it prefers the
  // destination channel on an inbound call, because Channel is the trunk leg
  // there and the extension is on the other one.
  ['cdrs', 'line_extension', "TEXT NOT NULL DEFAULT ''"],
  // What makes a record the same record whether it arrived over the manager
  // interface or out of the switch's local file (services/cdr-backfill.js).
  // Empty on rows written before it existed.
  ['cdrs', 'cdr_key', "TEXT NOT NULL DEFAULT ''"],
  // The daily international and premium limit (services/toll-guard.js). Each
  // NULL follows the platform's setting; a block is the account's
  // international and premium calling switched off until somebody unblocks it.
  ['tenants', 'toll_limit_cents', 'INTEGER'],
  ['tenants', 'toll_limit_minutes', 'INTEGER'],
  ['tenants', 'toll_auto_block', 'INTEGER'],
  ['tenants', 'toll_blocked_at', 'TEXT'],
  ['tenants', 'toll_blocked_reason', "TEXT NOT NULL DEFAULT ''"],
  // The account's day somebody unblocked it: not blocked again that day.
  ['tenants', 'toll_unblocked_on', "TEXT NOT NULL DEFAULT ''"],
  // The daily limit on every outside call (services/spend-guard.js), the same
  // way: NULL follows the platform's, and a block is calls to outside numbers
  // stopped until somebody lets them go on.
  ['tenants', 'spend_limit_cents', 'INTEGER'],
  ['tenants', 'spend_limit_minutes', 'INTEGER'],
  ['tenants', 'spend_auto_block', 'INTEGER'],
  ['tenants', 'spend_blocked_at', 'TEXT'],
  ['tenants', 'spend_blocked_reason', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'spend_unblocked_on', "TEXT NOT NULL DEFAULT ''"],
  // A caller who rang in and was sent on to an outside number by a menu, a
  // group or a receptionist: the number they were sent to and what that leg
  // costs at the platform's rates. The record itself is an inbound call and
  // stays one, on the customer's history and on their bill.
  ['cdrs', 'sent_out', "TEXT NOT NULL DEFAULT ''"],
  ['cdrs', 'sent_out_cents', 'REAL NOT NULL DEFAULT 0'],
  // The switch's one number for everything that belongs together: a call that
  // rings twelve phones and is then passed on is many records and one of these
  // (services/call-watch.js). Empty where the portal did not hear the call.
  ['cdrs', 'linkedid', "TEXT NOT NULL DEFAULT ''"],
  // Whether a webhook may carry the words of a text, off unless ticked; whether
  // the message waiting to go is stored encrypted, which one with words is; and
  // until when it is worth sending, for a ringing phone (services/webhooks.js).
  ['webhook_endpoints', 'include_words', 'INTEGER NOT NULL DEFAULT 0'],
  ['webhook_deliveries', 'sealed', 'INTEGER NOT NULL DEFAULT 0'],
  ['webhook_deliveries', 'expires_at', 'TEXT'],
  // A connected service that gives keys for half an hour: one renews at a time.
  // And a call that went out to a CRM without an answer, which is looked for
  // there before it is sent again (services/connectors/).
  ['connections', 'lease_until', 'INTEGER NOT NULL DEFAULT 0'],
  ['connections', 'lease_by', "TEXT NOT NULL DEFAULT ''"],
  ['connector_jobs', 'unsure', 'INTEGER NOT NULL DEFAULT 0'],
  // Which of a service's own addresses is the customer's: the name in front of
  // .zendesk.com, or of a data centre of Zoho's. A name and never an address (services/connectors/providers/).
  ['connections', 'place', "TEXT NOT NULL DEFAULT ''"],
  ['connector_logins', 'place', "TEXT NOT NULL DEFAULT ''"],
  ['connector_logins', 'answer', "TEXT NOT NULL DEFAULT ''"],
  ['connector_logins', 'window_hash', "TEXT NOT NULL DEFAULT ''"],
  // The proof key a service such as Salesforce is given with the code, encrypted.
  ['connector_logins', 'verifier', "TEXT NOT NULL DEFAULT ''"],
  // Whether the carrier's caller verification may refuse a call, or only label
  // it. The switch could not read the result until December 2026, so every
  // account with the spam filter on had a setting that did nothing, and it must
  // not start refusing their callers by itself: 0 until the settings are saved.
  ['spam_settings', 'verification_acts', 'INTEGER NOT NULL DEFAULT 0'],
  // The call a receptionist conversation was part of, so that what the agent's
  // own leg says replaces what the call's record said (services/ai-usage.js).
  ['usage_events', 'call_id', "TEXT NOT NULL DEFAULT ''"],
  // And the agent's channel in it, which a caller who is put through to a
  // receptionist by somebody else has in their record too, under another call.
  ['usage_events', 'channel', "TEXT NOT NULL DEFAULT ''"],
  // Where a caller goes when the menu runs out of patience with them.
  //
  // A menu answers two things besides the digits on it: somebody who pressed
  // something that is not an option, and somebody who pressed nothing at all.
  // Both used to be hung up on once the retries were spent -- which is the one
  // outcome no receptionist would ever choose, and it was not configurable.
  //
  // Stored as the same JSON shape an option carries ({dest_type, dest_id,
  // dest_value}) rather than as three columns each, so there is exactly one
  // description of what a destination is and the resolver cannot be given a
  // shape it does not understand. Empty means hang up, which is what every
  // menu did before this, so an upgrade changes nothing until somebody sets
  // one.
  ['ivrs', 'timeout_dest', "TEXT NOT NULL DEFAULT ''"],
  ['ivrs', 'invalid_dest', "TEXT NOT NULL DEFAULT ''"],
  // "Press star to hear this again." A key that replays the menu rather than
  // counting as a wrong one. Empty is the menu having no such key, which is
  // every menu made before this.
  ['ivrs', 'repeat_digit', "TEXT NOT NULL DEFAULT ''"],
  // How long a key that starts an extension waits for more digits before
  // it answers. Two seconds on every existing menu rather than the switch's
  // five, because five is the stall that made menus look deaf.
  ['ivrs', 'digit_timeout', 'INTEGER NOT NULL DEFAULT 2'],
  // What the reseller pays the platform for a number, beside what they charge
  // for it. A dollar, the figure the pricing model assumes, until somebody
  // sets it; numbers were never billed at all before this, so nobody's
  // earnings move by more than a dollar a number.
  ['dids', 'wholesale_price_cents', 'INTEGER NOT NULL DEFAULT 100'],
  // When this mailbox's PIN was last set in the portal.
  //
  // A column of its own rather than reusing updated_at, which moves when
  // somebody edits a mailbox name or an email address. The two are compared
  // against the mtime of the switch's own secret.conf to decide which side
  // changed the PIN more recently, and an unrelated save outranking a real
  // handset change would revert somebody's PIN for them.
  //
  // Null means nobody has changed it since the mailbox was created, which is
  // why a handset change always wins over a seeded PIN.
  ['voicemail_boxes', 'pin_changed_at', 'TEXT'],
  // When this login's password last changed, so a session issued before it
  // stops working.
  //
  // Nothing used to end a session early. A token was good for its full 12
  // hours whatever happened to the account behind it, which is exactly wrong
  // in the one situation a password gets changed for: somebody realises they
  // have been phished, changes it, and the person who phished them keeps the
  // session they already stole until it expires on its own.
  //
  // Null on every existing row, which reads as "no password change to be
  // older than" -- so an upgrade signs nobody out.
  ['users', 'password_changed_at', 'TEXT'],
  ['staff', 'password_changed_at', 'TEXT'],
  // Whether the person was ever told their account exists.
  //
  // Nothing used to email them at all, so an administrator adding twenty staff
  // had twenty people to chase by hand -- and from the portal, somebody who
  // was never told looked identical to somebody who had been told and had not
  // bothered. Recorded rather than assumed for that reason: mail can be
  // absent, refused or bounced, and each of those is a different thing to do
  // about it.
  //
  //   ''       -- created before this existed, or nothing attempted yet
  //   sent     -- a mail server accepted it
  //   filed    -- written to the outbox by the file driver; nothing carried it
  //   skipped  -- no mail transport configured on this platform
  //   failed   -- tried and refused; welcome_error says what came back
  ['users', 'welcome_status', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'welcome_error', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'welcome_at', 'TEXT'],
  // The temporary password an administrator gave them, sealed, until they
  // first sign in or choose their own -- so the phone-ready email can carry
  // the password the apps are signed in to with. See routes/profiles.js.
  ['users', 'temp_password', "TEXT NOT NULL DEFAULT ''"],
  // The same three on staff, because a reseller's owner login is created in
  // that table rather than users -- and a reseller admin who was never told
  // their account exists is the one person on the platform most likely to
  // have nobody else to ask.
  ['staff', 'welcome_status', "TEXT NOT NULL DEFAULT ''"],
  ['staff', 'welcome_error', "TEXT NOT NULL DEFAULT ''"],
  ['staff', 'welcome_at', 'TEXT'],
  // The assistant the portal manages at the speech provider, and whether it
  // matches the row. In ADDED_COLUMNS as well as the schema because the table
  // itself shipped one commit earlier -- CREATE TABLE IF NOT EXISTS will not
  // add columns to a table that already exists.
  ['ai_receptionists', 'managed_assistant_id', "TEXT NOT NULL DEFAULT ''"],
  // When a MAC waiting to be forgotten at its vendor was last tried, so the
  // drain can give a share of each pass to what has waited longest.
  ['redirect_orphans', 'tried_at', 'TEXT'],
  ['ai_receptionists', 'agent_sync', "TEXT NOT NULL DEFAULT ''"],
  ['ai_receptionists', 'agent_sync_error', "TEXT NOT NULL DEFAULT ''"],
  ['ai_receptionists', 'agent_synced_at', 'TEXT'],
  // Where the switch dials to reach the agent, on a provider that gives each
  // assistant an address of its own (Telnyx: ai@<subdomain>.sip.telnyx.com).
  // Arranged by the sync and recorded here so the dialplan is a plain string.
  ['ai_receptionists', 'agent_sip_uri', "TEXT NOT NULL DEFAULT ''"],
  // A reseller's own brand beyond name and colour (lib/brand.js): the logo
  // they uploaded (its type; the file is in brand/ beside the database) and
  // the web address their customers sign in at. Empty on every reseller
  // until somebody sets them, which leaves every page as it was.
  ['resellers', 'logo_type', "TEXT NOT NULL DEFAULT ''"],
  ['resellers', 'logo_updated_at', 'TEXT'],
  ['resellers', 'custom_domain', "TEXT NOT NULL DEFAULT ''"],
  // Sites and departments (G35): where somebody works and which team, for the
  // company directory and for finding people and phones. Neither is a 911
  // address, which is set on each phone and nowhere else.
  ['users', 'site_id', 'INTEGER'],
  ['users', 'department_id', 'INTEGER'],
  ['users', 'job_title', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'site_id', 'INTEGER'],
  // A site's own caller ID, and its address in the parts a 911 address has.
  // Empty on every site an update finds, which leaves every call as it was.
  // The address is never a phone's 911 address by itself: it is offered, and
  // a person says for each phone whether it is there (services/site-address.js).
  // site_check is what they last said, or 'ask' from the moment the phone was
  // put on the site.
  ['sites', 'caller_id', "TEXT NOT NULL DEFAULT ''"],
  ['sites', 'street', "TEXT NOT NULL DEFAULT ''"],
  ['sites', 'unit', "TEXT NOT NULL DEFAULT ''"],
  ['sites', 'city', "TEXT NOT NULL DEFAULT ''"],
  ['sites', 'state', "TEXT NOT NULL DEFAULT ''"],
  ['sites', 'postal_code', "TEXT NOT NULL DEFAULT ''"],
  ['sites', 'country', "TEXT NOT NULL DEFAULT 'US'"],
  ['devices', 'site_check', "TEXT NOT NULL DEFAULT ''"],
  // The rest of what the agent at Telnyx can be told -- model, voice,
  // transcription, tools and the rest -- as JSON in Telnyx's shape.
  ['ai_receptionists', 'agent_settings', "TEXT NOT NULL DEFAULT ''"],
  // How many times one call may be handed on before it is cut off somewhere
  // definite.
  //
  // Routing is a graph the customer draws and nothing stops them drawing a
  // cycle: a menu whose "press 2" is a ring group whose no-answer fallback is
  // that menu. Each hop is individually correct, so nothing refuses the save
  // -- and there is no hop count in Asterisk to stop it either. The caller
  // hears the greeting, the ringing, the greeting, the ringing, until they
  // give up; the channel is held the whole time, and on a metered trunk it is
  // money. Nothing in the portal would ever mention it.
  //
  // 0 disables the cap, for the account that has a legitimate deep tree and
  // knows what it is doing.
  ['tenants', 'max_hops', 'INTEGER NOT NULL DEFAULT 15'],
  // Where a call that hits the cap goes. Empty means play a message and hang
  // up, which is the honest default: a loop means the routing is wrong, and
  // dropping the caller into a mailbox nobody checks hides it.
  ['tenants', 'hop_limit_type', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'hop_limit_id', 'INTEGER'],
  // Night mode.
  //
  // `auto` follows the business_hours table. `open` and `closed` are a person
  // overriding it -- closing early for a funeral, staying open for a deadline
  // -- and that override is deliberately not rendered into the dialplan: it
  // lives in Asterisk's own database, set over AMI, so pressing the button
  // takes effect on the next call rather than on the next config sync.
  // Somebody closing the office early cannot wait for a cron job.
  ['tenants', 'night_mode', "TEXT NOT NULL DEFAULT 'auto'"],
  // Where a call goes while the office is closed. Empty means carry on to
  // wherever the number normally goes, which is what every account did before
  // this existed -- so switching hours on without choosing a destination
  // changes nothing rather than silently swallowing calls.
  ['tenants', 'after_hours_type', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'after_hours_id', 'INTEGER'],
  // How many people on the account may hold a subscription. NULL is no
  // limit. Set by the platform or the reseller, never by the account.
  ['tenants', 'max_subscriptions', 'INTEGER'],
  // What the tax tool needs that an invoice did not keep: which state it was
  // taxed in, how much of the tax was the per-line 911 fee, how many seats
  // it billed, and what each line was worth at wholesale. Rows from before
  // these columns are read as estimates and said to be.
  ['invoices', 'tax_state', "TEXT NOT NULL DEFAULT ''"],
  ['invoices', 'e911_cents', 'INTEGER NOT NULL DEFAULT 0'],
  ['invoices', 'seats', 'INTEGER NOT NULL DEFAULT 0'],
  ['invoice_items', 'wholesale_cents', 'REAL NOT NULL DEFAULT 0'],
  // Itemised surcharges (tax_surcharges): which states use them in place of
  // the single percentage, and the county and city an account, a quote and an
  // invoice are taxed in -- a county surcharge needs a county.
  ['tax_rates', 'itemised', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'billing_county', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'billing_city', "TEXT NOT NULL DEFAULT ''"],
  ['quotes', 'billing_county', "TEXT NOT NULL DEFAULT ''"],
  ['quotes', 'billing_city', "TEXT NOT NULL DEFAULT ''"],
  ['invoices', 'tax_county', "TEXT NOT NULL DEFAULT ''"],
  ['invoices', 'tax_city', "TEXT NOT NULL DEFAULT ''"],
  // Billing on the day of the month an account's service began rather than
  // on the first: the day service was first assigned, which is the account's
  // billing day from then on, and the last period the automatic run dealt
  // with -- so an invoice deleted on purpose is not made again an hour later.
  ['tenants', 'service_start', 'TEXT'],
  ['tenants', 'billing_auto_through', 'TEXT'],
  // Card payments through a processor (services/payments.js). The card
  // itself is never here: an account has the processor's id for it, and a
  // saved card and a payment each carry the processor's id for themselves.
  // Autopay is the account's consent to be charged, with the day it was
  // given -- an invoice from before that day is not charged on the strength
  // of it. An invoice remembers how it came to be (the automatic run or a
  // person), whether its account has been told about it, and how trying to
  // collect it has gone.
  ['tenants', 'processor_customer_id', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'autopay', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'autopay_since', 'TEXT'],
  ['payment_methods', 'processor_id', "TEXT NOT NULL DEFAULT ''"],
  ['payments', 'processor_id', 'TEXT'],
  // Which processor each of those ids belongs to. An id is only good at the
  // company that issued it, so when the processor changes, what the old one
  // holds is kept as a record and not used.
  ['tenants', 'processor_customer_of', "TEXT NOT NULL DEFAULT ''"],
  ['payment_methods', 'processor', "TEXT NOT NULL DEFAULT ''"],
  ['payments', 'processor', "TEXT NOT NULL DEFAULT ''"],
  ['payments', 'refunds_payment_id', 'INTEGER'],
  ['invoices', 'origin', "TEXT NOT NULL DEFAULT ''"],
  ['invoices', 'notified_at', 'TEXT'],
  ['invoices', 'pay_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['invoices', 'pay_error', "TEXT NOT NULL DEFAULT ''"],
  ['invoices', 'pay_attempted_at', 'TEXT'],
  ['invoices', 'pay_next_at', 'TEXT'],
  // What a paged leg leaves behind: which group paged it, where its audio
  // was being sent, where its SIP came from, and whether the audio was
  // encrypted. The first three are the diagnosis of a silent page.
  ['call_quality', 'group_id', 'INTEGER'],
  ['call_quality', 'rtp_dest', "TEXT NOT NULL DEFAULT ''"],
  ['call_quality', 'sip_remote', "TEXT NOT NULL DEFAULT ''"],
  ['call_quality', 'secure', 'INTEGER'],
  // Long-term storage for recordings past their retention date.
  //
  // Off by default and deliberately so: it is a paid add-on, and switching it
  // on for an existing account would start charging them for something they
  // did not ask for. Off, retention behaves exactly as it always has.
  ['recording_settings', 'archive_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  // How long an archived copy is kept. 0 is indefinitely, which is a real
  // answer for an account keeping recordings for a regulator -- and an
  // expensive one, which is why the page says what it costs.
  ['recording_settings', 'archive_retention_days', 'INTEGER NOT NULL DEFAULT 0'],
  // What the account pays, per gigabyte per month. Set by whoever sells to
  // them; 0 means nobody has priced it yet, and the archive page says so
  // rather than implying the storage is free.
  ['recording_settings', 'archive_price_cents_per_gb', 'INTEGER NOT NULL DEFAULT 0'],
  // Where the audio went, and when. Kept separate from `path` so a restore
  // knows both ends of the move, and so a row can be read as "this is
  // archived" rather than inferred from a status alone.
  ['recordings', 'archive_path', "TEXT NOT NULL DEFAULT ''"],
  ['recordings', 'archived_at', 'TEXT'],
  // Which installation of the mobile app registers as this device.
  //
  // An identifier the app generates once and keeps, so signing in again on
  // the same handset returns the credential that handset already has rather
  // than minting another. Without it every sign-in would leave a new
  // endpoint behind, all of them ringing, none of them revocable by anybody
  // who could tell which was which.
  //
  // Empty for every device that is not a mobile app install, which is why it
  // is not unique on its own -- see the partial index in migrate().
  ['devices', 'install_id', "TEXT NOT NULL DEFAULT ''"],
  // The app's "Call controller" switch: an app that takes the line's calls
  // in place of the handsets on it. See ringable() in services/asterisk.js.
  ['devices', 'call_controller', 'INTEGER NOT NULL DEFAULT 0'],
  // Do Not Disturb for one device: an app that does not ring while the rest
  // of the line does. See ringable() in lib/ring-set.js.
  ['devices', 'dnd', 'INTEGER NOT NULL DEFAULT 0'],
  // When the app last asked for its configuration. Distinct from
  // last_seen_at, which is the SIP registration: an app can be signed in and
  // not registered, and that difference is the whole of "why is my phone not
  // ringing".
  ['devices', 'app_seen_at', 'TEXT'],
  // Where this device has actually been seen from, so the SIP jail can tell
  // our own phones from a scanner -- see lib/known-addresses.js. contact_ip
  // is the address of its registered contact, written when the switch reports
  // it registered; app_seen_ip is the address the app last reached the
  // portal from, written beside app_seen_at. Empty is never seen, or seen
  // only under a host name.
  ['devices', 'contact_ip', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'app_seen_ip', "TEXT NOT NULL DEFAULT ''"],
  // Why a device is switched off, while it is: 'signed_out' when the person
  // signed out on the app, and signing in again is meant to bring it back;
  // 'admin' when somebody switched it off on the Devices page, and signing in
  // must not undo that. See deviceForInstall() in lib/mobile.js.
  //
  // Empty for every device switched off before this existed. Nobody recorded
  // why those were, so they keep the behaviour they had: signing in on the
  // app turns them back on.
  ['devices', 'disabled_by', "TEXT NOT NULL DEFAULT ''"],
  // The session an app install is signed in by, so that the install is signed
  // out when the session ends however it ends, and not only when the app says
  // goodbye. See signOutInstallsOf() in lib/mobile.js.
  ['devices', 'session_id', "TEXT NOT NULL DEFAULT ''"],

  // ---- what a ring group does when nobody picks up, and when everyone is busy
  //
  // Three settings that only make sense together, so they arrived together.
  //
  // ring_timeout_enabled decides whether ring_time is applied at all. A group
  // could only ever ring for a fixed time and then give up, which is wrong for
  // the case somebody always wants it for: a small office where the call
  // should keep ringing until a human picks it up rather than landing in a
  // mailbox nobody empties. Defaults to 1, which is exactly what every
  // existing group already does.
  ['ring_groups', 'ring_timeout_enabled', 'INTEGER NOT NULL DEFAULT 1'],
  // How many callers may wait when every member is busy. 0 keeps the old
  // behaviour -- a busy group sends the caller straight to the fallback -- so
  // nothing starts holding people because a column appeared.
  ['ring_groups', 'max_waiting', 'INTEGER NOT NULL DEFAULT 0'],
  // Seconds after a member's call ends before that member is rung again. 0 is
  // off, and off is what every group did before this. The complaint it exists
  // for is the phone ringing while somebody is still writing down what the
  // last caller said.
  ['ring_groups', 'wrap_up_seconds', 'INTEGER NOT NULL DEFAULT 0'],
  // Keys a caller may press while the announcement plays -- what turns a ring
  // group into a small menu. Same shape as an IVR's options, validated by the
  // same code. Empty is every group that was not made into one.
  ['ring_groups', 'options', "TEXT NOT NULL DEFAULT '[]'"],
  ['ring_groups', 'menu_timeout', 'INTEGER NOT NULL DEFAULT 5'],
  // What the handset did with the last call wake -- see /mobile/wake-receipt.
  ['push_tokens', 'last_wake_id', "TEXT NOT NULL DEFAULT ''"],
  ['push_tokens', 'last_wake_at', 'TEXT'],
  ['push_tokens', 'last_wake_report', "TEXT NOT NULL DEFAULT ''"],
  ['push_tokens', 'last_wake_reported_at', 'TEXT'],
  ['push_tokens', 'last_receipt_attempt_at', 'TEXT'],
  ['push_tokens', 'last_receipt_attempt_error', "TEXT NOT NULL DEFAULT ''"],
  // A wake the app never answered, as the switch saw it.
  ['push_tokens', 'last_wake_missed_at', 'TEXT'],
  // When the app last handed the token over itself; see savePushToken.
  ['push_tokens', 'confirmed_at', 'TEXT'],
  // What became of a 911 call, or a 933 test, itself -- beside what became of
  // its on-site notice, which is all the row used to say. Here as well as in
  // the schema because the table shipped before these did. Empty on every
  // existing row, which the Emergency page reads as "not known": nothing
  // recorded whether those calls connected, and saying they did would be a
  // guess. See recordEmergencyCallFailure in services/emergency-notice.js.
  ['emergency_calls', 'call_outcome', "TEXT NOT NULL DEFAULT ''"],
  ['emergency_calls', 'call_status', "TEXT NOT NULL DEFAULT ''"],
  ['emergency_calls', 'call_cause', "TEXT NOT NULL DEFAULT ''"],
  ['emergency_calls', 'call_reason', "TEXT NOT NULL DEFAULT ''"],
  ['emergency_calls', 'call_alerted_at', 'TEXT'],
  ['emergency_calls', 'call_alert_error', "TEXT NOT NULL DEFAULT ''"],
  // The callback number of a 911 call. Three columns on the location: who
  // chose the number on file ('typed' by a person, 'rule' by the portal, ''
  // on every row from before this, where nobody can say), and the number and
  // the name the carrier was given with the endpoint it holds -- which stay
  // as they were at the carrier until the phone is registered again, and are
  // what its 933 recording reads back. One on the call's own row: the number
  // a dispatcher would have rung back. Here as well as in the schema because
  // both tables shipped before these did. Empty everywhere to begin with,
  // which every reader takes as "not recorded": see emergencyCallback and
  // callbackState in services/e911.js.
  ['e911_locations', 'callback_source', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'registered_callback', "TEXT NOT NULL DEFAULT ''"],
  ['e911_locations', 'registered_name', "TEXT NOT NULL DEFAULT ''"],
  ['emergency_calls', 'callback_number', "TEXT NOT NULL DEFAULT ''"],
  // A 911 call found late in the switch's own records, because the portal was
  // not listening when it was placed. See services/late-emergency.js.
  ['emergency_calls', 'recorded_late_at', 'TEXT'],
  ['emergency_calls', 'late_notified_at', 'TEXT'],
  // The operator's messages about a 911 call, by text as well as by email.
  ['emergency_calls', 'operator_texted_at', 'TEXT'],
  ['emergency_calls', 'operator_text_error', "TEXT NOT NULL DEFAULT ''"],
  ['emergency_calls', 'call_texted_at', 'TEXT'],
  ['emergency_calls', 'call_text_error', "TEXT NOT NULL DEFAULT ''"],
  // Cancelling an account instead of deleting it: the day it took effect,
  // why, when it was recorded and by whom. Empty on every account that has
  // not been cancelled, which is every account until somebody presses
  // Cancel. See services/account-closure.js.
  ['tenants', 'cancelled_on', 'TEXT'],
  ['tenants', 'cancel_reason', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'cancelled_at', 'TEXT'],
  ['tenants', 'cancelled_by', "TEXT NOT NULL DEFAULT ''"],
  // The contract the account was sold on: when it began and for how many
  // months (0 is month to month; NULL is nobody has said). The renewal date
  // is worked out from these two, not stored -- see contractRenewsOn. And
  // when a trial ends, which is shown and acts on nothing by itself.
  ['tenants', 'contract_start', 'TEXT'],
  ['tenants', 'contract_term_months', 'INTEGER'],
  // How many months the contract renews for by itself when its term is up.
  // NULL, on every account until somebody ticks it: nothing renews, and the
  // account is shown as out of term. See services/contracts.js.
  ['tenants', 'contract_renew_months', 'INTEGER'],
  ['tenants', 'trial_ends', 'TEXT'],
  // One-time charges, credits, proration and usage on an invoice (see
  // services/account-billing.js). Which account credit an invoice line or a
  // payment used, so what is left of the credit can be worked out; and what
  // a plan charges for usage, which is nothing until the platform sets it:
  // a plan has always been all-inclusive, and an update must not start
  // billing anybody's calls.
  ['invoice_items', 'credit_id', 'INTEGER'],
  ['payments', 'credit_id', 'INTEGER'],
  // The payments row that moved money off an invoice into this credit, when
  // the credit is the customer's own money: what they paid beyond a bill, or
  // had paid on one that was voided. NULL for every other credit.
  ['account_credits', 'from_payment_id', 'INTEGER'],
  // The payment this row takes back: one recorded by hand that should not
  // have been (services/payment-corrections.js). The row it takes back stays.
  ['payments', 'undoes_payment_id', 'INTEGER'],
  ['plans', 'usage_billed', 'INTEGER NOT NULL DEFAULT 0'],
  ['plans', 'call_markup_pct', 'REAL NOT NULL DEFAULT 0'],
  ['plans', 'ai_minute_cents', 'INTEGER NOT NULL DEFAULT 0'],
  ['plans', 'transcription_minute_cents', 'INTEGER NOT NULL DEFAULT 0'],
  // Calling restricted for non-payment: outside calls refused, emergency and
  // relay calls and everything inbound untouched (services/collections.js).
  // A flag beside the status rather than a new status, so 'suspended' and
  // everything that reads the status mean what they meant. 0 on every
  // account, and an account at 0 is rendered for the switch exactly as it
  // was. Who set it ('auto' for the collections run, else the login's
  // address), when, and why.
  ['tenants', 'calling_restricted', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'restricted_at', 'TEXT'],
  ['tenants', 'restricted_by', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'restricted_reason', "TEXT NOT NULL DEFAULT ''"],
  // What a tax exemption kept off an invoice (services/tax-exemptions.js):
  // the tax not charged, and the sentence the invoice carries saying under
  // which certificate. 0 and '' on every invoice made without one, which is
  // every invoice there is until somebody records an exemption.
  ['invoices', 'tax_exempt_cents', 'INTEGER NOT NULL DEFAULT 0'],
  ['invoices', 'tax_exemption', "TEXT NOT NULL DEFAULT ''"],
  // Supervisor listen / whisper / barge on queue and line calls. Off until an
  // account administrator switches it on, having read the notice about
  // consent; see services/queue-dialplan.js.
  ['tenants', 'monitoring_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  // A person who may monitor calls without being an account administrator.
  ['users', 'can_monitor', 'INTEGER NOT NULL DEFAULT 0'],
  // Conditional forwarding, find-me and simultaneous ring, per line (see
  // lib/forwarding.js). Empty is off, and a line with all of them empty is
  // rendered for the switch exactly as before.
  ['extensions', 'forward_busy', "TEXT NOT NULL DEFAULT ''"],
  ['extensions', 'forward_noanswer', "TEXT NOT NULL DEFAULT ''"],
  ['extensions', 'forward_unavailable', "TEXT NOT NULL DEFAULT ''"],
  ['extensions', 'followme_to', "TEXT NOT NULL DEFAULT ''"],
  ['extensions', 'followme_seconds', 'INTEGER NOT NULL DEFAULT 20'],
  ['extensions', 'simring_to', "TEXT NOT NULL DEFAULT ''"],
  // Whoever answers the find-me or ring-together number outside has to press 1
  // before the caller is put through. Off, so that a line which rang a mobile
  // before this existed goes on doing exactly that; routes/extensions.js
  // switches it on for a number set up from now on.
  ['extensions', 'forward_confirm', 'INTEGER NOT NULL DEFAULT 0'],
  // *72 / *73 / *78 / *79 from the phone. Off until the account switches
  // them on.
  ['tenants', 'star_codes_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  // The account's own hold music for calls put on hold, and an announcement
  // played before after-hours routing: '' (the switch's default / nothing)
  // until somebody picks an uploaded file. See services/media.js.
  ['tenants', 'moh_class', "TEXT NOT NULL DEFAULT ''"],
  ['tenants', 'after_hours_prompt', "TEXT NOT NULL DEFAULT ''"],
  // The browser phone (lib/softphone.js). Off for the account and off for
  // every person until an account administrator switches each on: a browser
  // phone is a new way into the account's lines and a new place a 911 call
  // can come from, so nobody is given one by an upgrade.
  ['tenants', 'softphone_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'softphone_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  // The web page of their own for ordinary people (lib/personal-portal.js).
  // Off for every account, and empty on a person is "as the account".
  // portal_password_at is when they chose the password themselves for use on
  // the web; empty means the next web sign-in asks them to.
  ['tenants', 'personal_portal', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'personal_portal', 'INTEGER'],
  ['users', 'portal_password_at', 'TEXT'],
  // Whether the operator lets this account connect a staff directory while
  // directory_access is 'chosen' (lib/platform-settings.js). Ignored otherwise.
  ['tenants', 'directory_allowed', 'INTEGER NOT NULL DEFAULT 0'],
  // 'directory' while a login is off because the staff directory switched it
  // off; only such a login may the directory switch on again. Here as well as
  // in the schema for a database made before it.
  ['scim_people', 'off_by', "TEXT NOT NULL DEFAULT ''"],
  // SAML sign-on beside OpenID (routes/sso.js, lib/saml.js). public_id is
  // random and is what the provider's addresses carry; idp_certs is a JSON
  // list of the provider's public certificates, at most four. issuer stays
  // empty on a SAML row, so that an older version reads it as not set up and
  // people sign in with their passwords.
  ['tenant_sso', 'public_id', "TEXT NOT NULL DEFAULT ''"],
  ['tenant_sso', 'idp_entity_id', "TEXT NOT NULL DEFAULT ''"],
  ['tenant_sso', 'idp_sso_url', "TEXT NOT NULL DEFAULT ''"],
  ['tenant_sso', 'idp_certs', "TEXT NOT NULL DEFAULT ''"],
  ['tenant_sso', 'idp_metadata_url', "TEXT NOT NULL DEFAULT ''"],
  ['tenant_sso', 'idp_metadata_at', 'TEXT'],
  ['tenant_sso', 'email_attribute', "TEXT NOT NULL DEFAULT ''"],
  // The last test sign-in's result, and what the daily check last told the
  // administrators (expiring certificates, changed metadata), as JSON.
  ['tenant_sso', 'saml_test', "TEXT NOT NULL DEFAULT ''"],
  ['tenant_sso', 'saml_notice', "TEXT NOT NULL DEFAULT ''"],
  ['sso_logins', 'kind', "TEXT NOT NULL DEFAULT 'oidc'"],
  ['sso_logins', 'request_id', "TEXT NOT NULL DEFAULT ''"],
  ['sso_logins', 'is_test', 'INTEGER NOT NULL DEFAULT 0'],
  // A login made for somebody at their first single sign-on, where the
  // account's administrator switched that on, at most so many a day; and when
  // the administrators were last sent the day's list. An exchange code is
  // either for signing in or, for such a person, for their set-password link.
  ['tenant_sso', 'create_people', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenant_sso', 'create_limit', 'INTEGER NOT NULL DEFAULT 25'],
  ['tenant_sso', 'people_summary_at', 'TEXT'],
  ['sso_exchanges', 'kind', "TEXT NOT NULL DEFAULT 'signin'"],
  // Who is calling, on the person's open page while their phone rings
  // (services/ring-notice.js). Each person switches it on for themselves.
  ['users', 'ring_notice', 'INTEGER NOT NULL DEFAULT 0'],
  // Whether "In a call" is shown in Microsoft Teams for this person, where their
  // account shows it at all (services/connectors/microsoft.js). Each person can switch it off.
  ['users', 'teams_presence', 'INTEGER NOT NULL DEFAULT 1'],
  // Whether the account's people may connect a browser that places their calls
  // from any web page (lib/calling-browsers.js).
  ['tenants', 'browser_calling', 'INTEGER NOT NULL DEFAULT 0'],
  ['sessions', 'password_due', 'INTEGER NOT NULL DEFAULT 0'],
  // When the holder of a browser phone accepted the notice about 911 from a
  // browser, and which wording they accepted. Empty until they have; the
  // phone does not connect before it.
  ['devices', 'webrtc_notice_at', 'TEXT'],
  ['devices', 'webrtc_notice_version', "TEXT NOT NULL DEFAULT ''"],
  // Which browser a browser phone was last connected in, by a name that
  // browser made up for itself. It alone connects by itself after a reload.
  // Empty until somebody presses Connect, and again after Disconnect.
  ['devices', 'webrtc_browser', "TEXT NOT NULL DEFAULT ''"],
  // The company directory on desk phones (services/phonebook.js): 0 never
  // turned on, 1 on, 2 turned off again. Off for every account an update
  // finds, so no phone's file changes until somebody asks for it. Polycom has
  // a switch of its own because the list replaces the contacts on the phone.
  ['tenants', 'phonebook', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'phonebook_poly', 'INTEGER NOT NULL DEFAULT 0'],
  // When this phone last read the list.
  ['devices', 'phonebook_at', 'TEXT'],
  // Business texting (services/texting.js). Off until the platform turns it
  // on for an account: every text is billed, and a number that texts before
  // its 10DLC registration is approved is filtered by the carriers anyway.
  // The daily limit is the platform's; how long conversations are kept is
  // the account's.
  ['tenants', 'texting_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'texting_daily_limit', 'INTEGER NOT NULL DEFAULT 200'],
  ['tenants', 'texting_retention_days', 'INTEGER NOT NULL DEFAULT 365'],
  // Set the first time texting is turned on and never cleared: an account
  // that has had it keeps the stricter notice-sender rule (senderFor).
  ['tenants', 'texting_used', 'INTEGER NOT NULL DEFAULT 0'],
  // Team chat (services/chat.js). Two switches, and both start off: the
  // platform makes it available to an account, and then the account's own
  // administrator turns it on. The rest is the administrator's: how long
  // something written can be changed (0 is never), whether people may take back
  // their own, and who may start a channel (everyone | admins).
  ['tenants', 'chat_allowed', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'chat_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'chat_edit_minutes', 'INTEGER NOT NULL DEFAULT 1440'],
  ['tenants', 'chat_user_delete', 'INTEGER NOT NULL DEFAULT 1'],
  ['tenants', 'chat_who_creates', "TEXT NOT NULL DEFAULT 'everyone'"],
  // Files in chat: the administrator's switch, and how much of the disk the
  // platform gives the account for them.
  ['tenants', 'chat_send_files', 'INTEGER NOT NULL DEFAULT 1'],
  ['tenants', 'chat_storage_mb', 'INTEGER NOT NULL DEFAULT 5120'],
  // Whether a message is said on the phone app too, by whom and never what.
  ['tenants', 'chat_phone_notices', 'INTEGER NOT NULL DEFAULT 1'],
  // Showing who is available (services/presence.js). Empty until an
  // administrator has said, and until then it goes with chat.
  ['tenants', 'presence_enabled', 'INTEGER'],
  // How many days messages are kept, 0 for as long as nobody deletes them,
  // and when that was last made shorter: nothing goes until a day after.
  ['tenants', 'chat_retention_days', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'chat_retention_set_at', 'TEXT'],
  // Whoever wrote it, by a number that stays when the login is deleted.
  ['chat_messages', 'author_id', 'INTEGER'],
  // Hot desking (services/hotdesk.js). Off until an administrator turns it
  // on; the sign-out time is "HH:MM" in the account's zone, '' for none.
  ['tenants', 'hotdesk_enabled', 'INTEGER NOT NULL DEFAULT 0'],
  ['tenants', 'hotdesk_signout_time', "TEXT NOT NULL DEFAULT ''"],
  // A phone anybody on the account can sign in to; and who is, since when.
  // extension_id stays the phone's own line throughout -- its 911 identity
  // is worked out from it -- and the signed-in line is kept here beside it.
  ['devices', 'hotdesk', 'INTEGER NOT NULL DEFAULT 0'],
  ['devices', 'hotdesk_extension_id', 'INTEGER REFERENCES extensions(id) ON DELETE SET NULL'],
  ['devices', 'hotdesk_signed_in_at', 'TEXT'],
  // The key positions saved from the Keys screen, comma separated. Grandstream
  // keys were chosen here for a long time and never sent to the phone, so a
  // position is only written into its file once somebody has saved it since;
  // see keysGrandstream. Empty for every phone an update finds.
  ['devices', 'keys_saved', "TEXT NOT NULL DEFAULT ''"],
  // Test phones (services/test-phones.js): which phone the row stands in for,
  // and when it is taken away again. Empty on every device that is a phone.
  ['devices', 'virtual_phone', "TEXT NOT NULL DEFAULT ''"],
  ['devices', 'virtual_until', 'TEXT'],
  // Opening-hours schedules (services/schedules.js): which named schedule a
  // site, department, number, menu or queue follows. NULL is "none of its
  // own", which is what every existing row has, so nothing changes until a
  // schedule is given to something.
  ['sites', 'schedule_id', 'INTEGER REFERENCES schedules(id) ON DELETE SET NULL'],
  ['departments', 'schedule_id', 'INTEGER REFERENCES schedules(id) ON DELETE SET NULL'],
  ['dids', 'schedule_id', 'INTEGER REFERENCES schedules(id) ON DELETE SET NULL'],
  ['ivrs', 'schedule_id', 'INTEGER REFERENCES schedules(id) ON DELETE SET NULL'],
  ['queues', 'schedule_id', 'INTEGER REFERENCES schedules(id) ON DELETE SET NULL'],
  // Which registered campaign a local number sends under, and -- for a
  // toll-free number, which has no campaign -- its own verification.
  ['dids', 'sms_campaign_id', 'INTEGER'],
  ['dids', 'tollfree_status', "TEXT NOT NULL DEFAULT 'not_started'"],
  ['dids', 'tollfree_reason', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'tollfree_request_id', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'tollfree_mode', "TEXT NOT NULL DEFAULT 'manual'"],
  ['dids', 'tollfree_checked_at', 'TEXT'],
  // Telnyx's own word for it, as sms_brands keeps the registry's.
  ['dids', 'tollfree_provider_status', "TEXT NOT NULL DEFAULT ''"],
  // The carrier's answer to "send this number's texts under that campaign".
  ['dids', 'sms_assignment_status', "TEXT NOT NULL DEFAULT ''"],
  // The messaging profile the carrier has the number on, as last read from
  // it. '' with a checked time is "on none", which cannot send; '' without
  // one is "nobody has asked yet".
  ['dids', 'messaging_profile_id', "TEXT NOT NULL DEFAULT ''"],
  ['dids', 'messaging_profile_checked_at', 'TEXT'],
  // When a sole proprietor's one-time code was last texted to them.
  ['sms_brands', 'code_sent_at', 'TEXT'],
  // The outbox learns to hold both halves of a conversation. Every existing
  // row is something this platform sent, so 'out' is right for all of them.
  ['sms_messages', 'direction', "TEXT NOT NULL DEFAULT 'out'"],
  ['sms_messages', 'did_id', 'INTEGER'],
  ['sms_messages', 'user_id', 'INTEGER'],
  ['sms_messages', 'peer_number', "TEXT NOT NULL DEFAULT ''"],
  ['sms_messages', 'media_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['sms_messages', 'read_at', 'TEXT'],
];

/**
 * announce_position used to be a 0/1 flag; app_queue takes
 * no | yes | limit | more, and the extra two are worth having. SQLite has no
 * ALTER COLUMN, so the value is rewritten in place -- 1 becomes 'yes', 0
 * becomes 'no', and anything already textual is left alone.
 */
const REMOVED_QUEUE_COLUMNS = [
  // Members are rows now: an agent has a penalty and a paused state, and
  // neither fits in a JSON list of extension numbers. Dropped only after
  // they are copied across, further down migrate().
  ['queues', 'members'],
];

/**
 * Tables whose *rows* need seeding once, when the table first appears.
 *
 * Different problem from a new column: recording_settings has one row per
 * tenant, and an account with no row falls back to the defaults in
 * services/recording.js. Those defaults are the cautious ones, so an existing
 * install waking up with no rows is safe -- it is simply not recording. This
 * is here to make that explicit rather than accidental.
 */
/**
 * One mailbox per extension that has voicemail switched on.
 *
 * Not done through services/voicemail.js: migrate() runs before anything else
 * is loaded, and importing a service that imports the database back would be
 * a cycle. The INSERT ... SELECT is also one statement rather than a loop
 * over every extension on the platform.
 */
function seedVoicemailBoxes() {
  const { changes } = db
    .prepare(
      `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, pin, email)
       SELECT e.tenant_id, e.id, e.number, e.display_name,
              coalesce(nullif(e.voicemail_pin, ''), '1234'),
              -- Only lines set to email their messages get an address on the
              -- mailbox: app_voicemail sends whenever one is present.
              CASE WHEN e.vm_to_email = 1 THEN e.email ELSE '' END
         FROM extensions e
        WHERE e.voicemail_enabled = 1
          AND NOT EXISTS (SELECT 1 FROM voicemail_boxes b WHERE b.extension_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM voicemail_boxes b
                           WHERE b.tenant_id = e.tenant_id AND b.mailbox = e.number)`,
    )
    .run();
  if (changes) console.log(`[db] created ${changes} voicemail mailbox(es)`);
}

/**
 * Ends the argument between the two places a voicemail PIN was kept.
 *
 * `extensions.voicemail_pin` seeds a mailbox when one is created and is read
 * by nothing afterwards -- voicemail.conf renders the mailbox row, and
 * app_voicemail prefers secret.conf in the spool to either. But the profile
 * page wrote the seed and read the mailbox back, so a PIN set there was
 * stored, reported as saved, displayed as a different number, and never
 * reached the phone.
 *
 * The mailbox is the one that is true, so the seed is set to match it. That
 * changes no PIN anybody can use: the number in the column was already being
 * ignored by every part of this system, and copying the live one over it only
 * makes the two agree about what is already happening. From here the column
 * is a mirror, written by setMailboxPin along with the mailbox, and a PIN
 * that disagrees with its mailbox is a bug rather than a Tuesday.
 *
 * A count is printed because it is also the answer to "why did my PIN never
 * work" -- those lines are the ones somebody set from the profile page.
 */
/**
 * Moves handsets still holding a default nobody chose onto the current one.
 *
 * Codec *order* is the setting -- PJSIP answers with the first entry both ends
 * have -- so `ulaw,alaw,opus` means opus is offered and never used. Changing
 * the column default fixes that for devices created from tomorrow and does
 * nothing for the estate, which is the whole estate.
 *
 * The rule is the one the phone templates use for `supersedes`: a row matching
 * a default this project has shipped is a row nobody has an opinion about, and
 * it follows the current default. A row holding anything else was somebody's
 * decision and is never touched. That is what keeps `ulaw,alaw` -- the fax
 * adapters and the paging amplifiers, which must never be given opus -- out of
 * this entirely: it has never been a device default and is not in the list.
 *
 * The escape hatch is DEVICE_CODECS. Set it to what you want and the default
 * follows; set it to the old value and this becomes a no-op, because the
 * target is then the thing it would have moved away from.
 */
function alignDeviceCodecs() {
  const target = deviceCodecs();
  const outgrown = SHIPPED_DEVICE_CODECS.filter((codecs) => codecs !== target);
  if (!outgrown.length) return;

  const { changes } = db
    .prepare(
      `UPDATE devices SET codecs = ? WHERE codecs IN (${outgrown.map(() => '?').join(',')})`,
    )
    .run(target, ...outgrown);
  if (changes) {
    console.log(
      `[db] ${changes} device(s) still offered codecs in the old default order -- now ${target}, ` +
        'so the first codec both ends have is the one that was chosen for them',
    );
  }
}

function mirrorExtensionPins() {
  const { changes } = db
    .prepare(
      `UPDATE extensions
          SET voicemail_pin = (SELECT b.pin FROM voicemail_boxes b WHERE b.extension_id = extensions.id)
        WHERE EXISTS (SELECT 1 FROM voicemail_boxes b WHERE b.extension_id = extensions.id)
          AND voicemail_pin IS NOT (SELECT b.pin FROM voicemail_boxes b WHERE b.extension_id = extensions.id)`,
    )
    .run();
  if (changes) {
    console.log(
      `[db] ${changes} line(s) held a voicemail PIN that differed from their mailbox's -- the mailbox's ` +
        'is the one the phone uses, and both now say so',
    );
  }
}

/**
 * Who may hold a line at each company.
 *
 * Two populations, and both are reconciled on every start rather than once
 * when the table appeared:
 *
 *   - Every phone account is an endpoint user of its own company. That is the
 *     entire point of a phone account, so the row is not something an
 *     administrator should have to remember to add, and a seed or a hand-run
 *     INSERT gets it for free.
 *
 *   - Anybody already holding an extension. Without this, introducing the
 *     membership requirement would invalidate every line on every existing
 *     install at once -- an administrator with a desk phone would find their
 *     own extension unassignable and no screen explaining why.
 *
 * The second is also a repair: an extension held by somebody who is not an
 * endpoint user of that tenant is a broken invariant, and restoring the
 * membership is the honest fix. The alternative -- quietly releasing the line
 * -- takes somebody's phone away to satisfy a constraint they never saw.
 */
function seedEndpointUsers() {
  const phones = db
    .prepare(
      `INSERT INTO endpoint_users (tenant_id, user_id)
       SELECT u.tenant_id, u.id FROM users u
        WHERE u.tenant_id IS NOT NULL AND u.account_kind = 'phone'
          AND NOT EXISTS (SELECT 1 FROM endpoint_users m
                           WHERE m.tenant_id = u.tenant_id AND m.user_id = u.id)`,
    )
    .run();
  const holders = db
    .prepare(
      `INSERT INTO endpoint_users (tenant_id, user_id)
       SELECT e.tenant_id, e.user_id FROM extensions e
        WHERE e.user_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = e.user_id)
          AND NOT EXISTS (SELECT 1 FROM endpoint_users m
                           WHERE m.tenant_id = e.tenant_id AND m.user_id = e.user_id)
        GROUP BY e.tenant_id, e.user_id`,
    )
    .run();
  const total = phones.changes + holders.changes;
  if (total) console.log(`[db] listed ${total} account(s) as endpoint users of their company`);
}

/**
 * Moves platform and reseller staff out of `users` and into `staff`.
 *
 * Runs on every migrate and is idempotent: a row already in `staff` with that
 * address is left alone, so this converges rather than duplicating.
 *
 * Three things make this worth doing carefully rather than as one DELETE.
 *
 * *The address is the identity.* Both tables are unique on email, and the
 * point of the split is that the namespaces are separate -- so a staff row is
 * matched to its old user row by address, and an address already taken on the
 * staff side means the move already happened.
 *
 * *Staff may be holding things they can no longer hold.* Before the split a
 * reseller admin could be listed as an endpoint user and given an extension.
 * Those lines are released rather than deleted -- the number, the voicemail
 * and the devices survive as a shared line somebody can reassign -- and the
 * count is reported, because a phone silently going dead is exactly the kind
 * of thing an upgrade should not do quietly.
 *
 * *The audit trail must survive.* It does: audit_log keeps actor_email and
 * actor_role on the row itself, so history written before the split still
 * names who did it after the old user row is gone. legacy_user_id keeps the
 * link in the other direction.
 */
function migrateStaffOut() {
  const STAFF_ROLES = "('super_admin','reseller_admin','reseller_tech')";
  const pending = db
    .prepare(`SELECT * FROM users WHERE role IN ${STAFF_ROLES}`)
    .all()
    .filter((u) => !db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?)').get(u.email));
  if (!pending.length) return;

  let released = 0;
  const move = db.transaction(() => {
    for (const u of pending) {
      db.prepare(
        `INSERT INTO staff (email, name, password_hash, role, reseller_id, can_price, status,
                            last_login_at, legacy_user_id, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        u.email,
        u.name,
        u.password_hash,
        u.role,
        u.reseller_id ?? null,
        u.can_price ?? 0,
        u.status ?? 'active',
        u.last_login_at ?? null,
        u.id,
        u.created_at ?? new Date().toISOString(),
      );

      /*
       * Anything they held on the phone system side. Released, not deleted --
       * and released of their *name* as well.
       *
       * Clearing user_id alone left the line advertising a person who no
       * longer had a row anywhere, and this runs at upgrade time across every
       * staff account that held a line: one migration could mint a whole
       * directory of ghosts.
       *
       * Released and renamed rather than deleted, which is the one place that
       * still differs from switching service off. An unnamed holderless line
       * is a Resource, and leaving one behind costs a company a number it
       * still owns; deleting mailboxes, handsets and voicemail during an
       * automatic upgrade, with nobody asked and nothing confirmed, costs
       * rather more. Written out rather than calling into lib/line-teardown.js,
       * which imports `db` from this file -- a cycle this early in start-up is
       * not worth the reuse.
       */
      released += db
        .prepare(
          `UPDATE extensions
              SET user_id = NULL,
                  display_name = 'Extension ' || number,
                  email = ''
            WHERE user_id = ? AND coalesce(assigned_type, 'user') = 'user'`,
        )
        .run(u.id).changes;
      released += db.prepare('UPDATE extensions SET user_id = NULL WHERE user_id = ?').run(u.id).changes;
      db.prepare('UPDATE devices SET user_id = NULL WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM endpoint_users WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    }
  });
  move();

  console.log(`[db] moved ${pending.length} platform/reseller login(s) into the staff table`);
  if (released) {
    console.log(
      `[db] ${released} extension(s) were held by a reseller or platform login and are now ` +
        'shared lines -- staff no longer hold lines. Reassign them under Users on the account.',
    );
  }
}

/**
 * Lines still advertising somebody who no longer holds them.
 *
 * ---------------------------------------------------------------------------
 * Why a sweep, when the write paths are already fixed
 *
 * This fault has been reported three times -- "the app is showing users with no
 * service" -- and fixed twice, and it came back both times for the same reason:
 * each round closed the door and none of them swept the floor. The release
 * paths were changed to delete or rename the line, going forward, while every
 * row the old ones had already written stayed exactly as it was. A directory
 * built from those rows keeps naming people who left, however correct today's
 * code is, and no amount of re-reading the routes explains it.
 *
 * What is being repaired: user_id NULL, assigned_type 'user', status 'active',
 * and a display_name and email that still belong to a person. lib/service.js
 * reads a holderless line as in service -- deliberately, because that is what a
 * lobby phone, a conference room and a warehouse handset are -- so the row is
 * offered to every handset in the company under the departed person's name.
 *
 * Renamed rather than deleted, which is the same choice migrateStaffOut argues
 * for a few lines up: an unnamed holderless line is a Resource and leaving one
 * costs a company a number it still owns, while deleting mailboxes, handsets
 * and voicemail during an automatic upgrade, with nobody asked and nothing
 * confirmed, costs rather more. What is wanted here is that the row stops
 * claiming to be a person; whether the line should exist at all is a decision
 * for whoever runs the account, on a screen, with a confirmation.
 *
 * The predicate is the narrow part. `email` is not a field an administrator
 * types onto a person's line -- extensions.js derives it from the holder -- but
 * it CAN be set by hand when a shared line is created, for a shared mailbox's
 * notifications. So carrying an address is not enough on its own: the identity
 * has to be one that belongs to somebody with an account on the same tenant.
 * A conference room matches neither a person's name nor their address.
 *
 * The gap that leaves, stated rather than hidden: a line whose holder was
 * deleted outright matches nothing, and nothing in the row records that it once
 * had one. Those keep their old name until somebody clears them by hand. That
 * is the safe direction to fail -- a stale name is worse than a renamed
 * conference room only until you consider how much worse a renamed conference
 * room is.
 * ---------------------------------------------------------------------------
 */
function retireOrphanedPersonLines() {
  const { changes } = db
    .prepare(
      `UPDATE extensions
          SET display_name = 'Extension ' || number,
              email = ''
        WHERE user_id IS NULL
          AND coalesce(assigned_type, 'user') = 'user'
          AND email != ''
          AND EXISTS (
            SELECT 1 FROM users u
             WHERE u.tenant_id = extensions.tenant_id
               AND (lower(u.email) = lower(extensions.email)
                    OR lower(u.name) = lower(extensions.display_name))
          )`,
    )
    .run();

  if (changes) {
    console.log(
      `[db] ${changes} line(s) were still advertising somebody who no longer holds them, and are ` +
        'now shared lines named after their number. Delete or reassign them under Lines.',
    );
  }
}

/**
 * Retires extensions that only existed to point at something else.
 *
 * A ring group, a queue and a menu each carry their own number and their own
 * dialplan entry, and an inbound number routes to a destination by resolving
 * it to *that thing's* number. So an extension pointing at one was a second
 * internal number for something that already had one -- two places saying
 * where a call goes, which is one more than can be true.
 *
 * The order below is the whole of the risk, because every step of it is
 * somebody's working phone number:
 *
 *   1. move any DID off the extension and onto the target first. A number
 *      pointed at a row that is about to be deleted stops landing, and
 *      inbound calls failing is the worst outcome available here.
 *   2. give the target the extension's number if it somehow has none, so
 *      internal dialling survives.
 *   3. only then delete the extension.
 *
 * Anything that does not fit is skipped and named. A line pointing at a
 * deleted group, or at voicemail or an outside number -- neither of which is
 * redundant, because no other row carries that number -- is left exactly as
 * it was. Deleting a line this cannot reason about would take a number out of
 * service during an upgrade, silently, which is precisely what a migration
 * must not do.
 */
function migrateLegacyAssignments() {
  const TABLES = { ring_group: 'ring_groups', queue: 'queues', ivr: 'ivrs' };
  const legacy = db
    .prepare(
      `SELECT * FROM extensions
        WHERE assigned_type IN ('ring_group','queue','ivr') AND assigned_id IS NOT NULL`,
    )
    .all();
  if (!legacy.length) return;

  let moved = 0;
  let numbered = 0;
  let repointed = 0;
  const skipped = [];

  const run = db.transaction(() => {
    for (const ext of legacy) {
      const table = TABLES[ext.assigned_type];
      const target = db
        .prepare(`SELECT id, number FROM ${table} WHERE id = ? AND tenant_id = ?`)
        .get(ext.assigned_id, ext.tenant_id);
      if (!target) {
        skipped.push(`${ext.number} -> ${ext.assigned_type} ${ext.assigned_id} (no longer exists)`);
        continue;
      }

      // The number first, so nothing inbound is ever pointed at a row that
      // has gone.
      repointed += db
        .prepare(
          `UPDATE dids SET destination_type = ?, destination_id = ?
            WHERE destination_type = 'extension' AND destination_id = ?`,
        )
        .run(ext.assigned_type, target.id, ext.id).changes;

      // A target with no number of its own would lose internal dialling when
      // the extension goes, so it inherits the number it was being reached by.
      if (!target.number) {
        const clash = db
          .prepare(`SELECT 1 FROM ${table} WHERE tenant_id = ? AND number = ? AND id != ?`)
          .get(ext.tenant_id, ext.number, target.id);
        if (clash) {
          skipped.push(`${ext.number} -> ${ext.assigned_type} ${target.id} (number already in use there)`);
          continue;
        }
        db.prepare(`UPDATE ${table} SET number = ? WHERE id = ?`).run(ext.number, target.id);
        numbered++;
      }

      db.prepare('DELETE FROM extensions WHERE id = ?').run(ext.id);
      moved++;
    }
  });
  run();

  console.log(
    `[db] retired ${moved} extension(s) that only pointed at a group, queue or menu` +
      (repointed ? `; moved ${repointed} number(s) onto what they actually ring` : '') +
      (numbered ? `; gave ${numbered} target(s) the number they were reached by` : ''),
  );
  for (const s of skipped) console.log(`[db]   left alone: ${s}`);
}

/**
 * Numbers pointing at something that has gone.
 *
 * The safety net under releaseNumbers(): a delete path added later that
 * forgets to call it strands numbers until the next restart rather than
 * forever, and every number stranded by the versions before this one comes
 * back on upgrade.
 *
 * Lives here rather than in lib/numbering.js because that module imports this
 * one, and a cycle between the schema and a helper is worse than the
 * duplication it would save.
 */
function releaseOrphanedNumbers() {
  // Every type a DID can carry, not the four this started with. The three
  // added later were each a way for a number to strand itself quietly:
  //
  //   voicemail        -- voicemail_boxes.extension_id is ON DELETE CASCADE,
  //                       so deleting a line takes its mailbox with it. A
  //                       number pointed at that mailbox was left dangling by
  //                       a delete that never mentioned mailboxes at all.
  //   fax              -- deleting a fax line unrouted the one number the line
  //                       recorded as its own, and missed any other pointed at
  //                       the same line.
  //   ai_receptionist  -- its own delete path releases numbers correctly. It
  //                       belongs here because this is the net under that, and
  //                       a net with a hole in it is the thing being fixed.
  //
  // Keep this in step with the destination_type enum in routes/dids.js. A type
  // missing here does not fail anywhere -- it just stops being swept, which is
  // exactly how the three above went unnoticed.
  const TABLES = {
    extension: 'extensions',
    ring_group: 'ring_groups',
    queue: 'queues',
    ivr: 'ivrs',
    voicemail: 'voicemail_boxes',
    fax: 'fax_lines',
    ai_receptionist: 'ai_receptionists',
    conference: 'conference_rooms',
  };

  let freed = 0;
  for (const [type, table] of Object.entries(TABLES)) {
    freed += db
      .prepare(
        // Scoped to the number's own account, which the id test alone was not.
        // A number pointing at another tenant's row passed this check and
        // still rang nothing: the dialplan resolves destinations within the
        // tenant, so it renders the not-in-service prompt either way. Matching
        // that here is what stops the portal showing such a number as routed
        // and healthy.
        //
        // A number belonging to no account cannot ring anything by definition,
        // and the NULL comparison sweeps it -- which is what should happen to
        // a destination left on a number that has gone back to stock.
        `UPDATE dids SET destination_type = 'unrouted', destination_id = NULL
          WHERE destination_type = ? AND destination_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM ${table} t
               WHERE t.id = dids.destination_id AND t.tenant_id = dids.tenant_id
            )`,
      )
      .run(type).changes;
  }
  if (freed) console.log(`[db] ${freed} number(s) rang something that no longer exists -- now unassigned`);
  return freed;
}

/**
 * The starter templates that shipped before there was a record of them.
 *
 * An install from before `phone_model_starters` has templates and no ledger,
 * and the two things that could mean are indistinguishable from the rows: a
 * starter that is absent may be one the operator deleted, or one added in a
 * release they have not run yet. This list settles it. Everything named here
 * was on offer before the ledger existed, so its absence is a deletion and
 * stays a deletion; anything not named here is genuinely new and is offered.
 *
 * Nothing is ever removed from this list. It is a record of what shipped, not
 * a list of what currently ships.
 */
const STARTERS_BEFORE_THE_LEDGER = [
  'Yealink|T4x / T5x series',
  'Grandstream|GRP26xx / GXP21xx',
  'Polycom|VVX series',
];

/**
 * Offers each starter provisioning template once.
 *
 * Two rules, and the old "only load into an empty table" got one of them.
 *
 * *Deleting a starter is a decision.* A platform that deleted the Polycom
 * template deleted it on purpose, and an upgrade that quietly puts it back is
 * an upgrade that undoes decisions. So a starter already offered is never
 * offered again, whatever became of the row.
 *
 * *A starter added later has to reach installs that already have templates.*
 * This is what the old rule got wrong. Every install that had ever run had
 * rows, so the load was skipped forever -- a template for a new handset
 * shipped in the source and existed on no running system, which looks from
 * the portal exactly like a release that did not include it.
 *
 * Platform-owned, so every reseller inherits them and none can edit them --
 * copying one is a button, and a copy is theirs to change.
 */
function offerStarterPhoneModels() {
  const key = (m) => `${m.vendor}|${m.model}`;
  const offered = new Set(db.prepare('SELECT key FROM phone_model_starters').all().map((r) => r.key));

  // No ledger but templates present: an install from before this existed.
  // What shipped back then counts as already offered, so its deletions hold.
  // An empty database is not that case -- it has never been offered anything.
  if (!offered.size && db.prepare('SELECT count(*) AS n FROM phone_models').get().n) {
    for (const k of STARTERS_BEFORE_THE_LEDGER) offered.add(k);
  }

  const insert = db.prepare(
    // OR IGNORE for the operator who added this make and model by hand before
    // the platform shipped one: theirs stands, and the offer is spent.
    `INSERT OR IGNORE INTO phone_models (reseller_id, vendor, model, file_pattern, format, template, notes)
     VALUES (NULL,?,?,?,?,?,?)`,
  );
  const record = db.prepare('INSERT OR IGNORE INTO phone_model_starters (key) VALUES (?)');

  const added = [];
  db.transaction(() => {
    for (const m of STARTER_PHONE_MODELS) {
      const k = key(m);
      // Recorded either way, including for the pre-ledger names above, so the
      // reasoning above runs once rather than on every start.
      record.run(k);
      if (offered.has(k)) continue;
      if (insert.run(m.vendor, m.model, m.file_pattern, m.format, m.template, m.notes).changes) {
        added.push(`${m.vendor} ${m.model}`);
      }
    }
  })();

  if (added.length) {
    console.log(`[db] loaded ${added.length} starter phone provisioning template(s): ${added.join(', ')}`);
  }
}

/**
 * Brings a starter template forward, when nobody has touched it.
 *
 * The Yealink template shipped with only V81+ parameter names. A phone on
 * older firmware fetches that file, recognises none of the server settings,
 * applies nothing and reports no error -- indistinguishable, from the outside,
 * from provisioning that never ran. The fix is a file carrying both families,
 * and a platform that already loaded the old one needs to receive it.
 *
 * Only a byte-identical match is replaced. A row an operator has edited is
 * theirs, even if what they wrote is what shipped plus one line, and an
 * upgrade that overwrote it would be an upgrade that undoes decisions. So a
 * template is compared against the exact text of every version this project
 * has shipped, and anything else is left alone.
 */
function refreshStarterPhoneModels() {
  let updated = 0;
  const touched = [];
  for (const m of STARTER_PHONE_MODELS) {
    if (!m.supersedes?.length) continue;
    // Every row of this make and model, the platform's and each reseller's
    // copy. A copy that still reads exactly as some release shipped it holds
    // no decision of its own, and leaving it behind is how a reseller's
    // phones came to be provisioned without a codec block or an admin
    // password while every screen said they were fine. Judged by text, the
    // way the page and the doctor judge it -- so a row that differs only in
    // line endings is the shipped version it is, not an edit.
    //
    // Found the way the page and the doctor find them -- a copy the route made
    // is named "<model> (copy)", and a lookup on the exact name walked past
    // every one of them.
    const rows = db
      .prepare('SELECT id, reseller_id, vendor, model, template FROM phone_models WHERE vendor = ?')
      .all(m.vendor)
      .filter((row) => starterFor(row) === m);
    for (const row of rows) {
      const { standing } = templateStanding(row);
      if (standing !== 'behind') continue; // current: nothing to do; edited: not ours to change
      db.prepare('UPDATE phone_models SET template = ?, notes = ? WHERE id = ?').run(m.template, m.notes, row.id);
      updated++;
      // A release that only adds something a phone has to ask for sends every
      // phone the file it had, so there is nothing for anybody to re-read.
      if (!m.same_file_as?.includes(row.template)) touched.push(row.id);
      console.log(
        `[db] updated the ${m.vendor} ${m.model} provisioning template to the current one` +
          (row.reseller_id === null ? '' : ` (reseller ${row.reseller_id}'s copy)`),
      );
    }
  }
  // A phone only re-reads its file when told to, so say what is outstanding
  // rather than leaving somebody to wonder why nothing changed on the desk.
  if (touched.length) {
    const affected = db
      .prepare(
        `SELECT count(*) AS n FROM devices d
          WHERE d.phone_model_id IN (${touched.map(() => '?').join(',')}) AND d.provisioned_at IS NOT NULL`,
      )
      .get(...touched).n;
    if (affected) {
      console.log(
        `[db]   ${affected} phone(s) already fetched the old one -- press Re-read, or reboot them, to pick this up`,
      );
    }
  }
}

/**
 * Points each account at the carrier connection its own trunk already has.
 *
 * Every customer gets a trunk when the account is created, and that trunk
 * creates a connection at the carrier. The id of it was kept on the trunk row
 * and nowhere else -- but everything to do with numbers reads the account's
 * own `telnyx_connection_id`: ordering a number attaches it there, the import
 * decides whose a number is by it, closing an account tears that one down.
 *
 * So accounts created before this had two halves that did not know about each
 * other, and the first number ordered created a *second* connection: the
 * switch registered to one, the numbers attached to the other, and half the
 * calls arrived nowhere with nothing on screen to explain it.
 *
 * Only fills a field that is empty, and only from a connection the carrier
 * confirmed. Nothing here talks to the carrier -- it is one local fact being
 * written where the rest of the portal looks for it.
 */
function adoptTrunkConnections() {
  const rows = db
    .prepare(
      `SELECT t.id AS tenant_id, tr.provider_connection_id AS cid
         FROM tenants t
         JOIN trunks tr ON tr.owner_type='tenant' AND tr.owner_id = t.id
        WHERE t.telnyx_connection_id = ''
          AND tr.provider_connection_id != ''
          AND tr.provider_state IN ('created','adopted')
        ORDER BY t.id, tr.id`,
    )
    .all();
  if (!rows.length) return 0;

  // One connection, one account -- the rule the unique index enforces. An id
  // that two accounts could claim is left for a person to sort out rather than
  // awarded to whichever row came first.
  const seen = new Map();
  for (const r of rows) seen.set(r.cid, (seen.get(r.cid) ?? 0) + 1);

  let set = 0;
  const contested = [];
  const update = db.prepare(
    `UPDATE tenants SET telnyx_connection_id = ?
      WHERE id = ? AND telnyx_connection_id = ''
        AND NOT EXISTS (SELECT 1 FROM tenants o WHERE o.telnyx_connection_id = ? AND o.id != tenants.id)`,
  );
  const done = new Set();
  db.transaction(() => {
    for (const r of rows) {
      if (done.has(r.tenant_id)) continue; // an account's first trunk wins
      if (seen.get(r.cid) > 1) {
        contested.push(r.cid);
        continue;
      }
      set += update.run(r.cid, r.tenant_id, r.cid).changes;
      done.add(r.tenant_id);
    }
  })();

  if (set) console.log(`[db] ${set} account(s) now point at the carrier connection their trunk created`);
  for (const cid of new Set(contested)) {
    console.log(`[db]   left alone: connection ${cid} is on more than one account's trunk`);
  }
  return set;
}

/**
 * Encrypts the credentials that were written before encryption existed.
 *
 * Idempotent by construction: encrypt() returns anything already wrapped
 * untouched, and decrypt() passes plaintext straight through -- so a row half
 * of whose table has been migrated still works, and a restart part-way through
 * is not a broken deployment.
 *
 * These are the four the switch has to present rather than verify: a SIP
 * password, a voicemail PIN, a trunk password, a carrier account PIN. Hashing
 * any of them would break registration, voicemail retrieval, trunking or
 * porting respectively -- see lib/secrets.js.
 */
function encryptStoredSecrets() {
  const COLUMNS = [
    ['devices', 'sip_password'],
    // The HTTP password a handset presents to fetch its own config file. The
    // portal has to be able to hand it back to whoever is configuring the
    // phone, so it is encrypted rather than hashed, like the rest of these.
    ['devices', 'provisioning_password'],
    // The API secret for a vendor's redirection service. Presented to the
    // vendor to sign a request, never verified here, so encrypted not hashed.
    // The account-wide counterpart, which the vendor's cloud holds. A no-op on
    // every database that exists -- the column postdates encryption and its
    // only writer calls encrypt() -- and here so that a future one that
    // forgets is caught rather than stored in the clear.
    ['tenants', 'provisioning_password'],
    ['redirect_accounts', 'access_key'],
    ['redirect_accounts', 'login_secret'],
    // Where to knock to wake a mobile app. Presented to Apple or Google on
    // every call, never verified here, so encrypted rather than hashed --
    // and worth encrypting: anyone holding it can make that handset ring.
    ['push_tokens', 'token'],
    ['voicemail_boxes', 'pin'],
    ['extensions', 'voicemail_pin'],
    ['trunks', 'password'],
    ['port_orders', 'account_pin'],
    // Encrypted by their only writers already; here for the same reason as
    // the account-wide provisioning password above.
    ['reseller_payout_details', 'account_number'],
    ['reseller_tax_forms', 'tax_id'],
    // And what opens a connected service, such as a customer's Slack channel.
    ['connections', 'credential'],
    // The keys to a person's own calendar, which are presented to Google or
    // Microsoft and never verified here.
    ['calendar_connections', 'credential'],
    ['connector_apps', 'client_secret'],
    // What a service says on the way back from being approved, and then the
    // key fetched with it, for the ten minutes until the person who asked says
    // yes to the account it is for. The proof key goes with the code.
    ['connector_logins', 'answer'],
    ['connector_logins', 'verifier'],
    // What the staff directory says of a person beyond their name and address,
    // and the plan and lines put aside for their return. Encrypted by their
    // only writer already (services/directory.js); here for the same reason as
    // the account-wide provisioning password above, and so that a restore can
    // prove its key on a database whose only encrypted values are these.
    ['scim_people', 'attributes'],
    ['scim_people', 'held'],
  ];
  let done = 0;
  const run = db.transaction(() => {
    for (const [table, column] of COLUMNS) {
      if (!hasColumn(table, column)) continue;
      const rows = db
        .prepare(`SELECT id, ${column} AS v FROM ${table} WHERE ${column} != '' AND ${column} NOT LIKE 'enc:v1:%'`)
        .all();
      const set = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
      for (const r of rows) (set.run(encrypt(r.v), r.id), done++);
    }
  });
  run();
  if (done) console.log(`[db] encrypted ${done} stored credential(s) at rest`);
}

/**
 * Leaves the platform with exactly one deck: wholesale.
 *
 * Decks used to be per-owner, with a reseller's deck displacing the
 * platform's. Every account is now priced from the same wholesale rates and
 * differs only by the state tax on top, so this collapses whatever a database
 * has into that shape.
 *
 * Three cases, and none of them delete anything:
 *
 *   a platform deck exists   it is the wholesale deck. The oldest wins if
 *                            there is more than one -- it is the one that has
 *                            been pricing calls up to now.
 *   only reseller decks      the oldest is promoted to platform, so a
 *                            deployment whose only rates lived on a reseller
 *                            deck keeps its prices rather than dropping to
 *                            nothing. Promoting is the conservative move:
 *                            those rates were already pricing somebody.
 *   no decks at all          nothing to do. wholesaleDeck() creates one the
 *                            first time anything asks.
 *
 * Every other deck is stood down rather than removed. The rates in it are
 * somebody's work and deleting them in a migration is not a decision this gets
 * to make; the rates page and the doctor both name them as retired, which is
 * the part that matters -- a deck that prices nobody must not sit in a list
 * looking live.
 */
function settleWholesaleDeck() {
  if (!hasColumn('rate_decks', 'active')) return;

  const platform = db
    .prepare(`SELECT min(id) AS id FROM rate_decks WHERE owner_type='platform'`)
    .get().id;

  let wholesaleId = platform;
  if (!wholesaleId) {
    const oldest = db.prepare('SELECT min(id) AS id FROM rate_decks').get().id;
    if (!oldest) return;
    db.prepare(`UPDATE rate_decks SET owner_type='platform', owner_id=NULL WHERE id=?`).run(oldest);
    wholesaleId = oldest;
    console.log(`[db] rate deck ${oldest} promoted to the platform wholesale deck -- one deck prices every account`);
  }

  const { changes } = db
    .prepare('UPDATE rate_decks SET active = 0 WHERE id <> ? AND active = 1').run(wholesaleId);
  db.prepare('UPDATE rate_decks SET active = 1 WHERE id = ?').run(wholesaleId);
  if (changes) {
    console.log(
      `[db] ${changes} rate deck(s) retired -- every account is priced from the wholesale deck, ` +
        'plus the tax for the state it is billed in',
    );
  }
}

function seedRecordingSettings() {
  const { changes } = db
    .prepare(
      `INSERT INTO recording_settings (tenant_id)
       SELECT id FROM tenants
        WHERE NOT EXISTS (SELECT 1 FROM recording_settings s WHERE s.tenant_id = tenants.id)`,
    )
    .run();
  if (changes) console.log(`[db] created recording settings for ${changes} account(s) -- recording is off`);
}

/**
 * Columns a table has stopped carrying. Same problem in reverse: editing the
 * CREATE TABLE removes them for new databases only.
 *
 * These four priced a subscription per-extension, per-DID and per-minute. A
 * plan is now one all-inclusive price per user, so nothing reads them and
 * leaving them would invite code that starts to again.
 */
const REMOVED_COLUMNS = [
  ['plans', 'extension_price_cents'],
  ['plans', 'did_price_cents'],
  ['plans', 'included_minutes'],
  ['plans', 'overage_cents_per_min'],
  // Moved to devices: the SIP credential belongs to the thing that registers,
  // not to the number it rings as. Dropped only after the rows are copied
  // across, further down migrate().
  ['extensions', 'sip_username'],
  ['extensions', 'sip_password'],
  ['extensions', 'transport'],
  ['extensions', 'codecs'],
  ['extensions', 'max_contacts'],
  // A line's own 911 location. A 911 address belongs to a device -- the
  // thing that is somewhere -- and the switch only ever read the device's;
  // this one was shown on the profile and sent nowhere. It also let an
  // administrator point their line at another account's location and read
  // that account's 911 row back. Written to the audit log before it goes,
  // further down migrate(), so nothing it held is lost unseen.
  ['extensions', 'e911_location_id'],
];

/**
 * Writes each line's old 911 location pointer to the audit log, ahead of the
 * column being dropped.
 *
 * Only written down. Nothing is copied onto a device and no e911_locations
 * row is changed: a location copied onto a device unregistered would send
 * exactly what no location sends (LOCATION UNKNOWN), while making the device
 * look done, and the pointer may name another account's location. The rows
 * the switch reads stay as they are.
 *
 * A pointer at this account's own location is filed under the account, with
 * the address. One at another account's -- or at nothing -- is filed for the
 * platform's staff only, and without the address: that address is not the
 * first account's to read in its own activity log.
 */
function recordLineLocations() {
  if (!hasColumn('extensions', 'e911_location_id')) return 0;
  const pointers = db
    .prepare(
      `SELECT e.id AS line_id, e.number, e.display_name, e.tenant_id, e.e911_location_id,
              l.id AS location_id, l.tenant_id AS location_tenant_id, l.device_id,
              l.street, l.unit, l.city, l.state, l.postal_code, l.country, l.status,
              d.label AS device_label
         FROM extensions e
         LEFT JOIN e911_locations l ON l.id = e.e911_location_id
         LEFT JOIN devices d        ON d.id = l.device_id
        WHERE e.e911_location_id IS NOT NULL
        ORDER BY e.id`,
    )
    .all();
  const write = db.prepare(
    `INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id, action, entity, entity_id, detail)
     VALUES (NULL, 'system', '', NULL, ?, 'e911.line_location_removed', 'extension', ?, ?)`,
  );
  for (const p of pointers) {
    const sameAccount = p.location_id != null && p.location_tenant_id === p.tenant_id;
    const address = [p.street, p.unit, p.city, p.state, p.postal_code, p.country && p.country !== 'US' ? p.country : '']
      .map((part) => String(part ?? '').trim())
      .filter(Boolean)
      .join(', ');
    write.run(
      sameAccount ? p.tenant_id : null,
      String(p.line_id),
      JSON.stringify({
        why: '911 addresses belong to devices only. A line no longer has one; this is what it pointed at.',
        line: { id: p.line_id, number: p.number, name: p.display_name, account: p.tenant_id },
        location_id: p.e911_location_id,
        ...(p.location_id == null
          ? { location: 'no longer exists' }
          : sameAccount
            ? { location: { address, status: p.status, device_id: p.device_id, device: p.device_label ?? null, account: p.location_tenant_id } }
            : { location: { device_id: p.device_id, account: p.location_tenant_id, note: "another account's location" } }),
        changed: 'nothing: no device and no 911 location was changed',
      }),
    );
  }
  if (pointers.length) {
    console.log(
      `[db] ${pointers.length} line(s) pointed at a 911 location of their own; written to the audit log ` +
        'before the column goes. 911 addresses belong to devices, which are unchanged.',
    );
  }
  return pointers.length;
}

/**
 * Writes a seat_events row whenever somebody starts or stops being a paid
 * seat: an active login on a plan, on an account.
 *
 * Triggers rather than a call in each route, because a seat changes in a
 * dozen places -- a user added, moved to another plan, suspended, deleted,
 * an account's people removed with it -- and proration that missed one would
 * bill a seat nobody had or forget one that somebody did. Created here, after
 * the columns they read are certain to exist, and only if they are not there
 * already. Each one only adds a row to a table nothing else writes, so the
 * user change that fires it is never refused or altered by it.
 */
function createSeatTriggers() {
  const seat = (row) => `(${row}.tenant_id IS NOT NULL AND ${row}.plan_id IS NOT NULL AND ${row}.status = 'active')`;
  const same = `(OLD.tenant_id IS NEW.tenant_id AND OLD.plan_id IS NEW.plan_id)`;
  const insert = (row, change) => `
    INSERT INTO seat_events (tenant_id, user_id, plan_id, plan_name, change, unit_cents, wholesale_unit_cents)
    SELECT ${row}.tenant_id, ${row}.id, ${row}.plan_id, coalesce(p.name, ''), ${change},
           coalesce(p.monthly_price_cents, 0), coalesce(p.wholesale_price_cents, 0)
      FROM (SELECT 1) LEFT JOIN plans p ON p.id = ${row}.plan_id;`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS seat_started_on_insert AFTER INSERT ON users
    WHEN ${seat('NEW')}
    BEGIN ${insert('NEW', 1)} END;

    CREATE TRIGGER IF NOT EXISTS seat_stopped_on_update AFTER UPDATE OF tenant_id, plan_id, status ON users
    WHEN ${seat('OLD')} AND NOT (${seat('NEW')} AND ${same})
    BEGIN ${insert('OLD', -1)} END;

    CREATE TRIGGER IF NOT EXISTS seat_started_on_update AFTER UPDATE OF tenant_id, plan_id, status ON users
    WHEN ${seat('NEW')} AND NOT (${seat('OLD')} AND ${same})
    BEGIN ${insert('NEW', 1)} END;

    CREATE TRIGGER IF NOT EXISTS seat_stopped_on_delete AFTER DELETE ON users
    WHEN ${seat('OLD')}
    BEGIN ${insert('OLD', -1)} END;
  `);
}

/**
 * Keeps chat_periods: who was in which conversation, from where to where.
 *
 * Triggers and not the code that adds and removes people, because the one that
 * matters most is nobody's code: a deleted login takes its chat_members rows
 * with it, and what that person could read has to be known afterwards. Each one
 * only writes to a table nothing else writes, so the change that fires it is
 * never refused by it.
 */
function createChatPeriods() {
  const begin = `
    INSERT INTO chat_periods (tenant_id, conversation_id, person_id, name, from_message_id)
    VALUES (NEW.tenant_id, NEW.conversation_id, NEW.user_id, coalesce((SELECT name FROM users WHERE id = NEW.user_id), ''), NEW.from_message_id);`;
  const end = `
    UPDATE chat_periods SET left_at = datetime('now'),
           until_id = coalesce((SELECT last_message_id FROM chat_conversations WHERE id = OLD.conversation_id), 0)
     WHERE conversation_id = OLD.conversation_id AND person_id = OLD.user_id AND until_id IS NULL;`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS chat_period_on_insert AFTER INSERT ON chat_members
    WHEN NEW.left_at IS NULL BEGIN ${begin} END;
    CREATE TRIGGER IF NOT EXISTS chat_period_on_return AFTER UPDATE OF left_at ON chat_members
    WHEN OLD.left_at IS NOT NULL AND NEW.left_at IS NULL BEGIN ${begin} END;
    CREATE TRIGGER IF NOT EXISTS chat_period_on_leave AFTER UPDATE OF left_at ON chat_members
    WHEN OLD.left_at IS NULL AND NEW.left_at IS NOT NULL BEGIN ${end} END;
    CREATE TRIGGER IF NOT EXISTS chat_period_on_delete AFTER DELETE ON chat_members
    WHEN OLD.left_at IS NULL BEGIN ${end} END;

    -- Whoever was in one before this was kept, as far as it is known.
    INSERT INTO chat_periods (tenant_id, conversation_id, person_id, name, from_message_id, joined_at, left_at, until_id)
    SELECT m.tenant_id, m.conversation_id, m.user_id, u.name, m.from_message_id, m.joined_at, m.left_at,
           CASE WHEN m.left_at IS NOT NULL THEN coalesce((SELECT max(x.id) FROM chat_messages x
             WHERE x.conversation_id = m.conversation_id AND x.created_at <= m.left_at), 0) END
      FROM chat_members m JOIN users u ON u.id = m.user_id
     WHERE NOT EXISTS (SELECT 1 FROM chat_periods p WHERE p.conversation_id = m.conversation_id AND p.person_id = m.user_id);

    CREATE INDEX IF NOT EXISTS idx_chat_messages_author ON chat_messages(tenant_id, author_id);
  `);
}

/** Apply schema.sql, then any post-hoc column changes. Idempotent. */
export function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(sql);

  const added = new Set();
  for (const [table, column, definition] of ADDED_COLUMNS) {
    if (hasColumn(table, column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    added.add(`${table}.${column}`);
    console.log(`[db] added ${table}.${column}`);
  }

  // Subscriptions used to sit on the account. Moving them to the person means
  // an existing install would otherwise wake up with nobody subscribed and
  // nothing to invoice, so carry each account's plan onto its logins once, at
  // the moment the column appears.
  if (added.has('users.plan_id')) {
    const { changes } = db
      .prepare(
        `UPDATE users
            SET plan_id = (SELECT t.plan_id FROM tenants t WHERE t.id = users.tenant_id)
          WHERE tenant_id IS NOT NULL AND plan_id IS NULL`,
      )
      .run();
    if (changes) console.log(`[db] subscribed ${changes} existing user(s) to their account's plan`);
  }

  // One row per payment the processor knows about, whichever of the page the
  // customer returned to and the processor's own notice reports it first.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_processor
             ON payments(processor_id) WHERE processor_id IS NOT NULL`);

  createSeatTriggers();

  // At every start, for those written while an older version was put back.
  db.exec('UPDATE chat_messages SET author_id = user_id WHERE user_id IS NOT NULL AND author_id IS NULL');
  createChatPeriods();

  // Cards, payments and customer records from before each remembered its
  // processor are all from the one processor the portal ever had. The portal
  // is no longer connected to it, so they are labelled as its own: payments
  // stay on their invoices, and the saved cards are kept but can no longer be
  // charged from here. Autopay goes off with them -- it is consent to charge
  // the card on file, and there is not one any more.
  if (added.has('payment_methods.processor') || added.has('payments.processor') || added.has('tenants.processor_customer_of')) {
    const FORMER = 'stripe';
    const cards = db.prepare("UPDATE payment_methods SET processor = ? WHERE processor = '' AND processor_id != ''").run(FORMER).changes;
    const paid = db.prepare("UPDATE payments SET processor = ? WHERE processor = '' AND processor_id IS NOT NULL").run(FORMER).changes;
    const accounts = db
      .prepare("UPDATE tenants SET processor_customer_of = ? WHERE processor_customer_of = '' AND processor_customer_id != ''")
      .run(FORMER).changes;
    const autopay = db.prepare('UPDATE tenants SET autopay = 0 WHERE autopay = 1').run().changes;
    if (cards || paid || accounts || autopay) {
      console.log(
        `[db] card payments: ${paid} payment(s), ${cards} saved card(s) and ${accounts} account(s) labelled as ${FORMER}'s; `
          + `autopay turned off on ${autopay} account(s), which have no card the portal can charge`,
      );
    }
  }

  // Accounts already in service get the day they began, as near as the data
  // knows it: the day the first of their people who is on a plan was added.
  // An account with nobody on a plan is left empty and gets its day when
  // service is assigned.
  if (added.has('tenants.service_start')) {
    const { changes } = db
      .prepare(
        `UPDATE tenants
            SET service_start = (SELECT date(min(u.created_at)) FROM users u
                                  WHERE u.tenant_id = tenants.id AND u.plan_id IS NOT NULL)
          WHERE service_start IS NULL`,
      )
      .run();
    const dated = db.prepare('SELECT count(*) AS n FROM tenants WHERE service_start IS NOT NULL').get().n;
    if (changes && dated) console.log(`[db] ${dated} account(s) given the billing day their service began on`);
  }

  // Devices took over the SIP credential from extensions. Every existing
  // extension becomes one device carrying the credential it already had, so
  // handsets in the field keep registering with the password they were
  // provisioned with -- a migration that silently re-credentialled every
  // phone on the platform would take the whole estate offline.
  //
  // Must run *before* the drops below, which take those columns away.
  if (hasColumn('extensions', 'sip_username')) {
    const moved = db
      .prepare(
        `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, sip_username,
                              sip_password, transport, codecs, max_contacts, status)
         SELECT e.tenant_id, e.user_id, e.id, e.display_name, 'desk_phone', e.sip_username,
                e.sip_password, e.transport, e.codecs, e.max_contacts, e.status
           FROM extensions e
          WHERE NOT EXISTS (SELECT 1 FROM devices d WHERE d.extension_id = e.id)`,
      )
      .run();
    if (moved.changes) console.log(`[db] moved ${moved.changes} extension(s) onto devices`);
  }

  // Emergency locations moved from the person to the device. Someone with a
  // desk phone at the office and a softphone at home is in two places, and
  // one address for both is wrong for one of them.
  //
  // Each existing per-person address is copied onto every device that person
  // holds, so nobody loses a registered location in the move -- they then
  // correct the ones that have since travelled. Rebuilt rather than altered
  // because the UNIQUE key itself is changing.
  if (hasColumn('e911_locations', 'user_id')) {
    const rebuild = db.transaction(() => {
      db.exec('ALTER TABLE e911_locations RENAME TO e911_locations_by_user');
      db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
      const { changes } = db
        .prepare(
          `INSERT INTO e911_locations
             (tenant_id, device_id, caller_name, company_name, street, unit, city, state,
              postal_code, country, status, notes, verified_at, updated_at, created_at)
           SELECT l.tenant_id, d.id, l.caller_name, l.company_name, l.street, l.unit, l.city,
                  l.state, l.postal_code, l.country, l.status, l.notes, l.verified_at,
                  l.updated_at, l.created_at
             FROM e911_locations_by_user l
             JOIN devices d ON d.user_id = l.user_id`,
        )
        .run();
      db.exec('DROP TABLE e911_locations_by_user');
      return changes;
    });
    const changes = rebuild();
    console.log(`[db] moved emergency locations onto ${changes} device(s)`);
  }

  // A line's own 911 location goes, after what each line pointed at is
  // written down. One transaction, so a start that fails part way neither
  // drops the column unrecorded nor records it twice on the next start.
  //
  // A drop that fails leaves the column where it is and the portal starting:
  // nothing reads or writes it any more and it may be empty, so keeping it is
  // harmless, where a portal that will not start takes every phone's
  // configuration with it. The next start tries again.
  let lineLocationKept = false;
  if (hasColumn('extensions', 'e911_location_id')) {
    try {
      db.transaction(() => {
        recordLineLocations();
        db.exec('ALTER TABLE extensions DROP COLUMN e911_location_id');
      })();
      console.log('[db] dropped extensions.e911_location_id');
    } catch (err) {
      lineLocationKept = true;
      console.error(
        `[db] could not remove extensions.e911_location_id (${err.message}); left in place, unused. ` +
          'It is tried again at the next start.',
      );
    }
  }

  for (const [table, column] of REMOVED_COLUMNS) {
    if (!hasColumn(table, column)) continue;
    if (lineLocationKept && table === 'extensions' && column === 'e911_location_id') continue;
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    console.log(`[db] dropped ${table}.${column}`);
  }

  // Queue agents move from a JSON list on the queue to rows of their own,
  // because an agent has state -- a penalty and whether they are paused --
  // and neither fits in a list of extension numbers. The order in the list
  // becomes the position, so a linear queue still rings people in the order
  // somebody put them in.
  //
  // Must run *before* the drop below, which takes the column away.
  if (hasColumn('queues', 'members')) {
    const add = db.prepare(
      `INSERT OR IGNORE INTO queue_members (queue_id, extension_id, position) VALUES (?,?,?)`,
    );
    const findExt = db.prepare('SELECT id FROM extensions WHERE tenant_id = ? AND number = ?');
    let moved = 0;
    for (const q of db.prepare('SELECT id, tenant_id, members FROM queues').all()) {
      let numbers = [];
      try {
        numbers = JSON.parse(q.members || '[]');
      } catch {
        numbers = [];
      }
      numbers.forEach((number, i) => {
        const ext = findExt.get(q.tenant_id, String(number));
        // A queue listing an extension that has since been deleted simply
        // loses that agent, which is what already happened at call time.
        if (ext && add.run(q.id, ext.id, i).changes) moved++;
      });
    }
    if (moved) console.log(`[db] moved ${moved} queue agent(s) onto queue_members`);
  }

  // announce_position was a 0/1 flag and is now app_queue's own vocabulary.
  db.prepare(
    `UPDATE queues SET announce_position =
       CASE announce_position WHEN '1' THEN 'yes' WHEN '0' THEN 'no' ELSE announce_position END
      WHERE announce_position IN ('0','1')`,
  ).run();
  // updated_at is added with an empty default, since SQLite will not take a
  // non-constant one on ALTER. Backfilled so nothing shows as never touched.
  db.prepare(`UPDATE queues SET updated_at = created_at WHERE updated_at = ''`).run();

  for (const [table, column] of REMOVED_QUEUE_COLUMNS) {
    if (!hasColumn(table, column)) continue;
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    console.log(`[db] dropped ${table}.${column}`);
  }

  // Every account gets an explicit recording policy row, defaulting to off.
  seedRecordingSettings();

  // One wholesale deck prices every account; the state tax on the account is
  // what makes two of them cost different amounts.
  settleWholesaleDeck();

  // Every line with voicemail switched on gets a mailbox.
  //
  // The dialplan has always generated VoiceMail() for these lines, and there
  // was never a mailbox behind it -- so a caller was invited to leave a
  // message the switch had nowhere to put. Creating them is what makes the
  // generated dialplan true.
  seedVoicemailBoxes();

  // call_recording gained an 'inherit' value, which is now the default.
  //
  // Before it, the column defaulted to 'off' and there was no way to say
  // "follow the account" -- so an account switching recording on reached
  // nothing, because every untouched extension said off. Existing 'off' rows
  // are the untouched ones and become 'inherit'.
  //
  // Safe in the only direction that matters: recording_settings.mode defaults
  // to 'off' as well, so nothing starts recording because of this. An account
  // that wants recording still has to ask for it.
  if (!db.prepare(`SELECT count(*) AS n FROM extensions WHERE call_recording='inherit'`).get().n) {
    const { changes } = db
      .prepare(`UPDATE extensions SET call_recording='inherit' WHERE call_recording='off'`)
      .run();
    if (changes) console.log(`[db] ${changes} extension(s) now follow their account's recording policy`);
  }

  // Indexes on late-added columns; must run after the ALTERs above, which is
  // why they are not in schema.sql. One of them was put there once, and every
  // install from before its column refused to start: schema.sql runs first,
  // the table already exists without the column, and the index fails. A test
  // in migrate-upgrade.test.js now refuses that shape.
  db.exec('CREATE INDEX IF NOT EXISTS idx_ext_user ON extensions(user_id)');
  // The pages sent to one paging group, newest first.
  db.exec('CREATE INDEX IF NOT EXISTS idx_call_quality_group ON call_quality(group_id, id)');
  // One connection, one account. A partial index so the empty default -- an
  // account with no connection set -- does not collide with every other
  // account that also has none.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_connection
       ON tenants(telnyx_connection_id) WHERE telnyx_connection_id != ''`,
  );
  // After the index above, deliberately: it is the rule this must not break,
  // so it is in force before the backfill writes a row.
  adoptTrunkConnections();
  db.exec('CREATE INDEX IF NOT EXISTS idx_users_plan ON users(plan_id)');
  // One row per call record, however it reached the portal: the live event
  // and the file read back after an outage carry the same key, and the second
  // is refused here rather than counted (and billed) twice. Partial, because
  // rows from before the key existed all have it empty.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_cdrs_key ON cdrs(cdr_key) WHERE cdr_key != ''");
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_events_call ON usage_events(call_id) WHERE call_id != ''");
  // Once, as the column arrives: receptionist minutes noted for a call the
  // receptionist never answered. They are not charged any more, and these had
  // not been put on a bill yet. A bill already made keeps its line.
  if (added.has('usage_events.call_id')) {
    const { changes } = db
      .prepare(
        `DELETE FROM usage_events
          WHERE kind = 'ai_receptionist'
            AND EXISTS (SELECT 1 FROM cdrs c WHERE usage_events.ref = 'cdr:' || c.id AND c.id = CAST(substr(usage_events.ref, 5) AS INTEGER) AND c.disposition != 'ANSWERED')
            AND NOT EXISTS (SELECT 1 FROM invoice_usage u JOIN invoices i ON i.id = u.invoice_id
                             WHERE u.kind = 'ai_receptionist' AND u.ref = 'usage:' || usage_events.id AND i.status != 'void')`,
      )
      .run();
    if (changes) console.log(`[db] ${changes} call(s) an AI receptionist never answered will not be charged as its minutes`);
  }
  // Every provisioning request resolves an account by this, and it is the one
  // lookup on an unauthenticated route -- so it must not degrade to a scan.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_provisioning_token
       ON tenants(provisioning_token) WHERE provisioning_token != ''`,
  );
  // Every account with a URL is always-available, and there is no longer a
  // switch for it.
  //
  // A phone the vendor's cloud redirects here boots at a moment nobody chose:
  // it is unboxed at a customer site, or factory reset by somebody who is not
  // us. A window it happens to arrive outside of is a handset that comes up
  // blank, at a site nobody here can reach, with nothing on any screen saying
  // why. So the setting is gone and the answer is yes -- which for every
  // account that had it switched on is what was already happening, and for the
  // rest is the difference between a phone provisioning itself and not.
  //
  // Accounts with no URL are left alone. They cannot serve anything either
  // way, and writing to them would only be noise in this log.
  {
    const opened = db
      .prepare(
        `UPDATE tenants SET provisioning_always = 1
          WHERE provisioning_token != '' AND provisioning_always != 1`,
      )
      .run().changes;
    if (opened) {
      console.log(
        `[db] ${opened} account(s) served phones only inside a window -- now always, which is what `
          + 'a phone redirected by RPS or FDPS needs',
      );
    }
  }
  // Every device gets a web password of its own.
  //
  // Generated here rather than when a file is next rendered, because a
  // credential minted during a render is a credential that appears at a
  // moment nobody chose -- and this platform has been bitten by exactly that
  // before (see provisioningCredential). A phone's file should be the same
  // file on Tuesday as it was on Monday unless somebody changed something.
  {
    const rows = db.prepare("SELECT id FROM devices WHERE web_password = ''").all();
    if (rows.length) {
      const set = db.prepare('UPDATE devices SET web_password = ? WHERE id = ?');
      db.transaction(() => {
        for (const r of rows) set.run(encrypt(webSecret()), r.id);
      })();
      console.log(
        `[db] issued a web-interface password to ${rows.length} device(s) -- read it under the `
        + "phone's SIP details, and it reaches the handset the next time it fetches its file",
      );
    }
  }
  /*
   * A mailbox numbered like every ring group, for the groups that predate the
   * rule.
   *
   * The rule: a ring group's greetings live in the mailbox that holds its
   * number, so they can be recorded from any handset through the ordinary
   * voicemail menu -- dial in, open mailbox 600, press 0. A group made from
   * now on gets its mailbox at the moment it is saved. The ones already here
   * get it now, or the greetings tab on each of them would open on a mailbox
   * that does not exist and the fallback would still land in the first
   * member's personal box.
   *
   * Only where no mailbox holds that number at all. One that does and belongs
   * to no extension is a general mailbox somebody made by hand for exactly
   * this purpose, and it is adopted rather than duplicated -- the UNIQUE on
   * (tenant_id, mailbox) would refuse a second anyway. One that belongs to an
   * extension cannot exist alongside the group: the numbering check refuses a
   * group and an extension on the same number.
   *
   * The PIN is minted like an extension's -- random, encrypted -- and never
   * 1234. A department mailbox reachable from any phone in the world with a
   * default PIN is a mailbox anybody opens.
   */
  {
    // Menus follow the same rule as groups: the greeting is the mailbox's
    // name recording, so a menu without a mailbox is a menu whose greeting
    // can only ever be a file somebody copied onto the switch by hand.
    const orphans = db
      .prepare(
        `SELECT g.tenant_id, g.number, g.name, 'group' AS kind
           FROM ring_groups g
          WHERE NOT EXISTS (
            SELECT 1 FROM voicemail_boxes b
             WHERE b.tenant_id = g.tenant_id AND b.mailbox = g.number)
         UNION ALL
         SELECT i.tenant_id, i.number, i.name, 'menu' AS kind
           FROM ivrs i
          WHERE NOT EXISTS (
            SELECT 1 FROM voicemail_boxes b
             WHERE b.tenant_id = i.tenant_id AND b.mailbox = i.number)`,
      )
      .all();
    if (orphans.length) {
      const insert = db.prepare(
        `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, pin)
         VALUES (?, NULL, ?, ?, ?)
         ON CONFLICT(tenant_id, mailbox) DO NOTHING`,
      );
      db.transaction(() => {
        for (const g of orphans) insert.run(g.tenant_id, g.number, g.name, encrypt(randomPin(PIN_DIGITS)));
      })();
      const groups = orphans.filter((o) => o.kind === 'group').length;
      const menus = orphans.length - groups;
      console.log(
        `[db] gave ${groups} ring group(s) and ${menus} menu(s) a mailbox numbered like them -- their `
        + 'greetings live there, and can be recorded from any handset',
      );
    }
  }
  // And the request names a MAC, which is how the device is found.
  db.exec("CREATE INDEX IF NOT EXISTS idx_devices_mac ON devices(mac_address) WHERE mac_address != ''");
  // Hot desking: the line somebody is signed in to a desk phone with. Every
  // query that finds a line's phones asks this as well as extension_id.
  db.exec('CREATE INDEX IF NOT EXISTS idx_devices_hotdesk_ext ON devices(hotdesk_extension_id)');
  // One app install, one device. Partial, because every device that is not an
  // app install has the empty default here and they must not collide with
  // each other -- an ordinary unique index would allow exactly one desk phone
  // on the whole platform.
  //
  // Scoped by tenant as well: the identifier comes from the app, so it is a
  // value a stranger chooses, and a global key would let one account's app
  // claim a name and deny it to another's.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_install
       ON devices(tenant_id, install_id) WHERE install_id != ''`,
  );
  // Which install a session holds, asked each time a session ends. Partial,
  // because only a signed-in app install has one.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_devices_session ON devices(session_id) WHERE session_id != ''`);
  // Tax rates, loaded once. A table with no rows in it means every quote
  // shows no tax and says the state is unknown -- correct, but useless out of
  // the box, so the starting estimates go in on first migrate.
  // The role decides which door an account uses, so the two are kept in step
  // on every start rather than at the moment the column appeared. Anything
  // that writes a user -- the seed, a script, a hand-run INSERT -- gets the
  // invariant for free instead of having to remember it, and a row that drifts
  // is corrected rather than left as an account that can sign in to the wrong
  // place.
  {
    const { changes } = db
      .prepare(
        `UPDATE users
            SET account_kind = CASE WHEN role = 'customer_user' THEN 'phone' ELSE 'portal' END
          WHERE account_kind != CASE WHEN role = 'customer_user' THEN 'phone' ELSE 'portal' END`,
      )
      .run();
    if (changes) console.log(`[db] ${changes} account(s) moved to the login their role implies`);
  }

  migrateStaffOut();
  retireOrphanedPersonLines();
  migrateLegacyAssignments();
  releaseOrphanedNumbers();
  encryptStoredSecrets();
  // After the encryption sweep, deliberately. Both copies of a PIN have to be
  // in the same form before comparing them, or a plaintext line and its
  // encrypted mailbox read as a disagreement on every start.
  mirrorExtensionPins();
  alignDeviceCodecs();
  seedEndpointUsers();

  taxSeed();
  surchargeSeed();
  agreementSeed();
  offerStarterPhoneModels();
  refreshStarterPhoneModels();

  // What the delivery sweep asks for: pending, and due.
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_faxmsg_delivery ON fax_messages(delivery_status, delivery_next_attempt_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_quotes_delivery ON quotes(delivery_status, delivery_next_attempt_at)',
  );
  // The public link resolves by this and nothing else, on an unauthenticated
  // route -- so it is the one lookup that must not degrade to a table scan.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_quotes_token ON quotes(accept_token)');
  // A conversation is one of the account's numbers and one other number.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sms_conversation ON sms_messages(did_id, peer_number, id)');
  // The same inbound text delivered twice -- a carrier retry, or a replay --
  // is one message. Partial, because outbound rows share provider ids with
  // nothing and old rows have none.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_inbound_provider
       ON sms_messages(provider_id) WHERE direction = 'in' AND provider_id != ''`,
  );
}

/**
 * Loads the starting tax table.
 *
 * Inlined rather than imported from services/tax.js because that module
 * imports `db` from here -- and a migration that depends on a service that
 * depends on the migration is a cycle waiting to bite. The rates themselves
 * live there; this only puts them in once.
 */
function taxSeed() {
  if (db.prepare('SELECT count(*) AS n FROM tax_rates').get().n) return;
  const rows = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'data', 'tax-rates.json'), 'utf8'),
  );
  const insert = db.prepare(
    `INSERT INTO tax_rates (state, name, tax_pct, e911_cents, note, basis)
     VALUES (?,?,?,?,?,?)`,
  );
  db.transaction(() => {
    for (const r of rows) insert.run(r.state, r.name, r.tax_pct, r.e911_cents, r.note, r.basis);
  })();
  // Loudly, because every one of these is unverified until somebody says
  // otherwise, and an unreviewed rate on a real invoice is somebody else's
  // money.
  console.log(
    `[db] loaded ${rows.length} starting tax rate(s) -- estimates, none verified. ` +
      'Review them under Settings > Tax rates before billing.',
  );
}

/**
 * The itemised surcharges the platform ships (federal USF, and Ohio's state,
 * county and city lines), brought up to date on every start -- see
 * lib/surcharge-seed.js for what moves and what is left alone.
 */
function surchargeSeed() {
  const r = syncShippedSurcharges(db);
  if (r.added) {
    console.log(
      `[db] loaded ${r.added} tax surcharge(s) -- from their sources, none verified by you. ` +
        'Review them under Tax rates before the next invoice run.',
    );
  }
  for (const state of r.itemised) console.log(`[db] ${state} invoices now carry itemised surcharges in place of its single tax percentage`);
  for (const line of r.e911) console.log(`[db] 911 fee brought up to date -- ${line}`);
  for (const line of r.moved) console.log(`[db] surcharge rate updated -- ${line}`);
  for (const line of r.kept) console.log(`[db] surcharge left as you set it -- ${line}`);
}

/**
 * The three ways a reseller earns, present on every install.
 *
 * These are the platform's terms, not a catalogue somebody curates: there is
 * no screen to add a fourth, because adding one is a commercial decision that
 * changes what the platform pays out, and it belongs in a deploy rather than
 * in a form. Seeded here so a fresh deployment has them before the first
 * reseller is created -- an empty agreement list is what made that first
 * reseller fail on a foreign key.
 *
 * Only the revenue share carries a rate. Markup has none by definition: the
 * reseller sets retail and keeps the difference.
 */
const AGREEMENTS = [
  {
    // The platform holds the customer's contract, bills and collects. The
    // reseller sells, sets the price and gives first-line support, and is
    // paid the difference between what the customer paid and their buy
    // price (services/reseller-payouts.js). No rate: the price is the
    // reseller's and the buy price is the plan's.
    name: 'Co-Op',
    model: 'coop',
    rate: 0,
    description:
      'The platform is the customer’s provider: it holds the contract, bills and collects. The reseller sets ' +
      'the price and is paid what the customer paid less their buy price, on money actually collected.',
  },
  {
    name: 'Revenue share',
    model: 'revshare',
    rate: 3,
    description: '3% of what is actually collected from the customer, not of what was billed.',
  },
  {
    name: 'Retail markup',
    model: 'markup',
    rate: 0,
    description: 'The reseller sets their own retail price and keeps everything above wholesale.',
  },
];

/**
 * Withdraws an agreement the platform no longer offers.
 *
 * Only when nobody is on it. A reseller pointing at it has terms that were
 * agreed with them, and the foreign key is ON DELETE SET NULL -- so deleting
 * underneath them would not error, it would quietly drop them onto the
 * legacy discount fallback and change what they are paid. Left in place and
 * reported instead, so the decision to move them stays a human one.
 */
function retireAgreement(model) {
  const plan = db.prepare('SELECT id, name FROM reseller_plans WHERE model = ?').get(model);
  if (!plan) return;
  const inUse = db
    .prepare('SELECT count(*) AS n FROM resellers WHERE reseller_plan_id = ?')
    .get(plan.id).n;
  if (inUse) {
    console.warn(
      `[db] ${plan.name} is no longer offered but ${inUse} reseller(s) are still on it. ` +
        'Move them to another agreement, and it will be removed on the next start.',
    );
    return;
  }
  db.prepare('DELETE FROM reseller_plans WHERE id = ?').run(plan.id);
  console.log(`[db] withdrew the ${plan.name} agreement -- nobody was on it`);
}

function agreementSeed() {
  const insert = db.prepare(
    `INSERT INTO reseller_plans (name, model, description, rate, status)
     VALUES (?,?,?,?,'active')`,
  );
  // Matched on model rather than truncating and reloading: a reseller row
  // points at one of these by id, and replacing them would leave every
  // existing agreement dangling.
  const existing = db.prepare('SELECT model FROM reseller_plans WHERE model = ?');
  let added = 0;
  let coopArrived = false;
  db.transaction(() => {
    for (const a of AGREEMENTS) {
      if (existing.get(a.model)) continue;
      insert.run(a.name, a.model, a.description, a.rate);
      added++;
      if (a.model === 'coop') coopArrived = true;
    }
  })();
  if (added) console.log(`[db] added ${added} reseller agreement(s)`);

  // The day Co-Op arrives on a deployment, every reseller goes onto it.
  //
  // That is the operator's decision, made when Co-Op was built: selling at
  // wholesale to resellers who then bill their own customers was the wrong
  // arrangement, and the platform is to be the provider for all of them.
  // Once, and only then -- after it, which agreement a reseller is on is set
  // on the Resellers page like anything else, and a start must not put it
  // back. The date is kept because it is the line between invoices the
  // reseller may have collected on themselves and ones the platform
  // collects and pays a share of.
  if (coopArrived) {
    const coop = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get();
    const moved = db
      .prepare("UPDATE resellers SET reseller_plan_id = ?, coop_since = date('now')")
      .run(coop.id).changes;
    if (moved) {
      console.log(
        `[db] moved ${moved} reseller(s) onto the Co-Op agreement: the platform now bills and collects from ` +
          'their customers under its own name, and pays each reseller their margin (Payouts)',
      );
    }
  }
  retireAgreement('fixed_margin');
}

export function hasColumn(table, column) {
  return (
    db.prepare(`SELECT count(*) AS n FROM pragma_table_info(?) WHERE name = ?`).get(table, column).n >
    0
  );
}

export function isEmpty() {
  const row = db
    .prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='users'`)
    .get();
  if (!row.n) return true;
  return db.prepare('SELECT count(*) AS n FROM users').get().n === 0;
}

export { DB_PATH };
