# Single sign-on (Microsoft, Google, other OpenID Connect)

An account's own administrator can let its people sign in with their work
Microsoft or Google account. Passwords keep working beside it, and the
mobile app is not affected.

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
already have on this account; nobody is created this way, and a login on
another account is never reached.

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

- When single sign-on is set up, changed or switched off (or removed), by anybody,
  **every other administrator of the account** is emailed at once: who it was, by
  name and address, in which role (for example *an administrator at your provider*,
  *a full administrator of the platform* or *an administrator of this account*),
  when, the host of the identity provider it now sends people to, whether the second
  step is asked here as usual or left to the identity provider, and how to switch it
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

Not done: provisioning people automatically from the identity provider
(SCIM). Add people in the portal as before.
