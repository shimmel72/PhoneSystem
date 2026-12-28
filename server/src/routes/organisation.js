import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { csvRow } from '../lib/csv.js';
import { directory } from '../lib/directory.js';
import { isPlainUser } from '../lib/own-lines.js';
import { emergencyNumberIn } from '../lib/service-numbers.js';
import { MOST_CONTACTS } from '../services/phonebook.js';
import { holdsNumber, isE164, normalizeE164 } from '../services/caller-id.js';
import { formatAddress, missingFields } from '../services/e911.js';
import { PARTS, siteAddress, siteChecks } from '../services/site-address.js';
import { reconcileTenantBilling } from '../services/voice-billing.js';
import { isTestPhone } from '../lib/ring-set.js';

/**
 * An account's sites (offices) and departments (teams), and the company
 * directory they feed.
 *
 * They say where somebody works and which team they are on, so people can be
 * found and the directory can be grouped. Two things more come with a site. It
 * can have a caller ID, which its lines show when they have none of their own
 * (presentedBy in services/caller-id.js). And its address is offered as the 911
 * address of a phone put there: offered, and nothing else. The 911 address
 * stays on each phone, and gets there when a person says so for that phone
 * (POST /e911/:deviceId/site-address). Nothing in this file writes one.
 */
export const router = Router();

const tenantOf = (req) => req.scope.resolveTenant(req);
const optionalNumber = z.string().trim().max(40).optional().default('');

// ------------------------------------------------------- sites, departments ---

const KINDS = {
  sites: {
    noun: 'site',
    schema: z.object({
      name: z.string().trim().min(1, 'A name').max(80),
      address: z.string().trim().max(300).optional().default(''),
      main_number: optionalNumber,
      notes: z.string().trim().max(500).optional().default(''),
      // Left as they are when they are not mentioned.
      caller_id: z.string().trim().max(40).optional(),
      street: z.string().trim().max(120).optional(),
      unit: z.string().trim().max(60).optional(),
      city: z.string().trim().max(80).optional(),
      state: z.string().trim().max(40).optional(),
      postal_code: z.string().trim().max(20).optional(),
      country: z.string().trim().length(2, 'Use a two-letter country code').optional().or(z.literal('')),
    }),
    columns: ['name', 'address', 'main_number', 'notes', 'caller_id', ...PARTS],
    users: 'site_id',
    settle: settleSite,
  },
  departments: {
    noun: 'department',
    schema: z.object({ name: z.string().trim().min(1, 'A name').max(80), main_number: optionalNumber }),
    columns: ['name', 'main_number'],
    users: 'department_id',
  },
};

/**
 * A site as it will be saved: what was sent, over what it was.
 *
 * A caller ID has to be one of the account's own numbers, the rule a line's
 * follows. One already on the site is not asked again: a number that has left
 * the account is not shown to anybody meanwhile (presentedBy), and must not
 * stop somebody correcting the site's name.
 *
 * The address is all of it or none, because half of one cannot be offered for
 * a phone; and the line people read follows it, so that a site does not say
 * two things.
 */
function settleSite(tenant, body, before) {
  const next = { ...body };
  for (const c of ['caller_id', ...PARTS]) next[c] = body[c] ?? before?.[c] ?? '';

  next.caller_id = normalizeE164(next.caller_id);
  if (next.caller_id && next.caller_id !== (before?.caller_id ?? '')) {
    if (!isE164(next.caller_id)) throw new HttpError(422, 'Enter the caller ID with its country code, like +12125550100');
    if (!holdsNumber(tenant.id, next.caller_id)) {
      throw new HttpError(422, `${next.caller_id} is not an active number on this account, so this site cannot show it`);
    }
  }

  next.country = (next.country || 'US').toUpperCase();
  if (['street', 'unit', 'city', 'state', 'postal_code'].some((p) => next[p])) {
    const missing = missingFields(next).map((f) => ({ street: 'street address', postal_code: 'ZIP code' })[f] ?? f);
    if (missing.length) throw new HttpError(422, `The address is missing: ${missing.join(', ')}. Fill it in, or leave the address empty.`);
    next.address = formatAddress(next);
  } else if (before && siteAddress(before) && next.address === before.address) {
    // It was made from the parts that have just been cleared.
    next.address = '';
  }
  return next;
}

