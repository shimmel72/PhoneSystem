import { decrypt } from '../../../lib/secrets.js';
import { post, reach } from '../http.js';
import { GRAPH, GUID, LOGIN, forget, graph, microsoftEvents, nextPage, operatorApp } from '../microsoft-graph.js';
import { FORM, READ, json, listIn, peopleKept, word } from '../rest.js';

/**
 * Microsoft Teams, as far as this portal uses it (docs/teams.md):
 *
 * - an app for Teams with one tab of its own, that places calls on the
 *   person's own phone (lib/teams-app.js, teams/). Nothing to connect: it is
 *   downloaded.
 * - "In a call" in Teams while somebody is on one of the account's phones
 *   (../microsoft.js). An administrator of the customer's Microsoft 365 grants
 *   it once for their whole organization, which is what connecting it here is.
 *
 * Not calling inside Teams. Teams' own calling to the telephone network would
 * have to pass through a border controller Microsoft has certified, and a Teams
 * user on a laptop at home has no fixed address a 911 dispatcher could be sent.
 *
 * The platform's owner registers this portal once in Microsoft Entra and saves
 * the registration's ID and a secret under Settings → System. Until both are
 * there and it is switched on, no page mentions Teams and the tab does not
 * open. The ID is also the Teams app's own: one registration, one app.
 *
 * What the registration asks each organization for, as application
 * permissions: Presence.ReadWrite.All, to say "In a call", and User.Read.All,
 * the least Microsoft has for reading who works there with their address.
 */

const AUTHORITY = `${LOGIN}/organizations/oauth2/v2.0`;
/** Who signs in, and everything the registration asks for the organization. */
const SCOPE = 'openid profile https://graph.microsoft.com/.default';
/** Global Administrator and Privileged Role Administrator, by the IDs Microsoft gives its built-in roles everywhere. */
const GRANTING_ROLES = new Set(['62e90394-69f5-4237-9190-012177145e10', 'e8611ab8-c189-46e8-94e1-60213ab1f814']);

/**
 * What an ID token says. Not checked for a signature: it came straight from
 * Microsoft's token endpoint over its own TLS connection, in answer to a code
 * and proof key only this portal had. OpenID Connect allows a token got that
 * way to be read as it is (Core 1.0, 3.1.3.7).
 */
const claimsOf = (token) => {
  const [, body] = String(token ?? '').split('.');
  try {
    return JSON.parse(Buffer.from(body ?? '', 'base64url').toString('utf8')) ?? {};
  } catch {
    return {};
  }
};

const organizationOf = (credential) => {
  const { tenant } = JSON.parse(credential || '{}');
  if (!GUID.test(String(tenant ?? ''))) throw new Error('No organization');
  return String(tenant).toLowerCase();
};
const tenantOfConnection = (c) => organizationOf(decrypt(c.credential));

