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

/**
 * The two exports a person opens in a spreadsheet: the tax report, and the
 * activity log. An account's name is its reseller's to choose and the person
 * opening the file is the platform's operator, so a name that is a formula
 * has to arrive as text -- and go on being text after the file has been
 * edited and saved, which is where an apostrophe on its own stops working.
 */
describe('what a spreadsheet is given', () => {
  /** A CSV, read back the way a spreadsheet reads it: rows of fields, quotes undone. */
  const cells = (text) => {
    const rows = [[]];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') {
          field += '"';
          i++;
        } else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') {
        rows.at(-1).push(field);
        field = '';
      } else if (c === '\n' || (c === '\r' && text[i + 1] === '\n')) {
        if (c === '\r') i++;
        rows.at(-1).push(field);
        field = '';
        rows.push([]);
      } else field += c;
    }
    if (field || rows.at(-1).length) rows.at(-1).push(field);
    return rows.filter((r) => r.length);
  };
  const FORMULAS = ['=HYPERLINK("http://evil.example","x")', '@SUM(1+1)', '+1', '-2+3', '-cmd|x', ' =1+1', '   @SUM(A1)', ' +1', '  -2+3', '\t=1+1', '\n=1+1', '\r=1+1', '\r\n=1+1'];
  const PLAIN = ['Acme', ' Lima', 'a=b', 'x@y.example', '1+1', '', '-12.50', '-7', 'Smith, Jones & Co', 'say "hi"'];

  test('text that could be run as a formula has a tab and an apostrophe in front of it, in quotes', async () => {
    const { csvCell, looksLikeFormula } = await import('../src/lib/csv.js');
    for (const raw of FORMULAS) {
      assert.equal(looksLikeFormula(raw), true, JSON.stringify(raw));
      const cell = csvCell(raw);
      // Quoted, or the tab would be loose in the line.
      assert.ok(cell.startsWith('"\t\'') && cell.endsWith('"'), JSON.stringify(cell));
      assert.deepEqual(cells(`${cell}\n`), [[`\t'${raw}`]]);
    }
  });

  test('whichever of the two a spreadsheet takes away, the other is still in front of the formula', async () => {
    const { csvCell } = await import('../src/lib/csv.js');
    const starts = /^\s*[=+\-@]/;
    for (const raw of FORMULAS) {
      const [[held]] = cells(`${csvCell(raw)}\n`);
      // Excel, when the cell is edited: a leading apostrophe is its own
      // mark for "text" and is not saved. There is none leading here.
      assert.notEqual(held[0], "'");
      // An import that trims whitespace takes the tab, and the apostrophe is next.
      assert.doesNotMatch(held.trim(), starts, JSON.stringify(raw));
      assert.equal(held.trim()[0], "'");
    }
  });

  test('everything else is written as it is, and a negative amount stays a number', async () => {
    const { csvCell, csvRow, looksLikeFormula } = await import('../src/lib/csv.js');
    for (const raw of PLAIN) {
      assert.equal(looksLikeFormula(raw), false, JSON.stringify(raw));
      assert.deepEqual(cells(`${csvCell(raw)}\n`), raw === '' ? [['']] : [[raw]]);
    }
    assert.equal(csvCell('-12.50'), '-12.50');
    assert.equal(csvCell(-7), '-7');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(undefined), '');
    assert.equal(csvRow(['a', 'b,c', 3]), 'a,"b,c",3');
  });

  test('the tax report writes every cell that way', async () => {
    const { taxReportCsv } = await import('../src/services/tax-report.js');
    const row = (jurisdiction, name = 'Tax', base_cents = 500) => ({ quarter: '2030-Q1', level: 'city', state: 'OH', jurisdiction, name, rates: '1%', invoices: 1, kind: 'percent', base_cents, lines: 0, amount_cents: 5, paid_cents: 0 });
    const report = { year: 2030, by_surcharge: [...FORMULAS.map((f) => row(f, f)), row('Lima', 'County tax', -1250)] };
    const [head, ...rows] = cells(taxReportCsv(report, 'surcharges'));
    assert.equal(rows.length, FORMULAS.length + 1);
    for (const [i, raw] of FORMULAS.entries()) {
      assert.ok(rows[i].includes(`\t'${raw}`), `${JSON.stringify(raw)} -> ${JSON.stringify(rows[i])}`);
      assert.equal(rows[i].filter((c) => c === raw).length, 0, `${JSON.stringify(raw)} was written bare`);
      assert.equal(rows[i].length, head.length, 'a formula changed how many columns the row has');
    }
    // The money is still money.
    assert.ok(rows.at(-1).includes('-12.50'), JSON.stringify(rows.at(-1)));
    assert.ok(rows.at(-1).includes('Lima'));
  });

  test('there is one place a cell is written, and both exports use it', () => {
    // Two copies of this drifted once already: the activity log's knew
    // nothing of leading spaces or line breaks while the tax report's did.
    const SERVER = path.join(ROOT, 'server');
    const sources = (dir) => fs.readdirSync(path.join(SERVER, 'src', dir)).filter((f) => f.endsWith('.js')).map((f) => path.join('src', dir, f));
    const quoting = [...sources('routes'), ...sources('services'), ...sources('lib')].filter((file) =>
      /replace\(\/"\/g, *'""'\)/.test(fs.readFileSync(path.join(SERVER, file), 'utf8')),
    );
    assert.deepEqual(quoting, [path.join('src', 'lib', 'csv.js')]);
    for (const file of ['src/services/tax-report.js', 'src/routes/system.js']) {
      assert.match(fs.readFileSync(path.join(SERVER, file), 'utf8'), /import \{ csvRow \} from '\.\.\/lib\/csv\.js'/, file);
    }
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
