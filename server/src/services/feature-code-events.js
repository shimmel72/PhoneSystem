import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { checkForwardTarget } from '../lib/forwarding.js';
import { configurationTouched } from './auto-apply.js';
import { phoneNamed } from '../lib/dialplan-filter.js';

/**
 * A forwarding or do-not-disturb code dialled on a phone (*72 / *73 / *78 /
 * *79), raised by the dialplan as a FeatureCode UserEvent (see
 * renderStarCodes in services/forward-dialplan.js).
 *
 * The line is the dialling device's, found by its endpoint name inside the
 * account the event names and nowhere else; the account must have the codes
 * switched on. The change is written exactly as the same change made on a
 * screen would be -- the same checks on the number, an entry in the activity
 * log under the person who holds the line -- and the switch is asked to
 * apply it, which takes a few seconds.
 *
 * The phone is waiting to hear whether it was done (renderStarCodes), so every
 * way out of here is answered: `ok`, `number` when the number to forward to was
 * turned down, `no` for anything else. A switch still running the dialplan from
 * before it waited sends no call id, and is not answered.
 *
 * Never throws: this runs on the AMI event loop.
 */
export function featureCodeUsed(e, driver = null) {
  const done = change(e);
  if (driver?.setFeatureResult && e?.FId && Number(e.FTenant)) {
    const verdict = done.ok ? 'ok' : done.number ? 'number' : 'no';
    Promise.resolve()
      .then(() => driver.setFeatureResult(Number(e.FTenant), String(e.FEndpoint ?? ''), String(e.FId), verdict))
      .then((r) => {
        if (r?.success === false) console.warn(`[ami] the phone was not told its code ${done.ok ? 'worked' : 'was refused'}: ${r.message}`);
      })
      .catch((err) => console.warn(`[ami] the phone was not told what became of its code: ${err.message}`));
  }
  return done;
}

function change(e) {
  try {
    const tenantId = Number(e.FTenant) || 0;
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant || !Number(tenant.star_codes_enabled)) return { ok: false, reason: 'codes are off' };
    // An account without service changes nothing from a phone, as it can change nothing on a screen.
    if (['suspended', 'cancelled'].includes(String(tenant.status))) return { ok: false, reason: 'account not in service' };
    const line = db
      .prepare(
        `SELECT e.*, u.email AS holder_email, u.role AS holder_role
           FROM devices d JOIN extensions e ON e.id = COALESCE(d.hotdesk_extension_id, d.extension_id)
           LEFT JOIN users u ON u.id = e.user_id
          WHERE d.sip_username = ? AND d.tenant_id = ? AND e.tenant_id = ?`,
      )
      .get(phoneNamed(tenantId, e.FEndpoint), tenantId, tenantId);
    if (!line) return { ok: false, reason: 'no such phone on this account' };

    const actor = { user: { id: line.user_id ?? null, email: line.holder_email ?? `extension ${line.number}`, role: line.holder_role ?? '' } };
    const record = (action, detail) =>
      audit(actor, { action, entity: 'extension', entityId: line.id, tenantId, detail: { extension: line.number, via: 'phone code', ...detail } });

    switch (String(e.FCode ?? '')) {
      case 'forward_on': {
        let target;
        try {
          target = checkForwardTarget(tenantId, String(e.FValue ?? ''), { label: 'Forwarding' });
        } catch (err) {
          record('extension.forward_refused', { reason: err.message });
          return { ok: false, number: true, reason: err.message };
        }
        // Always-forward dials an outside number; an extension is set on the
        // line's settings page instead.
        if (!target || target.kind !== 'external') {
          record('extension.forward_refused', { reason: 'not an outside number' });
          return { ok: false, number: true, reason: 'not an outside number' };
        }
        db.prepare('UPDATE extensions SET call_forward = ? WHERE id = ?').run(target.value, line.id);
        record('extension.forward_set', { to: target.value });
        break;
      }
      case 'forward_off':
        db.prepare("UPDATE extensions SET call_forward = '' WHERE id = ?").run(line.id);
        record('extension.forward_cleared', {});
        break;
      case 'dnd_on':
        db.prepare('UPDATE extensions SET dnd = 1 WHERE id = ?').run(line.id);
        record('extension.dnd_on', {});
        break;
      case 'dnd_off':
        db.prepare('UPDATE extensions SET dnd = 0 WHERE id = ?').run(line.id);
        record('extension.dnd_off', {});
        break;
      default:
        return { ok: false, reason: 'unknown code' };
    }
    configurationTouched();
    return { ok: true };
  } catch (err) {
    console.warn(`[ami] could not apply a phone code: ${err.message}`);
    return { ok: false, reason: err.message };
  }
}
