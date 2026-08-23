import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * Which endpoint a connection is deleted against.
 *
 * Telnyx has a delete endpoint per connection kind and no generic one, so
 * removing a connection means knowing which kind it is first. Getting that
 * wrong does not look like a bug: the request 404s, the close reports "the
 * connection could not be removed", and nothing anywhere says it was asking
 * about the wrong kind of object.
 *
 * It was wrong. The code assumed every connection was an FQDN connection,
 * while the id an account actually carries is normally a *credential*
 * connection -- the one the trunk creates with the account and the account
 * adopts. So every close on a live Telnyx account left the connection behind.
 *
 * A local HTTP server stands in for Telnyx, because the thing worth asserting
 * is which URL we chose.
 */

let server;
let calls;
let numberProvider;
let kinds;

describe('deleting a Telnyx connection', () => {
  before(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });

        const conn = /^\/connections\/(.+)$/.exec(req.url);
        if (conn) {
          const kind = kinds[conn[1]];
          if (!kind) {
            res.writeHead(404, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ errors: [{ detail: 'Connection not found' }] }));
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: { id: conn[1], record_type: kind } }));
        }

        const del = /^\/(credential_connections|fqdn_connections|ip_connections)\/(.+)$/.exec(req.url);
        if (del && req.method === 'DELETE') {
          // Only the endpoint that owns this connection answers. Every other
          // one 404s, exactly as Telnyx does.
          const want = { credential_connection: 'credential_connections', fqdn_connection: 'fqdn_connections', ip_connection: 'ip_connections' }[kinds[del[2]]];
          if (want !== del[1]) {
            res.writeHead(404, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ errors: [{ detail: 'Not found' }] }));
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: { id: del[2] } }));
        }

        if (req.url.startsWith('/phone_numbers/') && req.method === 'PATCH') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: { id: 'n1' } }));
        }
        if (req.url.startsWith('/phone_numbers?')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: [{ id: 'n1', phone_number: '+13035550100' }] }));
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ detail: `no stub for ${req.url}` }] }));
      });
    });
    await new Promise((r) => server.listen(0, r));

    // Read once at import, so both have to be set before the module loads.
    process.env.TELNYX_API_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.TELNYX_API_KEY = 'test-key';
    process.env.NUMBER_PROVIDER = 'telnyx';
    ({ numberProvider } = await import('../src/services/number-provider.js'));
  });

  after(() => server?.close());

  test('a credential connection is deleted against the credential endpoint', async () => {
    calls = [];
    kinds = { 'conn-1': 'credential_connection' };

    const out = await numberProvider().deleteConnection('conn-1');
    assert.equal(out.deleted, true);
    assert.equal(out.kind, 'credential_connections');

    const deletes = calls.filter((c) => c.method === 'DELETE');
    assert.deepEqual(
      deletes.map((c) => c.url),
      ['/credential_connections/conn-1'],
      'the kind was resolved and then ignored',
    );
    // And specifically not the endpoint this used to assume.
    assert.ok(
      !deletes.some((c) => c.url.startsWith('/fqdn_connections/')),
      'a credential connection was deleted as an FQDN connection',
    );
  });

  test('an FQDN connection still goes to the FQDN endpoint', async () => {
    calls = [];
    kinds = { 'conn-2': 'fqdn_connection' };

    const out = await numberProvider().deleteConnection('conn-2');
    assert.equal(out.deleted, true);
    assert.deepEqual(
      calls.filter((c) => c.method === 'DELETE').map((c) => c.url),
      ['/fqdn_connections/conn-2'],
    );
  });

  test('a connection Telnyx will not identify is tried against each kind', async () => {
    // The lookup can fail for its own reasons. Falling back to trying each
    // endpoint beats reporting a connection as un-deletable without having
    // tried to delete it.
    calls = [];
    kinds = {};
    // Not identified, so every kind 404s -- which is the answer: it is not
    // there, and there is nothing left at the carrier.
    const out = await numberProvider().deleteConnection('conn-ghost');
    assert.equal(out.deleted, false);
    assert.equal(out.absent, true, 'a connection that is already gone is not a failure to report');
    assert.equal(
      calls.filter((c) => c.method === 'DELETE').length,
      3,
      'every kind should have been tried before concluding it is not there',
    );
  });

  test('detaching sends an empty connection id, not null', async () => {
    // Telnyx types connection_id as a string and rejects null with a 422
    // naming a field the caller never set. This had been sending null since
    // the detach path was written, so unassigning a number had never worked.
    calls = [];
    kinds = {};
    await numberProvider().detach({ e164: '+13035550100' });

    const patch = calls.find((c) => c.method === 'PATCH');
    assert.ok(patch, 'nothing was sent to the carrier');
    assert.equal(patch.body.connection_id, '');
    assert.notEqual(patch.body.connection_id, null);
  });
});
