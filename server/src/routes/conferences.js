import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { assertNumberFree } from '../lib/numbering.js';
import { isPlainUser } from '../lib/own-lines.js';
import { requireCustomerAdmin } from './extensions.js';

/**
 * Conference rooms (G32): a number people dial to talk together, with an
 * optional PIN, an optional host PIN, and "wait for the host".
 *
 * The switch side is renderConferences() in services/asterisk.js. The PINs
 * are written into the dialplan, so they are stored encrypted rather than
 * hashed; administrators see them (they have to tell people), plain users
 * see the room and its number only.
 */
export const router = Router();

const pinField = z
  .string()
  .trim()
  .regex(/^(\d{4,10})?$/, 'A PIN is 4 to 10 digits, or leave it empty')
  .optional();

const roomSchema = z.object({
  number: z.string().trim().regex(/^\d{2,8}$/, 'A number people dial: 2 to 8 digits'),
  name: z.string().trim().min(1, 'A name').max(80),
  pin: pinField,
  host_pin: pinField,
  wait_for_host: z.boolean().optional(),
  max_members: z.number().int().min(2).max(100).optional(),
  announce_count: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const MAX_ROOMS = 100;

/** '' for no PIN, null for a PIN that cannot be read (never shown as "none"). */
const reveal = (enc) => {
  if (!enc) return '';
  try {
    return decrypt(enc);
  } catch {
    return null;
  }
};

function shown(r, { plain }) {
  const base = {
    id: r.id,
    number: r.number,
    name: r.name,
    has_pin: Boolean(r.pin),
    has_host_pin: Boolean(r.host_pin),
    wait_for_host: Boolean(r.wait_for_host),
    max_members: r.max_members,
    announce_count: Boolean(r.announce_count),
    enabled: r.status === 'active',
  };
  if (plain) return base;
  const pin = reveal(r.pin);
  const host = reveal(r.host_pin);
  // An unreadable PIN closes the room on the switch; the screen says so
  // rather than showing an empty box that would save as "no PIN".
  return { ...base, pin, host_pin: host, pin_unreadable: pin === null || host === null };
}

function room(tenantId, id) {
  const r = db.prepare('SELECT * FROM conference_rooms WHERE id = ? AND tenant_id = ?').get(Number(id), tenantId);
  if (!r) throw new HttpError(404, 'Conference room not found');
  return r;
}

function checkPins(pin, host) {
  if (pin && host && pin === host) {
    throw new HttpError(422, 'Validation failed', { host_pin: 'The host PIN has to be different from the PIN everybody else uses' });
  }
}

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const plain = isPlainUser(req);
    res.json({ data: db.prepare('SELECT * FROM conference_rooms WHERE tenant_id = ? ORDER BY number').all(tenant.id).map((r) => shown(r, { plain })) });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(roomSchema, req.body ?? {});
    if (db.prepare('SELECT COUNT(*) AS n FROM conference_rooms WHERE tenant_id = ?').get(tenant.id).n >= MAX_ROOMS) {
      throw new HttpError(409, `An account can have ${MAX_ROOMS} conference rooms.`);
    }
    assertNumberFree(tenant.id, body.number);
    checkPins(body.pin, body.host_pin);
    const id = db
      .prepare(
        `INSERT INTO conference_rooms (tenant_id, number, name, pin, host_pin, wait_for_host, max_members, announce_count, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenant.id,
        body.number,
        body.name,
        body.pin ? encrypt(body.pin) : '',
        body.host_pin ? encrypt(body.host_pin) : '',
        body.wait_for_host ? 1 : 0,
        body.max_members ?? 20,
        body.announce_count === false ? 0 : 1,
        body.enabled === false ? 'disabled' : 'active',
      ).lastInsertRowid;
    audit(req, {
      action: 'conference.created',
      entity: 'conference_room',
      entityId: id,
      tenantId: tenant.id,
      detail: { number: body.number, name: body.name, pin: Boolean(body.pin), host_pin: Boolean(body.host_pin), wait_for_host: Boolean(body.wait_for_host) },
    });
    res.status(201).json({ data: shown(room(tenant.id, id), { plain: false }) });
  }),
);

router.put(
  '/:id',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const r = room(tenant.id, req.params.id);
    const body = parse(roomSchema.partial(), req.body ?? {});
    if (body.number && body.number !== r.number) assertNumberFree(tenant.id, body.number, { ignore: { table: 'conference_rooms', id: r.id } });
    // Undefined keeps what is there; an empty string clears it.
    const pin = body.pin === undefined ? r.pin : body.pin ? encrypt(body.pin) : '';
    const host = body.host_pin === undefined ? r.host_pin : body.host_pin ? encrypt(body.host_pin) : '';
    checkPins(reveal(pin) || '', reveal(host) || '');
    db.prepare(
      `UPDATE conference_rooms SET number = ?, name = ?, pin = ?, host_pin = ?, wait_for_host = ?, max_members = ?, announce_count = ?, status = ?
       WHERE id = ?`,
    ).run(
      body.number ?? r.number,
      body.name ?? r.name,
      pin,
      host,
      body.wait_for_host === undefined ? r.wait_for_host : body.wait_for_host ? 1 : 0,
      body.max_members ?? r.max_members,
      body.announce_count === undefined ? r.announce_count : body.announce_count ? 1 : 0,
      body.enabled === undefined ? r.status : body.enabled ? 'active' : 'disabled',
      r.id,
    );
    const { pin: p, host_pin: h, ...logged } = body;
    audit(req, {
      action: 'conference.updated',
      entity: 'conference_room',
      entityId: r.id,
      tenantId: tenant.id,
      detail: { ...logged, ...(p !== undefined ? { pin: p ? 'changed' : 'removed' } : {}), ...(h !== undefined ? { host_pin: h ? 'changed' : 'removed' } : {}) },
    });
    res.json({ data: shown(room(tenant.id, r.id), { plain: false }) });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const r = room(tenant.id, req.params.id);
    // A number or menu option pointing here would send callers nowhere.
    const pointing = db
      .prepare("SELECT e164 FROM dids WHERE tenant_id = ? AND destination_type = 'conference' AND destination_id = ?")
      .all(tenant.id, r.id);
    if (pointing.length) {
      throw new HttpError(409, `${pointing.map((d) => d.e164).join(', ')} ${pointing.length === 1 ? 'rings' : 'ring'} this room. Point ${pointing.length === 1 ? 'it' : 'them'} somewhere else first.`);
    }
    db.prepare('DELETE FROM conference_rooms WHERE id = ?').run(r.id);
    audit(req, { action: 'conference.removed', entity: 'conference_room', entityId: r.id, tenantId: tenant.id, detail: { number: r.number, name: r.name } });
    res.json({ data: { id: r.id, removed: true } });
  }),
);
