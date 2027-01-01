# Microsoft Teams

A company that works in Teams gets a tab there, **Calls**: a person types a
number, their own desk phone or app rings, they pick it up, and the number is
called. It is the browser extension's way of calling
([browser-extension.md](browser-extension.md)) in a place people already have
open, with the same key, the same limits and the same refusals.

What it is not: Teams does not become a phone. Calls inside Teams to the
telephone network (Microsoft's own Teams Phone, Direct Routing, Operator
Connect) are not part of this, and the tab has no sound of its own.

It can also show **"In a call"** in Teams while somebody is on one of their
phones here (section 4), once an administrator of the customer's Microsoft 365
has allowed it for their organization.

Nothing of it is shown to anybody until the platform's owner has registered the
portal at Microsoft, as below.

## 1. Registering the portal at Microsoft (the platform's owner, once)

The address customers reach the portal at has to be `https://` at a name, on
port 443, with nothing after the name: Teams opens nothing else. That is
`PUBLIC_BASE_URL` in `server/.env`, or a reseller's own domain for that
reseller's customers.

1. Sign in to the [Microsoft Entra admin center](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
   with a Microsoft work account of your own company and open **App
   registrations → New registration**. Give it the portal's name, choose
   **Accounts in any organizational directory (Any Microsoft Entra ID tenant -
   Multitenant)**. Under **Redirect URI** choose **Web** and give
   `https://<the portal's address>/api/connectors/callback` (the portal shows
   it on the form in step 4). The tab needs none; "In a call" does.
2. Under **Certificates & secrets** add a **client secret**, and copy its
   **Value**, which Microsoft shows once.
3. For "In a call": under **API permissions → Add a permission → Microsoft
   Graph → Application permissions** add **Presence.ReadWrite.All** and
   **User.Read.All**. Do not grant them for your own organization: each
   customer's administrator grants them for theirs (section 4). Without them
   the tab still works, and connecting "In a call" is refused at Microsoft.
   Then, under **Token configuration → Add groups claim**, tick **Directory
   roles** and save for the **ID** token: that is how the portal learns that
   whoever signed in at Microsoft may grant it for their organization. Without
   it every customer's attempt is refused as "not an administrator there".
4. In the portal, **Settings → System → Services customers can connect →
   Microsoft Teams**: paste the **Application (client) ID** from the
   registration's Overview, and the secret, and press **Save and switch on**.

The client ID is also the Teams app's own ID (Microsoft asks for the two to be
the same), so keep this registration for as long as customers use the app: a
new one is a new app, which every customer would upload again. The secret is
kept encrypted, is never shown again, and goes into no file anybody downloads.

**Switch off for everybody** takes the tab away at once: the page stops being
shown inside Teams, the download disappears, and tabs already open say the
portal cannot be reached when they next call. Nothing more is told to Teams of
anybody's calls; what it shows runs out there within ten minutes.

## 2. Putting the app into a customer's Teams (an administrator of the account)

**Settings → Integrations → Microsoft Teams** appears once the owner has done the
above. The app connects a person's phone the way a browser does, so **Calling
from web pages** has to be on under **Settings → Calls** as well; the card says
so when it is not. Accounts that hold health information, and self-service
sign-ups nobody has checked, are not offered it, for the same reason they are not
offered the extension.

1. **Download the Teams app.** The zip has this portal's name, colour and
   address in it, and nothing secret.
2. In the [Teams admin center](https://admin.teams.microsoft.com/) open **Teams
   apps → Manage apps**, press **Upload new app**, and choose the zip.
   (Somebody without the admin center can upload it for themselves under
   **Apps → Manage your apps → Upload an app**, where their company allows it.)
3. Under **Teams apps → Setup policies**, pin it for the people who should have
   it, or let them find it under **Apps → Built for your org**.
4. Each person opens it and types a code (below).

Staff with the Support or Read-only role can see the card and download the zip
for a customer (it connects nothing by itself); see
[platform-roles.md](platform-roles.md).

## 3. Using it (each person)

The tab asks for a code the first time. **Settings → You → Connect a browser →
Make a code**, and type the eight letters into the tab within ten minutes.
Somebody who has no page of their own in the portal gets the code from an
administrator, under **Settings → Calls → Calling from web pages**.

The tab is then listed as **Microsoft Teams** among the person's connected
browsers, and is ended there like any other. It counts towards the eight a
person may have, and it ends after 90 days unused.

- **Call a number**: type or paste it. A number abroad, or one that costs the
  caller extra, is asked about first. The person's own phone rings, and the
  number is called when they pick it up, from their own line, with their own
  caller ID.
- **From**: shown when the person has more than one phone.
- **Called from this tab**: the last twenty, kept by the tab itself in Teams on
  that computer. The portal keeps no list for the tab.
- **Calling you now**: who is ringing the person, while the tab is open.
- **Disconnect this tab** ends its key at the portal.

## 4. "In a call" in Teams (an administrator of the account, and one of Microsoft 365)

**Settings → Integrations → Connected services → Microsoft Teams → Connect**.
The button sends whoever presses it to Microsoft's sign-in, where an
administrator of the company's Microsoft 365 (a Global Administrator or a
Privileged Role Administrator) signs in and approves the portal for the whole
organization: it may set people's presence, and read the list of people to
match them. The portal then asks Microsoft itself, with the code from that
sign-in, which organization it was and which roles that person has there; it
believes nothing else the browser brings back. Somebody without one of those two
roles connects nothing, and is told so. If the sign-in did not grant it for the
organization, the portal says to grant it under **Microsoft Entra → Enterprise
applications → the app → Permissions → Grant admin consent**, and to press
Connect again. Before anything is connected the administrator here is shown
which organization it is (its domain, or its ID) and says yes to it.

