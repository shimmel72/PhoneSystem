import { db } from '../db/index.js';
import { lineTargets, toE164 } from './asterisk.js';
import { usesForwarding } from '../lib/forwarding.js';
import { FEATURE_CODES } from '../lib/feature-codes.js';

/**
 * The dialplan for conditional forwarding, find-me and simultaneous ring
 * (see lib/forwarding.js for what each setting means), and for the star
 * codes that switch forwarding and do-not-disturb from a phone.
 *
 * Kept out of the shared generator, which only asks this module for lines at
 * three points of a line's block: just before its phones are dialled, what
 * to add to that Dial, and what to do after it. A line that uses none of the
 * settings gets nothing from here, so its block is exactly what it was.
 *
 * Only function declarations are imported from asterisk.js, which imports
 * this file in turn; both are read at render time.
 */

const word = (v) => String(v ?? '').replace(/[^0-9+]/g, '');
const isExternal = (v) => String(v ?? '').startsWith('+');

/** Where an outside leg is dialled: through the account's own outbound path. */
export const FWD_OUT = (tenantId) => `fwdout-${tenantId}`;
const externalLeg = (tenant, e164) => `Local/${word(e164)}@${FWD_OUT(tenant.id)}/n`;

/** Seconds the find-me destination rings, bounded like a line's own ring time. */
const followSeconds = (e) => {
  const n = Math.round(Number(e.followme_seconds));
  return Number.isFinite(n) && n > 0 ? Math.min(120, Math.max(5, n)) : 20;
};

/**
 * A leg that rings alongside or after the line's phones: an outside number
 * through fwdout, or another person's phones. '' when there is nothing to
 * ring -- an outside number on an account whose calling is restricted for
 * non-payment, or a line with no phones.
 */
function legFor(tenant, value) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  if (isExternal(v)) return tenant.calling_restricted ? '' : externalLeg(tenant, v);
  return lineTargets(tenant.id, word(v));
}

/** Sending the call on, for good: a number on the account, or outside. */
function forwardTo(tenant, value, why) {
  const v = String(value ?? '').trim();
  if (isExternal(v)) {
    if (tenant.calling_restricted) {
      return [` same => n,NoOp(${why}: forwards to ${word(v)}, not followed: calling is restricted on this account)`];
    }
    // Dial rather than Goto: a forward nobody answers still reaches this
    // line's voicemail, below.
    return [` same => n,NoOp(${why}: forwarding to ${word(v)})`, ` same => n,Dial(${externalLeg(tenant, v)},60,r)`];
  }
  return [
    ` same => n,NoOp(${why}: forwarding to ${word(v)})`,
    // A hop, like reaching a group or a menu: two lines forwarding to each
    // other end at the account's loop limit rather than going round forever.
    ` same => n,Gosub(hops-${tenant.id},s,1)`,
    ` same => n,Goto(tenant-${tenant.id},${word(v)},1)`,
  ];
}

/**
 * The pieces for one line's block, or null when the line uses none of the
 * settings (and its block is left exactly as it was).
 */
export function forwardPlan(tenant, e) {
  if (!usesForwarding(e)) return null;

  const simring = legFor(tenant, e.simring_to);
  const followme = legFor(tenant, e.followme_to);
  const anyExternal = ['forward_busy', 'forward_noanswer', 'forward_unavailable', 'followme_to', 'simring_to']
    .some((f) => isExternal(e[f]));

  // Which line an outside leg presents the caller ID of: inherited through
  // the Local channel into fwdout (two underscores).
  const setup = anyExternal && !tenant.calling_restricted ? [` same => n,Set(__FWD_LINE=${word(e.number)})`] : [];

  const after = [];
  if (e.forward_busy) after.push(' same => n,GotoIf($["${DIALSTATUS}" = "BUSY"]?fwdbusy)');
  if (e.forward_unavailable) after.push(' same => n,GotoIf($["${DIALSTATUS}" = "CHANUNAVAIL"]?fwdunavail)');
  if (followme) after.push(` same => n,NoOp(find-me: ringing ${word(e.followme_to)})`, ` same => n,Dial(${followme},${followSeconds(e)},r)`);
  if (e.forward_noanswer) after.push(...forwardTo(tenant, e.forward_noanswer, 'no answer'));
  after.push(' same => n,Goto(fwddone)');
  if (e.forward_busy) {
    const [first, ...rest] = forwardTo(tenant, e.forward_busy, 'busy');
    after.push(first.replace(' same => n,', ' same => n(fwdbusy),'), ...rest, ' same => n,Goto(fwddone)');
  }
  if (e.forward_unavailable) {
    const [first, ...rest] = forwardTo(tenant, e.forward_unavailable, 'unavailable');
    after.push(first.replace(' same => n,', ' same => n(fwdunavail),'), ...rest, ' same => n,Goto(fwddone)');
  }
  after.push(' same => n(fwddone),NoOp(on to voicemail)');

  // A line with no phone at all is unavailable by definition.
  const noDevices = e.forward_unavailable
    ? forwardTo(tenant, e.forward_unavailable, 'no phone on this line')
    : followme
      ? [` same => n,Dial(${followme},${followSeconds(e)},r)`]
      : simring
        ? [` same => n,Dial(${simring},${followSeconds(e)},r)`]
        : [];

  return { setup, extraTargets: simring ? [simring] : [], after, noDevices, anyExternal };
}

/**
 * The context an outside leg is dialled into: the line's own caller ID, then
 * the account's outbound path -- its ceiling on simultaneous calls, its
 * international and premium-rate permissions, and the refusal of an account
 * whose calling is restricted. Only for an account with a line that forwards
 * outside; nothing at all otherwise.
 */
