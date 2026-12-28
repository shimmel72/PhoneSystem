import { mailer, mailDriverRecognised, MAIL_DRIVERS } from '../services/mailer.js';
import { isProduction, providerReport, warningLine, e911Unsent, unsentLine } from './provider-report.js';
import { pushStatus } from '../services/push-provider.js';
import { appTransport } from './mobile.js';
import { db } from '../db/index.js';
import { parseRegistrarHost, isEncrypted, switchHasTls } from './sip.js';
import { ENV_FILE, envFileProblems } from './env.js';
import { sharedStorageProblems } from './shared-storage.js';
import { baseAddress, processorConfig } from '../services/payment-processor.js';
import { turnSettingProblems } from './turn-check.js';
import { appUpdateConfig } from '../services/app-update.js';

/**
 * What is wrong with this deployment, checked at boot.
 *
 * Every item here is something that looks fine on a running server and is
 * discovered at the worst moment: a signing secret everybody knows, one-click
 * demo logins on a public host, quotes emailed with no link in them because
 * nobody set a base URL. A portal that starts cleanly with any of those is a
 * portal that will keep the problem until somebody is harmed by it.
 *
 * Two severities, and the difference is whether the thing is *unsafe* or
 * merely *incomplete*. Unsafe refuses to boot in production. Incomplete warns
 * loudly and carries on, because a half-configured feature should not take
 * the phone system down with it.
 */

const DEFAULT_SECRET = 'change-me-before-deploying';

// The rule for "is this a real deployment" lives in lib/provider-report.js,
// beside the report that needs it and that this file reads; it is still
// exported from here, which is where everything else has always found it.
export { isProduction };

