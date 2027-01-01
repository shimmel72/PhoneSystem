# The mobile softphone

The API a mobile app is built against, so somebody can carry their desk phone
in their pocket. They sign in with the same address and password that is on
their row under **Users**, and their handset then rings when their desk phone
rings.

This document is the contract. The app is written elsewhere; everything it
needs from this platform is below.

> **There are two app APIs.** This document describes `/api/mobile/*`, which
> is the one to build against: it issues a credential per installation, wakes a
> suspended app for a call, and can be revoked. `GET /api/app/sip-credentials`
> is an earlier, narrower door — it signs in through `/auth/app/login`, serves
> only WebSocket transport, and requires an administrator to have created the
> device by hand first. Both doors admit the same people: a phone account, or an
> administrator listed on their company's phone system (which giving them
> service does), so an account administrator can hold a desk phone and use the
> apps like anyone else. It still works and is not going
> away without notice. Both read the same registrar, ICE and transport
> settings, so they cannot disagree about where to register or relay.

---

## The shape of it

A **device** is a thing that registers. An **extension** is a number that rings
every device on it. So the app is one more device on the person's own line, and
nothing in the dialplan has to know a mobile from a desk phone — the line
already dials all of them at once.

That is the whole of "as if it were the desk phone", and it is why there is no
`ring_my_mobile_too` setting anywhere: both phones ring because both phones are
on the line.

What *is* different is everything around it.

### A credential per installation, not per person

Two installs of the app — a phone and a tablet — are two things that register,
and PJSIP needs one endpoint and one AOR for each. Share one credential and the
second registration evicts the first: the tablet signing in silently stops the
phone from ringing, and nothing anywhere reports it.

So the app generates an **`install_id`** once, keeps it, and sends it on every
call. Signing in again with the same one returns the credential that handset
already has. A new one gets a new credential.

> **Send it.** It is optional so an app that has not implemented one still
> works, but without it a person gets one shared install and two handsets will
> knock each other off the switch.

Each person may have **5** installs at once (`MOBILE_MAX_INSTALLS`). Beyond
that the least recently used is retired to make room — not refused, because
refusing would lock somebody out of their own phone over installs they cannot
see.

### The app has to be woken before it can be called

This is the part that makes a mobile softphone hard, and it is not a SIP
problem. The operating system suspends the app when it is not in front of
somebody, which closes the socket the registration lived on. By the time a call
arrives the endpoint has no contact, `Dial()` fails instantly, the caller hears
it ring out, and the phone in somebody's pocket never lit up.

Nothing in that sequence is an error anywhere. It is why "works on wifi with
the app open" is the normal first result of building one.

So the call is announced out of band:

1. The dialplan raises a `PushWake` event before dialling the line.
2. The portal, listening on AMI, asks Apple or Google to wake the app.
3. The app wakes, registers, and reports the call to CallKit / its Android
   equivalent.
4. The dialplan — which has been re-checking every 250 ms — sees the endpoint
   appear and dials it.

The wait ends the moment the endpoint registers, so a warm app costs a fraction
of a second. The full timeout (`MOBILE_WAKE_SECONDS`, default 8) is only spent
when nothing is coming, which is the case where the call was going to fail
anyway. The caller hears ringback for the duration rather than silence.

Eight rather than three because the Android app no longer holds a foreground
service open: every call to it now pays a cold start — FCM delivery, a
JavaScript bundle loading headless, TLS, then REGISTER — where the old default
was sized for a handset that was usually registered already.

**On iOS this must be a VoIP push (PushKit).** Only a VoIP push is delivered to
a suspended app with the priority to register in time. Apple requires an app
that receives one to report the call to CallKit immediately — an app that takes
them and does not is terminated and stops receiving them at all. That failure
looks like a server problem: pushes reported delivered, and a phone that stops
ringing after a few days. It is not.

---

## Signing in

```http
POST /api/auth/mobile/login
Content-Type: application/json

{
  "email": "dana@acme.com",
  "password": "…",
  "install_id": "8f1c…",          // generated once by the app, then kept
  "label": "Dana's iPhone",       // shown to admins on the Devices page
  "platform": "ios"               // ios | android
}
```

