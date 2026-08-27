import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Finding a message the moment somebody asks for it.
 *
 * ---------------------------------------------------------------------------
 * The report
 *
 * "Voicemails are taking wayyy too long to show up in the mobile app. I
 * started to think it wasn't working."
 *
 * app_voicemail writes a message into the spool and tells the database
 * nothing. The portal found it with a directory walk on a timer -- a minute by
 * default -- so for up to a minute the message existed on disk, played fine
 * from a handset, and appeared on no screen. The app made that worse by only
 * asking when a tab was opened, so the two waits stacked.
 *
 * The fix is that a request freshens the mailbox the request is about. These
 * tests pin the two things that makes safe.
 *
 * ---------------------------------------------------------------------------
 * Why the cost matters as much as the behaviour
 *
 * ingest() calls sealIfWanted(), which READS AND SHA-256 HASHES the whole
 * recording -- and did so for every file on every pass, indexed or not. That
 * is a fair background price for noticing a file that changed underneath the
 * database. On a request path it is fifty file reads to answer "anything
 * new?", and with MWI now triggering a fetch per arriving message it would be
 * fifty reads per message.
 *
 * So `onlyNew` is not a tuning knob, it is what makes the request path
 * survivable, and the test below counts reads rather than trusting the flag.
 * ---------------------------------------------------------------------------
 */

let db;
let store;
let root;
let tenantId;
let boxId;

const uniq = () => Math.random().toString(36).slice(2, 10);

/** A minimal WAV, so the file on disk is a real one. */
const wav = () => {
  const data = Buffer.alloc(160);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};

before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-vm-'));
  root = path.join(home, 'voicemail');
  fs.mkdirSync(root, { recursive: true });
  process.env.DB_PATH = path.join(home, 'test.db');
  // VOICEMAIL_DIR. There are two storageRoot() functions in this codebase --
  // services/recording.js reads RECORDINGS_DIR, services/voicemail.js reads
  // VOICEMAIL_DIR -- and voicemail-store.js imports the second. Set the wrong
  // one and the test still runs, against the checkout's own data/voicemail,
  // where tenant-1 has a spool full of seeded messages.
  process.env.VOICEMAIL_DIR = root;

  const dbModule = await import('../src/db/index.js');
  db = dbModule.db;
  dbModule.migrate();
  store = await import('../src/services/voicemail-store.js');
});

beforeEach(() => {
  const resellerId = Number(
    db.prepare('INSERT INTO resellers (name, slug) VALUES (?,?)').run('R', `r-${uniq()}`)
      .lastInsertRowid,
  );
  tenantId = Number(
    db
      .prepare('INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)')
      .run(resellerId, 'Acme', `acme-${uniq()}`, 'sip.example').lastInsertRowid,
  );
  const extId = Number(
    db
      .prepare('INSERT INTO extensions (tenant_id, number, display_name) VALUES (?,?,?)')
      .run(tenantId, '1001', 'Dana').lastInsertRowid,
  );
  boxId = Number(
    db
      .prepare('INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name) VALUES (?,?,?,?)')
      .run(tenantId, extId, '1001', 'Dana').lastInsertRowid,
  );
});

/** Drops a message into the spool the way app_voicemail would. */
const leaveMessage = (n) => {
  const dir = path.join(root, `tenant-${tenantId}`, '1001', 'INBOX');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `msg${String(n).padStart(4, '0')}.wav`), wav());
  fs.writeFileSync(
    path.join(dir, `msg${String(n).padStart(4, '0')}.txt`),
    [';', '[message]', 'origtime=1756000000', 'callerid="Someone" <5551234>', 'duration=6'].join('\n'),
  );
};

const stored = () =>
  db.prepare(`SELECT count(*) AS n FROM voicemail_messages WHERE box_id = ?`).get(boxId).n;

