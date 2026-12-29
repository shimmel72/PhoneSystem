import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * A production server says which carrier features it is only simulating.
 *
 * Every carrier integration has a simulated driver and it is the default. A
 * simulated E911 registration registers nothing and shows the address as
 * registered; a simulated number order invents a number. Start-up warned
 * about the switch and about texting and nothing else, so a production
 * server could run with E911, caller name, porting, fax and transcription
 * all simulated, start without a word, and show nothing in the portal.
 *
 * What is pinned here: one report that agrees with the drivers actually
 * chosen, a line per simulated provider at start-up that never stops the
 * server, a route only platform staff can read, a banner only they are shown,
 * and a doctor check that fails on E911 once there are accounts.
 */

const ROOT = path.join(import.meta.dirname, '..');
const REPO = path.join(ROOT, '..');
const run = promisify(execFile);

// Before the modules below are loaded: they reach the database module, which
// opens whatever DB_PATH names the moment it is imported.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-report-'));
process.env.DB_PATH = path.join(scratch, 'unit.db');

const { providerReport, simulatedWarnings, doctorFindings, isProduction, e911Unsent, unsentLine, warningLine } =
  await import('../src/lib/provider-report.js');
const preflightModule = await import('../src/lib/preflight.js');
const { preflight } = preflightModule;

after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A real deployment, as docs/deploy-centos10.md has it. */
const PROD = { NODE_ENV: 'production', DEMO_MODE: 'false' };

const ALL = ['e911', 'numbers', 'switch', 'trunks', 'sms', 'porting', 'cnam', 'fax', 'transcription'];

/** Everything live, the way a finished production server is configured. */
const LIVE = {
  TELNYX_API_KEY: 'KEY-not-a-real-one',
  E911_PROVIDER: 'telnyx',
  NUMBER_PROVIDER: 'telnyx',
  ASTERISK_DRIVER: 'ami',
  TRUNK_PROVIDER: 'telnyx',
  SMS_PROVIDER: 'telnyx',
  PORTING_PROVIDER: 'telnyx',
  CNAM_PROVIDER: 'telnyx',
  FAX_PROVIDER: 'telnyx',
  TRANSCRIPTION_PROVIDER: 'telnyx',
};

const states = (env) => Object.fromEntries(providerReport(env).providers.map((p) => [p.key, p.state]));
const simulatedKeys = (env) => providerReport(env).simulated.map((p) => p.key);
const one = (env, key) => providerReport(env).providers.find((p) => p.key === key);

