// First, and by module path rather than cwd -- see lib/env.js. Every import
// below this line may read process.env at evaluation time.
import './lib/env.js';
import express from 'express';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import { autoApplyMiddleware } from './services/auto-apply.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { db, migrate, isEmpty, DB_PATH } from './db/index.js';
import { offerDefaultOrbits } from './lib/parking.js';
import { JWT_SECRET, authenticate, requireCapability, requireMfaComplete } from './middleware/auth.js';
import { attachScope } from './middleware/scope.js';
import { platformGate } from './middleware/platform-gate.js';
import { errorHandler, HttpError } from './lib/http.js';
import { preflight, reportPreflight } from './lib/preflight.js';
import { providerReport } from './lib/provider-report.js';
import { applyServerTimeouts } from './lib/server-timeouts.js';
import { framedOnlyBy, securityHeaders, throttle } from './middleware/throttle.js';
import { forwardedScheme } from './middleware/forwarded-scheme.js';
import { scriptProbes } from './middleware/script-probes.js';
import { asterisk, driverKind, switchLink } from './services/asterisk.js';
import { sweepExpired } from './services/recording.js';
import { markOverdueInvoices, runAutomaticBilling } from './services/billing.js';
import { runCollections } from './services/payments.js';
import { runExemptionWarnings } from './services/tax-exemptions.js';
import { runDunning } from './services/collections.js';
import { runMonthlyComparison } from './services/carrier-comparison.js';
import { runFilingReminders } from './services/filings.js';
import { collect as collectTraces, expireTraces } from './services/call-trace.js';
import { shipAuditLog } from './services/log-shipping.js';
import { runUnusualCalls } from './services/unusual-calls.js';
import { runContractReminders } from './services/contracts.js';
import { runResellerNotices } from './services/reseller-notices.js';
import { forgetReplacedNumbers } from './services/reseller-payout-details.js';
import { cutStatements, reconcileEarnings } from './services/reseller-payouts.js';
import { processorConfig } from './services/payment-processor.js';
import { sweepExpired as sweepVoicemail, expireTempGreetings } from './services/voicemail.js';
import { scanSpool } from './services/voicemail-store.js';
import { sweepDeliveries as sweepVoicemailDeliveries } from './services/voicemail-delivery.js';
import { sweepTranscripts } from './services/voicemail-transcribe.js';
import { tidyWords } from './services/private-words.js';
import { sweepSms as sweepVoicemailSms } from './services/voicemail-sms.js';
import { sweepOwnedNumbers } from './services/number-sync.js';
import { sweepPending as sweepCnam } from './services/cnam-store.js';
import { sweepInFlight as sweepFaxes, sweepDeliveries, sweepFaxRetention } from './services/fax-store.js';
import { sealPending } from './services/media-custody.js';
import { mailer } from './services/mailer.js';
import { sweepQuoteEmails, sweepQuoteReminders } from './services/quotes.js';
import { drainForgotten, sweepDeviceRedirects } from './services/device-redirect.js';
import { sweepLeftovers } from './services/e911-leftovers.js';
import { tellOfMissingAddresses } from './services/e911-missing.js';

import { router as authRoutes } from './routes/auth.js';
import { router as complianceRoutes } from './routes/compliance.js';
import { router as carrierComparisonRoutes } from './routes/carrier-comparison.js';
import { router as filingRoutes } from './routes/filings.js';
import { router as callTraceRoutes } from './routes/call-trace.js';
import { router as logShippingRoutes } from './routes/log-shipping.js';
import { router as maintenanceRoutes, publicRouter as maintenancePublicRoutes } from './routes/maintenance.js';
import { router as legalRoutes } from './routes/legal.js';
import { router as dashboardRoutes } from './routes/dashboard.js';
import { router as resellerRoutes } from './routes/resellers.js';
import { router as tenantRoutes } from './routes/tenants.js';
import { router as userRoutes } from './routes/users.js';
import { router as staffRoutes } from './routes/staff.js';
import { router as profileRoutes } from './routes/profiles.js';
import { router as endpointUserRoutes } from './routes/endpoint-users.js';
import { router as extensionRoutes } from './routes/extensions.js';
import { router as didRoutes } from './routes/dids.js';
import { router as routingRoutes } from './routes/routing.js';
import { router as queueRoutes } from './routes/queues.js';
import { router as mediaRoutes } from './routes/media.js';
import { router as callBlockRoutes } from './routes/call-blocks.js';
import { router as spamRoutes } from './routes/spam.js';
import { router as contactRoutes } from './routes/contacts.js';
import { router as cdrRoutes } from './routes/cdrs.js';
import { router as billingRoutes } from './routes/billing.js';
import { plainUserBilling } from './lib/own-lines.js';
import { runCallReportSweep } from './services/call-reports.js';
import { pruneCallRecords } from './services/cdr-retention.js';
import { router as accountExportRoutes } from './routes/account-export.js';
import { router as testCallRoutes } from './routes/test-calls.js';
import { router as tollGuardRoutes, platformRouter as callingLimitRoutes } from './routes/toll-guard.js';
import { router as quoteRoutes, publicRouter as quotePublicRouter } from './routes/quotes.js';
import { router as e911Routes } from './routes/e911.js';
import { router as callerIdRoutes } from './routes/caller-id.js';
import { router as resourceRoutes, documentRouter as faxDocumentRouter } from './routes/resources.js';
import { router as portingRoutes } from './routes/porting.js';
import { router as deviceRoutes } from './routes/devices.js';
import { router as mobileRoutes } from './routes/mobile.js';
import { router as wakeReceiptRoutes } from './routes/wake-receipt.js';
import { clickRouter, router as callingBrowserRoutes } from './routes/click.js';
import { pruneBrowsers } from './lib/calling-browsers.js';
import { sweepHandsetSessions } from './lib/sessions.js';
import { router as provisioningRoutes } from './routes/provisioning.js';
import { router as testPhoneRoutes } from './routes/test-phones.js';
import { router as provisioningPublicRoutes } from './routes/provisioning-public.js';
import { router as scimRoutes, scimErrors } from './routes/scim.js';
import { runDirectorySweep } from './services/directory.js';
import { router as recordingRoutes, audioRouter as recordingAudioRouter } from './routes/recordings.js';
import { router as voicemailRoutes, audioRouter as voicemailAudioRouter } from './routes/voicemail.js';
import { router as webhookRoutes } from './routes/webhooks.js';
import { router as mailWebhookRoutes } from './routes/mail-webhooks.js';
import { router as platformRoutes } from './routes/platform.js';
import { router as trustRoutes } from './routes/trust.js';
import { router as onboardingRoutes } from './routes/onboarding.js';
import { router as signupRoutes } from './routes/signup.js';
import { router as ssoRoutes, configRouter as ssoConfigRoutes, runSsoSweep } from './routes/sso.js';
import { router as staffDirectoryRoutes, platformRouter as platformDirectoryRoutes } from './routes/staff-directory.js';
import { router as resellerProgrammeRoutes } from './routes/reseller-programme.js';
import { router as integrationRoutes } from './routes/integrations.js';
import { platformRouter as connectorAppRoutes, publicRouter as connectorPublicRoutes, router as connectorRoutes } from './routes/connectors.js';
import { router as organisationRoutes } from './routes/organisation.js';
import { router as conferenceRoutes } from './routes/conferences.js';
import { router as softphoneRoutes } from './routes/softphone.js';
import { router as myRoutes } from './routes/my.js';
import { router as liveRoutes, nobodyIsThere } from './routes/live.js';
import { closeStreams, watchForChanges } from './lib/live-stream.js';
import { router as textingRoutes, mediaRouter as textingMediaRouter } from './routes/texting.js';
import { pruneTexting } from './services/texting.js';
import { router as chatRoutes } from './routes/chat.js';
import { pruneChatEvents, watchOthers } from './services/chat.js';
import { router as presenceRoutes } from './routes/presence.js';
import { followPresence } from './services/presence.js';
import { sweepChatFiles } from './services/chat-files.js';
import { pruneChat } from './services/chat-retention.js';
import { sweepExports } from './services/chat-export.js';
import { router as hotdeskRoutes } from './routes/hotdesk.js';
import { router as scheduleRoutes } from './routes/schedules.js';
import { sweepHotDesks } from './services/hotdesk.js';
import { resumeDuePauses } from './services/recording-key.js';
import { startPricingAsRung } from './services/rating.js';
import { sweepTestPhones, unplugAll } from './services/test-phones.js';
import { sweepRegistrations } from './services/tendlc.js';
import { startWebhookWorker } from './services/webhooks.js';
import { ringNotices } from './services/ring-notice.js';
import { startConnectorWorker, sweepConnectors } from './services/connectors/jobs.js';
import { startTeamsPresence } from './services/connectors/microsoft.js';
import { startCalendars } from './services/calendars.js';
import { router as supportRoutes, publicRouter as statusPublicRoutes, startStatusRecorder } from './routes/support.js';
import { router as brandRoutes, publicRouter as brandPublicRoutes } from './routes/brand.js';
import { manifestFor, shellFor } from './lib/brand-page.js';
import { router as systemRoutes } from './routes/system.js';
import { router as appRoutes } from './routes/app.js';
import { startLeadership, clusterEnabled, clusterState, leaderOnly, isLeader, release } from './lib/cluster.js';
import { pruneRateLimits } from './middleware/throttle.js';
import { auditEveryChange } from './middleware/audit-all.js';
import { applyTrustProxy } from './lib/trust-proxy.js';
import { trimAuditLog, expireAuditLog } from './lib/audit.js';
import { startKnownAddressesFile } from './lib/known-addresses-file.js';
import { appUpdates, startAppUpdates, stopAppUpdates } from './services/app-update.js';
import { webBuildState, warnIfWebIsStale } from './lib/web-build.js';
import { FRAMERS as TEAMS_FRAMERS, TEAMS_DIR, tabFilesHere, teamsApp } from './lib/teams-app.js';
import { EXTENSION_DIR } from './lib/browser-extension.js';
import { pruneSmsMessages } from './services/sms.js';
import { pruneMfaCodes } from './lib/mfa-sms.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);