export function renderForwardOut(tenant, exts) {
  if (tenant.calling_restricted) return [];
  const external = (e) =>
    String(e.call_forward ?? '').trim() !== '' && toE164(e.call_forward).startsWith('+') ||
    (usesForwarding(e) && ['forward_busy', 'forward_noanswer', 'forward_unavailable', 'followme_to', 'simring_to'].some((f) => isExternal(e[f])));
  // Lines that are in service; a dark line forwards nothing.
  if (!exts.some((e) => e.status === 'active' && external(e))) {
    return [];
  }
  return [
    '',
    `[${FWD_OUT(tenant.id)}]`,
    '; a forwarded, find-me or simultaneous-ring leg to an outside number',
    'exten => _+X.,1,NoOp(forwarded leg to ${EXTEN} for line ${FWD_LINE})',
    ` same => n,Set(CHANNEL(accountcode)=tenant-${tenant.id})`,
    ' same => n,Set(CDR(direction)=outbound)',
    // The line's caller ID. An empty line falls to cid-<account>'s own
    // catch-all, which is the account default.
    ' same => n,Set(FWD_LINE=${IF($["${FILTER(0-9,${FWD_LINE})}" = ""]?unknown:${FILTER(0-9,${FWD_LINE})})})',
    ` same => n,Gosub(cid-${tenant.id},\${FWD_LINE},1)`,
    ' same => n,Goto(outbound,${EXTEN},1)',
    '',
  ];
}

// --------------------------------------------------------------- star codes ---

/** The codes switched on per account, and what each says back. */
export const STAR_CODES = [
  { code: FEATURE_CODES.forward_on, name: 'forward_on', label: 'Forward all calls: dial it, then the number', pattern: true, reply: 'call-fwd-unconditional&activated' },
  { code: FEATURE_CODES.forward_off, name: 'forward_off', label: 'Stop forwarding all calls', reply: 'call-fwd-cancelled' },
  { code: FEATURE_CODES.dnd_on, name: 'dnd_on', label: 'Do not disturb on', reply: 'do-not-disturb&activated' },
  { code: FEATURE_CODES.dnd_off, name: 'dnd_off', label: 'Do not disturb off', reply: 'do-not-disturb&de-activated' },
];

/**
 * The forwarding and do-not-disturb codes, for an account that has switched
 * them on. Each one tells the portal, which checks the number, writes the
 * line's setting, records it in the activity log and applies it to the
 * switch within seconds -- one place deciding what a line does, whether the
 * change was made on a screen or a keypad.
 */
export function renderStarCodes(tenant) {
  if (!Number(tenant.star_codes_enabled)) return [];
  const L = ['; ---- star codes: forwarding and do-not-disturb from the phone'];
  for (const c of STAR_CODES) {
    const exten = c.pattern ? `_${c.code}X.` : c.code;
    const value = c.pattern ? `\${FILTER(0-9+,\${EXTEN:${c.code.length}})}` : '';
    L.push(
      `exten => ${exten},1,NoOp(${c.name} from \${CHANNEL(endpoint)})`,
      ' same => n,Answer()',
      ...(c.pattern ? [` same => n,GotoIf($[\${LEN(${value})} < 10]?short)`] : []),
      ` same => n,UserEvent(FeatureCode,FTenant: ${tenant.id},FCode: ${c.name},FValue: ${value},` +
        'FEndpoint: ${FILTER(A-Za-z0-9._-,${CHANNEL(endpoint)})})',
      ' same => n,Wait(1)',
      ` same => n,Playback(${c.reply})`,
      ' same => n,Hangup()',
      // Too short to be a phone number: said, rather than forwarding calls
      // to an extension number dialled out through the carrier.
      ...(c.pattern ? [' same => n(short),Playback(pbx-invalid)', ' same => n,Hangup()'] : []),
      '',
    );
  }
  return L;
}

/** Every code an account's people can dial, for the portal to show. */
export function accountFeatureCodes(tenant) {
  const queues = db.prepare("SELECT number, name FROM queues WHERE tenant_id = ? AND status = 'active' ORDER BY number").all(tenant.id);
  const on = Boolean(Number(tenant.star_codes_enabled));
  const monitoring = Boolean(Number(tenant.monitoring_enabled));
  return [
    ...STAR_CODES.map((c) => ({ code: c.pattern ? `${c.code} + number` : c.code, what: c.label, available: on, group: 'forwarding' })),
    { code: FEATURE_CODES.voicemail_own, what: 'Your voicemail', available: true, group: 'voicemail' },
    { code: `${FEATURE_CODES.voicemail_any} + mailbox`, what: 'Any mailbox (asks for its PIN)', available: true, group: 'voicemail' },
    ...queues.map((q) => ({ code: `${FEATURE_CODES.queue_toggle}${q.number}`, what: `Log in to or out of queue ${q.number} ${q.name}`, available: true, group: 'queues' })),
    { code: FEATURE_CODES.queue_break, what: 'Start or end a break in every queue you answer', available: queues.length > 0, group: 'queues' },
    { code: '*51 + extension', what: 'Supervisor: listen to a call', available: monitoring, group: 'supervisor' },
    { code: '*52 + extension', what: 'Supervisor: whisper to the agent', available: monitoring, group: 'supervisor' },
    { code: '*53 + extension', what: 'Supervisor: barge into the call', available: monitoring, group: 'supervisor' },
    { code: `${FEATURE_CODES.pickup_direct} + extension`, what: 'Answer the call ringing at that desk', available: true, group: 'pickup' },
    { code: FEATURE_CODES.pickup_company, what: 'Answer any call ringing on the account', available: true, group: 'pickup' },
    { code: FEATURE_CODES.night_mode, what: 'Night mode on or off', available: true, group: 'other' },
    { code: FEATURE_CODES.directory, what: 'Company directory', available: true, group: 'other' },
  ];
}
