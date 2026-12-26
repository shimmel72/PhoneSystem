import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { normalizeMac } from '../lib/mac.js';
import { textProblems } from '../lib/config-safe.js';
import { assertNumberFree } from '../lib/numbering.js';
import { assertTenantServed, subscriptionsHeld } from '../lib/service.js';
import { serviceNumberRefusal } from '../lib/service-numbers.js';
import { modelNeedsSerial } from './device-redirect.js';

/**
 * Setting up an account's people, lines and phones from a spreadsheet.
 *
 * One row is one person: their login, their line and number, and optionally
 * the desk phone on their desk. A row is checked first (`preview`) and only
 * then carried out (`apply`), and running the same file twice does nothing
 * the second time: a person already on the account by that email, a line
 * they already hold, a phone already on the account by that MAC are each
 * reported as already there and left alone.
 *
 * A row is all or nothing. The three steps are three requests, and one
 * refused half way used to leave a person and a line with no phone, which
 * then had to be taken apart by hand before the row could be corrected. Now
 * what the row made is taken away again and the file can simply be fixed and
 * run once more. What was there before the row is never touched by that.
 *
 * Carrying a row out goes through the portal's own API, as the person who
 * pressed Import, one request per step -- the same requests the Users and
 * Devices pages make. So every rule those pages are held to holds here too
 * (who may do it, seat limits, a number belonging to the account, a phone
 * model the account may use, the audit log), and there is no second copy of
 * any of them to drift.
 */

export const COLUMNS = [
  ['name', 'Full name. Required.'],
  ['email', 'Their sign-in address. Required.'],
  ['role', 'user or admin. Blank means user.'],
  ['extension', 'Their extension, 2 to 6 digits. Blank means no line.'],
  ['number', 'A spare phone number on the account for them (+1...). Required with an extension.'],
  ['plan', 'Subscription plan name. Blank means the account default.'],
  ['device_label', 'A name for their desk phone. Blank means no phone.'],
  ['device_kind', 'desk_phone, softphone, ata or conference. Blank means desk_phone.'],
  ['mac_address', 'The desk phone MAC address, for automatic set-up.'],
  ['phone_model', 'Make and model exactly as the Devices page lists them, e.g. "Yealink T4x / T5x series".'],
  ['serial_number', 'The serial number from the sticker under the phone (Yealink calls it the Machine ID). Required for the makes whose phones cannot be registered without it, such as Yealink; blank for the rest.'],
];

export const MAX_ROWS = 500;

export function templateCsv() {
  return [
    COLUMNS.map(([c]) => c).join(','),
    'Dana Smith,dana@example.com,user,1001,+12165550100,,Dana desk phone,desk_phone,00:15:65:aa:bb:cc,Yealink T4x / T5x series,3146010101234567',
    'Lee Jones,lee@example.com,admin,1002,+12165550101,,,,,,',
    '',
  ].join('\r\n');
}

/**
 * A CSV file as rows of cells: quoted fields, doubled quotes, CRLF or LF.
 * Each row carries the line of the file it starts on, which is what a
 * person looking at the file in an editor counts by; a quote that is opened
 * and never closed is an error, not a reason for the rest of the file to
 * disappear into one cell.
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let quoteLine = 0;
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else {
        if (c === '\n') line++;
        cell += c;
      }
    } else if (c === '"' && cell === '') {
      quoted = true;
      quoteLine = line;
    } else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell);
      row.line = rowLine;
      rows.push(row);
      row = [];
      cell = '';
      line++;
      rowLine = line;
    } else cell += c;
  }
  if (quoted) {
    throw new HttpError(422, `A quote opened on line ${quoteLine} of the file is never closed. Correct that line and check the file again.`);
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    row.line = rowLine;
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const E164 = (v) => {
  const d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return '';
};

/**
 * Every row checked against the file and the account as it stands, without
 * changing anything. Each row comes back with what would happen to it and
 * every problem found, in words that say what to change.
 */