migrate();
// The first start of the version that prices a call by the number that was rung
// is the moment that counts, for good. Here and not in migrate(), which tools
// run as well, while the version before may still be filing calls.
startPricingAsRung();
// After the schema, and not inside it: this reads the numbering space to
// decide whether an account has room for an orbit, and the checks that answer
// that live in a module the migration deliberately does not import.
offerDefaultOrbits();
if (isEmpty()) {
  console.log('[db] no users found -- run `npm run seed` to load demo data');
}

// Before anything is served. A misconfigured deployment should fail here,
// where somebody is watching, rather than three weeks later.
reportPreflight();

// Which transport the mail goes through, and why it was the one picked. Said
// here, once, because the question in practice is "why is it still sending
// through SES when the file says Telnyx" -- and the answer (no restart, a
// later duplicate line, a misspelt value) is in this line or in the preflight
// lines just above it.
{
  const mail = mailer();
  console.log(`[mail] ${mail.describe} -- ${mail.why}`);
}

// Exported for test/platform-roles.test.js, as `secured` below is.
export const app = express();
// Only the proxies in front of the portal are believed about the visitor's
// address -- see lib/trust-proxy.js. TRUST_PROXY overrides.
applyTrustProxy(app);
// Express advertises itself by default, which tells a scanner what to try.
app.disable('x-powered-by');
// Before securityHeaders, and before everything else that reads the scheme: a
// hop that rewrites X-Forwarded-Proto would otherwise make the app believe an
// encrypted request was plaintext, which withholds HSTS and refuses to
// provision a phone -- two failures that look nothing alike.
app.use(forwardedScheme);
app.use(securityHeaders);
// Requests for .php and the like, refused before anything can answer them --
// see middleware/script-probes.js.
app.use(scriptProbes);
app.use(cors({ origin: process.env.CORS_ORIGIN || true }));

// Webhooks are mounted *before* express.json, and with express.raw, because
// the carrier's signature covers the exact bytes it sent. Letting the JSON
// parser touch the body first replaces it with a parsed object, and every
// signature then fails for a reason that looks like a crypto bug.
//
// They are also before the auth middleware: a webhook is unauthenticated by
// definition, and the signature is what stands in for a session.
app.use('/api/webhooks', express.raw({ type: '*/*', limit: '1mb' }), webhookRoutes);
// Mail that came back, from Amazon or Telnyx. A signature too, with a limit
// and a smaller body of its own inside the router.
app.use('/api/mail-webhooks', mailWebhookRoutes);

// The two routes that carry a file, before the general parser so their own
// limit is the one that applies.
//
// Both check the decoded size and answer helpfully -- "That document is too
// large to fax" at 12 MB, "That recording is too long" at 8 MB. Neither check
// could ever run: the general 1 MB limit below rejected the request first, so
// the real ceiling was 768 KB of document (base64 is a third bigger than what
// it encodes) and the error was express's own "request entity too large".
//
// A three-page scanned PDF clears 768 KB comfortably, so faxing one failed
// with a message that named neither the size nor the fix. The limits the
// routes state are now the limits that apply, with enough headroom for the
// base64 and the rest of the JSON around it.
// Headroom over each route's own check rather than exactly on it. Base64 is a
// third bigger than what it encodes, so a document one byte past the route's
// 12 MB limit is 16 MB on the wire -- and if the parser stopped there, the
// caller would get "request entity too large" instead of the sentence that
// names the limit and the fix. The parser's job here is to bound the damage;
// the route's job is to explain.
app.use('/api/resources/fax-messages', express.json({ limit: '20mb' }));
app.use('/api/voicemail/boxes/:id/greetings/:kind', express.json({ limit: '14mb' }));
// Hold music and prompts, base64: a 12 MB file is about 16 MB as text.
app.use('/api/media', express.json({ limit: '17mb' }));
// A text can carry one picture of up to 1 MB, which is about 1.4 MB once
// base64-encoded in the request.
app.use(['/api/texting', '/api/mobile/texting'], express.json({ limit: '2mb' }));
// A tax exemption certificate: 5 MB at most, said by the route, with room
// for the base64 around it -- and for a file somewhat over the limit, so its
// sender reads the route's sentence rather than the parser's.
app.use('/api/tenants/:id/tax-exemption/certificate', express.json({ limit: '12mb' }));

// A port's signed LOA or bill copy: 10 MB at most, said by the route, with the
// same headroom.
app.use('/api/porting/:id/documents', express.json({ limit: '20mb' }));
// A reseller's W-9, the same.
app.use('/api/reseller-programme/:id/tax-form', express.json({ limit: '20mb' }));

// One part of a file sent in team chat, as it is: a page sends 900 KB at a
// time, so that it also passes a web server in front that takes no more than 1 MB.
app.use('/api/chat/files/:id/parts/:n', express.raw({ type: 'application/octet-stream', limit: '1mb' }));

// Everything else. Deliberately small: no other endpoint has a reason to
// accept a large body, and a limit is only useful where it is the smallest
// one that still works.
app.use(express.json({ limit: '1mb' }));

// Every successful change a signed-in person makes goes in the audit log,
// whether or not its route recorded it -- see middleware/audit-all.js. Ahead
// of every router so it sees them all; it writes once the response is sent.
app.use('/api', auditEveryChange());
// Whatever was changed may have ended somebody's right to be told things live.
app.use('/api', watchForChanges());

/**
 * Which carrier integrations are live, and whether they are configured.
 *
 * "Did my configuration take effect" is otherwise unanswerable without
 * reading the source -- and the failure it guards against is the quiet one:
 * a provider left simulated while every screen reports success, so port
 * orders are never filed and caller-name listings never reach a database.
 *
 * `configured` is separate from `live` because setting a provider to telnyx
 * without a key is its own distinct state: the switch is thrown and every
 * call will fail with a 503, which looks nothing like being simulated.
 *
 * No key material here, obviously -- only whether one is present.
 */
const providerHealth = () => {
  const key = Boolean(process.env.TELNYX_API_KEY);
  // `live` is what the service will really run, from the one report that is
  // held to the factories. It used to be "anything that is not the word
  // simulated", and the factories run the simulated driver for anything that
  // is not "telnyx" -- so E911_PROVIDER=telnix answered live: true here while
  // start-up and the staff banner said E911 was simulated. `mode` is still
  // what the line says, so a misspelling reads as itself beside live: false.
  //
  // Guarded, and falling back to the older rule: load balancers and the
  // container health check read this answer, and it must not fail over a
  // report.
  let states = null;
  try {
    states = Object.fromEntries(providerReport().providers.map((p) => [p.key, p.state]));
  } catch {
    states = null;
  }
  const of = (provider, ...names) => {
    const mode = (names.map((n) => process.env[n]).find(Boolean) || 'simulated').toLowerCase();
    const live = states ? states[provider] === 'live' : mode !== 'simulated';
    return { mode, live, configured: mode === 'simulated' || key };
  };
  return {
    telnyx_key: key ? 'set' : 'missing',
    telnyx_webhook_key: process.env.TELNYX_PUBLIC_KEY ? 'set' : 'missing',
    e911: of('e911', 'E911_PROVIDER'),
    cnam: of('cnam', 'CNAM_PROVIDER'),
    porting: of('porting', 'PORTING_PROVIDER', 'PORTING_DRIVER'),
    numbers: of('numbers', 'NUMBER_PROVIDER'),
    fax: { mode: (process.env.FAX_PROVIDER || 'simulated').toLowerCase() },
    // Whether a received fax can actually be emailed on. Worth reporting for
    // the same reason as the rest: a fax line with a delivery address looks
    // finished, and with no transport behind it nothing ever leaves.
    mail: (() => {
      const driver = mailer();
      return { mode: driver.name, live: driver.configured };
    })(),
    // Three features depend on this and each fails differently without it,
    // so it is reported rather than left to be discovered.
    public_base_url: process.env.PUBLIC_BASE_URL ? 'set' : 'missing',
  };
};

/**
 * Whether a request comes from the server itself or a private network -- a
 * shell on the box, a load balancer, a container beside it -- rather than the
 * internet. By the client's address (req.ip), which with the proxy trust in
 * lib/trust-proxy.js is the visitor's own, not the proxy's.
 */
const PRIVATE_ADDRESS = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|fe80:)/i;
const fromInside = (req) => PRIVATE_ADDRESS.test(String(req.ip ?? '').replace(/^::ffff:/i, ''));

app.get('/api/health', (req, res, next) => {
  // From the internet, only that the portal is up. The rest -- which carrier
  // integrations are configured, how many unsafe settings preflight found,
  // whether this is a demo, the database's file name -- is a map for an
  // attacker as much as for an operator, so it answers from the server
  // itself or a private network (a load balancer's probe), where the
  // operator and their tooling are.
  if (!fromInside(req)) {
    return res.json({
      ok: true,
      service: 'phonesystem-api',
      node: clusterState().node,
      uptime_seconds: Math.round(process.uptime()),
      detail: 'Ask from the server itself (curl localhost:4000/api/health) for configuration and provider state.',
    });
  }
  next();
});

