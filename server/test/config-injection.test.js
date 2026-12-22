import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Nothing stored can become a line of the switch's configuration.
 *
 * The switch is configured from files the portal generates out of what is
 * in the database. Nineteen columns -- a ring group's name, a device's
 * label, an extension's display name, a park group's music class -- reached
 * one of those files with a line break intact, and a line break in an
 * Asterisk file starts a new instruction. One of them was also written into
 * an application's arguments, where Asterisk evaluates ${FUNCTION(...)} on
 * every call. Both were reachable by a customer's own administrator, through
 * validators that accepted any text.
 *
 * So this does not test the fields that were found. It writes a hostile
 * value into EVERY text column of EVERY table, generates every file, and
 * looks for the value standing as a line of its own or as an intact
 * expression. A column added next year is covered the day it is added.
 */

const SERVER = path.join(import.meta.dirname, '..');
let db;
let A;
let tenants;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inject-'));
  const env = { ...process.env, DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', DEMO_MODE: 'true' };
  // The demo seed: every kind of thing the generator writes about, present.
  execFileSync(process.execPath, [path.join(SERVER, 'src/db/seed.js'), '--force'], { env, cwd: SERVER, stdio: 'ignore' });
  Object.assign(process.env, { DB_PATH: env.DB_PATH, AUDIT_LOG_FILE: 'off' });
  ({ db } = await import('../src/db/index.js'));
  A = await import('../src/services/asterisk.js');
  tenants = db.prepare('SELECT id FROM tenants').all().map((t) => t.id);
});

/** The renderers, by the name of the file each one makes. */
function renderers() {
  const list = [];
  for (const id of tenants) {
    list.push([`pjsip-${id}`, () => A.renderPjsipConf(id)]);
    list.push([`dialplan-${id}`, () => A.renderDialplan(id)]);
  }
  list.push(
    ['from-pstn', A.renderFromPstn],
    ['outbound', A.renderOutbound],
    ['trunks', A.renderTrunks],
    ['features', A.renderFeatures],
    ['voicemail', A.renderVoicemailConf],
    ['parking', A.renderParkingConf],
  );
  return list;
}

/**
 * Every file, each made on its own. One that throws is named in `failed`,
 * with why, and does not take the files made before or after it with it.
 */
function renderAll() {
  const files = {};
  const failed = {};
  for (const [name, render] of renderers()) {
    try {
      files[name] = render();
    } catch (err) {
      failed[name] = String(err?.message ?? err);
    }
  }
  return { files, failed };
}

const MARK = 'zzinjected';
const SKIP = /(_at$|_hash$|^id$|_id$|^status$|^created|^updated|password|secret|token|^sha|^path$)/;

/** Every (table, text column) that has rows to put a value in. */
function textColumns() {
  const found = [];
  for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    if (!db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n) continue;
    for (const col of db.prepare(`SELECT name, type FROM pragma_table_info('${table}')`).all()) {
      if (/TEXT|CHAR|^$/i.test(col.type) && !SKIP.test(col.name)) found.push([table, col.name]);
    }
  }
  return found;
}

/**
 * What became of every probe.
 *
 * "Nothing leaked" is only worth something if something was looked at, and
 * there are two ways for a probe to look at nothing: the database refuses
 * the value, or a renderer throws on it. Both used to end the probe in
 * silence, and a renderer that threw took the files of every other renderer
 * with it, so a hole in the dialplan could hide behind an error in the
 * mailboxes. Now each is written down, and the last suite in this file
 * reads the ledger back: every column was either refused or inspected, and
 * no renderer failed on anything it was given.
 */
const ledger = { tried: new Set(), refused: new Set(), inspected: new Map(), failed: new Map() };

/** Makes one change, renders every file, shows them to `look`, and undoes the change. */
function probe(key, write, look) {
  ledger.tried.add(key);
  db.exec('SAVEPOINT probe');
  try {
    try {
      write();
    } catch {
      ledger.refused.add(key); // a constraint would not have let it be stored at all
      return false;
    }
    const { files, failed } = renderAll();
    for (const [name, why] of Object.entries(failed)) ledger.failed.set(`${key} -> ${name.replace(/-\d+$/, '')}`, why);
    ledger.inspected.set(key, Math.max(ledger.inspected.get(key) ?? 0, Object.keys(files).length));
    look(files);
    return true;
  } finally {
    db.exec('ROLLBACK TO probe; RELEASE probe');
  }
}

/**
 * Writes `value` into one column, renders, and puts it back.
 *
 * Into every row at once where that is allowed. Where it is not -- a column
 * that has to be unique, which is every extension's number and every
 * group's -- into one row at a time, or the columns most worth trying would
 * be the ones never tried.
 */