export function preview(tenant, text) {
  const table = parseCsv(text);
  if (!table.length) throw new HttpError(422, 'The file is empty. Download the template and fill it in.');
  const header = table[0].map((h) => h.trim().toLowerCase());
  const missing = ['name', 'email'].filter((c) => !header.includes(c));
  if (missing.length) {
    throw new HttpError(422, `The first line must name the columns; ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing. Download the template to start from.`);
  }
  const unknown = header.filter((h) => h && !COLUMNS.some(([c]) => c === h));
  const body = table.slice(1);
  if (body.length > MAX_ROWS) throw new HttpError(413, `That file has ${body.length} rows; import at most ${MAX_ROWS} at a time.`);

  const models = db
    .prepare(
      `SELECT * FROM phone_models
        WHERE status = 'active' AND (reseller_id IS NULL OR reseller_id = ?)`,
    )
    .all(tenant.reseller_id);
  const plans = db.prepare("SELECT id, name FROM plans WHERE status = 'active' AND (reseller_id IS NULL OR reseller_id = ?)").all(tenant.reseller_id);
  // The account's limit on subscriptions, counted down as the file's rows would
  // take them: a file that asks for more than are left is said to, row by row,
  // rather than running out half way through.
  const cap = tenant.max_subscriptions ?? null;
  let seats = cap === null ? Infinity : cap - subscriptionsHeld(db, tenant.id);
  let unserved = '';
  try {
    assertTenantServed(tenant, 'import people into it');
  } catch (err) {
    unserved = err.message;
  }
  const seen = { email: new Map(), extension: new Map(), number: new Map(), mac: new Map(), 'serial number': new Map() };

  const rows = body.map((cells, i) => {
    const line = cells.line ?? i + 2;
    const get = (name) => {
      const at = header.indexOf(name);
      return at >= 0 ? String(cells[at] ?? '').trim() : '';
    };
    const r = {
      line,
      name: get('name'),
      email: get('email').toLowerCase(),
      role: get('role').toLowerCase() || 'user',
      extension: get('extension'),
      number: get('number'),
      plan: get('plan'),
      device_label: get('device_label'),
      device_kind: get('device_kind').toLowerCase() || 'desk_phone',
      mac_address: get('mac_address'),
      phone_model: get('phone_model'),
      serial_number: get('serial_number'),
    };
    const errors = unserved ? [unserved] : [];
    const steps = [];
    const dup = (kind, value) => {
      if (!value) return;
      const before = seen[kind].get(value);
      if (before) errors.push(`${kind.replace('_', ' ')} ${value} is also on line ${before}`);
      else seen[kind].set(value, line);
    };

    if (r.name.length < 2) errors.push('name is required');
    // The same rules the Users page's save is held to, so a row that passes
    // here is not refused halfway through the import.
    if (Object.keys(textProblems({ name: r.name, device_label: r.device_label, serial_number: r.serial_number })).length) {
      errors.push('name, device_label and serial_number must be one line, with no control characters');
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)) errors.push('email is not an email address');
    if (!['user', 'admin'].includes(r.role)) errors.push('role must be user or admin');
    dup('email', r.email);

    const person = r.email ? db.prepare('SELECT id, tenant_id, status, plan_id FROM users WHERE lower(email) = ?').get(r.email) : null;
    // Not which account, or whether it is staff: only that this address
    // cannot be used for a new login here.
    if (person && person.tenant_id !== tenant.id) errors.push(`${r.email} cannot be used for a new login here`);
    else if (!person && r.email && db.prepare('SELECT 1 FROM staff WHERE lower(email) = ?').get(r.email)) {
      errors.push(`${r.email} cannot be used for a new login here`);
    }
    const held = person && person.tenant_id === tenant.id
      ? db.prepare("SELECT number FROM extensions WHERE user_id = ? ORDER BY status != 'active', id LIMIT 1").get(person.id)
      : null;
    let takesSeat = false;
    const wantsPhone = Boolean(r.device_label || r.mac_address || r.phone_model || r.serial_number);
    steps.push(person ? 'person already on the account' : 'add person');

    if (r.extension) {
      if (!/^\d{2,6}$/.test(r.extension)) errors.push('extension must be 2 to 6 digits');
      else if (serviceNumberRefusal(r.extension)) errors.push(serviceNumberRefusal(r.extension));
      dup('extension', r.extension);
      if (held) {
        steps.push(held.number === r.extension ? 'line already set up' : `already has line ${held.number}; left as it is`);
      } else {
        const taken = db.prepare('SELECT 1 FROM extensions WHERE tenant_id = ? AND number = ?').get(tenant.id, r.extension);
        if (taken) errors.push(`extension ${r.extension} is already in use on this account`);
        else if (!serviceNumberRefusal(r.extension)) {
          // A ring group's, queue's or menu's number is as taken as a person's.
          try {
            assertNumberFree(tenant.id, r.extension);
          } catch (err) {
            errors.push(err.message);
          }
        }
        if (person && person.tenant_id === tenant.id && person.status !== 'active') {
          errors.push(`${r.email} has a login that is switched off; switch it on before giving them a line`);
        }
        takesSeat = !person?.plan_id;
        const e164 = E164(r.number);
        if (!e164) errors.push('number is needed with an extension, as +1 and ten digits');
        else {
          dup('number', e164);
          const did = db.prepare('SELECT * FROM dids WHERE e164 = ?').get(e164);
          const ours = did && (did.tenant_id === tenant.id || (did.tenant_id === null && did.reseller_id === tenant.reseller_id));
          if (!ours) errors.push(`${e164} is not a number this account has; add it under Phone numbers first`);
          else if (did.destination_id && did.destination_type !== 'unrouted') errors.push(`${e164} already rings somewhere; release it first`);
          else r.did_id = did.id;
        }
        if (r.plan) {
          const plan = plans.find((p) => p.name.toLowerCase() === r.plan.toLowerCase());
          if (!plan) errors.push(`plan "${r.plan}" is not one this account can use`);
          else r.plan_id = plan.id;
        } else if (tenant.plan_id) {
          // The account's default plan, as the Users page would offer.
          r.plan_id = tenant.plan_id;
        } else {
          errors.push('plan is needed: this account has no default plan, so name one in the plan column');
        }
        steps.push(`give line ${r.extension} on ${E164(r.number) || r.number}`);
      }
    } else if (r.number || r.plan) {
      errors.push('a number or plan needs an extension to go with');
    }

    if (wantsPhone && !r.extension && !held) {
      errors.push('a phone needs a line to ring: give this person an extension as well');
    }
    if (wantsPhone) {
      if (!['desk_phone', 'softphone', 'ata', 'conference'].includes(r.device_kind)) errors.push('device_kind must be desk_phone, softphone, ata or conference');
      if (!r.device_label) r.device_label = r.phone_model || `${r.name} phone`;
      let mac = '';
      let needsSerial = false;
      if (r.mac_address) {
        try {
          mac = normalizeMac(r.mac_address);
        } catch {
          mac = '';
        }
        if (!mac) errors.push(`mac_address ${r.mac_address} is not a MAC address (12 hex digits)`);
        else dup('mac', mac);
      }
      if (r.phone_model) {
        const want = r.phone_model.toLowerCase().replace(/\s+/g, ' ');
        const model = models.find((m) => `${m.vendor} ${m.model}`.toLowerCase() === want || m.model.toLowerCase() === want);
        if (!model) errors.push(`phone_model "${r.phone_model}" is not one of the models on the Devices page`);
        else {
          r.phone_model_id = model.id;
          needsSerial = modelNeedsSerial(model);
        }
      }
      const there = mac
        ? db
            .prepare(
              `SELECT d.id, d.tenant_id, d.user_id, u.name AS holder FROM devices d LEFT JOIN users u ON u.id = d.user_id
                WHERE d.mac_address = ? ORDER BY d.tenant_id = ? DESC LIMIT 1`,
            )
            .get(mac, tenant.id)
        : null;
      if (there && there.tenant_id !== tenant.id) errors.push(`MAC ${mac} is a phone on another account`);
      // With no MAC to know it by, their phone of the same name is that phone.
      const same = there ?? (!mac && person ? db.prepare('SELECT id, tenant_id, user_id FROM devices WHERE tenant_id = ? AND user_id = ? AND label = ?').get(tenant.id, person.id, r.device_label) : null);
      r.device_exists = Boolean(same && same.tenant_id === tenant.id);
      r.mac = mac;
      // A phone already on the account is left as it is, so nothing about it
      // is asked for; one to be added is held to what adding it will need.
      if (!r.device_exists) {
        // What a spreadsheet program does to sixteen digits it takes for a
        // number: the last ones are gone, and saved that way.
        if (/^\d(\.\d+)?e\+?\d+$/i.test(r.serial_number)) {
          errors.push(`serial_number ${r.serial_number} has been rounded by the spreadsheet program: make that column text, type it again and save the file`);
        }
        if (needsSerial && !r.serial_number) {
          errors.push(`serial_number is needed for a ${r.phone_model}: it is on the sticker under the phone, and in its status menu as the Machine ID`);
        }
        dup('serial number', r.serial_number);
        const twin = r.serial_number
          ? db.prepare('SELECT label FROM devices WHERE tenant_id = ? AND lower(serial_number) = lower(?) LIMIT 1').get(tenant.id, r.serial_number)
          : null;
        if (twin) {
          errors.push(`serial number ${r.serial_number} is already on the phone "${twin.label}" on this account: check the sticker, or correct the row to match that phone`);
        }
        // As the Devices page's own save has it.
        if (r.device_label.length < 2) errors.push('device_label must be at least 2 characters');
      }
      steps.push(
        !r.device_exists
          ? `add phone "${r.device_label}"`
          : there && there.user_id !== (person?.id ?? null)
            ? `phone already on the account${there.holder ? `, for ${there.holder}` : ''}; left as it is`
            : 'phone already on the account',
      );
    }

    // Last, so a row that will not be carried out does not use a seat up.
    if (takesSeat && !errors.length && --seats < 0) {
      errors.push(`the account is at its limit of ${cap} subscription${cap === 1 ? '' : 's'}: raise the limit on the account, or remove somebody else's subscription first`);
    }

    return { ...r, errors, steps, ok: errors.length === 0 };
  });

  return {
    rows,
    unknown_columns: unknown,
    ready: rows.filter((r) => r.ok).length,
    problems: rows.filter((r) => !r.ok).length,
  };
}

