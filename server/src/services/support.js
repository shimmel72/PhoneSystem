import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { platformSetting } from '../lib/platform-settings.js';
import { escapeHtml, escapeMultiline, facts, p, renderEmail } from '../lib/email-layout.js';
import { brandForTenant } from './branding.js';
import { sendQuietly } from './account-notices.js';
import { watchdogView } from '../lib/watchdog-state.js';

/**
 * Support: a customer asking for help from the portal, the staff who answer,
 * the help articles, and the public status page.
 */

// -------------------------------------------------------------- requests ---

const baseUrl = () => (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');

/**
 * Where a new request is sent: the reseller's support address when the
 * account's reseller is its customers' provider and has one, else the
 * platform's (Settings → System → Customer notices), else ALERT_EMAIL.
 */
function staffAddresses(tenantId) {
  const { brand } = brandForTenant(tenantId);
  const own = !brand.platform && brand.support_email ? [brand.support_email] : [];
  const platform = String(platformSetting('support_email') || process.env.ALERT_EMAIL || '').split(',').map((s) => s.trim()).filter(Boolean);
  return [...new Set([...own, ...platform])];
}

function supportEmail({ to, subject, intro, request, body, brand, tenant }) {
  const link = baseUrl() ? `${baseUrl()}/support?request=${request.id}` : '';
  return {
    to,
    subject,
    text: [intro, '', `Request #${request.id}: ${request.subject}`, `Account: ${tenant?.name ?? ''}`, request.page ? `Page: ${request.page}` : '', '', body, '', link].filter((l) => l !== null).join('\n'),
    html: renderEmail({
      brand,
      subject,
      preheader: intro,
      eyebrow: 'Support',
      title: request.subject,
      context: tenant?.name ?? '',
      body: [
        p(escapeHtml(intro)),
        facts([
          ['Request', `#${request.id}`],
          ...(request.page ? [['Page', request.page]] : []),
        ]),
        p(escapeMultiline(body)),
        link ? p(`<a href="${escapeHtml(link)}">Open it in the portal</a>`) : '',
      ].join(''),
      footer: 'Reply in the portal so the conversation stays in one place.',
    }),
  };
}

export function createRequest({ tenant, user, subject, body, page }) {
  const id = db
    .prepare(
      `INSERT INTO support_requests (tenant_id, reseller_id, user_id, user_email, user_name, subject, page)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(tenant.id, tenant.reseller_id, user.id, user.email, user.name ?? '', subject, page ?? '').lastInsertRowid;
  db.prepare("INSERT INTO support_messages (request_id, author, author_email, author_name, body) VALUES (?, 'customer', ?, ?, ?)")
    .run(id, user.email, user.name ?? '', body);
  const request = db.prepare('SELECT * FROM support_requests WHERE id = ?').get(id);
  const { brand, tenant: t } = brandForTenant(tenant.id);
  for (const to of staffAddresses(tenant.id)) {
    sendQuietly(
      supportEmail({ to, subject: `Support request #${id}: ${subject}`, intro: `${user.name || user.email} at ${tenant.name} asked for help.`, request, body, brand, tenant: t }),
      `support request ${id}`,
    );
  }
  return request;
}

export function addMessage({ request, author, user, body }) {
  db.prepare('INSERT INTO support_messages (request_id, author, author_email, author_name, body) VALUES (?, ?, ?, ?, ?)')
    .run(request.id, author, user.email, user.name ?? '', body);
  const status = author === 'staff' ? 'answered' : 'open';
  db.prepare("UPDATE support_requests SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, request.id);
  const { brand, tenant } = brandForTenant(request.tenant_id);
  if (author === 'staff' && request.user_email) {
    // The answer goes to whoever asked, by email, so they need not be
    // watching the portal for it.
    sendQuietly(
      supportEmail({ to: request.user_email, subject: `Re: ${request.subject} (request #${request.id})`, intro: 'There is a reply to your support request.', request, body, brand, tenant }),
      `support reply ${request.id}`,
    );
  } else if (author === 'customer') {
    for (const to of staffAddresses(request.tenant_id)) {
      sendQuietly(
        supportEmail({ to, subject: `Support request #${request.id}: ${request.subject}`, intro: `${user.name || user.email} added to the request.`, request, body, brand, tenant }),
        `support follow-up ${request.id}`,
      );
    }
  }
  return db.prepare('SELECT * FROM support_requests WHERE id = ?').get(request.id);
}

/**
 * The request as a customer sees it: replies from staff are signed with the
 * provider's name, never a member of staff's own name or login address -- a
 * white-label reseller's customers must not meet the platform's people.
 */
export function forCustomer(request) {
  const { brand } = brandForTenant(request.tenant_id);
  return {
    ...request,
    messages: request.messages.map((m) => (m.author === 'staff' ? { ...m, author_email: '', author_name: `${brand.name} support` } : m)),
  };
}

export function requestWithMessages(id) {
  const request = db.prepare(
    `SELECT s.*, t.name AS tenant_name FROM support_requests s LEFT JOIN tenants t ON t.id = s.tenant_id WHERE s.id = ?`,
  ).get(Number(id));
  if (!request) throw new HttpError(404, 'Support request not found');
  return { ...request, messages: db.prepare('SELECT * FROM support_messages WHERE request_id = ? ORDER BY id').all(request.id) };
}

// -------------------------------------------------------------- articles ---

const HELP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'help');