app.get('/api/health', (_req, res) =>
  res.json({
    ok: true,
    service: 'phonesystem-api',
    database: path.basename(DB_PATH),
    // The kind, not the spelling: health saying "AMI" while every other part
    // of the process works on "ami" is a difference somebody has to chase.
    asterisk_driver: driverKind(),
    // Whether the link to the switch is up at this moment: true, false, or
    // null on a node that has not opened one. The watchdog reads it, because
    // a portal that has lost that link still answers every page while calls
    // placed from it go nowhere.
    asterisk_connected: (() => {
      try {
        return switchLink();
      } catch {
        return null;
      }
    })(),
    demo_mode: process.env.DEMO_MODE === 'true',
    // Which node answered, and whether it is the one doing the periodic work.
    //
    // On the health endpoint rather than tucked behind an admin route so a
    // load balancer's own probe carries it: "which node served this" is the
    // first question in every multi-node incident, and answering it should
    // not need a login.
    cluster: clusterState(),
    providers: providerHealth(),
    // What preflight found, minus the prose. `ok` above is about the process
    // being up; this is about the deployment being finished, and they are
    // different questions.
    config: (() => {
      const { unsafe, incomplete, production } = preflight();
      return { production, unsafe: unsafe.length, incomplete: incomplete.length };
    })(),
    // Whether the interface being served was built from this code.
    //
    // Read live rather than cached at boot, because the answer changes without
    // a restart: somebody rebuilding while the service runs should be able to
    // curl this and see it go clean. It is on health, unauthenticated, because
    // the whole difficulty is that the stale interface cannot report its own
    // staleness -- a banner would be drawn by the old bundle.
    web: webBuildState(),
    // Which build of the Android app this node offers, or why none: what
    // GET /api/mobile/app-update tells an app, without needing a session to
    // ask. Per node, because each fetches its own.
    app_updates: (() => {
      try {
        const s = appUpdates().status();
        return s.available
          ? { available: true, versionCode: s.versionCode, versionName: s.versionName, buildId: s.buildId }
          : { available: false, reason: s.reason, detail: s.detail };
      } catch {
        return null;
      }
    })(),
    uptime_seconds: Math.round(process.uptime()),
  }),
);

// A ceiling on API requests per address, for everything below. Sign-in, the
// public quote links and phone provisioning have their own, much tighter
// limits; this one is for the rest -- a script left looping, or somebody
// walking the API -- and is set well above what a busy office behind one
// address does (pages poll, dashboards refresh). API_RATE_LIMIT per minute.
// Not applied from the server itself or a private network: on-box tooling,
// a load balancer, and the test suite.
const apiLimit = Math.max(60, Number(process.env.API_RATE_LIMIT || 1200));
const apiThrottle = throttle({ name: 'api', limit: apiLimit, windowMs: 60_000 });
// Team chat and who is available are counted per person and not per address.
// Every open page asks after every message, so an office behind one address
// with a busy channel would otherwise use up the budget that signing in, the
// browser phone and the phone app share, and nobody there could open the
// portal for the rest of the minute. Only with a token this server signed:
// one that is made up is counted by its address like anything else.
const TALK = /^\/(chat|presence)(\/|$)/i;
const talkThrottle = throttle({ name: 'api-talk', limit: apiLimit, windowMs: 60_000, keyBy: (req) => req.talker });
function talker(req) {
  const header = req.headers.authorization || '';
  if (!TALK.test(req.path) || !header.startsWith('Bearer ')) return '';
  try {
    const { actor, sub } = jwt.verify(header.slice(7), JWT_SECRET, { algorithms: ['HS256'] });
    return actor && sub ? `${actor}-${sub}` : '';
  } catch {
    return '';
  }
}
app.use('/api', (req, res, next) => {
  if (fromInside(req)) return next();
  req.talker = talker(req);
  return (req.talker ? talkThrottle : apiThrottle)(req, res, next);
});

// Sign-in is the one authenticated route a stranger can reach, and the only
// one where guessing is the whole attack. Counted per address rather than per
// account, so one address cannot work through a list of accounts either.
// Per address, and configurable because one address is not one person: a
// whole office behind a single NAT address shares this budget, and so does a
// test suite. The per-account limiter inside the login routes is the one that
// stops guessing at a known account, and it is not affected by this.
app.use(
  '/api/auth',
  throttle({ name: 'auth', limit: Number(process.env.AUTH_RATE_LIMIT || 20), windowMs: 60_000 }),
  authRoutes,
);

// Recording audio, before the session check. An <audio> element cannot send
// an Authorization header, so this one path is authorised by a short-lived,
// single-recording token in the query string instead -- see
// services/recording.js. Every other /api/recordings path falls through this
// router to the secured one below.
app.use('/api/recordings', recordingAudioRouter);
app.use('/api/voicemail', voicemailAudioRouter);
// Fax images, likewise token-authorised: a browser tab and a carrier fetching
// an outbound document both arrive without a session.
// Likewise: every other /api/resources path falls through to the secured
// router, so the limit belongs on the document route rather than the prefix.
app.use('/api/resources', faxDocumentRouter);
// A picture on an outbound text, fetched by the carrier with a link signed
// for that one picture -- it has no session (routes/texting.js).
app.use('/api/texting-media', textingMediaRouter);
// A prospect reading and answering a quote. They have no account here and
// will not be made to create one to say yes; the link's randomness is the
// credential. Every other /api/quotes path falls through to the secured
// router below.
// The limiter lives on the public routes themselves, inside the router --
// mounting it on the /api/quotes prefix would count every authenticated
// seller request as well, since those fall through this mount to the secured
// router below. A limiter meant for anonymous strangers must not throttle the
// person working their own pipeline.
app.use('/api/quotes', quotePublicRouter);
// The platform's name and pictures, and the reseller whose sign-in address
// this is: the sign-in page needs them before anybody has signed in. Only
// what that page shows. Changing them is under /api/branding, signed in.
app.use('/api/brand', brandPublicRoutes);
// Planned work, for the sign-in page. Under a name of its own, so the brand's
// answer keeps its shape.
app.use('/api/notices', maintenancePublicRoutes);
// A business signing itself up, when the operator has opened that; 404
// otherwise. Limited per address inside the router.
app.use('/api/signup', signupRoutes);
// Single sign-on with an account's own identity provider. Signing in
// through it is open (limited inside); setting it up needs a session.
app.use('/api/sso/config', ssoConfigRoutes);
app.use('/api/sso', ssoRoutes);
// The way to a service somebody is connecting, and the way back.
app.use('/api/connectors', connectorPublicRoutes);
// All that a browser with the calling extension can reach. It has a key of its
// own and no session, so it is answered here and is a stranger to the rest.
app.use('/api/click', clickRouter);
// The public status page: a 404 until the operator turns it on.
app.use('/api/status', statusPublicRoutes);

// Where an account's own staff directory (Entra ID, Okta) adds and switches
// off its people: SCIM 2.0, with a directory token and nothing else. Ahead of
// the page fallback, which would otherwise answer it with the portal. See
// routes/scim.js and services/directory.js.
app.use('/scim/v2', scimRoutes, scimErrors);

// Where handsets fetch their own configuration.
//
// Outside /api on purpose: it is not part of the portal's interface, it is a
// small static-looking web server that phones talk to, and some provisioning
// clients are unhappy with long paths. Unauthenticated by necessity -- a phone
// booting for the first time has nothing to sign in with -- so the token in
// the path, the MAC having to be one the account owns, and the window all
// live inside the router.
//
// Throttled hard and per address. A phone fetches its file once or twice per
// boot; anything walking the token space is doing something else, and this is
// the one route where guessing is the whole attack.
//
// Configurable because the key is the *address*, and a customer site is one
// address. Thirty a minute is generous for a handful of phones rebooting and
// too few for a floor of them coming back after a power cut -- which is
// precisely when every handset asks at once, and precisely the moment for the
// portal not to refuse them. A site bigger than about twenty-five desks should
// raise this; the refusals are 429s in the log and phones that come up blank.
const provisioningLimit = Math.max(1, Number(process.env.PROVISIONING_RATE_LIMIT || 30));
const settingsThrottle = throttle({ name: 'provisioning', limit: provisioningLimit, windowMs: 60_000 });
// The company directory is counted apart from the settings. A phone may read
// it whenever somebody opens it, and forty people looking up a number must not
// be what stops the forty-first phone from getting its settings.
const directoryThrottle = throttle({ name: 'phone-directory', limit: provisioningLimit * 10, windowMs: 60_000 });
app.use(
  '/prov',
  (req, res, next) => (/^\/[^/]+\/[^/]+\/[^/]+\/phonebook\.xml$/i.test(req.path) ? directoryThrottle : settingsThrottle)(req, res, next),
  provisioningPublicRoutes,
);

// The live connection of an open page asks as nobody: see routes/live.js.
app.use('/api/live', nobodyIsThere);

