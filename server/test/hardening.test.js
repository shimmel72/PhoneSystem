import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What a review of the whole portal for vulnerabilities found, apart from
 * the configuration injection (config-injection.test.js). One section per
 * finding, each written to fail on the code as it was.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
let db;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardening-'));
  Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', JWT_SECRET: 'h'.repeat(48) });
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x'),(2,2,'Other','other','o.x')`,
  ).run();
  // The same number in both tables, on purpose: staff 1 and user 1 are
  // different people, which is the whole of the second finding.
  db.prepare(
    `INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (1,'user@acme.example','U','x','customer_user',1,1)`,
  ).run();
  db.prepare(
    `INSERT INTO staff (id,email,name,password_hash,role,reseller_id) VALUES
       (1,'super@platform.example','S','x','super_admin',NULL),
       (2,'tech@r2.example','T','x','reseller_tech',2)`,
  ).run();
});

describe('a vendor API address is the vendor\'s', () => {
  let vendorUrlProblem;
  let redirectDriver;
  before(async () => {
    ({ vendorUrlProblem, redirectDriver } = await import('../src/services/redirect-provider.js'));
  });

  test('the vendors\' own addresses are accepted, and empty means the default', () => {
    for (const [vendor, url] of [
      ['yealink', ''],
      ['yealink', 'https://dm.yealink.com'],
      ['yealink', 'https://us-api.ymcs.yealink.com/'],
      ['ymcs', 'https://eu-api.ymcs.yealink.com'],
      ['fanvil', 'https://fdps-eu.fanvil.com'],
      ['fanvil', 'https://fdps.fanvil.com:443'],
    ]) {
      assert.equal(vendorUrlProblem(vendor, url), '', `${vendor} ${url}`);
    }
  });

  test('anywhere the portal could be made to fetch from instead is refused', () => {
    for (const [vendor, url] of [
      ['yealink', 'http://dm.yealink.com'], // not https
      ['yealink', 'https://127.0.0.1'], // the portal itself
      ['yealink', 'https://localhost:8089'], // the switch's management port
      ['yealink', 'https://169.254.169.254/latest/meta-data'], // a cloud's metadata address
      ['yealink', 'https://10.0.0.5'],
      ['yealink', 'https://evil.example'],
      ['yealink', 'https://yealink.com.evil.example'], // the domain as a prefix
      ['yealink', 'https://evilyealink.com'], // ...and as a suffix of another name
      ['yealink', 'https://dm.yealink.com@evil.example'], // the domain as a username
      ['yealink', 'https://user:pass@dm.yealink.com'],
      ['yealink', 'https://dm.yealink.com:8443'],
      ['yealink', 'file:///etc/passwd'],
      ['yealink', 'not a url'],
      ['fanvil', 'https://dm.yealink.com'], // the other vendor's
    ]) {
      assert.notEqual(vendorUrlProblem(vendor, url), '', `${vendor} ${url} was accepted`);
    }
  });

  test('an address saved before the check existed is not used either', async () => {
    // Refused by a driver that fails every call, so nothing is fetched and
    // nothing that asks a vendor a question has a new way to fall over --
    // see "an account whose saved address is not the vendor's".
    const refused = redirectDriver({ vendor: 'yealink', keyId: 'k', secret: 's', baseUrl: 'https://169.254.169.254' });
    assert.equal(refused.constructor.name, 'RefusedRedirect');
    await assert.rejects(() => refused.test(), /cannot be used/);
    await assert.rejects(() => refused.register({ mac: '001565000001' }), /cannot be used/);
    assert.ok(redirectDriver({ vendor: 'yealink', keyId: 'k', secret: 's', baseUrl: 'https://dm.yealink.com' }));
  });

  test('the operator can name another host, in the environment', () => {
    process.env.VENDOR_API_HOSTS = 'rps-proxy.internal.example';
    try {
      assert.equal(vendorUrlProblem('yealink', 'https://rps-proxy.internal.example'), '');
      assert.notEqual(vendorUrlProblem('yealink', 'https://other.internal.example'), '');
    } finally {
      delete process.env.VENDOR_API_HOSTS;
    }
  });
});

