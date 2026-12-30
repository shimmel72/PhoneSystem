# Microsoft Teams

A company that works in Teams gets a tab there, **Calls**: a person types a
number, their own desk phone or app rings, they pick it up, and the number is
called. It is the browser extension's way of calling
([browser-extension.md](browser-extension.md)) in a place people already have
open, with the same key, the same limits and the same refusals.

What it is not: Teams does not become a phone. Calls inside Teams to the
telephone network (Microsoft's own Teams Phone, Direct Routing, Operator
Connect) are not part of this, and the tab has no sound of its own.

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
   Multitenant)**, and register it. No redirect address is needed for the tab.
2. Under **Certificates & secrets** add a **client secret**, and copy its
   **Value**, which Microsoft shows once.
3. In the portal, **Settings → System → Services customers can connect →
   Microsoft Teams**: paste the **Application (client) ID** from the
   registration's Overview, and the secret, and press **Save and switch on**.

The client ID is also the Teams app's own ID (Microsoft asks for the two to be
the same), so keep this registration for as long as customers use the app: a
new one is a new app, which every customer would upload again. The secret is
kept encrypted, is never shown again, and goes into no file anybody downloads.

**Switch off for everybody** takes the tab away at once: the page stops being
shown inside Teams, the download disappears, and tabs already open say the
portal cannot be reached when they next call.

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
| Tests | `server/test/teams-page.test.js` |

Nothing of it is sent to Microsoft by the portal: the tab is a page a person's
own Teams opens.

## When it goes wrong

| What you see | Why | What to do |
|---|---|---|
| No Microsoft Teams card under Integrations | The owner has not saved the registration, or switched it off | Section 1 |
| The Teams admin center refuses the zip | Usually a registration ID that is not one, which the portal refuses | Paste the Application (client) ID again |
| The download says the address is not one Teams can open | `PUBLIC_BASE_URL` is `http://`, an address by number, or has a port | Give the portal an `https://` name |
| Teams says the page cannot be shown | The registration was switched off, or the portal is reached at another name than the one in the app | Switch it on; download the app again after changing the address |
| The tab says a code does not work | It was used, is older than ten minutes, or Calling from web pages is off | Make a new code |
| The tab asks for a code every time it opens | Teams on that computer keeps nothing for the page | Nothing in the portal changes this |
