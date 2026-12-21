import { Router } from 'express';
import { mediaViewer, withinTenancy } from '../middleware/auth.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db } from '../db/index.js';
import { randomText } from '../lib/slug.js';
import { documentKind } from '../lib/file-kind.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { isPlainUser, ownFaxLineIds } from '../lib/own-lines.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  FAX_MODES, KINDS, createResource, gapsFor, listResources, nextFreeNumber,
} from '../services/resources.js';
import { mediaExists, streamMedia } from '../lib/media-vault.js';
import {
  deliverInbound, listMessages, mimeFor, queueOutbound, redeliver, refreshMessage, resolveFax,
} from '../services/fax-store.js';
import { mediaToken, verifyMediaToken } from '../lib/media-token.js';
import { throttle } from '../middleware/throttle.js';
import { assertTenantServed } from '../lib/service.js';
import { releaseNumbers } from '../lib/numbering.js';
import { forgetDeviceRedirect, syncDeviceRedirect, vendorOfDevice } from '../services/device-redirect.js';
import { queueCarrierRemoval } from '../services/e911-leftovers.js';

export const router = Router();

/**
 * The fax image, mounted *outside* the session check.
 *
 * Two callers need it and neither can present a session: a browser opening it
 * in a new tab, and -- for a real carrier -- Telnyx, which fetches the
 * document itself over the public internet rather than accepting an upload.
 *
 * So it is authorised by the same short-lived, single-object media token that
 * serves recording audio and voicemail, with 'fax' as the kind. The kind is
 * baked into the signing key, so a recording token cannot open a fax.
 */
export const documentRouter = Router();

/**
 * Resources: what is on the account besides people.
 *
 * Fax adapters, forward-only numbers, mailboxes a department shares, fax
 * lines with no hardware. They are managed together because they fail
 * together: nobody holds them, so nobody notices when one stops working, and
 * they arrive in tens rather than one at a time.
 *
 * Creating them is an administrator's action throughout. A plain user has no
 * business adding a fax line to the account, and none of these is anybody's
 * personal setting -- which is exactly why they need a screen of their own
 * rather than living on somebody's profile.
 */

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const data = listResources(tenant.id);
    const kind = req.query.kind;
    if (kind) {
      if (!KINDS.includes(kind)) throw new HttpError(422, `Unknown resource kind: ${kind}`);
      data.resources = data.resources.filter((r) => r.kind === kind);
    }
    // Narrowing to what still needs work, which is the reason to open this
    // screen on any account that has been running a while.
    if (req.query.incomplete === 'true') data.resources = data.resources.filter((r) => r.gaps.length);
    res.json({ data });
  }),
);

/** The vocabulary, so the page never carries a second copy of it. */
router.get(
  '/options',
  wrap(async (_req, res) => {
    res.json({
      data: {
        kinds: [
          {
            value: 'fax_ata',
            label: 'Fax adapter',
            hint: 'A fax machine plugged into an ATA. Takes an extension and a SIP credential.',
            needs_number: true,
            has_hardware: true,
          },
          {
            value: 'web_fax',
            label: 'Web fax',
            hint: 'No hardware. The switch receives the fax and emails it. Needs a DID and a delivery address.',
            needs_number: false,
            has_hardware: false,
          },
          {
            value: 'paging',
            label: 'Paging adapter',
            hint: 'Overhead speakers on an adapter. Answers the moment it is dialled rather than ringing.',
            needs_number: true,
            has_hardware: true,
          },
          {
            value: 'virtual',
            label: 'Virtual extension',
            hint: 'A number with no handset -- forwards elsewhere or takes messages.',
            needs_number: true,
            has_hardware: false,
          },
          {
            value: 'mailbox',
            label: 'Shared mailbox',
            hint: 'A mailbox no one person holds: a department, or a number that takes messages out of hours.',
            needs_number: true,
            has_hardware: false,
          },
        ],
        fax_modes: FAX_MODES,
      },
    });
  }),
);

