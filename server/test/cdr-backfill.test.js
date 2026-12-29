import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';

import { startServer } from './helpers/server.js';
import { parseCdrLine, splitCsv, cdrKey, candidateFiles, reconcileCdrs, FIELDS } from '../src/services/cdr-backfill.js';

/**
 * Call records survive the portal not listening.
 *
 * A finished call reached the portal as one Cdr event, sent once to whoever
 * was connected. Calls that ended while the portal restarted, updated or lost
 * the switch were never filed: missing from history and from the bill. The
 * switch now also writes each record to a local file (cdr_custom.conf), and
 * the portal reads it back when it connects and after every reconnect. What
 * this file holds:
 *
 *   - records in the file that the portal never got are filed;
 *   - one that arrived live as well is filed once, not twice -- and two legs
 *     of one call (same unique id) are two records, not one;
 *   - a row filed before the key existed is matched and not duplicated;
 *   - after the connection drops and comes back, what ended meanwhile is
 *     filed, from the current file and from a compressed rotation;
 *   - old records, other formats and the 911 alert's own call are left alone;
 *   - no file is not an error that stops anything.
 */

const SERVER = path.join(import.meta.dirname, '..');

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString().replace('T', ' ').slice(0, 19);
const q = (v) => `"${String(v).replace(/"/g, '""')}"`;

/** A line exactly as deploy/asterisk/cdr_custom.conf writes one. */
function line(r) {
  const record = {
    AccountCode: 'tenant-1', Source: '12125551234', Destination: '1001', DestinationContext: 't1-internal',
    CallerID: '"Jane" <12125551234>', Channel: 'PJSIP/carrier-0001', DestinationChannel: 'PJSIP/acme-1001-0002',
    LastApplication: 'Dial', AnswerTime: '', Duration: '30', BillableSeconds: '25', Disposition: 'ANSWERED',
    UserField: '', CallDirection: 'inbound', DialedNumber: '+13035550100', ...r,
  };
  record.EndTime ??= record.StartTime;
  return ['"ps1"', ...FIELDS.map((f) => q(record[f] ?? ''))].join(',');
}

/** The same record as the manager interface sends it. */
function event(r) {
  const e = parseCdrLine(line(r));
  return `Event: Cdr\r\n${FIELDS.map((f) => `${f}: ${e[f]}`).join('\r\n')}\r\n\r\n`;
}

