import { Router } from 'express';
import { wrap } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { complianceReport } from '../services/compliance.js';
import { verifyEstate } from '../services/media-custody.js';

export const router = Router();

/**
 * What this platform is doing with one account's information.
 *
 * Readable by an administrator of the account itself as well as by the
 * reseller and the operator, deliberately: the customer is the covered entity
 * and this is their evidence, not ours. Withholding it would mean they have to
 * ask us in an email and trust the answer, which is the arrangement this is
 * meant to replace.
 *
 * Reading it is itself audited. A report naming everybody who listened to a
 * patient's voicemail is not a page to leave no trace of.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const deep = req.query.deep === '1' || req.query.deep === 'true';

    audit(req, {
      action: 'compliance.report_read',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { deep },
    });

    res.json({ data: complianceReport(tenant.id, { deep }) });
  }),
);

/**
 * The integrity check on demand, rather than waiting for the nightly one.
 *
 * Its own route because it reads every file the account has, which is the one
 * thing on this page that is expensive -- and because somebody asking for it
 * has usually just been given a reason to.
 */
router.post(
  '/verify',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const result = verifyEstate({ tenantId: tenant.id });

    audit(req, {
      action: result.failed ? 'compliance.integrity_failed' : 'compliance.integrity_checked',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { checked: result.checked, failed: result.failed, missing: result.missing },
    });

    res.json({ data: result });
  }),
);
