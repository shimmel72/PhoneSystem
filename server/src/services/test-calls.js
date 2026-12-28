import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { db } from '../db/index.js';
import { inert, whileGenerating } from '../lib/config-safe.js';
import { LOOPBACK } from '../lib/own-addresses.js';
import { platformSetting } from '../lib/platform-settings.js';
import { secretKey } from '../lib/secrets.js';
import { outboundTrunkFor, trunkId } from './asterisk.js';
import { defaultDeckFor, rateCall } from './rating.js';
import { dnoNumbers } from './trust.js';

/**
 * The platform's own test calls: what the switch is told about them, and what
 * the operator has chosen.
 *
 *   inside    every quarter of an hour the watchdog calls an echo on the
 *             switch and listens for its own sound. It never leaves the
 *             machine and costs nothing. On unless it is turned off.
 *   outside   the same, out by the carrier and back in on a number the
 *             platform has. Off until somebody picks the number and has been
 *             shown the price, and stopped by a failure until somebody presses
 *             Try again (scripts/lib/test-calls.mjs).
 *   remote    a second account for a script on another machine, which can
 *             reach the echo and nothing else. Off until its address is given.
 *
 * What a test phone of this kind can dial is two extensions: 1 is the echo and
 * 2 is the outside call. Where 2 goes is written into the dialplan, so nothing
 * that signs in as it can ring anywhere else -- 911 included, which is not
 * there on purpose: nobody stands at this phone. The number is picked from the
 * platform's own and never typed.
 *
 * The outside call has to come back to the echo and not to the business whose
 * number it is. That number's own lines start with one more while this is on:
 * a call is sent to the echo only when a test call is out at that moment, and
 * it shows that same call's caller ID. Any other call is untouched, and with
 * the outside test off the line is not there. A carrier that changes the
 * caller ID therefore delivers the test to the business.
 */

export const PROBE = 'portal-probe';
export const REMOTE = 'portal-probe-remote';
/** The most outside calls in a day, whoever asks. The switch counts them too. */
export const OUTSIDE_CAP = 4;
/** One of the four is kept for trying again before anybody is woken. */
export const OUTSIDE_MOST = 3;

/** One address, plainly written. A zone ("%eth0") is a name on somebody's machine and nothing to compare with. */
export const isAddress = (a) => net.isIP(a) > 0 && !a.includes('%');

const TOLL_FREE = /^\+18(?:00|88|77|66|55|44|33)/;
const ORDINARY = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

/** The numbers an outside test could ring: active, ordinary, on an account whose calls go out. */
export function outsideNumbers() {
  const listed = new Set(dnoNumbers());
  return db.prepare(`
    SELECT d.id, d.e164, d.label, d.tenant_id, t.name AS tenant_name
      FROM dids d JOIN tenants t ON t.id = d.tenant_id
     WHERE d.status = 'active' AND t.status = 'active' AND t.calling_restricted = 0
       AND t.toll_blocked_at IS NULL AND t.spend_blocked_at IS NULL
     ORDER BY t.name, d.e164`).all()
    .filter((d) => ORDINARY.test(d.e164) && !TOLL_FREE.test(d.e164) && !listed.has(d.e164) && outboundTrunkFor(d.tenant_id));
}

/** What one outside test costs the platform, in cents, or null where the rate deck has no price for the number. */
export function outsideCost(did) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(did.tenant_id);
  const deck = tenant && defaultDeckFor(tenant);
  if (!deck) return null;
  // The call is over in seconds; what is billed is the shortest call there is.
  const { rateId, costCents } = rateCall({ deckId: deck.id, dialed: did.e164, billsec: 15 });
  return rateId ? costCents : null;
}