/** The help articles, read from docs/help so the text on the server is the text in the repository. */
export function listArticles() {
  let names = [];
  try {
    names = fs.readdirSync(HELP_DIR).filter((n) => /^[a-z0-9-]+\.md$/.test(n)).sort();
  } catch {
    return [];
  }
  return names.map((n) => {
    const text = fs.readFileSync(path.join(HELP_DIR, n), 'utf8');
    const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? n;
    // The first paragraph, as plain words: emphasis marks, escapes and list
    // numbers belong to the article, not to a one-line summary.
    const summary = (text.split(/\r?\n\r?\n/).find((b) => b.trim() && !b.startsWith('#')) ?? '')
      .replace(/\*\*|__|`|\\/g, '')
      .replace(/^\s*(?:\d+\.|[-*])\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    return { slug: n.replace(/\.md$/, ''), title, summary };
  });
}

export function readArticle(slug) {
  if (!/^[a-z0-9-]+$/.test(String(slug))) return null;
  try {
    return { slug, markdown: fs.readFileSync(path.join(HELP_DIR, `${slug}.md`), 'utf8') };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- status ---

/**
 * What the public status page shows, from the watchdog's last run.
 *
 * Three things a customer recognises -- the portal, calling, and phones
 * staying connected -- and nothing about how the server is built: the
 * watchdog's own detail (disks, certificates, backups) is for the operator
 * and stays on the Security page.
 */
const COMPONENTS = [
  { key: 'portal', name: 'Customer portal', checks: ['portal'] },
  { key: 'calling', name: 'Calling', checks: ['asterisk', 'manager-link', 'trunks'] },
  { key: 'phones', name: 'Phones staying connected', checks: ['phones'] },
];

export const statusPageOn = () => platformSetting('status_page_enabled') === '1';

export function publicStatus(opts = {}) {
  const view = watchdogView(opts);
  const now = (opts.now ?? new Date()).getTime();
  const ranAt = view.ran_at ? Date.parse(view.ran_at) : NaN;
  // Old, missing, or dated ahead of now (a clock that was wrong): not known.
  const stale = Number.isNaN(ranAt) || now - ranAt > 20 * 60_000 || ranAt - now > 5 * 60_000;
  // A check that could not run ("skip") says nothing either way.
  const byId = new Map(view.checks.filter((c) => c.level !== 'skip').map((c) => [c.id, c.level]));
  const components = COMPONENTS.map((c) => {
    const levels = c.checks.map((id) => byId.get(id)).filter(Boolean);
    const status = stale || !levels.length
      ? 'unknown'
      : levels.includes('fail')
        ? 'outage'
        : levels.includes('warn')
          ? 'degraded'
          : 'operational';
    return { key: c.key, name: c.name, status };
  });
  const overall = components.some((c) => c.status === 'outage')
    ? 'outage'
    : components.some((c) => c.status === 'degraded')
      ? 'degraded'
      : components.every((c) => c.status === 'operational')
        ? 'operational'
        : 'unknown';
  return { overall, components, checked_at: view.ran_at };
}

/** Writes one sample per watchdog run seen, while the status page is on. Never throws. */
export function recordStatusSample(opts = {}) {
  try {
    if (!statusPageOn()) return;
    const s = publicStatus(opts);
    if (s.overall === 'unknown') {
      // No fresh result is itself a finding: a stopped watchdog or a server
      // that was down must not read as time the service was up. One sample
      // per five minutes of silence, keyed to the slot.
      const slot = new Date(Math.floor(Date.now() / 300_000) * 300_000).toISOString();
      db.prepare('INSERT OR IGNORE INTO status_samples (ran_at, status) VALUES (?, ?)').run(slot, 'unknown');
      return;
    }
    db.prepare('INSERT OR IGNORE INTO status_samples (ran_at, status) VALUES (?, ?)').run(s.checked_at, s.overall);
    // A year is plenty for a status page.
    db.prepare("DELETE FROM status_samples WHERE ran_at < ?").run(new Date(Date.now() - 400 * 86_400_000).toISOString());
  } catch {}
}

/** The share of samples that were operational, over the last N days, and day by day. */
export function uptime({ now = new Date() } = {}) {
  const since = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const share = (days) => {
    const row = db
      .prepare("SELECT count(*) AS n, sum(status = 'operational') AS up FROM status_samples WHERE ran_at >= ?")
      .get(since(days));
    return row.n ? Math.round((row.up / row.n) * 100000) / 1000 : null;
  };
  const days = db
    .prepare(
      `SELECT substr(ran_at, 1, 10) AS day, count(*) AS n, sum(status = 'operational') AS up,
              sum(status = 'outage') AS down
         FROM status_samples WHERE ran_at >= ? GROUP BY day ORDER BY day`,
    )
    .all(since(90));
  const byDay = new Map(days.map((d) => [d.day, d]));
  // Every day of the window, so a day with no record shows as a gap rather
  // than disappearing from the bar.
  const all = [];
  for (let i = 89; i >= 0; i--) {
    const day = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    const d = byDay.get(day);
    all.push(d ? { day, uptime: Math.round((d.up / d.n) * 1000) / 10, outage: d.down > 0 } : { day, uptime: null, outage: false });
  }
  return { last_24h: share(1), last_7d: share(7), last_30d: share(30), last_90d: share(90), days: all };
}
