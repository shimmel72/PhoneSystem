import { db } from '../db/index.js';
import { lineTargets, toE164 } from './asterisk.js';
import { usesForwarding, externalRefusal, internalStillThere } from '../lib/forwarding.js';
import { FEATURE_CODES } from '../lib/feature-codes.js';
import { keep } from '../lib/dialplan-filter.js';
import { stoppedFrom } from '../lib/dial-permissions.js';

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

/**
 * The same, for a leg whose person has to press 1 before the caller is put
 * through (renderForwardAsk): a mobile that is off answers with its own
 * voicemail, and the caller would be talking to that.
 */
export const FWD_ASK = (tenantId) => `fwdask-${tenantId}`;
const FWD_KEY = (tenantId) => `fwdkey-${tenantId}`;
const askingLeg = (tenant, e164) => `Local/${word(e164)}@${FWD_ASK(tenant.id)}/n`;

/** How long whoever answers has to press the key, once they have been asked. */
const ASK_SECONDS = 10;

/** The event the switch raises to hear whether to ask (services/forward-confirm.js). */
export const ASK_EVENT = 'ForwardAsk';

/** Seconds the find-me destination rings, bounded like a line's own ring time. */
const followSeconds = (e) => {
  const n = Math.round(Number(e.followme_seconds));
  return Number.isFinite(n) && n > 0 ? Math.min(120, Math.max(5, n)) : 20;
};

/**
 * Whether an outside number may be dialled for this account right now --
 * restriction, the daily limit, international and premium-rate permission all asked again at
 * render, so a permission switched off after the forward was saved leaves it
 * out rather than letting the outbound path refuse it with a recording,
 * which behind a forwarded leg answers the caller.
 */
const outsideOk = (tenant, e164) => !tenant.calling_restricted && !stoppedFrom(tenant, word(e164)) && !externalRefusal(tenant, word(e164));

/**
 * A leg that rings alongside or after the line's phones: an outside number
 * through fwdout, or another person's phones. '' when there is nothing to
 * ring -- an outside number the account may not dial now, a colleague whose
 * line is out of service or on do-not-disturb, or a line with no phones.
 */
function legFor(tenant, value, ask = false) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  if (isExternal(v)) return outsideOk(tenant, v) ? (ask ? askingLeg : externalLeg)(tenant, v) : '';
  const there = internalStillThere(tenant.id, word(v));
  if (!there || there.table !== 'extensions' || there.dnd) return '';
  return lineTargets(tenant.id, word(v));
}

