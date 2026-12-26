import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { storageRoot } from './voicemail.js';

/**
 * Messages that were left in another account's mailbox.
 *
 * Until the section of the dialplan do-not-disturb sends a call to had the
 * account in its name (VM_LINE in services/asterisk.js), two accounts with an
 * extension 1001 shared one, and a caller to a line on do-not-disturb could
 * leave their message with the other account. Nothing said so at the time.
 *
 * The switch writes a note beside every message, and it has what is needed:
 * the section the message was left through (`context=vm-1001`, the old name)
 * and the phone or trunk the call came in by (`callerchan=PJSIP/...`), which
 * belongs to one account. Where that is not the account whose folder the
 * message is in, it is in the wrong place.
 *
 * Read only. What to do about somebody else's message is for a person to
 * decide, and a message already deleted or moved off this server cannot be
 * found. One that came in by a trunk several accounts share, or from a phone
 * since removed, is counted as unsure when more than one account has that
 * extension: the note does not say which of them was rung.
 */
export function misfiledVoicemail({ root = storageRoot() } = {}) {
  const out = { read: 0, wrong: [], unsure: [] };
  const names = new Map(db.prepare('SELECT id, name FROM tenants').all().map((t) => [t.id, t.name]));
  const phone = db.prepare('SELECT tenant_id FROM devices WHERE sip_username = ?');
  const trunk = db.prepare("SELECT owner_id FROM trunks WHERE id = ? AND owner_type = 'tenant'");
  const others = db.prepare('SELECT 1 FROM extensions WHERE number = ? AND tenant_id != ?');
  const list = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  for (const account of list(root)) {
    const holds = Number(/^tenant-(\d+)$/.exec(account.name)?.[1]);
    if (!holds) continue;
    for (const box of list(path.join(root, account.name))) {
      for (const folder of list(path.join(root, account.name, box.name))) {
        for (const file of list(path.join(root, account.name, box.name, folder.name))) {
          if (!/^msg\d+\.txt$/.test(file.name)) continue;
          const where = path.join(root, account.name, box.name, folder.name, file.name);
          let note;
          try {
            note = fs.readFileSync(where, 'utf8');
          } catch {
            continue;
          }
          out.read++;
          const number = /^context=vm-(\d+)\s*$/m.exec(note)?.[1];
          if (!number) continue;
          const by = /^callerchan=PJSIP\/(.+)-[0-9a-f]+(?:;\d)?\s*$/m.exec(note)?.[1] ?? '';
          const from = phone.get(by)?.tenant_id ?? trunk.get(Number(/^trunk-(\d+)$/.exec(by)?.[1] ?? 0))?.owner_id ?? null;
          if (from === holds || (!from && !others.get(number, holds))) continue;
          const left = Number(/^origtime=(\d+)/m.exec(note)?.[1]);
          const row = {
            file: where, mailbox: box.name, tenant_id: holds, account: names.get(holds) ?? `account ${holds}`,
            left_at: left ? new Date(left * 1000).toISOString() : '',
            from_tenant_id: from, from_account: from ? names.get(from) ?? `account ${from}` : '',
          };
          (from ? out.wrong : out.unsure).push(row);
        }
      }
    }
  }
  return out;
}