describe('which carrier features are simulated', () => {
  test('with nothing set every provider is simulated, and on a laptop that is not a fault', () => {
    const report = providerReport({});
    assert.deepEqual(report.providers.map((p) => p.key), ALL);
    for (const p of report.providers) assert.equal(p.state, 'simulated', p.key);
    // Not production, so nothing is reported as wrong: the demo has to run
    // with no configuration at all.
    assert.equal(report.production, false);
    assert.equal(report.applies, false);
    assert.deepEqual(report.simulated, []);
    assert.deepEqual(simulatedWarnings({}), []);
  });

  test('on a production server with nothing set, all nine are listed, E911 first and marked', () => {
    const report = providerReport(PROD);
    assert.equal(report.production, true);
    assert.equal(report.applies, true);
    assert.deepEqual(report.simulated.map((p) => p.key), ALL);
    assert.equal(report.simulated[0].key, 'e911');
    // E911 is the only serious one.
    assert.deepEqual(report.simulated.filter((p) => p.serious).map((p) => p.key), ['e911']);
    // Each says what it means for a customer and what to set, in words.
    for (const p of report.simulated) {
      assert.ok(p.meaning.length > 40, `${p.key} does not say what simulated means`);
      assert.match(p.fix, new RegExp(p.setting), `${p.key} does not name the setting to change`);
      assert.match(p.fix, /server\/\.env/);
      assert.match(p.because, /unset/);
    }
    assert.match(report.simulated[0].meaning, /911 call would arrive with no\s+location/);
  });

  test('either half of the production rule counts, as isProduction() has always had it', () => {
    assert.equal(isProduction({ NODE_ENV: 'production' }), true);
    assert.equal(isProduction({ DEMO_MODE: 'false' }), true);
    assert.equal(isProduction({}), false);
    assert.equal(preflightModule.isProduction, isProduction, 'preflight exports a different rule');
    assert.deepEqual(simulatedKeys({ NODE_ENV: 'production' }), ALL);
    assert.deepEqual(simulatedKeys({ DEMO_MODE: 'false' }), ALL);
  });

  test('a Telnyx key on its own turns on texting and nothing else', () => {
    // Texting is the one driver that defaults to Telnyx wherever a key is
    // set. Every other provider stays simulated until its own line says so --
    // which is exactly the server that pasted a key into .env and stopped.
    const env = { ...PROD, TELNYX_API_KEY: 'KEY123' };
    assert.equal(states(env).sms, 'live');
    assert.deepEqual(simulatedKeys(env), ALL.filter((k) => k !== 'sms'));
  });

  test('each provider set to simulated by name is simulated', () => {
    const env = {
      ...PROD,
      TELNYX_API_KEY: 'KEY123',
      E911_PROVIDER: 'simulated',
      NUMBER_PROVIDER: 'simulated',
      ASTERISK_DRIVER: 'mock',
      TRUNK_PROVIDER: 'simulated',
      // Honoured as written even with a key present.
      SMS_PROVIDER: 'simulated',
      PORTING_PROVIDER: 'simulated',
      CNAM_PROVIDER: 'simulated',
      FAX_PROVIDER: 'simulated',
      TRANSCRIPTION_PROVIDER: 'simulated',
    };
    assert.deepEqual(simulatedKeys(env), ALL);
    assert.equal(one(env, 'e911').because, 'E911_PROVIDER is "simulated"');
    assert.equal(one(env, 'e911').value, 'simulated');
    // Asked for with a stray space, it is still what was asked for -- not a
    // name the portal has no driver for.
    assert.equal(
      one({ ...PROD, TELNYX_API_KEY: 'KEY123', SMS_PROVIDER: ' Simulated ' }, 'sms').because,
      'SMS_PROVIDER is " Simulated "',
    );
  });

  test('each provider goes live on its own setting, and only that one does', () => {
    const turnsOn = {
      e911: { E911_PROVIDER: 'telnyx' },
      // Trunks follow the number provider when they have no setting.
      numbers: { NUMBER_PROVIDER: 'telnyx' },
      switch: { ASTERISK_DRIVER: 'ami' },
      trunks: { TRUNK_PROVIDER: 'telnyx' },
      sms: { SMS_PROVIDER: 'telnyx' },
      porting: { PORTING_PROVIDER: 'telnyx' },
      cnam: { CNAM_PROVIDER: 'telnyx' },
      fax: { FAX_PROVIDER: 'telnyx' },
      transcription: { TRANSCRIPTION_PROVIDER: 'openai' },
    };
    for (const [key, setting] of Object.entries(turnsOn)) {
      const got = states({ ...PROD, ...setting });
      const expected = new Set([key, ...(key === 'numbers' ? ['trunks'] : [])]);
      for (const k of ALL) {
        assert.equal(got[k], expected.has(k) ? 'live' : 'simulated', `${k} with ${JSON.stringify(setting)}`);
      }
    }
  });

  test('a finished production server has nothing to report', () => {
    const report = providerReport({ ...PROD, ...LIVE });
    for (const p of report.providers) assert.equal(p.state, 'live', p.key);
    assert.equal(report.applies, true);
    assert.deepEqual(report.simulated, []);
    assert.deepEqual(simulatedWarnings({ ...PROD, ...LIVE }), []);
  });

  test('the spellings each factory accepts are the ones the report accepts', () => {
    // Upper case is fine everywhere. A stray space is fine only where the
    // factory trims -- the switch, trunks and texting -- and is the simulated
    // driver everywhere else, which is the case worth being told about.
    const env = {
      ...PROD,
      TELNYX_API_KEY: 'KEY123',
      E911_PROVIDER: 'TELNYX',
      CNAM_PROVIDER: 'Telnyx',
      NUMBER_PROVIDER: 'telnyx ',
      ASTERISK_DRIVER: ' AMI ',
      TRUNK_PROVIDER: ' Telnyx ',
      SMS_PROVIDER: ' Telnyx ',
    };
    const got = states(env);
    assert.equal(got.e911, 'live');
    assert.equal(got.cnam, 'live');
    assert.equal(got.switch, 'live');
    assert.equal(got.trunks, 'live');
    assert.equal(got.sms, 'live');
    assert.equal(got.numbers, 'simulated');
    assert.match(one(env, 'numbers').because, /NUMBER_PROVIDER is "telnyx ", which is not a driver/);
  });

  test('a misspelt driver is the simulated one, and the report says that is why', () => {
    const env = { ...PROD, TELNYX_API_KEY: 'KEY123', E911_PROVIDER: 'telnix' };
    const e911 = one(env, 'e911');
    assert.equal(e911.state, 'simulated');
    assert.match(e911.because, /E911_PROVIDER is "telnix", which is not a driver this portal has/);
    assert.equal(providerReport(env).simulated[0].key, 'e911');
  });

  test('a line left blank is the simulated driver, not a live one', () => {
    const env = { ...PROD, E911_PROVIDER: '', NUMBER_PROVIDER: '', PORTING_PROVIDER: '', CNAM_PROVIDER: '' };
    assert.deepEqual(simulatedKeys(env), ALL);
    // And preflight no longer reads the blank as a live provider with no key,
    // which stopped a production server over a provider that was never going
    // to call the carrier.
    const res = preflight({ ...env, JWT_SECRET: 'x'.repeat(40) });
    assert.deepEqual(res.unsafe, []);
    assert.ok(!res.incomplete.some((l) => /NUMBER_PROVIDER is live/.test(l)));
  });

  test('the older PORTING_DRIVER name is still honoured, and the newer one wins', () => {
    assert.equal(states({ ...PROD, PORTING_DRIVER: 'telnyx' }).porting, 'live');
    assert.equal(states({ ...PROD, PORTING_DRIVER: 'telnyx', PORTING_PROVIDER: 'simulated' }).porting, 'simulated');
    assert.match(one({ ...PROD, PORTING_DRIVER: 'simulated' }, 'porting').because, /PORTING_DRIVER \(the older name/);
  });

  test('trunks follow the number provider only when they have no setting of their own', () => {
    assert.equal(states({ ...PROD, NUMBER_PROVIDER: 'telnyx' }).trunks, 'live');
    assert.equal(states({ ...PROD, NUMBER_PROVIDER: 'telnyx', TRUNK_PROVIDER: 'simulated' }).trunks, 'simulated');
    assert.equal(states({ ...PROD, NUMBER_PROVIDER: 'simulated', TRUNK_PROVIDER: 'telnyx' }).trunks, 'live');
    assert.match(one({ ...PROD, NUMBER_PROVIDER: 'simulated' }, 'trunks').because, /follows NUMBER_PROVIDER/);
  });

  test('switched off is not simulated, and is not reported', () => {
    // Texting and transcription can be deliberately off. That is a decision,
    // and a banner that never went away over it would teach people to ignore
    // the banner.
    for (const env of [
      { SMS_PROVIDER: 'off', TRANSCRIPTION_PROVIDER: 'off' },
      { SMS_PROVIDER: 'none', TRANSCRIPTION_PROVIDER: 'none' },
      // A custom transcriber with nowhere to send the audio is not configured.
      { SMS_PROVIDER: 'off', TRANSCRIPTION_PROVIDER: 'custom' },
    ]) {
      const got = states({ ...PROD, ...env });
      assert.equal(got.sms, 'off', JSON.stringify(env));
      assert.equal(got.transcription, 'off', JSON.stringify(env));
      const keys = simulatedKeys({ ...PROD, ...env });
      assert.ok(!keys.includes('sms') && !keys.includes('transcription'));
    }
    // With somewhere to send it, it is live.
    assert.equal(
      states({ TRANSCRIPTION_PROVIDER: 'custom', TRANSCRIPTION_URL: 'http://127.0.0.1:8080/v1/audio/transcriptions' })
        .transcription,
      'live',
    );
  });

  test('in demo mode nothing is reported, whatever is simulated', () => {
    for (const env of [
      { DEMO_MODE: 'true' },
      // Refused at start-up for other reasons, and still the demo.
      { DEMO_MODE: 'true', NODE_ENV: 'production' },
    ]) {
      const report = providerReport(env);
      assert.equal(report.demo, true);
      assert.equal(report.applies, false);
      assert.deepEqual(report.simulated, []);
      // The states themselves are still told truthfully.
      assert.equal(report.providers.find((p) => p.key === 'e911').state, 'simulated');
    }
  });

  test('a server started by the test runner is not reported on', () => {
    // Dozens of suites start a server with DEMO_MODE=false and the default
    // drivers. `node --test` marks every process it starts, and a server a
    // test starts inherits the mark.
    const report = providerReport({ ...PROD, NODE_TEST_CONTEXT: 'child-v8' });
    assert.equal(report.production, true);
    assert.equal(report.applies, false);
    assert.deepEqual(report.simulated, []);
    assert.deepEqual(simulatedWarnings({ ...PROD, NODE_TEST_CONTEXT: 'child-v8' }), []);
  });

  test('the advice never walks somebody into a server that will not start', () => {
    // A live carrier provider with no key is the one thing preflight refuses
    // to start on. "Set E911_PROVIDER=telnyx" followed to the letter on a
    // server with no key would turn this warning into an outage.
    const bare = one(PROD, 'e911');
    assert.match(bare.fix, /TELNYX_API_KEY at the same time/);
    assert.match(bare.fix, /refuses to start/);
    const followed = preflight({ ...PROD, JWT_SECRET: 'x'.repeat(40), E911_PROVIDER: 'telnyx' });
    assert.ok(followed.unsafe.some((l) => /TELNYX_API_KEY/.test(l)), 'the refusal this advice warns about is gone');

    // With a key already there, the advice is one setting.
    const keyed = one({ ...PROD, TELNYX_API_KEY: 'KEY123' }, 'e911');
    assert.equal(keyed.fix, 'Set E911_PROVIDER=telnyx in server/.env and restart the portal.');
  });

  test('it describes any environment and never throws', () => {
    for (const env of [
      {},
      { E911_PROVIDER: undefined, SMS_PROVIDER: null },
      { E911_PROVIDER: 1, NUMBER_PROVIDER: true, TRUNK_PROVIDER: 7, SMS_PROVIDER: 0, ASTERISK_DRIVER: {} },
      { ...PROD, TRANSCRIPTION_PROVIDER: '__proto__', SMS_PROVIDER: 'constructor' },
      { ...PROD, E911_PROVIDER: 'x'.repeat(5000) },
    ]) {
      const report = providerReport(env);
      assert.equal(report.providers.length, ALL.length);
      simulatedWarnings(env);
    }
    // A value somebody pasted by mistake is not echoed at length.
    assert.ok(one({ ...PROD, E911_PROVIDER: 'x'.repeat(5000) }, 'e911').value.length <= 40);
  });
});

/**
 * The report's rules are copies of each factory's, because each service
 * decides its own driver. This is what stops a copy drifting: the real
 * factories are started under each environment and asked what they chose.
 */
describe('the report against the drivers the services actually choose', () => {
  const ENVIRONMENTS = {
    'nothing set': {},
    'a key and nothing else': { TELNYX_API_KEY: 'KEY123' },
    'everything simulated by name': {
      TELNYX_API_KEY: 'KEY123',
      E911_PROVIDER: 'simulated', NUMBER_PROVIDER: 'simulated', TRUNK_PROVIDER: 'simulated',
      SMS_PROVIDER: 'simulated', PORTING_PROVIDER: 'simulated', CNAM_PROVIDER: 'simulated',
      FAX_PROVIDER: 'simulated', TRANSCRIPTION_PROVIDER: 'simulated',
    },
    'everything live': LIVE,
    'capitals and stray spaces': {
      TELNYX_API_KEY: 'KEY123',
      E911_PROVIDER: 'TELNYX', CNAM_PROVIDER: 'Telnyx', NUMBER_PROVIDER: 'telnyx ', TRUNK_PROVIDER: ' Telnyx ',
      SMS_PROVIDER: ' Telnyx ', PORTING_PROVIDER: ' telnyx', FAX_PROVIDER: 'Telnyx', TRANSCRIPTION_PROVIDER: 'OpenAI',
    },
    'the older porting name, trunks following numbers': {
      TELNYX_API_KEY: 'KEY123', PORTING_DRIVER: 'telnyx', NUMBER_PROVIDER: 'telnyx',
    },
    'trunks set apart from numbers': {
      TELNYX_API_KEY: 'KEY123', NUMBER_PROVIDER: 'telnyx', TRUNK_PROVIDER: 'simulated',
    },
    'switched off': { TELNYX_API_KEY: 'KEY123', SMS_PROVIDER: 'off', TRANSCRIPTION_PROVIDER: 'off' },
    'names this portal has no driver for': {
      TELNYX_API_KEY: 'KEY123',
      E911_PROVIDER: 'bandwidth', CNAM_PROVIDER: 'telnix', NUMBER_PROVIDER: 'twilio', FAX_PROVIDER: 'on',
      PORTING_PROVIDER: 'true', SMS_PROVIDER: 'twilio', TRANSCRIPTION_PROVIDER: 'none',
    },
    'blank lines, with a key': {
      TELNYX_API_KEY: 'KEY123',
      E911_PROVIDER: '', CNAM_PROVIDER: '', NUMBER_PROVIDER: '', TRUNK_PROVIDER: '', SMS_PROVIDER: '',
      PORTING_PROVIDER: '', PORTING_DRIVER: 'telnyx', FAX_PROVIDER: '', TRANSCRIPTION_PROVIDER: '',
    },
    'a custom transcriber with nowhere to send to': { TRANSCRIPTION_PROVIDER: 'custom' },
    'a custom transcriber on this host': {
      TRANSCRIPTION_PROVIDER: 'custom', TRANSCRIPTION_URL: 'http://127.0.0.1:8080/v1/audio/transcriptions',
    },
    // Set to Telnyx with no key: the number factory refuses to build a
    // driver at all, which is live and broken rather than simulated.
    'live with no key': { NUMBER_PROVIDER: 'telnyx', E911_PROVIDER: 'telnyx', SMS_PROVIDER: 'telnyx' },
  };

  // Asked in the child, both halves from the same environment: whatever a
  // server/.env on this machine adds, the report and the factories see it
  // alike, and it is their agreement that is being tested.
  const ASK = `
    const { providerReport } = await import('./src/lib/provider-report.js');
    const { emergencyProvider } = await import('./src/services/telnyx.js');
    const { numberProvider } = await import('./src/services/number-provider.js');
    const { trunkProvider } = await import('./src/services/trunk-provider.js');
    const { smsProvider } = await import('./src/services/sms-provider.js');
    const { porting } = await import('./src/services/porting.js');
    const { cnamProvider } = await import('./src/services/cnam-provider.js');
    const { faxProvider } = await import('./src/services/fax-provider.js');
    const { transcriptionProvider } = await import('./src/services/transcription.js');
    // A stand-in is a Simulated* class, "off" is the bare not-configured
    // object, and anything else is a driver that talks to somebody. A factory
    // that refuses to build one was asked for a live driver it cannot have.
    const chose = (factory) => {
      let driver;
      try { driver = factory(); } catch { return 'live'; }
      if (driver.constructor === Object) return 'off';
      return /^Simulated/.test(driver.constructor.name) ? 'simulated' : 'live';
    };
    const factories = {
      e911: chose(emergencyProvider), numbers: chose(numberProvider), trunks: chose(trunkProvider),
      sms: chose(smsProvider), porting: chose(porting), cnam: chose(cnamProvider), fax: chose(faxProvider),
      transcription: chose(transcriptionProvider),
    };
    const report = Object.fromEntries(providerReport().providers.map((p) => [p.key, p.state]));
    console.log('RESULT ' + JSON.stringify({ factories, report }));
    process.exit(0);`;

  let answers;

  before(async () => {
    const names = Object.keys(ENVIRONMENTS);
    const results = await Promise.all(
      names.map((name, i) =>
        run(process.execPath, ['--input-type=module', '-e', ASK], {
          cwd: ROOT,
          // Built up from nothing, so a provider setting in the shell that
          // ran the suite does not leak into "nothing set".
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME ?? '',
            DB_PATH: path.join(scratch, `factories-${i}.db`),
            ...ENVIRONMENTS[name],
          },
        }),
      ),
    );
    answers = Object.fromEntries(
      names.map((name, i) => {
        const line = results[i].stdout.split('\n').find((l) => l.startsWith('RESULT '));
        assert.ok(line, `${name}: the child said nothing\n${results[i].stdout}\n${results[i].stderr}`);
        return [name, JSON.parse(line.slice('RESULT '.length))];
      }),
    );
  });

  for (const name of Object.keys(ENVIRONMENTS)) {
    test(`agrees: ${name}`, () => {
      const { factories, report } = answers[name];
      for (const [key, chosen] of Object.entries(factories)) {
        assert.equal(report[key], chosen, `${key}: the report says ${report[key]} and the service chose ${chosen}`);
      }
    });
  }

  test('and the comparison saw every provider both ways, so it could have failed', () => {
    for (const key of ALL.filter((k) => k !== 'switch')) {
      const seen = new Set(Object.values(answers).map((a) => a.factories[key]));
      assert.ok(seen.has('simulated') && seen.has('live'), `${key} was only ever ${[...seen].join(', ')}`);
    }
    assert.equal(answers['switched off'].factories.sms, 'off');
    assert.equal(answers['switched off'].factories.transcription, 'off');
  });

  test('the switch is read through the same function its factory uses', () => {
    // No copy to drift here: driverKind() is the factory's own rule.
    const source = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'provider-report.js'), 'utf8');
    assert.match(source, /import \{ driverKind \} from '\.\.\/services\/asterisk\.js';/);
    assert.match(source, /driverKind\(env\) === 'ami'/);
  });
});

