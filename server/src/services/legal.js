import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { LEGAL_DIR } from './agreements.js';
import { personalPortalSql } from '../lib/personal-portal.js';

/**
 * What each customer was told about 911, and which terms they accepted.
 *
 * 47 CFR 9.11(b)(5) requires an interconnected VoIP provider to tell every
 * subscriber how 911 on the service differs from 911 on a landline, to obtain
 * an affirmative acknowledgement, and to keep a record of it. Until this
 * existed nothing was recorded: a quote was accepted with a typed name that
 * neither showed nor linked anything, and an account opened by hand had no
 * record at all.
 *
 * Two documents, and the difference between them is the point of most of
 * this file:
 *
 *   The 911 notice is required now and is factual. It is a file in the
 *   repository (docs/legal/911-notice.md) with a version line, and the
 *   version in that file is the one everybody is asked about. Changing the
 *   version asks everybody again.
 *
 *   The service terms are a draft nobody has reviewed, full of [bracketed
 *   placeholders]. Nobody is asked to accept them until the platform
 *   operator publishes a version, and publishing is refused while the text
 *   still has a placeholder in it. What is published is copied into the
 *   database, so the draft can go on changing without changing what people
 *   accepted.
 *
 * Asking happens in the web portal only (and on the quote page). Nothing on
 * the server refuses a request because an acknowledgement is missing: the
 * mobile app cannot show a new screen, API clients and the owner's scripts
 * have nobody to show one to, and a phone system that stopped answering
 * because a box had not been ticked would be the worse outcome by far.
 */

export const NOTICE = '911-notice';
export const TERMS = 'terms';

const LABEL = { [NOTICE]: 'The 911 notice', [TERMS]: 'The service terms' };

// Settable for the tests, which need to put a new version in front of a
// running server; nothing has to set either, and a live server should not:
// the Agreements page always shows the files in docs/legal, so a terms file
// kept elsewhere would publish a text other than the one the operator read.
// The finished terms reach the server the way every other change does,
// committed to the repository and installed by update.sh.
const noticeFile = () => process.env.NOTICE_911_FILE || path.join(LEGAL_DIR, '911-notice.md');
const termsFile = () => process.env.TERMS_DRAFT_FILE || path.join(LEGAL_DIR, 'customer-service-agreement.md');

/** sha256 of the exact text, as hex: what an acceptance says was on the screen. */
export const contentHash = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

/** `**Version 1, dated 11 December 2026**`, on a line of its own. */
const VERSION_LINE = /^\*\*Version ([^\s,*]+),\s*dated ([^*\n]+?)\*\*\s*$/m;
const TITLE_LINE = /^#\s+(.+?)\s*$/m;

/**
 * A square-bracketed blank left for somebody to fill in: [STATE], [30],
 * [on receipt / within 15 days]. A Markdown link, [text](address), is not one.
 *
 * A blank may run over a line break -- the drafts wrap their longer choices
 * ("[in advance for Subscriptions and\nNumbers, ...]") -- so the match does
 * not stop at the end of a line. Stopping there let a text with only those
 * left in it be published and shown to customers. Each one found is given
 * back on one line, so it reads properly in an error message.
 */
