import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { configurationTouched } from './auto-apply.js';
import { ensureTenantTrunk } from './trunk-provider.js';

/**
 * Gives an account its carrier trunk, and records that it did.
 *
 * Every way an account is opened comes through here -- by hand, from a won
 * quote, by a business signing itself up -- and so does the button that makes
 * a missing one. The first of those used to be the only one that made a
 * trunk, and an account opened either of the other ways looked complete and
 * could not place a call until somebody noticed.
 *
 * Having a trunk is not permission to use it. An account that signed itself
 * up is still held to 911, 933, 988 and 711 by its calling restriction until
 * staff have checked it (routes/signup.js); the trunk is what lets those
 * four out.
 *
 * Never throws. It talks to the carrier, always after the account has been
 * saved, and a carrier that cannot be reached is a trunk to finish later
 * rather than a customer to lose. `trunk` is null when there is none.
 */
export function giveAccountTrunk(req, tenantId) {
  // One at a time for an account: two requests that each found no trunk would
  // each make one, and an account on two connections loses half its calls.
  const already = making.get(tenantId);
  if (already) return already;
  const work = make(req, tenantId).finally(() => making.delete(tenantId));
  making.set(tenantId, work);
  return work;
}

const making = new Map();

async function make(req, tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  const result = await ensureTenantTrunk({
    db,
    tenant,
    provider: process.env.TRUNK_PROVIDER || process.env.NUMBER_PROVIDER || 'simulated',
  }).catch((err) => ({ trunk: null, state: 'failed', warning: err.message }));

  if (result.trunk && result.state !== 'existing') {
    // Said here as well as by the request that asked, because a sign-up's
    // trunk is finished after its request was answered.
    configurationTouched();
    audit(req, {
      action: 'tenant.trunk_created',
      entity: 'trunk',
      entityId: result.trunk.id,
      tenantId,
      // The connection id, never the credential that came with it.
      detail: { name: result.trunk.name, carrier: result.state, connection_id: result.trunk.provider_connection_id || null },
    });
  }
  if (result.connection) {
    audit(req, {
      action: 'tenant.connection_created',
      entity: 'tenant',
      entityId: tenantId,
      tenantId,
      detail: { connection_id: result.connection, from: 'trunk' },
    });
  }
  return result;
}

/** What an account's trunk is, for a screen that says whether it has one. */
export const accountTrunk = (tenantId) =>
  db
    .prepare("SELECT id, status, username, provider_state FROM trunks WHERE owner_type = 'tenant' AND owner_id = ? ORDER BY status = 'disabled', id LIMIT 1")
    .get(tenantId) ?? null;
