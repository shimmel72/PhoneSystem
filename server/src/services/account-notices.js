import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { PLATFORM_BRAND } from '../lib/email-layout.js';
import { accountChangeEmail, connectionStoppedEmail, directoryWaitingEmail, phonesKeptEmail, ssoAttentionEmail } from './email-templates.js';
import { brandForTenant, brandForReseller } from './branding.js';
import { PLATFORM_ROLES } from '../lib/platform-policy.js';

/**
 * Telling somebody that their sign-in details changed.
 *
 * Nothing did. A password could be changed, two-step sign-in turned off, or
 * the address a login answers to moved somewhere else, and the person whose
 * login it was found out -- if at all -- the next time they could not sign
 * in. For the change somebody makes to their own account that is merely
 * quiet; for the one somebody else makes with a stolen password it is the
 * whole attack going unnoticed. The FCC's CPNI rules (47 CFR 64.2010(f)) say
 * the same thing as a requirement: tell the customer at once when a password,
 * a backup way in, or an address of record is created or changed, without
 * repeating the changed data, and not only at the new address.
 *
 * Three rules this follows everywhere:
 *
 *   - It never blocks or fails the change. The change is the point and the
 *     notice is a courtesy that cannot be allowed to undo it: everything here
 *     is caught, and the send happens after the response has been decided.
 *   - It never carries the new value. Not the password, not the number, not
 *     the new address in the copy sent to the old one.
 *   - It never names who made the change, only what kind of person: "you",
 *     "an administrator of your account", "your provider's support staff".
 *     A name in a notice sent to an address that may no longer be the
 *     person's is a name handed to whoever reads it.
 *
 * A message that cannot be sent -- no mail configured, a server refusing it --
 * is written to the service log, by kind of change and account id, never with
 * the message body.
 */

/** Which table an account is in. Ids repeat across the two, so this is never implied. */
const TABLE = { user: 'users', staff: 'staff' };

/** Stands in for a person when the change was made by following an emailed link. */
export const BY_LINK = Object.freeze({ link: true });

/** Sends still in flight, so a test can wait for them rather than sleep. */
const pending = new Set();
export const noticesSettled = () => Promise.allSettled([...pending]);

/**
 * Who made the change, in the words the notice uses.
 *
 * Decided from the actor and the account rather than passed in as text, so
 * every route says it the same way and none of them can put a name in it.
 */
export function changedBy(actor, kind, account) {
  if (!actor || actor.link) return 'someone using a link emailed to this address';
  const actorKind = actor.is_staff ? 'staff' : 'user';
  if (kind !== 'tenant' && actorKind === kind && Number(actor.id) === Number(account?.id)) return 'you';
  // A customer's people, and a customer account's own settings: their own
  // administrators, or the provider's staff from outside the account.
  if (kind === 'user' || kind === 'tenant') {
    return actor.is_staff ? 'your provider’s support staff' : 'an administrator of your account';
  }
  // A reseller's staff changed by the platform's own staff (who belong to no
  // reseller): from outside, so the provider. Anyone else changing a staff
  // login is an administrator of the same one.
  if (actor.is_staff && !actor.reseller_id && account?.reseller_id) return 'your provider’s support staff';
  return 'an administrator of your account';
}

/** Now, in the zone the reader reads times in, worded the way people write it. */
export function whenFor(zone) {
  const at = new Date();
  const opts = {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  };
  try {
    return at.toLocaleString('en-US', { ...opts, timeZone: zone || 'UTC' });
  } catch {
    // A zone this machine does not know. UTC, said as such, beats nothing.
    return at.toLocaleString('en-US', { ...opts, timeZone: 'UTC' });
  }
}

const platformZone = () => process.env.PLATFORM_TIMEZONE || 'America/New_York';

