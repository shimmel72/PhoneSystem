import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers/server.js';
import { startTelnyx, telnyxError, telnyxId } from './helpers/telnyx-stub.js';

/**
 * Filing a port with Telnyx, from the portal, against a stand-in that
 * refuses whatever Telnyx's published document would refuse.
 *
 * Every order used to be refused at the first request: the numbers were sent
 * as objects and the document asks for strings. Behind that, a refusal at a
 * later step threw the carrier's order id away and the next try made a second
 * order, and the LOA could neither be fetched nor sent.
 */
const ROOT = path.join(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'port-filing-'));
const dbPath = path.join(dir, 'db.sqlite');
const PDF = Buffer.from('%PDF-1.4\nsigned by Dana, account 12345678\n%%EOF');

let carrier;
let server;
let staff;
let customer;
let held; // the orders the stand-in holds, by id
let step; // refuse one step once: 'documents', 'patch', 'confirm', 'lost-create', 'lost-confirm'
let hold; // while set, the stand-in answers nothing until it is released
let nth = 100;

const inDb = (script) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8',
  });

const refuse = (name) => (step === name ? ((step = ''), true) : false);
const answer = (o) => ({ data: { ...o, status: { value: o.status, details: o.details ?? [] } } });

const handlers = {
  'GET /porting_orders': ({ search }) => ({
    data: [...held.values()].filter((o) => o.customer_reference === search.get('filter[customer_reference]')).map((o) => answer(o).data),
  }),
  'POST /porting_orders': ({ body }) => {
    const groups = body.phone_numbers.some((n) => n.startsWith('+1614'))
      ? [body.phone_numbers.filter((n) => !n.startsWith('+1614')), body.phone_numbers.filter((n) => n.startsWith('+1614'))]
      : [body.phone_numbers];
    const made = groups.map((numbers) => {
      const o = { id: telnyxId(), status: 'draft', customer_reference: body.customer_reference, phone_numbers: numbers.map((phone_number) => ({ phone_number })), documents: {} };
      held.set(o.id, o);
      return answer(o).data;
    });
    return refuse('lost-create') ? telnyxError(502, { title: 'Bad gateway' }) : { data: made };
  },
  'GET /porting_orders/{id}': ({ params: [id] }) => (held.has(id) ? answer(held.get(id)) : telnyxError(404, { title: 'Not found' })),
  'DELETE /porting_orders/{id}': ({ params: [id] }) => (held.delete(id) ? undefined : telnyxError(404, { title: 'Not found' })),
  'PATCH /porting_orders/{id}': ({ params: [id], body }) => {
    if (refuse('patch')) return telnyxError(422, { code: '80001', detail: 'Postal code does not match the state' });
    const o = held.get(id);
    Object.assign(o, { end_user: body.end_user, documents: { ...o.documents, ...body.documents }, activation_settings: body.activation_settings });
    return answer(o);
  },
  'POST /porting_orders/{id}/actions/confirm': ({ params: [id] }) => {
    const o = held.get(id);
    if (!o.documents.loa || !o.documents.invoice || refuse('confirm')) {
      return telnyxError(422, { code: '80010', detail: 'A Letter of Authorization and a recent invoice are required' });
    }
    o.status = 'in-process';
    return refuse('lost-confirm') ? telnyxError(504, { title: 'Gateway timeout' }) : answer(o);
  },
  'POST /porting_orders/{id}/actions/cancel': ({ params: [id] }) => {
    held.get(id).status = 'cancel-pending';
    return answer(held.get(id));
  },
  'GET /porting_orders/{id}/allowed_foc_windows': () => ({
    data: [
      { started_at: '2027-03-02T13:00:00Z', ended_at: '2027-03-02T20:00:00Z', record_type: 'porting_order' },
      { started_at: '2027-03-04T01:00:00Z', ended_at: '2027-03-04T03:00:00Z', record_type: 'porting_order' },
    ],
  }),
  'GET /porting_orders/{id}/loa_template': () => Buffer.from('%PDF-1.4 the form to sign'),
  'POST /documents': () => (refuse('documents') ? telnyxError(500, { title: 'Internal error' }) : { data: { id: telnyxId(), status: 'pending' } }),
  'POST /portability_checks': ({ body }) => ({
    data: body.phone_numbers.map((n) => ({ phone_number: n, portable: !n.endsWith('0'), not_portable_reason: n.endsWith('0') ? 'no_coverage' : null })),
  }),
};