/** As saved. What can no longer be used -- a number given up, an account closed -- says so in `outside.why`. */
export function testCallSettings() {
  const didId = Number(platformSetting('probe_outside_did')) || null;
  const usable = didId ? outsideNumbers() : [];
  const did = usable.find((d) => d.id === didId) ?? null;
  return {
    inside: platformSetting('probe_inside') !== 'off',
    outside: {
      did_id: didId,
      did,
      // From another of the account's numbers where it has one: some carriers
      // will not take a call from a number to itself.
      from: did && (usable.find((d) => d.tenant_id === did.tenant_id && d.id !== did.id) ?? did).e164,
      per_day: Math.min(OUTSIDE_MOST, Math.max(1, Number(platformSetting('probe_outside_per_day')) || 1)),
      // When somebody last asked for one, in milliseconds: picking the number, or Try again.
      asked: Number(platformSetting('probe_outside_asked')) || 0,
      why: didId && !did ? 'The number that was picked can no longer be used: it is not active, or its account’s calls do not go out. No outside call is being made.' : '',
    },
    remote: { addresses: platformSetting('probe_remote_from').split(',').filter(isAddress) },
  };
}

/** The longest an outside test can last, on either side of the carrier. */
export const OUTSIDE_SECONDS = 45;

/**
 * Every number the outside test has ever rung, for whoever reads the carrier's
 * records of a month in which it was changed or turned off.
 */
export const numbersTested = () =>
  db.prepare(
    `SELECT id, e164, tenant_id FROM dids WHERE id = ?
        OR id IN (SELECT json_extract(detail, '$.outside.did_id') FROM audit_log WHERE action = 'test_calls.changed' AND json_valid(detail))`,
  ).all(Number(platformSetting('probe_outside_did')) || 0);

/**
 * The password of either account. Worked out from the server's own key and
 * not stored: there is nothing to steal, back up or change when the key is
 * changed. The word saved with it is new each time the other machine is set
 * up, which is what makes an old password stop working.
 */
export const probePassword = (name) =>
  crypto.createHmac('sha256', secretKey()).update(`${name}:${name === REMOTE ? platformSetting('probe_remote_word') : ''}`).digest('hex').slice(0, 40);

/**
 * The addresses the switch listens at by name. A test made on this machine
 * comes from the one it is sent to. Read from the switch's own files, which
 * change less than a list of this machine's network cards.
 */
function boundAddresses(etc = process.env.ASTERISK_ETC || '/etc/asterisk') {
  const found = new Set(['127.0.0.1', '::1']);
  for (const dir of [etc, path.join(etc, 'pjsip.d')]) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => /^pjsip.*\.conf$/.test(n) || dir !== etc);
    } catch { /* not this machine's */ }
    for (const name of names) {
      let text = '';
      try {
        text = fs.readFileSync(path.join(dir, name), 'utf8');
      } catch { /* not readable from here */ }
      for (const [, bind] of text.matchAll(/^\s*bind\s*=\s*([^\s;]+)/gm)) {
        const host = net.isIP(bind) ? bind : bind.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
        if (net.isIP(host) && !LOOPBACK.test(host) && host !== '0.0.0.0' && host !== '::') found.add(host);
      }
    }
  }
  return [...found].sort();
}

const account = (name, from) => [
  `[${name}]`,
  'type=endpoint',
  `context=${name}`,
  'disallow=all',
  'allow=ulaw,alaw',
  'identify_by=username,auth_username',
  `auth=${name}`,
  'direct_media=no',
  'force_rport=yes',
  'rewrite_contact=yes',
  'rtp_symmetric=yes',
  'timers=no',
  'deny=0.0.0.0/0',
  'deny=::/0',
  ...from.map((a) => `permit=${a}/${a.includes(':') ? 128 : 32}`),
  '',
  `[${name}]`,
  'type=auth',
  'auth_type=userpass',
  `username=${name}`,
  `password=${probePassword(name)}`,
  '',
];

/** The accounts the test calls are made from, or nothing when every kind is off. */
export const renderProbePjsip = whileGenerating(() => {
  const { inside, outside, remote } = testCallSettings();
  const L = [];
  // No aor on either: they only ever call, and are not phones to be counted.
  if (inside || outside.did) L.push(...account(PROBE, boundAddresses()));
  if (remote.addresses.length) L.push(...account(REMOTE, remote.addresses));
  if (!L.length) return '';
  return ['; ---- the platform\'s own test calls -- generated by the Skyway portal, do not edit by hand', `; ${new Date().toISOString()}`, '', ...L].join('\n');
});