```json
{
  "token": "eyJ…",
  "user": { … },
  "config": { … }
}
```

The whole configuration comes back with the token. An app that has to make a
second call to become usable can be signed in and unregistered, and that state
looks exactly like a phone that is broken.

`token` is a bearer token for every other call. Send it as
`Authorization: Bearer …`.

### The second factor

**Sign-in is two steps whenever a code is wanted, and `config` does not arrive
until the second one.** A reply that carries `mfa` carries `config: null`:

```json
{
  "token": "eyJ…",
  "user": { … },
  "config": null,
  "mfa": "required",
  "mfa_methods": ["totp", "sms"],
  "mfa_reason": ""
}
```

| `mfa` | What it means | What the app does |
|---|---|---|
| absent | signed in | use `config` |
| `"required"` | a factor is enrolled | ask for a code, then `/auth/mobile/verify` |
| `"enrol"` | a factor is needed and there is none | enrol, then `/auth/mobile/verify` |

```
POST /api/auth/mobile/verify        Authorization: Bearer <the token above>

{ "code": "123456", "install_id": "8f1c…", "label": "Dana's iPhone", "platform": "ios" }
→ { "ok": true, "user": { … }, "config": { … } }
```

The code may be from an authenticator, a text, or a backup code — one box
accepts all three, and `mfa_methods` says which this account can produce.

A refusal says **which kind** it is, because a code box cannot tell them apart
and two of the three are not about the code at all:

| Reply | What it means |
|---|---|
| `401 That code is not right.` | wrong code; ask for another |
| `401 …the clock here is about N minutes behind/ahead of the clock on your phone…` | the code *is* this account's, and the two clocks disagree by more than the window. Retyping cannot help — say so rather than asking again |
| `409 This account has no authenticator set up yet…` | there is nothing to check a code against. Enrol, below |

`mfa_methods: ["sms"]` means the account's factor is a **texted** code, and
nothing is sent until `POST /auth/mfa/sms/send` is called. A screen that does
not offer to ask for one is a screen somebody waits at.
`/auth/mobile/verify` returns the whole configuration for the same reason
`/auth/mobile/login` does: a second step that leaves the app still needing
another call is a phone that looks broken.

**Enrolling from the app.** A phone account cannot sign in to the portal
unless its administrator gave it a web page of its own, so `mfa: "enrol"` would be a locked door with no key if the app could not
do it. It can: `POST /auth/mfa/setup` returns a secret and an `otpauth://` URI,
and `POST /auth/mfa/enable` with `{ secret, code }` turns it on and returns ten
backup codes — shown once. Both accept the half-signed-in token. Enrolling
also satisfies the challenge, so the app goes straight on to
`/auth/mobile/verify`. It is only for a login that has no second step: with
`mfa: "required"` these answer 401 (409 from `setup`) until the code has been
given, because otherwise the password alone would be enough to replace the app.
`POST /auth/change-password` answers 401 to the half-signed-in token too, and a
welcome link sets the password without signing in wherever a code is wanted.
An administrator can take a lost authenticator off; the app is then signed out,
and the next sign-in answers `mfa: "enrol"`.

#### Why `config` is withheld rather than the API being refused

Worth stating, because it is the whole design: **SIP registration does not go
through this API.** Once the app holds the username and password in `config`,
the handset registers straight with Asterisk and rings, and refusing API calls
afterwards takes none of that back. A challenge that still returned `config` at
step one would look like a working second factor from every angle except the
one that matters.

Nothing is created at step one either. The install and its SIP credential are
minted by `/auth/mobile/verify`, because minting them earlier would let
somebody holding a stolen password evict a colleague's working install — the
per-person cap drops the oldest one to make room.

#### Rolling this out

`MFA_APP` decides how hard the door pushes: `required` (the default),
`challenge` (ask only where a factor is already enrolled, so nobody without one
is blocked), or `off`.

**An app that reads `config` straight out of the login response will stop
registering the moment this is anything but `off`.** Ship the app update first,
run `MFA_APP=challenge` while installs catch up, then move to `required`.