const api = async (url, { token = staff, method = 'GET', body } = {}) => {
  const res = await fetch(`${server.base}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = Buffer.from(await res.arrayBuffer());
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, raw, headers: res.headers };
};

const draft = async (extra = {}) => {
  nth += 1;
  const res = await api('/porting', {
    method: 'POST',
    body: {
      tenant_id: 1, losing_carrier: 'AT&T', account_number: '12345678', account_pin: '4321', authorized_name: 'Dana Whitfield',
      business_name: 'Acme', service_street: '1400 Carnegie Ave', service_city: 'Cleveland', service_state: 'OH', service_postal: '44115',
      numbers: [`+1216555${nth}1`], ...extra,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
};
const upload = (id, kind, buffer = PDF, filename = `${kind}.pdf`) =>
  api(`/porting/${id}/documents/${kind}`, { method: 'POST', body: { document: buffer.toString('base64'), filename } });
const withPapers = async (extra) => {
  const o = await draft(extra);
  for (const kind of ['loa', 'invoice']) assert.equal((await upload(o.id, kind)).status, 201);
  return o;
};
/** Runs `work`, and `meanwhile` once the carrier has been asked and before it answers. */
const during = async (work, meanwhile) => {
  let release;
  let arrived;
  const reached = new Promise((r) => (arrived = r));
  hold = { arrived, released: new Promise((r) => (release = r)) };
  const running = work();
  try {
    await reached;
    // What asks the carrier as well is let through with the rest.
    const other = meanwhile();
    await Promise.race([other, new Promise((r) => setTimeout(r, 300))]);
    hold = null;
    release();
    return [await running, await other];
  } finally {
    hold = null;
    release();
  }
};
const cancel = (id) => api(`/porting/${id}/cancel`, { method: 'POST', body: {} });
const submit = (id) => api(`/porting/${id}/submit`, { method: 'POST' });
const ours = (ref) => [...held.values()].filter((o) => o.customer_reference === ref);
const detail = async (id, token) => (await api(`/porting/${id}`, { token })).body.data;

before(async () => {
  held = new Map();
  carrier = await startTelnyx(
    Object.fromEntries(
      Object.entries(handlers).map(([key, handle]) => [
        key,
        async (request) => {
          hold?.arrived();
          await hold?.released;
          return handle(request);
        },
      ]),
    ),
  );
  inDb(`const { db, migrate } = await import('./src/db/index.js'); migrate();
    const hash = (await import('bcryptjs')).default.hashSync('test-password-1234', 4);
    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'One','one')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug) VALUES (1,1,'Acme','acme')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug) VALUES (2,1,'Other','other')").run();
    const user = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,1,?)');
    user.run('staff@x.com','Staff',hash,'reseller_admin',null);
    user.run('admin@acme.com','Admin',hash,'customer_admin',1);
    user.run('admin@other.com','Admin',hash,'customer_admin',2);`);
  server = await startServer({
    cwd: ROOT,
    env: {
      ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false',
      PORTING_PROVIDER: 'telnyx', TELNYX_API_KEY: 'test-key', TELNYX_API_URL: carrier.base, NUMBER_SWEEP_MINUTES: '600',
      PORTING_DIR: path.join(dir, 'porting'), RECORDINGS_DIR: path.join(dir, 'recordings'), MEDIA_ENCRYPTION: 'off',
    },
  });
  const login = async (email) =>
    (await (await fetch(`${server.base}/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1234' }),
    })).json()).token;
  staff = await login('staff@x.com');
  customer = { acme: await login('admin@acme.com'), other: await login('admin@other.com') };
});

after(async () => {
  server?.stop();
  await carrier?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  step = '';
});

