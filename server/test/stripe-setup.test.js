import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startStripeStub } from './helpers/stripe-stub.js';
import { runSetup, updateEnvFile, envFileExposure, inspectSetup, describeSetup } from '../../scripts/lib/stripe-setup.mjs';
import { StripeDriver, WEBHOOK_EVENTS, API_VERSION, keyKind } from '../src/services/payment-processor.js';
import { baseAddress } from '../src/services/stripe-setup.js';

/**
 * Setting card payments up, and checking that they are.
 *
 * The thing under test is as much what is *not* said as what is done: a key
 * and a signing secret go into server/.env and nowhere else. Every run below
 * keeps what was printed, and it is searched for both.
 */

const run = promisify(execFile);
const ROOT = path.join(import.meta.dirname, '..', '..');
const KEY = 'sk_test_stubkey';
let stub;
let dir;
let envFile;

/** A terminal that answers from a script and keeps everything it was shown. */
function terminal({ secrets = [], answers = [], confirms = [] } = {}) {
  const shown = [];
  const asked = [];
  return {
    shown,
    asked,
    text: () => [...shown, ...asked].join('\n'),
    io: {
      interactive: true,
      say: (line = '') => shown.push(line),
      ask: async (label) => (asked.push(label), answers.shift() ?? ''),
      askSecret: async (label) => (asked.push(label), secrets.shift() ?? ''),
      confirm: async (label, fallback) => (asked.push(label), confirms.length ? confirms.shift() : fallback),
    },
  };
}
const readEnv = () => Object.fromEntries(
  fs.readFileSync(envFile, 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const setup = (t, { fileEnv = {}, env = {}, rotate = false } = {}) =>
  runSetup({ fileEnv, env: { STRIPE_API_URL: stub.url, ...env }, io: t.io, rotate, save: (values) => updateEnvFile(envFile, values) });

before(async () => {
  stub = await startStripeStub();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-setup-'));
  envFile = path.join(dir, '.env');
});
after(async () => {
  await stub.close();
});
beforeEach(() => {
  fs.rmSync(envFile, { force: true });
  stub.state.webhooks.length = 0;
  stub.state.deletedWebhooks.length = 0;
  stub.state.requests.length = 0;
  stub.state.chargesEnabled = true;
});

describe('the environment file', () => {
  test('a value takes the place of its placeholder, and everything else is left as it was', () => {
    fs.writeFileSync(envFile, '# Portal\nPORT=4000\n\n# Card payments\n#STRIPE_SECRET_KEY=\n#STRIPE_WEBHOOK_SECRET=\nJWT_SECRET=abc\n', { mode: 0o640 });
    const { changed } = updateEnvFile(envFile, { STRIPE_SECRET_KEY: KEY, PUBLIC_BASE_URL: 'https://portal.test' });
    assert.deepEqual(changed, ['STRIPE_SECRET_KEY', 'PUBLIC_BASE_URL']);
    assert.equal(
      fs.readFileSync(envFile, 'utf8'),
      `# Portal\nPORT=4000\n\n# Card payments\nSTRIPE_SECRET_KEY=${KEY}\n#STRIPE_WEBHOOK_SECRET=\nJWT_SECRET=abc\nPUBLIC_BASE_URL=https://portal.test\n`,
    );
    // The portal's service account has to go on being able to read it.
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o640);
  });

  test('the assignment the portal reads -- the last one -- is the one changed', () => {
    fs.writeFileSync(envFile, 'STRIPE_SECRET_KEY=\nA=1\nSTRIPE_SECRET_KEY=old\n');
    updateEnvFile(envFile, { STRIPE_SECRET_KEY: KEY });
    assert.equal(fs.readFileSync(envFile, 'utf8'), `STRIPE_SECRET_KEY=\nA=1\nSTRIPE_SECRET_KEY=${KEY}\n`);
  });

  test('nothing to change writes nothing', () => {
    fs.writeFileSync(envFile, `STRIPE_SECRET_KEY=${KEY}\n`);
    const before = fs.statSync(envFile).mtimeMs;
    assert.deepEqual(updateEnvFile(envFile, { STRIPE_SECRET_KEY: KEY }).changed, []);
    assert.equal(fs.statSync(envFile).mtimeMs, before);
  });

  test('a new file is readable by its owner alone, and Windows line endings are kept', () => {
    updateEnvFile(envFile, { STRIPE_SECRET_KEY: KEY });
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    fs.writeFileSync(envFile, 'A=1\r\nB=2\r\n');
    updateEnvFile(envFile, { C: '3' });
    assert.equal(fs.readFileSync(envFile, 'utf8'), 'A=1\r\nB=2\r\nC=3\r\n');
  });

  test('a value that would be cut short is quoted, and one with a line break is refused', () => {
    updateEnvFile(envFile, { NOTE: 'a b #c' });
    assert.match(fs.readFileSync(envFile, 'utf8'), /^NOTE="a b #c"$/m);
    assert.throws(() => updateEnvFile(envFile, { X: 'a\nB=1' }), /line break/);
  });

  test('a file anybody can read is said to be', () => {
    fs.writeFileSync(envFile, 'A=1\n', { mode: 0o644 });
    fs.chmodSync(envFile, 0o644);
    assert.match(envFileExposure(envFile), /readable by every user/);
    fs.chmodSync(envFile, 0o640);
    assert.equal(envFileExposure(envFile), '');
  });
});

describe('the portal\'s address', () => {
  test('has to be https, the address alone, and public for a webhook', () => {
    assert.equal(baseAddress({ PUBLIC_BASE_URL: 'https://portal.example.com/' }).ok, true);
    assert.equal(baseAddress({ PUBLIC_BASE_URL: 'https://portal.example.com' }).value, 'https://portal.example.com');
    assert.match(baseAddress({ PUBLIC_BASE_URL: 'http://portal.example.com' }).problem, /https/);
    assert.match(baseAddress({ PUBLIC_BASE_URL: 'https://portal.example.com/app' }).problem, /address alone/);
    assert.match(baseAddress({}).problem, /not set/);
    assert.match(baseAddress({ PUBLIC_BASE_URL: 'portal' }).problem, /not an address/);
    const local = baseAddress({ PUBLIC_BASE_URL: 'http://192.168.1.20:4000' });
    assert.deepEqual({ ok: local.ok, local: local.local }, { ok: true, local: true });
  });

  test('a key is told apart by its prefix', () => {
    assert.deepEqual(keyKind('sk_live_abcdef123'), { kind: 'secret', mode: 'live', usable: true });
    assert.deepEqual(keyKind('rk_test_abcdef123'), { kind: 'restricted', mode: 'test', usable: true });
    assert.equal(keyKind('pk_live_abcdef123').usable, false);
    assert.equal(keyKind('whsec_abcdef123').kind, 'unknown');
  });
});

describe('setting up from nothing', () => {
  test('asks for the address and the key, makes the webhook, and saves all three', async () => {
    const t = terminal({ answers: ['https://portal.test/'], secrets: [KEY] });
    const result = await setup(t);
    assert.equal(result.ok, true, JSON.stringify(result.report?.problems));
    assert.deepEqual(result.saved.sort(), ['PUBLIC_BASE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);

    const made = stub.requestsTo('/v1/webhook_endpoints').find((r) => r.method === 'POST').body;
    assert.equal(made.url, 'https://portal.test/api/webhooks/stripe');
    assert.deepEqual(made.enabled_events, WEBHOOK_EVENTS);
    assert.equal(made.api_version, API_VERSION);

    const saved = readEnv();
    assert.equal(saved.PUBLIC_BASE_URL, 'https://portal.test');
    assert.equal(saved.STRIPE_SECRET_KEY, KEY);
    assert.equal(saved.STRIPE_WEBHOOK_SECRET, stub.state.webhooks[0].secret);
    assert.match(t.text(), /test mode \(sandbox\)/);
  });

  test('neither the key nor the signing secret is ever shown', async () => {
    const t = terminal({ answers: ['https://portal.test'], secrets: [KEY] });
    await setup(t);
    const secret = stub.state.webhooks[0].secret;
    assert.ok(secret.startsWith('whsec_'));
    const said = t.text();
    assert.ok(!said.includes(KEY), 'the key was printed');
    assert.ok(!said.includes(secret), 'the signing secret was printed');
    assert.ok(!said.includes('stubkey') && !/whsec_[a-z0-9]{4,}/i.test(said));
    // And the report a screen is given has neither in it.
    const report = JSON.stringify(await inspectSetup({ env: { ...readEnv(), STRIPE_API_URL: stub.url } }));
    assert.ok(!report.includes(KEY) && !report.includes(secret));
    assert.ok(!describeSetup(JSON.parse(report)).join('\n').includes('stubkey'));
  });

  test('the key is asked for at a hidden prompt, never an ordinary one', async () => {
    const t = terminal({ answers: ['https://portal.test'], secrets: [KEY] });
    let hidden = 0;
    const askSecret = t.io.askSecret;
    t.io.askSecret = (label) => (hidden++, askSecret(label));
    t.io.ask = async (label) => {
      assert.doesNotMatch(label, /key|secret/i, 'a secret was asked for in the open');
      return 'https://portal.test';
    };
    await setup(t);
    assert.equal(hidden, 1);
  });

  test('a live key is said to be live, loudly', async () => {
    const t = terminal({ secrets: ['sk_live_stubkey'] });
    await setup(t, { fileEnv: { PUBLIC_BASE_URL: 'https://portal.test' } });
    assert.match(t.text(), /LIVE mode: real cards, real money/);
  });

  test('the publishable key is recognised and asked for again', async () => {
    const t = terminal({ secrets: ['pk_test_stubkey', KEY] });
    const result = await setup(t, { fileEnv: { PUBLIC_BASE_URL: 'https://portal.test' } });
    assert.match(t.text(), /publishable key/);
    assert.equal(result.ok, true);
    assert.equal(readEnv().STRIPE_SECRET_KEY, KEY);
  });

  test('a key Stripe does not know is not saved', async () => {
    const t = terminal({ secrets: ['sk_test_wrongkey', 'sk_test_wrongkey', 'sk_test_wrongkey'] });
    const result = await setup(t, { fileEnv: { PUBLIC_BASE_URL: 'https://portal.test' } });
    assert.equal(result.ok, false);
    assert.match(t.text(), /does not recognise that key/);
    assert.equal(fs.existsSync(envFile), false);
    assert.ok(!t.text().includes('wrongkey'));
  });

  test('giving no key changes nothing', async () => {
    const t = terminal({ secrets: [''] });
    const result = await setup(t, { fileEnv: { PUBLIC_BASE_URL: 'https://portal.test' } });
    assert.match(result.reason, /Nothing was changed/);
    assert.equal(fs.existsSync(envFile), false);
    assert.equal(stub.state.webhooks.length, 0);
  });

  test('a private address gets a key and no webhook, and says why', async () => {
    const t = terminal({ secrets: [KEY] });
    await setup(t, { fileEnv: { PUBLIC_BASE_URL: 'http://192.168.1.20:4000' } });
    assert.equal(stub.state.webhooks.length, 0);
    assert.match(t.text(), /private address Stripe cannot reach/);
    assert.equal(readEnv().STRIPE_SECRET_KEY, KEY);
  });
});

describe('setting up where something is already there', () => {
  const have = { PUBLIC_BASE_URL: 'https://portal.test', STRIPE_SECRET_KEY: KEY };
  const url = 'https://portal.test/api/webhooks/stripe';

  test('run again with everything in place, it changes nothing and makes nothing', async () => {
    const first = terminal();
    await setup(first, { fileEnv: have });
    const saved = readEnv();
    const t = terminal();
    const result = await setup(t, { fileEnv: { ...have, ...saved } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.saved, []);
    assert.equal(stub.state.webhooks.length, 1);
    assert.equal(t.asked.length, 0);
  });

  test('a webhook made by hand, whose secret is not saved, is replaced by one whose secret is', async () => {
    const byHand = stub.addWebhook({ url });
    const t = terminal({ confirms: [true] });
    const result = await setup(t, { fileEnv: have });
    assert.equal(result.ok, true);
    assert.deepEqual(stub.state.deletedWebhooks, [byHand.id]);
    assert.equal(stub.state.webhooks.length, 1);
    assert.equal(readEnv().STRIPE_WEBHOOK_SECRET, stub.state.webhooks[0].secret);
  });

  test('or kept, with its secret pasted at a hidden prompt', async () => {
    stub.addWebhook({ url });
    const t = terminal({ confirms: [false], secrets: ['whsec_byhand'] });
    await setup(t, { fileEnv: have });
    assert.deepEqual(stub.state.deletedWebhooks, []);
    assert.equal(readEnv().STRIPE_WEBHOOK_SECRET, 'whsec_byhand');
    assert.ok(!t.text().includes('whsec_byhand'));
  });

  test('a kept webhook that is missing events has them added', async () => {
    stub.addWebhook({ url, events: ['payment_intent.succeeded', 'invoice.paid'] });
    const t = terminal({ confirms: [true] });
    const result = await setup(t, { fileEnv: { ...have, STRIPE_WEBHOOK_SECRET: 'whsec_byhand' } });
    assert.equal(result.ok, true);
    const events = stub.state.webhooks[0].enabled_events;
    for (const e of WEBHOOK_EVENTS) assert.ok(events.includes(e), e);
    // What it was already sent is not taken away.
    assert.ok(events.includes('invoice.paid'));
  });

  test('something pasted that is not a signing secret is not saved as one', async () => {
    stub.addWebhook({ url });
    const t = terminal({ confirms: [false], secrets: [KEY] });
    const result = await setup(t, { fileEnv: have });
    // Nothing was worth saving, so the file was not touched at all.
    assert.deepEqual(result.saved, []);
    assert.equal(fs.existsSync(envFile), false);
    assert.match(t.text(), /not a signing secret/);
    assert.match(result.report.problems.join(' '), /STRIPE_WEBHOOK_SECRET is not set/);
  });

  test('a restricted key that may not manage webhooks uses the one made by hand', async () => {
    const t = terminal({ secrets: ['whsec_byhand'] });
    const result = await setup(t, { fileEnv: { PUBLIC_BASE_URL: 'https://portal.test', STRIPE_SECRET_KEY: 'rk_test_stubkey' } });
    assert.match(t.text(), /may not manage webhooks/);
    assert.equal(readEnv().STRIPE_WEBHOOK_SECRET, 'whsec_byhand');
    assert.equal(result.report.key.kind, 'restricted');
  });

  test('rotating asks for a new key and makes a new webhook', async () => {
    stub.addWebhook({ url });
    const t = terminal({ secrets: [KEY], confirms: [true] });
    await setup(t, { fileEnv: { ...have, STRIPE_SECRET_KEY: 'sk_test_oldkey', STRIPE_WEBHOOK_SECRET: 'whsec_old' }, rotate: true });
    const saved = readEnv();
    assert.equal(saved.STRIPE_SECRET_KEY, KEY);
    assert.equal(saved.STRIPE_WEBHOOK_SECRET, stub.state.webhooks[0].secret);
    assert.equal(stub.state.deletedWebhooks.length, 1);
  });

  test('cards switched off by PAYMENT_PROVIDER are offered back on', async () => {
    const t = terminal({ confirms: [true] });
    await setup(t, { fileEnv: { ...have, PAYMENT_PROVIDER: 'none' } });
    assert.equal(readEnv().PAYMENT_PROVIDER, 'stripe');
  });
});

describe('checking', () => {
  const env = () => ({ PUBLIC_BASE_URL: 'https://portal.test', STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: 'whsec_byhand', STRIPE_API_URL: stub.url });
  const url = 'https://portal.test/api/webhooks/stripe';

  test('everything in place is no problems', async () => {
    stub.addWebhook({ url, events: WEBHOOK_EVENTS });
    const r = await inspectSetup({ env: env() });
    assert.deepEqual(r.problems, []);
    assert.deepEqual({ accepted: r.key.accepted, mode: r.key.mode, kind: r.key.kind }, { accepted: true, mode: 'test', kind: 'secret' });
    assert.equal(r.account.charges_enabled, true);
    assert.equal(r.webhook.endpoint.status, 'enabled');
  });

  test('no webhook at the processor, a disabled one, and missing events are each said', async () => {
    assert.match((await inspectSetup({ env: env() })).problems.join(' '), /has no webhook for https:\/\/portal\.test\/api\/webhooks\/stripe/);
    const e = stub.addWebhook({ url, events: ['payment_intent.succeeded'], status: 'disabled' });
    const r = await inspectSetup({ env: env() });
    assert.match(r.problems.join(' '), /disabled at the processor/);
    assert.match(r.problems.join(' '), /charge\.refunded/);
    assert.ok(r.webhook.missing_events.includes('charge.dispute.created'));
    e.status = 'enabled';
    stub.addWebhook({ url });
    assert.match((await inspectSetup({ env: env() })).warnings.join(' '), /2 webhooks at the processor for this same address/);
  });

  test('a webhook for another site is not mistaken for this one', async () => {
    stub.addWebhook({ url: 'https://other.example/api/webhooks/stripe' });
    assert.equal((await inspectSetup({ env: env() })).webhook.endpoint, null);
  });

  test('a key Stripe refuses, the wrong kind of key, and no key', async () => {
    const refused = await inspectSetup({ env: { ...env(), STRIPE_SECRET_KEY: 'sk_test_wrongkey' } });
    assert.equal(refused.key.accepted, false);
    assert.match(refused.problems.join(' '), /does not recognise that key/);
    assert.match((await inspectSetup({ env: { ...env(), STRIPE_SECRET_KEY: 'pk_test_stubkey' } })).problems.join(' '), /publishable key/);
    const none = await inspectSetup({ env: { ...env(), STRIPE_SECRET_KEY: '' } });
    assert.equal(none.key.present, false);
    assert.equal(stub.state.requests.filter((r) => r.headers.authorization === 'Bearer ').length, 0);
  });

  test('a live account that may not charge yet is a problem; a sandbox one is not', async () => {
    stub.addWebhook({ url });
    stub.state.chargesEnabled = false;
    assert.match((await inspectSetup({ env: { ...env(), STRIPE_SECRET_KEY: 'sk_live_stubkey' } })).problems.join(' '), /not enabled charges/);
    assert.deepEqual((await inspectSetup({ env: env() })).problems, []);
  });

  test('a missing signing secret, and one of the wrong shape, are said', async () => {
    stub.addWebhook({ url });
    assert.match((await inspectSetup({ env: { ...env(), STRIPE_WEBHOOK_SECRET: '' } })).problems.join(' '), /STRIPE_WEBHOOK_SECRET is not set/);
    assert.match((await inspectSetup({ env: { ...env(), STRIPE_WEBHOOK_SECRET: KEY } })).problems.join(' '), /does not look like a signing secret/);
  });

  test('a restricted key is checked as far as it may be, without calling that a fault', async () => {
    const r = await inspectSetup({ env: { ...env(), STRIPE_SECRET_KEY: 'rk_test_stubkey' } });
    assert.equal(r.key.accepted, true);
    assert.deepEqual(r.problems, []);
    assert.match(r.warnings.join(' '), /may not read webhooks/);
  });

  test('every request carries the pinned API version', async () => {
    await new StripeDriver({ secretKey: KEY, apiUrl: stub.url }).listWebhooks();
    assert.equal(stub.state.requests.at(-1).headers['stripe-version'], API_VERSION);
  });
});

describe('the command', () => {
  const script = path.join(ROOT, 'scripts', 'stripe-setup.mjs');
  const cli = (args, env = {}) =>
    run(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...env } }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (e) => ({ code: e.code, out: `${e.stdout}${e.stderr}` }),
    );

  test('a key on the command line is refused, and said to be exposed', async () => {
    for (const args of [['sk_live_abcdefgh'], ['--key=sk_test_abcdefgh'], ['whsec_abcdefgh']]) {
      const r = await cli(args);
      assert.equal(r.code, 2);
      assert.match(r.out, /shell's history/);
      assert.match(r.out, /roll it/);
      assert.ok(!r.out.includes('abcdefgh'));
    }
  });

  test('an option it does not know is refused rather than ignored', async () => {
    assert.equal((await cli(['--chekc'])).code, 2);
  });

  test('with no terminal and no key, it says how to give one and changes nothing', async () => {
    const r = await cli([], { STRIPE_API_URL: stub.url });
    assert.equal(r.code, 1);
    assert.match(r.out, /no terminal to ask on/);
  });
});
