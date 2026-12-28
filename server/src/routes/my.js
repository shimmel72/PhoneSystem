import { Router } from 'express';
import { db } from '../db/index.js';
import { HttpError, wrap } from '../lib/http.js';
import { ownPhones } from '../lib/click-call.js';
import { FORWARD_FIELDS } from '../lib/forwarding.js';
import { isPersonal } from '../lib/personal-portal.js';
import { boxForExtension } from '../services/voicemail.js';
import { presentableNumbers, presentedBy } from '../services/caller-id.js';
import { deviceEmergency } from '../services/e911.js';

export const router = Router();

/**
 * Everything an ordinary person's own web page shows about them, in one
 * answer: who they are, the lines they hold and what those lines do with a
 * call, the numbers that reach them, and their phones with the address a 911
 * call from each would send.
 *
 * Written out field by field rather than handed over as rows. The pages an
 * administrator uses answer with a line's whole row, its mailbox PIN as stored
 * and every phone's SIP name among it, and none of that is a person's to have
 * on a web page. Only ever about the caller: there is no id to ask with.
 */

/** Said on the page, because "does this cost us anything?" is the first question asked about it. */
export const BROWSER_PHONE_COST =
  'A browser phone adds nothing to your account’s bill. Calls to outside numbers count like calls from any other phone.';

const KINDS = {
  desk_phone: 'Desk phone',
  ata: 'Adapter for an ordinary phone',
  conference: 'Conference phone',
  softphone: 'Desktop app',
  mobile: 'Mobile app',
  webrtc: 'Browser phone',
};

/**
 * The caller's own phones, for the numbers in the portal that call when they
 * are pressed. For everybody on an account, an administrator with a line too;
 * staff of the platform or a reseller have no phone there and get none.
 */
router.get(
  '/phones',
  wrap((req, res) => {
    res.json({ data: ownPhones(req.user) });
  }),
);

router.get(
  '/',
  wrap(async (req, res) => {
    const me = req.user;
    // Anybody else has the portal, and Profile in it, for the same things.
    if (!isPersonal(me)) throw new HttpError(404, 'This page is for people who only have a phone');
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(me.tenant_id);
    if (!tenant) throw new HttpError(404, 'Account not found');

    const lines = db
      .prepare(
        `SELECT * FROM extensions WHERE user_id = ? AND tenant_id = ? AND status = 'active'
          ORDER BY CAST(number AS INTEGER), id`,
      )
      .all(me.id, tenant.id);
    const phones = db
      .prepare(
        `SELECT d.*, e.number AS line FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
          WHERE d.user_id = ? AND d.tenant_id = ? AND d.status = 'active' AND d.kind != 'test_phone'
          ORDER BY d.id`,
      )
      .all(me.id, tenant.id);

    res.json({
      data: {
        person: { id: me.id, name: me.name, email: me.email },
        account: { name: tenant.name },
        lines: lines.map((l) => {
          const shows = presentedBy(l, tenant);
          return {
            id: l.id,
            number: l.number,
            display_name: l.display_name,
            dnd: Boolean(l.dnd),
            call_forward: l.call_forward ?? '',
            ...Object.fromEntries(FORWARD_FIELDS.map((f) => [f, l[f] ?? ''])),
            followme_seconds: l.followme_seconds,
            ring_timeout: l.ring_timeout,
            forward_confirm: Boolean(l.forward_confirm),
            voicemail_enabled: Boolean(l.voicemail_enabled),
            vm_to_email: Boolean(l.vm_to_email),
            outbound_cid: l.outbound_cid ?? '',
            shows: shows.e164 ?? '',
            mailbox_id: boxForExtension(l.id)?.id ?? null,
            // What somebody outside dials to reach this line directly.
            numbers: db
              .prepare(
                `SELECT e164 FROM dids WHERE tenant_id = ? AND destination_type = 'extension'
                    AND destination_id = ? AND status = 'active' ORDER BY e164`,
              )
              .all(tenant.id, l.id)
              .map((d) => d.e164),
          };
        }),
        // The account's own numbers, which are what a line may show.
        caller_ids: presentableNumbers(tenant.id).map((n) => ({ e164: n.e164, label: n.label ?? '' })),
        phones: phones.map((d) => ({
          id: d.id,
          kind: d.kind,
          what: KINDS[d.kind] ?? 'Phone',
          label: d.label,
          line: d.line ?? null,
          emergency: deviceEmergency(d),
        })),
        browser_phone_cost: BROWSER_PHONE_COST,
      },
    });
  }),
);