// Everything below requires a session and carries a tenancy scope.
// Exported for test/platform-roles.test.js, which walks the routes there are.
export const secured = express.Router();
// A session with the password behind it and not yet the second factor reaches
// the /api/auth/mfa routes and nothing here. Without this line the "second"
// factor is a suggestion: the token issued at step one would already work.
// platformGate holds the platform's Support, Billing and Read-only staff to
// lib/platform-policy.js, and is not there for anybody else. Before the scope,
// which has no idea what those roles are.
secured.use(authenticate, requireMfaComplete, platformGate(secured), attachScope);
secured.use('/compliance', complianceRoutes);
// The 911 notice and the service terms: what a person still has to read, and
// the record of who accepted what. It records; it never refuses anything else
// for want of an acceptance -- see services/legal.js.
secured.use('/legal', legalRoutes);
secured.use('/dashboard', dashboardRoutes);
secured.use('/resellers', resellerRoutes);
// An account's data as a zip, for its administrators: routes/account-export.js.
secured.use('/tenants', accountExportRoutes);
// The daily international limit and its unblock: routes/toll-guard.js.
secured.use('/tenants', tollGuardRoutes);
secured.use('/calling-limits', callingLimitRoutes);
secured.use('/test-calls', testCallRoutes);
secured.use('/tenants', tenantRoutes);
secured.use('/users', userRoutes);
// An account's staff directory (Entra, Okta): its page, tokens, groups and waiting list.
secured.use('/staff-directory', staffDirectoryRoutes);
secured.use('/staff', staffRoutes);
secured.use('/people', profileRoutes);
secured.use('/endpoint-users', endpointUserRoutes);
secured.use('/extensions', extensionRoutes);
secured.use('/dids', didRoutes);
secured.use('/routing', routingRoutes);
secured.use('/queues', queueRoutes);
secured.use('/media', mediaRoutes);
secured.use('/call-blocks', callBlockRoutes);
secured.use('/spam', spamRoutes);
secured.use('/contacts', contactRoutes);
secured.use('/cdrs', cdrRoutes);
// A plain user reads no invoices: lib/own-lines.js.
secured.use('/billing', plainUserBilling, billingRoutes);
// Quoting is the commercial half of a reseller's work, and the capability
// rather than the role decides who does it -- a technician granted pricing by
// their administrator passes, one without it does not.
secured.use('/quotes', requireCapability('pricing'), quoteRoutes);
secured.use('/e911', e911Routes);
secured.use('/caller-id', callerIdRoutes);
secured.use('/resources', resourceRoutes);
secured.use('/porting', portingRoutes);
secured.use('/devices', deviceRoutes);
// What the mobile softphone talks to. Only what is peculiar to being an app --
// which credential this installation registers with, and where to knock to
// wake it. Call history, voicemail and the directory are the same APIs the
// portal uses, scoped to whoever is signed in.
secured.use('/mobile', mobileRoutes);
// Ahead of the router whose path it sits under, which would otherwise be asked first.
secured.use('/provisioning/test-phones', testPhoneRoutes);
secured.use('/provisioning', provisioningRoutes);
secured.use('/recordings', recordingRoutes);
secured.use('/voicemail', voicemailRoutes);
// Our call records against the carrier's, and the operator's own filings and
// outage log. Ahead of the router their paths sit under.
secured.use('/platform/carrier-comparisons', carrierComparisonRoutes);
secured.use('/platform/filings', filingRoutes);
secured.use('/platform/call-traces', callTraceRoutes);
secured.use('/platform/log-shipping', logShippingRoutes);
secured.use('/platform/connectors', connectorAppRoutes);
// Which accounts may connect a staff directory: routes/staff-directory.js.
secured.use('/platform/directory', platformDirectoryRoutes);
secured.use('/platform', platformRoutes);
// Traceback, the do-not-originate list and know-your-customer records.
secured.use('/trust', trustRoutes);
secured.use('/branding', brandRoutes);
secured.use('/maintenance', maintenanceRoutes);
// The new-account checklist, the spreadsheet import, and onboarding switches.
secured.use('/onboarding', onboardingRoutes);
// Signed reseller agreements, payout statement downloads, wholesale statements.
secured.use('/reseller-programme', resellerProgrammeRoutes);
// Support requests from customers, the staff queue, and the help articles.
secured.use('/support', supportRoutes);
secured.use('/integrations', integrationRoutes);
secured.use('/connectors', connectorRoutes);
// Which browsers may place somebody's calls from any web page.
secured.use('/calling-browsers', callingBrowserRoutes);
secured.use('/organisation', organisationRoutes);
secured.use('/conferences', conferenceRoutes);
// The browser phone: a person's own WebRTC device, for calling from the portal.
secured.use('/softphone', softphoneRoutes);
// What an ordinary person's own web page shows about them. See
// lib/personal-portal.js for everything else that page may reach.
secured.use('/my', myRoutes);
// What an open page is told without asking (lib/live-stream.js).
secured.use('/live', liveRoutes);
// Business texting and its 10DLC registration. Off until the platform turns
// it on for an account.
secured.use('/texting', textingRoutes);
// Messages between the people on an account. Off until the platform makes it
// available and the account's administrator turns it on.
secured.use('/chat', chatRoutes);
// Who is available, for the people on an account.
secured.use('/presence', presenceRoutes);
secured.use('/hotdesk', hotdeskRoutes);
secured.use('/schedules', scheduleRoutes);
secured.use('/system', systemRoutes);
// The mobile softphone's own slice. Guarded inside the router by both the
// account kind and the token audience, so a portal session cannot reach it.
secured.use('/app', appRoutes);
// A handset's account of a call wake, ahead of the gate. It is sent from a
// headless start where restoring the session may be the thing that failed,
// so it authenticates with the wake's own id instead. Only POST /wake-receipt
// lives here; everything else under /api/mobile falls through to the gate.
// See routes/wake-receipt.js.
app.use('/api/mobile', wakeReceiptRoutes);
// A save is live on the switch within seconds: every mutating call that
// succeeds nudges the sync, debounced. See services/auto-apply.js.
app.use('/api', autoApplyMiddleware());
app.use('/api', secured);