/** The account, its brand and its zone -- the same rule the welcome email uses for the brand. */
function contextFor(kind, id) {
  const table = TABLE[kind];
  if (!table) return null;
  const account = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(Number(id));
  if (!account) return null;
  if (kind === 'user' && account.tenant_id) {
    const { brand, tenant } = brandForTenant(account.tenant_id);
    const zone = account.timezone ||
      db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(account.tenant_id)?.timezone ||
      platformZone();
    return { account, brand, tenant, zone };
  }
  const brand = kind === 'staff' ? brandForReseller(account.reseller_id) : PLATFORM_BRAND;
  return { account, brand, tenant: null, zone: account.timezone || platformZone() };
}

/** Who to tell if it was not them: the provider's support address when it has one. */
const supportFor = (brand) => String(brand?.support_email || brand?.support_phone || '').trim();

/** Distinct, non-empty addresses, compared the way mail servers compare them. */
function recipientsOf(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const address = String(raw ?? '').trim();
    if (!address || seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    out.push(address);
  }
  return out;
}

/**
 * Hands the messages to the mail driver after the current request has
 * finished deciding its answer. Never throws; failures are logged.
 */
function deliver(messages, label) {
  if (!messages.length) return;
  let driver;
  try {
    driver = mailer();
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
    return;
  }
  if (!driver.configured) {
    console.log(`[notice] ${label} not emailed: no mail transport is configured`);
    return;
  }
  const job = new Promise((resolve) => setImmediate(resolve)).then(async () => {
    for (const message of messages) {
      try {
        await driver.send(message);
      } catch (err) {
        console.error(`[notice] ${label} could not be emailed: ${String(err?.message ?? err).slice(0, 200)}`);
      }
    }
  });
  pending.add(job);
  job.finally(() => pending.delete(job));
}

/**
 * A change to one login: a password, two-step sign-in, a phone for codes, or
 * the address it signs in with.
 *
 * `kind` is 'user' or 'staff'; `change` is a key of ACCOUNT_CHANGES in
 * email-templates.js. `actor` is whoever made the change (req.user), or
 * BY_LINK. `recipients` replaces the account's own address -- used for an
 * address change, where the old address and the new one are both told.
 *
 * Call it after the change has been written. It reads the account fresh, so
 * the name and brand are the ones that are true now.
 */
export function noticeOfChange({ kind, id, change, actor, recipients = null }) {
  const label = `${change} on ${kind} ${id}`;
  try {
    const ctx = contextFor(kind, id);
    if (!ctx) return;
    const to = recipientsOf(recipients ?? [ctx.account.email]);
    const when = whenFor(ctx.zone);
    const by = changedBy(actor, kind, ctx.account);
    deliver(
      to.map((address) =>
        accountChangeEmail({
          to: address,
          name: ctx.account.name,
          change,
          when,
          by,
          support: supportFor(ctx.brand),
          tenant: ctx.tenant,
          brand: ctx.brand,
        }),
      ),
      label,
    );
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
  }
}

/**
 * The same change, told to the other people who administer the login. For the
 * one kind of change that the person themselves may be the last to hear of:
 * whoever takes a lost phone's place may have their mailbox too.
 */
export function noticeToOthers({ kind, id, change, actor, recipients }) {
  const label = `${change} on ${kind} ${id}`;
  try {
    const ctx = contextFor(kind, id);
    if (!ctx) return;
    const own = String(ctx.account.email).toLowerCase();
    const when = whenFor(ctx.zone);
    const by = changedBy(actor, kind, ctx.account);
    deliver(
      recipientsOf(recipients)
        .filter((address) => address.toLowerCase() !== own)
        .map((address) =>
          accountChangeEmail({
            to: address,
            change,
            whose: `${ctx.account.name} (${ctx.account.email})`,
            when,
            by,
            support: supportFor(ctx.brand),
            tenant: ctx.tenant,
            brand: ctx.brand,
          }),
        ),
      label,
    );
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
  }
}

/**
 * The account's own administrators: the people who can put a contact detail
 * back. Told when there is no earlier address to tell, so a notice never goes
 * to the new address alone.
 */