### Who may sign in

Anyone on a customer account who has a line to ring. That is **both**
populations on the Users tab: plain phone users, and administrators who also
have a desk phone.

| Who | What happens |
|---|---|
| A phone user with a line | Signs in |
| An administrator listed under *People → Endpoint users* | Signs in |
| An administrator **not** listed there | `403`, naming the fix |
| A platform or reseller staff login | `403` — no company, no line |
| Wrong password | `401 Email or password is incorrect` |
| Disabled login | `403 This account is disabled` |
| An install an administrator switched off on the Devices page | `403 This phone was switched off on the phone system by an administrator…` — at the password step, and again at `/auth/mobile/verify` if it was switched off in between. Nothing is changed and no session is left open |

The `403`s say what is wrong in words a person can act on. They are **not**
credential failures and the app must not present them as one — somebody told
"incorrect password" will type it again all afternoon.

---

## The configuration payload

Returned by sign-in, and again from `GET /api/mobile/config?install_id=…`.
Fetch it on every launch: it is how the app picks up a line it has been given,
a rotated credential, or a revocation, without making somebody sign in again.

```json
{
  "user":    { "id": 10, "name": "Dana Reyes", "email": "dana@acme.com" },
  "account": { "id": 1, "name": "Acme", "timezone": "America/Chicago" },
  "install": { "device_id": 7, "install_id": "8f1c…", "label": "Dana's iPhone",
               "created_at": "…" },
  "sip": {
    "username": "acme-app-pkmbu3pz",
    "password": "…",
    "server":   "pbx.example.com",
    "domain":   "acme.example.com",
    "port":     5061,
    "transport": "tls",
    "srtp":     "preferred",
    "codecs":   ["opus", "ulaw", "alaw"],
    "extension": "1001",
    "display_name": "Dana Reyes",
    "register_seconds": 600
  },
  "features": {
    "voicemail": "*97",
    "push_supported": true,
    "push_registered": false,
    "push_platform": null
  },
  "emergency": {
    "device_id": 7,
    "address": "1400 Carnegie Ave, Suite 3, Cleveland, OH 44115",
    "dispatchable": true,
    "status": "verified",
    "needs": null
  },
  "warnings": []
}
```

Four things worth being careful with:

**`server` and `domain` are not the same.** `server` is the machine to send
packets to; `domain` is the account's SIP identity and belongs in the URI. A
client given the domain as its server tries to resolve a name nothing creates
DNS for, and reports only that it cannot build a proxy address.

**`username` goes in both username fields.** Every SIP client has two — an
authentication name and a user/from name — and both want this value. The
`extension` is what people dial and is **not** a credential.

**`srtp` is about the audio, and is not the same question as `transport`.** See
*The audio, not just the signalling* below — getting this wrong gives a call
that connects and is not encrypted.

**`warnings` is for the person, not the log.** Each entry is a sentence about
something that will make the phone behave oddly in a way whose cause is nowhere
on the screen: no line assigned, an unencrypted transport, no registrar
configured, no push. Show them on the app's settings screen.

`codecs` lists opus first deliberately: it is the codec that survives a mobile
network, and a client offering it last will be answered in G.711 by a switch
that reads preference in order. It is what the app may offer, not a promise: a
switch without the opus converter answers in G.711, and the app must be able to
speak that, as every entry after the first is there for.

### `emergency`: this phone's 911 address

Added alongside the keys above; nothing that was there changed, so an app
that does not read it loses nothing. A 911 address belongs to a **device** --
this install -- not to the person signed in and not to their line: their desk
phone has its own.

| Key | Meaning |
|---|---|
| `device_id` | This install's device, the same as `install.device_id`. |
| `address` | The address a 911 call from this phone carries, on one line; empty when there is none. |
| `dispatchable` | `true` when the carrier holds it and a 911 call would carry it. |
| `status` | The carrier's word on the address (`unverified`, `pending`, `verified`, `rejected`), or `null` when none is saved. |
| `needs` | `null` when nothing is needed; `"address"` when none is saved, it is incomplete, or the carrier refused it (`status` is then `rejected`: the address needs correcting, not sending again); `"registration"` when it is saved but the carrier has not been told -- a 911 call would still carry no address. |