describe('reading a record back', () => {
  test('a quoted field may hold commas and quotes', () => {
    assert.deepEqual(splitCsv('"ps1","a,b","say ""hi""",,"x"'), ['ps1', 'a,b', 'say "hi"', '', 'x']);
    assert.equal(splitCsv('"unterminated'), null);
  });

  test('a line in another format is not a record', () => {
    assert.equal(parseCdrLine('"","1001","1002"'), null);
    assert.equal(parseCdrLine('garbage'), null);
    assert.equal(parseCdrLine(''), null);
    const e = parseCdrLine(line({ UniqueID: 'u-1', StartTime: '2026-12-01 10:00:00' }));
    assert.equal(e.UniqueID, 'u-1');
    assert.equal(e.CallerID, '"Jane" <12125551234>');
    assert.equal(e.CallDirection, 'inbound');
  });

  test('two legs of one call have different keys; the same leg from either source has one', () => {
    const a = parseCdrLine(line({ UniqueID: 'u-9', StartTime: '2026-12-01 10:00:00', DestinationChannel: 'PJSIP/a-1' }));
    const b = parseCdrLine(line({ UniqueID: 'u-9', StartTime: '2026-12-01 10:00:00', DestinationChannel: 'PJSIP/b-1' }));
    assert.notEqual(cdrKey(a), cdrKey(b));
    assert.equal(cdrKey(a), cdrKey({ ...a }));
    assert.equal(cdrKey({}), '');
  });

  test('the file and its recent rotations are read, oldest first; older ones are not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdr-files-'));
    const file = path.join(dir, 'phonesystem.csv');
    for (const [name, daysOld] of [['phonesystem.csv', 0], ['phonesystem.csv.1', 1], ['phonesystem.csv.2.gz', 2], ['phonesystem.csv.9.gz', 9], ['other.csv', 0]]) {
      fs.writeFileSync(path.join(dir, name), '');
      const t = new Date(Date.now() - daysOld * 86_400_000 - 1000);
      fs.utimesSync(path.join(dir, name), t, t);
    }
    const { files } = candidateFiles(file, 7);
    assert.deepEqual(files.map((f) => path.basename(f)), ['phonesystem.csv.2.gz', 'phonesystem.csv.1', 'phonesystem.csv']);
    assert.deepEqual(candidateFiles(path.join(dir, 'nope', 'x.csv'), 7), { files: [], error: null });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('a file nobody should trust', () => {
  const scratch = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdr-hostile-'));
    return { dir, file: path.join(dir, 'phonesystem.csv') };
  };
  const collect = async (file) => {
    const got = [];
    const r = await reconcileCdrs({ file, days: 7, store: (e) => (got.push(e), 'filed') });
    return { r, got };
  };

  test('a line break in a field cannot make a second record for another account', async () => {
    const { dir, file } = scratch();
    // What cdr_custom writes when the dialled string carries a line feed:
    // CSV_QUOTE doubles quotes and leaves line breaks alone.
    const forged = `1\n"ps1","tenant-2","x","y","","","","","Dial","${ago(5)}","","${ago(5)}","36000","36000","ANSWERED","forged-1","rec:../../../etc/shadow","outbound",""`;
    const lines = [
      line({ UniqueID: 'real-1', StartTime: ago(10), Destination: forged }),
      line({ UniqueID: 'real-2', StartTime: ago(9), Destination: 'a\rb' }),
      line({ UniqueID: 'real-3', StartTime: ago(8) }),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const { got } = await collect(file);
    assert.deepEqual(got.map((e) => e.UniqueID), ['real-1', 'real-2', 'real-3']);
    assert.ok(got.every((e) => e.AccountCode === 'tenant-1'), 'a record was filed for another account');
    assert.ok(!/[\r\n]/.test(got[0].Destination), 'a line break survived into a field');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a line cut short costs a few records, not the rest of the file', async () => {
    const { dir, file } = scratch();
    const good = (n) => line({ UniqueID: `g-${n}`, StartTime: ago(n + 1) });
    fs.writeFileSync(file, `${good(1)}\n"ps1","tenant-1","cut short\n${[2, 3, 4, 5, 6, 7, 8].map(good).join('\n')}\n`);
    const { got, r } = await collect(file);
    assert.ok(got.length >= 4, `only ${got.length} of 8 good records survived one broken line`);
    assert.ok(r.bad_lines >= 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a huge file with no line breaks is skipped, not loaded', async () => {
    const { dir, file } = scratch();
    const fd = fs.openSync(file, 'w');
    const block = Buffer.alloc(1024 * 1024, 0x41);
    for (let i = 0; i < 40; i++) fs.writeSync(fd, block);
    fs.writeSync(fd, `\n${line({ UniqueID: 'after', StartTime: ago(3) })}\n`);
    fs.closeSync(fd);
    const { got, r } = await collect(file);
    assert.deepEqual(got.map((e) => e.UniqueID), ['after']);
    assert.ok(r.bad_lines >= 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a rotation that cannot be opened ends that file, not the process', async () => {
    const { dir, file } = scratch();
    fs.writeFileSync(file, `${line({ UniqueID: 'ok', StartTime: ago(3) })}\n`);
    // A directory where a rotation should be: listed, then cannot be read.
    fs.mkdirSync(`${file}.1.gz`);
    fs.writeFileSync(`${file}.2.gz`, 'not gzip at all');
    const { got, r } = await collect(file);
    assert.deepEqual(got.map((e) => e.UniqueID), ['ok']);
    assert.ok(r.error === null || typeof r.error === 'string');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('records that ended while the portal was not listening', () => {
  let dir;
  let dbPath;
  let csv;
  let proc;
  let ami;
  const sockets = new Set();
  const output = [];
  let onLogin = () => {};

  const inDb = (source) => {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js');
         const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null));
         ${source}`],
      { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: 'pipe' },
    );
    const at = out.indexOf('@@');
    return at >= 0 ? JSON.parse(out.slice(at + 2)) : null;
  };
  const rows = () => inDb(`say(db.prepare('SELECT uniqueid, calldate, channel, cdr_key, direction, dst FROM cdrs ORDER BY uniqueid, cdr_key').all());`);
  const waitFor = async (check, ms = 15_000) => {
    const until = Date.now() + ms;
    for (;;) {
      const v = check();
      if (v) return v;
      if (Date.now() > until) return v;
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  // The records, all within the last day.
  const A = { UniqueID: 'u-a', StartTime: ago(120) };
  const B1 = { UniqueID: 'u-b', StartTime: ago(100), DestinationChannel: 'PJSIP/acme-1001-0007' };
  const B2 = { UniqueID: 'u-b', StartTime: ago(100), DestinationChannel: 'PJSIP/acme-1002-0008' };
  const LEGACY = { UniqueID: 'u-old', StartTime: ago(90), Channel: 'PJSIP/carrier-0009' };
  const STALE = { UniqueID: 'u-stale', StartTime: ago(60 * 24 * 10) };
  const ALERT = { UniqueID: 'u-alert', StartTime: ago(80), DestinationContext: 'e911-alert-4' };
  const D = { UniqueID: 'u-d', StartTime: ago(30) };
  const E = { UniqueID: 'u-e', StartTime: ago(40) };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdr-backfill-'));
    dbPath = path.join(dir, 'test.db');
    csv = path.join(dir, 'cdr-custom', 'phonesystem.csv');
    fs.mkdirSync(path.dirname(csv));
    inDb(`
      migrate();
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','acme.example')").run();
      db.prepare("INSERT INTO extensions (tenant_id,number,display_name,status) VALUES (1,'1001','One','active'),(1,'1002','Two','active')").run();
      // Filed live by a portal from before the key existed.
      db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,channel,direction)
                  VALUES (1,'u-old','${LEGACY.StartTime}','12125551234','+13035550100','PJSIP/carrier-0009','inbound')\`).run();
    `);
    fs.writeFileSync(
      csv,
      [line(A), line(B1), line(B2), line(LEGACY), line(STALE), line(ALERT), '"not","this","format"', ''].join('\n'),
    );

    // A switch: accepts the login, answers every action, and sends A live the
    // moment the portal is connected -- so A arrives both ways.
    onLogin = (socket) => socket.write(event(A));
    ami = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.write('Asterisk Call Manager/9.0.0\r\n');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += String(chunk);
        let at;
        while ((at = buffer.indexOf('\r\n\r\n')) !== -1) {
          const msg = buffer.slice(0, at);
          buffer = buffer.slice(at + 4);
          const id = /ActionID:\s*(\S+)/i.exec(msg)?.[1] ?? '';
          if (/Action:\s*Login/i.test(msg)) {
            socket.write(`Response: Success\r\nActionID: ${id}\r\nMessage: Authentication accepted\r\n\r\n`);
            setTimeout(() => onLogin(socket), 50);
          } else {
            socket.write(`Response: Success\r\nActionID: ${id}\r\nMessage: ok\r\n\r\n`);
          }
        }
      });
    });
    await new Promise((r) => ami.listen(0, '127.0.0.1', r));

    proc = await startServer({
      cwd: SERVER,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'd'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        AUTO_APPLY: 'off',
        ASTERISK_DRIVER: 'ami',
        AMI_HOST: '127.0.0.1',
        AMI_PORT: String(ami.address().port),
        SWITCH_TIMEZONE: 'UTC',
        CDR_BACKFILL_FILE: csv,
      },
      onOutput: (d) => output.push(String(d)),
    });
  });

  after(() => {
    proc?.stop();
    for (const s of sockets) s.destroy();
    ami?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('on connecting, the records in the file are filed, each once', async () => {
    const got = await waitFor(() => {
      const r = rows();
      return r.length >= 4 && r;
    });
    // And give the live copy of A time to arrive and be refused.
    await new Promise((r) => setTimeout(r, 800));
    const all = rows();
    assert.deepEqual(all.map((r) => r.uniqueid), ['u-a', 'u-b', 'u-b', 'u-old'], JSON.stringify(got));
    assert.equal(new Set(all.filter((r) => r.cdr_key).map((r) => r.cdr_key)).size, 3, 'a key was filed twice');
    const a = all.find((r) => r.uniqueid === 'u-a');
    assert.equal(a.calldate, A.StartTime, 'the switch time was not read as UTC');
    assert.equal(a.direction, 'inbound');
    assert.equal(a.dst, '+13035550100', 'the dialled number did not come across from the file');
    // A is sent live 50 ms after the login. On a busy machine it can be filed
    // before the file is read, and then the file files only the two others.
    // Either way each call is in once, which the lines above check.
    const filed = /filed (\d+) call record\(s\) that ended while the portal was not listening/.exec(output.join(''));
    assert.ok(filed, 'the portal did not say what it filed');
    assert.ok(['2', '3'].includes(filed[1]), `filed ${filed[1]}`);
  });

  test('the duplicate check uses the index rather than reading every call', () => {
    const plan = inDb(`say(db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM cdrs WHERE cdr_key = ? AND cdr_key != ''").all('x').map((r) => r.detail).join(' '));`);
    assert.match(plan, /idx_cdrs_key/);
    assert.doesNotMatch(plan, /SCAN cdrs/);
  });

  test('a record filed before the key existed is not filed again', () => {
    assert.equal(rows().filter((r) => r.uniqueid === 'u-old').length, 1);
  });

  test('old records, other formats and the 911 alert’s own call are left alone', () => {
    const ids = rows().map((r) => r.uniqueid);
    assert.ok(!ids.includes('u-stale'));
    assert.ok(!ids.includes('u-alert'));
  });

  test('after the switch connection drops, what ended meanwhile is filed when it comes back', async () => {
    onLogin = (socket) => socket.write(event(D)); // D arrives live too, after the reconnect
    for (const s of sockets) s.destroy();
    // While the portal is cut off: D goes in the file, and yesterday's file
    // has been rotated and compressed with E in it.
    fs.appendFileSync(csv, `${line(D)}\n`);
    const rotated = `${csv}.1.gz`;
    fs.writeFileSync(rotated, zlib.gzipSync(`${line(E)}\n${line(A)}\n`));
    const got = await waitFor(() => {
      const ids = rows().map((r) => r.uniqueid);
      return ids.includes('u-d') && ids.includes('u-e') && ids;
    });
    assert.ok(got, `not filed after the reconnect: ${JSON.stringify(rows())}`);
    await new Promise((r) => setTimeout(r, 800));
    const ids = rows().map((r) => r.uniqueid);
    assert.deepEqual(ids, ['u-a', 'u-b', 'u-b', 'u-d', 'u-e', 'u-old'], 'something was filed twice');
  });
});

