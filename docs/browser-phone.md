# The browser phone

Somebody on an account can make and take calls from the portal itself, in
Chrome, Edge, Firefox or Safari, with no desk phone and no app. It rings
together with their other phones, calls out as their line, and keeps a call
going while they move around the portal (the call sits in the bottom-right
corner of every page).

It is **off** until an account administrator turns it on, and then only for
the people they choose.

## Who can have one

Anybody **who signs in to the web and holds a line**: an account administrator
with an extension, and a person who only has a phone once they have a web page
of their own (`docs/personal-web-page.md`, a switch just above this one in
Settings). Without that page a "phone account" signs in to the desktop and mobile
apps only, and its apps are its phone. The Settings page lists only people who
could use one.

It adds nothing to the account's bill.

## Turning it on (account administrator)

1. **Settings → Calls → Browser phone → Turn it on.**
2. In the list underneath, switch it on for each person who should have one.
   Somebody with no line is greyed out: give them service under **Users**
   first.
3. Each of those people now sees **Browser phone** in the menu. There they
   press **Set up my browser phone**, read the 911 notice, and press
   **Connect**. The browser asks once for the microphone.

Turning it off — for the account or for one person — disconnects their
browser phones at once: the switch forgets them, so they can neither be rung
nor call out. Turning it back on brings them back as they were (with the same
911 address). A browser phone that an administrator switched off by hand on
the **Devices** page stays off until it is switched back on there.

## What it can do

