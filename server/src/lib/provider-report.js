import { driverKind } from '../services/asterisk.js';

/**
 * Which carrier features this server really performs, and which it only
 * pretends to.
 *
 * Every carrier integration has a simulated driver, and it is the default, so
 * the demo runs with no credentials at all. On a laptop that is the point. On
 * a server carrying real customers it is the quietest failure the platform
 * has: a simulated E911 registration registers nothing and shows the address
 * as registered, a simulated number order invents a number nobody can dial,
 * and every screen involved reports success. The only place that said which
 * drivers were live was /api/health asked from the server itself.
 *
 * So there is one answer to "what is simulated here", and everything that
 * says it -- the lines at start-up, the banner platform staff see, the doctor
 * -- reads it from here rather than working it out again.
 *
 * ---------------------------------------------------------------------------
 * These rules are copies, and a test holds them to the originals
 * ---------------------------------------------------------------------------
 *
 * Each service picks its own driver, in its own factory, and they do not all
 * pick the same way: most mean simulated unless the setting says `telnyx`,
 * texting means Telnyx when the setting is absent and a key is present,
 * trunks follow the number provider when they have no setting of their own,
 * porting still honours its old variable name, and transcription and texting
 * have an `off` the others lack. Each rule below is written beside the name
 * of the factory it copies, and test/provider-report.test.js starts the real
 * factories under a spread of environments and fails if this file and they
 * ever disagree. A report that said "live" about a driver that was simulated
 * would be worse than no report.
 */

/**
 * True when this is meant to be a real deployment rather than somebody's
 * laptop.
 *
 * Takes the environment rather than reading process.env itself: preflight()
 * is given one, and a helper that ignored it would report a production flag
 * that disagreed with the checks printed beside it.
 */
export const isProduction = (env = process.env) =>
  env.NODE_ENV === 'production' || env.DEMO_MODE === 'false';

/**
 * Whether this process was started by the test runner, or by a test.
 *
 * `node --test` sets NODE_TEST_CONTEXT in every file it runs, and a server a
 * test starts inherits it. Dozens of suites start a server with
 * DEMO_MODE=false and the default simulated drivers -- which is correct for
 * them, and is exactly the combination this file exists to complain about.
 * Nothing on a real host sets it.
 */
const underTestRunner = (env) => Boolean(env.NODE_TEST_CONTEXT);

/**
 * A setting as somebody typed it, short enough to print. Not trimmed: most of
 * the factories do not trim either, so a stray space is the difference
 * between live and simulated, and it should be visible between the quotes.
 */
const typed = (value) => String(value ?? '').slice(0, 40);

/** The first of these settings that has anything in it. */
const firstSet = (env, ...names) => names.find((name) => env[name]) ?? '';

/**
 * A setting's value, or the simulated default when it is absent or blank --
 * which is how every factory below reads its own. Always a string: this is
 * read at start-up, and nothing here may be the reason a server did not
 * start.
 */
const orSimulated = (env, name) => String(env[name] || 'simulated');

/**
 * The providers that are simulated unless their setting says `telnyx`, which
 * is most of them. Anything else typed there -- a misspelling, another
 * carrier's name -- gets the simulated driver too, and that is said, because
 * it is the case where the file looks configured and is not.
 */
function telnyxOrSimulated(env, ...names) {
  const from = firstSet(env, ...names);
  const kind = orSimulated(env, from).toLowerCase();
  return { from, value: typed(env[from]), driver: kind === 'telnyx' ? 'telnyx' : 'simulated' };
}

/**
 * What each provider is set to and what that makes it. E911 first: it is the
 * one where being simulated can cost somebody more than money, and everything
 * that lists these lists them in this order.
 *
 * `meaning` is what simulated means for a customer, in one sentence. `fix` is
 * what to put in server/.env. Both are written to be read by the operator at
 * the moment they find out, not by somebody who knows the code.
 *
 * `afterwards` is what changing the setting does not do. Whatever was saved
 * while a provider was simulated stays as the stand-in left it -- shown as
 * registered, ordered or complete, and never sent -- and going live sends
 * none of it. Advice that stopped at "set this and restart" would be followed
 * to the letter and leave every existing 911 address where it was, with
 * nothing simulated left to warn about.
 *
 * `keyNeeded` says what a missing TELNYX_API_KEY does once the provider is
 * live: `refuses` for the four preflight will not start without one, `needed`
 * for the rest, which start and then fail at the carrier.
 */