describe('how long call records are kept', () => {
  test('unset, nothing is deleted by age; set, never sooner than the account record retention', async () => {
    const { cdrRetentionYears, cdrCutoff } = await import('../src/services/cdr-retention.js');
    assert.equal(cdrRetentionYears({}), null);
    assert.equal(cdrRetentionYears({ CDR_RETENTION_YEARS: '' }), null);
    assert.equal(cdrRetentionYears({ CDR_RETENTION_YEARS: 'ten' }), null, 'a typo must not start deleting');
    assert.equal(cdrRetentionYears({ CDR_RETENTION_YEARS: '0' }), null);
    assert.equal(cdrRetentionYears({ CDR_RETENTION_YEARS: '2' }), 7, 'raised to the seven years account records are kept');
    assert.equal(cdrRetentionYears({ CDR_RETENTION_YEARS: '2', ACCOUNT_RECORD_RETENTION_YEARS: '10' }), 10);
    assert.equal(cdrRetentionYears({ CDR_RETENTION_YEARS: '12' }), 12);
    assert.equal(cdrCutoff({ CDR_RETENTION_YEARS: '8' }, new Date('2026-12-21T00:00:00Z')), '2018-12-21 00:00:00');
    assert.equal(cdrCutoff({}), null);
  });

  test('records past the retention are deleted and recorded; younger ones are not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdr-retention-'));
    const dbPath = path.join(dir, 'test.db');
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `
        const { db, migrate } = await import('./src/db/index.js');
        migrate();
        db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
        db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','acme.example')").run();
        const add = db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst) VALUES (1,?,?,'1','2')");
        for (let i = 0; i < 2500; i++) add.run('old-' + i, '2015-01-01 00:00:00');
        add.run('kept', '2020-06-01 00:00:00');
        const { pruneCallRecords } = await import('./src/services/cdr-retention.js');
        const now = new Date('2026-12-21T00:00:00Z');
        const off = pruneCallRecords({ env: {}, now, force: true });
        const on = pruneCallRecords({ env: { CDR_RETENTION_YEARS: '1' }, now, force: true });
        const again = pruneCallRecords({ env: { CDR_RETENTION_YEARS: '1' }, now });
        process.stdout.write('@@' + JSON.stringify({ off, on, again,
          left: db.prepare('SELECT uniqueid FROM cdrs').all().map((r) => r.uniqueid),
          logged: db.prepare("SELECT detail FROM audit_log WHERE action = 'cdrs.pruned'").all() }));
      `],
      { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8' },
    );
    const r = JSON.parse(out.slice(out.indexOf('@@') + 2));
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(r.off.removed, 0);
    assert.equal(r.on.removed, 2500, 'seven years back from today, not one');
    assert.equal(r.on.cutoff, '2019-12-21 00:00:00');
    assert.equal(r.again.skipped, true, 'more than once a day');
    assert.deepEqual(r.left, ['kept']);
    assert.equal(r.logged.length, 1);
    assert.equal(JSON.parse(r.logged[0].detail).removed, 2500);
  });
});
