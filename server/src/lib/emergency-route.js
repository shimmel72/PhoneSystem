/**
 * Whether a 911 call has a road off the switch, as the switch itself answers.
 *
 * The 911 and 933 entries of the dialplan dial endpoints by name, and nothing
 * ever asked the switch whether it had them. On the first production server
 * it did not: the endpoint those entries named was defined only in a file an
 * operator was meant to copy in by hand, the deployment guide never mentioned
 * it, and every 911 call ended at once with "Not Found" while the portal
 * recorded the on-site notice as sent. Ordinary calls worked throughout, so
 * nothing looked wrong.
 *
 * So the question is asked, in the two places an operator already reads --
 * the doctor, and the sync that update.sh runs -- and it is decided here so
 * both give the same answer. Nothing in this file touches the database or the
 * switch: it is handed what the switch printed and which endpoints each
 * account's 911 entry dials (emergencyRouteAccounts in services/asterisk.js,
 * the same function the entry is written from), and says what that amounts
 * to.
 */

/** The endpoint a 911 call is offered to first, when an operator has installed one. */
export const EMERGENCY_ENDPOINT = 'telnyx-emergency';

/**
 * The endpoint a registered phone's 911 or 933 call is placed through: the
 * account's own trunk's carrier connection, as a second endpoint that sends
 * the caller id in From only (see renderTrunks in services/asterisk.js). One
 * name, worked out here, so the file that defines it, the dialplan that dials
 * it and the checks that ask the switch for it cannot come to disagree.
 */
export const companionOf = (trunk) => `${trunk}-e911`;

/** Whether an endpoint name is one of those. */
export const isCompanion = (name) => /^trunk-\d+-e911$/.test(String(name ?? ''));

/** The stand-in credentials deploy/asterisk/pjsip-emergency.conf ships with. */
const PLACEHOLDER = /YOUR_TELNYX_SIP_(?:USER|PASSWORD)/;

/** The headline of every finding that means an emergency call fails. Looked for by name in the tests. */
export const WILL_NOT_CONNECT = '911 CALLS FROM THIS SYSTEM WILL NOT CONNECT';

/**
 * What `pjsip list endpoints` (or `pjsip show endpoints`) printed, as a map
 * from endpoint name to its state.
 *
 * `answered` is false when the text is not that listing at all -- no switch
 * on this host, one that is stopped ("Unable to connect to remote asterisk"),
 * or one running without res_pjsip ("No such command"). That is a third
 * answer, and it must never be read as "the endpoint is missing": a check
 * that cries 911 every time Asterisk restarts is one that gets ignored.
 *
 * A row reads ` Endpoint:  trunk-4    Not in use    0 of inf`; a phone's has
 * its caller id after a slash, and the legend above the rule has the same
 * shape with `<Endpoint/CID...>` for a name. `reachable` is false for the two
 * states that mean a call placed now creates no channel: with qualify on,
 * Asterisk filters out a contact that is not answering, and a Dial() at the
 * endpoint then fails on the switch without an INVITE ever being sent.
 */
export function readEndpoints(text) {
  const said = String(text ?? '');
  const endpoints = new Map();
  if (!said.trim() || /No such command|Unable to connect/i.test(said)) return { answered: false, endpoints };
  if (!/Endpoint:\s+<Endpoint|No objects found/i.test(said)) return { answered: false, endpoints };
  for (const line of said.split('\n')) {
    const row = /^\s*Endpoint:\s+(\S+)\s+(.*?)\s+\d+ of /.exec(line);
    if (!row || row[1].startsWith('<')) continue;
    const state = row[2].trim();
    endpoints.set(row[1].split('/')[0], { state, reachable: !/^(?:Unavailable|Invalid)$/i.test(state) });
  }
  return { answered: true, endpoints };
}

/**
 * Whether `pjsip show endpoint telnyx-emergency` shows the endpoint running
 * on the credentials the shipped file has in place of real ones. The listing
 * prints each auth section as `OutAuth:  <section>/<username>`.
 */
export const hasPlaceholderCredentials = (detail) => PLACEHOLDER.test(String(detail ?? ''));

