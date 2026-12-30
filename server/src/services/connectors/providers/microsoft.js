import { decrypt } from '../../../lib/secrets.js';
import { reach } from '../http.js';
import { GRAPH, GUID, LOGIN, forget, graph, microsoftEvents, nextPage, operatorApp } from '../microsoft-graph.js';
import { listIn, peopleKept } from '../rest.js';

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

  /** To an administrator of the customer's organization, who grants what the registration asks, for all of it. */
  authorizeUrl({ clientId, redirectUri, state }) {
    return reach(`${LOGIN}/common/adminconsent?${new URLSearchParams({ client_id: clientId, state, redirect_uri: redirectUri })}`);
  },

  /**
   * What Microsoft sent back: the organization, and that it was granted. A key
   * is asked for it at once, which is Microsoft's own word that it was.
   */
  async redeem({ clientId, clientSecret, query }) {
    if (String(query.admin_consent ?? '') !== 'True') throw new Error('Microsoft did not say that it was granted');
    const tenant = String(query.tenant ?? '');
    if (!GUID.test(tenant)) throw new Error('Microsoft did not say which organization');
    forget(tenant);
    const app = { clientId, clientSecret };
    const said = await graph(tenant, 'GET', '/users?$top=1&$select=userPrincipalName', null, { app });
    const domain = /@([a-z0-9.-]+)$/i.exec(String(listIn('Microsoft', said.value)[0]?.userPrincipalName ?? ''))?.[1]?.toLowerCase() ?? '';
    return {
      externalId: tenant.toLowerCase(),
      externalName: domain,
      name: 'In a call',
      credential: JSON.stringify({ tenant: tenant.toLowerCase() }),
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