const PROVIDERS = [
  {
    key: 'e911',
    name: 'E911',
    setting: 'E911_PROVIDER',
    serious: true,
    // emergencyProvider() in services/telnyx.js.
    resolve: (env) => telnyxOrSimulated(env, 'E911_PROVIDER'),
    meaning:
      '911 addresses are not registered with the carrier, so a 911 call would arrive with no ' +
      'location -- while the portal shows each address as registered.',
    fix: 'Set E911_PROVIDER=telnyx in server/.env and restart the portal.',
    afterwards:
      'Then register every 911 address again -- Emergency (E911), each phone, "Save & register with ' +
      'carrier". An address saved while E911 was simulated was never sent to the carrier, and ' +
      'changing this setting does not send it.',
    keyNeeded: 'refuses',
  },
  {
    key: 'numbers',
    name: 'Phone numbers',
    setting: 'NUMBER_PROVIDER',
    // numberProvider() in services/number-provider.js.
    resolve: (env) => telnyxOrSimulated(env, 'NUMBER_PROVIDER'),
    meaning:
      'A number ordered in the portal is invented (555-01xx) and nobody can call it, and numbers ' +
      'bought at the carrier never appear here.',
    fix: 'Set NUMBER_PROVIDER=telnyx in server/.env and restart the portal.',
    afterwards:
      'A number ordered while this was simulated is still an invented one afterwards: changing the ' +
      'setting does not replace it.',
    keyNeeded: 'refuses',
  },
  {
    key: 'switch',
    name: 'The phone switch',
    setting: 'ASTERISK_DRIVER',
    // asterisk() in services/asterisk.js, through the same driverKind() it uses.
    resolve: (env) => ({
      from: env.ASTERISK_DRIVER ? 'ASTERISK_DRIVER' : '',
      value: typed(env.ASTERISK_DRIVER),
      driver: driverKind(env) === 'ami' ? 'ami' : 'simulated',
    }),
    meaning:
      'This is a simulated switch: the portal is not connected to Asterisk, so the live calls and ' +
      'registrations it shows are invented and nothing it asks of the switch happens.',
    fix: 'Set ASTERISK_DRIVER=ami, with AMI_HOST, AMI_USER and AMI_PASSWORD, in server/.env and restart the portal.',
  },
  {
    key: 'trunks',
    name: 'SIP trunks',
    setting: 'TRUNK_PROVIDER',
    // trunkProvider() in services/trunk-provider.js. It follows the number
    // provider when it has no setting of its own, and trims where the others
    // do not.
    resolve: (env) => {
      const from = firstSet(env, 'TRUNK_PROVIDER', 'NUMBER_PROVIDER');
      const kind = orSimulated(env, from).trim().toLowerCase();
      return {
        from,
        value: typed(env[from]),
        driver: kind === 'telnyx' ? 'telnyx' : 'simulated',
        unset: 'TRUNK_PROVIDER is unset and so is NUMBER_PROVIDER, which it follows, and that means simulated',
      };
    },
    meaning:
      'The carrier connection the portal makes for a new account is invented and will not carry ' +
      'a call. Trunks whose credentials were entered by hand are not affected.',
    fix: 'Set TRUNK_PROVIDER=telnyx in server/.env (left out, it follows NUMBER_PROVIDER) and restart the portal.',
    keyNeeded: 'needed',
  },
  {
    key: 'sms',
    name: 'Text messages',
    setting: 'SMS_PROVIDER',
    // smsProvider() in services/sms-provider.js. Absent means Telnyx wherever
    // there is a key; anything typed that is neither driver means no texting.
    resolve: (env) => {
      const set = String(env.SMS_PROVIDER ?? '').trim().toLowerCase();
      const kind = set || (env.TELNYX_API_KEY ? 'telnyx' : 'simulated');
      return {
        from: set ? 'SMS_PROVIDER' : '',
        value: typed(env.SMS_PROVIDER),
        driver: kind === 'simulated' || kind === 'telnyx' ? kind : 'off',
        // Unset is the one case that depends on something else in the file.
        unset: env.TELNYX_API_KEY
          ? 'SMS_PROVIDER is unset, which means Telnyx wherever TELNYX_API_KEY is set'
          : 'SMS_PROVIDER is unset and so is TELNYX_API_KEY, which leaves texting simulated',
      };
    },
    meaning:
      'Every text is written to the server log and none is sent, so voicemail notifications and ' +
      'sign-in codes never arrive.',
    fix:
      'Set SMS_PROVIDER=telnyx in server/.env -- or SMS_PROVIDER=off if this platform deliberately ' +
      'does not text -- and restart the portal.',
    keyNeeded: 'needed',
  },
  {
    key: 'porting',
    name: 'Number porting',
    setting: 'PORTING_PROVIDER',
    // porting() in services/porting.js. PORTING_DRIVER is the older name.
    resolve: (env) => telnyxOrSimulated(env, 'PORTING_PROVIDER', 'PORTING_DRIVER'),
    meaning:
      'A port request is never sent to the carrier: it moves through its stages on a clock and ' +
      'is marked complete, and the number never moves.',
    fix: 'Set PORTING_PROVIDER=telnyx in server/.env and restart the portal.',
    afterwards:
      'A port filed while this was simulated was never sent, whatever stage it shows: changing the ' +
      'setting does not send it.',
    keyNeeded: 'refuses',
  },
  {
    key: 'cnam',
    name: 'Caller name (CNAM)',
    setting: 'CNAM_PROVIDER',
    // cnamProvider() in services/cnam-provider.js.
    resolve: (env) => telnyxOrSimulated(env, 'CNAM_PROVIDER'),
    meaning:
      'A caller-name listing is never submitted: the portal shows it as registered, and the ' +
      'people a customer calls see whatever they saw before.',
    fix: 'Set CNAM_PROVIDER=telnyx in server/.env and restart the portal.',
    afterwards:
      'A listing saved while this was simulated was never submitted: changing the setting does not ' +
      'submit it.',
    keyNeeded: 'refuses',
  },
  {
    key: 'fax',
    name: 'Outbound fax',
    setting: 'FAX_PROVIDER',
    // faxProvider() in services/fax-provider.js.
    resolve: (env) => telnyxOrSimulated(env, 'FAX_PROVIDER'),
    meaning:
      'A fax sent from the portal is never dialled: it is marked delivered or failed after a ' +
      'short wait, and nothing reaches the other machine.',
    fix: 'Set FAX_PROVIDER=telnyx, with TELNYX_FAX_CONNECTION_ID, in server/.env and restart the portal.',
    keyNeeded: 'needed',
  },
  {
    key: 'transcription',
    name: 'Voicemail transcription',
    setting: 'TRANSCRIPTION_PROVIDER',
    // transcriptionProvider() in services/transcription.js. A preset needs
    // nothing else; any other name needs TRANSCRIPTION_URL, and without one
    // it is not simulated but switched off.
    resolve: (env) => {
      const kind = orSimulated(env, 'TRANSCRIPTION_PROVIDER').toLowerCase();
      const reachable = ['telnyx', 'openai', 'groq'].includes(kind) || Boolean(env.TRANSCRIPTION_URL);
      return {
        from: env.TRANSCRIPTION_PROVIDER ? 'TRANSCRIPTION_PROVIDER' : '',
        value: typed(env.TRANSCRIPTION_PROVIDER),
        driver:
          kind === 'simulated' ? 'simulated' : kind === 'off' || kind === 'none' || !reachable ? 'off' : kind,
      };
    },
    meaning:
      'Voicemail transcripts are invented text, not what the caller said -- on the screen and in ' +
      'the notification email.',
    fix:
      'Set TRANSCRIPTION_PROVIDER in server/.env to telnyx, openai or groq with its API key (or ' +
      'custom with TRANSCRIPTION_URL), or to off so no transcript is offered, and restart the portal.',
  },
];