- Register, call out, answer, decline, hang up.
- Hold and resume (the caller hears the account's hold music), mute.
- Keypad tones during a call, for menus and voicemail.
- Blind transfer to an extension or a phone number.
- Call waiting: a second call shows with **Answer, hold this one** or
  **Decline**; a third gets busy.
- It shows on the **Devices** page under the person's name, as a
  "Browser phone", and on their own page it is shown as included with their
  service rather than as a handset on the plan (like the mobile app).
- One tab at a time. Open in a second tab, it says it is already open
  elsewhere instead of fighting the first one for the line.

## 911

A browser phone is a phone of its own, so it has **its own 911 address**,
exactly like every other device. It is never borrowed from the person's desk
phone or the office.

- **No address yet:** a 911 call from it still connects — through the same
  unregistered route any phone without an address uses — but the dispatcher is
  not told where the caller is and has to ask. The Browser phone page says so in
  red, and during a 911 call the call panel says *"Tell the dispatcher where you
  are."*
- **Setting the address:** **Set its 911 address** on the Browser phone page
  opens the same form as everywhere else. The person may register their own
  browser phone's address with the carrier (as they can for a mobile app),
  because a browser moves with the computer.
- **Before first use** the person is shown, and must accept, a notice that
  911 from a browser sends the address saved for that browser phone, that it
  must be changed when they work somewhere else, and that a browser phone
  needs power, internet and the page open. Which wording they accepted, and
  when, is recorded on the device and in the activity log.
- **Nothing in the portal hangs up a 911 call.** If the browser phone is
  switched off by an administrator during one, the call carries on and the
  phone disconnects when it ends. The same if the person's session ends during
  one: the page goes to the sign-in form after the call, not during it.

## On the server (platform operator, once)

The browser phone uses the same secure WebSocket the mobile app already uses:
Asterisk's own HTTPS server on port 8089 and the `[transport-wss]` pjsip
transport. If the mobile app already works on your server, there is nothing
more to do. Otherwise, follow **§9.11 The browser phone** in
`docs/deploy-centos10.md`. The Settings card says in plain words if the switch
is not ready (no `SIP_REGISTRAR_HOST`, no TLS on Asterisk's HTTP server, or no
`[transport-wss]`).

What it needs, in short:

| What | Where |
|---|---|
| `SIP_REGISTRAR_HOST` set to the SIP host's name | `server/.env` (already set if phones register) |
| Asterisk's HTTP server on TLS, port 8089 | `/etc/asterisk/http.conf` from `deploy/asterisk/http.conf` |
| The certificate for that host, a full chain | `/etc/asterisk/keys/fullchain.pem` and `privkey.pem` (copied by the certbot hook) |
| `[transport-wss]` | `/etc/asterisk/pjsip.d/00-transports.conf` from `deploy/asterisk/pjsip-transports.conf` |
| Port 8089/tcp open | `firewall-cmd` |
| Asterisk's opus converter (optional, for the best sound on a poor connection) | `sudo node scripts/opus-check.mjs` says whether it is there and how to install it |
| Asterisk allowed to listen on 8089 under SELinux | `semanage port` (only if Asterisk runs confined) |
| A TURN relay (recommended) | `TURN_URL`, `TURN_USERNAME`, `TURN_PASSWORD` in `server/.env` |

Without the opus converter, which Asterisk does not come with, browser phones use
G.722 or G.711 instead. Calls work the same, 911 included; Settings says that it
is missing. Opus is offered by itself once the converter is loaded.

The certificate must be one browsers trust (Let's Encrypt is fine). A
self-signed certificate does not work: the browser refuses the WebSocket
without saying why on the page.

## How it is built

- **Device:** a row in `devices` of kind `webrtc` on `transport-wss`, one per
  person per account, made by `lib/softphone.js`. Its SIP password is random,
  stored encrypted, and is only ever sent to that person, signed in to the
  portal (`GET /api/softphone`). Nobody else's request can name it: the
  Devices page's "show credentials" and "new password" do not show it (as for
  the app's own phone), and the desktop app never picks it up as its line.
  Signing out empties the portal's cached data, so the next person to sign in
  in the same tab cannot be handed it. Turning somebody into a phone account,
  switching off the web page of somebody who only has a phone, disabling their login, or taking away their last line switches their browser
  phone off.
- **Switch:** rendered like any other WebSocket device: `webrtc=yes`
  (DTLS-SRTP, ICE, AVPF, rtcp-mux) and `dtls_auto_generate_cert=yes`. An
  account that has no browser phone renders exactly the configuration it did
  before; this was checked by rendering the whole switch configuration from the
  same database with the old code and the new code (no difference), and with
  and without browser phones on one account (only that account's two files
  differ, plus that person's member line in `queues.conf` when they are in a
  call queue).
- **Browser:** JsSIP 3.13.9, pinned in `web/package.json` and loaded only when
  somebody presses Connect. The portal's security headers allow the microphone
  for the portal's own pages and a WebSocket to `wss://SIP_REGISTRAR_HOST:8089`
  and nothing else.
- **Switches:** `tenants.softphone_enabled` and `users.softphone_enabled`, both
  0 on every existing row. A browser phone the softphone switch turned off is
  marked `disabled_by = 'softphone_off'`, so turning it back on never revives
  one an administrator switched off by hand (`'admin'`). One that went off with
  the person's line says `'line_off'` and comes back with it.

API:

```
GET  /api/softphone               the signed-in person's own browser phone (with its credential when on)
POST /api/softphone/start         make it, or switch it back on
POST /api/softphone/notice        accept the 911 notice { version }
GET  /api/softphone/settings      administrators: the account switch and each person
PUT  /api/softphone/settings      administrators: { enabled }
PUT  /api/softphone/people/:id    administrators: { enabled } for one person
```

## What has been tested

- `server/test/softphone.test.js`: off by default; only administrators switch
  it on; another account cannot touch it; the device, its encrypted
  credential and who sees it; the rendered endpoint; nothing else on any
  account changes; it rings with the person's desk phone; 911 with no address
  goes the unregistered way; the notice; switching off and back on; the
  Devices page cannot undo the Settings decision; the security headers.
- In a browser against a real Asterisk (20, from Ubuntu — the WebRTC parts are
  the same as 22): three browser phones registered over WSS; a call between two
  of them with Opus audio flowing both ways over DTLS-SRTP; hold (hold music on
  the switch), mute, keypad tones received by the switch, blind transfer to the
  third phone, hang-up; the call carried on another page; a second tab refused;
  and a 911 call with no address going down the unregistered emergency route.

Not tested from here: a call through a real carrier, and a TURN relay across
a real NAT. Once it is on, call your own mobile from a browser phone and have
somebody call the browser phone from outside.