describe('a media link is checked against the account it was made for', () => {
  let mediaToken;
  let verifyMediaToken;
  let mediaViewer;
  let withinTenancy;
  before(async () => {
    ({ mediaToken, verifyMediaToken } = await import('../src/lib/media-token.js'));
    ({ mediaViewer, withinTenancy } = await import('../src/middleware/auth.js'));
  });
  const staff = (id) => ({ ...db.prepare('SELECT * FROM staff WHERE id = ?').get(id), is_staff: true, tenant_id: null });
  const user = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

  test('a staff member\'s link names staff, and is resolved as that staff member', () => {
    const claims = verifyMediaToken('recording', mediaToken('recording', 7, staff(1)), 7);
    assert.deepEqual(claims, { id: 7, userId: 1, staff: true });
    const viewer = mediaViewer(claims);
    assert.equal(viewer.email, 'super@platform.example');
    // Not the customer who happens to be user 1 -- which is who it used to be.
    assert.notEqual(viewer.email, user(1).email);
  });

  test('a customer\'s link names a customer', () => {
    const claims = verifyMediaToken('recording', mediaToken('recording', 7, user(1)), 7);
    assert.deepEqual(claims, { id: 7, userId: 1, staff: false });
    assert.equal(mediaViewer(claims).email, 'user@acme.example');
  });

  test('the platform reaches every account; a reseller\'s technician reaches their reseller\'s; a customer its own', () => {
    assert.equal(withinTenancy(staff(1), 1), true);
    assert.equal(withinTenancy(staff(1), 2), true);
    assert.equal(withinTenancy(staff(2), 2), true);
    assert.equal(withinTenancy(staff(2), 1), false);
    assert.equal(withinTenancy(user(1), 1), true);
    assert.equal(withinTenancy(user(1), 2), false);
    assert.equal(withinTenancy(null, 1), false);
  });

  test('a link for one thing does not open another, or another kind, or last', () => {
    const token = mediaToken('recording', 7, user(1));
    assert.equal(verifyMediaToken('recording', token, 8), null);
    assert.equal(verifyMediaToken('voicemail', token, 7), null);
    assert.equal(verifyMediaToken('recording', mediaToken('recording', 7, user(1), -1), 7), null);
    assert.equal(verifyMediaToken('recording', `${token}x`, 7), null);
  });

  test('a link that does not say which table its holder is in is refused, not guessed at', async () => {
    const crypto = await import('node:crypto');
    const key = crypto.createHash('sha256').update(`${'h'.repeat(48)}/media-playback/v1/recording`).digest();
    const payload = `7.1.${Math.floor(Date.now() / 1000) + 60}`; // the old shape: id.userId.expiry
    const sig = crypto.createHmac('sha256', key).update(payload).digest();
    const old = `${Buffer.from(payload).toString('base64url')}.${sig.toString('base64url')}`;
    assert.equal(verifyMediaToken('recording', old, 7), null);
  });
});

