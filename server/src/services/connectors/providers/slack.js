import { post } from '../http.js';

/**
 * Slack, one way only: a notice in a channel.
 *
 * It uses what Slack calls an incoming webhook, an address that puts messages
 * into the one channel it was made for and can read nothing. Slack makes one
 * when somebody approves the operator's app and picks the channel, or an
 * administrator makes one in Slack and pastes it here. Whoever has the address
 * can post there, so it is kept encrypted and never shown or logged.
 *
 * The access token Slack gives beside it is not kept: nothing here needs it.
 */

const HOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]{3,40}\/[A-Za-z0-9]{3,40}\/[A-Za-z0-9]{8,100}$/;

/**
 * The tests' stand-in for Slack, on this machine: never on a production
 * server. The addresses stay Slack's own and are checked as such; only where
 * the request goes changes.
 */
const reach = (url) => {
  const standIn = process.env.NODE_ENV === 'production' ? '' : process.env.CONNECTOR_BASE_FOR_TESTS;
  if (!standIn) return url;
  const { hostname, pathname, search } = new URL(url);
  return `${standIn}/${hostname}${pathname}${search}`;
};

/** What Slack reads as an instruction is written as the letter it is. */
const letters = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export default {
  id: 'slack',
  name: 'Slack',
  /** Slack takes one message a second for each channel. */
  gapMs: 1100,
  max: 5,
  help: 'https://api.slack.com/apps',

  addressProblem: (address) => (HOOK.test(String(address ?? '')) ? '' : 'Slack’s address for the channel, starting https://hooks.slack.com/services/'),

  /** Where the browser goes to approve the app and choose the channel. */
  authorizeUrl({ clientId, redirectUri, state }) {
    const query = new URLSearchParams({ client_id: clientId, scope: 'incoming-webhook', redirect_uri: redirectUri, state });
    return reach(`https://slack.com/oauth/v2/authorize?${query}`);
  },

  /** The code the browser came back with, for the channel's address. Throws where there is none. */
  async redeem({ clientId, clientSecret, redirectUri, code }) {
    const { status, text } = await post(
      reach('https://slack.com/api/oauth.v2.access'),
      new URLSearchParams({ code, redirect_uri: redirectUri }).toString(),
      {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`,
      },
      { read: 64 * 1024 },
    );
    const said = JSON.parse(text);
    const hook = said.incoming_webhook;
    // Only Slack's own word for what is wrong, and only if it looks like one.
    if (status !== 200 || said.ok !== true) throw new Error(`Slack answered ${status} ${/^[a-z_]{1,40}$/.test(said.error) ? said.error : ''}`);
    if (!HOOK.test(hook?.url)) throw new Error('Slack gave no address for a channel');
    return {
      externalId: `${said.team?.id ?? ''}/${hook.channel_id ?? ''}`,
      externalName: String(said.team?.name ?? ''),
      name: String(hook.channel ?? ''),
      credential: hook.url,
    };
  },

  /**
   * `notice` is { lines: [text], link }. The words go as plain text, in which
   * Slack reads no links, no mentions and no formatting: a caller chooses
   * their own name. `text` is what a phone's lock screen shows, and there the
   * three characters that begin an instruction are written out.
   */
  send(address, { lines, link }) {
    const blocks = [{ type: 'section', text: { type: 'plain_text', emoji: false, text: lines.join('\n').slice(0, 2900) } }];
    if (link) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${link}|Open in the portal>` }] });
    return post(
      reach(address),
      JSON.stringify({ text: letters(lines[0]), mrkdwn: false, blocks, unfurl_links: false, unfurl_media: false }),
    );
  },

  /** What an answer means: ok | later | gone (the channel, the app or the right to post) | refused (this message). */
  meaning(status) {
    if (status >= 200 && status < 300) return 'ok';
    if (status === 429 || status >= 500) return 'later';
    return [403, 404, 410].includes(status) ? 'gone' : 'refused';
  },
};