/**
 * The first free extension number, so the form can fill one in.
 *
 * A suggestion and nothing more -- whoever is typing can put something else
 * there, and the number is checked again on the way in, because between the
 * suggestion and the save somebody else may have taken it.
 */
router.get(
  '/next-number',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const from = Number(req.query.from) || 8000;
    try {
      res.json({ data: { number: nextFreeNumber(tenant.id, { from }), from } });
    } catch (err) {
      // Nothing free in the range is a normal answer to this question, not an
      // error the page should blow up on while somebody is mid-keystroke.
      res.json({ data: { number: null, from, problem: err.message } });
    }
  }),
);

const createSchema = z.object({
  kind: z.enum(KINDS),
  name: z.string().max(120).optional(),
  number: z.coerce.number().int().min(10).optional(),
  did_id: optionalId(),
  deliver_to: z.string().email().or(z.literal('')).optional(),
  fax_mode: z.enum(['t38', 'passthrough']).optional(),
  email: z.string().email().or(z.literal('')).optional(),
  // Only meaningful on the kinds that have a box on a wall. Sent for the
  // others it is simply ignored -- zod drops what the schema does not name.
  vendor: z.string().max(60).optional(),
  model: z.string().max(60).optional(),
  mac_address: z.string().max(32).optional(),
  tenant_id: z.coerce.number().optional(),
});

/** Kinds that answer on a dialable number of their own. */
const NEEDS_NUMBER = new Set(['fax_ata', 'paging', 'virtual', 'mailbox']);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'add a resource');
    requireCustomerAdmin(req);
    const body = parse(createSchema, req.body);

    if (NEEDS_NUMBER.has(body.kind) && !body.number) {
      throw new HttpError(422, 'An extension number is required for this kind');
    }
    if (body.kind === 'web_fax' && !body.deliver_to) {
      // Refused rather than created empty: a web fax with nowhere to deliver
      // answers the call, receives the whole fax, and discards it -- which
      // looks exactly like working until somebody asks where the faxes went.
      throw new HttpError(422, 'A delivery email address is required for a web fax');
    }

    const made = createResource(tenant, {
      kind: body.kind,
      name: body.name,
      number: body.number ? String(body.number) : undefined,
      didId: body.did_id,
      deliverTo: body.deliver_to,
      faxMode: body.fax_mode,
      email: body.email,
      hardware: { vendor: body.vendor, model: body.model, macAddress: body.mac_address },
    });

    audit(req, {
      action: 'resource.created',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: {
        kind: body.kind,
        name: made.name,
        number: made.number ?? made.mailbox ?? '',
        did: made.did_e164 ?? '',
      },
    });

    // An ATA or a paging adapter is a device with a MAC like any other, and
    // gets told to the vendor's cloud the same way a desk phone does. After
    // the transaction, so nothing is registered that was not committed.
    const redirect = made.device_id
      ? await syncDeviceRedirect(made.device_id, { reason: 'created' })
      : undefined;

    res.status(201).json({ data: made, ...(redirect ? { redirect } : {}) });
  }),
);

// -------------------------------------------------------------- fax lines ---

