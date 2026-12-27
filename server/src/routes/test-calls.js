import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { HttpError, parse, wrap } from '../lib/http.js';
import { setPlatformSetting } from '../lib/platform-settings.js';
import { defaultTransport, registrarHost, sipPort } from '../lib/sip.js';
import { readWatchdogState, watchdogPaths } from '../lib/watchdog-state.js';
import { requireRole } from '../middleware/auth.js';
import { OUTSIDE_CAP, OUTSIDE_MOST, REMOTE, isAddress, outsideCost, outsideNumbers, probePassword, testCallSettings } from '../services/test-calls.js';

export const router = Router();

/**
 * The platform's own test calls (services/test-calls.js), for the operator.
 *
 * Which number the outside one rings is chosen by its id, from the list this
 * gives: there is no field here a number could be typed into, so none that
 * 911 could be. And it is not turned on without the price that was on the
 * screen being sent back.
 */
router.use(requireRole('super_admin'));

/** What the watchdog last said about each, as it wrote it. */
function lastResults() {
  const kept = readWatchdogState(watchdogPaths());
  const checks = kept.state === 'ok' && Array.isArray(kept.data.checks) ? kept.data.checks : [];
  const of = (id) => {
    const c = checks.find((x) => x?.id === id);
    return c ? { level: String(c.level), detail: String(c.detail ?? '').slice(0, 600), at: kept.data.ranAt ?? null, stopped: c.stopped === true } : null;
  };
  return { inside: of('test-call'), outside: of('outside-call') };
}

function view() {
  const { inside, outside, remote } = testCallSettings();
  const last = lastResults();
  const transport = defaultTransport();
  return {
    inside: { on: inside, last: inside ? last.inside : null },
    outside: {
      did_id: outside.did_id, per_day: outside.per_day, from: outside.from, why: outside.why,
      // What was said before somebody asked for another is not the answer to it.
      last: outside.did && !(Date.parse(last.outside?.at ?? '') < outside.asked) ? last.outside : null,
    },
    numbers: outsideNumbers().map((d) => ({ id: d.id, e164: d.e164, label: d.label, tenant_name: d.tenant_name, cost_cents: outsideCost(d) })),
    most_per_day: OUTSIDE_MOST,
    cap_per_day: OUTSIDE_CAP,
    remote: { addresses: remote.addresses, user: REMOTE, server: registrarHost().host, port: sipPort(transport), transport: transport === 'transport-tls' ? 'tls' : 'udp' },
  };
}

router.get('/', wrap(async (_req, res) => res.json({ data: view() })));

const schema = z.object({
  inside: z.boolean().optional(),
  outside: z.object({
    did_id: z.number().int().positive(),
    per_day: z.number().int().min(1).max(OUTSIDE_MOST, `At most ${OUTSIDE_MOST} a day. One more is kept for trying again when one fails.`),
    agreed_cost_cents: z.number({ message: 'Agree to the price of the call first' }).min(0),
  }).nullable().optional(),
  remote: z.object({
    addresses: z.array(z.string().trim()).max(5, 'At most five addresses'),
  }).optional(),
});

router.put('/', wrap(async (req, res) => {
  const body = parse(schema, req.body ?? {});
  const before = testCallSettings();
  const set = (key, value) => setPlatformSetting(key, value, req.user.email);

  if (body.outside) {
    const did = outsideNumbers().find((d) => d.id === body.outside.did_id);
    if (!did) throw new HttpError(422, 'That number cannot be used. Pick one from the list: an active number, not toll-free, on an account that can make outside calls.');
    const cost = outsideCost(did);
    if (cost === null) throw new HttpError(422, `The platform’s rates have no price for ${did.e164}, so what this would cost cannot be shown. Add a rate for it first.`);
    if (Math.abs(cost - body.outside.agreed_cost_cents) > 1e-6) throw new HttpError(409, 'The price of the call has changed since it was shown. Look at it again, and save.');
  }
  for (const a of body.remote?.addresses ?? []) {
    if (!isAddress(a) || /^(0\.0\.0\.0|::)$/.test(a)) throw new HttpError(422, `"${a.slice(0, 60)}" is not an address. Give the other machine’s public IP address, such as 203.0.113.9.`);
  }

  db.transaction(() => {
    if (body.inside !== undefined) set('probe_inside', body.inside ? '' : 'off');
    if (body.outside !== undefined) {
      set('probe_outside_did', body.outside?.did_id ?? '');
      if (body.outside) {
        set('probe_outside_per_day', body.outside.per_day);
        set('probe_outside_asked', Date.now());
      }
    }
    if (body.remote) {
      // A new password each time it is set up, so that turning it off is also
      // how one that got out is made useless.
      if (body.remote.addresses.length && !before.remote.addresses.length) set('probe_remote_word', randomBytes(9).toString('hex'));
      set('probe_remote_from', [...new Set(body.remote.addresses)].join(','));
    }
  })();
  if (Object.keys(body).length) audit(req, { action: 'test_calls.changed', entity: 'platform', detail: body });
  res.json({ data: view() });
}));

/** One that failed is not made again until a person says so: it may have rung somebody. */
router.post('/try-again', wrap(async (req, res) => {
  if (!testCallSettings().outside.did) throw new HttpError(409, 'Pick the number to ring and save it first.');
  setPlatformSetting('probe_outside_asked', Date.now(), req.user.email);
  audit(req, { action: 'test_calls.try_again', entity: 'platform' });
  res.json({ data: view() });
}));

/** The other machine's password, asked for by name so that it is written down who looked. */
router.post('/remote-password', wrap(async (req, res) => {
  if (!testCallSettings().remote.addresses.length) throw new HttpError(409, 'Give the address of the other machine and save it first.');
  audit(req, { action: 'test_calls.password_shown', entity: 'platform' });
  res.json({ data: { user: REMOTE, password: probePassword(REMOTE) } });
}));
