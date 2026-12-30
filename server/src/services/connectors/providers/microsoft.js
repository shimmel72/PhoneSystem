/**
 * Microsoft Teams, as far as this portal uses it: an app for Teams with one
 * tab of its own, that places calls on the person's own phone (lib/teams-app.js,
 * teams/, docs/teams.md).
 *
 * Not calling inside Teams. Teams' own calling to the telephone network would
 * have to pass through a border controller Microsoft has certified, and a Teams
 * user on a laptop at home has no fixed address a 911 dispatcher could be sent.
 *
 * The platform's owner registers this portal once in Microsoft Entra and saves
 * the registration's ID and a secret under Settings → System. Until both are
 * there and it is switched on, no page mentions Teams and the tab does not
 * open. The ID is also the Teams app's own: one registration, one app.
 */

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default {
  id: 'microsoft',
  name: 'Microsoft Teams',
  max: 1,
  help: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  /** It is told of nothing that happens on the account, so nothing waits for it either. */
  notices: [],
  atFirst: [],

  /** Microsoft gives every registration an ID of this one shape, and the Teams app needs it as its own. */
  clientIdProblem: (id) => (GUID.test(String(id ?? '')) ? '' : 'The Application (client) ID from the overview of the registration in Microsoft Entra, such as 00001111-aaaa-2222-bbbb-3333cccc4444'),
};