export default {
  id: 'microsoft',
  name: 'Microsoft Teams',
  max: 1,
  help: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  /** It is told of nothing that happens on the account, so nothing waits for it either. */
  notices: [],
  atFirst: [],
  /** What it is for: whether to show "In a call" is the one thing to choose (../microsoft.js). */
  presence: true,
  /** One organization is one account's: whose presence it writes is decided by it. */
  oneAccount: true,
  /** Each account's grant is its own, and given back when it goes. */
  ownApproval: true,

  /** Microsoft gives every registration an ID of this one shape, and the Teams app needs it as its own. */
  clientIdProblem: (id) => (GUID.test(String(id ?? '')) ? '' : 'The Application (client) ID from the overview of the registration in Microsoft Entra, such as 00001111-aaaa-2222-bbbb-3333cccc4444'),

  /** Proof keys are what tie the code Microsoft gives to the window that pressed Connect. */
  pkce: true,

  /**
   * To an administrator of the customer's organization, who signs in there and
   * grants what the registration asks, for all of it. Microsoft's sign-in, not
   * its admin-consent page: what that page sends back says which organization
   * granted it, but nothing from Microsoft vouches for it, so anybody could
   * write another company's ID into the way back. The sign-in gives a code that
   * only this portal can redeem, and the token endpoint then says, over its own
   * connection, whose organization it is and what that person may do there.
   */
  authorizeUrl({ clientId, redirectUri, state, challenge }) {
    return reach(`${AUTHORITY}/authorize?${new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', response_mode: 'query', scope: SCOPE, prompt: 'consent', state,
      code_challenge: challenge, code_challenge_method: 'S256',
    })}`);
  },

  /**
   * The code for the sign-in, then a key for the organization it names, which
   * is Microsoft's own word that it was granted. Nothing the browser carried
   * back but the code is believed.
   */
  async redeem({ clientId, clientSecret, redirectUri, code, verifier }) {
    if (!code || !verifier) throw new Error('Microsoft gave no code');
    let answer;
    try {
      answer = await post(
        reach(`${AUTHORITY}/token`),
        new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code', scope: SCOPE }).toString(),
        FORM,
        { read: READ, within: 8_000 },
      );
    } catch (err) {
      throw new Error(`Microsoft's sign-in did not answer: ${err.message}`);
    }
    const said = json(answer.text);
    if (answer.status !== 200) throw new Error(`Microsoft's sign-in answered ${answer.status} ${word(said.error)}`.trim());
    const who = claimsOf(said.id_token);
    const tenant = String(who.tid ?? '').toLowerCase();
    if (who.aud !== clientId || !GUID.test(tenant) || who.iss !== `${LOGIN}/${tenant}/v2.0`) throw new Error('Microsoft did not say which organization');
    // Only these two roles can grant an app what it asks of Microsoft Graph for
    // a whole organization. Anybody else there could sign in, and would connect
    // their employer's directory to an account here that is not its own.
    const roles = Array.isArray(who.wids) ? who.wids.map((r) => String(r).toLowerCase()) : [];
    if (!roles.some((r) => GRANTING_ROLES.has(r))) {
      throw Object.assign(new Error(roles.length ? 'Not an administrator who can grant it there' : 'Microsoft said nothing of their roles: the registration has to send directory roles in the ID token'), { why: 'not_admin' });
    }
    forget(tenant);
    const app = { clientId, clientSecret };
    let found;
    try {
      found = await graph(tenant, 'GET', '/users?$top=1&$select=userPrincipalName', null, { app });
    } catch (err) {
      if (err.meaning === 'signed_out') throw Object.assign(new Error('The organization has not granted it'), { why: 'not_granted' });
      throw err;
    }
    const domainOf = (name) => /@([a-z0-9.-]+)$/i.exec(String(name ?? ''))?.[1]?.toLowerCase() ?? '';
    // Which organization the administrator is approving, in words they know: their own sign-in's, else its ID.
    const domain = domainOf(who.preferred_username) || domainOf(listIn('Microsoft', found.value)[0]?.userPrincipalName) || tenant;
    return {
      externalId: tenant,
      externalName: domain,
      name: 'In a call',
      credential: JSON.stringify({ tenant }),
    };
  },

  /**
   * Nothing to give back at Microsoft: the grant is the organization's, and its
   * administrators take it out under Enterprise applications. What was shown
   * for its people is taken away now (../microsoft.js).
   */
  revoke: async (credential) => {
    const tenant = organizationOf(credential);
    microsoftEvents.emit('gone', tenant);
    forget(tenant);
  },

  /** The Test button: whether a key can be had for the organization, and its people read with it. */
  async send(credential) {
    try {
      await graph(organizationOf(credential), 'GET', '/users?$top=1&$select=id');
      return { status: 200, headers: {} };
    } catch (err) {
      if (err.meaning === 'wait') return { status: 429, headers: { 'retry-after': String(err.seconds) } };
      return { status: err.status ?? (err.meaning === 'signed_out' ? 401 : 503), headers: {} };
    }
  },
  meaning: (status) => (status < 300 ? 'ok' : status === 401 || status === 403 ? 'signed_out' : status === 404 ? 'refused' : 'later'),

  /**
   * Who works there: [{ id, name, email }], their sign-in address where there
   * is no mail address. Kept an hour. Accounts switched off there are not in it.
   */
  owners: peopleKept(async (c, o) => {
    const tenant = tenantOfConnection(c);
    const list = [];
    let path = '/users?$select=id,displayName,mail,userPrincipalName,accountEnabled&$top=999';
    for (let page = 0; page < 50 && path; page += 1) {
      const said = await graph(tenant, 'GET', path, null, o);
      for (const u of listIn('Microsoft', said.value)) {
        if (u.accountEnabled === false || !GUID.test(String(u.id ?? ''))) continue;
        list.push({ id: String(u.id).toLowerCase(), name: String(u.displayName ?? '').slice(0, 120), email: String(u.mail || u.userPrincipalName || '').slice(0, 200) });
      }
      path = nextPage(said['@odata.nextLink']);
    }
    return list;
  }),

  /** The platform's registration, as the presence of people is written with it. */
  app: operatorApp,
  graphBase: GRAPH,
  organizationOf: tenantOfConnection,
};