Not Microsoft's admin-consent page: what that page sends back names an
organization, but nothing from Microsoft vouches for it, so anybody could write
another company's ID into it. Organization IDs are public, and a company that
once granted the app keeps it granted there after disconnecting here.

One Microsoft 365 organization belongs to one account here: connecting it from a
second account is refused.

Once connected:

- **Show "In a call" in Teams** is off until an administrator here ticks it.
- **Who is who** matches each person here with a person there: by default the
  one with the same email address (their mail address, or the name they sign in
  with), or somebody else, or Nobody.
- Each person can switch it off for themselves, under **Settings → You**
  (or **Settings** on their own page): **Show "In a call" in Teams**.

While a matched person is on a call on any of their phones, Teams shows them as
**Busy, In a call**, said for ten minutes at a time and said again every five
minutes while the call goes on. When the call ends it is taken away. Teams shows
what it would have shown otherwise (their own Teams calls and meetings, their
calendar) as it always does.

What Teams is told: that the person is in a call. Never whom with, the number,
or how long.

**Never for 911.** Nothing is shown while somebody is on a call with 911, 933,
988 or 711, rung by any of them or from relay, and what was shown is taken away
the moment such a call begins. For an hour after anybody on the account called
911, nothing is shown for anybody on the account, whoever they are on a call
with: a dispatcher calling back can ring anybody there, from any number. A 933
test is not a call to 911. None of it changes anything the switch does: what the
switch reads is the same with it connected as without, letter for letter
(`server/test/teams-switch.test.js`).

**Disconnect** takes away at once what was shown, and nothing more is told to
Teams. The approval stays in the customer's Microsoft 365 until an
administrator there deletes the app under **Microsoft Entra → Enterprise
applications**; taken away there, the connection here says it has to be
connected again, and nothing more is tried.

When Microsoft is slow or not there, nothing else waits: each request is given
up after eight seconds, a person's calls are not held up by another's, and a
connection that failed is not asked again for a minute, whether or not anything
was shown yet. Who works there is read once an hour, once for everybody on a
call, with one key for the organization. When Microsoft asks to
wait (too many requests), nothing is asked until the time it gave. What was
shown runs out in Teams by itself within ten minutes. Calls are not touched.

Only one server of a cluster tells Teams (the one that runs the background
jobs). The approval is all that is kept: the organization's ID, encrypted. The
keys Microsoft gives for it are kept in memory for the hour they last.

## What it can and cannot do

The tab holds a key of the same kind as the browser extension
(`server/src/lib/calling-browsers.js`), and nothing wider. That key opens only
`/api/click`: who it belongs to, a call from that person's own phones, how
that call went, and who is ringing them. Every other part of the API refuses it.

- **It never dials 911, 933, 988, 711, or any other short number**, however it
  is written: those are refused before anything rings, and the tab says to dial
  them on the phone. 911 from the person's phone works exactly as before.
- It calls only from the person's own phones, never a colleague's, and is held
  to the limits of every click to call: ten a minute and 200 a day for each
  person.
- It cannot record, listen, transfer, or see call records or voicemail.

## Framing: the one page Teams may show

A tab is a web page that Teams shows inside its own window, in a frame. Every
page of the portal tells browsers it may not be framed by anybody
(`X-Frame-Options: DENY` and `frame-ancestors 'none'`), which is what stops
another site from dressing a portal page up as its own. That stays true for
every page but one.

`/teams`, at exactly that address, and only while the owner's registration is
saved and on, may be framed by the hosts Microsoft names for Teams and Microsoft
365 and by no other:

```
frame-ancestors https://teams.microsoft.com https://*.teams.microsoft.com
  https://*.cloud.microsoft https://*.microsoft365.com https://*.office.com
  https://outlook.office.com https://outlook.office365.com
```

