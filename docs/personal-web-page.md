# A web page for people who only have a phone

An ordinary person on an account (role `customer_user`) is a **phone account**:
they sign in to the desktop and mobile apps, and the portal refuses them. An
account administrator can give them a web page of their own as well.

It is **off** for every account, existing and new, until somebody turns it on.

## Turning it on (account administrator)

**Settings → Calls → A web page for people who only have a phone.** One switch
for the account, and one per person: *As the account*, *On* or *Off*. A person's
own setting wins either way.

It costs nothing. A browser phone, which is a switch of its own just below it,
costs nothing either: it does not count against the plan's phones, and its calls
are charged like calls from any other phone where the plan charges for calls.

## Signing in

- The same address as the portal, with the email and password of the phone app.
  Two-step sign-in, idle and maximum session times, lockout and password rules
  are the portal's.
- **The first time, a new password.** The one they have was given out for a
  telephone, and somebody else may know it. Until it is replaced the session can
  do nothing else. The same is asked after an administrator resets it. Not asked
  of somebody signing in through their company's own identity provider, or who
  chose the password from an emailed link while the page was on.
  Only the password they came with is refused as the new one. Nothing stops
  somebody going back to it, or to one from before a reset, afterwards: where
  either has got out, tell them not to use it again.
- The apps use the same password. Changing it signs them out, as it always has;
  the page says so before and after. Desk phones are not affected.

## What it opens

A list, in `server/src/lib/personal-portal.js`, and nothing that is not on it:
their own line's settings (`/api/my`, and `PATCH /api/extensions/:id` for a line
they hold), voicemail, call history, recordings, the directory, the browser
phone with its 911 address, calling a number from a phone of their own
(`/api/my/phones` and `/api/system/originate`), who is calling while their own
phone rings (`/api/my/ring-notice`), connecting a browser that places their calls
(`/api/calling-browsers`), texting from a number they were given,
[team chat](team-chat.md) and [who is available](presence.md) where the account has
them, and their own password, second factor and sessions. Every other route answers
403, including
one added tomorrow. The routes' own rules, whose mailbox and which account, apply
after that.

Three answers are narrower than an app gets: a saved line comes back as its id
and number, 911 addresses are the browser phone's alone (a desk phone's address
is off the carrier until an administrator registers it again, so it is not
changed from here), and the rest of the account's lines are never listed.

Not there: support requests, opening hours, conference rooms, fax, and anything
about the account.

## Turning it off

Ends the web sessions of the people it is off for, and switches off their browser
phones and the switch for them, so turning it on again brings back no browser
phone nobody decided on. The apps stay signed in. If a 911 call is up in the
browser phone the page stays until the call is over.

An administrator who is made an ordinary user loses the portal on their next
click; whether they then have this page depends on the same switches.

## Data

- `tenants.personal_portal` (0) and `users.personal_portal` (empty: as the account).
- `users.portal_password_at`: when they chose their own password. Emptied by an
  administrator's reset.
- `sessions.password_due`: a session that still has to choose one.
- `account_kind` stays `phone`: the apps and the billing read it.

```
GET /api/my                              the signed-in person's line, phones and choices
GET /api/users/personal-portal           administrators: the switch and each person
PUT /api/users/personal-portal           administrators: { enabled }
PUT /api/users/personal-portal/:userId   administrators: { setting: account | on | off }
```

Switching it, for the account or a person, is in the activity log
(`personal_portal.*`).

`server/test/personal-portal.test.js` walks every route the server mounts as such
a person, with a colleague's ids, another account's, and a member of staff who
shares the person's id.