export function preflight(env = process.env) {
  const unsafe = [];
  const incomplete = [];

  // Settings that are in server/.env and did not survive being read.
  //
  // First, because every other check below is a check on the values that got
  // through. One unterminated quote makes dotenv fold the rest of the file
  // into a single value, and the portal then starts cleanly with settings
  // that are plainly there and plainly not in effect -- which is the worst
  // way to be missing a configuration, because the file says otherwise every
  // time somebody goes and looks.
  //
  // Skipped when preflight is handed an environment rather than reading the
  // real one: the tests pass literals, and a fault in the deployment's file
  // is not a fault in those.
  if (env === process.env) {
    const file = envFileProblems();
    if (!file.readable) {
      incomplete.push(`${ENV_FILE} exists but could not be read, so none of it is in effect.`);
    } else if (file.lost.length) {
      incomplete.push(
        `${file.lost.length} setting(s) in ${ENV_FILE} were not loaded: ${file.lost.join(', ')}. ` +
          (file.culprit
            ? `${file.culprit} has an unterminated quote, so everything after it became part of its value.`
            : 'Check the file for an unterminated quote.'),
      );
    }
    // Separate from `lost`: these lines never became a setting at all, so
    // nothing above can miss them. Reported even when the rest of the file
    // parsed cleanly.
    for (const line of file.odd ?? []) {
      incomplete.push(
        `${ENV_FILE} line ${line.line} looks like a setting but contains ${line.characters}, ` +
          'so it is not one. That is usually a non-breaking space from pasting; retype the line.',
      );
    }
    // A setting written twice with different values. The later line wins, and
    // the example file ships every key as an empty placeholder -- so a real
    // value added above one of those is silently ignored, and the file reads
    // as correct every time somebody checks it.
    for (const dup of file.shadowed ?? []) {
      const show = (v) => (v === '' ? 'nothing' : `"${v}"`);
      incomplete.push(
        `${dup.key} is set twice in ${ENV_FILE}: line ${dup.ignored} says ${show(dup.ignoredValue)} and ` +
          `line ${dup.wins} says ${show(dup.value)}. The later line wins, so ${dup.key} is ` +
          `${dup.value === '' ? 'unset' : show(dup.value)}. Remove the one you do not mean.`,
      );
    }
  }

  // --- things that must never be true on a real host ---------------------
  if (!env.JWT_SECRET || env.JWT_SECRET === DEFAULT_SECRET) {
    unsafe.push(
      'JWT_SECRET is unset or still the example value. Anybody who has read this repository can mint ' +
        'a valid session for any account. Generate one: openssl rand -hex 32',
    );
  } else if (env.JWT_SECRET.length < 32) {
    unsafe.push('JWT_SECRET is shorter than 32 characters, which is short enough to attack offline.');
  }

  if (env.DEMO_MODE === 'true' && env.NODE_ENV === 'production') {
    unsafe.push(
      'DEMO_MODE is on in production. The sign-in page offers one-click logins as every role, ' +
        'including the platform administrator.',
    );
  }

  // The key that opens the stored audio.
  //
  // With media encryption on, SECRET_KEY is no longer only about credentials
  // in the database: it is the difference between a backup of the recordings
  // being useful and being noise. Unset, lib/secrets.js generates one into
  // data/secret.key beside the database -- which is better than nothing and is
  // *in the same directory the backup copies*, so a stolen dump carries both
  // halves and a restore to a fresh host without that file cannot open a
  // single recording.
  //
  // A warning rather than a refusal: making this fatal would stop a working
  // deployment from booting after an upgrade, which is a worse outcome than
  // the thing it fixes.
  const mediaEncryption = String(env.MEDIA_ENCRYPTION || 'phi').toLowerCase();
  if (mediaEncryption !== 'off' && !env.SECRET_KEY) {
    incomplete.push(
      'SECRET_KEY is not set and stored media is encrypted, so the key lives in ' +
        'data/secret.key beside the database -- both halves in one backup. Generate one ' +
        '(openssl rand -hex 32), put it in the environment, and keep a copy somewhere the ' +
        'database backup does not go: without it the recordings cannot be opened again.',
    );
  }

  if (env.CORS_ORIGIN === '*') {
    unsafe.push('CORS_ORIGIN is "*", which lets any site on the internet call this API with a session.');
  } else if (isProduction(env) && !env.CORS_ORIGIN) {
    // Unset does not mean closed. `cors({ origin: true })` reflects whichever
    // Origin arrived, which is the same permission as "*" wearing a different
    // header -- and only the typed star was ever caught.
    //
    // The portal is served from the same origin as this API, so in production
    // there is nothing legitimate left to reflect: a browser sends no Origin
    // on a same-origin request, and there is no second front end.
    //
    // A warning and not a refusal, deliberately. Sessions here are bearer
    // tokens rather than cookies, so a reflected origin does not hand another
    // site an authenticated request the way it would with ambient credentials
    // -- it widens the surface without opening the door. Refusing to boot over
    // it would take a working portal down on the next restart after an update,
    // which is a worse outcome than the thing it fixes.
    incomplete.push(
      'CORS_ORIGIN is unset in production, so the API reflects whatever Origin a request carries ' +
        "-- the same permission as \"*\". Set it to the portal's own URL.",
    );
  }

  if (isProduction(env) && String(env.PROVISIONING_ALLOW_HTTP || '').toLowerCase() === 'true') {
    // The lab switch, left on. Behind a Cloudflare Tunnel it is also
    // unnecessary: the edge answers on 443 and cloudflared says so in
    // X-Forwarded-Proto, so a phone using the https URL passes the check
    // without this -- the only requests this switch admits are the plaintext
    // ones, which are exactly the ones that must be refused.
    unsafe.push(
      'PROVISIONING_ALLOW_HTTP is on in production. Phone config files -- each containing a SIP ' +
        'password -- would be served over plain HTTP. Behind a Cloudflare Tunnel this is not needed: ' +
        'https://… through the tunnel already passes the check. Remove it from server/.env.',
    );
  }

  // --- things that are simply not finished -------------------------------
  if (!env.PUBLIC_BASE_URL) {
    incomplete.push(
      'PUBLIC_BASE_URL is unset. Quotes can be emailed but carry no link to accept, outbound faxes ' +
        'cannot be sent through a carrier that fetches the document, and fax delivery emails have ' +
        'nowhere to point.',
    );
  } else if (isProduction(env) && env.PUBLIC_BASE_URL.startsWith('http://')) {
    incomplete.push(
      `PUBLIC_BASE_URL is plain HTTP (${env.PUBLIC_BASE_URL}). Quote links and media tokens would ` +
        'travel in clear text.',
    );
  }

  // Which carrier features are on their stand-in drivers, on a server that
  // is meant to be real. Empty anywhere else. Worked out once, here, because
  // the check just below must not repeat what is said about them further
  // down.
  //
  // Guarded, though the report reads nothing but this environment and has no
  // reason to fail: these lines are new, they run before the portal listens,
  // and a fault in a warning must never be why a phone system did not start.
  let simulated = [];
  // What each provider really is, by the report's key -- or null when the
  // report could not be worked out, and the older rule below stands in.
  let states = null;
  let unsent = null;
  try {
    const report = providerReport(env);
    simulated = report.simulated;
    states = Object.fromEntries(report.providers.map((p) => [p.key, p.state]));
    // Never throws, and is nothing off a production server with E911 live.
    unsent = e911Unsent(report, db);
  } catch (err) {
    incomplete.push(
      `Could not work out which carrier providers are simulated (${err.message}). Nothing is wrong ` +
        'with the server because of this, but the check did not run: read the *_PROVIDER lines in ' +
        'server/.env by hand.',
    );
  }

  // A carrier key set, and the portal not using it.
  //
  // NUMBER_PROVIDER defaults to `simulated`, so this combination is what you
  // get by pasting a key into .env and not reading further -- and every
  // symptom of it is an absence. The five-minute reconcile returns "no carrier
  // configured", numbers bought or assigned in the carrier's console never
  // appear, and ordering through the portal hands out invented numbers. None
  // of that raises anything anywhere.
  //
  // Not said twice: on a production server the simulated-provider lines
  // further down already name NUMBER_PROVIDER and what to set it to.
  if (env.TELNYX_API_KEY && (env.NUMBER_PROVIDER || 'simulated').toLowerCase() !== 'telnyx'
      && !simulated.some((p) => p.key === 'numbers')) {
    incomplete.push(
      `TELNYX_API_KEY is set and NUMBER_PROVIDER is "${env.NUMBER_PROVIDER || 'simulated'}", so the ` +
        'portal is not talking to Telnyx. Numbers assigned at the carrier will never appear here, ' +
        'the reconcile is doing nothing every five minutes, and numbers ordered through the portal ' +
        'are invented. Set NUMBER_PROVIDER=telnyx.',
    );
  }

  // A Telnyx platform with no outbound voice profile: every connection the
  // portal creates will register, receive calls perfectly, and reject every
  // call a customer places. Worth saying at boot, because the symptom arrives
  // as "outbound does not work" long after the trunk was made.
  {
    const carrier = (env.TRUNK_PROVIDER || env.NUMBER_PROVIDER || '').trim().toLowerCase();
    if (carrier === 'telnyx' && !(env.TELNYX_OUTBOUND_VOICE_PROFILE_ID || '').trim()) {
      incomplete.push(
        'TELNYX_OUTBOUND_VOICE_PROFILE_ID is unset while trunks are provisioned at Telnyx. New ' +
          'connections will be created without an outbound voice profile, which means they can ' +
          'receive calls and cannot place any. `npm run telnyx-profiles` lists the ids.',
      );
    }
  }

  // The portal reads the spool app_voicemail writes into. Left unset on a real
  // switch it defaults to server/data/voicemail, which Asterisk has never
  // heard of -- so voicemail answers, records and plays back on the handset
  // while the portal's inbox stays empty forever. Nothing on any screen says
  // why, which is why it is said here.
  if (isProduction(env) && !env.VOICEMAIL_DIR) {
    incomplete.push(
      'VOICEMAIL_DIR is unset, so the portal is reading server/data/voicemail while Asterisk writes ' +
        'messages to /var/spool/asterisk/voicemail. Voicemail will work on the handset and no message ' +
        'will ever appear in the portal. Set VOICEMAIL_DIR=/var/spool/asterisk/voicemail.',
    );
  }

  // A platform texting from Telnyx with no way to choose a sending number.
  // Every send needs either a number on the account registered for messaging
  // or a messaging profile to pick one from; with neither, the API refuses and
  // no voicemail notification is ever texted.
  // Unset now means Telnyx wherever a key exists, so the check has to ask the
  // same question the driver does rather than reading the variable literally --
  // otherwise it goes quiet on exactly the deployments it is for.
  const smsKind = (env.SMS_PROVIDER || '').trim().toLowerCase()
    || (env.TELNYX_API_KEY ? 'telnyx' : 'simulated');
  if (smsKind === 'telnyx'
      && !(env.TELNYX_MESSAGING_PROFILE_ID || '').trim()
      && !(env.SMS_FROM_NUMBER || '').trim()) {
    incomplete.push(
      'This platform texts through Telnyx with neither TELNYX_MESSAGING_PROFILE_ID nor SMS_FROM_NUMBER ' +
        'set. A text can only be sent for an account that has its own number marked for messaging; ' +
        'every other account\'s voicemail notifications will fail, and no second-factor code can be ' +
        'sent for a staff login at all -- those have no account number to fall back on.',
    );
  }

  // A production platform quietly writing its texts to a log file is said
  // with the other simulated providers, further down.

  // Mobile apps signed in with nothing able to wake them.
  //
  // Said only when there is something to say: an install exists and no push
  // driver does. On its own that reads as a phone that rings sometimes -- when
  // the app happens to be open and registered -- and misses calls the rest of
  // the time, with every screen in the portal reporting the device healthy,
  // because it is. The switch has nowhere to send the INVITE and no error to
  // raise about it.
  {
    let installs = 0;
    try {
      installs = db
        .prepare("SELECT count(*) AS n FROM devices WHERE kind = 'mobile' AND status = 'active'")
        .get().n;
    } catch {
      // Before the first migrate. Nothing to warn about yet.
    }
    // Apps are issued TLS by default, and a client handed a transport the
    // switch is not listening on does not get an error -- it retries into a
    // void, with nothing in Asterisk's log, because the packets never reach a
    // port anybody is bound to. Only said when the files could actually be
    // read: `null` is "this machine is not the switch", and a warning that
    // fires on every developer's laptop is one nobody believes.
    if (isEncrypted(appTransport()) && switchHasTls() === false) {
      incomplete.push(
        `Mobile apps are issued ${appTransport()} and no TLS transport is configured in ` +
          `${process.env.ASTERISK_ETC || '/etc/asterisk'}. Every app registration will fail with ` +
          'nothing in the switch log to say why. Copy deploy/asterisk/pjsip-transports.conf into ' +
          'pjsip.d and give it a certificate, or set MOBILE_TRANSPORT=transport-udp until you have one.',
      );
    }

    const push = pushStatus();

    // Set, and unusable. This is the failure that used to be indistinguishable
    // from having configured nothing at all -- a path with a typo in it, or a
    // file the portal's user cannot read -- and it is worth saying whether or
    // not anybody has signed an app in yet, because an operator who set the
    // variable is an operator who wants push.
    for (const line of push.trouble) incomplete.push(line);

    if (installs && !push.configured) {
      incomplete.push(
        `${installs} mobile app install(s) are signed in and no push service is configured, so the ` +
          'switch cannot wake them. They will ring only while the app is open and in the foreground, ' +
          'and miss every other call. Set APNS_KEY / APNS_KEY_ID / APNS_TEAM_ID for iOS, ' +
          'FCM_SERVICE_ACCOUNT for Android -- see docs/mobile-softphone.md.',
      );
    }
  }

  // App updates set up half way. Nothing says so otherwise: the app is told
  // only that this phone system does not offer updates -- it must not be
  // told which repository -- and goes quiet, which is what it does on a
  // server that never meant to offer them. Both unset is a choice, not this.
  {
    const updates = appUpdateConfig(env);
    if (updates.problem) incomplete.push(`${updates.problem} See "App updates" in docs/deploy-centos10.md.`);
  }

  if (!mailer().configured) {
    incomplete.push(
      'No mail transport is configured. Voicemail will not be emailed to the people it is left for, ' +
        'received faxes will not be emailed on, quotes cannot be sent from the portal, and expiring ' +
        'quotes will not remind anybody.',
    );
  }

  // A transport name that is not one of the five is ignored rather than
  // refused, and the fallback then picks whatever else is configured -- so
  // MAIL_DRIVER=telynx sends through SES and looks, from the outside, like
  // Telnyx not working.
  if (!mailDriverRecognised(env)) {
    incomplete.push(
      `MAIL_DRIVER is "${env.MAIL_DRIVER}", which is not one of ${MAIL_DRIVERS.join(', ')}. It is ignored, ` +
        `and mail goes through ${mailer().describe} instead.`,
    );
  }

  // SES over the API: a region with no keys, or keys with no region, is
  // somebody part-way through. The driver refuses to be chosen half
  // configured -- it falls through to SMTP or to nothing -- so the symptom is
  // mail quietly not being sent the way the file says it is.
  const sesBits = [
    ['SES_REGION', env.SES_REGION || env.AWS_REGION],
    ['AWS_ACCESS_KEY_ID', env.AWS_ACCESS_KEY_ID],
    ['AWS_SECRET_ACCESS_KEY', env.AWS_SECRET_ACCESS_KEY],
  ];
  const missing = sesBits.filter(([, v]) => !v).map(([k]) => k);
  if (missing.length && missing.length < sesBits.length) {
    incomplete.push(
      `SES is half configured: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} unset, so mail ` +
        `${env.SMTP_HOST ? 'falls back to SMTP' : 'is not being sent at all'}.`,
    );
  }

  // Deliberately no check on the shape of SMTP_USER. An SES SMTP username IS
  // an access key id -- AWS creates an IAM user for the credentials and the
  // username is its key id -- so "looks like an AWS key" is what a correct
  // configuration looks like, and flagging it would tell somebody their
  // working setup was broken. The password is the half that differs, and it
  // is not distinguishable from a secret access key by looking.

  // The region baked into the host has to be the region the credentials were
  // made in; SES refuses them anywhere else as though they were wrong. Only
  // checkable for the obvious half -- a host with no region in it at all.
  if (/amazonaws\.com$/i.test(env.SMTP_HOST ?? '') && !/^email-smtp\.[a-z0-9-]+\./i.test(env.SMTP_HOST)) {
    incomplete.push(
      `SMTP_HOST is "${env.SMTP_HOST}", which does not look like an SES endpoint. They are shaped ` +
        'email-smtp.<region>.amazonaws.com, and the region has to match where the credentials were made.',
    );
  }

  // `||`, as every factory reads these: a line left blank (E911_PROVIDER=) is
  // the simulated driver, not a live one. Read with `??` it counted as live,
  // so a blank line with no key refused to start over a provider that was
  // never going to call the carrier.
  const live = (name) => (env[name] || 'simulated').toLowerCase() !== 'simulated';
  const anyLive = [
    'E911_PROVIDER', 'CNAM_PROVIDER', 'PORTING_PROVIDER', 'PORTING_DRIVER', 'NUMBER_PROVIDER',
  ].some(live);

  // What is said below, as opposed to what is refused, goes by what the
  // factories will really run. `live` above calls anything that is not the
  // word "simulated" a live driver, and the factories call anything that is
  // not "telnyx" the simulated one -- so NUMBER_PROVIDER=telnix was announced
  // here as live, billing the account, a few lines above the warning that
  // phone numbers were simulated. The refusal to start keeps the older rule
  // on purpose: loosening it would change which servers start, and that is
  // not something to change in passing.
  const reallyLive = (key, ...names) => (states ? states[key] === 'live' : names.some(live));
  const anyReallyLive =
    reallyLive('e911', 'E911_PROVIDER') || reallyLive('cnam', 'CNAM_PROVIDER') ||
    reallyLive('porting', 'PORTING_PROVIDER', 'PORTING_DRIVER') || reallyLive('numbers', 'NUMBER_PROVIDER');

  // Buying numbers is the one carrier action that spends money on a single
  // click, so a deployment configured to do it for real says so at boot
  // rather than only in the dialog that does it.
  if (reallyLive('numbers', 'NUMBER_PROVIDER')) {
    incomplete.push(
      'NUMBER_PROVIDER is live: searching shows real numbers and ordering one bills the account.',
    );
  }
  if (anyLive && !env.TELNYX_API_KEY) {
    unsafe.push('A carrier provider is set to a live driver but TELNYX_API_KEY is unset — every call will fail.');
  }
  if (anyReallyLive && !env.TELNYX_PUBLIC_KEY) {
    incomplete.push(
      'A live carrier provider is configured but TELNYX_PUBLIC_KEY is unset, so inbound webhooks ' +
        'cannot be verified and are refused. Port and CNAM updates will only arrive on the sweep.',
    );
  }

  // The address handsets are told to register to, which is printed on a
  // screen and typed into a phone. A phone parses it into a URI and reports
  // the URI it failed to build, not the field, so a value with a scheme or a
  // port produces "Unable to create proxy address" and no clue at all. Said
  // here as well as on the screen, because the person who set the variable
  // and the person provisioning the handset are often not the same person.
  const registrar = parseRegistrarHost(env.SIP_REGISTRAR_HOST);
  if (env.SIP_REGISTRAR_HOST && !registrar.host) {
    incomplete.push(
      `SIP_REGISTRAR_HOST is "${String(env.SIP_REGISTRAR_HOST).trim()}", which is not a hostname or ` +
        'IP address. Handsets given it cannot build a SIP URI from it and will refuse to register.',
    );
  } else if (registrar.problem) {
    incomplete.push(registrar.problem);
  }

  // Carrier features still on their stand-in drivers, on a server that is
  // meant to be real.
  //
  // One line each, E911 first. Every one of these is a feature that looks
  // finished from every screen: the address shows as registered, the number
  // as ordered, the port as complete. This used to say it for the switch and
  // for texting only, so a production server could run with E911, caller
  // name, porting, fax and transcription all simulated and start silently.
  //
  // Warnings, every one, and they stay warnings. A server that is taking
  // calls today on a simulated E911 provider has to be told, loudly; it must
  // not be stopped, because the phones on it are still somebody's phones.
  //
  // The switch is read exactly the way the factory reads it -- see
  // driverKind(). Comparing the raw value while the factory lower-cased it
  // meant a deployment with ASTERISK_DRIVER=AMI was told it was simulated and
  // then placed real calls.
  //
  // First of them, when there are any: 911 addresses registered while E911
  // was simulated, on a server where it is live now. That is the one state
  // in which every line below has gone quiet and the phones set up before
  // the change are no better off -- see e911Unsent().
  if (unsent?.addresses > 0) incomplete.push(unsentLine(unsent));
  for (const provider of simulated) incomplete.push(warningLine(provider));

  // Card payments half set up. Off is an ordinary state and says nothing;
  // a key with something wrong beside it is cards that look on and are not.
  const cards = processorConfig(env);
  for (const problem of cards.problems) incomplete.push(problem);
  if (cards.enabled) {
    const address = baseAddress(env);
    if (!address.ok) incomplete.push(`Card payments: ${address.problem}`);
  }

  // Media that more than one node must be able to read. Only ever a fault
  // when there is more than one node -- see lib/shared-storage.js for why this
  // is a check rather than a storage driver.
  for (const problem of sharedStorageProblems(env).problems) incomplete.push(problem);

  // A relay nobody can use, which is otherwise found out as calls with no
  // sound on some networks and not on others.
  for (const problem of turnSettingProblems(env)) incomplete.push(problem);

  return { unsafe, incomplete, production: isProduction(env) };
}

/**
 * Runs the checks and decides whether to continue.
 *
 * Refusing to boot is a big hammer, so it is only ever swung in production
 * and only for the unsafe list. On a laptop everything is a warning, because
 * the demo has to run with no configuration at all -- which is the whole
 * reason those defaults exist.
 */
export function reportPreflight({ exit = true } = {}) {
  const { unsafe, incomplete, production } = preflight();

  for (const line of incomplete) console.warn(`[config] ${line}`);
  for (const line of unsafe) console.error(`[config] ${production ? 'REFUSING TO START' : 'INSECURE'}: ${line}`);

  if (unsafe.length && production) {
    console.error(
      '\n[config] This looks like a production deployment (NODE_ENV=production or DEMO_MODE=false) ' +
        'and the settings above are unsafe. Fix them, or set NODE_ENV=development to run anyway.',
    );
    if (exit) process.exit(1);
  }
  return { unsafe, incomplete, production };
}