/** A plain user sees what the directory needs, not an administrator's notes. */
function list(table, tenantId, { plain = false } = {}) {
  const k = KINDS[table];
  const rows = db
    .prepare(
      `SELECT t.*, (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.tenant_id AND u.${k.users} = t.id AND u.status = 'active') AS people
         ${table === 'sites' ? ', (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.tenant_id AND d.site_id = t.id AND d.kind != \'test_phone\') AS phones' : ''}
       FROM ${table} t WHERE t.tenant_id = ? ORDER BY t.name COLLATE NOCASE`,
    )
    .all(tenantId);
  return plain ? rows.map(({ notes, ...r }) => r) : rows;
}

function one(table, tenantId, id) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`).get(Number(id), tenantId);
  if (!row) throw new HttpError(404, `That ${KINDS[table].noun} was not found`);
  return row;
}

function clash(table, tenantId, name, exceptId = 0) {
  const other = db.prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND lower(name) = lower(?) AND id != ?`).get(tenantId, name, exceptId);
  if (other) throw new HttpError(409, `There is already a ${KINDS[table].noun} called ${name}`);
}

for (const table of Object.keys(KINDS)) {
  const k = KINDS[table];

  router.get(
    `/${table}`,
    wrap(async (req, res) => res.json({ data: list(table, tenantOf(req).id, { plain: isPlainUser(req) }) })),
  );

  router.post(
    `/${table}`,
    wrap(async (req, res) => {
      const tenant = tenantOf(req);
      requireCustomerAdmin(req);
      const sent = parse(k.schema, req.body ?? {});
      const body = k.settle ? k.settle(tenant, sent) : sent;
      if (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenant.id).n >= 500) {
        throw new HttpError(409, `An account can have 500 ${table}.`);
      }
      clash(table, tenant.id, body.name);
      const id = db
        .prepare(`INSERT INTO ${table} (tenant_id, ${k.columns.join(', ')}) VALUES (?, ${k.columns.map(() => '?').join(', ')})`)
        .run(tenant.id, ...k.columns.map((c) => body[c])).lastInsertRowid;
      if (body.caller_id) await reconcileTenantBilling(tenant.id);
      audit(req, { action: `${k.noun}.created`, entity: k.noun, entityId: id, tenantId: tenant.id, detail: body });
      res.status(201).json({ data: one(table, tenant.id, id) });
    }),
  );

  router.put(
    `/${table}/:id`,
    wrap(async (req, res) => {
      const tenant = tenantOf(req);
      requireCustomerAdmin(req);
      const row = one(table, tenant.id, req.params.id);
      const sent = parse(k.schema, req.body ?? {});
      const body = k.settle ? k.settle(tenant, sent, row) : sent;
      clash(table, tenant.id, body.name, row.id);
      db.prepare(`UPDATE ${table} SET ${k.columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...k.columns.map((c) => body[c]), row.id);
      // The number a site shows has to be one the carrier takes calls out from
      // before it is next dialled from. See services/voice-billing.js.
      if ((body.caller_id ?? '') !== (row.caller_id ?? '')) await reconcileTenantBilling(tenant.id);
      audit(req, { action: `${k.noun}.updated`, entity: k.noun, entityId: row.id, tenantId: tenant.id, detail: body });
      res.json({ data: one(table, tenant.id, row.id) });
    }),
  );

  router.delete(
    `/${table}/:id`,
    wrap(async (req, res) => {
      const tenant = tenantOf(req);
      requireCustomerAdmin(req);
      const row = one(table, tenant.id, req.params.id);
      // People and phones on it are simply no longer on any.
      db.transaction(() => {
        db.prepare(`UPDATE users SET ${k.users} = NULL WHERE tenant_id = ? AND ${k.users} = ?`).run(tenant.id, row.id);
        if (table === 'sites') db.prepare('UPDATE devices SET site_id = NULL, site_check = \'\' WHERE tenant_id = ? AND site_id = ?').run(tenant.id, row.id);
        db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row.id);
      })();
      if (row.caller_id) await reconcileTenantBilling(tenant.id);
      audit(req, { action: `${k.noun}.removed`, entity: k.noun, entityId: row.id, tenantId: tenant.id, detail: { name: row.name } });
      res.json({ data: list(table, tenant.id) });
    }),
  );
}

// ------------------------------------------------------------- assigning ---

const idOrNull = z.union([z.number().int().positive(), z.null()]).optional();

/** Where a person works, which team, and their job title. */
router.put(
  '/people/:userId',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(Number(req.params.userId), tenant.id);
    if (!user) throw new HttpError(404, 'Person not found');
    const body = parse(z.object({ site_id: idOrNull, department_id: idOrNull, job_title: z.string().trim().max(80).optional() }), req.body ?? {});
    if (body.site_id) one('sites', tenant.id, body.site_id);
    if (body.department_id) one('departments', tenant.id, body.department_id);
    db.prepare('UPDATE users SET site_id = ?, department_id = ?, job_title = ? WHERE id = ?').run(
      body.site_id === undefined ? user.site_id : body.site_id,
      body.department_id === undefined ? user.department_id : body.department_id,
      body.job_title ?? user.job_title ?? '',
      user.id,
    );
    audit(req, { action: 'user.organisation_changed', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: body });
    res.json({ data: directoryEntry(tenant.id, user.id) });
  }),
);

const siteChoice = z.union([z.number().int().positive(), z.null()]);
const chosen = (what) => z.array(z.number().int().positive()).min(1, `Choose at least one ${what}`).max(500, `Up to 500 at a time`);

/** The rows of this account with these ids; every one of them, or a 404. */
function mine(tenantId, table, ids, noun) {
  const wanted = [...new Set(ids)];
  const rows = db
    .prepare(`SELECT * FROM ${table} WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`)
    .all(tenantId, JSON.stringify(wanted));
  if (rows.length !== wanted.length) throw new HttpError(404, `${noun} not found`);
  return rows;
}

/**
 * Puts phones on a site, or on none. Their 911 addresses are not touched.
 *
 * A phone that was somewhere else is marked as one to ask about, and is listed
 * until a person has said whether its 911 address is still right. The answer
 * has the ones to ask about now, so that a page can ask at once.
 */
function placePhones(req, tenant, phones, siteId) {
  if (phones.some(isTestPhone)) throw new HttpError(422, 'A test phone is nowhere, so it cannot be put on a site.');
  const site = siteId ? one('sites', tenant.id, siteId) : null;
  const moved = phones.filter((d) => (d.site_id ?? null) !== (site?.id ?? null));
  db.transaction(() => {
    const put = db.prepare('UPDATE devices SET site_id = ?, site_check = ? WHERE id = ? AND tenant_id = ?');
    for (const d of moved) put.run(site?.id ?? null, site ? 'ask' : '', d.id, tenant.id);
  })();
  for (const d of moved) {
    audit(req, { action: 'device.site_changed', entity: 'device', entityId: d.id, tenantId: tenant.id, detail: { device: d.label, site_id: site?.id ?? null, site: site?.name ?? null } });
  }
  return { site, moved: moved.length, site_checks: site ? siteChecks(tenant.id, phones.map((d) => d.id)) : [] };
}

/** Many phones on one site, or on none. */
router.put(
  '/devices',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const body = parse(z.object({ device_ids: chosen('phone'), site_id: siteChoice }), req.body ?? {});
    const phones = mine(tenant.id, 'devices', body.device_ids, 'Phone');
    const { moved, site_checks } = placePhones(req, tenant, phones, body.site_id);
    res.json({ data: { site_id: body.site_id, moved, site_checks } });
  }),
);

/** Which site a phone is at. Changes nothing about its 911 address. */
router.put(
  '/devices/:deviceId',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const device = db.prepare('SELECT * FROM devices WHERE id = ? AND tenant_id = ?').get(Number(req.params.deviceId), tenant.id);
    if (!device) throw new HttpError(404, 'Phone not found');
    const body = parse(z.object({ site_id: siteChoice }), req.body ?? {});
    const { site_checks } = placePhones(req, tenant, [device], body.site_id);
    res.json({ data: { id: device.id, site_id: body.site_id, site_checks } });
  }),
);

/** Many people on one site, or on none. Their department and job title stay. */
router.put(
  '/people',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const body = parse(z.object({ user_ids: chosen('person'), site_id: siteChoice }), req.body ?? {});
    const people = mine(tenant.id, 'users', body.user_ids, 'Person');
    const site = body.site_id ? one('sites', tenant.id, body.site_id) : null;
    const moved = people.filter((u) => (u.site_id ?? null) !== (site?.id ?? null));
    db.transaction(() => {
      const put = db.prepare('UPDATE users SET site_id = ? WHERE id = ? AND tenant_id = ?');
      for (const u of moved) put.run(site?.id ?? null, u.id, tenant.id);
    })();
    for (const u of moved) {
      audit(req, { action: 'user.organisation_changed', entity: 'user', entityId: u.id, tenantId: tenant.id, detail: { site_id: site?.id ?? null, site: site?.name ?? null } });
    }
    res.json({ data: { site_id: body.site_id, moved: moved.length } });
  }),
);

// ------------------------------------------------------- shared contacts ---

/**
 * Names and numbers everybody on the account can see and ring, that belong to
 * nobody on it. Kept here by an administrator, read by everybody, and sent to
 * desk phones with the people when the account has that on.
 */
const contactsOf = (tenantId) =>
  db.prepare('SELECT id, name, number FROM shared_contacts WHERE tenant_id = ? ORDER BY name COLLATE NOCASE, number').all(tenantId);

function contact(tenantId, id) {
  const row = db.prepare('SELECT id, name, number FROM shared_contacts WHERE id = ? AND tenant_id = ?').get(Number(id), tenantId);
  if (!row) throw new HttpError(404, 'That contact was not found');
  return row;
}

/**
 * A number as somebody types one, as the characters a phone dials.
 *
 * Phones differ about a "+", and some drop it without a word, which would make
 * a call to London a call to a stranger. So it is written out: nothing for a
 * number here, 011 for anywhere else.
 */
function dialledForm(typed) {
  const text = String(typed ?? '').trim();
  if (!/^\+?[\d\s().*#/-]+$/.test(text)) {
    throw new HttpError(422, `"${text.slice(0, 40)}" is not a number a phone can dial. Use digits; spaces, dots, dashes and brackets are fine.`);
  }
  const digits = text.replace(/[^\d*#]/g, '');
  const number = text.startsWith('+') && !digits.startsWith('1') ? `011${digits}` : digits;
  if (number.length < 2) throw new HttpError(422, 'That number is too short to dial.');
  if (number.length > 24) throw new HttpError(422, 'That number is too long to dial.');
  const emergency = emergencyNumberIn(number);
  if (emergency) {
    throw new HttpError(422, `${emergency} is not kept as a contact. It is dialled by hand, on any phone, so that nobody rings it by picking the wrong name.`);
  }
  return number;
}

const contactSchema = z.object({ name: z.string().trim().min(1, 'A name').max(64), number: z.string().trim().min(1, 'A number').max(40) });
const readContact = (input) => {
  const body = parse(contactSchema, input ?? {});
  return { name: body.name.replace(/\s+/g, ' '), number: dialledForm(body.number) };
};

function room(tenantId, more) {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM shared_contacts WHERE tenant_id = ?').get(tenantId);
  if (n + more > MOST_CONTACTS) throw new HttpError(409, `An account can have ${MOST_CONTACTS} shared contacts, and has ${n}.`);
}
const sameContact = (tenantId, c, exceptId = 0) =>
  db.prepare('SELECT id FROM shared_contacts WHERE tenant_id = ? AND lower(name) = lower(?) AND number = ? AND id != ?').get(tenantId, c.name, c.number, exceptId);
const addContact = (tenantId, c) =>
  Number(db.prepare('INSERT INTO shared_contacts (tenant_id, name, number) VALUES (?, ?, ?)').run(tenantId, c.name, c.number).lastInsertRowid);

router.post(
  '/contacts',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const c = readContact(req.body);
    if (sameContact(tenant.id, c)) throw new HttpError(409, `${c.name} is already there with that number`);
    room(tenant.id, 1);
    const id = addContact(tenant.id, c);
    audit(req, { action: 'shared_contact.created', entity: 'shared_contact', entityId: id, tenantId: tenant.id, detail: c });
    res.status(201).json({ data: contact(tenant.id, id) });
  }),
);

/**
 * Many at once, one to a line: a name, a comma or a tab, and a number.
 *
 * What copying two columns out of a spreadsheet gives. All of them or none: a
 * list half added is one nobody can tell the missing half of. A line that is
 * already there is passed over, so the same list may be pasted again.
 */
router.post(
  '/contacts/import',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const { text } = parse(z.object({ text: z.string().max(100_000) }), req.body ?? {});
    const lines = text.split(/\r?\n/).map((line, i) => ({ line: line.trim(), at: i + 1 })).filter((l) => l.line);
    if (!lines.length) throw new HttpError(422, 'There is nothing in the list. Put a name, a comma and a number on each line.');
    const read = [];
    const problems = [];
    for (const { line, at } of lines) {
      // The number is what follows the last comma or tab, because a name may
      // have a comma of its own: "Reyes, Dana, 216 555 0142".
      const cut = Math.max(line.lastIndexOf(','), line.lastIndexOf('\t'));
      const name = line.slice(0, Math.max(cut, 0)).replace(/^["\s]+|["\s,]+$/g, '');
      try {
        if (cut < 0 || !name) throw new HttpError(422, 'needs a name, a comma and a number.');
        read.push(readContact({ name, number: line.slice(cut + 1).replace(/"/g, '') }));
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        problems.push(`Line ${at}: ${err.message}`);
      }
    }
    if (problems.length) {
      throw new HttpError(422, `Nothing was added. ${problems.slice(0, 5).join(' ')}${problems.length > 5 ? ` And ${problems.length - 5} more lines.` : ''}`);
    }
    const added = db.transaction(() => {
      let n = 0;
      for (const c of read) {
        if (sameContact(tenant.id, c)) continue;
        room(tenant.id, 1);
        addContact(tenant.id, c);
        n += 1;
      }
      return n;
    })();
    audit(req, { action: 'shared_contact.imported', entity: 'shared_contact', tenantId: tenant.id, detail: { added, already_there: read.length - added } });
    res.status(201).json({ data: { added, already_there: read.length - added } });
  }),
);

router.put(
  '/contacts/:id',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const row = contact(tenant.id, req.params.id);
    const c = readContact(req.body);
    if (sameContact(tenant.id, c, row.id)) throw new HttpError(409, `${c.name} is already there with that number`);
    db.prepare('UPDATE shared_contacts SET name = ?, number = ? WHERE id = ? AND tenant_id = ?').run(c.name, c.number, row.id, tenant.id);
    audit(req, { action: 'shared_contact.updated', entity: 'shared_contact', entityId: row.id, tenantId: tenant.id, detail: { from: { name: row.name, number: row.number }, to: c } });
    res.json({ data: contact(tenant.id, row.id) });
  }),
);

router.delete(
  '/contacts/:id',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const row = contact(tenant.id, req.params.id);
    db.prepare('DELETE FROM shared_contacts WHERE id = ? AND tenant_id = ?').run(row.id, tenant.id);
    audit(req, { action: 'shared_contact.removed', entity: 'shared_contact', entityId: row.id, tenantId: tenant.id, detail: { name: row.name, number: row.number } });
    res.json({ data: contactsOf(tenant.id) });
  }),
);

// ------------------------------------------------------------- directory ---

const directoryEntry = (tenantId, userId) => directory(tenantId, userId)[0] ?? null;

router.get(
  '/directory',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const plain = isPlainUser(req);
    res.json({ data: { people: directory(tenant.id), contacts: contactsOf(tenant.id), sites: list('sites', tenant.id, { plain }), departments: list('departments', tenant.id, { plain }) } });
  }),
);

router.get(
  '/directory.csv',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    const rows = [['Name', 'Job title', 'Department', 'Site', 'Extension', 'Direct number', 'Email']];
    for (const p of directory(tenant.id)) {
      rows.push([p.name, p.job_title, p.department ?? '', p.site ?? '', p.extensions.join(' '), p.direct_numbers.join(' '), p.email]);
    }
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="directory.csv"');
    res.send(`${rows.map(csvRow).join('\r\n')}\r\n`);
  }),
);
