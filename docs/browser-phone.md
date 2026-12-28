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
- Transfer to an extension or a phone number, in two ways (**Transfer**, then
  the number):
  - **Speak to them first** puts the caller on hold with music and calls the
    colleague. Then **Put … through** joins the two and leaves you out of it,
    **Go back to …** ends the call to the colleague and takes the caller off
    hold, and **Hold this one, talk to …** changes from one to the other as
    often as you like.
  - **Transfer now** sends the caller on at once, without asking.
- **The caller is not lost when it does not work out.** If the colleague is
  busy, declines, does not answer or hangs up, or the phone system refuses the
  transfer, the caller is still on hold with you, and the page says so. If the
  caller gives up while on hold, you are still talking to the colleague.
  **Transfer now** is different: a number the phone system refuses leaves the
  caller with you, but once the call to it has started they have left this
  phone, and if it is busy or cannot be reached they are gone. The page says
  which it was. **Speak to them first** when it matters. A 911 call can only be
  passed on that way.
- A caller from outside can be passed on to an outside number. That call is the
  account's: it shows the account's own number, is charged and limited like any
  other call out, and a number abroad is refused where the account does not
  allow it.
- Call waiting: a second call shows with **Answer, hold this one** or
  **Decline**; a third gets busy. When one of the two ends, the other is on the
  page with **Resume**.
- **Your voicemail** under the phone: the newest six messages left for you, with
  **Play** and **Call back**. For an administrator too it is only their own;
  **All voicemail** is the full page.
- It shows on the **Devices** page under the person's name, as a
  "Browser phone", and on their own page it is shown as included with their
  service rather than as a handset on the plan (like the mobile app).
- **It stays connected.** Once you have pressed **Connect** in a browser, the
  phone connects there by itself whenever the portal is open: after a reload, in
  a new tab, the next morning. **Disconnect** ends that.
- One tab at a time. The other tabs say it is running in another one, and take
  over by themselves when that tab is closed. **Use it here** moves it to the tab
  you are in, unless there is a call on it in the other.
- One browser at a time. Pressing Connect on another computer moves the phone
  there, and only that one connects by itself from then on. The first notices
  within about two minutes and says so; until then it still reads "ready", and
  does not ring.
- After a reload most browsers play no sound until the page has been clicked on.
  The page says so while that is the case, on every page; one click anywhere is
  enough. Calls are shown all the same.
- Closing or reloading the page during a call ends the call, so the browser asks
  first.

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
- **It connects by itself wherever the computer is.** Its 911 address does not
  move with it. Somebody who takes the laptop home changes the address there
  before relying on it, as the notice says.
- **Asking 911 while a caller is on hold** works like any call with *Speak to
  them first*. The dispatcher is given this phone's number and address, not the
  caller's, and the page says so.
- **Before first use** the person is shown, and must accept, a notice that
  911 from a browser sends the address saved for that browser phone, that it
  must be changed when they work somewhere else, and that a browser phone
  needs power, internet and the page open. Which wording they accepted, and
  when, is recorded on the device and in the activity log.
- **Nothing in the portal hangs up a 911 call.** If the browser phone is
  switched off by an administrator during one, the call carries on and the
  phone disconnects when it ends. The same if the person's session ends during
  one: the page goes to the sign-in form after the call, not during it. **Sign
  out** pressed during one waits for the end of the call as well, and says so,
  and **Disconnect** cannot be pressed. Nor can **Connect**, during any call: the
  phone system can refuse the browser phone in the middle of one, which leaves
  the call up, and connecting again would end it. What ends it is **Hang up**, or closing
  the page, which the browser asks about first.
- 911 is known however it is typed: 911, 9911, +911, +1911, with dashes, or with
  *67 in front, which is left out. The same for 933.

## Transfers and call recording

A recorded call goes on being recorded after it was put through, in the same
file, with the caller and the colleague on it: it is the caller's call, and the
rules of the line it came in on decide about it. This is the same as a transfer
from a desk phone. The caller on hold is recorded too (what they say while the
music plays). Your words with the colleague beforehand are a call of their own: it
is recorded, in a file of its own, only if calls between your lines are.

A line set never to be recorded does not stop a recording that was already going
when the caller was put through to it, neither way of transferring. If such a
line takes transferred calls, pause the recording first
(`docs/recording-pause.md`) or do not record the line that passes them on.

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
- **Speaking first** is a second call, and then a REFER of the caller's call with
  `Replaces` naming the second (RFC 3891): the switch joins the two and hangs up
  both of this phone's. Nothing is hung up here before the switch has said it
  worked.
- **Connecting by itself:** each browser makes up a name for itself and keeps it
  (`phonesystem.browserphone` in its storage; it opens nothing). Connect writes
  that name to `devices.webrtc_browser`, and a page whose browser has that name
  connects without being asked, once; a phone the switch refuses is not tried
  again, because repeated refusals get an address shut out. Between tabs a browser
  lock decides which is the phone. The switch keeps one registration for each
  browser phone and does not tell the one that lost it, but it does ask the one it
  has, every minute, whether it is there: a page that has not been asked for 100
  seconds looks up whose the phone is, and stands back or registers again. Nothing
  is fetched otherwise, so an unattended page still signs out on time.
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
POST /api/softphone/browser       { browser, connected }: this browser is the one it is connected in, or no longer is
GET  /api/softphone/settings      administrators: the account switch and each person
PUT  /api/softphone/settings      administrators: { enabled }
PUT  /api/softphone/people/:id    administrators: { enabled } for one person
```

## What has been tested

- On Asterisk 22.8.2 with recording on, three browsers each sending a different
  tone, so that who hears whom could be measured: speaking first, changing between
  the two, putting through (also while the colleague was still ringing), going
  back, a colleague who declines or hangs up, a caller who gives up; which voices
  are in each recording and when; a caller on hold while 911 was called and taken
  back afterwards; reloads, three tabs, two computers.
- `server/test/softphone.test.js`: off by default; only administrators switch
  it on; another account cannot touch it; the device, its encrypted
  credential and who sees it; the rendered endpoint; nothing else on any
  account changes; it rings with the person's desk phone; 911 with no address
  goes the unregistered way; the notice; switching off and back on; the
  Devices page cannot undo the Settings decision; the security headers; which
  browser it is connected in; one's own messages beside it.
- In a browser against a real Asterisk (20, from Ubuntu — the WebRTC parts are
  the same as 22): three browser phones registered over WSS; a call between two
  of them with Opus audio flowing both ways over DTLS-SRTP; hold (hold music on
  the switch), mute, keypad tones received by the switch, blind transfer to the
  third phone, hang-up; the call carried on another page; a second tab refused;
  and a 911 call with no address going down the unregistered emergency route.

Not tested from here: a call through a real carrier, and a TURN relay across
a real NAT. Once it is on, call your own mobile from a browser phone and have
somebody call the browser phone from outside.