const phonesOf = (a) => `${a.phones} phone${a.phones === 1 ? '' : 's'}`;

/** Why one endpoint cannot carry a call, in a clause. Empty when it can. */
function trouble(name, { endpoints, placeholder, settling }) {
  const dedicated = name === EMERGENCY_ENDPOINT;
  const found = endpoints.get(name);
  if (!found) return `${name} is not on the switch`;
  if (dedicated && placeholder) return `${name} is installed with placeholder credentials the carrier refuses`;
  if (!found.reachable && !settling) return `${name} is on the switch and the carrier is not answering it (${found.state})`;
  return '';
}

/**
 * What the switch's answer means for every account that has a phone.
 *
 * `accounts` is one entry per account with a phone in service: its name, how
 * many phones, and `routes` -- the endpoints its 911 entry dials, in the
 * order it dials them. `listing` is what `pjsip list endpoints` printed and
 * `detail` what `pjsip show endpoint telnyx-emergency` did. `settling` is for
 * a caller that has just reloaded the SIP stack: a carrier that has not yet
 * had time to answer its first qualify is not reported as unreachable.
 *
 * Returns `level` and the words for it:
 *
 *   unknown  the switch did not answer; nothing is claimed either way
 *   bad      at least one account's 911 call has no usable road, or the
 *            dedicated endpoint is running on the shipped placeholders
 *   warn     every account has a road, and something on the way is wrong
 *   ok       every account has a road on the switch
 *
 * "Has a road" is all the switch can say. Whether the carrier accepts the
 * call, and with which address, is only ever shown by dialling 933 -- which
 * every wording here ends by saying.
 */