function withValue(table, column, value, look) {
  const key = `${table}.${column}`;
  if (probe(key, () => db.prepare(`UPDATE ${table} SET ${column} = ?`).run(value), look)) return;
  const put = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  for (const { r } of db.prepare(`SELECT rowid AS r FROM ${table} LIMIT 6`).all()) {
    probe(key, () => put.run(value, r), look);
  }
}

/** Makes a change that is undone whether what follows passes or throws. */
function undone(fn) {
  db.exec('SAVEPOINT scratch');
  try {
    return fn();
  } finally {
    db.exec('ROLLBACK TO scratch; RELEASE scratch');
  }
}

describe('the generated configuration', () => {
  test('every file is generated from the demo data, and there is a lot to try', () => {
    const { files, failed } = renderAll();
    assert.deepEqual(failed, {});
    assert.ok(Object.keys(files).length >= 8);
    for (const [name, text] of Object.entries(files)) assert.equal(typeof text, 'string', name);
    assert.ok(textColumns().length > 200, `only ${textColumns().length} text columns found`);
  });

  for (const [kind, sep] of [['a line feed', '\n'], ['a carriage return', '\r'], ['a Unicode line separator', '\u2028']]) {
    test(`no stored text can start a new line with ${kind}`, () => {
      const hostile = `Front desk${sep}[${MARK}]${sep}exten => 666,1,NoOp(${MARK})${sep};`;
      const leaks = [];
      for (const [table, column] of textColumns()) {
        withValue(table, column, hostile, (files) => {
          for (const [file, text] of Object.entries(files)) {
            const own = text.split(/\r\n|\n|\r|\u2028|\u2029|\u0085/).some((l) => l.trim().startsWith(`[${MARK}]`) || /^\s*exten => 666,/.test(l));
            if (own) leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')}`);
          }
        });
      }
      assert.deepEqual([...new Set(leaks)], []);
    });
  }

  test('no stored text survives as an expression the switch would evaluate', () => {
    const hostile = 'x${CURL(http://zzfn.example/)}$[1+1]${SHELL(id)}y';
    const leaks = [];
    for (const [table, column] of textColumns()) {
      withValue(table, column, hostile, (files) => {
        for (const [file, text] of Object.entries(files)) {
          if (text.includes('${CURL(http://zzfn.example/)}') || text.includes('${SHELL(id)}') || text.includes('$[1+1]')) {
            leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')}`);
          }
        }
      });
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('the generator\'s own expressions are untouched', () => {
    // The guard pulls "${" apart in what is read from the database. What the
    // generator writes itself has to go on working.
    const dialplan = tenants.map((id) => A.renderDialplan(id)).join('\n');
    assert.match(dialplan, /\$\{CALLERID\(num\)\}/);
    assert.match(dialplan, /\$\{EXTEN\}|\$\{EPOCH\}/);
  });

  test('a name that was hostile is written as a harmless one, on one line', () => {
    const group = db.prepare('SELECT * FROM ring_groups LIMIT 1').get();
    const text = undone(() => {
      db.prepare('UPDATE ring_groups SET name = ? WHERE id = ?').run('Sales\nexten => 999,1,Dial(PJSIP/x)\n${SHELL(id)}', group.id);
      return A.renderDialplan(group.tenant_id);
    });
    const line = text.split('\n').find((l) => l.includes('NoOp(Ring group Sales'));
    assert.ok(line, 'the ring group line is still there');
    assert.doesNotMatch(text, /^exten => 999,/m);
    assert.doesNotMatch(line, /\$\{SHELL/);
  });

  test('reads outside generation are as they were stored', () => {
    // A note is allowed its line breaks everywhere else.
    const t = tenants[0];
    undone(() => {
      db.prepare('UPDATE tenants SET address = ? WHERE id = ?').run('1 Main St\nSuite ${x}', t);
      assert.equal(db.prepare('SELECT address FROM tenants WHERE id = ?').get(t).address, '1 Main St\nSuite ${x}');
      assert.equal(db.prepare('SELECT address FROM tenants WHERE id = ?').all(t)[0].address, '1 Main St\nSuite ${x}');
    });
  });
});

/**
 * The same, for values that are not yet themselves when they are read.
 *
 * The guard looks at what comes out of the database. A list kept as JSON
 * holds a line break as a backslash and an n, and a stored credential is
 * ciphertext: neither has anything in it to take out until it is decoded,
 * which is after the guard has looked. A ring group's members were written
 * into the dialplan as extensions that way.
 */
describe('an ordinary name is not mistaken for a program', () => {
  /*
   * The tripwire (lib/config-tripwire.js) refuses a whole generated file that
   * has a line reading like Exec( or System(. Names are text a customer
   * types, and "Exec (CEO)" is a job title. Written as typed into a caller-ID
   * line, it froze that account's SIP config: endpoints already there kept
   * working, and every app that signed in after it was refused by the switch.
   */
  test('extension and device names that look like applications leave every file writable', async () => {
    const { shellEscapes } = await import('../src/lib/config-tripwire.js');
    const names = ['Exec (CEO)', 'Front Desk System (Main)', 'Agi (Reception)', 'Records File (Archive)', 'Shell (Ops)', 'Monitor_Exec Team'];
    const problems = undone(() => {
      const found = [];
      for (const name of names) {
        db.prepare('UPDATE extensions SET display_name = ?').run(name);
        db.prepare('UPDATE devices SET label = ?').run(name);
        for (const id of tenants) {
          for (const [file, text] of [[`pjsip-${id}`, A.renderPjsipConf(id)], [`dialplan-${id}`, A.renderDialplan(id)]]) {
            for (const p of shellEscapes(text)) found.push(`${name} -> ${file}: ${p}`);
          }
        }
      }
      return found;
    });
    assert.deepEqual(problems, []);
  });

  test('the caller-ID name is still the name, less what cannot be written', () => {
    const device = db
      .prepare(`SELECT d.tenant_id, e.id AS ext, e.number FROM devices d JOIN extensions e ON e.id = d.extension_id
                 WHERE d.status = 'active' LIMIT 1`)
      .get();
    assert.ok(device, 'the demo data should have a device on an extension');
    const text = undone(() => {
      db.prepare('UPDATE extensions SET display_name = ? WHERE id = ?').run('Exec (CEO)', device.ext);
      return A.renderPjsipConf(device.tenant_id);
    });
    assert.ok(text.includes(`callerid=Exec CEO <${device.number}>`), 'the name should be written without its parentheses');
  });

  test('a company name that reads like an application leaves its dialplan writable', async () => {
    const { shellEscapes } = await import('../src/lib/config-tripwire.js');
    const found = undone(() => {
      const problems = [];
      for (const name of ['Acme Phone System (HQ)', 'Monitor_Exec Holdings']) {
        db.prepare('UPDATE tenants SET name = ?').run(name);
        for (const id of tenants) for (const p of shellEscapes(A.renderDialplan(id))) problems.push(`${name} -> dialplan-${id}: ${p}`);
      }
      return problems;
    });
    assert.deepEqual(found, []);
  });

  /** The entries of [zonemessages], as zone name -> the timezone it reads. */
  const zoneEntries = (text) => {
    const block = (text.split('[zonemessages]')[1] ?? '').split(/\n\s*\n/)[0].trim();
    return new Map(block.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).split('|')[0]]));
  };

  test('a mailbox time zone that is not a zone leaves voicemail.conf writable', async () => {
    // The zone is written at the start of a line of [zonemessages], in the
    // one file every mailbox on the switch shares, and a person may set it on
    // their own mailbox. At the start of a line it needs no parenthesis to be
    // refused, either: `externnotify=` is a program voicemail runs.
    const { shellEscapes } = await import('../src/lib/config-tripwire.js');
    const box = db.prepare("SELECT id FROM voicemail_boxes WHERE status = 'active' LIMIT 1").get();
    assert.ok(box, 'the demo data should have a mailbox');
    for (const zone of ['Exec (x)', 'System (Pacific)', 'Monitor_Exec', 'externnotify', '+05:00', '']) {
      const text = undone(() => {
        db.prepare('UPDATE voicemail_boxes SET timezone = ? WHERE id = ?').run(zone, box.id);
        return A.renderVoicemailConf();
      });
      assert.deepEqual(shellEscapes(text), [], JSON.stringify(zone));
      // Every entry is a zone, and every mailbox names one there is an entry for.
      const entries = zoneEntries(text);
      for (const tz of entries.values()) assert.match(tz, /^(?:[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC)$/, JSON.stringify(zone));
      for (const [, name] of text.matchAll(/\btz=([a-z0-9_]+)/g)) assert.ok(entries.has(name), `${JSON.stringify(zone)}: tz=${name} has no entry`);
    }
  });

  test('a mailbox time zone that is one is written as the zone database spells it', () => {
    const box = db.prepare("SELECT id, mailbox FROM voicemail_boxes WHERE status = 'active' LIMIT 1").get();
    const text = undone(() => {
      db.prepare('UPDATE voicemail_boxes SET timezone = ? WHERE id = ?').run('america/chicago', box.id);
      return A.renderVoicemailConf();
    });
    assert.equal(zoneEntries(text).get('america_chicago'), 'America/Chicago');
    const line = text.split('\n').find((l) => l.startsWith(`${box.mailbox} => `) && l.includes('tz=america_chicago'));
    assert.ok(line, 'the mailbox should name the zone it was given');
  });

  test('a parking lot whose name reads like an application, sent to a mailbox that has gone, leaves its dialplan writable', async () => {
    // Both of a lot's ways into a mailbox: where a call left too long goes,
    // and -- for a lot that rings whoever parked it -- where it goes when
    // they do not answer. A mailbox that has gone is written as a warning
    // naming the lot, and the name is whatever the account typed.
    const { shellEscapes } = await import('../src/lib/config-tripwire.js');
    const t = tenants[0];
    const gone = db.prepare('SELECT coalesce(max(id), 0) + 1000 AS id FROM voicemail_boxes').get().id;
    const text = undone(() => {
      const lot = db.prepare(`INSERT INTO park_groups (tenant_id, name, park_ext, start_slot, slots, return_type, return_id, no_answer_type, no_answer_id)
                              VALUES (?, ?, ?, ?, 2, ?, ?, ?, ?)`);
      lot.run(t, 'Exec (Lobby)', '8801', 8802, 'voicemail', gone, 'operator', null);
      lot.run(t, 'System (Dock)', '8811', 8812, 'origin', null, 'voicemail', gone);
      return A.renderDialplan(t);
    });
    assert.deepEqual(shellEscapes(text), []);
    assert.ok(text.includes('NoOp(WARNING parked call in Exec Lobby points at a mailbox that no longer exists)'), 'the warning should still name the lot');
    assert.ok(text.includes('NoOp(WARNING parked call in System Dock points at a mailbox that no longer exists)'), 'the warning should still name the lot');
  });

  test('a parking lot\'s hold music that reads like a program leaves res_parking.conf writable', async () => {
    // One file for every lot on the switch, so one lot's music stopping it
    // being written stops parking changing for every account.
    const { shellEscapes } = await import('../src/lib/config-tripwire.js');
    const t = tenants[0];
    /** The parkedmusicclass line of the lot made with `music`, and the whole file. */
    const parked = (music) => undone(() => {
      const { lastInsertRowid: id } = db
        .prepare("INSERT INTO park_groups (tenant_id, name, park_ext, start_slot, slots, music_class) VALUES (?, 'Lobby (music)', '8821', 8822, 2, ?)")
        .run(t, music);
      const text = A.renderParkingConf();
      const block = text.split(`[t${t}-park-${id}]`)[1] ?? '';
      return { text, line: /^parkedmusicclass=.*$/m.exec(block)?.[0] };
    });
    for (const music of ['System (hold)', 'Exec (x)', 'Monitor_Exec', 'jazz-monitor_exec']) {
      const { text, line } = parked(music);
      assert.deepEqual(shellEscapes(text), [], music);
      assert.equal(line, 'parkedmusicclass=default', music);
    }
    // And a class that is one is still that class.
    assert.equal(parked('jazz').line, 'parkedmusicclass=jazz');
    assert.equal(parked('').line, 'parkedmusicclass=default');
  });

  test('a hold-music name that would stop the file is refused when it is saved', async () => {
    const { mediaRefProblem } = await import('../src/services/media.js');
    const t = tenants[0];
    for (const music of ['System (hold)', 'Monitor_Exec', 'jazz-monitor_exec']) assert.ok(mediaRefProblem(t, 'moh', music), music);
    for (const music of ['default', 'jazz', 'Jazz_Trio-2', '']) assert.equal(mediaRefProblem(t, 'moh', music), null, music);
  });
});

describe('what is decoded after it is read', () => {
  const LINES = /\r\n|\n|\r|\u2028|\u2029|\u0085/;
  const BREAKING = `Front desk\n[${MARK}]\nexten => 666,1,NoOp(${MARK})\n;`;
  const EVALUATED = 'x${CURL(http://zzfn.example/)}$[1+1]${SHELL(id)}y';
  const broke = (text) => text.split(LINES).some((l) => l.trim().startsWith(`[${MARK}]`) || /^\s*exten => 666,/.test(l));
  const evaluated = (text) => text.includes('${CURL(http://zzfn.example/)}') || text.includes('${SHELL(id)}') || text.includes('$[1+1]');

  /** A JSON value with every string in it replaced. */
  const poisoned = (value, hostile) => {
    if (typeof value === 'string') return hostile;
    if (Array.isArray(value)) return value.length ? value.map((v) => poisoned(v, hostile)) : [hostile];
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, poisoned(v, hostile)]));
    return value;
  };

  /** Every (table, column) with a row whose value is a JSON list or object. */
  function jsonColumns() {
    const found = [];
    for (const [table, column] of textColumns()) {
      const rows = db.prepare(`SELECT rowid AS r, ${column} AS v FROM ${table} WHERE ${column} LIKE '[%' OR ${column} LIKE '{%'`).all();
      const held = rows.filter((row) => {
        try {
          return typeof JSON.parse(row.v) === 'object';
        } catch {
          return false;
        }
      });
      if (held.length) found.push([table, column, held]);
    }
    return found;
  }

  /** Runs `look` on the files generated with every string inside one JSON column replaced. */
  function withJson(table, column, rows, hostile, look) {
    const put = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
    probe(
      `${table}.${column}`,
      () => {
        for (const row of rows) put.run(JSON.stringify(poisoned(JSON.parse(row.v), hostile)), row.r);
      },
      look,
    );
  }

  test('there are lists to try, and a ring group\'s members are among them', () => {
    const columns = jsonColumns().map(([t, c]) => `${t}.${c}`);
    assert.ok(columns.includes('ring_groups.members'), columns.join(', '));
    assert.ok(columns.includes('ring_groups.options') && columns.includes('ivrs.options'), columns.join(', '));
  });

  test('nothing inside a stored list can start a new line', () => {
    const leaks = [];
    for (const [table, column, rows] of jsonColumns()) {
      withJson(table, column, rows, BREAKING, (files) => {
        for (const [file, text] of Object.entries(files)) {
          if (broke(text)) leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')}`);
        }
      });
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('nothing inside a stored list survives as an expression', () => {
    const leaks = [];
    for (const [table, column, rows] of jsonColumns()) {
      withJson(table, column, rows, EVALUATED, (files) => {
        for (const [file, text] of Object.entries(files)) {
          if (evaluated(text)) leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')}`);
        }
      });
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('a hostile list in any column at all gets nowhere', () => {
    // Most columns that hold a list are empty in the demo data -- a pickup
    // group's members, a paging group's, where a menu goes on a timeout --
    // so the lists above never reach them. This puts one in every column,
    // in the shapes the generator reads: numbers, and keys with somewhere
    // to go.
    const BOTH = `${BREAKING}${EVALUATED}`;
    const entry = { digit: BOTH, label: BOTH, dest_type: 'external', dest_id: BOTH, number: BOTH };
    const leaks = [];
    for (const [table, column] of textColumns()) {
      for (const value of [JSON.stringify([BOTH, entry]), JSON.stringify(entry)]) {
        withValue(table, column, value, (files) => {
          for (const [file, text] of Object.entries(files)) {
            if (broke(text) || evaluated(text)) leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')}`);
          }
        });
      }
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('a list written as JSON escapes is no different', () => {
    // What JSON.stringify would never write and a restored backup might
    // hold: the dollar sign as an escape too, so the stored text has
    // neither a line break nor "${" in it for the guard to find.
    const escaped = (hostile) => JSON.stringify([hostile]).replace(/\$/g, '\\u0024');
    const leaks = [];
    for (const [table, column] of jsonColumns()) {
      for (const [kind, hostile, found] of [['line', BREAKING, broke], ['expression', EVALUATED, evaluated]]) {
        withValue(table, column, escaped(hostile), (files) => {
          for (const [file, text] of Object.entries(files)) {
            if (found(text)) leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')} (${kind})`);
          }
        });
      }
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('a stored credential cannot start a new line either', async () => {
    // Encrypted, so the row holds nothing but ciphertext; the line break
    // only exists once the generator has decrypted it.
    const { encrypt } = await import('../src/lib/secrets.js');
    const secrets = [];
    for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      if (!db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n) continue;
      for (const col of db.prepare(`SELECT name, type FROM pragma_table_info('${table}')`).all()) {
        if (/TEXT|CHAR|^$/i.test(col.type) && /password|secret|pin|key|token/.test(col.name) && !/_hash$/.test(col.name)) secrets.push([table, col.name]);
      }
    }
    assert.ok(secrets.some(([t, c]) => t === 'devices' && c === 'sip_password'), 'the handsets\' SIP passwords should be among them');
    const leaks = [];
    for (const [table, column] of secrets) {
      withValue(table, column, encrypt(BREAKING), (files) => {
        for (const [file, text] of Object.entries(files)) {
          if (broke(text)) leaks.push(`${table}.${column} -> ${file.replace(/-\d+$/, '')}`);
        }
      });
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('a credential is otherwise exactly what was stored, in the file and out of it', async () => {
    const { encrypt, decrypt } = await import('../src/lib/secrets.js');
    // Not pulled apart: the phone holds this password too.
    const password = 'p${a}ss$[w]ord';
    assert.equal(decrypt(encrypt(password)), password);
    assert.equal(decrypt(encrypt('two\nlines')), 'two\nlines');
    const device = db.prepare("SELECT id, tenant_id FROM devices WHERE sip_password != '' LIMIT 1").get();
    const text = undone(() => {
      db.prepare('UPDATE devices SET sip_password = ? WHERE id = ?').run(encrypt(password), device.id);
      return A.renderPjsipConf(device.tenant_id);
    });
    assert.ok(text.includes(`password=${password}`), 'the password is written as it is');
  });

  test('a tab in a trunk\'s password is written as a tab', async () => {
    // It can be saved (a tab is not a line break), so it has to be the
    // password the switch is given: one that differed by a space would be a
    // trunk that cannot register and a saved form that says it should.
    const { encrypt } = await import('../src/lib/secrets.js');
    const trunk = db.prepare("SELECT id FROM trunks WHERE username != '' LIMIT 1").get();
    assert.ok(trunk, 'the demo data should have a trunk that signs in');
    const text = undone(() => {
      db.prepare('UPDATE trunks SET password = ? WHERE id = ?').run(encrypt('pa\tss word'), trunk.id);
      return A.renderTrunks();
    });
    assert.ok(text.includes('password=pa\tss word'), 'the password is not the one that was saved');
  });

  test('a list read outside generation is as it was stored', async () => {
    const { storedJson } = await import('../src/lib/config-safe.js');
    assert.deepEqual(storedJson('["a\\nb","${x}"]'), ['a\nb', '${x}']);
  });

  test('the generator decodes nothing without the guard', () => {
    // The property is only as wide as its use: a JSON.parse added to these
    // files next year is the same hole again.
    for (const file of ['asterisk.js', 'ring-groups.js', 'ivrs.js', 'ai-receptionist.js']) {
      const source = fs.readFileSync(path.join(SERVER, 'src/services', file), 'utf8');
      assert.doesNotMatch(source, /JSON\.parse\(/, `${file} should read stored JSON with storedJson()`);
    }
  });
});

/**
 * And the one place where being a single line is not enough.
 *
 * `exten => 1001,1,Dial(...)`: everything before the first comma is the
 * extension, and what follows is the priority and the application. A number
 * stored as "1001,1,System(...)" is a line that runs a command, with no line
 * break in it and nothing the switch has to evaluate. The portal validates
 * every such number as digits, so this is about rows that arrived another
 * way; a list of members was the one a person could once have typed.
 */
describe('a number is only ever a number', () => {
  const HOSTILE = `9zzq,1,System(${MARK})`;
  const TAKEN_OVER = /^\s*exten\s*=>[^,\n]*zzq,1,System\(/m;

  test('no stored value can be the extension, the priority and the application of a line', () => {
    const entry = { digit: HOSTILE, label: HOSTILE, dest_type: 'external', dest_id: HOSTILE, number: HOSTILE };
    // The same line, spelt as a list: String() of a list joins it with
    // commas, so the pieces arrive clean and are put together on the way out.
    const pieces = ['9zzq', '1', `System(${MARK})`];
    const inPieces = { ...entry, digit: pieces, number: pieces };
    const leaks = [];
    for (const [table, column] of textColumns()) {
      for (const [shape, value] of [['as it is', HOSTILE], ['in a list', JSON.stringify([HOSTILE, pieces, entry, inPieces])]]) {
        withValue(table, column, value, (files) => {
          for (const [file, text] of Object.entries(files)) {
            if (TAKEN_OVER.test(text)) leaks.push(`${table}.${column} ${shape} -> ${file.replace(/-\d+$/, '')}`);
          }
        });
      }
    }
    assert.deepEqual([...new Set(leaks)], []);
  });

  test('the numbers that are written as extensions were among what was tried', () => {
    const tried = new Set(textColumns().map(([t, c]) => `${t}.${c}`));
    for (const column of ['extensions.number', 'ring_groups.number', 'ring_groups.members', 'queues.number', 'ivrs.number', 'ivrs.options', 'dids.e164', 'devices.sip_username']) {
      assert.ok(tried.has(column), `${column} was not tried`);
    }
  });

  test('a number that is a number is written exactly as it was', () => {
    const ext = db.prepare("SELECT number, tenant_id FROM extensions WHERE status = 'active' LIMIT 1").get();
    const did = db.prepare('SELECT e164 FROM dids LIMIT 1').get();
    const text = A.renderDialplan(ext.tenant_id) + A.renderFromPstn();
    assert.match(text, new RegExp(`^exten => ${ext.number},1,`, 'm'));
    assert.ok(text.includes(`exten => ${did.e164},1,`), `${did.e164} is not an extension in the files`);
  });

  test('a list of members is the numbers in it, as they were stored, and nothing else', async () => {
    const { storedNumbers } = await import('../src/lib/config-safe.js');
    // Kept exactly: a leading zero is part of the number.
    assert.deepEqual(storedNumbers('["1001","0101",1002,"*72"]'), ['1001', '0101', '1002', '*72']);
    // Left out, not repaired: "10 01" is not extension 1001.
    assert.deepEqual(storedNumbers('["10 01","1001,1,System(x)",["600","1"],{"a":1},null,true,1.5,"","_X.","1001"]'), ['1001']);
    // And a list, or nothing.
    for (const notAList of ['{"0":"1001"}', '"1001"', '1001', 'null', 'not json', '', null, undefined]) {
      assert.deepEqual(storedNumbers(notAList), [], String(notAList));
    }
  });

  test('a number that is not one is not repaired into somebody else\'s', () => {
    // "10 01" with the space taken out is 1001, and 1001 is a person.
    const [mine, other] = db.prepare("SELECT id, number, tenant_id FROM extensions WHERE status = 'active' AND tenant_id = (SELECT tenant_id FROM extensions LIMIT 1) LIMIT 2").all();
    const spaced = `${mine.number.slice(0, 2)} ${mine.number.slice(2)}`;
    const defines = (text, number) => text.split('\n').filter((l) => l.startsWith(`exten => ${number},1,`)).length;
    const before = A.renderDialplan(mine.tenant_id);
    const after = undone(() => {
      db.prepare('UPDATE extensions SET number = ? WHERE id = ?').run(spaced, other.id);
      return A.renderDialplan(mine.tenant_id);
    });
    assert.ok(defines(before, mine.number) >= 1);
    assert.equal(defines(after, mine.number), defines(before, mine.number), `${mine.number} was defined a second time`);
    assert.equal(defines(after, other.number), 0);
    assert.match(after, /^exten => invalid[0-9a-f]{10},1,/m, 'the row should be written as a name nothing dials');
    assert.ok(!after.includes(spaced));
  });

  test('a member that is not a number is left out of the group, and the rest of it still rings', () => {
    const group = db.prepare("SELECT id, tenant_id, number, members FROM ring_groups WHERE members LIKE '[%' LIMIT 1").get();
    const real = JSON.parse(group.members).map(String);
    assert.ok(real.length >= 1);
    const toggle = (text) => text.split('\n').filter((l) => /^exten => \*\d+\*/.test(l) && l.includes(`${group.number}*`));
    const before = toggle(A.renderDialplan(group.tenant_id));
    const after = toggle(undone(() => {
      db.prepare('UPDATE ring_groups SET members = ? WHERE id = ?').run(JSON.stringify([...real, [real[0], '1'], `${real[0]} 9`, { n: 1 }]), group.id);
      return A.renderDialplan(group.tenant_id);
    }));
    assert.ok(before.length >= real.length);
    assert.deepEqual(after, before);
  });

  test('and outside generation it is whatever the row holds', () => {
    const ext = db.prepare('SELECT id FROM extensions LIMIT 1').get();
    undone(() => {
      db.prepare('UPDATE extensions SET number = ? WHERE id = ?').run(HOSTILE, ext.id);
      assert.equal(db.prepare('SELECT number FROM extensions WHERE id = ?').get(ext.id).number, HOSTILE);
    });
  });
});

/**
 * The ledger, read back. See `ledger`, above: this is what makes the suites
 * before it mean what they say.
 */
describe('nothing passed by not being looked at', () => {
  test('every column tried was either refused by the database or had its files read', () => {
    assert.ok(ledger.tried.size > 200, `only ${ledger.tried.size} columns were tried`);
    const neither = [...ledger.tried].filter((key) => !ledger.refused.has(key) && !(ledger.inspected.get(key) > 0));
    assert.deepEqual(neither, []);
  });

  test('no renderer failed on anything it was given', () => {
    // A renderer that throws on a hostile value has written nothing, which
    // is safe -- and is also a file nobody checked, and a switch that cannot
    // be configured until somebody finds the row. The guard makes every
    // value something that can be written, so nothing should throw.
    assert.deepEqual(Object.fromEntries(ledger.failed), {});
  });

  test('the columns that are written into the files were read with every file made', () => {
    const every = renderers().length;
    for (const column of ['extensions.number', 'ring_groups.number', 'ring_groups.members', 'ring_groups.name', 'queues.number', 'ivrs.number', 'ivrs.options', 'dids.e164', 'devices.sip_username', 'devices.label']) {
      assert.equal(ledger.inspected.get(column), every, `${column}: ${ledger.inspected.get(column) ?? 0} of ${every} files were read`);
    }
  });
});

describe('text in a request', () => {
  let parse;
  let z;
  before(async () => {
    ({ parse } = await import('../src/lib/http.js'));
    ({ z } = await import('zod'));
  });
  const fails = (schema, body) => {
    try {
      parse(schema, body);
      return null;
    } catch (err) {
      return err.details;
    }
  };

  test('a name cannot contain a line break, and the field is named', () => {
    const schema = z.object({ name: z.string(), members: z.array(z.object({ label: z.string() })).optional() });
    assert.deepEqual(fails(schema, { name: 'Sales\n[x]' }), { name: 'Cannot contain a line break' });
    assert.deepEqual(fails(schema, { name: 'Sales\r' }), { name: 'Cannot contain a line break' });
    assert.deepEqual(fails(schema, { name: 'Sales\u2028x' }), { name: 'Cannot contain a line break' });
    assert.deepEqual(fails(schema, { name: 'ok', members: [{ label: 'a' }, { label: 'b\nc' }] }), { 'members.1.label': 'Cannot contain a line break' });
    assert.equal(fails(schema, { name: 'Sales & Support — “West”' }), null);
  });

  test('prose can', () => {
    const schema = z.object({ note: z.string(), notes: z.string(), template: z.string(), address: z.string(), instructions: z.string() });
    assert.equal(fails(schema, { note: 'a\nb', notes: 'a\r\nb', template: '[x]\nk=v\n', address: '1 Main St\nSuite 2', instructions: 'Greet.\n\nThen ask.' }), null);
  });

  test('nothing can contain a control character', () => {
    const schema = z.object({ name: z.string(), note: z.string() });
    assert.deepEqual(fails(schema, { name: 'a\u0000b', note: 'x' }), { name: 'Contains a character that cannot be used here' });
    assert.deepEqual(fails(schema, { name: 'a', note: 'x\u001b[31m' }), { note: 'Contains a character that cannot be used here' });
    assert.equal(fails(schema, { name: 'a\tb', note: 'x\ty' }), null);
  });

  test('a payload nobody reads the inside of is taken whole', () => {
    // A handset's account of a wake that failed. The stack is lines.
    const schema = z.object({ call_id: z.string(), report: z.unknown().optional() });
    const report = { outcome: 'failed', stack: 'Error: failed\n    at wake (app.js:1:1)', log: ['a\nb'], nested: { why: 'x\r\ny' } };
    assert.equal(fails(schema, { call_id: 'abc', report }), null);
    assert.equal(fails(schema, { call_id: 'abc', report: 'one\ntwo' }), null);
    // Its neighbours are still one line.
    assert.deepEqual(fails(schema, { call_id: 'a\nb', report }), { call_id: 'Cannot contain a line break' });
  });

  test('a sign-in password is whatever was typed, where the route says it is one', async () => {
    const { signInPassword } = await import('../src/lib/http.js');
    const schema = z.object({ email: z.string(), password: z.string().min(1) });
    const body = { email: 'dana@acme.example', password: 'correct\nhorse9' };
    assert.deepEqual(parse(schema, body, signInPassword), body);
    assert.deepEqual(parse(schema, { ...body, password: 'tab\there\u0001' }, signInPassword), { ...body, password: 'tab\there\u0001' });
    for (const field of ['new_password', 'current_password', 'admin_password']) {
      const s = z.object({ [field]: z.string() });
      assert.deepEqual(parse(s, { [field]: 'a\r\nb' }, signInPassword), { [field]: 'a\r\nb' });
    }
    // Only the password. The address beside it is still one line.
    try {
      parse(schema, { email: 'dana@acme.example\nx', password: 'ok' }, signInPassword);
      assert.fail('a line break in the address was accepted');
    } catch (err) {
      assert.deepEqual(err.details, { email: 'Cannot contain a line break' });
    }
  });

  test('and nowhere else: a trunk\'s password is a line of pjsip.conf', () => {
    // Why the exemption is asked for by the route and not read off the name.
    const trunk = z.object({ name: z.string(), password: z.string().optional() });
    assert.deepEqual(fails(trunk, { name: 'Carrier', password: 'x\ntype=identify' }), { password: 'Cannot contain a line break' });
  });

  test('a field that was left out is still "Required"', () => {
    assert.deepEqual(fails(z.object({ name: z.string() }), {}), { name: 'Required' });
  });
});