describe('freshening one mailbox on demand', () => {
  test('finds a message that the timer has not swept yet', () => {
    leaveMessage(0);
    assert.equal(stored(), 0, 'nothing indexed before the scan');

    store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });
    assert.equal(stored(), 1);
  });

  /**
   * The guard that stops one person's request walking the whole account. An
   * empty list means "these mailboxes", of which there are none -- not "all of
   * them". Backwards, this walks every mailbox on the account for somebody who
   * holds none.
   */
  test('an empty mailbox list scans nothing, not everything', () => {
    leaveMessage(0);
    const out = store.scanSpool(tenantId, { boxIds: [], onlyNew: true });
    assert.deepEqual(out, { found: 0, indexed: 0, missing: 0 });
    assert.equal(stored(), 0);
  });

  test('scans only the mailboxes named', () => {
    const otherExt = Number(
      db
        .prepare('INSERT INTO extensions (tenant_id, number, display_name) VALUES (?,?,?)')
        .run(tenantId, '1002', 'Sam').lastInsertRowid,
    );
    const otherBox = Number(
      db
        .prepare('INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name) VALUES (?,?,?,?)')
        .run(tenantId, otherExt, '1002', 'Sam').lastInsertRowid,
    );
    const dir = path.join(root, `tenant-${tenantId}`, '1002', 'INBOX');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'msg0000.wav'), wav());

    leaveMessage(0);
    store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });

    assert.equal(stored(), 1, "the mailbox that was asked for is indexed");
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM voicemail_messages WHERE box_id = ?').get(otherBox).n,
      0,
      'a colleague’s mailbox is left alone',
    );
  });

  /**
   * The one that keeps the request path survivable. Counted rather than
   * asserted from the flag, because the flag is not the cost -- sealIfWanted
   * reading the recording is, and a future change could reintroduce that read
   * without touching onlyNew.
   */
  test('does not re-read a recording it has already indexed', () => {
    leaveMessage(0);
    store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });
    assert.equal(stored(), 1);

    const realRead = fs.readFileSync;
    let wavReads = 0;
    fs.readFileSync = (file, ...rest) => {
      if (String(file).endsWith('.wav')) wavReads++;
      return realRead(file, ...rest);
    };
    try {
      store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });
    } finally {
      fs.readFileSync = realRead;
    }

    assert.equal(wavReads, 0, 'an already-indexed message must not be read again');
    assert.equal(stored(), 1);
  });

  /** A second message still gets found on the next request. */
  test('finds the next message too', () => {
    leaveMessage(0);
    store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });
    leaveMessage(1);
    store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });
    assert.equal(stored(), 2);
  });

  /**
   * The scoped pass must not mark other mailboxes' messages missing. It looked
   * at one mailbox's files; concluding anything about another's rows from that
   * would empty them.
   */
  test('does not mark a mailbox it did not look at as missing', () => {
    const otherExt = Number(
      db
        .prepare('INSERT INTO extensions (tenant_id, number, display_name) VALUES (?,?,?)')
        .run(tenantId, '1003', 'Kim').lastInsertRowid,
    );
    const otherBox = Number(
      db
        .prepare('INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name) VALUES (?,?,?,?)')
        .run(tenantId, otherExt, '1003', 'Kim').lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO voicemail_messages (tenant_id, box_id, msg_id, folder, caller_id_num,
                                       caller_id_name, duration, path, format, bytes, sha256,
                                       status, received_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'stored',?)`,
    ).run(tenantId, otherBox, 'msg0000', 'INBOX', '5559999', 'Kim', 5,
      `tenant-${tenantId}/1003/INBOX/msg0000.wav`, 'wav', 204, 'x', '2026-08-27T00:00:00Z');

    leaveMessage(0);
    store.scanSpool(tenantId, { boxIds: [boxId], onlyNew: true });

    assert.equal(
      db.prepare('SELECT status FROM voicemail_messages WHERE box_id = ?').get(otherBox).status,
      'stored',
    );
  });
});