const KEY_FIRST = {
  refuses:
    'Set TELNYX_API_KEY at the same time: it is unset, and with this provider live and no key the ' +
    'portal refuses to start.',
  needed:
    'Set TELNYX_API_KEY at the same time: it is unset, and without it the carrier refuses everything ' +
    'this sends.',
};

/** How a provider came to be what it is, as the start of a sentence. */
function because(provider, { from, value, driver, unset }) {
  if (!from) return unset ?? `${provider.setting} is unset, and unset means simulated`;
  const said =
    from === provider.setting
      ? `${from} is "${value}"`
      : provider.key === 'trunks'
        ? `TRUNK_PROVIDER is unset and follows ${from} ("${value}")`
        : `${from} (the older name for ${provider.setting}) is "${value}"`;
  // Simulated without having asked for it: a misspelling, or a name this
  // portal has no driver for. The file reads as configured and is not.
  // Trimmed for the comparison only: "simulated " with a stray space was
  // still somebody asking for the simulated driver, and the quotes show the
  // space.
  if (driver === 'simulated' && value.trim().toLowerCase() !== 'simulated' && provider.key !== 'switch') {
    return `${said}, which is not a driver this portal has, so the simulated one runs instead`;
  }
  if (provider.key === 'switch' && driver === 'simulated') return `${said}, and only "ami" is a real switch`;
  return said;
}