export function emergencyRouteVerdict(accounts, { listing = '', detail = '', settling = false } = {}) {
  const prove =
    'Then dial 933 from a phone on each account: the carrier must read back the callback number and ' +
    'the right address AND say emergency routing is active.';
  const { answered, endpoints } = readEndpoints(listing);
  if (!answered) {
    return {
      level: 'unknown',
      headline: 'the switch did not answer, so whether 911 has a road to the carrier could not be checked',
      detail: '',
      fix: 'Start Asterisk (sudo systemctl start asterisk), then run this again.',
      without: [],
    };
  }

  const dedicated = endpoints.get(EMERGENCY_ENDPOINT) ?? null;
  const placeholder = Boolean(dedicated) && hasPlaceholderCredentials(detail);
  const seen = { endpoints, placeholder, settling };
  const usable = (name) => !trouble(name, seen);

  const list = Array.isArray(accounts) ? accounts : [];
  const without = [];
  // Accounts that have a road, but not the endpoint a registered phone's call
  // is meant to take (companionOf). Their registered phones are sent by the
  // trunk itself, in the form the carrier refused on the first production
  // server -- so the call still goes, and at worst arrives as an unregistered
  // caller with no address. A warning, not a failure: nothing is lost that
  // the account had before the companion existed.
  const degraded = [];
  let byTrunk = 0;
  let byDedicated = 0;
  for (const a of list) {
    const routes = Array.isArray(a?.routes) ? a.routes : [];
    const first = routes.find(usable);
    if (first === EMERGENCY_ENDPOINT) byDedicated++;
    else if (first) byTrunk++;
    else {
      const tried = routes.map((r) => trouble(r, seen));
      if (!routes.some((r) => r !== EMERGENCY_ENDPOINT)) tried.push('the account has no carrier trunk of its own');
      without.push({ id: a.id, name: a.name, phones: a.phones, why: tried.join('; ') });
    }
    const companion = routes.find(isCompanion);
    if (first && companion && !usable(companion)) {
      const trunk = routes.find((r) => r !== EMERGENCY_ENDPOINT && !isCompanion(r)) ?? 'its trunk';
      degraded.push({ id: a.id, name: a.name, phones: a.phones, companion, trunk, why: trouble(companion, seen) });
    }
  }

  const removePlaceholder =
    `${EMERGENCY_ENDPOINT} is installed from deploy/asterisk/pjsip-emergency.conf with its placeholder username ` +
    'still in it. Every 911 call is offered to the carrier with that username first and refused, and the ' +
    "file's identify section can take the carrier's inbound calls away from the trunk they belong to";
  const removeFix =
    'Take the "#include pjsip-emergency.conf" line out of /etc/asterisk/pjsip.conf (911 leaves by each ' +
    "account's own carrier trunk and does not need the file), then: sudo asterisk -rx \"module reload res_pjsip.so\".";

  if (without.length) {
    return {
      level: 'bad',
      headline:
        `${WILL_NOT_CONNECT} for ${without.length} of ${list.length} account(s) with a phone in service: ` +
        without.map((a) => `${a.name} (${phonesOf(a)}) -- ${a.why}`).join(' | '),
      detail: placeholder ? removePlaceholder : '',
      fix:
        "A 911 call leaves by the account's own carrier trunk -- the one its ordinary outside calls use. " +
        'For each account named: open Trunks in the portal and give it a trunk (or enable the one it has), ' +
        'check the trunk registers, then: sudo systemctl start phonesystem-sync. ' +
        `${placeholder ? `${removeFix} ` : ''}${prove} ` +
        'See "Emergency calls: the road to the carrier" in docs/deploy-centos10.md.',
      without,
    };
  }

  if (placeholder) {
    return {
      level: 'bad',
      headline: `911 IS OFFERED TO THE CARRIER WITH PLACEHOLDER CREDENTIALS FIRST: ${removePlaceholder}`,
      detail: `Every account still has its own trunk to fall back on (${byTrunk} account(s)), so the call is delayed, not lost`,
      fix: `${removeFix} ${prove}`,
      without,
    };
  }

  if (!list.length) {
    return { level: 'ok', headline: 'no account has a phone in service, so there is no 911 call to carry yet', detail: '', fix: '', without };
  }

  const roads = [
    byTrunk ? `${byTrunk} by its own carrier trunk` : '',
    byDedicated ? `${byDedicated} by ${EMERGENCY_ENDPOINT}` : '',
  ].filter(Boolean).join(', ');
  const unproven =
    'This shows that the road exists on the switch, not that the carrier accepts the call: only a 933 ' +
    'call that reads back the right address and says emergency routing is active proves that';

  if (degraded.length) {
    return {
      level: 'warn',
      headline:
        `REGISTERED PHONES ARE SENT TO THE CARRIER IN THE FORM IT REFUSED on ${degraded.length} of ${list.length} ` +
        'account(s) with a phone in service: ' +
        degraded
          .map((a) => `${a.name} (${phonesOf(a)}) -- ${a.why}, so its registered phones' 911 calls go by ${a.trunk} as before`)
          .join(' | '),
      detail:
        'Those calls still have a road: if the carrier refuses one as registered, the switch offers it again as an ' +
        `unregistered caller, with no address. ${unproven}`,
      fix:
        'sudo systemctl start phonesystem-sync, then: ' +
        degraded.map((a) => `sudo asterisk -rx "pjsip show endpoint ${a.companion}"`).join('; ') +
        '. If it is still not there, the reason it did not load is in /var/log/asterisk/messages ' +
        `(look for its name). ${prove} ` +
        'See "Emergency calls: the road to the carrier" in docs/deploy-centos10.md.',
      without,
    };
  }

  if (dedicated && !dedicated.reachable && !settling) {
    return {
      level: 'warn',
      headline:
        `${EMERGENCY_ENDPOINT} is installed and the carrier is not answering it (${dedicated.state}), so 911 calls ` +
        `skip it and leave by each account's own trunk (${roads})`,
      detail: unproven,
      fix:
        `Either repair it (sudo asterisk -rx "pjsip show endpoint ${EMERGENCY_ENDPOINT}" shows its contact) or ` +
        `remove it: 911 does not need it. ${prove}`,
      without,
    };
  }

  return {
    level: 'ok',
    headline:
      `every account with a phone in service has a road to the carrier for 911 on the switch: ${roads}` +
      (dedicated ? '' : ` (${EMERGENCY_ENDPOINT} is not installed, and does not need to be)`),
    detail: unproven,
    fix: '',
    without,
  };
}