function accountAdmins(tenantId) {
  return adminLogins(tenantId).map((r) => r.email);
}

/** The same, as the logins they are: each one's id and address. */
function adminLogins(tenantId) {
  return db
    .prepare(
      `SELECT id, email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active'
        ORDER BY id`,
    )
    .all(Number(tenantId));
}

/**
 * The billing contact address on a customer account changed: both addresses
 * are told, in the account's brand and time zone. Where there was no address
 * before, the account's administrators are told instead of the old one.
 */
export function noticeOfBillingEmailChange({ tenantId, before, after, actor }) {
  try {
    const list = [before, after];
    if (!String(before ?? '').trim()) list.push(...accountAdmins(tenantId));
    tenantNotice({ tenantId, change: 'billing_email', actor, recipients: list });
  } catch (err) {
    console.error(`[notice] billing_email on tenant ${tenantId} not emailed: ${err.message}`);
  }
}

/**
 * The postal address on a customer account changed. An address of record in
 * the CPNI rules is a postal one as well as an email one. Told to the billing
 * contact, or to the administrators when there is none; never with the
 * address itself in it.
 */
export function noticeOfAddressChange({ tenantId, actor }) {
  try {
    const row = db.prepare('SELECT billing_email FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return;
    const billing = String(row.billing_email ?? '').trim();
    tenantNotice({ tenantId, change: 'address', actor, recipients: billing ? [billing] : accountAdmins(tenantId) });
  } catch (err) {
    console.error(`[notice] address on tenant ${tenantId} not emailed: ${err.message}`);
  }
}

/** One notice about a customer account's own details, to the addresses given. */
function tenantNotice({ tenantId, change, actor, recipients }) {
  const label = `${change} on tenant ${tenantId}`;
  try {
    const row = db.prepare('SELECT id, name, timezone FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return;
    const { brand, tenant } = brandForTenant(row.id);
    const when = whenFor(row.timezone || platformZone());
    const by = changedBy(actor, 'tenant', row);
    deliver(
      recipientsOf(recipients).map((address) =>
        accountChangeEmail({
          to: address,
          name: row.name,
          change,
          when,
          by,
          support: supportFor(brand),
          tenant: tenant ?? { id: row.id, name: row.name },
          brand,
        }),
      ),
      label,
    );
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
  }
}

/**
 * Whether this person is one of the account's own administrators: signed in
 * as a person (not with a key), on this account, as its administrator.
 *
 * Not who to leave out of a notice: a reseller or the platform can make a
 * login like that with a password of its own choosing, so the notices below
 * go to every administrator but the one who acted, whoever they are.
 */
export const isOwnAdministrator = (actor, tenantId) =>
  Boolean(actor && !actor.is_staff && !actor.link && actor.role === 'customer_admin' && Number(actor.tenant_id) === Number(tenantId));

/** In which role somebody acted, in the words the notice uses. */
function roleOf(actor, apiKey, tenantId) {
  if (apiKey) return 'with an API key of this account';
  if (actor?.role === 'directory') return 'the account’s staff directory, with one of its tokens';
  if (isOwnAdministrator(actor, tenantId)) return 'an administrator of this account';
  if (!actor?.is_staff) return actor?.role === 'customer_admin' ? 'an administrator of another account' : 'a person on this account who is not one of its administrators';
  if (actor.role === 'super_admin') return 'a full administrator of the platform';
  if (PLATFORM_ROLES[actor.role]) return `${PLATFORM_ROLES[actor.role].label}, of the platform’s staff`;
  if (actor.role === 'reseller_admin') return 'an administrator at your provider';
  if (actor.role === 'reseller_tech') return 'technical staff at your provider';
  return 'staff of your provider';
}

/**
 * One of the notices that name who did it (NAMED in email-templates.js), to
 * every active administrator of the account but whoever did it, and but the
 * logins whose ids are in `except`.
 *
 * Unlike the notices above, these name the person. They go only to the
 * account's own administrators, never to an address that may have changed
 * hands, and each is about something that lets somebody read what is not
 * theirs: who did it is the one thing the administrators need to know to ask
 * about it.
 *
 * Whoever did it is left out only when they did it in person: one signed in
 * with a key is told too, since the key may not be in their hands. Answers how
 * many administrators it is sent to.
 *
 * Left out by which login they are, never by address. An address is whatever
 * somebody typed, and the one who typed it may have typed a real
 * administrator's, in other capitals: left out by address, that administrator
 * was left out with it, and told nothing of a login that could then switch
 * them off.
 */
function noticeToAdministrators({ tenantId, actor, apiKey = null, change, except = [], ...rest }) {
  const label = `${change} on tenant ${tenantId}`;
  try {
    const row = db.prepare('SELECT id, name, timezone FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return 0;
    const { brand, tenant } = brandForTenant(row.id);
    const when = whenFor(row.timezone || platformZone());
    const who = [actor?.name, actor?.email && `(${actor.email})`].filter(Boolean).join(' ') || 'somebody';
    const by = `${who}, ${roleOf(actor, apiKey, row.id)}`;
    const left = new Set(
      [...except, !apiKey && actor && !actor.is_staff && !actor.link ? actor.id : null]
        .filter((id) => id !== null && id !== undefined)
        .map(Number),
    );
    const to = recipientsOf(adminLogins(row.id).filter((login) => !left.has(Number(login.id))).map((login) => login.email));
    deliver(
      to.map((address) =>
        accountChangeEmail({
          to: address,
          name: row.name,
          change,
          when,
          by,
          support: supportFor(brand),
          tenant: tenant ?? { id: row.id, name: row.name },
          brand,
          ...rest,
        }),
      ),
      label,
    );
    return to.length;
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
    return 0;
  }
}

/**
 * Single sign-on of an account was set up, changed or switched off: every
 * other administrator is told at once, by name, who it was and in which role.
 * Whoever can change it can point it at an identity provider of their own and
 * sign in through it as anybody on the account.
 *
 * `change` is sso_on, sso_changed or sso_off; `signsInAt` the host of the
 * identity provider, never the whole address or anything secret; `secondStep`
 * whether the portal's own second step is left to the identity provider.
 * Answers how many administrators it is sent to.
 */
export function noticeOfSsoChange({ tenantId, actor, apiKey = null, change, signsInAt = '', offered = null, secondStep = null, more = [] }) {
  return noticeToAdministrators({ tenantId, actor, apiKey, change, signsInAt, offered, secondStep, more });
}

/**
 * SAML sign-on of an account needs looking at (ssoAttentionEmail in
 * email-templates.js): to every active administrator of the account. Nobody
 * did it, so nobody is left out. Answers how many.
 */
export function noticeOfSsoAttention({ tenantId, kind, rows = [] }) {
  const label = `sso ${kind} on tenant ${tenantId}`;
  try {
    const row = db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return 0;
    const { brand } = brandForTenant(row.id);
    const to = recipientsOf(accountAdmins(row.id));
    deliver(to.map((address) => ssoAttentionEmail({ to: address, account: row.name, kind, rows, support: supportFor(brand), brand })), label);
    return to.length;
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
    return 0;
  }
}

/**
 * The account's staff directory was switched on, changed or switched off, or
 * a token for it made or revoked: told like single sign-on, to every
 * administrator but whoever did it, by name. `more` is what changed, as
 * [label, value] rows, never a token. Answers how many.
 */
export function noticeOfDirectoryChange({ tenantId, actor, change, more = [] }) {
  return noticeToAdministrators({ tenantId, actor, change, more });
}

/** What made a login an administrator, in the words the notice uses. */
const BECAME = {
  created: 'A new login',
  promoted: 'An existing login made an administrator',
  restored: 'A login switched back on',
};

/**
 * A login became an administrator of the account: made as one, made one, or
 * switched back on as one. Told to the other administrators, not to the login
 * itself (`login.id`), whose address is whatever whoever made it typed.
 * Answers how many.
 */
export function noticeOfNewAdministrator({ tenantId, actor, apiKey = null, login, how }) {
  return noticeToAdministrators({
    tenantId,
    actor,
    apiKey,
    change: 'admin_added',
    except: [login.id],
    whose: `${login.name} (${login.email})`,
    more: [['How', BECAME[how] ?? BECAME.created]],
  });
}

/** What a copy of chat covers, in the words the notice uses. Never whose or which. */
const COPY_OF = {
  account: 'Every conversation on the account',
  people: 'What some people wrote or could read',
  conversation: 'Some conversations',
};

/**
 * A copy of the account's team chat was asked for: told to the other
 * administrators, with who asked and what it covers. Not the reason, nor who
 * or which conversations it is about, nor a word of chat: those are on the
 * Copies list, and an email is read in more places than the portal is.
 * Answers how many.
 */
export function noticeOfChatCopy({ tenantId, actor, scope }) {
  return noticeToAdministrators({ tenantId, actor, change: 'chat_copy', more: [['Of', COPY_OF[scope] ?? COPY_OF.account]] });
}

/**
 * Phones that stopped being ordinary phones because a login or a line was
 * switched off, to the account's administrators. The person who did it is
 * looking at the login; the phone is on a wall in another room, and the people
 * who use it are about to be told by a recording that every number they try is
 * not in service.
 */
export function noticeOfPhonesOff({ tenantId, who, phones }) {
  const label = `phones kept for emergency calls on tenant ${tenantId}`;
  try {
    const row = db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return;
    const { brand } = brandForTenant(row.id);
    deliver(
      recipientsOf(accountAdmins(row.id)).map((to) =>
        phonesKeptEmail({ to, account: row.name, who, phones, support: supportFor(brand), brand })),
      label,
    );
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
  }
}

/**
 * The account's staff directory asked for something only an administrator
 * may let happen (services/directory.js): `kind` is 'last_admin',
 * 'many_leaving' or 'admin_back'. To the account's administrators, and for the last
 * administrator to the billing address as well: the one administrator there
 * is may be the person who is leaving.
 */
export function noticeOfDirectoryWaiting({ tenantId, kind, people }) {
  const label = `directory ${kind} on tenant ${tenantId}`;
  try {
    const row = db.prepare('SELECT id, name, billing_email FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return 0;
    const { brand } = brandForTenant(row.id);
    const to = recipientsOf([...accountAdmins(row.id), ...(kind === 'last_admin' ? [row.billing_email] : [])]);
    deliver(to.map((address) => directoryWaitingEmail({ to: address, account: row.name, kind, people, support: supportFor(brand), brand })), label);
    return to.length;
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
    return 0;
  }
}

/**
 * A connected service that has stopped taking notices, to the account's
 * administrators: whoever relied on the channel sees only that it is quiet.
 */
export function noticeOfConnectionStopped({ tenantId, service, name, link, crm = '' }) {
  const label = `${service} stopped on tenant ${tenantId}`;
  try {
    const row = db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!row) return;
    const { brand } = brandForTenant(row.id);
    deliver(
      recipientsOf(accountAdmins(row.id)).map((to) => connectionStoppedEmail({ to, account: row.name, service, name, link, crm, support: supportFor(brand), brand })),
      label,
    );
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
  }
}

/**
 * Sends one message the same careful way: in the background, never throwing,
 * logged by label when it cannot go. For the "forgot password" email, which
 * has a link in it and so is composed by its caller.
 */
export function sendQuietly(message, label) {
  try {
    deliver([message], label);
  } catch (err) {
    console.error(`[notice] ${label} not emailed: ${err.message}`);
  }
}
