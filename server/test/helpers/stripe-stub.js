import http from 'node:http';
import crypto from 'node:crypto';

/**
 * A stand-in for the card processor's API, for tests.
 *
 * It answers the handful of calls the portal makes with objects of the
 * shape the processor documents, keeps every request it was sent (path,
 * headers, parsed form) so a test can check what was asked for, and can be
 * told how the next charge should go. It is not the processor: it proves
 * the portal sends what it means to and acts correctly on what comes back,
 * not that a real account accepts it.
 */
export async function startStripeStub() {
  const state = {
    requests: [],
    customers: new Map(),
    sessions: new Map(),
    intents: new Map(),
    refunds: [],
    detached: [],
    webhooks: [],
    deletedWebhooks: [],
    // Whether the account behind the key may charge yet.
    chargesEnabled: true,
    idempotent: new Map(),
    // What the next POST /v1/payment_intents does: 'succeed', 'decline',
    // 'requires_action', or 'down' (a 500).
    nextCharge: [],
    n: 0,
  };
  const id = (prefix) => `${prefix}_stub${String(++state.n).padStart(4, '0')}`;

  /** a[b][0][c]=v back into nested objects and arrays. */
  const parseForm = (text) => {
    const out = {};
    for (const [key, value] of new URLSearchParams(text)) {
      const path = key.replace(/\]/g, '').split('[');
      let at = out;
      path.forEach((part, i) => {
        if (i === path.length - 1) at[part] = value;
        else at = at[part] ??= /^\d+$/.test(path[i + 1]) ? [] : {};
      });
    }
    return out;
  };

  const card = { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2031 };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://stub');
      const body = req.method === 'GET' ? parseForm(url.searchParams.toString()) : parseForm(raw);
      const entry = { method: req.method, path: url.pathname, headers: req.headers, body, raw };
      state.requests.push(entry);
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const fail = (status, error) => send(status, { error });

      // Three keys are known: the sandbox one, a live one, and a restricted
      // one that may take payments but not read the account or its webhooks.
      const keys = { 'Bearer sk_test_stubkey': 'test', 'Bearer sk_live_stubkey': 'live', 'Bearer rk_test_stubkey': 'restricted' };
      const who = keys[req.headers.authorization];
      if (!who) return fail(401, { type: 'invalid_request_error', message: 'Invalid API Key provided' });
      const livemode = who === 'live';

      // The same key, the same answer -- which is the processor's promise.
      const key = req.headers['idempotency-key'];
      if (key && state.idempotent.has(key)) {
        const [status, obj] = state.idempotent.get(key);
        return send(status, obj);
      }
      const remember = (status, obj) => {
        if (key) state.idempotent.set(key, [status, obj]);
        send(status, obj);
      };

      const p = url.pathname;
      let m;
      if (req.method === 'GET' && p === '/v1/balance') {
        return send(200, { object: 'balance', available: [{ amount: 0, currency: 'usd' }], pending: [], livemode });
      }
      if (who === 'restricted' && (p === '/v1/account' || p.startsWith('/v1/webhook_endpoints'))) {
        return fail(403, { type: 'invalid_request_error', message: 'The provided key does not have the required permissions for this endpoint.' });
      }
      if (req.method === 'GET' && p === '/v1/account') {
        return send(200, { id: 'acct_stub', object: 'account', charges_enabled: state.chargesEnabled, details_submitted: true, business_profile: { name: 'Skyway Voice' } });
      }
      if (req.method === 'GET' && p === '/v1/webhook_endpoints') {
        return send(200, { object: 'list', data: state.webhooks.map(({ secret, ...shown }) => shown), has_more: false });
      }
      if (req.method === 'POST' && p === '/v1/webhook_endpoints') {
        if (!/^https:\/\//.test(body.url ?? '')) return fail(400, { type: 'invalid_request_error', message: 'Invalid URL: URL must be HTTPS' });
        const e = {
          id: id('we'), object: 'webhook_endpoint', url: body.url, status: 'enabled', enabled_events: body.enabled_events ?? [],
          api_version: body.api_version ?? null, description: body.description ?? null, livemode,
          // Shown once, here, and never again -- as at the processor.
          secret: `whsec_made${String(state.n).padStart(4, '0')}`,
        };
        state.webhooks.push(e);
        return send(200, e);
      }
      if ((m = /^\/v1\/webhook_endpoints\/([^/]+)$/.exec(p))) {
        const at = state.webhooks.findIndex((e) => e.id === m[1]);
        if (at === -1) return fail(404, { type: 'invalid_request_error', code: 'resource_missing', message: 'No such webhook endpoint' });
        if (req.method === 'DELETE') {
          state.deletedWebhooks.push(m[1]);
          state.webhooks.splice(at, 1);
          return send(200, { id: m[1], object: 'webhook_endpoint', deleted: true });
        }
        if (req.method === 'POST') {
          if (body.enabled_events) state.webhooks[at].enabled_events = body.enabled_events;
          const { secret, ...shown } = state.webhooks[at];
          return send(200, shown);
        }
      }
      if (req.method === 'POST' && p === '/v1/customers') {
        const c = { id: id('cus'), object: 'customer', name: body.name, email: body.email ?? null, metadata: body.metadata ?? {} };
        state.customers.set(c.id, c);
        return remember(200, c);
      }
      if (req.method === 'POST' && p === '/v1/checkout/sessions') {
        if (body.payment_method_types) return fail(400, { type: 'invalid_request_error', message: 'Received unknown parameter: payment_method_types' });
        const s = {
          id: id('cs_test'),
          object: 'checkout.session',
          mode: body.mode,
          status: 'open',
          payment_status: body.mode === 'setup' ? 'no_payment_required' : 'unpaid',
          amount_total: body.mode === 'payment' ? Number(body.line_items[0].price_data.unit_amount) * Number(body.line_items[0].quantity) : null,
          customer: body.customer,
          metadata: body.metadata ?? {},
          payment_intent: null,
          setup_intent: null,
          success_url: body.success_url,
          cancel_url: body.cancel_url,
          url: `https://checkout.stub/pay/${state.n}`,
          _pi_meta: body.payment_intent_data?.metadata ?? {},
        };
        state.sessions.set(s.id, s);
        return send(200, s);
      }
      if (req.method === 'GET' && (m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(p))) {
        const s = state.sessions.get(m[1]);
        if (!s) return fail(404, { type: 'invalid_request_error', code: 'resource_missing', message: 'No such checkout.session' });
        const { _pi_meta, ...shown } = s;
        return send(200, shown);
      }
      if (req.method === 'GET' && (m = /^\/v1\/setup_intents\/([^/]+)$/.exec(p))) {
        return send(200, { id: m[1], object: 'setup_intent', status: 'succeeded', payment_method: `pm_for_${m[1]}` });
      }
      if (req.method === 'GET' && (m = /^\/v1\/payment_methods\/([^/]+)$/.exec(p))) {
        return send(200, { id: m[1], object: 'payment_method', type: 'card', card, billing_details: { name: 'Dana Whitfield' } });
      }
      if (req.method === 'POST' && (m = /^\/v1\/payment_methods\/([^/]+)\/detach$/.exec(p))) {
        state.detached.push(m[1]);
        return send(200, { id: m[1], object: 'payment_method', customer: null });
      }
      if (req.method === 'POST' && p === '/v1/payment_intents') {
        const how = state.nextCharge.shift() ?? 'succeed';
        if (how === 'down') return fail(500, { type: 'api_error', message: 'Something went wrong on our end' });
        const pi = { id: id('pi'), object: 'payment_intent', amount: Number(body.amount), currency: body.currency, customer: body.customer, metadata: body.metadata ?? {}, payment_method: body.payment_method };
        if (how === 'decline') {
          return remember(402, {
            error: { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.', payment_intent: { ...pi, status: 'requires_payment_method' } },
          });
        }
        if (how === 'requires_action') {
          return remember(402, {
            error: { type: 'card_error', code: 'authentication_required', decline_code: 'authentication_required', message: 'Your card was declined. This transaction requires authentication.', payment_intent: { ...pi, status: 'requires_payment_method' } },
          });
        }
        const done = { ...pi, status: 'succeeded', amount_received: pi.amount };
        state.intents.set(done.id, done);
        return remember(200, done);
      }
      if (req.method === 'POST' && p === '/v1/refunds') {
        const pi = state.intents.get(body.payment_intent);
        if (!pi) return fail(404, { type: 'invalid_request_error', code: 'resource_missing', message: 'No such payment_intent' });
        const already = state.refunds.filter((r) => r.payment_intent === pi.id).reduce((t, r) => t + r.amount, 0);
        const amount = body.amount ? Number(body.amount) : pi.amount - already;
        if (amount + already > pi.amount) return fail(400, { type: 'invalid_request_error', code: 'charge_already_refunded', message: 'Refund amount is greater than the unrefunded amount' });
        const r = { id: id('re'), object: 'refund', amount, payment_intent: pi.id, status: 'succeeded' };
        state.refunds.push(r);
        return remember(200, r);
      }
      return fail(404, { type: 'invalid_request_error', message: `Unrecognized request URL (${req.method} ${p})` });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
    requestsTo: (path) => state.requests.filter((r) => r.path === path),
    /** A webhook somebody made by hand in the dashboard. */
    addWebhook({ url, events = ['*'], status = 'enabled' }) {
      const e = { id: id('we'), object: 'webhook_endpoint', url, status, enabled_events: events, api_version: null, livemode: false, secret: 'whsec_byhand' };
      state.webhooks.push(e);
      return e;
    },
    last: (path) => state.requests.filter((r) => r.path === path).at(-1),
    /** The customer finished the payment page. */
    completePayment(sessionId) {
      const s = state.sessions.get(sessionId);
      const pi = { id: id('pi'), object: 'payment_intent', amount: s.amount_total, amount_received: s.amount_total, status: 'succeeded', metadata: s._pi_meta, customer: s.customer };
      state.intents.set(pi.id, pi);
      Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: pi.id });
      return pi;
    },
    /** The customer finished the card page. */
    completeSetup(sessionId) {
      const s = state.sessions.get(sessionId);
      const si = id('seti');
      Object.assign(s, { status: 'complete', setup_intent: { id: si, object: 'setup_intent', status: 'succeeded', payment_method: `pm_for_${si}` } });
      return `pm_for_${si}`;
    },
    /** A notice as the processor sends it: the body and its signature header. */
    sign(event, { secret = 'whsec_stubsecret', at = Math.floor(Date.now() / 1000) } = {}) {
      const body = JSON.stringify(event);
      const v1 = crypto.createHmac('sha256', secret).update(`${at}.${body}`).digest('hex');
      return { body, header: `t=${at},v1=${v1},v0=ignored` };
    },
    event(type, object) {
      return { id: id('evt'), object: 'event', type, data: { object } };
    },
  };
}