const PLACEHOLDER = /\[[^\]]*\](?!\()/g;

export const placeholdersIn = (markdown) => [
  ...new Set((String(markdown ?? '').match(PLACEHOLDER) ?? []).map((blank) => blank.replace(/\s+/g, ' '))),
];

/**
 * The note every draft in docs/legal opens with: "> **Draft.** ... not
 * reviewed by a lawyer." It has no brackets in it, so the placeholder check
 * alone would let a text with every blank filled, and that note still at
 * the top, go out to customers. A lawyer's finished version drops it.
 */
const DRAFT_NOTE = /^>\s*\*\*Draft\b/m;

export const stillMarkedDraft = (markdown) => DRAFT_NOTE.test(String(markdown ?? ''));

// One line in the log per problem rather than one per page view.
let lastWarning = '';
function warnOnce(message) {
  if (message === lastWarning) return;
  lastWarning = message;
  console.error(`[legal] ${message}`);
}

/**
 * The 911 notice as it is in the repository now, or null when it cannot be
 * shown.
 *
 * Read from disk on every call, like the agreements, so a new version pulled
 * by update.sh is asked about without a restart. Null -- and nobody asked --
 * when the file is missing, has no version line, or has a bracketed
 * placeholder in it: a customer must never be shown a half-written legal
 * document, and a version nobody can name cannot be recorded. Each of those
 * is said in the log, because it means nobody is being asked.
 */
export function currentNotice() {
  const file = noticeFile();
  let markdown;
  try {
    markdown = fs.readFileSync(file, 'utf8');
  } catch (err) {
    warnOnce(`the 911 notice could not be read from ${file} (${err.code || err.message}); nobody is asked to acknowledge it until it can`);
    return null;
  }
  const version = VERSION_LINE.exec(markdown);
  if (!version) {
    warnOnce(`${file} has no "**Version N, dated D**" line; nobody is asked to acknowledge it until it has one`);
    return null;
  }
  const blanks = placeholdersIn(markdown);
  if (blanks.length) {
    warnOnce(`${file} still has bracketed placeholders (${blanks.slice(0, 3).join(', ')}); it is not shown to anybody until they are filled in`);
    return null;
  }
  return {
    document: NOTICE,
    title: TITLE_LINE.exec(markdown)?.[1] ?? '911 notice',
    version: version[1],
    dated: version[2].trim(),
    content_hash: contentHash(markdown),
    markdown,
    published_at: null,
  };
}

/** The terms file as it is on disk now: the draft the operator may publish. */
export function termsDraft() {
  const file = termsFile();
  let markdown;
  let stat;
  try {
    markdown = fs.readFileSync(file, 'utf8');
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  return {
    document: TERMS,
    title: TITLE_LINE.exec(markdown)?.[1] ?? 'Customer Service Agreement',
    content_hash: contentHash(markdown),
    placeholders: placeholdersIn(markdown),
    still_draft: stillMarkedDraft(markdown),
    updated_at: stat.mtime.toISOString(),
  };
}

/** The terms as last published, or null: until then nobody is asked to accept any. */
export function publishedTerms() {
  const row = db.prepare('SELECT * FROM legal_documents WHERE document = ? ORDER BY id DESC LIMIT 1').get(TERMS);
  return row ? { ...row, dated: row.published_at?.slice(0, 10) ?? '' } : null;
}

/** What a screen needs to show a document and send back what it showed. */
const forScreen = (doc) => ({
  document: doc.document,
  title: doc.title,
  version: doc.version,
  dated: doc.dated ?? '',
  content_hash: doc.content_hash,
  markdown: doc.markdown,
  published_at: doc.published_at ?? null,
});

/**
 * Publishes the terms file exactly as it is on the server now.
 *
 * `expected` is the hash of the text the operator was reading: publishing is
 * a statement that *this* text is ready, and a file that changed underneath
 * them is not what they read. Refused while a placeholder is left, and
 * refused when the same text is already the published one.
 */
export function publishTerms({ expected, by }) {
  const file = termsFile();
  let markdown;
  try {
    markdown = fs.readFileSync(file, 'utf8');
  } catch {
    throw new HttpError(
      404,
      'The Customer Service Agreement is missing from this server (docs/legal/customer-service-agreement.md). Run update.sh, then try again.',
    );
  }
  const blanks = placeholdersIn(markdown);
  if (blanks.length) {
    throw new HttpError(
      422,
      `This text still has ${blanks.length} bracketed placeholder${blanks.length === 1 ? '' : 's'} to fill in, such as ` +
        `${blanks.slice(0, 3).join(', ')}. Have a lawyer finish and approve it, commit the finished text to ` +
        'docs/legal/customer-service-agreement.md on the main branch of the repository (not on this server), ' +
        'run update.sh, and publish it then.',
      { placeholders: blanks },
    );
  }
  if (stillMarkedDraft(markdown)) {
    throw new HttpError(
      422,
      'This text still opens with its "Draft. … not reviewed by a lawyer" note. Once a lawyer has approved it, ' +
        'take that note out of docs/legal/customer-service-agreement.md on the main branch of the repository ' +
        '(not on this server), run update.sh, and publish it then.',
    );
  }
  const hash = contentHash(markdown);
  if (expected !== hash) {
    throw new HttpError(409, 'The agreement on the server has changed since you opened it. Read the new text, then publish it.');
  }
  if (publishedTerms()?.content_hash === hash) {
    throw new HttpError(409, 'This exact text is already the published version.');
  }
  // The day and the start of the hash: unique to the text, readable down a
  // phone line, and in order.
  const version = `${new Date().toISOString().slice(0, 10)}.${hash.slice(0, 8)}`;
  db.prepare(
    `INSERT INTO legal_documents
       (document, version, content_hash, title, markdown, published_by_id, published_by_email, published_by_name)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    TERMS,
    version,
    hash,
    TITLE_LINE.exec(markdown)?.[1] ?? 'Customer Service Agreement',
    markdown,
    by?.id ?? null,
    by?.email ?? '',
    by?.name ?? '',
  );
  return publishedTerms();
}

/**
 * Keeps the exact text of a notice version the first time somebody accepts
 * it. The repository has it too, but "what did they read" should not need a
 * git checkout to answer.
 */
function rememberText(doc) {
  if (doc.document !== NOTICE) return;
  db.prepare(
    `INSERT INTO legal_documents (document, version, content_hash, title, markdown)
     SELECT ?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM legal_documents WHERE document = ? AND version = ? AND content_hash = ?)`,
  ).run(doc.document, doc.version, doc.content_hash, doc.title, doc.markdown, doc.document, doc.version, doc.content_hash);
}

/** A customer's own login: never staff, never a reseller acting for a customer. */
const isCustomer = (user) =>
  Boolean(user) &&
  !user.is_staff &&
  (user.role === 'customer_admin' || user.role === 'customer_user') &&
  Boolean(user.tenant_id);

/**
 * The account's own acknowledgement of a version: by one of its
 * administrators in the portal, or on the quote that became the account. A
 * plain user's acknowledgement is theirs and not the account's.
 */
function accountAcceptance(tenantId, document, version) {
  if (!version) return null;
  return (
    db
      .prepare(
        `SELECT * FROM legal_acceptances
          WHERE tenant_id = ? AND document = ? AND version = ?
            AND (user_role = 'customer_admin' OR source IN ('quote', 'quote-carried'))
          ORDER BY id LIMIT 1`,
      )
      .get(tenantId, document, version) ?? null
  );
}

const personallyAccepted = (userId, document, version) =>
  Boolean(
    db
      .prepare(`SELECT 1 FROM legal_acceptances WHERE user_id = ? AND document = ? AND version = ? AND source = 'portal' LIMIT 1`)
      .get(userId, document, version),
  );

/**
 * What this person has to read before the portal lets them in, in order.
 *
 * The 911 notice for every person on a customer account, once per version:
 * the administrator who accepts it for the account and each plain user who
 * asks. Plain users are phone accounts that sign in to the desktop and
 * mobile apps, and to the web portal where they were given a page of their own
 * there (lib/personal-portal.js), so they meet the web step then; the apps can ask this same question with their own token
 * without anything here changing. The terms, once published, for an administrator of an account
 * that has not accepted the published version -- one administrator accepts
 * them for the account, and the others are not asked again.
 *
 * Empty for staff and resellers, always. Someone working inside a
 * customer's phone system is not that customer and cannot accept for it.
 */
export function pendingFor(user) {
  if (!isCustomer(user)) return [];
  const out = [];
  const notice = currentNotice();
  if (notice && !personallyAccepted(user.id, NOTICE, notice.version)) out.push(forScreen(notice));
  if (user.role === 'customer_admin') {
    const terms = publishedTerms();
    if (terms && !accountAcceptance(user.tenant_id, TERMS, terms.version)) out.push(forScreen(terms));
  }
  return out;
}

/** One line of text out of whatever was typed, the way the quote page keeps a name. */
const oneLine = (value, max) =>
  String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const INSERT = `INSERT INTO legal_acceptances
  (tenant_id, tenant_name, reseller_id, user_id, user_email, user_name, user_role, quote_id,
   document, version, content_hash, typed_name, source, carried_from, ip, user_agent, accepted_at)
  VALUES (@tenant_id, @tenant_name, @reseller_id, @user_id, @user_email, @user_name, @user_role, @quote_id,
          @document, @version, @content_hash, @typed_name, @source, @carried_from, @ip, @user_agent,
          coalesce(@accepted_at, datetime('now')))`;

const DEFAULTS = {
  tenant_id: null,
  tenant_name: '',
  reseller_id: null,
  user_id: null,
  user_email: '',
  user_name: '',
  user_role: '',
  quote_id: null,
  document: '',
  version: '',
  content_hash: '',
  typed_name: '',
  source: 'portal',
  carried_from: null,
  ip: '',
  user_agent: '',
  accepted_at: null,
};

/** One row, from exactly the columns above whatever else the object carries. */
function insertAcceptance(row) {
  db.prepare(INSERT).run(
    Object.fromEntries(Object.entries(DEFAULTS).map(([key, fallback]) => [key, row[key] ?? fallback])),
  );
}

/** The document an acknowledgement names, as it is now, or a refusal that says why not. */
function currentFor(document) {
  if (document === NOTICE) {
    const notice = currentNotice();
    if (!notice) throw new HttpError(409, 'The 911 notice cannot be shown on this server right now. Try again in a minute.');
    return notice;
  }
  if (document === TERMS) {
    const terms = publishedTerms();
    if (!terms) throw new HttpError(409, 'There are no published service terms to accept.');
    return terms;
  }
  throw new HttpError(422, 'That is not a document that can be accepted here');
}

const stale = (document) =>
  new HttpError(409, `${LABEL[document]} was updated while you were reading it. Read the new version, then accept it.`);

/**
 * A person accepting in the portal, for themselves and -- an administrator
 * accepting the terms -- for their account.
 *
 * Each acknowledgement names the version and the hash of the text that was on
 * the screen. One that does not match what is current is refused rather than
 * recorded against a text the person did not read.
 */
export function acceptForUser(user, { acknowledged, name, ip = '', userAgent = '' }) {
  if (!user || user.is_staff) {
    throw new HttpError(
      403,
      'Platform and reseller staff do not accept these for a customer. The customer’s own people do, when they sign in.',
    );
  }
  if (!isCustomer(user)) throw new HttpError(403, 'Only the people on a customer account accept these');
  const typed = oneLine(name, 120);
  if (!typed) throw new HttpError(422, 'Type your full name to confirm', { name: 'Required' });
  if (!Array.isArray(acknowledged) || !acknowledged.length) {
    throw new HttpError(422, 'Tick the box under each document to accept it');
  }

  const docs = acknowledged.map((ack) => {
    if (ack.document === TERMS && user.role !== 'customer_admin') {
      throw new HttpError(403, 'Only an account administrator accepts the service terms for the account');
    }
    const doc = currentFor(ack.document);
    if (doc.version !== ack.version || doc.content_hash !== ack.content_hash) throw stale(ack.document);
    return doc;
  });

  const tenant = db.prepare('SELECT id, name, reseller_id FROM tenants WHERE id = ?').get(user.tenant_id);
  db.transaction(() => {
    for (const doc of docs) {
      rememberText(doc);
      if (personallyAccepted(user.id, doc.document, doc.version)) continue;
      insertAcceptance({
        tenant_id: user.tenant_id,
        tenant_name: tenant?.name ?? '',
        reseller_id: tenant?.reseller_id ?? user.reseller_id ?? null,
        user_id: user.id,
        user_email: user.email ?? '',
        user_name: user.name ?? '',
        user_role: user.role,
        document: doc.document,
        version: doc.version,
        content_hash: doc.content_hash,
        typed_name: typed,
        ip: String(ip ?? '').slice(0, 60),
        user_agent: oneLine(userAgent, 300),
      });
    }
  })();
  return { accepted: docs.map((d) => ({ document: d.document, version: d.version })), pending: pendingFor(user) };
}

// ------------------------------------------------------------------ quotes ---

/** What the quote page has to show: the notice, and the terms once published. */
export function requiredForQuote() {
  const out = [];
  const notice = currentNotice();
  if (notice) out.push(forScreen(notice));
  const terms = publishedTerms();
  if (terms) out.push(forScreen(terms));
  return out;
}

/**
 * The documents a quote acceptance acknowledges, checked before anything is
 * written.
 *
 * A request with no `acknowledged` at all is one from before the page showed
 * the notice -- a tab left open across an update, or a seller's own client --
 * and is answered as it always was, with nothing recorded: the account's
 * administrator is asked when they first sign in. A request that sends it
 * has to cover everything the page should have shown, at the current
 * versions, or it is refused with words that say to reload.
 */
export function checkQuoteAcknowledgement(acknowledged) {
  if (acknowledged === undefined || acknowledged === null) return [];
  const list = Array.isArray(acknowledged) ? acknowledged : [];
  const required = requiredForQuote();
  for (const doc of required) {
    const ack = list.find((a) => a?.document === doc.document);
    if (!ack || ack.version !== doc.version || ack.content_hash !== doc.content_hash) {
      throw new HttpError(
        409,
        `${LABEL[doc.document]} on this page is not the current version. Reload the page, read it, and accept again.`,
      );
    }
  }
  return required;
}

/** Records a quote acceptance's acknowledgements. Called inside the transaction that accepts it. */
export function recordQuoteAcceptance(quote, docs, { typed, ip = '', userAgent = '' }) {
  if (!docs.length) return;
  const tenant = quote.tenant_id ? db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(quote.tenant_id) : null;
  for (const doc of docs) {
    rememberText(doc);
    insertAcceptance({
      // A quote for more service on an existing account is that account's
      // acknowledgement at once; a new prospect's waits for the account the
      // quote opens (carryQuoteAcceptances).
      tenant_id: tenant?.id ?? null,
      tenant_name: tenant?.name ?? '',
      reseller_id: quote.reseller_id,
      user_email: quote.prospect_email ?? '',
      user_name: quote.prospect_contact || typed,
      quote_id: quote.id,
      document: doc.document,
      version: doc.version,
      content_hash: doc.content_hash,
      typed_name: typed,
      source: 'quote',
      ip: String(ip ?? '').slice(0, 60),
      user_agent: oneLine(userAgent, 300),
    });
  }
}

/**
 * Gives the account a quote opened the acknowledgements made on that quote.
 *
 * As new rows, each naming the one it was copied from, rather than by
 * filling in the account on the original: acceptances are never changed. The
 * time is the original's, because that is when it was accepted.
 */
export function carryQuoteAcceptances(quoteId, tenant) {
  const originals = db
    .prepare(`SELECT * FROM legal_acceptances WHERE quote_id = ? AND source = 'quote' ORDER BY id`)
    .all(quoteId);
  const already = db.prepare('SELECT 1 FROM legal_acceptances WHERE tenant_id = ? AND carried_from = ?');
  let carried = 0;
  for (const row of originals) {
    if (already.get(tenant.id, row.id)) continue;
    insertAcceptance({
      ...row,
      tenant_id: tenant.id,
      tenant_name: tenant.name,
      source: 'quote-carried',
      carried_from: row.id,
    });
    carried += 1;
  }
  return carried;
}

/** What a quote's acceptance acknowledged, for the seller's view of it. */
export function acknowledgementsOnQuote(quoteId) {
  return db
    .prepare(
      `SELECT document, version, content_hash, typed_name, accepted_at, ip
         FROM legal_acceptances WHERE quote_id = ? AND source = 'quote' ORDER BY id`,
    )
    .all(quoteId);
}

// ----------------------------------------------------------------- reports ---

const who = (row) =>
  row
    ? {
        accepted_at: row.accepted_at,
        name: row.user_name,
        email: row.user_email,
        typed_name: row.typed_name,
        role: row.user_role,
        source: row.source,
        version: row.version,
      }
    : null;

/**
 * Per account: whether the current notice and the published terms were
 * accepted, when, by whom, and how many of its people have read the notice.
 *
 * "People" are the account's active portal logins, and those with a web page
 * of their own. A phone account without one signs in only to the apps, which
 * cannot show the notice, so counting it would make every account with
 * desk-phone users look unfinished for ever.
 */
export function accountsReport(tenants) {
  const notice = currentNotice();
  const terms = publishedTerms();
  const latest = db.prepare(
    `SELECT * FROM legal_acceptances
      WHERE tenant_id = ? AND document = ?
        AND (user_role = 'customer_admin' OR source IN ('quote', 'quote-carried'))
      ORDER BY accepted_at DESC, id DESC LIMIT 1`,
  );
  const people = db.prepare(
    `SELECT count(*) AS total,
            sum(CASE WHEN EXISTS (SELECT 1 FROM legal_acceptances a
                                   WHERE a.user_id = u.id AND a.document = ? AND a.version = ? AND a.source = 'portal')
                     THEN 1 ELSE 0 END) AS read
       FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.tenant_id = ? AND u.status = 'active'
        AND (coalesce(u.account_kind, 'portal') = 'portal' OR ${personalPortalSql('u', 't')})`,
  );
  return {
    notice: notice ? { version: notice.version, dated: notice.dated, title: notice.title } : null,
    terms: terms
      ? { version: terms.version, published_at: terms.published_at, published_by: terms.published_by_name || terms.published_by_email }
      : null,
    accounts: tenants.map((t) => {
      const count = notice ? people.get(NOTICE, notice.version, t.id) : { total: 0, read: 0 };
      return {
        tenant_id: t.id,
        tenant_name: t.name,
        reseller_name: t.reseller_name ?? '',
        status: t.status,
        notice: who(notice ? accountAcceptance(t.id, NOTICE, notice.version) : null),
        // An acceptance of an earlier version, so "not accepted" can say
        // whether it is "never" or "not since the notice changed".
        notice_earlier: who(latest.get(t.id, NOTICE)),
        people: { total: count.total ?? 0, read: count.read ?? 0 },
        terms: who(terms ? accountAcceptance(t.id, TERMS, terms.version) : null),
      };
    }),
  };
}

/** Every acceptance row in a scope, oldest first: the evidence itself. */
export function acceptanceRows({ sql, params }) {
  return db
    .prepare(
      `SELECT id, accepted_at, document, version, content_hash, tenant_id, tenant_name, user_name, user_email,
              user_role, typed_name, source, quote_id, carried_from, ip, user_agent
         FROM legal_acceptances
        WHERE ${sql}
        ORDER BY accepted_at, id`,
    )
    .all(...params);
}