describe('what start-up says about it', () => {
  const SAFE = { ...PROD, JWT_SECRET: 'x'.repeat(48), CORS_ORIGIN: 'https://portal.example.com' };
  const said = (env) => preflight(env).incomplete.filter((l) => /simulated on a production server/i.test(l));

  test('one line per simulated provider, E911 first and marked as the serious one', () => {
    const lines = said(SAFE);
    assert.equal(lines.length, ALL.length);
    assert.match(lines[0], /^SERIOUS -- E911 is SIMULATED on a production server: E911_PROVIDER is unset/);
    assert.match(lines[0], /911 call would arrive with no location/);
    assert.match(lines[0], /Set E911_PROVIDER=telnyx/);
    // Only the one is marked, or the mark means nothing.
    assert.equal(lines.filter((l) => /SERIOUS/.test(l)).length, 1);
    for (const setting of [
      'NUMBER_PROVIDER', 'ASTERISK_DRIVER', 'TRUNK_PROVIDER', 'SMS_PROVIDER', 'PORTING_PROVIDER',
      'CNAM_PROVIDER', 'FAX_PROVIDER', 'TRANSCRIPTION_PROVIDER',
    ]) {
      assert.equal(lines.filter((l) => l.includes(`${setting} is unset`)).length, 1, setting);
    }
  });

  test('they are warnings: nothing about a simulated provider is ever a reason not to start', () => {
    // The owner's live server starts today whatever its .env says about
    // these, and it has to start tomorrow.
    for (const env of [
      SAFE,
      { ...SAFE, TELNYX_API_KEY: 'KEY123' },
      { ...SAFE, E911_PROVIDER: 'simulated', FAX_PROVIDER: 'nonsense', TRANSCRIPTION_PROVIDER: '' },
      { ...SAFE, E911_PROVIDER: '', NUMBER_PROVIDER: '', CNAM_PROVIDER: '', PORTING_PROVIDER: '' },
    ]) {
      const res = preflight(env);
      assert.deepEqual(res.unsafe, [], JSON.stringify(env));
      assert.ok(res.incomplete.some((l) => /E911 is SIMULATED/.test(l)));
    }
  });

  test('a fault in the report itself is a line in the log, never a server that did not start', () => {
    // Nothing a real .env can hold does this -- every value there is a string
    // -- which is the point: the guard is for the fault nobody thought of.
    const hostile = { toString() { throw new Error('unreadable'); } };
    assert.throws(() => providerReport({ ...SAFE, FAX_PROVIDER: hostile }));
    let res;
    assert.doesNotThrow(() => { res = preflight({ ...SAFE, FAX_PROVIDER: hostile }); });
    assert.deepEqual(res.unsafe, []);
    assert.equal(res.incomplete.filter((l) => /Could not work out which carrier providers are simulated/.test(l)).length, 1);
    assert.deepEqual(said({ ...SAFE, FAX_PROVIDER: hostile }), []);
  });

  test('a finished server, the demo and a laptop are told nothing', () => {
    assert.deepEqual(said({ ...SAFE, ...LIVE, TELNYX_PUBLIC_KEY: 'k', TELNYX_OUTBOUND_VOICE_PROFILE_ID: 'p' }), []);
    assert.deepEqual(said({ JWT_SECRET: 'x'.repeat(48), DEMO_MODE: 'true' }), []);
    assert.deepEqual(said({ JWT_SECRET: 'x'.repeat(48) }), []);
    assert.deepEqual(said({ ...SAFE, NODE_TEST_CONTEXT: 'child-v8' }), []);
  });

  test('simulated numbers beside a key are said once, not twice', () => {
    // The older line -- a key set and numbers not using it -- is still said
    // where it always was. On a production server the simulated-provider
    // line already names NUMBER_PROVIDER, and two lines about one setting
    // read as two problems.
    const laptop = preflight({ JWT_SECRET: 'x'.repeat(48), TELNYX_API_KEY: 'KEY123' }).incomplete;
    assert.equal(laptop.filter((l) => /not talking to Telnyx/.test(l)).length, 1);

    const production = preflight({ ...SAFE, TELNYX_API_KEY: 'KEY123' }).incomplete;
    assert.equal(production.filter((l) => /not talking to Telnyx/.test(l)).length, 0);
    assert.equal(production.filter((l) => /NUMBER_PROVIDER/.test(l) && /Phone numbers is simulated/.test(l)).length, 1);
  });

  test('a real switch is still never called simulated', () => {
    for (const spelling of ['ami', 'AMI', ' ami ']) {
      const lines = said({ ...SAFE, ASTERISK_DRIVER: spelling });
      assert.ok(!lines.some((l) => /simulated switch/.test(l)), spelling);
    }
    assert.ok(said(SAFE).some((l) => /simulated switch/.test(l)));
  });
});

