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
another account is never reached. A domain can be used by one account only.

## The second factor

By default somebody signing in this way is asked for this portal's second
factor exactly as after a password. **Accept the identity provider's own
second step** skips it; choose that only when your provider itself requires
a second factor for these people.

## What is checked

The provider's token is checked against its published signing keys, its
issuer, this client, its expiry and a one-time value this server made; the
sign-in uses PKCE. The client secret is stored encrypted and never shown
again. Each sign-in is in the activity log.

Not done: provisioning people automatically from the identity provider
(SCIM). Add people in the portal as before.