/** No record of it: it is nobody's call, and would be on an account's history and bill. */
const UNRECORDED = 'Set(CDR_PROP(disable)=1)';

const echo = (name) => [
  `[${name}]`,
  `exten => 1,1,${UNRECORDED}`,
  ' same => n,Set(GROUP(portalprobe)=echo)',
  ' same => n,GotoIf($[${GROUP_COUNT(echo@portalprobe)} > 3]?busy)',
  ' same => n,Set(TIMEOUT(absolute)=20)',
  ' same => n,Answer()',
  ' same => n,Echo()',
  ' same => n,Hangup()',
  ' same => n(busy),Hangup(17)',
  '',
];

const digitsOf = (e164) => e164.replace(/\D/g, '');
/** As the rest of the outbound dialplan sends it. */
const sent = (e164) => ((process.env.OUTBOUND_DIAL_FORMAT || 'e164').trim().toLowerCase() === 'raw' ? digitsOf(e164) : e164);

/** Where the test calls go. The comments are read by the watchdog (scripts/lib/test-calls.mjs). */
export const renderProbeDialplan = whileGenerating(() => {
  const { inside, outside, remote } = testCallSettings();
  if (!inside && !outside.did && !remote.addresses.length) return '';
  const L = [
    '; ---- the platform\'s own test calls -- generated by the Skyway portal, do not edit by hand',
    `; ${new Date().toISOString()}`,
    `; inside: ${inside ? 'on' : 'off'}`,
    `; outside: ${outside.did ? `${outside.per_day} a day to ${outside.did.e164}` : 'off'}`,
    ...(outside.did && outside.asked ? [`; outside asked: ${outside.asked}`] : []),
    '',
  ];
  if (inside || outside.did) L.push(...echo(PROBE));
  if (outside.did) {
    const trunk = trunkId(outboundTrunkFor(outside.did.tenant_id));
    L.push(
      `exten => 2,1,${UNRECORDED}`,
      // Counted here as well as by the watchdog, so that four a day is four a
      // day whatever goes wrong with what is asking.
      ' same => n,Set(TODAY=${STRFTIME(${EPOCH},UTC,%Y%m%d)})',
      ` same => n,Set(KEPT=\${DB(${PROBE}/outside)})`,
      ' same => n,Set(MADE=${IF($["${CUT(KEPT,-,1)}" = "${TODAY}"]?${CUT(KEPT,-,2)}:0)})',
      ` same => n,GotoIf($[0\${MADE} >= ${OUTSIDE_CAP}]?enough)`,
      ` same => n,Set(DB(${PROBE}/outside)=\${TODAY}-$[0\${MADE} + 1])`,
      ' same => n,Set(GROUP(portalprobe)=out)',
      ` same => n,Set(TIMEOUT(absolute)=${OUTSIDE_SECONDS})`,
      ` same => n,Set(CALLERID(num)=${outside.from})`,
      ' same => n,Set(CALLERID(name)=)',
      ` same => n,Dial(PJSIP/${sent(outside.did.e164)}@${trunk},20)`,
      ' same => n,Hangup(${HANGUPCAUSE})',
      ' same => n(enough),Hangup(21)',
      '',
      `[${PROBE}-back]  ; that call, come back in by the carrier`,
      `exten => s,1,${UNRECORDED}`,
      ' same => n,Set(CHANNEL(accountcode)=)',
      ' same => n,Set(TIMEOUT(absolute)=20)',
      ' same => n,Answer()',
      ' same => n,Echo()',
      ' same => n,Hangup()',
      '',
    );
  }
  if (remote.addresses.length) L.push(...echo(REMOTE));
  return L.join('\n');
});

/**
 * The line that sends the outside test to the echo, for the one number it
 * rings; nothing for any other, or while it is off. `settings` is asked for
 * once for a whole account.
 */
export function comesBack(did, settings) {
  const { did: tested, from } = settings.outside;
  if (tested?.id !== did.id) return [];
  return [` same => n,GotoIf($[\${GROUP_COUNT(out@portalprobe)} > 0 & "\${FILTER(0-9,\${CALLERID(num)}):-10}" = "${inert(digitsOf(from).slice(-10))}"]?${PROBE}-back,s,1)`];
}