// The tab of the Teams app: the one page another site may show inside its own,
// and only Microsoft's hosts for Teams and Office may (lib/teams-app.js). At
// that exact address, and only once the platform's owner has set Teams up:
// /Teams, /teams/ and everything below it are framed by nobody, like every
// other page, and so is this one until then. What it loads comes from the same
// folder, and Microsoft's library is the one it ships, so nothing is built.
app.get('/teams', (req, res, next) => {
  if (req.path !== '/teams' || !teamsApp() || !tabFilesHere()) return next();
  framedOnlyBy(res, TEAMS_FRAMERS);
  return res.sendFile(path.join(TEAMS_DIR, 'tab.html'), { headers: { 'Cache-Control': 'no-cache' } });
});
// The extension's own rule for which writing is a number to call, so that both say the same.
app.get('/teams/numbers.js', (req, res, next) => (teamsApp() ? res.sendFile(path.join(EXTENSION_DIR, 'numbers.js'), { headers: { 'Cache-Control': 'no-cache' } }) : next()));
const teamsFiles = express.static(TEAMS_DIR, { index: false, redirect: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') });
app.use('/teams', (req, res, next) => (teamsApp() ? teamsFiles(req, res, next) : next()));

// Serve the built SPA when it exists, so one process can host everything.
const webDist = path.join(__dirname, '..', '..', 'web', 'dist');
if (fs.existsSync(webDist)) {
  // Serving a bundle older than the code it was built from is the one failure
  // here with no symptom: the service is up, the log is clean, the API runs
  // the new code, and the browser gets the old interface. See lib/web-build.js
  // -- the deployed unit runs node directly and sets SKIP_WEB_BUILD=1, so
  // nothing rebuilds on a plain `git pull` and restart.
  warnIfWebIsStale();
  // What an installed copy of the web app is called. The built file, unless a
  // name has been chosen (lib/brand-page.js).
  app.get('/site.webmanifest', (req, res, next) => {
    const manifest = manifestFor(req);
    if (!manifest) return next();
    res.set('Cache-Control', 'no-cache').type('application/manifest+json').send(JSON.stringify(manifest));
  });
  app.use(
    express.static(webDist, {
      // `/` is not served here. express.static answers a directory with its
      // index.html and its own caching headers, which is how the shell at /
      // was cacheable while the same shell at /routing was not. With no
      // index, every request for the shell falls through to the one handler
      // below, whatever path it arrived on.
      index: false,
      setHeaders(res, file) {
        // The bundles are named by their content -- index-qcRPMB2f.js -- so
        // a browser can keep one for a year and never be wrong: a new build
        // is a new name, referenced from a shell that is never cached.
        if (file.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }),
  );
  // The shell is never served from a cache. It is the one file that says
  // which bundles to load, and a proxy or a browser holding on to yesterday's
  // copy runs yesterday's interface against today's API -- a route that has
  // moved reads as a 404 on a tile, and nothing anywhere says the page is
  // old. no-cache still allows a conditional fetch, so the cost is a 304.
  app.get(/^(?!\/api).*/, (req, res) => {
    // With the brand's name already in the title, so a bookmark, a link
    // preview and the first moment of the page do not say another one.
    const page = path.join(webDist, 'index.html');
    let branded = null;
    try {
      branded = shellFor(req, fs.readFileSync(page, 'utf8'));
    } catch {
      // Mid-build, or unreadable: sendFile answers for it as it always has.
    }
    if (branded !== null) return res.set('Cache-Control', 'no-cache').type('html').send(branded);
    return res.sendFile(page, { headers: { 'Cache-Control': 'no-cache' } });
  });
} else {
  /**
   * The front end is not there.
   *
   * `npm run start` builds it first (scripts/build-web-if-needed.mjs, wired in
   * as prestart), so reaching this means the build did not happen: vite is not
   * installed because devDependencies were pruned, SKIP_WEB_BUILD is set, or
   * the server was started directly rather than through npm.
   *
   * Without this, the browser gets Express's bare "Cannot GET /", which reads
   * as a broken server while the API underneath is answering perfectly.
   *
   * 503 rather than 404: the page is not missing, it is not built, and a
   * health check pointed at / should not see this as success.
   */
  console.log('[web] web/dist not found -- serving the API only. `npm run build` makes the interface.');

  app.get(/^(?!\/api).*/, (_req, res) =>
    res.status(503).type('html').send(`<!doctype html>
<meta charset="utf-8">
<title>Skyway - interface not built</title>
<style>
  body { font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; max-width: 34rem;
         margin: 12vh auto; padding: 0 1.5rem; color: #1e293b; }
  code { background: #f1f5f9; padding: .15em .4em; border-radius: 4px; font-size: .9em; }
  pre  { background: #f1f5f9; padding: .8rem 1rem; border-radius: 8px; overflow-x: auto; }
  .ok  { color: #15803d; }
  @media (prefers-color-scheme: dark) {
    body { background: #0a0a0a; color: #e5e5e5; }
    code, pre { background: #1c1c1c; }
    .ok { color: #4ade80; }
  }
</style>
<h1>The interface has not been built</h1>
<p class="ok">The API is running normally &mdash; <code>/api/health</code> is responding.</p>
<p><code>npm run start</code> normally builds the interface before starting. Reaching this page
   means that did not happen &mdash; most often because <code>devDependencies</code> were pruned,
   so <code>vite</code> is not installed to run the build.</p>
<pre>npm install &amp;&amp; npm run build   <span style="opacity:.6"># then restart</span></pre>
<p>Or, for development with hot reload:</p>
<pre>npm run dev                    <span style="opacity:.6"># API on :4000, interface on :5173</span></pre>
<p style="opacity:.6;font-size:.9em">If the build is done elsewhere, set <code>SKIP_WEB_BUILD=1</code> to stop trying on boot.</p>
`),
  );
}

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Endpoint not found')));
app.use(errorHandler);

/**
 * Retention for call recordings.
 *
 * A retention policy nothing enforces is not a policy -- an account that set
 * 30 days and still holds a year of audio has the worst of both: the promise
 * and the liability. So the sweep runs on a timer, and once at startup so a
 * machine that was off over the weekend catches up.
 *
 * Recordings under legal hold are skipped; see services/recording.js.
 */
const RETENTION_INTERVAL_MS = Number(process.env.RECORDING_SWEEP_MINUTES || 60) * 60_000;

function runRetentionSweep() {
  try {
    // Rate-limit rows for windows that closed. Housekeeping rather than
    // retention, but it wants the same thing: a leader-gated timer that is
    // already running, rather than a ninth one of its own.
    pruneRateLimits();
  } catch (err) {
    console.error(`[throttle] prune failed: ${err.message}`);
  }
  try {
    sweepConnectors();
  } catch (err) {
    console.error(`[connectors] prune failed: ${err.message}`);
  }
  try {
    pruneBrowsers();
  } catch (err) {
    console.error(`[calling-browsers] prune failed: ${err.message}`);
  }
  try {
    // Handset sessions past their limits that no request has come to find,
    // and the app installs they held: a phone signed out by its session's end
    // must stop being woken for calls, asked or not. See lib/sessions.js.
    const handsets = sweepHandsetSessions();
    if (handsets.ended || handsets.released) {
      console.log(`[sessions] ended ${handsets.ended} handset session(s) past their limits; signed out ${handsets.released} more app install(s)`);
    }
  } catch (err) {
    console.error(`[sessions] handset sweep failed: ${err.message}`);
  }
  try {
    // The SMS outbox and the second-factor codes, on the same timer for the
    // same reason: both are logs, and a log nobody prunes fills a disk. The
    // codes go first and go sooner -- a spent one is worth nothing to anybody
    // and there is no reason to keep a month of them either.
    pruneMfaCodes(Number(process.env.MFA_CODE_RETENTION_DAYS || 30));
    pruneSmsMessages(Number(process.env.SMS_RETENTION_DAYS || 180));
  } catch (err) {
    console.error(`[sms] prune failed: ${err.message}`);
  }
  try {
    // Business conversations, kept as long as each account chose.
    const texts = pruneTexting();
    if (texts) console.log(`[texting] retention: deleted ${texts} message(s)`);
  } catch (err) {
    console.error(`[texting] prune failed: ${err.message}`);
  }
  try {
    // What happened in chat, by number, for a page that was away. Not the messages.
    pruneChatEvents();
    // Files uploaded and never sent, and any that could not be deleted at the time.
    const files = sweepChatFiles();
    if (files.gone || files.stuck) console.log(`[chat] files: deleted ${files.gone}, could not delete ${files.stuck}`);
    sweepExports();
  } catch (err) {
    console.error(`[chat] prune failed: ${err.message}`);
  }
  // Messages past the days their account keeps them, where it chose any, and
  // never one a legal hold covers.
  pruneChat()
    .then(({ messages, files }) => messages && console.log(`[chat] retention: deleted ${messages} message(s) and ${files} file(s)`))
    .catch((err) => console.error(`[chat] retention failed: ${err.message}`));
  // 10DLC registrations still waiting, in case Telnyx's notice was missed.
  // Only does anything with a Telnyx key and a pending registration.
  sweepRegistrations().catch((err) => console.error(`[10dlc] sweep failed: ${err.message}`));
  // Call records by age, only when CDR_RETENTION_YEARS is set, and never
  // sooner than the account record retention (services/cdr-retention.js).
  // Unset -- the default -- they are kept for as long as the account's records.
  {
    const cdr = pruneCallRecords();
    if (cdr.removed) console.log(`[cdr] retention: deleted ${cdr.removed} call record(s) from before ${cdr.cutoff}`);
    if (cdr.error) console.error(`[cdr] retention failed: ${cdr.error}`);
  }
  try {
    const result = sweepExpired();
    if (result.removed || result.failed) {
      console.log(
        `[recording] retention: deleted ${result.removed}, failed ${result.failed}, held ${result.held}`,
      );
    }
    // Voicemail runs on the same timer. Unheard messages are never swept,
    // however old -- see services/voicemail.js.
    const vm = sweepVoicemail();
    if (vm.removed || vm.failed) {
      console.log(`[voicemail] retention: deleted ${vm.removed}, failed ${vm.failed}, kept unheard ${vm.kept_unheard}`);
    }
    // Faxes, which had no clock on them at all until recently. Off unless an
    // account sets one, so this is silent on every deployment that has not.
    const fax = sweepFaxRetention();
    if (fax.removed || fax.failed) {
      console.log(`[fax] retention: deleted ${fax.removed}, failed ${fax.failed}, of ${fax.due} due`);
    }

    // Anything the switch wrote that is still in the clear and should not be.
    // Sealing happens at index time for everything new; this is for what was
    // written while the process was down, what failed the first time, and --
    // the case it exists for -- everything an account already had on the day
    // somebody marked it as carrying health information.
    const sealed = sealPending();
    if (sealed.sealed || sealed.failed) {
      console.log(
        `[media] sealed ${sealed.sealed}, failed ${sealed.failed}, ${sealed.remaining} still in the clear`,
      );
    }
  } catch (err) {
    console.error('[recording] retention sweep failed:', err.message);
  }
}

/**
 * Caller-name listings still waiting to propagate.
 *
 * A CNAM listing is accepted at once and takes a day or three to reach the
 * carriers that do the lookup, so there is a window where the portal knows
 * only what it asked for. Nobody comes back on Sunday to press refresh -- so
 * this asks, and the screen stops saying "waiting" the moment it is not.
 *
 * Quiet when nothing is pending, which on most accounts is every run.
 */
/**
 * Faxes still in flight.
 *
 * Nobody sits watching the screen for the two minutes a fax takes, and a log
 * that only updates when somebody looks at it is a log that is wrong exactly
 * when it matters.
 */
async function runFaxSweep() {
  try {
    const result = await sweepFaxes();
    if (result.delivered || result.failed) {
      console.log(`[fax] ${result.delivered} delivered, ${result.failed} failed, of ${result.checked} in flight`);
    }
    // Inbound faxes waiting to be emailed on. Same tick as the carrier sweep
    // because they answer the same question -- "did it get there" -- and a
    // received fax nobody was told about is as good as not received.
    const mail = await sweepDeliveries();
    if (mail.sent || mail.failed || mail.retrying) {
      console.log(
        `[fax] email: ${mail.sent} sent, ${mail.retrying} retrying, ${mail.failed} gave up, of ${mail.due} due`,
      );
    }

    // Quotes a mail server refused for a reason that might pass. Same tick
    // and the same retry policy as the fax deliveries -- two mail backoffs
    // running to two schedules is one of them being wrong, silently.
    const quotes = await sweepQuoteEmails();
    if (quotes.sent || quotes.failed || quotes.retrying) {
      console.log(
        `[quotes] email: ${quotes.sent} sent, ${quotes.retrying} retrying, ${quotes.failed} gave up, of ${quotes.due} due`,
      );
    }

    // Prospects whose quote is about to lapse. An offer with a date on it and
    // no reminder is a deal lost to a full inbox.
    const nudges = await sweepQuoteReminders();
    if (nudges.sent) console.log(`[quotes] reminded ${nudges.sent} prospect(s) of ${nudges.due} due`);
  } catch (err) {
    console.error('[fax] sweep failed:', err.message);
  }
}

/**
 * New voicemail, and telling people about it.
 *
 * Asterisk writes messages into a spool and does not tell the portal. Reading
 * that spool was a button on the voicemail page and nothing else -- so a
 * message existed on the handset, and in the portal only if a customer
 * administrator happened to press "sync". Nobody presses it, so in practice
 * the inbox was whatever it had been the last time somebody did, and no
 * voicemail could ever be emailed on because nothing knew it had arrived.
 *
 * Two halves on one tick because the second cannot happen without the first,
 * and running them apart means a message is found on one schedule and
 * delivered on another for no reason.
 */
async function runVoicemailSweep() {
  try {
    const found = scanSpool();
    if (found.indexed || found.missing) {
      console.log(`[voicemail] spool: ${found.indexed} new, ${found.missing} gone, of ${found.found} on disk`);
    }
    // Before the email, not after. The transcript is most of what makes the
    // notification worth reading, and a mail sent now with the text arriving
    // in the portal five minutes later is two notifications where one would
    // have done. sweepDeliveries() holds a message whose transcript is still
    // being worked on, up to a bounded window.
    const text = await sweepTranscripts();
    if (text.done || text.failed) {
      console.log(
        `[voicemail] transcripts: ${text.done} done, ${text.retrying} retrying, ${text.failed} gave up, of ${text.due} due`,
      );
    }
    const mail = await sweepVoicemailDeliveries();
    if (mail.sent || mail.failed || mail.retrying) {
      console.log(
        `[voicemail] email: ${mail.sent} sent, ${mail.retrying} retrying, ${mail.failed} gave up, of ${mail.due} due`,
      );
    }
    // Texts, after the transcript so the first line of it can go in one, and
    // after the email because a text is the interruption -- if only one of the
    // two is going to arrive in the next minute it should be the one with the
    // recording attached.
    const texts = await sweepVoicemailSms();
    if (texts.sent || texts.failed) {
      console.log(
        `[voicemail] sms: ${texts.sent} sent, ${texts.retrying} retrying, ${texts.failed} gave up, of ${texts.due} due`,
      );
    }

    // Holiday greetings whose date has passed. The whole value of setting an
    // end date is that nobody has to remember; one still playing in February
    // is a thing customers notice long before their provider does.
    const greetings = expireTempGreetings();
    if (greetings.removed) {
      console.log(`[voicemail] ${greetings.removed} temporary greeting(s) reached their end date`);
    }
  } catch (err) {
    console.error('[voicemail] sweep failed:', err.message);
  }
  // On its own, so that trouble here never holds up somebody's email.
  try {
    const words = tidyWords();
    if (words.sealed || words.erased) {
      console.log(`[voicemail] transcripts: ${words.sealed} sealed, ${words.erased} erased with their message`);
    }
  } catch (err) {
    console.error('[voicemail] could not tidy the transcripts:', err.message);
  }
}

async function runCnamSweep() {
  try {
    const result = await sweepCnam();
    if (result.registered || result.failed) {
      console.log(
        `[cnam] propagation: ${result.registered} now live, ${result.failed} could not be checked, of ${result.checked} pending`,
      );
    }
  } catch (err) {
    console.error('[cnam] propagation sweep failed:', err.message);
  }
}

/** Stops renewing the lease. Set when the server binds, cleared on shutdown. */
let stopLeadership = () => {};

const server = app.listen(PORT, () => {
  console.log(`[api] listening on http://localhost:${PORT}`);
  console.log(`[api] database ${DB_PATH}`);
  // The status page's uptime record, one sample per watchdog run. Writes
  // nothing while the status page is switched off.
  startStatusRecorder();
  // Webhooks: finds new calls and voicemails and sends them to the accounts
  // that asked. Does nothing for an account with no webhook.
  startWebhookWorker();
  // Who is calling, on the page of whoever is being rung. On every node: each
  // hears the switch itself and has pages of its own.
  ringNotices.start();
  startConnectorWorker();
  // "In a call" in Microsoft Teams. Heard on every node; written by the leader only.
  startTeamsPresence();
  // People's own calendars, for "In a meeting". Read by the leader only, every ten minutes.
  startCalendars();
  // Before anything else is announced, because a 502 from the proxy is not a
  // fault this app can see or log -- see server-timeouts.js.
  applyServerTimeouts(server);
  // Said out loud at boot, because a provider left simulated is invisible
  // otherwise: every screen reports success and nothing reaches a carrier.
  const p = providerHealth();
  for (const [name, state] of [['e911', p.e911], ['cnam', p.cnam], ['porting', p.porting]]) {
    if (!state.live) continue;
    console.log(
      state.configured
        ? `[${name}] LIVE via ${state.mode} -- calls will reach the carrier`
        : `[${name}] set to ${state.mode} but TELNYX_API_KEY is missing -- every request will fail`,
    );
  }
  // Leadership before anything periodic. registerNode() refuses to start if
  // another live node already answers to this id -- a duplicate is the one
  // failure that produces two leaders silently, and boot is where it is
  // cheap to catch.
  //
  // The work that is not a timer goes in onAcquire, so a node promoted after
  // the leader dies picks it up rather than holding the lease and doing
  // nothing. The AMI stream is exactly that: opened once, and singleton --
  // two nodes on it record every outbound-ceiling refusal twice and send two
  // fraud alerts for one event.
  stopLeadership = startLeadership({
    onAcquire: () => {
      console.log('[cluster] this node is now the leader');
      asterisk(); // the PBX driver, and the demo call simulator
      runRetentionSweep();
      runCnamSweep();
      runFaxSweep();
      runVoicemailSweep();
    },
    onLose: () => console.log('[cluster] leadership lost -- periodic work stops here'),
  });

  const state = clusterState();
  if (state.enabled) {
    console.log(`[cluster] node ${state.node} on ${state.host}, leader=${state.leader}`);
    if (!state.leader) console.log('[cluster] follower -- serving the API, not sweeping');
  } else {
    // Single-node: no lease, no election, everything runs here.
    asterisk();
    runRetentionSweep();
    runCnamSweep();
    runFaxSweep();
    runVoicemailSweep();
  }
});

const retentionTimer = setInterval(leaderOnly('runRetentionSweep', runRetentionSweep), RETENTION_INTERVAL_MS);
retentionTimer.unref?.();

// The audit log's size cap (AUDIT_LOG_MAX_MB), on every node rather than the
// leader: each node keeps its own audit.log beside the database. Also checked
// every few hundred entries as they are written; this catches a quiet node
// and a limit lowered while the service was down.
const trimAudit = () => {
  // By age first (AUDIT_LOG_RETENTION_YEARS, seven by default, never under
  // six): entries kept long enough go, once a day.
  expireAuditLog()
    .then((aged) => {
      if (aged.tableRows || aged.fileLines) {
        console.log(`[audit] removed ${aged.tableRows} entries older than ${aged.cutoff}, kept for the retention period`);
      }
    })
    .catch((err) => console.error(`[audit] expiry failed: ${err.message}`));
  const r = trimAuditLog();
  if (r.tableRows || r.fileBytes) {
    console.log(`[audit] trimmed to the ${Math.round(Number(process.env.AUDIT_LOG_MAX_MB) || 100)} MB limit: ${r.tableRows} entries, ${r.fileBytes} bytes of file`);
  }
};
setTimeout(trimAudit, 5_000).unref?.();
setInterval(trimAudit, 60 * 60_000).unref?.();

// Where our phones are, for this host's SIP jail: written now and every
// minute, on every node rather than the leader, because fail2ban runs on
// each host and reads its own copy. See lib/known-addresses-file.js.
const knownAddressesTimer = startKnownAddressesFile();

// New builds of the Android app, fetched from its release now and every
// APP_UPDATE_POLL_MINUTES, on every node rather than the leader: each node
// serves the APK from its own disk, so each keeps its own copy. Nothing at
// all when APP_UPDATE_GITHUB_REPO and _TOKEN are unset. See
// services/app-update.js.
startAppUpdates();

// Faster than retention on purpose: a listing going live is a state somebody
// is actively waiting on, and an hour of the screen saying otherwise is an
// hour of them thinking it did not work.
const CNAM_INTERVAL_MS = Number(process.env.CNAM_SWEEP_MINUTES || 15) * 60_000;
const cnamTimer = setInterval(leaderOnly('runCnamSweep', runCnamSweep), CNAM_INTERVAL_MS);
cnamTimer.unref?.();

// Much faster than the others: a fax settles in minutes, not days, and
// somebody is usually watching this one happen. The sweep is the only thing
// that asks the carrier, so the screen cannot show a fax as delivered any
// sooner than this — at 30s a send that already landed still read as queued.
const FAX_INTERVAL_MS = Number(process.env.FAX_SWEEP_SECONDS || 10) * 1000;
const faxTimer = setInterval(leaderOnly('runFaxSweep', runFaxSweep), FAX_INTERVAL_MS);
faxTimer.unref?.();

// Hot desks signed out at the account's sign-out time, or when the line of
// whoever is signed in goes away. A minute is as close to "at 6pm" as anybody
// needs, and a pass is one small query when nobody is signed in anywhere.
async function runHotDeskSweep() {
  try {
    const n = sweepHotDesks({ driver: asterisk() });
    if (n) console.log(`[hotdesk] signed out ${n} hot desk phone(s)`);
  } catch (err) {
    console.error(`[hotdesk] sweep failed: ${err.message}`);
  }
}
const hotdeskTimer = setInterval(leaderOnly('runHotDeskSweep', runHotDeskSweep), 60_000);
hotdeskTimer.unref?.();

// Paused call recordings that start again by themselves, on the accounts that
// asked for it. One small query when nothing is paused.
async function runPausedRecordingSweep() {
  try {
    await resumeDuePauses({ driver: asterisk() });
  } catch (err) {
    console.error(`[recording] could not start paused recordings again: ${err.message}`);
  }
}
const pausedRecordingTimer = setInterval(leaderOnly('runPausedRecordingSweep', runPausedRecordingSweep), 15_000);
pausedRecordingTimer.unref?.();

// Test phones taken off an account when their few hours are up. The first pass
// is soon after a start, so one left by a restart does not sit in the list.
async function runTestPhoneSweep() {
  try {
    const n = await sweepTestPhones();
    if (n) console.log(`[test-phones] removed ${n} test phone(s) whose time was up`);
  } catch (err) {
    console.error(`[test-phones] sweep failed: ${err.message}`);
  }
}
const testPhoneTimer = setInterval(leaderOnly('runTestPhoneSweep', runTestPhoneSweep), 60_000);
testPhoneTimer.unref?.();

// Somewhere between fax and CNAM. A voicemail notification that arrives three
// minutes late is fine; one that arrives an hour late has been overtaken by
// the person ringing back. The cost of a pass is a directory walk over the
// spool -- no network, no carrier, no money -- so it can be frequent.
const VOICEMAIL_SWEEP_MS = Number(process.env.VOICEMAIL_SWEEP_SECONDS || 60) * 1000;
const voicemailTimer = setInterval(leaderOnly('runVoicemailSweep', runVoicemailSweep), VOICEMAIL_SWEEP_MS);
voicemailTimer.unref?.();

// Slower than fax and CNAM: a number appearing at the carrier is not
// something anybody is watching a screen for, and each pass is a paid API
// call per reseller. Five minutes is the difference between a page that
// self-corrects and one that is wrong until somebody presses something --
// which is what this is for. Real time needs a webhook; this is the floor
// under it, and stays useful afterwards because webhooks get missed.
const NUMBER_SWEEP_MS = Number(process.env.NUMBER_SWEEP_MINUTES || 5) * 60_000;
const numberTimer = setInterval(
  leaderOnly('numbers', () => {
    sweepOwnedNumbers().catch((err) => console.error(`[numbers] sweep failed: ${err.message}`));
  }),
  NUMBER_SWEEP_MS,
);
numberTimer.unref?.();

/**
 * Billing, which nothing used to run.
 *
 * Every other sweep above had a timer and this one did not: invoices appeared
 * only when somebody opened the portal and pressed Generate. A month nobody
 * pressed it was a month nobody was billed, and there was no sign of it
 * anywhere -- the accounts simply had no invoice, which looks the same as an
 * account with nothing to bill.
 *
 * Two jobs, hourly, both cheap and both idempotent:
 *
 *   billing   each account is billed on the day of the month its service
 *             began, for the month that starts that day. The run looks at
 *             every account, by that account's own clock, and makes the
 *             invoice for any whose day has come and whose period nothing
 *             bills yet -- so the first run of the day bills it and the
 *             other twenty-three find it done. See runAutomaticBilling for
 *             the two things it will not do: bill an account on the very
 *             day it is being set up, and remake an invoice somebody
 *             deleted.
 *
 *   overdue   issued invoices past their due date. Nothing did this, so no
 *             invoice ever became overdue however long it went unpaid.
 *
 * Hourly rather than daily because a daily timer in a process that restarts
 * is a timer that may never fire. Both jobs decide from the data what needs
 * doing, so the frequency only controls how soon it happens.
 *
 * It used to make drafts, on the first of the month, and nothing in the
 * portal could issue one -- so the queue filled and nobody was billed.
 * Invoices are now issued as they are made. BILLING_AUTO_STATUS=draft puts
 * them back in a queue for a person to issue, from the Invoices page;
 * BILLING_AUTO=false (or the older BILLING_AUTO_DRAFT=false) turns the run
 * off for a deployment that bills from somewhere else. Overdue marking keeps
 * running -- it reports on invoices that already exist and is wrong to skip
 * whoever issued them.
 */
const BILLING_SWEEP_MS = Number(process.env.BILLING_SWEEP_MINUTES || 60) * 60_000;
const off = (v) => String(v ?? 'true').toLowerCase() === 'false';
const BILLING_AUTO = !off(process.env.BILLING_AUTO) && !off(process.env.BILLING_AUTO_DRAFT);
const BILLING_AUTO_STATUS = String(process.env.BILLING_AUTO_STATUS || 'open').toLowerCase() === 'draft' ? 'draft' : 'open';
// An account that cannot be billed is skipped every hour until somebody
// fixes it. Said once per account and reason, not twenty-four times a day.
const billingComplaints = new Set();

function runBillingSweep() {
  try {
    const late = markOverdueInvoices();
    if (late) console.log(`[billing] ${late} invoice(s) are now overdue`);
  } catch (err) {
    console.error(`[billing] overdue sweep failed: ${err.message}`);
  }
  if (BILLING_AUTO) {
    try {
      const { created, skipped } = runAutomaticBilling({ status: BILLING_AUTO_STATUS });
      for (const c of created) {
        console.log(`[billing] ${BILLING_AUTO_STATUS === 'draft' ? 'drafted' : 'issued'} ${c.number} for ${c.name}, ${c.period.start} to ${c.period.end}`);
      }
      for (const s of skipped) {
        const key = `${s.tenant_id}|${s.reason}`;
        if (billingComplaints.has(key)) continue;
        billingComplaints.add(key);
        console.log(`[billing] did not bill ${s.name}: ${s.reason}`);
      }
    } catch (err) {
      console.error(`[billing] automatic run failed: ${err.message}`);
    }
  }
  // What Co-Op resellers have earned on money collected since the last
  // pass, and -- on the last day of the month -- the statements that pay it.
  // Each in its own try: a ledger that cannot be written must not stop the
  // month's statements for everybody whose ledger can.
  try {
    const lines = reconcileEarnings();
    if (lines.length) console.log(`[payouts] ${lines.length} earning line(s) written for Co-Op resellers`);
  } catch (err) {
    console.error(`[payouts] earnings could not be brought up to date: ${err.message}`);
  }
  try {
    for (const s of cutStatements()) {
      console.log(`[payouts] statement ${s.number} cut for $${(s.total_cents / 100).toFixed(2)}, due today`);
    }
  } catch (err) {
    console.error(`[payouts] statements could not be cut: ${err.message}`);
  }
  // Then collect: email each account its invoice, and charge the ones on
  // autopay. After the billing run so an invoice made a moment ago is
  // collected in the same pass; not awaited, because it talks to the card
  // processor and a mail server and nothing here waits on either.
  runCollections()
    .then(({ charged, failed, emailed, errors }) => {
      for (const c of charged) console.log(`[payments] charged the card on file for ${c.number}`);
      for (const f of failed) console.log(`[payments] the card was refused for ${f.number}: ${f.error}${f.retry_on ? ` -- trying again ${f.retry_on.slice(0, 10)}` : ' -- not trying again'}`);
      if (emailed.length) console.log(`[billing] emailed ${emailed.length} invoice(s)`);
      for (const e of errors) console.error(`[payments] ${e.number}: ${e.error}`);
    })
    .catch((err) => console.error(`[payments] collection run failed: ${err.message}`))
    // Then chase what is still owed: reminders, a late fee, restricting
    // calling -- each only if the owner has turned it on -- and lifting a
    // restriction from an account that has paid, which always runs. After
    // collecting, so a card charged this hour is not reminded this hour.
    .then(() => runDunning())
    .then(({ reminded, fees, notices, restricted, lifted, errors }) => {
      if (reminded.length) console.log(`[billing] sent ${reminded.length} payment reminder(s)`);
      for (const f of fees) console.log(`[billing] late fee of $${(f.amount_cents / 100).toFixed(2)} added for ${f.number}`);
      for (const n of notices) console.log(`[billing] restriction notice sent for ${n.number}: calling restricted on ${n.restrict_on} unless paid`);
      for (const r of restricted) console.log(`[billing] outgoing calls restricted on ${r.name} (${r.invoice} unpaid); emergency calls unaffected`);
      for (const l of lifted) console.log(`[billing] calling restriction lifted on ${l.name}: paid`);
      for (const e of errors) console.error(`[billing] collections: ${e.number ?? `account ${e.tenant_id}`}: ${e.error}`);
    })
    .catch((err) => console.error(`[billing] collections run failed: ${err.message}`));
  // Tax exemption certificates running out within thirty days: the reseller
  // who sold the account and the platform are told, once per certificate.
  // Its own chain, so a mail server that is down for collections does not
  // hold this up, nor the other way round.
  runExemptionWarnings()
    .then(({ warned, errors }) => {
      for (const w of warned) console.log(`[billing] told ${w.to.join(', ')} that the tax exemption certificate for ${w.name} expires ${w.expires_on}`);
      for (const e of errors) console.log(`[billing] tax exemption warning for account ${e.tenant_id} not sent: ${e.error}`);
    })
    .catch((err) => console.error(`[billing] tax exemption warnings failed: ${err.message}`));
  // Contract terms with 90, 60 or 30 days left: whoever provides the account
  // is told, once for each. A chain of its own, for the same reason.
  runContractReminders()
    .then(({ told, customers, errors }) => {
      for (const t of told) console.log(`[billing] told ${t.to} that the contract term is nearly up for ${t.accounts.join(', ')}`);
      if (customers.length) console.log(`[billing] told ${customers.length} customer(s) that their contract term is nearly up`);
      for (const e of errors) console.log(`[billing] contract reminders: ${e.tenant_id ? `account ${e.tenant_id}: ` : ''}${e.error}`);
    })
    .catch((err) => console.error(`[billing] contract reminders failed: ${err.message}`));
  // Statement emails for the resellers who get them, and any notice of
  // changed payout details the mail server could not take when it happened.
  // Then the bank account numbers nobody needs any more are emptied.
  runResellerNotices()
    .then(({ sent, errors }) => {
      for (const s of sent) console.log(`[payouts] emailed ${s.to} (${s.kind === 'statement' ? 'a statement was issued' : 'payout details changed'})`);
      for (const e of errors) console.log(`[payouts] could not email ${e.to}: ${e.error}`);
    })
    .then(() => forgetReplacedNumbers())
    .catch((err) => console.error(`[payouts] reseller notices failed: ${err.message}`));
}

// Said once at start, so the log answers "are cards on, and for real money?"
// without anybody opening the settings file. The mode and nothing else:
// the key is never written to a log.
{
  const cards = processorConfig();
  console.log(
    cards.enabled
      ? `[payments] card payments are on (${cards.provider}, ${cards.test_mode ? 'test mode -- no real money moves' : 'LIVE'})${cards.webhook ? '' : ', with no webhook signing secret'}`
      : '[payments] card payments are off -- payments are recorded by hand',
  );
}

// Scheduled call summaries (services/call-reports.js). Hourly, on the leader:
// each report goes once its period has finished in the account's own time
// zone, and a period already sent is never sent again. Accounts with no
// report -- every account until an administrator sets one up -- cost nothing.
async function runCallReports() {
  try {
    const r = await runCallReportSweep();
    if (r.sent) console.log(`[reports] sent ${r.sent} call summary email(s)`);
  } catch (err) {
    console.error(`[reports] call summary sweep failed: ${err.message}`);
  }
}
setInterval(leaderOnly('runCallReports', runCallReports), 60 * 60_000).unref?.();
setTimeout(leaderOnly('runCallReports', runCallReports), 90_000).unref?.();

// Last month's calls against the carrier's own records, from the 3rd
// (services/carrier-comparison.js). Does nothing the rest of the month.
async function runCarrierComparison() {
  try {
    const { ran, told } = await runMonthlyComparison();
    if (ran) console.log(`[carrier] compared last month's calls with the carrier's: ${ran.status === 'done' ? `${ran.findings.length} finding(s)` : ran.error}`);
    if (told?.error) console.warn(`[carrier] ${told.error}`);
  } catch (err) {
    console.error(`[carrier] the call comparison failed: ${err.message}`);
  }
}
setInterval(leaderOnly('runCarrierComparison', runCarrierComparison), 60 * 60_000).unref?.();
setTimeout(leaderOnly('runCarrierComparison', runCarrierComparison), 120_000).unref?.();

// The operator's filing dates and first bills on unchecked tax
// (services/filings.js), and yesterday's unusual calling
// (services/unusual-calls.js). Both only report.
async function runOperatorReports() {
  try {
    const { told, errors, counted } = await runFilingReminders();
    if (told.length) console.log(`[filings] sent ${told.length} reminder(s)`);
    if (counted) console.log(`[filings] kept the lines by state as of ${counted}`);
    for (const e of errors) console.warn(`[filings] ${e}`);
  } catch (err) {
    console.error(`[filings] the reminders failed: ${err.message}`);
  }
  try {
    const { day, found, error } = await runUnusualCalls();
    if (day && found.length) console.log(`[calls] ${found.length} account(s) called in an unusual way on ${day}`);
    if (error) console.warn(`[calls] ${error}`);
  } catch (err) {
    console.error(`[calls] the look at unusual calling failed: ${err.message}`);
  }
}
setInterval(leaderOnly('runOperatorReports', runOperatorReports), 60 * 60_000).unref?.();
setTimeout(leaderOnly('runOperatorReports', runOperatorReports), 150_000).unref?.();

// Chat, where there is more than one server: each tells its own open pages
// what was written on another. Not started otherwise, and not the leader's
// alone, because the pages are on all of them.
if (clusterEnabled()) {
  setInterval(() => {
    try {
      watchOthers();
    } catch (err) {
      console.error(`[chat] could not look for what another server was told: ${err.message}`);
    }
  }, 1000).unref?.();
}

// Who is on a call, at a page, or away. Read only, for the pages open here.
followPresence();

// Call traces are kept a week (services/call-trace.js). At start, whatever a
// restart cut short is marked so, or the next one could not begin.
function runTraceSweep() {
  try {
    collectTraces();
    expireTraces();
  } catch (err) {
    console.error(`[trace] ${err.message}`);
  }
}
setInterval(leaderOnly('runTraceSweep', runTraceSweep), 60 * 60_000).unref?.();
setTimeout(leaderOnly('runTraceSweep', runTraceSweep), 30_000).unref?.();

// The staff directory's log trimmed, and an administrator the directory asked
// to switch off switched off once the account has another (services/directory.js).
const directorySweep = () => runDirectorySweep().catch((err) => console.error(`[directory] ${err.message}`));
setInterval(leaderOnly('runDirectorySweep', directorySweep), Number(process.env.DIRECTORY_SWEEP_MS) || 60 * 60_000).unref?.();

// SAML sign-on: used assertions forgotten, providers' metadata fetched once a
// day, and administrators told before a certificate runs out (routes/sso.js).
const ssoSweep = () => runSsoSweep().catch((err) => console.error(`[sso] ${err.message}`));
setInterval(leaderOnly('runSsoSweep', ssoSweep), Number(process.env.SSO_SWEEP_MS) || 60 * 60_000).unref?.();

// The activity log to the operator's own log system, where one is set
// (services/log-shipping.js). One read of a setting where none is.
setInterval(leaderOnly('shipAuditLog', shipAuditLog), Number(process.env.LOG_SHIPPING_MS) || 10_000).unref?.();

const billingTimer = setInterval(leaderOnly('runBillingSweep', runBillingSweep), BILLING_SWEEP_MS);
billingTimer.unref?.();
// And once soon after starting, so a server that was down on somebody's
// billing day bills them when it comes back rather than an hour later.
setTimeout(leaderOnly('runBillingSweep', runBillingSweep), 60_000).unref?.();

/**
 * Handsets the vendor's cloud has not been told about.
 *
 * Every path that adds or changes a device now registers it on the spot, and
 * this is the net under that. It catches three things the request path cannot:
 *
 *   a phone added while the vendor's API was down or slow, which failed and
 *   would otherwise stay failed until somebody opened its page;
 *
 *   a phone that became registrable afterwards -- the API key entered a week
 *   after the handsets were loaded in, the account's provisioning URL switched
 *   on later;
 *
 *   every device that existed before any of this was written, which has never
 *   been attempted at all.
 *
 * A quarter of an hour, and fifty at a time. The rate matters: the third case
 * is a whole estate at once on first run, and firing a few hundred calls at a
 * supplier in one burst is how an API key gets rate-limited. Fifty per pass
 * works through it in minutes and stays quiet forever after, because a device
 * that registers leaves the query.
 */
const REDIRECT_SWEEP_MS = Number(process.env.REDIRECT_SWEEP_MINUTES || 15) * 60_000;

async function runRedirectSweep() {
  try {
    const { registered, failed } = await sweepDeviceRedirects();
    // Silent when there was nothing to do, which is the steady state. A line
    // every fifteen minutes saying "0 registered" is how the ones that matter
    // stop being read.
    if (registered || failed) {
      console.log(`[redirect] sweep registered ${registered}, ${failed} still failing`);
    }
  } catch (err) {
    console.error(`[redirect] sweep failed: ${err.message}`);
  }
  try {
    // The other direction: handsets deleted here that the vendor is still
    // pointing at us. Queued at delete time because those paths are deep in
    // synchronous teardown code, and drained here.
    const { forgotten, failed } = await drainForgotten();
    if (forgotten || failed) {
      console.log(`[redirect] unregistered ${forgotten}, ${failed} still pending`);
    }
  } catch (err) {
    console.error(`[redirect] drain failed: ${err.message}`);
  }
}

const redirectTimer = setInterval(leaderOnly('runRedirectSweep', runRedirectSweep), REDIRECT_SWEEP_MS);
redirectTimer.unref?.();

/**
 * The 911 registrations of deleted devices that were written down and never
 * asked about -- the process stopped between deleting a device and asking the
 * carrier to remove them. Each is asked about once more; one the carrier
 * refuses stays on its account's Emergency page for a person to press again.
 * Same interval as the sweep above, and silent when there was nothing to do.
 */
async function runE911LeftoverSweep() {
  try {
    const { removed, left } = await sweepLeftovers();
    if (removed || left) console.log(`[e911] removed ${removed} 911 registration(s) of deleted devices at the carrier, ${left} still there`);
  } catch (err) {
    console.error(`[e911] sweep of deleted devices' 911 registrations failed: ${err.message}`);
  }
}
const e911LeftoverTimer = setInterval(leaderOnly('runE911LeftoverSweep', runE911LeftoverSweep), REDIRECT_SWEEP_MS);
e911LeftoverTimer.unref?.();

/**
 * Phones in service with no 911 address, and accounts whose on-site alert has
 * nowhere to go: said by email, once when found and weekly while it lasts
 * (services/e911-missing.js). Every five minutes, because a new phone is told
 * about a quarter of an hour after it was made.
 */
async function runE911MissingSweep() {
  try {
    const { told, errors } = await tellOfMissingAddresses();
    if (told) console.log(`[e911] emailed ${told} account(s) about phones with no 911 address or an on-site alert that reaches nobody`);
    for (const e of errors) console.error(`[e911] could not say that 911 is not ready -- ${e}`);
  } catch (err) {
    console.error(`[e911] looking for phones with no 911 address failed: ${err.message}`);
  }
}
const e911MissingTimer = setInterval(leaderOnly('runE911MissingSweep', runE911MissingSweep), 5 * 60_000);
e911MissingTimer.unref?.();

/**
 * Shutting down, in a bounded amount of time.
 *
 * `server.close()` alone is not enough and the way it fails is bad. It stops
 * accepting and waits for open connections, and a connection that has sent
 * request headers without finishing is neither idle nor complete -- so it is
 * waited on forever. One scanner, one monitoring probe, one browser socket
 * left mid-request, and SIGTERM never returns: `kill` appears to do nothing,
 * and `systemctl stop` blocks until TimeoutStopSec expires and systemd
 * resorts to SIGKILL, ninety seconds later by default.
 *
 * So: stop accepting, hang up anything idle, give whatever is genuinely
 * in flight a few seconds to finish, then close the rest and go. A second
 * signal skips the wait, because somebody pressing Ctrl-C twice means it.
 */
const GRACE_MS = Number(process.env.SHUTDOWN_GRACE_MS || 5000);
let stopping = false;

function shutdown(signal) {
  if (stopping) {
    console.log(`[api] ${signal} again -- exiting now`);
    process.exit(1);
  }
  stopping = true;
  console.log(`[api] ${signal} -- shutting down`);

  // First: each open page holds a connection that would otherwise be waited for.
  closeStreams();

  clearInterval(retentionTimer);
  clearInterval(cnamTimer);
  clearInterval(faxTimer);
  clearInterval(knownAddressesTimer);
  // A download in flight is abandoned, and its partial file removed.
  stopAppUpdates();

  // Virtual phones hang up and unregister, so the switch does not go on
  // ringing one that is not there. Bounded, well inside the grace period.
  const unplugged = unplugAll().catch(() => {});

  // Hand the lease back rather than letting it time out. Without this a
  // planned restart leaves the other node waiting a full lease period before
  // it takes over, which is a self-inflicted gap in exactly the situation
  // where there did not need to be one.
  try {
    stopLeadership();
    release();
  } catch {
    // A database already closing is not a reason to hang on the way out.
  }

  let done = false;
  const finish = (code) => {
    if (done) return;
    done = true;
    try {
      db.close();
    } catch {
      // Closing a database that is already closed is not a reason to hang.
    }
    process.exit(code);
  };

  server.close(() => unplugged.then(() => finish(0)));
  // Keep-alives that are between requests can go immediately; there is
  // nothing to lose by hanging them up.
  server.closeIdleConnections?.();

  // The backstop. Anything still holding a socket after the grace period is
  // either stuck or not really a request, and neither is worth staying up
  // for. unref'd so it cannot itself keep the process alive.
  const forced = setTimeout(() => {
    console.warn(`[api] still had open connections after ${GRACE_MS}ms -- closing them`);
    server.closeAllConnections?.();
    finish(0);
  }, GRACE_MS);
  forced.unref?.();
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal));