/**
 * What a row could change, as it stands before the row is carried out. Read
 * from the database and not kept from the answers, so a step whose answer
 * never arrived is undone like any other.
 */
function rowState(tenant, r) {
  const person = db.prepare('SELECT id, plan_id FROM users WHERE lower(email) = ? AND tenant_id = ?').get(r.email, tenant.id) ?? null;
  const ids = (table) => (person ? db.prepare(`SELECT id FROM ${table} WHERE user_id = ?`).all(person.id).map((x) => x.id) : []);
  return {
    person,
    lines: ids('extensions'),
    devices: ids('devices'),
    // Being listed as somebody who may have a line here, which giving them
    // one adds and taking it away removes.
    listed: person ? db.prepare('SELECT * FROM endpoint_users WHERE user_id = ? AND tenant_id = ?').get(person.id, tenant.id) : null,
    did: r.did_id ? db.prepare('SELECT id, tenant_id FROM dids WHERE id = ?').get(r.did_id) : null,
    service_start: db.prepare('SELECT service_start FROM tenants WHERE id = ?').get(tenant.id).service_start,
  };
}

/**
 * Takes away what a failed row made, and only that: the same requests the
 * Users and Devices pages make to remove a person, a line and a phone, then
 * the few things those leave as they became rather than as they were.
 */