/**
 * The report.
 *
 * `providers` is every provider and its state -- `live`, `simulated`, or
 * `off` for the two that can be deliberately switched off. That part is the
 * same on a laptop and on a real host.
 *
 * `simulated` is the subset that is a fault *here*: empty unless this is a
 * production server (the existing isProduction() rule), not the demo, and not
 * something a test started. `applies` says which of those it was, so a caller
 * can tell "nothing is simulated" from "simulated, and that is fine here".
 *
 * Reads nothing but the environment it is handed, and nothing a server's .env
 * can say makes it throw: every value there is a string, and any string is
 * described rather than judged. It does not decide whether to start, and
 * preflight guards its call all the same.
 */
export function providerReport(env = process.env) {
  const production = isProduction(env);
  const demo = env.DEMO_MODE === 'true';
  const applies = production && !demo && !underTestRunner(env);
  const keyed = Boolean(env.TELNYX_API_KEY);

  const providers = PROVIDERS.map((provider) => {
    const resolved = provider.resolve(env);
    const state =
      resolved.driver === 'simulated' ? 'simulated' : resolved.driver === 'off' ? 'off' : 'live';
    return {
      key: provider.key,
      name: provider.name,
      setting: provider.setting,
      // What the line in server/.env says, and which line it was. Empty when
      // nothing set it and the default applied.
      value: resolved.value,
      from: resolved.from,
      driver: resolved.driver,
      state,
      serious: Boolean(provider.serious),
      because: because(provider, resolved),
      meaning: provider.meaning,
      // A live carrier provider with no key is the one configuration
      // preflight refuses to start on. Advice that led somebody straight into
      // it would turn a warning into an outage, so the key is named wherever
      // it is missing.
      fix: provider.fix + (provider.keyNeeded && !keyed ? ` ${KEY_FIRST[provider.keyNeeded]}` : ''),
      // What is still to do once the setting is changed. Empty for most.
      afterwards: provider.afterwards ?? '',
    };
  });

  return {
    production,
    demo,
    applies,
    providers,
    simulated: applies ? providers.filter((p) => p.state === 'simulated') : [],
  };
}

/**
 * The line the log gets at start-up for one simulated provider. E911's is
 * marked, because it is the one somebody has to act on today.
 */
export const warningLine = (p) =>
  (p.serious
    ? `SERIOUS -- ${p.name} is SIMULATED on a production server: ${p.because}. ${p.meaning} ${p.fix}`
    : `${p.name} is simulated on a production server: ${p.because}. ${p.meaning} ${p.fix}`) +
  (p.afterwards ? ` ${p.afterwards}` : '');

/** One line per simulated provider, E911 first. */
export function simulatedWarnings(env = process.env) {
  return providerReport(env).simulated.map(warningLine);
}

/**
 * 911 addresses the portal shows as registered that the carrier has never
 * been sent: saved while E911 was simulated, on a server where it is live
 * now.
 *
 * Going live does not go back over anything. The simulated driver handed
 * each address an id of its own making (sim-ep-...), the row kept it, and
 * every screen that asks "is this registered" asks only whether an id is
 * there. So the moment E911_PROVIDER is corrected is the moment the banner
 * goes, the doctor passes and start-up falls silent -- with every phone that
 * was set up before then exactly where it was. This is the count that keeps
 * all three talking until each address has been registered again.
 *
 * Nothing unless this is a production server with E911 live: while it is
 * still simulated the provider line already says so, and on a laptop or in
 * the demo simulated registrations are what is meant to be there.
 *
 * A row counts when it holds an endpoint id and either the row says the
 * simulated driver made it or the id is one of that driver's. The second
 * half matters: a registration retried and refused by the real carrier
 * records the carrier's name on the row and leaves the old id in place.
 * Accounts that have been cancelled have no phones in service and are left
 * out.
 *
 * Takes the database handle rather than importing one, so the doctor and the
 * portal each read the database they already have open. Read-only, and it
 * never throws: start-up calls it, and a table missing before the first
 * migration is `problem`, not a server that did not start.
 */
const NO_UNSENT = Object.freeze({ addresses: 0, accounts: [], detail: '', fix: '', problem: '' });

/** How many account names a sentence carries before it says "and N more". */
const NAMED = 12;

