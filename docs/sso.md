# Single sign-on (Microsoft, Google, other OpenID Connect, SAML)

An account's own administrator can let its people sign in with their work
Microsoft or Google account, or through any identity provider that speaks
OpenID Connect or SAML 2.0 (Okta, Entra ID, Google Workspace, OneLogin, ...).
Passwords keep working beside it, and the mobile app is not affected.

## What the server needs

`PUBLIC_BASE_URL` set in `server/.env` (the portal's https address). The
identity provider sends people back to `PUBLIC_BASE_URL/api/sso/callback`.

## Setting it up (the account's administrator)

**Settings → Account → Single sign-on**:

1. In the identity provider, register a web application with the redirect
   address shown on the card.
   - Microsoft Entra ID: App registrations → New registration → Web → the
     redirect address. Then Certificates & secrets → New client secret. The
     Directory (tenant) ID and Application (client) ID are on its Overview.
   - Google Workspace: Google Cloud console → APIs & Services → Credentials →
     Create OAuth client ID → Web application → the redirect address.
2. Copy the client ID and the client secret (and, for Microsoft, the
   directory ID) into the card, list the email domains it is for (for example
   `yourcompany.com`), turn on **Offer single sign-on**, and save.

People then type their work email on the sign-in page and choose **Sign in
with your company account**. They are matched by email to the login they
already have on this account, and a login on another account is never
reached. Nobody is created this way unless the account's administrator
switches that on (see [Creating a login at first sign-in](#creating-a-login-at-first-sign-in)).

Which domains can be listed: only a domain that at least one of this
account's own logins already uses, that no other account (and no platform
staff login) uses, and that is not a public mailbox service such as
gmail.com or outlook.com. An account opened through self-service sign-up
can set this up once it has been checked.

With Microsoft, the address used is the sign-in name (user principal name).
With Google and other providers, the provider must say it has checked the
email address, or the sign-in is refused.

## The second factor

By default somebody signing in this way is asked for this portal's second
factor exactly as after a password. **Accept the identity provider's own
second step** skips it; choose that only when your provider itself requires
a second factor for these people. It is honoured only for Microsoft and
Google, and never where this platform itself requires an authenticator app
(the platform-wide `MFA_REQUIRED` setting, which is on unless turned off, or
an account that can reach health information).

## What is checked

The provider's token is checked against its published signing keys, its
issuer, this client, its expiry and a one-time value this server made; the
sign-in uses PKCE. A sign-in can only be finished in the same browser that
started it. A provider address on a private network or this server is
refused. The client secret is stored encrypted and never shown
again. Each sign-in is in the activity log.

## Who is told

Whoever can change this card (the account's administrators, its reseller, the
platform) can point it at an identity provider they run and sign in through it as
anybody on the account who has no authenticator, and read what they can: voicemail,
recordings, [team chat](team-chat.md). Where the second step is left to Microsoft or
Google (*Rely on the provider's own second step*), that is anybody on the account
whose second factor the platform does not require, authenticator or not. So:

- When single sign-on is set up, changed or switched off (or removed), by anybody
  (for SAML also: a certificate added or removed, another Entity ID, sign-in
  address, metadata address or email attribute),
  **every other administrator of the account** is emailed at once: who it was, by
  name and address, in which role (for example *an administrator at your provider*,
  *a full administrator of the platform* or *an administrator of this account*),
  when, the host of the identity provider it now sends people to (for SAML, the
  host of its sign-in address, and its certificates by fingerprint), whether the second
  step is asked here as usual or left to the identity provider, which settings
  changed (by name, such as *Microsoft organization (directory)*, *email domains* or
  *client secret*, never their values), and how to switch it
  off. Whoever made the change is not emailed; one made with an API key is emailed
  to every administrator. The platform sees it on its **Email templates** page.
  Saving it again unchanged sends nothing.
- Not only changes from outside the account: a reseller or the platform can first
  make itself an administrator's login on the account, and its change is then one an
  administrator made. When a login becomes an administrator of the account (made as
  one, made one from a plain login, or switched back on), whoever did it, the other
  administrators are emailed who did it and whose login it is.
- Every change, by anybody, is in the activity log (`sso.configured`,
  `sso.removed`) with the provider's host (`issuer_host`) and how many
  administrators were emailed (`administrators_emailed`); a change by somebody who is
  not one of the account's administrators also says `by_outside_the_account`.
- The person who is signed in as is not told; nothing is sent to the people on the
  account when they first sign in this way.

## SAML

Choose **SAML 2.0** as the provider on the card. It is offered when the SAML
package is installed on the server and the platform operator lets the account
have it (the operator's *Staff directories and SAML sign-in* setting: all
accounts, the ones ticked, or none). When the operator closes it for an
account, SAML sign-in stops there at once, people sign in with their
passwords, and the account's administrators are emailed. The daily check of
the provider's metadata and certificates runs only while SAML is switched on.

1. Type the email domains and press **Save**. The card then shows this
   account's two addresses for the provider:
   - **Reply URL / Single sign-on URL (ACS)**:
     `PUBLIC_BASE_URL/api/sso/saml/<id>/acs`
   - **Identifier / Entity ID / Audience URI**:
     `PUBLIC_BASE_URL/api/sso/saml/<id>`

   `<id>` is random and stays the same until single sign-on is removed. The
   portal's own metadata is at `.../saml/<id>/metadata` for providers that
   read it.
2. In the identity provider, add a SAML application with those two values.
   - Microsoft Entra ID: Enterprise applications, New application, Create your
     own application, *Integrate any other application you don't find in the
     gallery*. Single sign-on, SAML, Basic SAML Configuration: the Identifier
     and the Reply URL. Leave Sign on URL, Relay State and Logout URL empty.
     Copy the **App Federation Metadata Url** from section 3.
   - Okta: Applications, Create App Integration, SAML 2.0. *Single sign-on
     URL* is the ACS, *Audience URI (SP Entity ID)* the Entity ID. Name ID
     format *EmailAddress*, application username *Email*. Then copy the
     metadata URL from the Sign On tab.
   - Google Workspace: Admin console, Apps, Web and mobile apps, Add app, Add
     custom SAML app. Download the IdP metadata; ACS URL and Entity ID as
     above; Name ID format *EMAIL*, Name ID *Basic Information > Primary
     email*.
   - Assign the people (or groups) who may use it, as each provider asks.
3. Back on the card, give the provider's details, one of three ways:
   - its **metadata address** (best: new certificates are then picked up by
     themselves, see below);
   - its **metadata file**;
   - or its **Entity ID**, **sign-in address** (the HTTP-Redirect one) and
     **certificate** typed in.
4. Press **Save**, then **Test sign-in**. A new tab goes to the provider and
   comes back to a page that signs nobody in; the card then says which address
   the provider sent, or exactly what was wrong. It works while single sign-on
   is still switched off.
5. Turn on **Offer single sign-on** and save.

People then type their work email on the sign-in page and choose **Sign in
with your company account**, as for OpenID. Sign-in always starts on this
portal's sign-in page: starting it from the provider's own app list (Okta's
or Google's tiles, *IdP-initiated* sign-in) is not offered, because an answer
nobody here asked for cannot be tied to a browser and could be replayed into
somebody else's. Point a tile at `PUBLIC_BASE_URL/login` instead. Single
log-out and encrypted assertions are not offered either.

The address is read from, in this order: the attribute named on the card
(*Email attribute*, when one is given); the NameID, when it is an email
address; the `.../claims/emailaddress` claim; the `.../claims/name` claim. It
must be in the account's domains, and match a login on this account.

The second step is asked for after a SAML sign-in exactly as after a
password: relying on the provider's own second step is never offered for
SAML, since an account controls its own provider.

### What is checked

The SAML answer is checked by `@node-saml/node-saml` (an exact version) and by
the portal's own stricter checks around it, in this order:

1. The sign-in it belongs to (the `RelayState`): one this server started, for
   this account, as SAML, under ten minutes ago. It is used up at once,
   whatever follows.
2. The text: at most 200 KB; no DOCTYPE, entity, comment, CDATA section or
   processing instruction.
3. The shape: one `Response`, exactly one `Assertion` directly in it, no
   encrypted assertion, `Object` or `Extensions`, at most two signatures each
   covering exactly the element it sits in, and no ID twice.
4. RSA signatures with SHA-256, SHA-384 or SHA-512 only.
5. The signature, against the certificates the account gave and never one in
   the message; the issuer; the audience; the times (two minutes of clock
   difference allowed, ten minutes old at most); and that it answers this
   sign-in's request. The assertion must be signed; a signature on the
   response alone is not enough.
6. In the signed assertion: one bearer confirmation, for this account's ACS
   address, answering this request; one audience restriction; a statement
   that the person signed in.
7. The assertion has not been used before.
8. The address, as above.

The precise reason for a refusal goes to the server's log (`[sso] a SAML
sign-in for account N was refused: ...`) and to the card after a test
sign-in; the sign-in page shows one of its fixed sentences. The assertion
itself is never logged. The answer arrives without the portal's cookie (it is
posted from the provider's site), so only the browser that started the
sign-in can finish it at `/api/sso/exchange`, as with OpenID.

### Certificates

Each certificate is shown with its expiry. Up to four are kept, and a
signature by any of them is accepted, so that a provider can change
certificate without a moment where sign-in stops:

- With a **metadata address**, the metadata is fetched again once a day
  (through the same guard as OpenID: https, a public address, no redirects,
  512 KB). A new certificate is added beside the old ones and the
  administrators are emailed its fingerprint; one the metadata no longer lists
  is dropped a day later. If the fetch fails, the certificates kept go on
  being used. A changed Entity ID or sign-in address is **not** taken: the
  administrators are emailed, the card says so, and **Fetch metadata** takes
  it.
- Typed in, a new certificate is added with **Add a certificate**, and the
  old one removed with **Remove on save** once the provider has changed over.

The administrators are emailed 30, 7 and 1 days before the last certificate
runs out. Passwords keep working whatever happens.

### Without the package, rolling back

The SAML package is loaded the first time somebody uses SAML. If it is
missing (a half-finished install), the server starts, passwords and OpenID
work, the card does not offer SAML, and a SAML account's sign-in page says
company sign-in is not available and to use the password.

An older version of the portal reads a SAML set-up as not set up (its issuer
is empty): its people sign in with their passwords until the newer version is
back.

## Creating a login at first sign-in

Off unless the account's own administrator ticks **Create a login for
anybody your provider vouches for** on the card. It works with both kinds,
OpenID Connect and SAML. Below the tick box is the most it makes in a day
(25 to start with, 1 to 500).

When it is on and the provider vouches for an address that has no login on
this account, a login is made then and there, if all of these hold:

- the address is in the account's email domains;
- no login on any account and no platform staff login uses it;
- the account's [staff directory](staff-directory.md) has never had it, in
  any state: somebody the directory removed does not come back this way;
- the account is active (or on trial), not suspended or cancelled, and not a
  self-service sign-up still waiting to be checked;
- fewer than the day's most were made in the last 24 hours.

What is made is an ordinary person's phone login, named after the start of
their address: no line, no number, no plan, nothing on the bill, and never an
administrator. No email is sent. An administrator gives them a line on the
Users page as for anybody else.

Otherwise the person sees what they saw before: there is no portal login for
them. Why is in Recent activity (`auth.sso_no_login`, with `not_created`:
`address_in_use`, `directory`, `daily_limit`, `account_closed`,
`account_unchecked` or `domain`), never on the sign-in page, so it cannot be
used to find out where an address is used. A login that already exists and is
switched off stays switched off.

Where they land:

- If people on the account have a web page of their own (Settings, Calls,
  *A web page for people who only have a phone*), they land in it.
- If not, the sign-in page says "Your login is ready. Set a password to use
  the phone app." Its **Set a password** button (`POST /api/sso/app-password`
  with the code the sign-in gave, good for a minute, once, in that browser)
  opens the usual set-password page. It is offered only to a login made at
  first sign-in that has not chosen a password yet.

The administrators get one email a day at most listing the logins made since
the last one.

Only the account's own administrator may switch it on or raise the day's
most; its reseller or the platform may lower it or switch it off. When
somebody from outside the account changes which provider is trusted (the
provider, its client, its Entity ID, sign-in address or certificates), it is
switched off until the account's administrator switches it on again.

Rolling back: an older version ignores the setting and makes nobody. The
logins already made stay, as ordinary phone logins.

Provisioning people from the identity provider ahead of their first sign-in,
and switching them off when they leave, is the
[staff directory](staff-directory.md) (SCIM), set up on its own card.
