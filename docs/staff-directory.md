# Staff directory (Microsoft Entra ID, Okta)

An account's own administrator can connect the company's staff directory.
After that, people who join the company get a login here by themselves, and
people who leave are switched off by themselves. The portal speaks SCIM 2.0,
which is the standard both Microsoft Entra ID and Okta use for this.

It is off for every account until an administrator switches it on. Another
directory is not supported yet: only Entra ID and Okta have been followed
here.

Not to be confused with **Directory** in the portal's menu, which is the
phone list.

## What the server needs

`PUBLIC_BASE_URL` set in `server/.env` (the portal's https address). The
directory talks to `PUBLIC_BASE_URL/scim/v2`. nginx already passes everything
under `/` to the portal, so nothing else needs to change.

The operator decides which accounts may have one, under **Settings → System
→ Staff directories and SAML sign-in**: every account (the default), only the
accounts ticked there, or none. The same setting decides who may sign in with
SAML ([sso.md](sso.md)). Closing it stops the tokens of those accounts, and
their SAML sign-in, at once: people sign in with their passwords. Nobody is
switched off when it is closed. The card lists the accounts that have a
directory and those that sign in with SAML, the confirmation counts both, and
the administrators of every account that loses either are emailed.

## Setting it up (the account's administrator)

**Settings → Account → Staff directory**:

1. Turn on **Let the directory add and switch off people** and save.
2. Under **Connecting the directory**, type a name (for example `Entra ID`)
   and press **Make a token**. Copy the token straight away: it is shown once
   and never again. Only a hash of it is kept here.
3. In the directory:
   - **Microsoft Entra ID**: Enterprise applications → New application →
     Create your own application → "Integrate any other application you don't
     find in the gallery". Then Provisioning → Get started → Provisioning mode
     **Automatic**. Tenant URL: the address shown on the card
     (`https://<your portal>/scim/v2`). Secret token: the token. Press **Test
     Connection**, save, and under Users and groups assign who should have a
     login. Assigning groups needs an Entra ID P1 or P2 licence. Nested
     groups are not sent by Entra.
   - **Okta**: Applications → Create App Integration → SAML 2.0 or SWA (any
     app that offers provisioning), then General → Provisioning: **SCIM**.
     Provisioning → Integration: SCIM connector base URL is the address on the
     card, unique identifier field `userName`, supported actions Push New
     Users, Push Profile Updates and Push Groups, authentication mode **HTTP
     Header** with the token. Then To App: enable Create Users, Update User
     Attributes and Deactivate Users.

Up to five tokens can be live at once, so a new one can be put in before the
old one is revoked.

People already on the account are offered to the directory first, so it
matches them by email instead of making a second login.

## What the directory can and cannot do

- It makes **ordinary logins only**. It never makes anybody an
  administrator, never changes anybody's role, and never changes an
  administrator's email address.
- A new person is emailed a welcome only at an address in a domain the
  account's other logins already use, and only while **Email new people a
  welcome** is on. Everyone else is shown as not emailed on the Users page,
  with the usual **Send again**.
- An address already in use on another account is refused. The directory is
  told only "This address cannot be used here."
- A login made by the directory costs nothing, unless phone service is turned
  on (below).

### Phone service for the people it adds

Off by default: people get a login only. Turned on, each new person gets a
line from the range of extensions you give, a voicemail box, a spare phone
number **already on the account**, and the plan you choose. The card asks you
to agree to the most it can cost (the plan's price times the number of
seats). Then:

- It never buys a number, and never takes one from your provider's stock. It
  never uses the number your calls show, a site's main number, or a number a
  911 dispatcher would ring back.
- No desk phone is added. Add one on the Devices page, which asks for its
  911 address.
- Past the number of seats, or when there is no spare number or free
  extension, or the plan costs more than the price you agreed to, the person
  waits on the list below.
- Once any group is set to **Phone service**, only the members of those
  groups get it. Membership often arrives after the person, and it is looked
  at again then.

### Groups

The directory's groups are listed on the card. A group gives nothing until
you say so. **Supervisors** makes its members supervisors (they can listen in
to calls); turning it on asks for your password again. **Phone service** is
described above. There is no setting that makes a group's members
administrators.

## Somebody who leaves

When the directory switches somebody off, or deletes them, this is what
happens. It is the same as switching them off on the Users page and then
pressing **Remove subscription**: their line goes out of service as well, so
callers to their extension or their number hear that it is not in service
instead of reaching voicemail, and ring groups skip them.

| What they had | After |
|---|---|
| Login, sessions, phone apps, browser phone | Stop at once |
| Desk phones on their line | **Emergency calls only: 911, 933, 988 and 711.** A dispatcher can still ring back after an emergency call. |
| Line, extension number, phone number | Kept, out of service. The number still costs what it costs. |
| Voicemail, recordings, texts, faxes, call history | Kept, under the account's own rules |
| 911 addresses | Kept, never cancelled |
| Seat (subscription) | Stops being billed, and is remembered |
| Their own calendar, for "In a meeting" | Let go: the key is given back to Google or Microsoft. Back, they connect it again. |
| "In a call" in Microsoft Teams | Taken away at once (on a cluster, by the leader within 15 seconds) |

Nothing of the account's is deleted. A login the directory deletes stays here
switched off; the directory no longer sees it. Their calendar is the one thing
let go: it is theirs, not the account's, and a person who has left their
organization should not have a key to it kept here. Somebody switched off on
the Users page keeps theirs for when they are back, showing nothing meanwhile,
until the directory too switches them off or deletes them: then it is let go.
That includes somebody held on the waiting list because too many left that
hour, whom an administrator then switches off from there, and the last
administrator held there, once the hourly check finds them switched off on the
Users page (as soon as the account has another administrator). Letting go the
calendar of somebody already off does not wait on the leavers-per-hour limit:
nothing else of theirs changes, and they can connect it again.

When the directory switches them on again, the login comes back at once. The
seat comes back by itself only while phone service is on and there is room
under the limits; otherwise they wait for you on the list, and nothing is
billed until you press **Give service**.

Somebody switched back on from the Users page has their login back, but not
the line and seat the directory put aside: give them service on the Users
page.

The directory switches a login on again only if the directory is what
switched it off. Somebody switched off in the portal stays off whatever the
directory sends, a routine update, an off and then an on, or a delete and
then the same person again, which is what Entra ID and Okta send when
somebody is unassigned and assigned again. Switch them on in the portal.

**An administrator is never switched back on by the directory alone**, even
one it switched off itself: they wait on the list, and the other
administrators are emailed. Another administrator presses **Switch on**, or
**Leave switched off**. Switching them on or off on the Users page answers
the question too, and it leaves the list; so does the directory deleting them.

## What is never done

- **The account's last administrator is never switched off or deleted.** The
  directory is answered "This is the only administrator of the account." The
  administrators and the billing contact are emailed, at most once a day.
  Their phones are put on emergency calls only at once, but they can still
  sign in. Once there is another administrator, it is done by itself within
  the hour.
- An administrator can also be chosen under **Never switched off by the
  directory**. They are kept in the same way even when there are others.
- **The directory cannot empty the account.** At most a third of the people
  who were on (at least 3, at most 10) are switched off in any hour. The rest
  wait on the list, and the administrators are emailed straight away. Press
  **Switch off** or **Keep on** for each person. A directory that sends
  nonsense is refused, and nothing in that request is changed.

## The waiting list

**Waiting for you** on the card lists everybody the directory could not finish
for, and why:

- not enough seats, the account's own limit, no spare number, no free
  extension, no plan chosen, the plan's price went up: **Give service**,
  **Leave without service**, or (for a price) **Agree to the new price**;
- back after leaving, with phone service off: **Give service** or **Leave
  without service**;
- many people leaving at once: **Switch off** or **Keep on**;
- an administrator the directory sent back: **Switch on** or **Leave switched
  off**;
- the last administrator: make somebody else an administrator.

## When somebody else changes it

Whoever switches the directory on, changes it, makes or revokes a token,
changes what a group gives, or switches it off is named in an email to every
other administrator of the account, the same as for single sign-on. That
includes your provider and the platform's staff. Every change, by a person or
by the directory, is in the Activity log; the directory's own changes are
under "directory (the token's name)".

Your provider can see the card for your account and can switch the directory
off, but cannot switch it on or change anything else.

## Deleting a person in the portal

The delete dialog on the Users page says when the directory added somebody:
remove them in the directory first. While the directory still has them, it
adds them again at its next sync.

## Errors the directory may show

- **401**: the token is wrong, revoked, or the directory is switched off for
  the account. It is the same answer every time, on purpose. Too many wrong
  tokens in a minute gives 429 for a minute.
- **409 "This address cannot be used here."**: the email is in use on another
  account.
- **409 "This is the only administrator of the account."**: see above.
- **400 invalidFilter / invalidValue / mutability**: the request was not
  understood; nothing in it was changed.
- **413**: a request over 1 MB.

What the directory asked lately, and what it was told, is under **Show what
the directory asked lately** on the card (thirty days).

## Before offering it to a customer

The requests here follow Microsoft's and Okta's documentation. Before telling
a customer it works, run Microsoft's SCIM Validator against the server, and
connect a real Entra ID and Okta test tenant.

## Limits

5,000 people, 500 groups, 5,000 members a group, 5 live tokens and 100 changes
a request per account; 1,200 requests a minute per token (`SCIM_RATE_LIMIT`
changes it).

## After restoring a backup

A restored backup brings back the tokens and people as they were. Make a new
token, revoke the old ones, and run a full sync from the directory
("Restart provisioning" in Entra ID).
