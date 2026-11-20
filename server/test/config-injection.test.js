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

function generateAll() {
  const out = {};
  const add = (name, fn) => {
    out[name] = fn();
  };
  for (const id of tenants) {
    add(`pjsip-${id}`, () => A.renderPjsipConf(id));
    add(`dialplan-${id}`, () => A.renderDialplan(id));
  }
  add('from-pstn', A.renderFromPstn);
  add('outbound', A.renderOutbound);
  add('trunks', A.renderTrunks);
  add('features', A.renderFeatures);
  add('voicemail', A.renderVoicemailConf);
  add('parking', A.renderParkingConf);
  return out;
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

/** Writes `value` into one column of every row, generates, and puts it back. */
function withValue(table, column, value, look) {
  db.exec('SAVEPOINT probe');
  try {
    try {
      db.prepare(`UPDATE ${table} SET ${column} = ?`).run(value);
    } catch {
      return; // a constraint would not have let it be stored at all
    }
    let files;
    try {
      files = generateAll();
    } catch {
      return; // a value the generator refuses outright is not written anywhere
    }
    look(files);
  } finally {
    db.exec('ROLLBACK TO probe; RELEASE probe');
  }
}

describe('the generated configuration', () => {
  test('every file is generated from the demo data, and there is a lot to try', () => {
    const files = generateAll();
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
    db.exec('SAVEPOINT one');
    db.prepare('UPDATE ring_groups SET name = ? WHERE id = ?').run('Sales\nexten => 999,1,Dial(PJSIP/x)\n${SHELL(id)}', group.id);
    const text = A.renderDialplan(group.tenant_id);
    db.exec('ROLLBACK TO one; RELEASE one');
    const line = text.split('\n').find((l) => l.includes('NoOp(Ring group Sales'));
    assert.ok(line, 'the ring group line is still there');
    assert.doesNotMatch(text, /^exten => 999,/m);
    assert.doesNotMatch(line, /\$\{SHELL/);
  });

  test('reads outside generation are as they were stored', () => {
    // A note is allowed its line breaks everywhere else.
    db.exec('SAVEPOINT two');
    const t = tenants[0];
    db.prepare('UPDATE tenants SET address = ? WHERE id = ?').run('1 Main St\nSuite ${x}', t);
    assert.equal(db.prepare('SELECT address FROM tenants WHERE id = ?').get(t).address, '1 Main St\nSuite ${x}');
    assert.equal(db.prepare('SELECT address FROM tenants WHERE id = ?').all(t)[0].address, '1 Main St\nSuite ${x}');
    db.exec('ROLLBACK TO two; RELEASE two');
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

  test('a field that was left out is still "Required"', () => {
    assert.deepEqual(fails(z.object({ name: z.string() }), {}), { name: 'Required' });
  });
});