describe('filing a port with Telnyx', () => {
  test('the whole order goes as Telnyx publishes it, with both documents', async () => {
    const o = await withPapers({ requested_date: '2027-03-02' });
    const res = await submit(o.id);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(carrier.refused, [], 'nothing sent may be outside the published schema');
    // Telnyx answers `in-process`, its first state after a confirmation.
    assert.equal(res.body.data.status, 'submitted');

    const [remote] = ours(o.reference);
    assert.equal(res.body.data.provider_order_id, remote.id);
    assert.deepEqual(remote.phone_numbers.map((n) => n.phone_number), [`+1216555${nth}1`]);
    assert.equal(remote.end_user.admin.pin_passcode, '4321', 'the PIN is stored encrypted and has to be sent as it was typed');
    assert.ok(remote.documents.loa && remote.documents.invoice);
    assert.equal(remote.activation_settings.foc_datetime_requested, '2027-03-02T17:00:00Z', 'inside the window Telnyx offers');
    const sent = carrier.of('POST /documents').at(-1).body;
    assert.deepEqual(Buffer.from(sent.file, 'base64'), PDF);
    assert.ok((await detail(o.id)).documents.every((d) => d.sent_at));
  });

  test('a PIN encrypted at the last restart is still sent as typed', async () => {
    const o = await withPapers();
    const stored = inDb(`const { db } = await import('./src/db/index.js'); process.stdout.write(db.prepare('SELECT account_pin FROM port_orders WHERE id = ${o.id}').get().account_pin)`);
    assert.match(stored, /enc:v1:/, 'and never sits in the database in the clear');
    await submit(o.id);
    assert.equal(ours(o.reference)[0].end_user.admin.pin_passcode, '4321');
    assert.equal((await detail(o.id)).account_pin, '4321', 'staff read it back to check it');
    assert.equal((await detail(o.id, customer.acme)).account_pin, '****');
  });

  for (const [name, what] of [
    ['patch', 'refused details'], ['documents', 'a failed upload'], ['confirm', 'a refused confirmation'],
    ['lost-confirm', 'a confirmation whose answer was lost'], ['lost-create', 'a creation whose answer was lost'],
  ]) {
    test(`${what} leaves one order, and the next try finishes it`, async () => {
      const o = await withPapers();
      step = name;
      const first = await submit(o.id);
      assert.notEqual(first.status, 200);
      assert.equal((await detail(o.id)).status, 'draft', 'it can be corrected and sent again');
      if (name !== 'lost-create') {
        assert.equal((await detail(o.id)).provider_order_id, ours(o.reference)[0].id, 'the carrier id must survive the refusal');
      }
      const again = await submit(o.id);
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.data.status, 'submitted');
      assert.equal(ours(o.reference).length, 1, 'never a second order for the same numbers');
      assert.equal(ours(o.reference)[0].status, 'in-process');
    });
  }

  test('two submissions at once file one order', async () => {
    const o = await withPapers();
    const both = await Promise.all([submit(o.id), submit(o.id)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(ours(o.reference).length, 1);
  });

  test('a cancellation during the submission is refused, not recorded over it', async () => {
    const o = await withPapers();
    const [sent, stopped] = await during(() => submit(o.id), () => cancel(o.id));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(stopped.status, 409, JSON.stringify(stopped.body));
    assert.match(stopped.body.error, /Wait a moment/);
    // The portal and the carrier agree, and the order can still be withdrawn.
    assert.equal((await detail(o.id)).status, 'submitted');
    assert.equal(ours(o.reference)[0].status, 'in-process');
    assert.equal((await cancel(o.id)).body.data.status, 'cancel_pending');
  });

  test('a submission sent together with a cancellation never files an order the portal calls cancelled', async () => {
    for (const both of [(id) => [cancel(id), submit(id)], (id) => [submit(id), cancel(id)]]) {
      const o = await withPapers();
      await Promise.all(both(o.id));
      const here = (await detail(o.id)).status;
      const there = ours(o.reference).map((r) => r.status);
      assert.deepEqual(there, { cancelled: [], submitted: ['in-process'], cancel_pending: ['cancel-pending'] }[here], `portal says ${here}`);
    }
  });

  test('nothing on the order changes while it is being submitted', async () => {
    const o = await withPapers();
    const { numbers: [number], documents: [paper] } = await detail(o.id);
    const [sent, tried] = await during(
      () => submit(o.id),
      () =>
        Promise.all([
          api(`/porting/${o.id}/numbers`, { method: 'POST', body: { numbers: ['+12165559991'] } }),
          api(`/porting/${o.id}/numbers/${number.id}`, { method: 'DELETE' }),
          api(`/porting/${o.id}`, { method: 'PATCH', body: { account_number: '999' } }),
          api(`/porting/${o.id}/documents`, { method: 'POST', body: { loa_document_id: telnyxId() } }),
          upload(o.id, 'loa', Buffer.concat([PDF, Buffer.from('again')])),
          api(`/porting/${o.id}/documents/${paper.id}`, { method: 'DELETE' }),
        ]),
    );
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual(tried.map((r) => r.status), [409, 409, 409, 409, 409, 409]);
    const now = await detail(o.id);
    const [remote] = ours(o.reference);
    assert.deepEqual(now.numbers.map((n) => n.e164), remote.phone_numbers.map((n) => n.phone_number));
    assert.equal(now.account_number, remote.end_user.admin.account_number);
    assert.equal(now.loa_document_id, remote.documents.loa);
    assert.equal(now.documents.length, 2);
  });

  test('a changed list of numbers replaces the draft at the carrier', async () => {
    const o = await withPapers();
    step = 'confirm';
    await submit(o.id);
    await api(`/porting/${o.id}/numbers`, { method: 'POST', body: { numbers: ['+12165550999'] } });
    const res = await submit(o.id);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(ours(o.reference).length, 1);
    assert.equal(ours(o.reference)[0].phone_numbers.length, 2);
  });

  test('numbers Telnyx splits are handed back, with nothing left behind', async () => {
    const o = await withPapers({ numbers: ['+12165557771', '+16145557771'] });
    const res = await submit(o.id);
    assert.equal(res.status, 422);
    assert.match(res.body.error, /\+12165557771 \/ \+16145557771/);
    assert.equal(ours(o.reference).length, 0);
    assert.equal((await detail(o.id)).provider_order_id, '');
  });

  test('a date Telnyx does not offer is refused with the ones it does', async () => {
    const o = await withPapers({ requested_date: '2027-03-06' });
    const res = await submit(o.id);
    assert.equal(res.status, 422);
    // The second window opens on the 4th in UTC, which is the evening of the 3rd in the US.
    assert.match(res.body.error, /2027-03-02, 2027-03-03/);
  });

  test('cancelling a draft takes the carrier draft back too', async () => {
    const o = await withPapers();
    step = 'confirm';
    await submit(o.id);
    const res = await api(`/porting/${o.id}/cancel`, { method: 'POST', body: {} });
    assert.equal(res.body.data.status, 'cancelled');
    assert.equal(ours(o.reference).length, 0);
  });

  test('cancelling one that did go asks the carrier to withdraw it', async () => {
    const o = await withPapers();
    step = 'lost-confirm';
    await submit(o.id);
    const res = await api(`/porting/${o.id}/cancel`, { method: 'POST', body: {} });
    assert.equal(res.body.data.status, 'cancel_pending');
    assert.equal(ours(o.reference)[0].status, 'cancel-pending');
  });

  test('portability is asked and read as published', async () => {
    const o = await draft({ numbers: ['+12165558881', '+12165558880'] });
    const res = await api(`/porting/${o.id}/check-portability`, { method: 'POST' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.results.map((r) => [r.e164, r.portable, r.note]), [
      ['+12165558881', true, ''], ['+12165558880', false, 'no_coverage'],
    ]);
  });
});

describe('what the carrier says afterwards', () => {
  const refresh = (id) => api(`/porting/${id}/refresh`, { method: 'POST' });

  test('every state in the order Telnyx documents it', async () => {
    const o = await withPapers();
    await submit(o.id);
    const [remote] = ours(o.reference);
    const seen = [];
    for (const status of ['in-process', 'submitted', 'foc-date-confirmed', 'activation-in-progress', 'ported']) {
      remote.status = status;
      if (status === 'foc-date-confirmed') remote.activation_settings = { foc_datetime_actual: '2027-03-09T14:00:00Z' };
      const res = await refresh(o.id);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      seen.push(res.body.data.status);
    }
    assert.deepEqual(seen, ['submitted', 'pending', 'foc', 'foc', 'completed']);
    const done = await detail(o.id);
    assert.equal(done.foc_date, '2027-03-09');
    assert.ok(done.numbers.every((n) => n.status === 'ported' && n.did_id));
  });

  test('numbers that land while a cancellation is being asked for stay landed', async () => {
    const o = await withPapers();
    await submit(o.id);
    const [remote] = ours(o.reference);
    const move = (status) =>
      inDb(`const { db } = await import('./src/db/index.js'); const { followCarrier } = await import('./src/services/porting.js');
        followCarrier(db.prepare('SELECT * FROM port_orders WHERE id = ${o.id}').get(), { status: '${status}' }, 'webhook');`);
    const [stopped] = await during(() => cancel(o.id), async () => move('completed'));
    assert.equal(stopped.status, 409, JSON.stringify(stopped.body));
    const now = await detail(o.id);
    assert.equal(now.status, 'completed');
    assert.ok(now.numbers.every((n) => n.did_id));
    assert.equal(remote.status, 'cancel-pending');
  });

  test('an answer asked for before a cancellation does not undo it', async () => {
    const o = await withPapers();
    await submit(o.id);
    ours(o.reference)[0].status = 'submitted';
    await during(
      () => refresh(o.id),
      async () => inDb(`const { db } = await import('./src/db/index.js'); const { applyStatus } = await import('./src/services/porting.js');
        applyStatus(db.prepare('SELECT * FROM port_orders WHERE id = ${o.id}').get(), 'cancel_pending');`),
    );
    assert.equal((await detail(o.id)).status, 'cancel_pending');
  });

  test('a rejection Telnyx lifts itself still ends in working numbers', async () => {
    const o = await withPapers();
    await submit(o.id);
    const [remote] = ours(o.reference);
    remote.status = 'exception';
    remote.details = [{ code: 'ENTITY_NAME_MISMATCH', description: 'Entity name does not match', remediation: { action: 'update_order_fields', fields: [], required_document: null, retryable: false } }];
    let res = await refresh(o.id);
    assert.equal(res.body.data.status, 'rejected');
    assert.equal(res.body.data.last_error, 'Entity name does not match');
    remote.status = 'ported';
    await api('/porting/refresh', { method: 'POST' });
    res = await detail(o.id);
    assert.equal(res.status, 'completed');
    assert.ok(res.numbers.every((n) => n.status === 'ported' && n.did_id), 'the numbers must be on the account');
  });

  test('a rejected order is corrected and sent again as the same order', async () => {
    const o = await withPapers();
    await submit(o.id);
    const [remote] = ours(o.reference);
    remote.status = 'exception';
    await refresh(o.id);
    assert.equal((await api(`/porting/${o.id}`, { method: 'PATCH', body: { business_name: 'Acme LLC' } })).status, 409);
    assert.equal((await api(`/porting/${o.id}/reopen`, { method: 'POST', token: customer.acme })).status, 403);
    assert.equal((await api(`/porting/${o.id}/reopen`, { method: 'POST' })).body.data.status, 'draft');
    // The carrier still calling it refused does not undo that.
    assert.equal((await refresh(o.id)).body.data.status, 'draft');
    assert.equal((await api(`/porting/${o.id}`, { method: 'PATCH', body: { business_name: 'Acme LLC' } })).status, 200);
    const res = await submit(o.id);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(ours(o.reference).length, 1);
    assert.equal(remote.end_user.admin.entity_name, 'Acme LLC');
    assert.equal(remote.status, 'in-process');
  });
});

describe('the Letter of Authorization and the bill', () => {
  test('the form can be fetched before anything is filed, and files nothing', async () => {
    const o = await draft();
    assert.equal((await detail(o.id)).loa_available, true);
    assert.equal((await detail(o.id, customer.acme)).loa_available, false, 'the customer waits for the provider to set it up');
    assert.equal((await api(`/porting/${o.id}/prepare`, { method: 'POST' })).status, 200);
    const pdf = await api(`/porting/${o.id}/loa`, { token: customer.acme });
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get('content-type'), /pdf/);
    assert.match(pdf.raw.toString(), /the form to sign/);
    assert.equal(ours(o.reference)[0].status, 'draft');
    assert.equal((await detail(o.id)).status, 'draft');
    assert.equal((await api(`/porting/${(await draft({ account_number: '' })).id}/prepare`, { method: 'POST' })).status, 422);
  });

  test('kept encrypted whatever the media setting, and opened only by who may see the order', async () => {
    const o = await draft();
    const up = await upload(o.id, 'loa', PDF, '../../signed <b>.exe');
    assert.equal(up.status, 201);
    assert.equal(up.body.data.filename, 'signed b.pdf');
    assert.equal(up.body.data.path, undefined, 'where it is kept is nobody else’s business');
    const files = fs.readdirSync(path.join(dir, 'porting', String(o.id)));
    assert.equal(files.length, 1);
    const file = path.join(dir, 'porting', String(o.id), files[0]);
    assert.ok(!fs.readFileSync(file).includes('12345678'));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const link = `/porting/${o.id}/documents/${up.body.data.id}`;
    const back = await api(link);
    assert.deepEqual(back.raw, PDF);
    assert.match(back.headers.get('content-disposition'), /^attachment/);
    assert.equal((await api(link, { token: customer.acme })).status, 200);
    assert.equal((await api(link, { token: customer.other })).status, 404);
    assert.equal((await fetch(`${server.base}${link}`)).status, 401);
    assert.equal((await api(`/porting/${o.id}/documents/loa`, { token: customer.acme, method: 'POST', body: { document: 'x' } })).status, 403);
    const audit = inDb(`const { db } = await import('./src/db/index.js'); process.stdout.write(JSON.stringify(db.prepare("SELECT action FROM audit_log WHERE action LIKE 'port.document%'").all()))`);
    assert.match(audit, /port.document_uploaded/);
    assert.match(audit, /port.document_opened/);

    // A better scan takes the first one's place, on disk as well.
    await upload(o.id, 'loa', Buffer.concat([PDF, Buffer.from('second')]));
    assert.equal((await detail(o.id)).documents.length, 1);
    assert.equal(fs.readdirSync(path.join(dir, 'porting', String(o.id))).length, 1);
    const [now] = (await detail(o.id)).documents;
    assert.equal((await api(`/porting/${o.id}/documents/${now.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(fs.readdirSync(path.join(dir, 'porting', String(o.id))).length, 0);
  });

  test('anything that is not a scan is refused, and so is one too large', async () => {
    const o = await draft();
    const script = await upload(o.id, 'loa', Buffer.from('<script>alert(1)</script>'), 'loa.pdf');
    assert.equal(script.status, 422);
    assert.match(script.body.error, /PDF/);
    const big = await upload(o.id, 'invoice', Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]));
    assert.equal(big.status, 413);
    assert.match(big.body.error, /10 MB/);
    assert.equal((await upload(o.id, 'passport')).status, 404);
    assert.equal((await detail(o.id)).documents.length, 0);
  });

  test('ids recorded by hand are still sent', async () => {
    const o = await draft();
    const ids = { loa_document_id: telnyxId(), invoice_document_id: telnyxId() };
    assert.equal((await api(`/porting/${o.id}/documents`, { method: 'POST', body: ids })).status, 200);
    assert.equal((await submit(o.id)).status, 200);
    assert.equal(ours(o.reference)[0].documents.loa, ids.loa_document_id);
  });
});

test('the backup and the key rotation find the documents where the portal puts them', async () => {
  const { backupSettings } = await import('../../scripts/lib/backup.mjs');
  const serverDir = path.join(dir, 'install');
  // As deployed: recordings in the switch's own directory, which the portal
  // may not write in, and the database somewhere it may. A file stands in for
  // that directory, so nothing can be made inside it.
  fs.mkdirSync(path.join(dir, 'spool'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'spool', 'readonly'), '');
  const env = { DB_PATH: path.join(dir, 'data', 'portal.db'), RECORDINGS_DIR: path.join(dir, 'spool', 'readonly', 'monitor') };
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const { media } = backupSettings({ env, serverDir });
  const portal = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `const a = await import('./src/services/port-documents.js'); const b = await import('./src/services/texting.js');
      process.stdout.write('\\n' + JSON.stringify([a.portingRoot(), b.textingRoot()]));`],
    { cwd: ROOT, env: { ...process.env, PORTING_DIR: '', TEXTING_MEDIA_DIR: '', ...env }, encoding: 'utf8' },
  );
  assert.deepEqual(JSON.parse(portal.split('\n').at(-1)), [media.porting, media.texting]);
  assert.equal(media.porting, path.join(dir, 'data', 'porting'));
});