An app that can show only one line should show `needs` as a warning: *"No 911
address for this phone"* or *"911 address not registered"*. It can always be
set in the portal (Devices, Profile, or Emergency (E911)), so the app never has
to offer a form.

An app that does offer one has two routes, both resolving the device from the
session, never from an id in the request:

| Route | What it does |
|---|---|
| `GET /api/mobile/location?install_id=…` | The `emergency` block, plus `location`: the saved address as fields (`street`, `unit`, `city`, `state`, `postal_code`, `country`, `caller_name`, `callback_number` -- the last only when a person typed one). |
| `PUT /api/mobile/location` | Saves the address. The body is the portal's form: `street`, `unit`, `city`, `state`, `postal_code`, `country`, optionally `caller_name` and `callback_number` with `callback_typed: true`, and `install_id`. Answers with the same as the GET. |

Saving is not registering. Because the app moves with the person holding it
(RAY BAUM'S Act), that person may register it with the carrier themselves --
the holder of a desk phone may not -- with the portal's own request,
`POST /api/e911/{device_id}/register`, using the app's session. Signed in as
a plain user, it answers `403` for any device on the account that is not
their own mobile app or softphone (a desk phone they hold included); an
account administrator may register any of the account's devices, as in the
portal. A device on another account is `404` to anybody. One
route registers a phone with the carrier, so the app and the portal cannot
come to do it differently.

---

## Push

```http
POST /api/mobile/push-token
{
  "token": "…",                     // from APNs / FCM
  "platform": "ios",
  "install_id": "8f1c…",
  "bundle_id": "com.example.phone", // APNs will not deliver without it
  "voip": true,                     // default; see above
  "app_version": "1.4.0"
}
```

```json
{ "platform": "ios", "voip": true, "deliverable": true,
  "provider": "Apple push (production, com.example.phone)", "updated_at": "…" }
```

`deliverable: false` means the token was stored and nothing will come of it —
the platform has no push service configured for that OS. Say so on the settings
screen rather than leaving somebody to discover it by missing calls.

**Send the token on every launch,** not once at install time. The operating
system reissues it without warning, and an app that registers it once and never
again stops ringing weeks later for no visible reason.

| Route | What it does |
|---|---|
| `POST /api/mobile/push-token` | Register or replace this install's token |
| `DELETE /api/mobile/push-token?install_id=…` | Stop being woken, stay signed in |
| `POST /api/mobile/push-test` | Send this handset a push right now |

`push-test` is the settings-screen button that answers "will this phone
actually ring" without asking somebody to call you. It exercises the token, the
credential Apple or Google wants, and the app's own handling of a wake — and it
reports the far end's own words on failure. `BadDeviceToken` tells somebody the
app registered a token from a different build; "push failed" sends them to the
wrong place.

### The wake payload

```json
{
  "type": "incoming_call",
  "call_id": "…",          // random per wake; match it to the INVITE, and
                           // ignore a second push for a call already showing
  "account_id": "1",
  "from": "+15125551234",
  "from_name": "Jamie Chen",
  "to": "1001",
  "sent_at": "2026-08-24T00:47:09.000Z"
}
```

No credential, and nothing more detailed than it needs to be — this travels
through Apple's and Google's infrastructure. `sent_at` lets the app discard a
push that arrives after the caller gave up, rather than ringing about nothing.

A call nobody took is followed by a `missed_call` notice with `from_number`,
`from_name` and `at` (UTC, `2026-08-24 00:47:09`). It comes once for a line,
when the caller has gone: not when the person answered on another of their
phones, and not when a colleague in the same ring group or queue did.

Where the account has [team chat](team-chat.md), a message to somebody who is not at
the portal comes as

```json
{
  "type": "chat_message",
  "title": "Ann Ames",             // or "#dispatch"
  "body": "New message",           // or "Ann Ames mentioned you"
  "conversation_id": "12",
  "message_id": "3456",
  "account_id": "1",
  "sent_at": "2026-08-24T00:47:09.000Z"
}
```

Show `title` and `body` as they are, one notice for each `conversation_id`. They never
hold a word of the message, and the app cannot fetch it: chat is read in the
portal. It goes to the person it is for, on every install they are signed in on, and
to none that is on Do Not Disturb. Whatever the type, **an app must
ignore one it does not know**, and must never ring for anything but `incoming_call`.
An iPhone install whose token was registered with `voip: true` is not sent it: Apple
takes calls and nothing else there.

---

## The rest of the routes

| Route | What it does |
|---|---|
| `GET /api/mobile/config` | The payload above. Call on launch. |
| `POST /api/mobile/enroll` | Re-enrol without signing in again — for an install that was revoked, or whose `install_id` changed under it after an OS restore. |
| `POST /api/mobile/logout` | Sign out. The install is **silenced, not forgotten** — see below. |
| `POST /api/mobile/push-test` | See above. |
| `GET` / `PUT /api/mobile/location` | This phone's 911 address. Optional -- see *`emergency`* above. |
| `GET /api/mobile/app-update` and `.../apk` | A new build of the Android app, if the server offers one -- see *Updates for the Android app* below. |

Every one of these resolves the device from the **session**, never from an id
in the path. An app is a phone in somebody's pocket, and the one thing it must
not be able to do is name a device that is not its own.

`410 Gone` from any of them means the install was revoked by an administrator —
its row is gone. The session token may still be valid, so **do not treat it as a
sign-out loop**: offer to enrol again.

### Signing out keeps the install

`POST /api/mobile/logout` does **not** delete the device row. The row is the
install's identity, so deleting it meant the next sign-in from the same handset
found nothing to reuse and made a *second* device — new id, new credential,
another row on the Devices page. An ordinary log out and back in left a
duplicate behind, and doing it a few times filled somebody's install list with
ghosts of one phone.

So the row stays and the access goes:

| | |
|---|---|
| `status` → `disabled` | The pjsip and dialplan renderers build endpoints only for active devices, so the install cannot register and is not dialled. This is the part that stops it ringing. |
| push token deleted | It cannot be woken, and the token is a credential of its own. |
| SIP password rotated | Whatever the app cached stops working, so a handset handed back or lost goes quiet. |
| session ended | The token names a session row (see `lib/sessions.js`); ending it is what makes the discarded token stop working. Without this, `/enroll` would revive the install and hand the new password to whoever held the token. |

Signing back in with the same `install_id` reactivates the row and returns the
new password — the app re-fetches its configuration on every launch, so there is
nothing for it to do about the rotation.

**A session that ends signs its install out too**, however it ends. The row
records the session the app is signed in by (`devices.session_id`), set by
`/auth/mobile/login`, `/auth/mobile/verify` and `/api/mobile/enroll`. When that
session ends — the person ending their other sessions, an administrator
switching the login off or resetting its authenticator, a password change, the
idle clock (`APP_IDLE_MINUTES`, off by default), the ceiling
(`APP_SESSION_MAX_HOURS`), or the token itself running out (`APP_TOKEN_TTL`) —
the install is signed out exactly as above, the switch is asked to drop it,
and the audit log says `mobile.session_ended`. Without this the app, refused,
signed itself out, its `/mobile/logout` was refused with the same token, and
the phone went on being woken for every call while signed out.

- Found at the next request, or within the hour by the housekeeping sweep for a
  phone that never asks again: the sweep applies the idle clock and the ceiling
  to every live handset session. (A token's own expiry is only seen when it is
  presented; by default it falls with the ceiling, 180 days both.) The sweep
  also signs out any install whose session ended without it.
- Only a session its row says has ended. One the portal does not know, or a
  token it did not sign, changes nothing.
- Signing in again on the same install moves it to the new session, so the
  session it replaced can end later without touching a phone in use. Changing
  the password from the phone hands the install to the fresh session the
  change returns.
- An administrator's switch-off survives it: `disabled_by` stays `admin`.
- An install signed in before this was recorded has no session yet, and is
  taken up by the handset session that next names it by `install_id`. One
  whose holder is signed in on no handset at all — the phones that were signed
  out this way before, still switched on — is signed out by the sweep, once
  the app has not been seen for an hour.

**Switched off by an administrator is different.** The Devices page can switch
an install off too (`PATCH /api/devices/:id` with `status: "disabled"`), and
that decision sticks: `devices.disabled_by` records `admin` rather than
`signed_out`, and sign-in — `/auth/mobile/login`, `/auth/mobile/verify` and
`/api/mobile/enroll` — refuses the install with a `403` whose sentence the app
shows as it is, until somebody switches it back on. `GET /api/mobile/config`
says which of the two it was. Signing out of an install that is already
switched off leaves it switched off, and the per-person cap neither counts nor
retires one. Installs switched off before this was recorded have an empty
`disabled_by` and still come back on sign-in, because nobody knows which kind
they `disabled_by` and still come back on sign-in, because nobody knows which kind
they were.

**Switched off with the line** (`line_off`). When an administrator takes the
person's last line out of service, their app goes off with it and
`GET /api/mobile/config` says so. The install is switched on again when
the line is; an app that had signed itself out meanwhile is signed in again by
the person, on the phone. Until the line is back, signing in is refused.
**Send the same `install_id` you signed in with.** That is the whole of what
keeps one handset one device. An app that generates a fresh one per sign-in is
back to a device per sign-in, and the per-person cap
(`MOBILE_MAX_INSTALLS`, default 5) will start retiring real phones to make room.

Signed-out installs are retired **before** live ones when that cap is reached,
whenever they were last used — an install somebody signed out of is a handset
they put down.

An administrator revoking an install is a different act and still deletes the
row: `DELETE /api/devices/:id`, which is what the Revoke button on the Devices
page calls.

### Updates for the Android app

The Android app is installed from an APK rather than a store, so the server
offers new builds itself. It fetches each one from the app's (private) GitHub
release with a token of its own, checks its size and SHA-256, and keeps it;
the phone never needs a GitHub credential. Server side: *App updates* in
`docs/deploy-centos10.md`. The shapes below are agreed with the app's
repository and change only together with it.

Both routes answer anybody who may use the app and refuse any other session
with the same `403` as the routes above. Neither involves an install, so
neither takes an `install_id` or answers `410`. Their bodies are bare, not
wrapped in `data`.

`GET /api/mobile/app-update` is always a `200`:

```json
{ "available": true,
  "versionCode": 1000001234, "versionName": "1.2.0", "buildId": "cacd3ad",
  "size": 41234567, "sha256": "<hex>", "notes": "...", "minSdk": 24,
  "publishedAt": "2026-12-27T02:05:00Z",
  "download": "/api/mobile/app-update/apk?v=1000001234" }
```

or `{ "available": false, "reason": "...", "detail": "<a sentence>" }`, the
reason being `not_configured` (this server does not offer updates),
`not_fetched_yet` (it has just started) or `fetch_failed` (it holds no build
and could not fetch one; `detail` says what GitHub answered, never which
repository). `available: true` means the server holds that build and has
checked it -- **not** that it is newer than yours: compare `versionCode` with
your own. A server from before these routes answers `404`; read it as "no
updates here".

`GET /api/mobile/app-update/apk?v=<versionCode>` is the APK:
`Content-Type: application/vnd.android.package-archive`, `Content-Length`,
`ETag: "<sha256>"`, `Accept-Ranges: bytes`, `Cache-Control: private,
no-store` and `Content-Disposition: attachment;
filename="skyway-<buildId>.apk"`. A cut-off download resumes with `Range`
(and `If-Range` with the ETag, so a resume never joins two builds), answered
`206`. `409` when `v` is not the build held now -- it has been replaced, so
ask the first route again; `404` when none is held. Check the SHA-256 of what
arrived against `sha256` before handing it to the installer.

### Everything else is the ordinary API

Call history, voicemail, the company directory and contacts are the same
endpoints the portal uses, scoped to whoever is signed in. There are no
parallel mobile copies of them, because two implementations of one thing drift
apart.

- `GET /api/cdrs` — call history. A plain user (`customer_user`) gets only the
  calls on their own lines, whatever they ask for; `?extension=` for one of
  their lines answers as it always did, and for anybody else's line answers
  with an empty list
- `GET /api/voicemail/messages` — the inbox, with audio
- `GET /api/contacts` — the account's contacts

---

## Configuring the server

Nothing below is required to sign in and register. All of it is required for a
phone that rings when it is in somebody's pocket.

| Setting | Default | What it does |
|---|---|---|
| `APNS_KEY` | — | The `.p8` contents, or a path to the file |
| `APNS_KEY_ID` | — | From the Apple developer console |
| `APNS_TEAM_ID` | — | Your team |
| `APNS_BUNDLE_ID` | — | Fallback when the app does not send one |
| `APNS_ENV` | `production` | `sandbox` for a debug build |
| `FCM_SERVICE_ACCOUNT` | — | Service-account JSON, or a path to it |
| `PUSH_PROVIDER` | — | `simulated` logs instead of sending, for a test rig |
| `MOBILE_WAKE_SECONDS` | `8` | How long the dialplan waits, with ringback to the caller. `0` disables the whole mechanism |
| `MOBILE_MAX_INSTALLS` | `5` | Installs per person before the oldest is retired |
| `MOBILE_QUALIFY_SECONDS` | `300` | How often the switch checks an app's contact is still there. Five minutes rather than a desk phone's one: the reply goes over a cellular radio, which runs at power for seconds after every packet. Clamped to 60–600, and **sent to the app**, whose connection watchdog is three of these intervals |
| `MOBILE_TRANSPORT` | `transport-tls` | The transport apps are issued. Not `SIP_DEFAULT_TRANSPORT` — see below. `transport-wss` for a WebRTC client |
| `SIP_PORT_WSS` | `8089` | Where the WebSocket listener is, on Asterisk's HTTP server |
| `STUN_URL` | `stun:<registrar>:3478` | Reflection, for a WebRTC client |
| `TURN_URL`, and `TURN_SECRET` or `TURN_USERNAME` with `TURN_PASSWORD` | — | The relay. Not optional off wifi. *A media relay* in [browser-phone.md](browser-phone.md) sets one up |
| `MOBILE_CODECS` | `opus,ulaw,alaw` | What an app is offered |
| `MOBILE_REGISTER_SECONDS` | `600` | Registration interval given to the app |

FCM uses the v1 API, so it needs a service account rather than a legacy server
key — Google turned those off.

**Changing any of the push settings needs a dialplan resync.** The wake context
is only generated when push is configured; without it, every call to a line
with an app on it would spend the timeout achieving nothing. Run
`node scripts/sync-asterisk.mjs` after turning push on.

### WebRTC, if that is what the app speaks

A browser softphone — and a React Native app built on a JS SIP stack — cannot
speak SIP over TLS at all. Its only transport is SIP inside a secure WebSocket.
Set `MOBILE_TRANSPORT=transport-wss` and the whole payload follows:

```json
"sip": {
  "transport": "wss",
  "port": 8089,
  "srtp": "required",
  "ws_uri": "wss://pbx.example.com:8089/ws",
  "ice_servers": [
    { "urls": "stun:pbx.example.com:3478" },
    { "urls": "turn:turn.example.com:3478", "username": "…", "credential": "…" }
  ]
}
```

Three things that are only true here:

- **`ws_uri` is what you open**, not a host and port. `/ws` is
  `res_http_websocket`'s fixed path; anywhere else gets a 404 from the HTTP
  server rather than a SIP error.
- **The listener is Asterisk's HTTP server, not pjsip.** Install
  `deploy/asterisk/http.conf` as well as the transports file, and open 8089.
  Without it the app gets connection refused and **nothing at all appears in
  the pjsip log**, because no SIP packet was ever formed.
- **`srtp` is `required` and not negotiable.** The endpoint is generated with
  `webrtc=yes`, which is DTLS-SRTP; a WebRTC stack refuses a call without it.

**TURN is not optional once anyone uses the app off wifi.** Mobile networks sit
behind carrier-grade NAT, so with STUN alone a real share of calls set up, ring,
answer — and carry no audio in one or both directions. That reads as a codec
fault and is neither. `deploy/turn/install-turn.sh` sets one up
([how](browser-phone.md#a-media-relay)); the config payload warns when
`TURN_URL` is unset. With `TURN_SECRET` the username and password differ for each
phone and last 30 days, so an app takes them from the payload each time it is
opened and does not keep them.

### Apps get TLS, and that has a prerequisite

**Apps are issued `transport-tls`, regardless of `SIP_DEFAULT_TRANSPORT`.**
Those are two different questions. A desk phone sits on the office LAN, which
is why the handset default can reasonably be UDP; the app is on hotel wifi, a
conference network and a mobile carrier, and on any of those plain SIP puts the
digest exchange, the numbers dialled and the caller id in front of everybody on
the path.

An app's transport is not a per-device decision. Unlike a handset — provisioned
once and left — the app re-fetches its configuration on every launch, so **an
existing install moves onto the current setting when it next signs in or
launches.** Change `MOBILE_TRANSPORT` and the phones already in people's
pockets follow; there is nothing to reconfigure by hand and nothing left behind
in clear.

**The prerequisite:** a switch listens only on the transports it is configured
with. Hand an app TLS on a switch with no TLS transport and it does not get an
error — it retries into a void, with nothing in Asterisk's log, because the
packets never reach a port anybody is bound to.

So the portal checks. At boot it reads the transports under `ASTERISK_ETC`
(default `/etc/asterisk`, `pjsip.d` included) and says so if there is no
`protocol = tls`; the same warning reaches the app in the config payload's
`warnings`. If the files cannot be read at all — a split deployment, a
container, a laptop — it says nothing rather than crying wolf.

To satisfy it: copy `deploy/asterisk/pjsip-transports.conf` to
`/etc/asterisk/pjsip.d/00-transports.conf` and give it a certificate. Or set
`MOBILE_TRANSPORT=transport-udp` until you have one.

### The audio, not just the signalling

TLS encrypts who called whom and the digest exchange. The audio travels beside
it as plain RTP unless the client offers SRTP — and under the switch's default
optimistic setting a client that does not offer it **still connects**. The call
is up, the app shows a padlock for its TLS registration, and the conversation is
in clear.

So the config payload carries `sip.srtp`:

| Value | Meaning |
|---|---|
| `required` | The switch will not carry the call without it — the default |
| `preferred` | Offer it; the switch takes it if you do. Only when `SRTP_REQUIRED=false` has been set deliberately |
| `off` | Not offered on this transport — the key would travel in clear beside the audio it protects |

**Honour it.** `preferred` means offer SDES; anything else is a call that
connects and is not encrypted, with nothing anywhere saying so.

---

## What an administrator sees

App installs appear on **Devices** like any other device, as *Mobile app*, with
the person they belong to and the line they ring. Two things are specific to
them:

- **when it last signed in**, beside the kind. Distinct from *Last seen*, which
  is the SIP registration — an app can be signed in and not registered, and
  that difference is the whole of "why is my phone not ringing".
- **whether it can be woken.** *can be woken* / *rings only when open* / *push
  rejected*. An install with no push token rings only while somebody is looking
  at it, and every other column on the row says healthy, because it is.

**Revoke** cuts the credential, deletes the push token, and stops the endpoint
being dialled. That is the whole of "wipe my stolen phone", and it takes effect
on the next dialplan sync.

---

## Security notes

- The SIP password and the push token are both **encrypted at rest**
  (`lib/secrets.js`, AES-256-GCM, key outside the database). Neither can be
  hashed: the switch has to present one and Apple has to be given the other.
- The push token never appears in the audit log or in a log line — whoever
  holds it can make that handset ring. The simulated driver truncates it.
- Sign-in is rate limited twice: per address on `/api/auth`, and per account
  inside the route, so a stolen password list cannot be worked through against
  one known address from a thousand hosts.
- Tokens carry the `mobile` audience, which is recorded rather than inferred.
- Changing a password invalidates every session issued before it, the app's
  included.