async function undoRow(call, tenant, r, was) {
  const q = `?tenantId=${tenant.id}`;
  const now = rowState(tenant, r);
  if (now.person && !was.person) {
    await call('DELETE', `/users/${now.person.id}${q}`);
  } else if (now.person) {
    if (now.lines.length && !was.lines.length) await call('DELETE', `/people/${now.person.id}/service${q}`);
    const kept = new Set(was.devices);
    for (const id of rowState(tenant, r).devices) if (!kept.has(id)) await call('DELETE', `/devices/${id}${q}`);
    // Removing service also takes the plan off; one they already had stays.
    if (was.person.plan_id !== null) db.prepare('UPDATE users SET plan_id = ? WHERE id = ?').run(was.person.plan_id, now.person.id);
    // It takes them off the list of who may have a line as well, whether or
    // not this row put them there.
    const { listed, lines } = rowState(tenant, r);
    if (was.listed && !listed) {
      const columns = Object.keys(was.listed);
      db.prepare(`INSERT INTO endpoint_users (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(was.listed));
    } else if (listed && !was.listed && !lines.length) {
      db.prepare('DELETE FROM endpoint_users WHERE id = ?').run(listed.id);
    }
  }
  // Losing the line made the number spare on the account. One that came out
  // of the reseller's stock goes back there. Only a number nothing rings: if
  // somebody has put it to use in the meantime it is theirs.
  if (was.did && was.did.tenant_id === null) {
    db.prepare('UPDATE dids SET tenant_id = NULL WHERE id = ? AND tenant_id = ? AND destination_id IS NULL').run(was.did.id, tenant.id);
  }
  // The account's first line is the day its billing begins, and there is not
  // one after all.
  if (!was.service_start && !subscriptionsHeld(db, tenant.id)) {
    db.prepare('UPDATE tenants SET service_start = NULL WHERE id = ?').run(tenant.id);
  }
}

/**
 * Carries out the rows that passed, in order, through the portal's own API
 * as the person importing. A row stops at its first refusal, which is
 * reported with the API's own words, and what the row had already made is
 * taken away again; the rows after it still go ahead.
 */
export async function apply(tenant, text, { origin, authorization, resellerHeader, onProgress = () => {} }) {
  const checked = preview(tenant, text);
  const call = async (method, path, body) => {
    const res = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization,
        ...(resellerHeader ? { 'x-reseller': resellerHeader } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = json?.details ? ` (${Object.entries(json.details).map(([k, v]) => `${k}: ${v}`).join('; ')})` : '';
      throw new Error(`${json?.error || `refused (${res.status})`}${detail}`);
    }
    return json;
  };
  const q = `?tenantId=${tenant.id}`;

  const results = [];
  for (const r of checked.rows) {
    onProgress(results.length, checked.rows.length);
    if (!r.ok) {
      results.push({ line: r.line, email: r.email, outcome: 'skipped', detail: r.errors.join('; ') });
      continue;
    }
    const done = [];
    const was = rowState(tenant, r);
    try {
      let person = db.prepare('SELECT id FROM users WHERE lower(email) = ? AND tenant_id = ?').get(r.email, tenant.id);
      if (!person) {
        const made = await call('POST', `/users${q}`, {
          name: r.name,
          email: r.email,
          // A password nobody knows: they set their own from the welcome
          // email the portal sends when a login is made.
          password: crypto.randomBytes(18).toString('base64url'),
          role: r.role === 'admin' ? 'customer_admin' : 'customer_user',
          tenant_id: tenant.id,
        });
        person = { id: made.data?.id ?? made.id };
        done.push('person added');
      }
      if (r.extension) {
        const held = db.prepare('SELECT 1 FROM extensions WHERE user_id = ?').get(person.id);
        if (!held) {
          await call('POST', `/people/${person.id}/service${q}`, {
            extension: r.extension,
            did_id: r.did_id,
            ...(r.plan_id ? { plan_id: r.plan_id } : {}),
          });
          done.push(`line ${r.extension}`);
        }
      }
      if (r.device_label && !r.device_exists) {
        // Giving somebody service makes them a phone with no MAC yet. The
        // phone in the file is that phone, so it is filled in rather than a
        // second one added beside it.
        const blank = r.device_kind === 'desk_phone'
          ? db
              .prepare("SELECT id FROM devices WHERE tenant_id = ? AND user_id = ? AND kind = 'desk_phone' AND mac_address = '' AND phone_model_id IS NULL ORDER BY id LIMIT 1")
              .get(tenant.id, person.id)
          : null;
        if (blank) {
          await call('PATCH', `/devices/${blank.id}${q}`, {
            label: r.device_label,
            ...(r.mac ? { mac_address: r.mac } : {}),
            ...(r.phone_model_id ? { phone_model_id: r.phone_model_id } : {}),
            ...(r.serial_number ? { serial_number: r.serial_number } : {}),
          });
          done.push('phone set up');
        } else {
          await call('POST', `/devices${q}`, {
            label: r.device_label,
            kind: r.device_kind,
            user_id: person.id,
            ...(r.mac ? { mac_address: r.mac } : {}),
            ...(r.phone_model_id ? { phone_model_id: r.phone_model_id } : {}),
            ...(r.serial_number ? { serial_number: r.serial_number } : {}),
          });
          done.push('phone added');
        }
      }
      results.push({ line: r.line, email: r.email, outcome: done.length ? 'done' : 'already there', detail: done.join(', ') });
    } catch (err) {
      const why = String(err.message).slice(0, 300);
      let left = '';
      try {
        await undoRow(call, tenant, r, was);
      } catch (undoErr) {
        left = String(undoErr.message).slice(0, 200);
      }
      results.push({
        line: r.line,
        email: r.email,
        outcome: 'failed',
        detail: left
          ? `${done.join(', ') || 'started'}; then ${why}. What had been made could not all be taken away again (${left}): check this person on the Users page`
          : `${why}. Nothing from this line was kept: correct it and run the file again` +
            (done.includes('person added') ? ' (they may already have had the welcome email; they get another then)' : ''),
      });
    }
  }
  return {
    results,
    done: results.filter((r) => r.outcome === 'done').length,
    already: results.filter((r) => r.outcome === 'already there').length,
    failed: results.filter((r) => r.outcome === 'failed').length,
    skipped: results.filter((r) => r.outcome === 'skipped').length,
  };
}