describe('what the doctor makes of it', () => {
  const levels = (findings) => Object.fromEntries(findings.map((f) => [f.name, f.level]));

  test('E911 simulated on a production server with accounts fails; the others warn', () => {
    const findings = doctorFindings(providerReport(PROD), { accounts: 3 });
    const got = levels(findings);
    assert.equal(got['Simulated: E911'], 'bad');
    assert.equal(findings.filter((f) => f.level === 'bad').length, 1);
    assert.equal(findings.filter((f) => f.level === 'warn').length, ALL.length - 1);
    const e911 = findings.find((f) => f.name === 'Simulated: E911');
    assert.match(e911.detail, /3 account\(s\) are in service/);
    // Every finding carries the setting to change.
    for (const f of findings) assert.match(f.fix, /server\/\.env/, f.name);
  });

  test('with no accounts yet it is a thing to finish, not a failure', () => {
    const findings = doctorFindings(providerReport(PROD), { accounts: 0 });
    assert.equal(levels(findings)['Simulated: E911'], 'warn');
    assert.equal(findings.filter((f) => f.level === 'bad').length, 0);
  });

  test('E911 live leaves only warnings, and everything live is one line saying so', () => {
    const partly = doctorFindings(providerReport({ ...PROD, TELNYX_API_KEY: 'k', E911_PROVIDER: 'telnyx' }), {
      accounts: 3,
    });
    assert.equal(partly.filter((f) => f.level === 'bad').length, 0);
    assert.ok(partly.every((f) => f.level === 'warn'));

    const done = doctorFindings(providerReport({ ...PROD, ...LIVE }), { accounts: 3 });
    assert.equal(done.length, 1);
    assert.equal(done[0].level, 'ok');
    assert.match(done[0].detail, /none simulated/);
  });

  test('off a production server it passes, and says what it read to decide that', () => {
    const laptop = doctorFindings(providerReport({}), { accounts: 3 });
    assert.deepEqual(laptop.map((f) => f.level), ['ok']);
    assert.match(laptop[0].detail, /NODE_ENV is not "production" and DEMO_MODE is not "false"/);

    const demo = doctorFindings(providerReport({ DEMO_MODE: 'true' }), { accounts: 3 });
    assert.deepEqual(demo.map((f) => f.level), ['ok']);
    assert.match(demo[0].detail, /DEMO_MODE is on/);
  });

  test('a provider another check already covers can be left to it', () => {
    const findings = doctorFindings(providerReport(PROD), { accounts: 1, skip: ['switch'] });
    assert.ok(!findings.some((f) => /switch/i.test(f.name)));
    assert.equal(findings.length, ALL.length - 1);
  });

  test('the doctor runs it, against the accounts in service', () => {
    const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
    assert.match(doctor, /await import\('\.\.\/server\/src\/lib\/provider-report\.js'\)/);
    assert.match(doctor, /const report = providerReport\(\);/);
    assert.match(doctor, /doctorFindings\(report, \{\s+accounts: tenants\.length,\s+skip: \['switch'\],/);
    // With the addresses going live left behind, counted in the database the
    // doctor already has open.
    assert.match(doctor, /e911Unsent: e911Unsent\(report, db\),/);
    // And a finding marked bad is reported as a failure, which is what makes
    // the doctor exit non-zero.
    assert.match(doctor, /if \(found\.level === 'bad'\) bad\(found\.name, found\.detail, found\.fix\);/);
    // The accounts it counts are the ones still in service.
    assert.match(doctor, /FROM tenants WHERE status != 'cancelled'/);
  });
});

/**
 * What going live leaves behind.
 *
 * The advice for a simulated E911 provider was one line: set it to telnyx and
 * restart. Followed to the letter, the provider list empties, the banner
 * goes, the doctor prints "none simulated" -- and every address registered
 * before then is still one the carrier was never sent, shown as registered
 * because the simulated driver's id is still on the row. These pin that the
 * advice says so, and that all three places keep counting those addresses
 * until each has been registered again.
 */
describe('addresses registered while E911 was simulated', () => {
  const E911_LIVE = { ...PROD, TELNYX_API_KEY: 'KEY-not-a-real-one', E911_PROVIDER: 'telnyx' };
  let db;

  before(async () => {
    const database = await import('../src/db/index.js');
    db = database.db;
    database.migrate();
    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','northwind')").run();
    const tenant = db.prepare('INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,status) VALUES (?,1,?,?,?,?)');
    tenant.run(1, 'Acme', 'acme', 'a.x', 'active');
    tenant.run(2, 'Globex', 'globex', 'g.x', 'active');
    tenant.run(3, 'Closed Co', 'closed', 'c.x', 'cancelled');
    const device = db.prepare("INSERT INTO devices (tenant_id,label,sip_username,sip_password) VALUES (?,?,?,'pw')");
    const location = db.prepare(
      `INSERT INTO e911_locations (tenant_id,device_id,street,city,state,postal_code,status,
                                   provider,provider_endpoint_id,sip_from_id)
       VALUES (?,?,'1 Main St','Cleveland','OH','44101',?,?,?,?)`,
    );
    const add = (tenantId, label, status, provider, endpoint) => {
      const id = device.run(tenantId, label, `u-${tenantId}-${label}`).lastInsertRowid;
      location.run(tenantId, id, status, provider, endpoint, endpoint ? `from-${label}` : '');
    };
    // Registered by the simulated driver: the ordinary case.
    add(1, 'desk', 'verified', 'simulated', 'sim-ep-desk');
    // Tried again once live and refused by the carrier: the row now carries
    // the carrier's name, and the simulated driver's id is still on it.
    add(1, 'lobby', 'rejected', 'telnyx', 'sim-ep-lobby');
    // Really registered.
    add(1, 'boardroom', 'verified', 'telnyx', '3fa85f64-5717-4562-b3fc-2c963f66afa6');
    // Saved and never registered, and one whose address changed since: the
    // portal already shows both as not registered.
    add(1, 'kitchen', 'unverified', '', '');
    add(1, 'warehouse', 'unverified', 'simulated', '');
    add(2, 'front', 'verified', 'simulated', 'sim-ep-front');
    // No phones in service.
    add(3, 'old', 'verified', 'simulated', 'sim-ep-old');
  });

  after(() => {
    // Left as it was found, for the suites below that read this database.
    for (const table of ['e911_locations', 'devices', 'tenants', 'resellers']) db.prepare(`DELETE FROM ${table}`).run();
  });

  test('the advice for E911 says the setting alone does not register anything', () => {
    const e911 = one(PROD, 'e911');
    assert.match(e911.afterwards, /register every 911 address again/);
    assert.match(e911.afterwards, /"Save & register with carrier"/);
    assert.match(e911.afterwards, /never sent to the carrier, and changing this setting does not send it/);
    // It follows the setting and the key, in every place that prints the fix.
    const line = warningLine(e911);
    assert.ok(line.indexOf('Set E911_PROVIDER=telnyx') < line.indexOf('TELNYX_API_KEY at the same time'));
    assert.ok(line.indexOf('TELNYX_API_KEY at the same time') < line.indexOf('register every 911 address again'));
    assert.match(simulatedWarnings(PROD)[0], /register every 911 address again/);
    const found = doctorFindings(providerReport(PROD), { accounts: 1 }).find((f) => f.name === 'Simulated: E911');
    assert.match(found.fix, /register every 911 address again/);
  });

  test('and the same is said of numbers, ports and caller-name listings', () => {
    for (const key of ['numbers', 'porting', 'cnam']) {
      assert.match(one(PROD, key).afterwards, /while this was simulated/, key);
      assert.match(warningLine(one(PROD, key)), /while this was simulated/, key);
    }
    // The ones with nothing to redo say nothing more than they did.
    for (const key of ['switch', 'trunks', 'sms', 'fax', 'transcription']) {
      const p = one(PROD, key);
      assert.equal(p.afterwards, '', key);
      assert.ok(warningLine(p).endsWith(p.fix), key);
    }
  });

  test('with E911 live they are counted, by account', () => {
    const found = e911Unsent(providerReport(E911_LIVE), db);
    assert.equal(found.addresses, 3);
    assert.deepEqual(found.accounts, [
      { id: 1, name: 'Acme', addresses: 2 },
      { id: 2, name: 'Globex', addresses: 1 },
    ]);
    assert.match(found.detail, /^3 911 address\(es\) on 2 account\(s\) were registered while E911 was simulated/);
    assert.match(found.detail, /the portal still shows each as registered/);
    assert.match(found.detail, /Acme \(2\), Globex \(1\)\.$/);
    assert.match(found.fix, /"Save & register with carrier"/);
    assert.match(found.fix, /"Check with carrier"/);
    assert.equal(found.problem, '');
    // A cancelled account has no phones in service to register.
    assert.doesNotMatch(found.detail, /Closed Co/);
  });

  test('an address registered again is no longer counted', () => {
    db.prepare("UPDATE e911_locations SET provider='telnyx', provider_endpoint_id='real-1' WHERE provider_endpoint_id='sim-ep-front'").run();
    try {
      const found = e911Unsent(providerReport(E911_LIVE), db);
      assert.equal(found.addresses, 2);
      assert.deepEqual(found.accounts.map((a) => a.name), ['Acme']);
    } finally {
      db.prepare("UPDATE e911_locations SET provider='simulated', provider_endpoint_id='sim-ep-front' WHERE provider_endpoint_id='real-1'").run();
    }
  });

  test('while E911 is still simulated the provider line says it, and this adds nothing', () => {
    for (const env of [PROD, { ...PROD, E911_PROVIDER: 'simulated' }, { ...PROD, TELNYX_API_KEY: 'k', E911_PROVIDER: 'telnix' }]) {
      const found = e911Unsent(providerReport(env), db);
      assert.equal(found.addresses, 0, JSON.stringify(env));
      assert.deepEqual(found.accounts, []);
    }
  });

  test('on a laptop, in the demo and under the test runner simulated registrations are what is meant to be there', () => {
    for (const env of [
      { TELNYX_API_KEY: 'k', E911_PROVIDER: 'telnyx' },
      { DEMO_MODE: 'true', TELNYX_API_KEY: 'k', E911_PROVIDER: 'telnyx' },
      { ...E911_LIVE, NODE_TEST_CONTEXT: 'child-v8' },
    ]) {
      assert.equal(e911Unsent(providerReport(env), db).addresses, 0, JSON.stringify(env));
    }
  });

  test('it never throws: a database it cannot read is a problem named, not a server that did not start', () => {
    const broken = { prepare() { throw new Error('no such table: e911_locations'); } };
    let found;
    assert.doesNotThrow(() => { found = e911Unsent(providerReport(E911_LIVE), broken); });
    assert.equal(found.addresses, 0);
    assert.equal(found.problem, 'no such table: e911_locations');
    assert.doesNotThrow(() => e911Unsent(providerReport(E911_LIVE), null));
    assert.doesNotThrow(() => e911Unsent(null, db));
    assert.doesNotThrow(() => e911Unsent(undefined, undefined));
  });

  test('a long list of accounts is cut short and says how many more', () => {
    const many = {
      prepare: () => ({ all: () => Array.from({ length: 15 }, (_, i) => ({ id: i + 1, name: `Account ${i + 1}`, addresses: 1 })) }),
    };
    const found = e911Unsent(providerReport(E911_LIVE), many);
    assert.equal(found.addresses, 15);
    assert.equal(found.accounts.length, 15);
    assert.match(found.detail, /Account 12 \(1\), and 3 more\.$/);
    assert.doesNotMatch(found.detail, /Account 13/);
  });

  test('start-up says it, first, and still starts', () => {
    const SAFE = { ...E911_LIVE, JWT_SECRET: 'x'.repeat(48), CORS_ORIGIN: 'https://portal.example.com' };
    const res = preflight(SAFE);
    assert.deepEqual(res.unsafe, []);
    const lines = res.incomplete.filter((l) => /never been sent to the carrier/.test(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0], unsentLine(e911Unsent(providerReport(SAFE), db)));
    assert.match(lines[0], /^SERIOUS -- 3 911 address\(es\) on 2 account\(s\)/);
    assert.match(lines[0], /"Save & register with carrier"/);
    // Ahead of the providers still simulated: it is the E911 line now.
    const firstProvider = res.incomplete.findIndex((l) => /is simulated on a production server/.test(l));
    assert.ok(firstProvider > res.incomplete.indexOf(lines[0]));
    assert.ok(!res.incomplete.some((l) => /E911 is SIMULATED/.test(l)));

    // Not said while E911 is simulated, in the demo, or to a test's server.
    for (const env of [
      { ...SAFE, E911_PROVIDER: 'simulated' },
      { JWT_SECRET: 'x'.repeat(48), DEMO_MODE: 'true', TELNYX_API_KEY: 'k', E911_PROVIDER: 'telnyx' },
      { ...SAFE, NODE_TEST_CONTEXT: 'child-v8' },
    ]) {
      assert.ok(!preflight(env).incomplete.some((l) => /never been sent to the carrier/.test(l)), JSON.stringify(env));
    }
  });

  test('the doctor fails on them, first, naming the accounts -- beside "none simulated"', () => {
    const report = providerReport({ ...PROD, ...LIVE });
    const findings = doctorFindings(report, { accounts: 3, e911Unsent: e911Unsent(report, db) });
    assert.deepEqual(findings.map((f) => f.level), ['bad', 'ok']);
    assert.equal(findings[0].name, 'E911 addresses never sent to the carrier');
    assert.match(findings[0].detail, /Acme \(2\), Globex \(1\)/);
    assert.match(findings[0].fix, /"Save & register with carrier"/);
    assert.match(findings[1].detail, /none simulated/);

    // With other providers still simulated it is one more finding, and the
    // only failure.
    const partly = providerReport(E911_LIVE);
    const mixed = doctorFindings(partly, { accounts: 3, e911Unsent: e911Unsent(partly, db) });
    assert.equal(mixed[0].level, 'bad');
    assert.equal(mixed.filter((f) => f.level === 'bad').length, 1);
    assert.equal(mixed.filter((f) => f.level === 'warn').length, partly.simulated.length);
    assert.ok(partly.simulated.length > 0);
  });

  test('the doctor says so when it could not count, and is unchanged when there are none', () => {
    const report = providerReport({ ...PROD, ...LIVE });
    const unread = doctorFindings(report, {
      accounts: 3,
      e911Unsent: e911Unsent(report, { prepare() { throw new Error('database is locked'); } }),
    });
    assert.deepEqual(unread.map((f) => f.level), ['warn', 'ok']);
    assert.match(unread[0].detail, /could not be counted \(database is locked\)/);

    const none = { prepare: () => ({ all: () => [] }) };
    assert.deepEqual(
      doctorFindings(report, { accounts: 3, e911Unsent: e911Unsent(report, none) }),
      doctorFindings(report, { accounts: 3 }),
    );
    // Off a production server the doctor's one line is all there is.
    const laptop = providerReport({});
    assert.deepEqual(
      doctorFindings(laptop, { accounts: 3, e911Unsent: e911Unsent(laptop, db) }).map((f) => f.level),
      ['ok'],
    );
  });
});

/**
 * A provider line that is neither "telnyx" nor "simulated" -- a misspelling.
 * Every factory runs the simulated driver for it and the report says so; two
 * older readers called it live, so one start-up log announced
 * NUMBER_PROVIDER as live and billing a few lines above the warning that
 * phone numbers were simulated.
 */
describe('a misspelt provider is not announced as live', () => {
  const SAFE = { ...PROD, JWT_SECRET: 'x'.repeat(48), CORS_ORIGIN: 'https://portal.example.com' };
  const KEYED = { ...SAFE, TELNYX_API_KEY: 'KEY123', TELNYX_PUBLIC_KEY: 'k' };

  test('start-up does not call misspelt numbers live beside the line calling them simulated', () => {
    for (const typed of ['telnix', 'Telnyx ', 'twilio']) {
      const { incomplete, unsafe } = preflight({ ...KEYED, NUMBER_PROVIDER: typed });
      assert.deepEqual(unsafe, [], typed);
      assert.ok(!incomplete.some((l) => /NUMBER_PROVIDER is live/.test(l)), typed);
      assert.equal(incomplete.filter((l) => /Phone numbers is simulated on a production server/.test(l)).length, 1, typed);
    }
  });

  test('and still says it when they really are', () => {
    for (const typed of ['telnyx', 'TELNYX']) {
      const { incomplete } = preflight({ ...KEYED, NUMBER_PROVIDER: typed });
      assert.equal(incomplete.filter((l) => /NUMBER_PROVIDER is live: searching shows real numbers/.test(l)).length, 1, typed);
      assert.ok(!incomplete.some((l) => /Phone numbers is simulated/.test(l)), typed);
    }
    // Off a production server too: the line was never a production-only one.
    const laptop = preflight({ JWT_SECRET: 'x'.repeat(48), TELNYX_API_KEY: 'k', NUMBER_PROVIDER: 'telnyx' }).incomplete;
    assert.equal(laptop.filter((l) => /NUMBER_PROVIDER is live/.test(l)).length, 1);
  });

  test('the missing webhook key is only raised for a provider that will really receive webhooks', () => {
    const noWebhookKey = { ...SAFE, TELNYX_API_KEY: 'KEY123' };
    const said = (env) => preflight(env).incomplete.filter((l) => /TELNYX_PUBLIC_KEY is unset/.test(l)).length;
    assert.equal(said({ ...noWebhookKey, CNAM_PROVIDER: 'telnix' }), 0);
    assert.equal(said({ ...noWebhookKey, CNAM_PROVIDER: 'telnyx' }), 1);
    assert.equal(said({ ...noWebhookKey, PORTING_DRIVER: 'telnyx' }), 1);
    assert.equal(said(noWebhookKey), 0);
  });

  test('what refuses to start is exactly what refused before', () => {
    // Deliberately left on its older rule: a misspelt provider with no key is
    // still refused, as it always was. Loosening that changes which servers
    // start, and is not something to change beside a wording fix.
    const refused = (env) => preflight(env).unsafe.filter((l) => /TELNYX_API_KEY is unset/.test(l)).length;
    assert.equal(refused({ ...SAFE, E911_PROVIDER: 'telnyx' }), 1);
    assert.equal(refused({ ...SAFE, E911_PROVIDER: 'telnix' }), 1);
    assert.equal(refused({ ...SAFE, E911_PROVIDER: 'simulated' }), 0);
    assert.equal(refused({ ...SAFE, E911_PROVIDER: '' }), 0);
    assert.equal(refused({ ...KEYED, E911_PROVIDER: 'telnix' }), 0);
  });

  test('if the report cannot be worked out, the older reading still stands in', () => {
    const hostile = { toString() { throw new Error('unreadable'); } };
    const { incomplete, unsafe } = preflight({ ...KEYED, NUMBER_PROVIDER: 'telnyx', FAX_PROVIDER: hostile });
    assert.deepEqual(unsafe, []);
    assert.equal(incomplete.filter((l) => /NUMBER_PROVIDER is live/.test(l)).length, 1);
  });

  test('/api/health takes live from the report, in the shape it always had', () => {
    const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
    assert.match(index, /import \{ providerReport \} from '\.\/lib\/provider-report\.js';/);
    assert.match(index, /const live = states \? states\[provider\] === 'live' : mode !== 'simulated';/);
    assert.match(index, /return \{ mode, live, configured: mode === 'simulated' \|\| key \};/);
    for (const line of [
      "e911: of('e911', 'E911_PROVIDER'),",
      "cnam: of('cnam', 'CNAM_PROVIDER'),",
      "porting: of('porting', 'PORTING_PROVIDER', 'PORTING_DRIVER'),",
      "numbers: of('numbers', 'NUMBER_PROVIDER'),",
    ]) assert.ok(index.includes(line), line);
    // And each name it asks for is one the report has.
    const keys = providerReport({}).providers.map((p) => p.key);
    for (const key of ['e911', 'cnam', 'porting', 'numbers']) assert.ok(keys.includes(key), key);
  });
});

/**
 * Over HTTP, on a server configured the way the reviewer found possible:
 * production, and every carrier feature simulated.
 */
describe('a production server with every provider simulated', () => {
  let proc;
  let demo;
  // The same server after its operator followed the advice for E911 -- and
  // mistyped the line for numbers while they were there.
  let live;
  let dir;
  const tokens = {};

  const SIMULATED = {
    TELNYX_API_KEY: '',
    E911_PROVIDER: 'simulated', NUMBER_PROVIDER: 'simulated', ASTERISK_DRIVER: 'mock',
    TRUNK_PROVIDER: 'simulated', SMS_PROVIDER: 'simulated', PORTING_PROVIDER: 'simulated',
    PORTING_DRIVER: '', CNAM_PROVIDER: 'simulated', FAX_PROVIDER: 'simulated',
    TRANSCRIPTION_PROVIDER: 'simulated',
  };

  // `door` is which sign-in: the portal's, or the app's. A customer's plain
  // user is a phone account and is turned away from the portal's before any
  // route is reached, so that one comes in the way it really does -- through
  // the app, whose token reaches the same API.
  const login = async (base, email, door = 'login') => {
    const res = await fetch(`${base}/auth/${door}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'test-password-1234' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, `${email}: ${body.error}`);
    return body.token;
  };

  const providers = async (base, token) => {
    const res = await fetch(`${base}/platform/providers`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simulated-'));
    const seed = (dbPath) =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { db, migrate } = await import('./src/db/index.js');
           migrate();
           const bcrypt = (await import('bcryptjs')).default;
           const pw = bcrypt.hashSync('test-password-1234', 4);
           db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','northwind')").run();
           db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
           const mk = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                                  VALUES (?,?,?,?,?,?)\`);
           mk.run('super@x.com','Sam Ops',pw,'super_admin',null,null);
           mk.run('rs@x.com','Rhea Solberg',pw,'reseller_admin',1,null);
           mk.run('tech@x.com','Theo Marsh',pw,'reseller_tech',1,null);
           mk.run('admin@acme.com','Talia Moreau',pw,'customer_admin',1,1);
           mk.run('user@acme.com','Dana Whitfield',pw,'customer_user',1,1);
           // Two phones whose 911 addresses were registered the only way this
           // server has ever been able to: by the simulated driver.
           const phone = db.prepare("INSERT INTO devices (tenant_id,label,sip_username,sip_password) VALUES (1,?,?,'pw')");
           const where = db.prepare(\`INSERT INTO e911_locations
               (tenant_id,device_id,street,city,state,postal_code,status,provider,provider_endpoint_id,sip_from_id)
             VALUES (1,?,'1 Main St','Cleveland','OH','44101','verified','simulated',?,?)\`);
           for (const label of ['desk','lobby']) {
             const id = phone.run(label, 'acme-' + label).lastInsertRowid;
             where.run(id, 'sim-ep-' + label, 'sim-from-' + label);
           }
           migrate();`,
        ],
        { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
      );
    seed(path.join(dir, 'production.db'));
    seed(path.join(dir, 'demo.db'));
    seed(path.join(dir, 'live.db'));

    const common = {
      JWT_SECRET: 'a'.repeat(48),
      SKIP_WEB_BUILD: '1',
      // Not a test about the second factor.
      MFA_REQUIRED: 'false',
      LOGIN_ACCOUNT_RATE_LIMIT: '200',
      AUTH_RATE_LIMIT: '200',
      // Something that must never appear in the answer.
      AMI_PASSWORD: 'ami-secret-that-must-not-leak',
      ...SIMULATED,
    };

    // The mark the test runner leaves on every process it starts is what
    // keeps other suites' servers quiet. This server is the one that is meant
    // to look like a real host, so it is started without it.
    const { NODE_TEST_CONTEXT: _mark, ...unmarked } = process.env;
    [proc, demo, live] = await Promise.all([
      startServer({
        cwd: ROOT,
        env: { ...unmarked, ...common, DB_PATH: path.join(dir, 'production.db'), NODE_ENV: 'production', DEMO_MODE: 'false' },
      }),
      startServer({
        cwd: ROOT,
        env: { ...unmarked, ...common, DB_PATH: path.join(dir, 'demo.db'), NODE_ENV: '', DEMO_MODE: 'true' },
      }),
      startServer({
        cwd: ROOT,
        env: {
          ...unmarked,
          ...common,
          DB_PATH: path.join(dir, 'live.db'),
          NODE_ENV: 'production',
          DEMO_MODE: 'false',
          TELNYX_API_KEY: 'KEY-not-a-real-one',
          TELNYX_PUBLIC_KEY: 'not-a-real-one-either',
          // Nothing here has a reason to call the carrier, and this is where
          // it would go if something did: nowhere.
          TELNYX_API_URL: 'http://127.0.0.1:9',
          E911_PROVIDER: 'telnyx',
          NUMBER_PROVIDER: 'telnix',
        },
      }),
    ]);

    for (const [who, email] of Object.entries({
      staff: 'super@x.com',
      reseller: 'rs@x.com',
      tech: 'tech@x.com',
      admin: 'admin@acme.com',
      user: 'user@acme.com',
    })) {
      tokens[who] = await login(proc.base, email, who === 'user' ? 'app/login' : 'login');
    }
  });

  after(() => {
    proc?.stop();
    demo?.stop();
    live?.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('it starts, and says so in the log: one line each, E911 first', async () => {
    // startServer only returns once /api/health has answered, so being here
    // at all is the server having started.
    const health = await fetch(`${proc.base}/health`);
    assert.equal(health.status, 200);

    const log = proc.output.join('');
    assert.doesNotMatch(log, /REFUSING TO START/);
    const lines = log.split('\n').filter((l) => /\[config\].*simulated on a production server/i.test(l));
    assert.equal(lines.length, ALL.length, log);
    assert.match(lines[0], /\[config\] SERIOUS -- E911 is SIMULATED on a production server: E911_PROVIDER is "simulated"/);
    assert.equal(lines.filter((l) => /SERIOUS/.test(l)).length, 1);
  });

  test('platform staff are told what is simulated, E911 first, with what to set', async () => {
    const res = await providers(proc.base, tokens.staff);
    assert.equal(res.status, 200, res.body.error);
    const { data } = res.body;
    assert.equal(data.production, true);
    assert.equal(data.applies, true);
    assert.deepEqual(data.simulated.map((p) => p.key), ALL);
    assert.equal(data.simulated[0].serious, true);
    for (const p of data.simulated) {
      assert.equal(typeof p.name, 'string');
      assert.match(p.fix, new RegExp(p.setting));
      assert.ok(p.meaning);
    }
    // Setting names and what they say; never a credential.
    assert.doesNotMatch(JSON.stringify(res.body), /ami-secret-that-must-not-leak|a{48}/);
  });

  test('a reseller and a customer are refused: the operator\'s configuration is not theirs to see', async () => {
    for (const who of ['reseller', 'tech', 'admin', 'user']) {
      const res = await providers(proc.base, tokens[who]);
      assert.equal(res.status, 403, `${who} was answered`);
      assert.equal(res.body.data, undefined);
      assert.doesNotMatch(JSON.stringify(res.body), /E911|simulated|PROVIDER/);
    }
  });

  test('and nobody is answered without a session', async () => {
    const res = await providers(proc.base, null);
    assert.equal(res.status, 401);
    assert.doesNotMatch(JSON.stringify(res.body), /E911|simulated|PROVIDER/);
  });

  test('in demo mode staff are answered with nothing to show', async () => {
    const res = await providers(demo.base, await login(demo.base, 'super@x.com'));
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.demo, true);
    assert.deepEqual(res.body.data.simulated, []);
    assert.doesNotMatch(demo.output.join(''), /simulated on a production server/i);
    // Simulated registrations are what the demo is made of.
    assert.equal(res.body.data.e911_unsent.addresses, 0);
    assert.doesNotMatch(demo.output.join(''), /never been sent to the carrier/);
  });

  test('while E911 is simulated its own line covers the addresses, with what to do after', async () => {
    const res = await providers(proc.base, tokens.staff);
    assert.equal(res.body.data.e911_unsent.addresses, 0);
    assert.match(res.body.data.simulated[0].afterwards, /register every 911 address again/);
    const log = proc.output.join('');
    assert.doesNotMatch(log, /never been sent to the carrier\. E911 is live now/);
    assert.match(log, /SERIOUS -- E911 is SIMULATED.*Then register every 911 address again/);
  });

  test('once E911 is live, the addresses registered before then are still reported', async () => {
    // The moment this exists for: the setting is right, the provider list no
    // longer has E911 in it, and nothing has changed for either phone.
    const log = live.output.join('');
    assert.doesNotMatch(log, /REFUSING TO START/);
    assert.doesNotMatch(log, /E911 is SIMULATED/);
    const lines = log.split('\n').filter((l) => /\[config\].*never been sent to the carrier/.test(l));
    assert.equal(lines.length, 1, log);
    assert.match(lines[0], /\[config\] SERIOUS -- 2 911 address\(es\) on 1 account\(s\) were registered while E911 was simulated/);
    assert.match(lines[0], /Acme \(2\)\./);

    const staff = await login(live.base, 'super@x.com');
    const res = await providers(live.base, staff);
    assert.equal(res.status, 200, res.body.error);
    const { data } = res.body;
    assert.ok(!data.simulated.some((p) => p.key === 'e911'));
    assert.equal(data.providers.find((p) => p.key === 'e911').state, 'live');
    assert.equal(data.e911_unsent.addresses, 2);
    assert.deepEqual(data.e911_unsent.accounts, [{ id: 1, name: 'Acme', addresses: 2 }]);
    assert.match(data.e911_unsent.detail, /the portal still shows each as registered/);
    assert.match(data.e911_unsent.fix, /"Save & register with carrier"/);
    assert.doesNotMatch(JSON.stringify(res.body), /KEY-not-a-real-one|not-a-real-one-either|ami-secret/);

    // Which accounts are affected is the operator's to know, and nobody
    // else's.
    for (const [email, door] of [['rs@x.com', 'login'], ['admin@acme.com', 'login'], ['user@acme.com', 'app/login']]) {
      const refused = await providers(live.base, await login(live.base, email, door));
      assert.equal(refused.status, 403, email);
      assert.doesNotMatch(JSON.stringify(refused.body), /Acme|unsent|carrier/);
    }
  });

  test('and they stop being reported as each one is registered with the real carrier', async () => {
    // What "Save & register with carrier" leaves on the row, written the way
    // the route writes it.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE e911_locations SET provider='telnyx', provider_endpoint_id='real-ep-1', sip_from_id='real-from-1' WHERE provider_endpoint_id='sim-ep-desk'").run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: path.join(dir, 'live.db') }, stdio: 'pipe' },
    );
    const res = await providers(live.base, await login(live.base, 'super@x.com'));
    assert.equal(res.body.data.e911_unsent.addresses, 1);
    assert.match(res.body.data.e911_unsent.detail, /^1 911 address\(es\) on 1 account\(s\)/);
  });

  test('/api/health calls a provider live only when its real driver runs', async () => {
    const health = async (base) => (await (await fetch(`${base}/health`)).json()).providers;

    // NUMBER_PROVIDER=telnix: the simulated driver runs, and this used to
    // answer live: true beside a banner saying phone numbers were simulated.
    const mistyped = await health(live.base);
    assert.deepEqual(mistyped.numbers, { mode: 'telnix', live: false, configured: true });
    assert.deepEqual(mistyped.e911, { mode: 'telnyx', live: true, configured: true });
    assert.deepEqual(mistyped.cnam, { mode: 'simulated', live: false, configured: true });
    assert.deepEqual(mistyped.porting, { mode: 'simulated', live: false, configured: true });
    // And start-up no longer says both things about the one setting.
    const log = live.output.join('');
    assert.doesNotMatch(log, /NUMBER_PROVIDER is live/);
    assert.match(log, /Phone numbers is simulated on a production server: NUMBER_PROVIDER is "telnix", which is not a driver this portal has/);

    // The rest of the answer is as it was.
    const simulated = await health(proc.base);
    for (const key of ['e911', 'cnam', 'porting', 'numbers']) {
      assert.deepEqual(simulated[key], { mode: 'simulated', live: false, configured: true }, key);
    }
    assert.deepEqual(Object.keys(simulated), [
      'telnyx_key', 'telnyx_webhook_key', 'e911', 'cnam', 'porting', 'numbers', 'fax', 'mail', 'public_base_url',
    ]);
    assert.deepEqual(simulated.fax, { mode: 'simulated' });
  });
});

describe('the banner', () => {
  const banner = fs.readFileSync(path.join(REPO, 'web', 'src', 'components', 'SimulatedBanner.tsx'), 'utf8');
  const layout = fs.readFileSync(path.join(REPO, 'web', 'src', 'components', 'Layout.tsx'), 'utf8');

  test('is drawn for platform staff and nobody else', () => {
    // The platform's own staff who may read the report: a full administrator, and
    // whichever of the narrower roles lib/platform-policy.js gives it to.
    assert.match(banner, /const isStaff = isPlatform && may\('GET \/api\/platform\/providers'\);/);
    // Nobody else's browser even asks...
    assert.match(banner, /enabled: isStaff,/);
    // ...and nothing is drawn for them, or when there is nothing to say.
    assert.match(banner, /if \(!user \|\| !isStaff \|\| \(simulated\.length === 0 && !unsent\)\) return null;/);
    // No other role is let in by name.
    assert.doesNotMatch(banner, /reseller_admin|reseller_tech|customer_admin|customer_user/);
  });

  test('reads the staff-only route, and only that', () => {
    assert.match(banner, /api<Report>\('\/platform\/providers'\)/);
    assert.equal(banner.match(/api</g).length, 1);
  });

  test('is at the top of every page, once', () => {
    assert.match(layout, /import \{ SimulatedBanner \} from '\.\/SimulatedBanner';/);
    assert.equal(layout.match(/<SimulatedBanner \/>/g).length, 1);
    // Above the page, below the header: before <main>, after </header>.
    assert.ok(layout.indexOf('<SimulatedBanner />') > layout.indexOf('</header>'));
    assert.ok(layout.indexOf('<SimulatedBanner />') < layout.indexOf('<main '));
  });

  test('can be hidden for the browser session only, so it comes back until it is fixed', () => {
    assert.match(banner, /sessionStorage\.setItem\(HIDDEN_KEY, mine\)/);
    assert.match(banner, /sessionStorage\.getItem\(HIDDEN_KEY\)/);
    // Anything that outlived the session would be a way to stop being told.
    assert.doesNotMatch(banner, /localStorage/);
    // And the dismissal is for this person and this list: a provider that
    // becomes simulated later is shown again.
    assert.match(banner, /if \(hidden === mine\) return null;/);
    assert.match(banner, /`\$\{userId\}:\$\{simulated\.map\(\(p\) => p\.key\)\.join\(','\)\}\$\{unsent > 0 \? ':e911-unsent' : ''\}`/);
  });

  test('stays after E911 is live while addresses registered before then were never sent', () => {
    // The moment the setting is corrected is the moment the list is empty.
    // A banner that went with it would be an all-clear for phones nothing
    // had changed for.
    assert.match(banner, /const unsent = data\?\.e911_unsent && data\.e911_unsent\.addresses > 0 \? data\.e911_unsent : null;/);
    assert.match(banner, /\{unsent && \(/);
    assert.match(banner, /911 addresses on this server were never sent to the carrier/);
    assert.match(banner, /\{unsent\.detail\}/);
    assert.match(banner, /\{unsent\.fix\}/);
    // Red, like E911 itself.
    assert.match(banner, /e911 \|\| unsent\s+\? 'border-red-200/);
    // And hiding it holds while there are any, not per address: each one
    // registered again must not bring it back.
    assert.match(banner, /signature\(user\.id, simulated, unsent\?\.addresses \?\? 0\)/);
    // Still the one staff-only route, and still nothing for anybody else.
    assert.equal(banner.match(/api</g).length, 1);
  });

  test('is asked for again when an address is registered, so the worklist it shows is not the one from an hour ago', () => {
    // The banner names the accounts left to do. It sits in the page frame,
    // which is never rebuilt as staff move between pages, and nothing refetches
    // on focus -- so the only thing that can take a finished account off the
    // list short of a reload is the action that finished it.
    // The address form the page opens, shared with the Devices and Profile
    // pages, which is where saving and registering are.
    const page = fs.readFileSync(path.join(REPO, 'web', 'src', 'components', 'e911.tsx'), 'utf8');
    const key = /queryKey: \['([a-z-]+)', user\?\.id\]/.exec(banner)?.[1];
    assert.equal(key, 'platform-providers');
    const list = /const invalidate = (\[\[.*\]\]);/.exec(page)?.[1] ?? '';
    assert.ok(list.includes(`['${key}']`), `saving or registering an address does not refresh the banner: ${list}`);
    // Both the save and the registration use that list.
    const editor = page.slice(page.indexOf('const invalidate = '));
    for (const action of ['const save = useAction({', 'const register = useAction({']) {
      const at = editor.indexOf(action);
      assert.ok(at > 0, `${action} is gone`);
      assert.match(editor.slice(at, editor.indexOf('});', at)), /^\s+invalidate,$/m);
    }
    // A prefix of the banner's key is enough for the query client to match it.
    assert.match(fs.readFileSync(path.join(REPO, 'web', 'src', 'lib', 'hooks.ts'), 'utf8'), /qc\.invalidateQueries\(\{ queryKey: key \}\)/);
    // And the banner no longer says its answer only changes at a restart.
    assert.doesNotMatch(banner, /It changes only when the server is restarted/);
  });

  test('says what changing the setting does not do', () => {
    assert.match(banner, /\{e911\.afterwards && <p className="mt-0\.5">\{e911\.afterwards\}<\/p>\}/);
    assert.match(banner, /\{p\.afterwards \? ` \$\{p\.afterwards\}` : ''\}/);
  });

  test('puts E911 first and apart from the rest', () => {
    assert.match(banner, /const e911 = simulated\.find\(\(p\) => p\.serious\);/);
    assert.match(banner, /E911 is simulated on this production server/);
    assert.ok(banner.indexOf('{e911 && (') < banner.indexOf('{rest.length > 0 && ('));
    // What to set is shown for each.
    assert.match(banner, /\{e911\.fix\}/);
    assert.match(banner, /\{p\.fix\}/);
  });

  test('folds the rest away behind one line that names them, and never E911 or the unsent addresses', () => {
    // With several providers simulated the banner took most of the screen on
    // every page. The list is closed until it is opened -- and the line left
    // showing still says which they are.
    const from = banner.indexOf('{rest.length > 0 && (');
    const rest = banner.slice(from, banner.indexOf('<p className="text-xs opacity-80">', from));
    assert.equal(banner.match(/<details/g).length, 1);
    assert.equal(banner.match(/<\/details>/g).length, 1);
    assert.match(rest, /<details>\s*<summary /);
    // Closed to begin with: nothing opens it but the person reading.
    assert.doesNotMatch(banner, /<details[^>]*\bopen\b/);
    const summary = rest.slice(rest.indexOf('<summary'), rest.indexOf('</summary>'));
    assert.match(summary, /\{e911 \? 'Also simulated:' : 'Simulated on this production server:'\}/);
    assert.match(summary, /\{rest\.map\(\(p\) => p\.name\)\.join\(', '\)\}/);
    assert.match(summary, /show what to set/);
    // What each means and what to set is inside it, not in the line.
    const list = rest.slice(rest.indexOf('</summary>'), rest.indexOf('</details>'));
    assert.match(list, /\{p\.meaning\}/);
    assert.match(list, /\{p\.fix\}/);
    assert.match(list, /\{p\.afterwards \? ` \$\{p\.afterwards\}` : ''\}/);
    assert.doesNotMatch(summary, /p\.meaning|p\.fix/);
    // E911 and the addresses never sent come before it and are outside it.
    const above = banner.slice(0, banner.indexOf('<details'));
    for (const shown of ['{e911.meaning}', '{e911.fix}', '{e911.afterwards}', '{unsent.detail}', '{unsent.fix}']) {
      assert.ok(above.includes(shown), `${shown} is not shown outright`);
      assert.ok(!rest.includes(shown), `${shown} is folded away`);
    }
  });
});

describe('the deployment guide', () => {
  const guide = fs.readFileSync(path.join(REPO, 'docs', 'deploy-centos10.md'), 'utf8');
  const goLive = guide.slice(guide.indexOf('## 9. Before you take real calls'), guide.indexOf('## 10. Upgrades'));

  test('lists every provider setting in the go-live checklist', () => {
    for (const p of providerReport({}).providers) {
      assert.ok(goLive.includes(`\`${p.setting}`), `${p.setting} is not in the go-live checklist`);
    }
  });

  test('and points at the banner and the doctor as the way to confirm', () => {
    assert.match(goLive, /banner at the top of every page/i);
    assert.match(goLive, /sudo node scripts\/asterisk-doctor\.mjs/);
    // E911 is the one called out, and the key is named before the advice
    // that needs it.
    assert.match(goLive, /`E911_PROVIDER=telnyx` — \*\*the serious one\.\*\*/);
    assert.match(goLive, /Set `TELNYX_API_KEY` \*\*before or with\*\*/);
  });

  test('says that going live sends nothing saved before, and how to register it again', () => {
    assert.match(goLive, /\*\*Every 911 address saved before that change is registered again\.\*\*/);
    assert.match(goLive, /\*Save & register with carrier\*/);
    assert.match(goLive, /\*Check with\s+carrier\*/);
    assert.match(goLive, /E911 addresses never sent to the carrier/);
    // No banner used to be offered as proof that nothing was simulated, which
    // was untrue of every address saved before the setting was changed.
    assert.doesNotMatch(goLive, /No banner means nothing is simulated/);
    assert.match(goLive, /does\s+not vouch for numbers, ports or caller-name listings/);

    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(example, /Going live sends nothing that was saved before/);
    assert.match(example, /"Save & register with carrier"/);
  });

  test('the example configuration says where a simulated provider is reported', () => {
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(example, /listed in a banner platform staff see/);
    assert.match(example, /asterisk-doctor\.mjs -- which FAILS on a simulated E911_PROVIDER/);
    // And every default in it is unchanged: the demo still runs on these.
    for (const line of ['E911_PROVIDER=simulated', 'CNAM_PROVIDER=simulated', 'NUMBER_PROVIDER=simulated',
      'FAX_PROVIDER=simulated', 'TRANSCRIPTION_PROVIDER=simulated', 'TRUNK_PROVIDER=simulated',
      'ASTERISK_DRIVER=mock', 'SMS_PROVIDER=telnyx']) {
      assert.match(example, new RegExp(`^${line}$`, 'm'), line);
    }
  });
});