const faxSchema = z.object({
  name: z.string().max(120).optional(),
  did_id: optionalId(),
  deliver_to: z.string().email().or(z.literal('')).optional(),
  header: z.string().max(120).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

router.patch(
  '/fax/:id',
  wrap(async (req, res) => {
    const line = loadFaxLine(req);
    requireCustomerAdmin(req);
    const body = parse(faxSchema, req.body);

    if (body.did_id) {
      // Only a number this account holds, and only one not already answering
      // somewhere else -- a DID pointed at both a fax line and an IVR is a
      // coin toss at call time.
      const did = db
        .prepare(`SELECT * FROM dids WHERE id = ? AND tenant_id = ? AND status = 'active'`)
        .get(body.did_id, line.tenant_id);
      if (!did) throw new HttpError(422, 'That number is not an active number on this account');
      const clash = db
        .prepare(`SELECT id, name FROM fax_lines WHERE did_id = ? AND id <> ?`)
        .get(body.did_id, line.id);
      if (clash) throw new HttpError(409, `${did.e164} already answers on fax line "${clash.name}"`);
    }

    const fields = ['name', 'did_id', 'deliver_to', 'header', 'status'];
    const sets = [];
    const params = [];
    for (const key of fields) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    params.push(line.id);
    db.prepare(`UPDATE fax_lines SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...params);

    // Pointing a DID at a fax line is what makes it reachable, so the routing
    // on the number is set to match rather than left saying something else.
    if (body.did_id) {
      db.prepare(`UPDATE dids SET destination_type = 'fax', destination_id = ? WHERE id = ?`)
        .run(line.id, body.did_id);
    }

    audit(req, {
      action: 'resource.fax_updated',
      entity: 'fax_line',
      entityId: line.id,
      tenantId: line.tenant_id,
      detail: body,
    });
    res.json({ data: withGaps(line.id) });
  }),
);

router.delete(
  '/fax/:id',
  wrap(async (req, res) => {
    const line = loadFaxLine(req);
    requireCustomerAdmin(req);
    // The extension and its adapter go with it: an ATA left registered to a
    // line nothing points at is a credential nobody is watching.
    if (line.extension_id) {
      // Read before the delete: after it there is nothing left to say which
      // MAC the vendor's cloud is still pointing at this account.
      for (const gone of db
        .prepare('SELECT * FROM devices WHERE extension_id = ?')
        .all(line.extension_id)) {
        await forgetDeviceRedirect({
          tenantId: gone.tenant_id,
          vendor: vendorOfDevice(gone),
          mac: gone.mac_address,
        });
      }
      // And their 911 registrations at the carrier, which the delete would
      // take the only record of (services/e911-leftovers.js).
      queueCarrierRemoval(
        db.prepare('SELECT id FROM devices WHERE extension_id = ?').all(line.extension_id).map((d) => d.id),
        { reason: 'its fax line was deleted' },
      );
      db.prepare('DELETE FROM devices WHERE extension_id = ?').run(line.extension_id);
      // This deletes an extension without going through the extensions route,
      // so it has to do what that route does: hand back the numbers pointing
      // at the line, and at the mailbox the cascade is about to take with it.
      releaseNumbers('extension', line.extension_id);
      for (const box of db
        .prepare('SELECT id FROM voicemail_boxes WHERE extension_id = ?')
        .all(line.extension_id)) {
        releaseNumbers('voicemail', box.id);
      }
      db.prepare('DELETE FROM extensions WHERE id = ?').run(line.extension_id);
    }
    // Every number that rang this line, not only the one the line recorded as
    // its own. A second number pointed at the same fax line -- an old one kept
    // in service, a number moved here from another line -- was not in
    // `did_id`, so it survived the delete pointing at a fax line that no
    // longer existed.
    releaseNumbers('fax', line.id);
    if (line.did_id) {
      db.prepare(`UPDATE dids SET destination_type = 'unrouted', destination_id = NULL WHERE id = ?`)
        .run(line.did_id);
    }
    db.prepare('DELETE FROM fax_lines WHERE id = ?').run(line.id);
    audit(req, {
      action: 'resource.fax_deleted',
      entity: 'fax_line',
      entityId: line.id,
      tenantId: line.tenant_id,
      detail: { name: line.name, mode: line.mode },
    });
    res.json({ ok: true });
  }),
);

function loadFaxLine(req) {
  const line = db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(Number(req.params.id));
  if (!line) throw new HttpError(404, 'Fax line not found');
  req.scope.assertTenant(line.tenant_id);
  return line;
}

function withGaps(id) {
  const line = db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(id);
  const found = listResources(line.tenant_id).resources.find((r) => r.ref === `fax:${line.id}`);
  return found ?? { ...line, gaps: gapsFor({ kind: line.mode === 'ata' ? 'fax_ata' : 'web_fax', ...line }) };
}

// ----------------------------------------------------------- fax messages ---
//
// "Did it go" is the only question anybody asks about a fax, and it cannot be
// answered at the moment somebody presses send -- the carrier has to dial,
// wait for the far machine and come back. So the log is where the answer
// appears, and it holds both directions because the questions are the same.

router.get(
  '/fax-messages',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: listMessages(tenant.id, {
        direction: req.query.direction,
        faxLineId: req.query.faxLineId,
        limit: Number(req.query.limit) || 100,
        offset: Number(req.query.offset) || 0,
        onlyLines: isPlainUser(req) ? ownFaxLineIds(req.user.id, tenant.id) : null,
      }),
    });
  }),
);

const sendSchema = z.object({
  fax_line_id: z.coerce.number(),
  to: z.string().regex(/^\+?[\d\s().-]{7,20}$/, 'Enter a number to send to'),
  // The document, base64. Faxes are small and this keeps the whole thing one
  // request -- a multipart upload endpoint would be a second auth surface
  // for one form.
  document: z.string().min(1),
  filename: z.string().max(200).optional(),
});

router.post(
  '/fax-messages',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(sendSchema, req.body);

    const raw = Buffer.from(body.document.replace(/^data:[^,]*,/, ''), 'base64');
    if (!raw.length) throw new HttpError(422, 'The document is empty');
    if (raw.length > 12 * 1024 * 1024) throw new HttpError(413, 'That document is too large to fax');
    // Only what a fax machine can actually render. Anything else would be
    // accepted here and rejected minutes later by the carrier, which is the
    // worst place to find out.
    const ext = (path.extname(body.filename ?? '') || '.pdf').toLowerCase();
    if (!['.pdf', '.tif', '.tiff'].includes(ext)) {
      throw new HttpError(422, 'A fax has to be a PDF or a TIFF');
    }
    // And the bytes have to agree with the name. The name alone let anything
    // be stored and then served back to the carrier as a "PDF" -- a script, a
    // web shell renamed .pdf -- from a directory on the portal's host, which
    // is one misconfigured web server away from being run.
    if (documentKind(raw) !== (ext === '.pdf' ? 'pdf' : 'tiff')) {
      throw new HttpError(422, `That file is not a ${ext === '.pdf' ? 'PDF' : 'TIFF'}, whatever its name says`);
    }

    const relative = path.posix.join(
      `tenant-${tenant.id}`,
      'outbound',
      `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}_${randomText(8)}${ext}`,
    );
    const full = resolveFax(relative);
    if (!full) throw new HttpError(500, 'The document could not be stored. Try again.');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, raw);

    const to = body.to.replace(/[^\d+]/g, '');
    const msg = await queueOutbound({
      tenantId: tenant.id,
      faxLineId: body.fax_line_id,
      to,
      relativePath: relative,
      sentBy: req.user.email,
    });

    audit(req, {
      action: 'fax.sent',
      entity: 'fax_message',
      entityId: msg.id,
      tenantId: tenant.id,
      detail: { to, from: msg.from_number, pages: msg.pages, provider: msg.provider },
    });
    res.status(201).json({ data: msg });
  }),
);

/** Asks the carrier where one fax got to. A sweep does the same on a timer. */
router.post(
  '/fax-messages/:id/refresh',
  wrap(async (req, res) => {
    const msg = loadMessage(req);
    res.json({ data: await refreshMessage(msg.id) });
  }),
);

/**
 * Emails a received fax again.
 *
 * The case this exists for is a mail server that was missing or misconfigured
 * when a batch arrived: the faxes are all sitting there marked not emailed,
 * and after the fix somebody needs a way to actually send them without
 * re-receiving anything. Tries immediately rather than waiting for the sweep,
 * because the person pressing it is watching to see whether the fix worked.
 */
router.post(
  '/fax-messages/:id/redeliver',
  wrap(async (req, res) => {
    const msg = loadMessage(req);
    requireCustomerAdmin(req);
    redeliver(msg.id);
    const after = await deliverInbound(msg.id);
    audit(req, {
      action: 'fax.redelivered',
      entity: 'fax_message',
      entityId: msg.id,
      tenantId: msg.tenant_id,
      detail: { to: after.delivered_to, result: after.delivery_status },
    });
    res.json({ data: after });
  }),
);

/**
 * The image itself.
 *
 * Also the URL a carrier fetches an outbound document from, which is why it
 * accepts a signed token as well as a session -- Telnyx has no login here.
 * The token is bound to one message and is short-lived, exactly like a
 * recording playback token.
 */
/**
 * Mints a token for one fax image.
 *
 * The permission check happens here, against a real session; what ends up in
 * the URL is a short-lived key to exactly one document. The audit entry goes
 * here rather than on the byte-serving route, so a carrier retrying a fetch
 * does not fill the log.
 */
router.post(
  '/fax-messages/:id/document-token',
  wrap(async (req, res) => {
    const msg = loadMessage(req);
    audit(req, {
      action: 'fax.opened',
      entity: 'fax_message',
      entityId: msg.id,
      tenantId: msg.tenant_id,
      detail: { direction: msg.direction, from: msg.from_number, to: msg.to_number },
    });
    res.json({ data: { token: mediaToken('fax', msg.id, req.user), expires_in: 120 } });
  }),
);

documentRouter.get(
  '/fax-messages/:id/document',
  // On the route rather than the mount: everything else under /api/resources
  // falls through to the secured router, and throttling the prefix would
  // limit an administrator's ordinary work.
  throttle({ name: 'fax-doc', limit: 120, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const claims = verifyMediaToken('fax', req.query.token, id);
    if (!claims) throw new HttpError(401, 'That link is invalid or has expired');

    const msg = db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(id);
    if (!msg) throw new HttpError(404, 'Fax not found');
    // No req.scope out here, so tenancy is checked against the user the token
    // names -- and re-checked now, so revoking access takes effect inside the
    // token's lifetime rather than two minutes later.
    //
    // One link is held by nobody: the one handed to the carrier, which
    // fetches the document it has been asked to send and has no account
    // here (services/fax-store.js, publicUrlFor). It names viewer 0. It was
    // being looked up as a user like any other, found to be nobody, and
    // refused -- so a carrier could never collect a fax. It is good for the
    // one outbound document it was signed for and nothing else.
    const forCarrier = claims.userId === 0 && !claims.staff;
    if (forCarrier) {
      if (msg.direction !== 'outbound') throw new HttpError(404, 'Fax not found');
    } else {
      const viewer = mediaViewer(claims);
      if (!viewer || viewer.status !== 'active') throw new HttpError(401, 'Session is no longer valid');
      if (!withinTenancy(viewer, msg.tenant_id)) throw new HttpError(404, 'Fax not found');
    }

    const full = resolveFax(msg.path);
    if (!full || !mediaExists(full)) throw new HttpError(410, 'The document is no longer on disk');

    res.setHeader('content-type', mimeFor(msg.path));
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader(
      'content-disposition',
      `inline; filename="fax-${msg.id}${path.extname(msg.path) || '.tif'}"`,
    );
    streamMedia(full).pipe(res);
  }),
);


function loadMessage(req) {
  const msg = db.prepare('SELECT * FROM fax_messages WHERE id = ?').get(Number(req.params.id));
  if (!msg) throw new HttpError(404, 'Fax not found');
  req.scope.assertTenant(msg.tenant_id);
  // A plain user's own fax lines only, like the list.
  if (isPlainUser(req) && !ownFaxLineIds(req.user.id, msg.tenant_id).includes(msg.fax_line_id)) {
    throw new HttpError(404, 'Fax not found');
  }
  return msg;
}
