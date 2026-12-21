import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { normalizeMac } from '../lib/mac.js';
import { textProblems } from '../lib/config-safe.js';
import { serviceNumberRefusal } from '../lib/service-numbers.js';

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
];

export const MAX_ROWS = 500;

export function templateCsv() {
  return [
    COLUMNS.map(([c]) => c).join(','),
    'Dana Smith,dana@example.com,user,1001,+12165550100,,Dana desk phone,desk_phone,00:15:65:aa:bb:cc,Yealink T4x / T5x series',
    'Lee Jones,lee@example.com,admin,1002,+12165550101,,,,,',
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
      `SELECT id, vendor, model FROM phone_models
        WHERE status = 'active' AND (reseller_id IS NULL OR reseller_id = ?)`,
    )
    .all(tenant.reseller_id);
  const plans = db.prepare("SELECT id, name FROM plans WHERE status = 'active' AND (reseller_id IS NULL OR reseller_id = ?)").all(tenant.reseller_id);
  const seen = { email: new Map(), extension: new Map(), number: new Map(), mac: new Map() };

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
    };
    const errors = [];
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
    if (Object.keys(textProblems({ name: r.name, device_label: r.device_label })).length) {
      errors.push('name and device_label must be one line, with no control characters');
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)) errors.push('email is not an email address');
    if (!['user', 'admin'].includes(r.role)) errors.push('role must be user or admin');
    dup('email', r.email);

    const person = r.email ? db.prepare('SELECT id, tenant_id FROM users WHERE lower(email) = ?').get(r.email) : null;
    // Not which account, or whether it is staff: only that this address
    // cannot be used for a new login here.
    if (person && person.tenant_id !== tenant.id) errors.push(`${r.email} cannot be used for a new login here`);
    else if (!person && r.email && db.prepare('SELECT 1 FROM staff WHERE lower(email) = ?').get(r.email)) {
      errors.push(`${r.email} cannot be used for a new login here`);
    }
    const held = person && person.tenant_id === tenant.id
      ? db.prepare("SELECT number FROM extensions WHERE user_id = ? AND status = 'active' ORDER BY id LIMIT 1").get(person.id)
      : null;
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

    if ((r.device_label || r.mac_address || r.phone_model) && !r.extension && !held) {
      errors.push('a phone needs a line to ring: give this person an extension as well');
    }
    if (r.device_label || r.mac_address || r.phone_model) {
      if (!['desk_phone', 'softphone', 'ata', 'conference'].includes(r.device_kind)) errors.push('device_kind must be desk_phone, softphone, ata or conference');
      if (!r.device_label) r.device_label = r.phone_model || `${r.name} phone`;
      let mac = '';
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
        else r.phone_model_id = model.id;
      }
      const there = mac ? db.prepare('SELECT tenant_id FROM devices WHERE mac_address = ?').get(mac) : null;
      if (there && there.tenant_id !== tenant.id) errors.push(`MAC ${mac} is a phone on another account`);
      r.device_exists = Boolean(there && there.tenant_id === tenant.id);
      r.mac = mac;
      steps.push(r.device_exists ? 'phone already on the account' : `add phone "${r.device_label}"`);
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
 * Carries out the rows that passed, in order, through the portal's own API
 * as the person importing. A row stops at its first refusal, which is
 * reported with the API's own words; the rows after it still go ahead.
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
        const held = db.prepare("SELECT 1 FROM extensions WHERE user_id = ? AND status = 'active'").get(person.id);
        if (!held) {
          await call('POST', `/people/${person.id}/service${q}`, {
            extension: r.extension,
            did_id: r.did_id,
            ...(r.plan_id ? { plan_id: r.plan_id } : {}),
          });
          done.push(`line ${r.extension}`);
        }
      }
      if (r.device_label && !(r.mac && db.prepare('SELECT 1 FROM devices WHERE mac_address = ? AND tenant_id = ?').get(r.mac, tenant.id))) {
        const sameLabel = !r.mac && db.prepare('SELECT 1 FROM devices WHERE tenant_id = ? AND user_id = ? AND label = ?').get(tenant.id, person.id, r.device_label);
        // Giving somebody service makes them a phone with no MAC yet. The
        // phone in the file is that phone, so it is filled in rather than a
        // second one added beside it.
        const blank = !sameLabel && r.device_kind === 'desk_phone'
          ? db
              .prepare("SELECT id FROM devices WHERE tenant_id = ? AND user_id = ? AND kind = 'desk_phone' AND mac_address = '' AND phone_model_id IS NULL ORDER BY id LIMIT 1")
              .get(tenant.id, person.id)
          : null;
        if (blank) {
          await call('PATCH', `/devices/${blank.id}${q}`, {
            label: r.device_label,
            ...(r.mac ? { mac_address: r.mac } : {}),
            ...(r.phone_model_id ? { phone_model_id: r.phone_model_id } : {}),
          });
          done.push('phone set up');
        } else if (!sameLabel) {
          await call('POST', `/devices${q}`, {
            label: r.device_label,
            kind: r.device_kind,
            user_id: person.id,
            ...(r.mac ? { mac_address: r.mac } : {}),
            ...(r.phone_model_id ? { phone_model_id: r.phone_model_id } : {}),
          });
          done.push('phone added');
        }
      }
      results.push({ line: r.line, email: r.email, outcome: done.length ? 'done' : 'already there', detail: done.join(', ') });
    } catch (err) {
      results.push({
        line: r.line,
        email: r.email,
        outcome: 'failed',
        detail: `${done.length ? `${done.join(', ')}; then ` : ''}${String(err.message).slice(0, 300)}`,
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
