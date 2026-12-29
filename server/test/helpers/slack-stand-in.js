import http from 'node:http';

/**
 * Slack, as far as this portal knows it, on this machine: the page where an app
 * is approved, the trade of a code for a channel's address, and the address.
 *
 * Written from Slack's own description (docs.slack.dev: incoming webhooks, and
 * oauth.v2.access). Nothing in the suite is ever sent to Slack itself.
 *
 * CONNECTOR_BASE_FOR_TESTS is this server; the host the portal meant is the
 * first part of the path.
 */
export async function slackStandIn({ clientId = '111.222', clientSecret = 'slack-client-secret' } = {}) {
  const got = []; // { path, at, body } of every message that came
  const codes = new Map();
  const s = {
    got,
    /** What to answer next, before anything else: { status, headers, body, silent }. */
    next: [],
    /** An address that is not there any more. */
    gone: new Set(),
    channel: { id: 'C1', name: '#front-desk', team: 'T0001', company: 'Acme Inc' },
    redeemed: [],
  };
  const hook = (channel) => `https://hooks.slack.com/services/${channel.team}/B0${channel.id}/abcdefghijklmnop${channel.id}`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const answer = (status, text, headers = {}) => res.writeHead(status, headers).end(text);
      if (url.pathname === '/slack.com/oauth/v2/authorize') {
        // The person presses Allow, for the channel of the moment.
        const code = `code-${codes.size + 1}`;
        codes.set(code, { redirect: url.searchParams.get('redirect_uri'), channel: { ...s.channel } });
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state'));
        if (s.next[0]?.deny) s.next.shift() && back.searchParams.set('error', 'access_denied');
        else back.searchParams.set('code', code);
        s.asked = Object.fromEntries(url.searchParams);
        return answer(302, '', { location: back.toString() });
      }
      if (url.pathname === '/slack.com/api/oauth.v2.access') {
        const form = new URLSearchParams(body);
        const grant = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        s.redeemed.push(req.headers.authorization);
        const known = req.headers.authorization === `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
        const error = !known ? 'bad_client_secret' : !grant ? 'invalid_code' : grant.redirect !== form.get('redirect_uri') ? 'bad_redirect_uri' : '';
        return answer(200, JSON.stringify(error ? { ok: false, error } : {
          ok: true, access_token: 'xoxb-never-kept', token_type: 'bot', scope: 'incoming-webhook', team: { id: grant.channel.team, name: grant.channel.company },
          incoming_webhook: { channel: grant.channel.name, channel_id: grant.channel.id, configuration_url: 'https://acme.slack.com/services/B1', url: grant.channel.url ?? hook(grant.channel) },
        }), { 'content-type': 'application/json' });
      }
      const path = url.pathname.replace('/hooks.slack.com', '');
      got.push({ path, at: Date.now(), body: JSON.parse(body || '{}') });
      if (s.gone.has(path)) return answer(404, 'no_service');
      const said = s.next.shift();
      if (said?.silent) return undefined;
      return answer(said?.status ?? 200, said?.body ?? 'ok', said?.headers);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return Object.assign(s, {
    hook,
    clientId,
    clientSecret,
    env: { CONNECTOR_BASE_FOR_TESTS: `http://127.0.0.1:${server.address().port}`, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' },
    /** The words of a message, as a person in the channel reads them. */
    words: (m) => m.body.blocks.map((b) => b.text?.text ?? b.elements[0].text).join('\n'),
    close: () => { server.closeAllConnections(); server.close(); },
  });
}