Everything else the page is sent is the same as every other page's: scripts
only from the portal itself, no inline script, and no connection to anywhere but
the portal. `server/test/teams-page.test.js` walks every route the server has
and proves that each still refuses to be framed.

The page uses Microsoft's own library for tabs, `@microsoft/teams-js` 2.60.0
(MIT licence), copied unchanged into `teams/MicrosoftTeams.min.js` with its
licence beside it, because Teams shows an error in place of a tab that does not
call it. It is served from the portal, not from Microsoft's servers. The
library asks Microsoft's servers for its list of Teams' addresses; the page's
policy refuses that, so the browser's console shows one refused connection, and
the library uses the list it carries, which has Teams' own.

To take a newer version of the library: download the package from npm, check its
`integrity` against `npm view @microsoft/teams-js@<version> dist.integrity`,
copy `dist/umd/MicrosoftTeams.min.js` over the old one, and change the checksum
in `server/test/teams-page.test.js`.

## Where things are

| | |
|---|---|
| The page Teams shows | `teams/tab.html`, `tab.js`, `tab.css` (plain files: no build) |
| The app's file, and who may frame the page | `server/src/lib/teams-app.js` |
| The owner's registration | `connector_apps`, provider `microsoft` (secret encrypted) |
| The tab's key | `calling_browsers`, like any connected browser |
| The cards | `web/src/components/teams-app.tsx`, and the owner's form in `connected-services.tsx` |
| "In a call": what is told and when | `server/src/services/connectors/microsoft.js` |
| Asking Microsoft | `server/src/services/connectors/microsoft-graph.js`, `providers/microsoft.js` |
| The account's tick, and who is who | `connections` (`settings.presence`), `connection_people` |
| Each person's own switch | `users.teams_presence` (on unless they switch it off) |
| Tests | `server/test/teams-page.test.js`, `teams-presence.test.js`, `teams-switch.test.js`, with a stand-in for Microsoft (`test/helpers/microsoft-stand-in.js`) |

For the tab, nothing is sent to Microsoft by the portal: the tab is a page a
person's own Teams opens. For "In a call", the portal asks
`login.microsoftonline.com` for a key and tells `graph.microsoft.com` who is in a
call.

What was read of Microsoft's documents for this: [Graph: setPresence](https://learn.microsoft.com/en-us/graph/api/presence-setpresence),
[clearPresence](https://learn.microsoft.com/en-us/graph/api/presence-clearpresence),
[List users](https://learn.microsoft.com/en-us/graph/api/user-list),
[the client credentials flow and admin consent](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow),
[the authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow),
[ID token claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference),
[group claims](https://learn.microsoft.com/en-us/entra/identity/hybrid/connect/how-to-connect-fed-group-claims),
[throttling limits](https://learn.microsoft.com/en-us/graph/throttling-limits),
[tab requirements](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/tab-requirements)
and the [app manifest schema 1.17](https://developer.microsoft.com/json-schemas/teams/v1.17/MicrosoftTeams.schema.json).
It has been tried only against the stand-in, not against Microsoft itself.

## When it goes wrong

| What you see | Why | What to do |
|---|---|---|
| No Microsoft Teams card under Integrations | The owner has not saved the registration, or switched it off | Section 1 |
| The Teams admin center refuses the zip | Usually a registration ID that is not one, which the portal refuses | Paste the Application (client) ID again |
| The download says the address is not one Teams can open | `PUBLIC_BASE_URL` is `http://`, an address by number, or has a port | Give the portal an `https://` name |
| Teams says the page cannot be shown | The registration was switched off, or the portal is reached at another name than the one in the app | Switch it on; download the app again after changing the address |
| The tab says a code does not work | It was used, is older than ten minutes, or Calling from web pages is off | Make a new code |
| The tab asks for a code every time it opens | Teams on that computer keeps nothing for the page | Nothing in the portal changes this |
| Connecting "In a call" ends at Microsoft with an error | The permissions of section 1 step 3 are missing, or the redirect URI is not the portal's | Check the registration |
| "Only a Global Administrator or Privileged Role Administrator … can grant it" | Whoever signed in at Microsoft has neither role, or the registration does not send directory roles (section 1 step 3; the server's log then says "said nothing of their roles") | Have one of them sign in; check Token configuration |
| "… has not granted it for the organization yet" | The sign-in did not grant the application permissions | Grant admin consent under Enterprise applications, then Connect again |
| "That organization is connected to another account here" | It is: one Microsoft 365 belongs to one account | Disconnect it there first |
| The connection says to connect it again | The approval was taken away in Microsoft 365 | Connect again |
| Somebody is never shown | Not matched, matched to Nobody, switched off by them, or 911 was called on the account within the hour | Who is who; their own switch |