describe('the tax spreadsheet', () => {
  test('a name that is a formula is written as text, and a negative amount stays a number', async () => {
    const { taxReportCsv } = await import('../src/services/tax-report.js');
    const report = {
      year: 2030,
      by_surcharge: [
        { quarter: '2030-Q1', level: 'county', state: 'OH', jurisdiction: '=HYPERLINK("http://evil.example","x")', name: '@SUM(1+1)', rates: '+1', invoices: 1, kind: 'percent', base_cents: -1250, lines: 0, amount_cents: 100, paid_cents: 0 },
        { quarter: '2030-Q1', level: 'city', state: 'OH', jurisdiction: 'Lima', name: '-2+3', rates: '1%', invoices: 1, kind: 'percent', base_cents: 500, lines: 0, amount_cents: 5, paid_cents: 0 },
      ],
    };
    const [, first, second] = taxReportCsv(report, 'surcharges').trim().split('\n');
    assert.match(first, /"'=HYPERLINK\(""http:\/\/evil\.example"",""x""\)"/);
    assert.match(first, /,'@SUM\(1\+1\),/);
    assert.match(first, /,'\+1,/);
    assert.match(first, /,-12\.50,/); // a real negative amount, still a number
    assert.match(second, /,'-2\+3,/); // text that only looks like one
    for (const line of [first, second]) assert.doesNotMatch(line, /(^|,)[=+@]/);
  });
});

describe('the tax spreadsheet, again', () => {
  test('a cell that starts on a new line is text too', async () => {
    // A spreadsheet skips the line break and runs what follows it.
    const { taxReportCsv } = await import('../src/services/tax-report.js');
    const row = (jurisdiction) => ({ quarter: '2030-Q1', level: 'city', state: 'OH', jurisdiction, name: 'Tax', rates: '1%', invoices: 1, kind: 'percent', base_cents: 500, lines: 0, amount_cents: 5, paid_cents: 0 });
    const text = taxReportCsv({ year: 2030, by_surcharge: [row('\n=HYPERLINK("http://evil.example")'), row('\r=1+1')] }, 'surcharges');
    assert.ok(text.includes(`"'\n=HYPERLINK(""http://evil.example"")"`), text);
    assert.ok(text.includes(`"'\r=1+1"`), text);
  });
});

describe('the tax spreadsheet, and spaces', () => {
  test('a formula behind leading spaces is text too, and a real negative amount is still a number', async () => {
    // An import that trims spaces is left holding the formula.
    const { taxReportCsv } = await import('../src/services/tax-report.js');
    const row = (jurisdiction, base_cents = 500) => ({ quarter: '2030-Q1', level: 'city', state: 'OH', jurisdiction, name: 'Tax', rates: '1%', invoices: 1, kind: 'percent', base_cents, lines: 0, amount_cents: 5, paid_cents: 0 });
    const text = taxReportCsv({ year: 2030, by_surcharge: [row(' =1+1'), row('   @SUM(A1)'), row(' +1'), row('  -2+3'), row('Lima', -1250), row(' Lima')] }, 'surcharges');
    const [, a, b, c, d, e, f] = text.trim().split('\n');
    assert.ok(a.includes(",' =1+1,"), a);
    assert.ok(b.includes(",'   @SUM(A1),"), b);
    assert.ok(c.includes(",' +1,"), c);
    assert.ok(d.includes(",'  -2+3,"), d);
    assert.match(e, /,-12\.50,/);
    // An ordinary name with a space in front of it is left alone.
    assert.ok(f.includes(', Lima,'), f);
  });
});

describe('a link into the portal stays in the portal', () => {
  test('a landing path is a path here, with no backslash and no control character', async () => {
    const { landingPath } = await import('../../web/src/lib/landing.ts');
    for (const ok of ['/billing', '/billing?invoice=3', '/users/4']) assert.equal(landingPath(ok), ok);
    for (const bad of ['//evil.example', '/\\evil.example', '/\\/evil.example', 'https://evil.example', 'javascript:alert(1)', '/open/3', '/a\tb', '/a\nb', '', null, undefined]) {
      assert.equal(landingPath(bad), '/', JSON.stringify(bad));
    }
  });
});

describe('the sudo rule for lifting a ban', () => {
  const rule = fs
    .readFileSync(path.join(ROOT, 'deploy/sudoers.d/phonesystem-fail2ban'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'));

  test('is one rule, for one command, with its arguments anchored at both ends', () => {
    assert.equal(rule.length, 1);
    const m = /^phonesystem ALL=\(root\) NOPASSWD: \/usr\/bin\/fail2ban-client (\^.*\$)$/.exec(rule[0]);
    assert.ok(m, `not an anchored pattern: ${rule[0]}`);
  });

  test('says how to tell whether this sudo understands it, and promises nothing visudo cannot deliver', () => {
    // A sudo older than 1.9.10 accepts the file and matches nothing with it:
    // the syntax check passes and every unban is denied. The header used to
    // name a distribution that ships such a sudo as supported, and say the
    // syntax check would catch it.
    const header = fs
      .readFileSync(path.join(ROOT, 'deploy/sudoers.d/phonesystem-fail2ban'), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .join(' ')
      .replace(/# ?/g, '')
      .replace(/ +/g, ' ');
    assert.match(header, /sudo -V/);
    assert.match(header, /1[.]9[.]10 or newer/);
    assert.match(header, /Ubuntu 22[.]04 [(]1[.]9[.]9[)]/);
    assert.match(header, /do not[.]/, 'the old distributions should be listed as ones that do not have it');
    assert.match(header, /`visudo -c` passes it/);
    assert.doesNotMatch(header, /visudo -c` rejects/);
    assert.match(header, /sudo -l -U phonesystem/);
    // Not installing the new rule leaves the old wildcard in force, and
    // the helper does not remove it. Taking it away has to be said.
    assert.match(header, /ALREADY INSTALLED THERE, REMOVE IT/);
    assert.match(header, /sudo rm \/etc\/sudoers[.]d\/phonesystem-fail2ban/);
  });

  test('has no wildcard in it: in sudoers a * also matches spaces, and so matches other commands', () => {
    assert.doesNotMatch(rule[0], /\*/);
  });

  test('matches what the portal sends and nothing it does not', () => {
    // sudo matches the pattern against the arguments joined by spaces. The
    // one escape sudoers needs (\: for a colon) is undone to read it here.
    const pattern = new RegExp(/fail2ban-client (\^.*\$)$/.exec(rule[0])[1].replace(/\\:/g, ':'));
    for (const ok of ['set sshd unbanip 203.0.113.9', 'set asterisk-pjsip unbanip 2001:db8::1', 'set phonesystem_asterisk.1 unbanip 10.0.0.1']) {
      assert.match(ok, pattern);
    }
    for (const bad of [
      'set sshd banip 203.0.113.9',
      'set sshd action iptables-multiport actionban touch /root/owned; : unbanip 1',
      'set sshd addignoreip 0.0.0.0/0 unbanip 1',
      'set sshd unbanip 203.0.113.9 extra',
      'set sshd unbanip',
      'stop',
      'reload',
      'set sshd unbanip $(id)',
    ]) {
      assert.doesNotMatch(bad, pattern, bad);
    }
  });
});

describe('dependencies', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')).packages;
  const at = (name) => lock[`node_modules/${name}`]?.version ?? '';
  const atLeast = (have, want) => {
    const a = have.split('.').map(Number);
    const b = want.split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    return true;
  };

  // The versions each advisory was fixed in. Pinned here so a lockfile
  // regenerated carelessly, or a downgrade to dodge a bug, fails the build
  // instead of quietly reopening one of them.
  for (const [name, fixed, why] of [
    ['proxy-addr', '2.0.8', 'client address could be forged through a trusted-proxy subnet'],
    ['body-parser', '1.20.9', 'denial of service on a compressed request body'],
    ['qs', '6.16.0', 'denial of service in query-string parsing'],
    ['nodemailer', '10.1.4', 'address parsing could deliver mail to another domain'],
    ['zod', '4.6.6', 'memory exhaustion validating a large collection'],
    ['react-router', '7.18.0', 'open redirect through a backslash in a link'],
  ]) {
    test(`${name} is at least ${fixed} (${why})`, () => {
      assert.ok(at(name), `${name} is not installed`);
      assert.ok(atLeast(at(name), fixed), `${name} is ${at(name)}`);
    });
  }
});