/** Sending the call on, for good: a number on the account, or outside. */
function forwardTo(tenant, value, why) {
  const v = String(value ?? '').trim();
  if (isExternal(v)) {
    if (!outsideOk(tenant, v)) {
      return [` same => n,NoOp(${why}: forwards to ${word(v)}, not followed: this account may not dial it now)`];
    }
    // Dial rather than Goto: a forward nobody answers still reaches this
    // line's voicemail, below.
    return [` same => n,NoOp(${why}: forwarding to ${word(v)})`, ` same => n,Dial(${externalLeg(tenant, v)},60,r)`];
  }
  // A number deleted, or a line taken out of service, since it was saved:
  // skipped, rather than a Goto to nowhere that drops the caller.
  if (!internalStillThere(tenant.id, word(v))) {
    return [` same => n,NoOp(${why}: forwards to ${word(v)}, which no longer answers -- not followed)`];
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
 * "Forward every call", the older setting: rings the number first and, if
 * it is not answered, the line's own phones. An outside number goes through
 * fwdout like every other forwarded leg; a number on the account is a hop
 * there; anything else is refused here, whatever was stored -- it used to be
 * dialled straight at the trunk, so a value of 911 or 9011... went to the
 * carrier past every check.
 */
export function alwaysForward(tenant, e) {
  const raw = String(e.call_forward ?? '').trim();
  if (!raw) return [];
  const e164 = toE164(raw);
  if (e164.startsWith('+')) {
    if (!outsideOk(tenant, e164) || EMERGENCY_LIKE.test(e164.replace(/^\+1?/, ''))) {
      return [` same => n,NoOp(${e.number} forwards to ${word(raw)}, not followed: this account may not dial it)`];
    }
    return [` same => n,Set(__FWD_LINE=${word(e.number)})`, ` same => n,Dial(${externalLeg(tenant, e164)},30,r)`];
  }
  const digits = word(raw);
  if (/^\d{2,6}$/.test(digits) && digits !== String(e.number) && internalStillThere(tenant.id, digits)) {
    return forwardTo(tenant, digits, 'forward every call');
  }
  return [` same => n,NoOp(${e.number} forwards to ${word(raw)}, not followed: not a number this line can forward to)`];
}
const EMERGENCY_LIKE = /^(?:911|933|988|711|112|999|[2-9]11)$/;

/**
 * The pieces for one line's block, or null when the line uses none of the
 * settings (and its block is left exactly as it was).
 *
 * `after` begins where the line's Dial ends and owns the `declined` label: a
 * phone answering 486 (busy) or 603 (decline) moves the caller there at once
 * (see renderDeclined), which on a line with forwarding has to mean its busy
 * forward -- or, without one, find-me and the no-answer forward -- rather
 * than straight to voicemail, which is where the label sits on every other
 * line.
 */
export function forwardPlan(tenant, e) {
  if (!usesForwarding(e)) return null;

  // Only these two are asked. A line that sends its calls on -- all of them, or
  // on busy or no answer -- means them to reach that number, its voicemail
  // included.
  const ask = Boolean(Number(e.forward_confirm));
  const simring = legFor(tenant, e.simring_to, ask);
  const followme = legFor(tenant, e.followme_to, ask);
  // Rung on its own, a phone picked up in the last second still leaves time to
  // be asked and to answer.
  const alone = (value) => followSeconds(e) + (ask && isExternal(value) ? ASK_SECONDS : 0);
  const anyExternal = ['forward_busy', 'forward_noanswer', 'forward_unavailable', 'followme_to', 'simring_to']
    .some((f) => isExternal(e[f]) && outsideOk(tenant, e[f]));

  // Which line an outside leg presents the caller ID of: inherited through
  // the Local channel into fwdout (two underscores).
  const setup = anyExternal ? [` same => n,Set(__FWD_LINE=${word(e.number)})`] : [];

  const after = [];
  if (e.forward_busy) after.push(' same => n,GotoIf($["${DIALSTATUS}" = "BUSY"]?fwdbusy)');
  if (e.forward_unavailable) after.push(' same => n,GotoIf($["${DIALSTATUS}" = "CHANUNAVAIL"]?fwdunavail)');
  after.push(' same => n(fwdnoans),NoOp(not answered)');
  if (followme) after.push(` same => n,NoOp(find-me: ringing ${word(e.followme_to)})`, ` same => n,Dial(${followme},${alone(e.followme_to)},r)`);
  if (e.forward_noanswer) after.push(...forwardTo(tenant, e.forward_noanswer, 'no answer'));
  after.push(' same => n,Goto(fwddone)');
  after.push(` same => n(declined),NoOp(a phone on ${word(e.number)} was busy or declined)`, ` same => n,Goto(${e.forward_busy ? 'fwdbusy' : 'fwdnoans'})`);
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
      ? [` same => n,Dial(${followme},${alone(e.followme_to)},r)`]
      : simring
        ? [` same => n,Dial(${simring},${alone(e.simring_to)},r)`]
        : [];

  return { setup, extraTargets: simring ? [simring] : [], after, noDevices, anyExternal, ownsDeclined: true };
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
    (String(e.call_forward ?? '').trim() !== '' && toE164(e.call_forward).startsWith('+') && outsideOk(tenant, toE164(e.call_forward))) ||
    (usesForwarding(e) && ['forward_busy', 'forward_noanswer', 'forward_unavailable', 'followme_to', 'simring_to'].some((f) => isExternal(e[f]) && outsideOk(tenant, e[f])));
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
    ...renderForwardAsk(tenant, exts),
  ];
}

/** Whether this line rings an outside number whose person has to press 1. */
export const asksFirst = (tenant, e) =>
  e.status === 'active' && Boolean(Number(e.forward_confirm)) && ['followme_to', 'simring_to'].some((f) => isExternal(e[f]) && outsideOk(tenant, e[f]));

/** What the question is made of, from the core set every installation has. The doctor looks for them. */
export const ASK_PROMPTS = ['followme/no-recording', 'followme/options'];

/**
 * "You have an incoming call. Press 1 to accept this call, or 2 to reject it."
 *
 * Run on the outside phone after it is picked up and before it is joined to
 * anybody. The leg between it and the caller has not answered until the key is
 * pressed, so the caller goes on hearing ringing, the line's other phones go on
 * ringing, and the switch reports nothing as answered. No key, 2, or hung up,
 * and the leg ends as a busy phone would.
 *
 * It gets there through the one option the outbound path takes from whoever
 * comes into it, REC_TOUCH_OPT, which a forwarded leg otherwise leaves empty.
 * So nothing about it is written in the outbound contexts, and no call that did
 * not come through fwdask can ever be asked: not one to 911, 933, 988 or 711,
 * and not the phones rung to say somebody dialled 911.
 *
 * Three things put the call straight through instead:
 *   - somebody on this account has just called 911, and this may be the
 *     dispatcher ringing back. The portal knows, so it is asked;
 *   - the portal does not answer within a second, so nobody can say that;
 *   - the switch has no recording of the question.
 */
function renderForwardAsk(tenant, exts) {
  if (!exts.some((e) => asksFirst(tenant, e))) return [];
  const id = tenant.id;
  const there = (file) => `(\${${['gsm', 'wav', 'ulaw', 'alaw', 'g722', 'sln', 'sln16'].map((f) => `STAT(e,\${ASTDATADIR}/sounds/en/${file}.${f})`).join('} | ${')}})`;
  return [
    `[${FWD_ASK(id)}]`,
    '; a find-me or simultaneous-ring leg whose person has to press 1',
    'exten => _+X.,1,NoOp(whoever answers ${EXTEN} is asked to press 1)',
    // The half the caller is waiting on, so that the question can stop when
    // they have gone or somebody else has answered.
    ' same => n,Set(__FWD_HELD=${CHANNEL:0:-1}1)',
    ` same => n,Set(REC_TOUCH_OPT=U(${FWD_KEY(id)}))`,
    ` same => n,Goto(${FWD_OUT(id)},\${EXTEN},1)`,
    '',
    `[${FWD_KEY(id)}]`,
    '; on the outside phone, picked up and not yet joined to the caller',
    // Said first, so that a phone hung up half way through is not one that accepted.
    'exten => s,1,Set(GOSUB_RESULT=BUSY)',
    ` same => n,Set(FK_ID=${keep('name', '${UNIQUEID}')})`,
    ` same => n,UserEvent(${ASK_EVENT},FTenant: ${id},FId: \${FK_ID})`,
    ' same => n,Set(FK_I=0)',
    ' same => n(wait),Wait(0.1)',
    ` same => n,Set(FK_SAID=\${DB(fwdask/${id}/\${FK_ID})})`,
    ' same => n,GotoIf($["${FK_SAID}" != ""]?said)',
    ' same => n,Set(FK_I=$[${FK_I} + 1])',
    ' same => n,GotoIf($[${FK_I} < 10]?wait)',
    ' same => n,NoOp(the portal did not say whether to ask: put through)',
    ' same => n,Goto(yes)',
    ` same => n(said),NoOp(\${DB_DELETE(fwdask/${id}/\${FK_ID})})`,
    ' same => n,GotoIf($["${FK_SAID}" != "ask"]?yes)',
    ...ASK_PROMPTS.map((file) => ` same => n,GotoIf($[${there(file)} = 0]?yes)`),
    ` same => n,Read(FK_KEY,${ASK_PROMPTS.join('&')},1,,1,1)`,
    ' same => n,Set(FK_I=1)',
    ' same => n(heard),GotoIf($["${FK_KEY}" = "1"]?yes)',
    ` same => n,GotoIf($["\${FK_KEY}" = "2" | \${FK_I} >= ${ASK_SECONDS} | "\${CHANNEL_EXISTS(\${FWD_HELD})}" != "1"]?no)`,
    ' same => n,Read(FK_KEY,,1,,1,1)',
    ' same => n,Set(FK_I=$[${FK_I} + 1])',
    ' same => n,Goto(heard)',
    ' same => n(no),NoOp(nobody took the call: it goes on without this phone)',
    ' same => n,Return()',
    ' same => n(yes),Set(GOSUB_RESULT=)',
    ' same => n,Return()',
    '',
  ];
}

// --------------------------------------------------------------- star codes ---

/**
 * The codes switched on per account, and what each says once it is done. Every
 * recording named is in the core sounds that come with Asterisk.
 */
export const STAR_CODES = [
  { code: FEATURE_CODES.forward_on, name: 'forward_on', label: 'Forward all calls: dial it, then the number', pattern: true, reply: 'call-fwd-unconditional&activated' },
  { code: FEATURE_CODES.forward_off, name: 'forward_off', label: 'Stop forwarding all calls', reply: 'call-fwd-unconditional&de-activated' },
  { code: FEATURE_CODES.dnd_on, name: 'dnd_on', label: 'Do not disturb on', reply: 'do-not-disturb&activated' },
  { code: FEATURE_CODES.dnd_off, name: 'dnd_off', label: 'Do not disturb off', reply: 'do-not-disturb&de-activated' },
];

/**
 * The forwarding and do-not-disturb codes, for an account that has switched
 * them on. Each one tells the portal, which checks the number, writes the
 * line's setting, records it in the activity log and applies it to the
 * switch within seconds -- one place deciding what a line does, whether the
 * change was made on a screen or a keypad.
 *
 * The call waits to be told, and says "activated" only then. The portal writes
 * its answer into the switch's own database under the phone's name, with this
 * call's id beside it, so an answer that comes late cannot be taken for the
 * answer to the next call. No answer within four seconds is a no: a portal that
 * is down, or does not know the phone, has changed nothing, and somebody told
 * their calls are forwarded leaves the building believing it.
 */
export function renderStarCodes(tenant) {
  if (!Number(tenant.star_codes_enabled)) return [];
  const L = ['; ---- star codes: forwarding and do-not-disturb from the phone'];
  const answer = `feature/${tenant.id}/result-\${FC_PHONE}`;
  for (const c of STAR_CODES) {
    const exten = c.pattern ? `_${c.code}X.` : c.code;
    const value = c.pattern ? `\${FILTER(0-9+,\${EXTEN:${c.code.length}})}` : '';
    L.push(
      `exten => ${exten},1,NoOp(${c.name} from \${CHANNEL(endpoint)})`,
      ' same => n,Answer()',
      ` same => n,Set(FC_PHONE=${keep('name', '${CHANNEL(endpoint)}')})`,
      ` same => n,Set(FC_ID=${keep('name', '${UNIQUEID}')})`,
      // Only the shape of a number in North America -- ten digits, or eleven
      // starting 1 -- is sent on; the portal checks the rest (where it may be
      // called) and records a refusal in the activity log.
      ...(c.pattern ? [` same => n,GotoIf($[\${REGEX("^1?[2-9][0-9][0-9][2-9][0-9]+$" ${value})} = 0 | \${LEN(${value})} < 10 | \${LEN(${value})} > 11]?short)`] : []),
      ` same => n,UserEvent(FeatureCode,FTenant: ${tenant.id},FCode: ${c.name},FValue: ${value},` +
        'FEndpoint: ${FC_PHONE},FId: ${FC_ID})',
      ' same => n,Set(FC_I=0)',
      ' same => n(wait),Wait(0.25)',
      ` same => n,Set(FC_SAID=\${DB(${answer})})`,
      ' same => n,GotoIf($["${FC_SAID}" = "ok.${FC_ID}"]?done)',
      ' same => n,GotoIf($["${FC_SAID}" = "number.${FC_ID}"]?number)',
      ' same => n,GotoIf($["${FC_SAID}" = "no.${FC_ID}"]?no)',
      ' same => n,Set(FC_I=$[${FC_I} + 1])',
      ' same => n,GotoIf($[${FC_I} < 16]?wait)',
      ' same => n,Playback(beeperr&im-sorry&please-try-again)',
      ' same => n,Hangup()',
      ` same => n(done),NoOp(\${DB_DELETE(${answer})})`,
      ` same => n,Playback(${c.reply})`,
      ' same => n,Hangup()',
      // Turned down: "that number is not valid", or "that feature is not available on this line".
      ' same => n(number),Playback(beeperr&privacy-incorrect)',
      ' same => n,Hangup()',
      ' same => n(no),Playback(beeperr&im-sorry&feature-not-avail-line)',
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
    // Only on a hot desk phone, of an account with hot desking on.
    { code: FEATURE_CODES.hotdesk_in, what: 'Hot desk: sign in (then your extension and voicemail PIN)', available: Boolean(Number(tenant.hotdesk_enabled)), group: 'other' },
    { code: FEATURE_CODES.hotdesk_out, what: 'Hot desk: sign out', available: Boolean(Number(tenant.hotdesk_enabled)), group: 'other' },
    { code: `${FEATURE_CODES.hide_number} + number`, what: 'Call an outside number without showing yours, for that call only', available: true, group: 'other' },
    { code: FEATURE_CODES.directory, what: 'Company directory', available: true, group: 'other' },
  ];
}
