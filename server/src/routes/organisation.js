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

/**
 * An account's sites (offices) and departments (teams), and the company
 * directory they feed.
 *
 * These are labels: they say where somebody works and which team they are
 * on, so people can be found and the directory can be grouped. They change
 * nothing about how calls are routed, and a site's address is for people to
 * read -- the 911 address stays on each phone, set on the phone, and nowhere
 * else (a site is never used to fill one in).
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
    }),
    columns: ['name', 'address', 'main_number', 'notes'],
    users: 'site_id',
  },
  departments: {
    noun: 'department',
    schema: z.object({ name: z.string().trim().min(1, 'A name').max(80), main_number: optionalNumber }),
    columns: ['name', 'main_number'],
    users: 'department_id',
  },
};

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
      const body = parse(k.schema, req.body ?? {});
      if (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenant.id).n >= 500) {
        throw new HttpError(409, `An account can have 500 ${table}.`);
      }
      clash(table, tenant.id, body.name);
      const id = db
        .prepare(`INSERT INTO ${table} (tenant_id, ${k.columns.join(', ')}) VALUES (?, ${k.columns.map(() => '?').join(', ')})`)
        .run(tenant.id, ...k.columns.map((c) => body[c])).lastInsertRowid;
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
      const body = parse(k.schema, req.body ?? {});
      clash(table, tenant.id, body.name, row.id);
      db.prepare(`UPDATE ${table} SET ${k.columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...k.columns.map((c) => body[c]), row.id);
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
        if (table === 'sites') db.prepare('UPDATE devices SET site_id = NULL WHERE tenant_id = ? AND site_id = ?').run(tenant.id, row.id);
        db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row.id);
      })();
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

/** Which site a phone is at. Says nothing about its 911 address. */
router.put(
  '/devices/:deviceId',
  wrap(async (req, res) => {
    const tenant = tenantOf(req);
    requireCustomerAdmin(req);
    const device = db.prepare('SELECT id FROM devices WHERE id = ? AND tenant_id = ?').get(Number(req.params.deviceId), tenant.id);
    if (!device) throw new HttpError(404, 'Phone not found');
    const body = parse(z.object({ site_id: z.union([z.number().int().positive(), z.null()]) }), req.body ?? {});
    if (body.site_id) one('sites', tenant.id, body.site_id);
    db.prepare('UPDATE devices SET site_id = ? WHERE id = ?').run(body.site_id, device.id);
    audit(req, { action: 'device.site_changed', entity: 'device', entityId: device.id, tenantId: tenant.id, detail: body });
    res.json({ data: { id: device.id, site_id: body.site_id } });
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