export function e911Unsent(report, db) {
  try {
    if (!report?.applies) return NO_UNSENT;
    if (report.providers.find((p) => p.key === 'e911')?.state !== 'live') return NO_UNSENT;

    const accounts = db
      .prepare(
        `SELECT t.id, t.name, count(*) AS addresses
           FROM e911_locations l
           JOIN tenants t ON t.id = l.tenant_id
          WHERE l.provider_endpoint_id != ''
            AND (l.provider = 'simulated' OR l.provider_endpoint_id LIKE 'sim-%')
            AND t.status != 'cancelled'
          GROUP BY t.id
          ORDER BY t.id`,
      )
      .all();
    const addresses = accounts.reduce((sum, a) => sum + a.addresses, 0);
    if (!addresses) return NO_UNSENT;

    const named = accounts.slice(0, NAMED).map((a) => `${a.name} (${a.addresses})`).join(', ');
    const more = accounts.length > NAMED ? `, and ${accounts.length - NAMED} more` : '';
    return {
      addresses,
      accounts,
      detail:
        `${addresses} 911 address(es) on ${accounts.length} account(s) were registered while E911 was ` +
        'simulated and have never been sent to the carrier. E911 is live now, and that did not send ' +
        'them: the portal still shows each as registered, and a 911 call from those phones would ' +
        `arrive without its address. Accounts: ${named}${more}.`,
      fix:
        'For each account: open Emergency (E911), open each phone\'s location and choose "Save & ' +
        'register with carrier". "Check with carrier" on a location shows what the carrier holds for it.',
      problem: '',
    };
  } catch (err) {
    return { ...NO_UNSENT, problem: String(err?.message ?? err) };
  }
}

/** The line the log gets at start-up for them. Marked, like E911's own. */
export const unsentLine = (unsent) => `SERIOUS -- ${unsent.detail} ${unsent.fix}`;

/**
 * The same report as the doctor's findings.
 *
 * E911 is the only one that fails the check, and only once there is an
 * account for it to fail: a simulated E911 provider on a server nobody is
 * using yet is a thing to finish, and on one with customers it is phones in
 * service whose 911 calls carry no address. Everything else warns -- wrong,
 * and not dangerous.
 *
 * `accounts` is how many accounts are in service. `skip` leaves a provider to
 * a check that already covers it; the doctor reports the switch connection
 * itself, further down, with more to say about it.
 *
 * `e911Unsent` is what e911Unsent() found: 911 addresses registered while
 * E911 was simulated, on a server where it is live now. That fails whatever
 * else is true, and is listed first, because it is the case where every
 * provider line below reads as finished and the phones are exactly as
 * unprotected as before.
 */
export function doctorFindings(report, { accounts = 0, skip = [], e911Unsent: unsent = null } = {}) {
  return [...unsentFindings(unsent), ...providerFindings(report, { accounts, skip })];
}

function unsentFindings(unsent) {
  if (unsent?.addresses > 0) {
    return [{ level: 'bad', name: 'E911 addresses never sent to the carrier', detail: unsent.detail, fix: unsent.fix }];
  }
  if (unsent?.problem) {
    return [{
      level: 'warn',
      name: 'E911 addresses never sent to the carrier',
      detail:
        `could not be counted (${unsent.problem}), so this did not check whether any 911 address was ` +
        'registered while E911 was simulated',
      fix: 'Open Emergency (E911) for an account, open a phone\'s location and choose "Check with carrier".',
    }];
  }
  return [];
}

function providerFindings(report, { accounts, skip }) {
  if (!report.applies) {
    // Said with its reason, because the doctor reads server/.env and a
    // server marked as production somewhere else -- the systemd unit, say --
    // would otherwise be passed as a demo without anybody seeing why.
    return [{
      level: 'ok',
      name: 'Carrier providers',
      detail: report.demo
        ? 'DEMO_MODE is on, and the demo runs on simulated providers by design'
        : report.production
          ? 'not checked: this was started by the test runner'
          : 'not checked: NODE_ENV is not "production" and DEMO_MODE is not "false" in server/.env, so ' +
            'this is read as a development server, where simulated providers are what is expected. ' +
            'If the service is marked as production somewhere else, the portal says what is simulated ' +
            'in its own start-up log',
    }];
  }
  const mine = (p) => !skip.includes(p.key);
  const simulated = report.simulated.filter(mine);
  if (!simulated.length) {
    return [{
      level: 'ok',
      name: 'Carrier providers',
      detail:
        'none simulated -- ' +
        report.providers.filter(mine).map((p) => `${p.name}: ${p.driver}`).join(', '),
    }];
  }
  return simulated.map((p) => {
    const failing = p.serious && accounts > 0;
    return {
      level: failing ? 'bad' : 'warn',
      name: `Simulated: ${p.name}`,
      detail:
        `${p.because}. ${p.meaning}` +
        (failing ? ` ${accounts} account(s) are in service on this server.` : ''),
      fix: p.fix + (p.afterwards ? ` ${p.afterwards}` : ''),
    };
  });
}
