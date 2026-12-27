import { db } from '../db/index.js';
import { serviceNumber } from './service-numbers.js';
import { devicesOnLine, realDevices, ringable } from './ring-set.js';

/**
 * Where an account's on-site 911 alert goes, and whether it can get there.
 *
 * Kari's Law (47 CFR 9.16) wants somebody at the site told the moment 911 is
 * dialled. The account names one place for that -- tenants.emergency_notify,
 * an email address or an extension to ring -- and four things read it and
 * have to agree about what it means: the dialplan generator (what the switch
 * does), the handler that sends the notice (what the portal does), the
 * Emergency page (what the administrator is told) and the doctor (what the
 * operator is told). So the reading lives here, away from the generator,
 * where all four can import it.
 */

/**
 * An email address or an extension number, in the plain characters each is
 * made of. The value is put on a command line on the switch, so "anything
 * with an @ in it" is not the rule: `a$(id)@x.co` has an @ in it.
 */
export const NOTIFY_TARGET = /^(?:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}|\d{2,10})$/;

/**
 * Where the 911 alert goes -- an email address or an extension -- or '' when
 * the stored value is neither in a form that is safe to put on a command
 * line. The API refuses anything else on the way in; this is the same rule at
 * the point of use, for a row saved before it existed.
 */
export function notifyTarget(value) {
  const v = String(value ?? '').trim();
  return NOTIFY_TARGET.test(v) ? v : '';
}

/**
 * The line an extension target rings, or why it rings nothing.
 *
 * "An extension to ring" was accepted as any two to ten digits, and nothing
 * ever asked whether the account had such an extension. So the alert is
 * resolved to the phones on that line here, with the rule every other path
 * that rings a line uses (lib/ring-set.js), and a number that is not a line
 * with a phone on it is a `problem` somebody can read rather than a call into
 * nothing.
 *
 * A public service number is refused by name. The alert is a call placed by
 * the switch; aimed at 911 it would be a second emergency call.
 */
export function alertLine(tenantId, target) {
  const number = String(target ?? '').trim();
  const nothing = (problem) => ({ number, devices: [], problem });
  if (!/^\d{2,10}$/.test(number)) return nothing('it is not an extension number');
  const service = serviceNumber(number);
  if (service) return nothing(`${number} is ${service.name}, not an extension on the account`);
  const line = db
    .prepare('SELECT id, status FROM extensions WHERE tenant_id = ? AND number = ?')
    .get(Number(tenantId), number);
  if (!line) return nothing(`there is no extension ${number} on the account`);
  if (line.status !== 'active') return nothing(`extension ${number} is disabled`);
  const devices = ringable(realDevices(devicesOnLine(Number(tenantId), number)));
  if (!devices.length) return nothing(`extension ${number} has no phone on it that rings`);
  return { number, devices, problem: '' };
}

/**
 * What an account's on-site alert amounts to right now.
 *
 * `kind` is how it is delivered ('email', 'extension' or 'none'), `target`
 * the address or number, and `problem` a sentence when a 911 call placed now
 * would tell nobody -- empty when there is somewhere for the alert to go.
 * `fix` is what to do about it, for the page and the doctor to print.
 *
 * An email address counts as somewhere to go. Whether mail is actually
 * delivered is not something a setting can answer; dialling 933 is, which is
 * what the fix for every one of these ends with.
 */
export function noticeState(tenant) {
  const stored = String(tenant?.emergency_notify ?? '').trim();
  const fix =
    'Open Emergency (E911) for the account and fill in "Send the alert to" with an email address ' +
    'somebody on site reads, or an extension with a desk phone on it. Then dial 933 from one of ' +
    'its phones to prove the alert arrives.';
  if (!stored) {
    return { kind: 'none', target: '', problem: 'no on-site alert is set, so a 911 call tells nobody at the site', fix };
  }
  const target = notifyTarget(stored);
  if (!target) {
    return {
      kind: 'none',
      target: '',
      problem: 'the on-site alert is set to something that is neither an email address nor an extension, so no alert is sent',
      fix,
    };
  }
  if (target.includes('@')) return { kind: 'email', target, problem: '', fix: '' };
  const line = alertLine(tenant.id, target);
  return {
    kind: 'extension',
    target,
    problem: line.problem ? `the on-site alert rings extension ${target}, and ${line.problem}` : '',
    fix: line.problem ? fix : '',
  };
}

/**
 * Every account that could place a 911 call today and would tell nobody on
 * site: it has a phone in service, and no alert target that works.
 *
 * For the doctor, so the gap is found on a quiet afternoon rather than by the
 * first emergency. Cancelled accounts have no service and are left out.
 */
export function accountsWithoutNotice() {
  const rows = db
    .prepare(
      `SELECT t.id, t.name, t.emergency_notify,
              (SELECT count(*) FROM devices d
                WHERE d.tenant_id = t.id AND d.status IN ('active', 'emergency_only') AND d.kind != 'test_phone') AS phones
         FROM tenants t
        WHERE t.status != 'cancelled'
        ORDER BY t.id`,
    )
    .all();
  return rows
    .filter((t) => t.phones > 0)
    .map((t) => ({ id: t.id, name: t.name, phones: t.phones, ...noticeState(t) }))
    .filter((t) => t.problem);
}

/**
 * The two dialplan functions the "ring an extension" alert uses that nothing
 * else the portal generates depends on, with the module each lives in and
 * what the alert loses without it.
 *
 * Both are in every standard build, and a switch built from a trimmed module
 * list can be missing either. Neither stops the alert ringing: a function the
 * switch does not have reads as empty, and the alert's dialplan was written
 * so that empty is the harmless answer (see renderEmergencyAlert in
 * services/asterisk.js). What is lost is worth knowing on a quiet afternoon
 * all the same, which is what the doctor is for.
 */
export const ALERT_FUNCTIONS = [
  {
    name: 'CUT',
    module: 'func_cut',
    without:
      'the alert cannot read which extension dialled or which call it is for: the phone shows "911 CALL" ' +
      'with no extension, the announcement does not say one, and the Emergency page goes on showing the ' +
      'alert as ringing because its result cannot be matched to the call',
  },
  {
    name: 'TRYLOCK',
    module: 'func_lock',
    without:
      'nothing stops the alert being placed twice for one call: where the switch\'s own copy of the alert ' +
      'is installed, the alert extension rings once for the portal and again for the script',
  },
];

/**
 * Which of those the switch does not have, from what it said when asked.
 *
 * `shown` maps a function's name to the output of `core show function NAME`.
 * A switch that has it prints its documentation, headed "Info about
 * Function"; one that does not prints "No function by that name registered".
 * Anything else -- nothing at all, from a switch that is stopped or a host
 * that has none -- is not an answer, and is not counted as "missing": telling
 * somebody to load a module on the strength of a question nobody answered
 * sends them after a fault that is not there. `asked` is how many did answer.
 */
export function alertFunctionsMissing(shown = {}) {
  const answers = ALERT_FUNCTIONS.map((f) => {
    const said = typeof shown?.[f.name] === 'string' ? shown[f.name] : '';
    const has = /Info about function/i.test(said) ? true : /No function by that name/i.test(said) ? false : null;
    return { ...f, has };
  });
  return {
    asked: answers.filter((f) => f.has !== null).length,
    missing: answers.filter((f) => f.has === false).map(({ has, ...f }) => f),
  };
}
