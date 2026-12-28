# Connecting the portal to a real Asterisk

Out of the box `ASTERISK_DRIVER=mock` runs a simulated switch: channels come
and go, registrations report state, CDRs accumulate. That is enough to demo and
develop against. This document covers pointing it at a real PBX.

There are two independent halves, and you can adopt them one at a time:

1. **Configuration** — how Asterisk learns about the extensions the portal
   manages (realtime database, or generated flat files).
2. **Control and telemetry** — how the portal sees live channels and issues
   commands (AMI).

---

## 1. Configuration

### Option A — realtime (recommended)

`schema.sql` creates three views shaped exactly like Asterisk's PJSIP realtime
tables, built from the portal's own `extensions` table:

- `ps_endpoints` — id, context (`tenant-<id>`), codecs, callerid, transport
- `ps_auths` — username/password per endpoint
- `ps_aors` — contact limits and qualify settings

Because they're views, an extension created in the portal is visible to
Asterisk on its next lookup — no file generation, no reload.

Point Asterisk at the database with ODBC:

**`res_odbc.conf`**
```ini
[portal]
enabled   => yes
dsn       => portal
pre-connect => yes
```

**`extconfig.conf`**
```ini
[settings]
ps_endpoints => odbc,portal
ps_auths     => odbc,portal
ps_aors      => odbc,portal
```

**`sorcery.conf`**
```ini
[res_pjsip]
endpoint = realtime,ps_endpoints
auth     = realtime,ps_auths
aor      = realtime,ps_aors
```

SQLite works for a lab via the SQLite ODBC driver. For production, run the
portal on Postgres (the schema ports directly) and let Asterisk read the same
database with the Postgres ODBC driver.

### Option B — generated flat files

If you'd rather keep Asterisk on files, the portal renders them per tenant:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "localhost:4000/api/system/config/pjsip?tenantId=1"    > /etc/asterisk/pjsip.d/acme.conf

curl -H "Authorization: Bearer $TOKEN" \
  "localhost:4000/api/system/config/dialplan?tenantId=1" > /etc/asterisk/extensions.d/acme.conf

asterisk -rx "module reload res_pjsip.so"
```

The same output is visible in the portal under **Settings → Generated Asterisk
configuration**, which is a good way to show a customer what their clicks
actually produce.

---

## 2. Control and telemetry (AMI)

**`manager.conf`**
```ini
[general]
enabled = yes
port    = 5038
bindaddr = 127.0.0.1

[portal]
secret  = use-a-real-secret
deny    = 0.0.0.0/0.0.0.0
permit  = 127.0.0.1/255.255.255.255
read    = system,call,cdr,reporting,agent,user
write   = system,call,originate
```

`user` in `read=` is the one that is easy to lose and impossible to notice: it
is the class of every `UserEvent` the generated dialplan raises — `PushWake`
(waking a mobile app before a call is dialled at it), `CallQuality` and
`OutboundCeiling` — and Asterisk does not refuse a session without it; the
events simply never arrive. Without it the mobile app rings only while it is
open. `scripts/asterisk-doctor.mjs` checks the line.

`CallQuality` is raised by a hangup handler on every leg the switch measured,
paged phones included: beside the RTCP counters it carries where the leg's
audio was being sent (`CHANNEL(rtp,dest,audio)`), where its SIP came from
(`CHANNEL(pjsip,remote_addr)`) and whether the audio was SRTP. On a paged
leg the direction is `page` and the paging group travels with it, which is
what the group's dialog reads back to say, per phone, whether a page's audio
went anywhere.

Then in `server/.env`:

```ini
ASTERISK_DRIVER=ami
AMI_HOST=127.0.0.1
AMI_PORT=5038
AMI_USER=portal
AMI_PASSWORD=use-a-real-secret
```

The client (`server/src/services/ami.js`) is a ~120-line implementation of the
AMI line protocol — no dependency — with auto-reconnect. The driver
(`server/src/services/asterisk.js`) uses it for:

| Portal feature | AMI action / event |
|---|---|
| Live calls | `CoreShowChannels`, `Newchannel`, `DialBegin`, `BridgeEnter`, `BridgeLeave`, `Newstate`, `NewAccountCode`, `Hangup` |
| Registrations | `PJSIPShowContacts`, `PJSIPShowEndpoints`, `ContactStatus` |
| Click-to-call | `Originate`, and the `OriginateResponse` event for how it ended |
| Hang up a channel | `Hangup`; whether it may be is judged from `CoreShowChannels`, `BridgeList` and `Getvar` |
| Apply changes (fallback) | `Command: dialplan reload`, `module reload res_pjsip.so`, `module reload features`, `module reload app_voicemail.so`, `module reload res_parking.so` — one graceful reload per generated file, never a restart |
| Re-read (tell a phone to fetch again) | `PJSIPNotify` — **needs `res_pjsip_notify.so`**, see below |
| CDR capture | `Cdr` event → rated and stored |

**A save is live within seconds.** Every successful save in the portal asks
the sync for a run, the same way the button below does — a request file in
`/run/phonesystem/apply` that `phonesystem-apply.path` watches — two seconds
after the last save in a burst, so a form that saves in three requests or an
administrator working through a menu is one run. The request says `sync`:
write what changed, reload only that, gracefully. A save does not wait for
the answer, and with the path unit not installed it asks nothing of AMI
(re-reading the timer's last files would apply the change made a minute ago,
not this one); the timer, still every minute, picks it up. `AUTO_APPLY=off`
in `server/.env` turns this off; `AUTO_APPLY_DEBOUNCE_MS` is the wait.

**Apply changes to the switch** is on Live calls and on Settings → System, for
every administrator. It is the same act, done now and waited for, and its
request says `apply`: every module is reloaded whether or not its file
changed, because somebody pressed the button to make the switch re-read.
Graceful by construction — module reloads swap configuration in memory and
calls in progress carry on. With `phonesystem-apply.path` installed (see
`deploy/systemd/README.md`) the press writes the generated files and reloads;
without it, the portal falls back to the reloads in the table above against
the files the timer last wrote, and says so. Provisioning templates are not
part of this: they stay with the reseller or the platform that owns them.

**One module is not in the default set on every build: `res_pjsip_notify.so`.**
It provides the `PJSIPNotify` action, and it is the only thing here that a
single feature depends on and nothing else does — so a switch can be entirely
healthy, with every row above working, and still refuse Re-read with
*"Invalid/unknown command: PJSIPNotify"*. Load it:

```
asterisk -rx "module load res_pjsip_notify.so"
```

and add `load => res_pjsip_notify.so` to `modules.conf` if `autoload=no`.
Nothing else needs it: phones fetch their configuration over HTTPS from the
portal, not over AMI, so without it they simply cannot be told to go and
re-read one.

**Events only describe changes.** A switch that has been up for a week has
every phone registered and will not say so again until each one re-registers,
so on connect the driver *asks* — `PJSIPShowContacts` and `CoreShowChannels` —
before it starts listening. Without that the portal shows an estate of
never-seen handsets for an hour after either process restarts.

`Cdr` requires `cdr_manager.so`, which ships disabled, and `unanswered = yes`
in `cdr.conf`, which is not the default. Both files are in `deploy/asterisk`.
Neither announces itself when missing: AMI connects, live calls work, and the
call history is silently empty forever.

### Whose call is it

**By accountcode, not by context.** Each generated endpoint carries
`accountcode=tenant-<id>` and `from-pstn` stamps the same value on the way in,
so the answer travels with the channel.

The context cannot do this job. A tenant context ends at
`Goto(outbound,${EXTEN},1)`, so by the time the CDR is written the context
reads `outbound` — every outbound call on the platform was unattributable, and
therefore unlogged and unbilled. Accountcode survives the Goto, the bridge and
the transfer, which is what Asterisk provides it for.

Two more facts the CDR cannot carry on its own, both set as CDR variables by
the dialplan and mapped in `cdr_manager.conf`:

- `direction` — the alternative is guessing from how many digits were dialled,
  which cannot tell an inbound call from an internal one.
- `did` — the number an inbound caller actually dialled. Asterisk's own
  destination field is the *last* extension the channel reached, so a call
  that ends in a menu is recorded as a call to `s`.

### One call is many records

A record is one phone that was rung, not one call: somebody with two phones who
picks up on one leaves a record that was answered and one that was not, and a
ring group of six leaves six. What belongs together shares the switch's
`Linkedid`, which is kept on each record as `cdrs.linkedid`. It is empty on a
record read back from the switch's file, of a call the portal did not hear.

Who is ringing and who is on a call at this moment is kept in memory by
`services/call-watch.js`, from `Newchannel`, `Newstate`, `DialBegin`, `DialEnd`
and `Hangup`. It writes nothing and sends the switch nothing, forgets everything
when the connection is lost, and asks the switch again when it is back.

The app's missed-call notice is decided there: a line is told once, when the
caller has gone, and only if nobody took the call after that line was rung. A
colleague who answers takes it, and so does an outside number the line forwards
to; voicemail, a menu and the AI receptionist do not. For a call that rang while
the portal was not connected, the records decide instead, five seconds after the
first of them arrives.

### Row ids are not extension numbers

Everywhere the portal stores "where does this go" it stores a row id:
`dids.destination_id`, an IVR option's `dest_id`, a ring group's
`fallback_id`. The dialplan needs a dialable number. `destinationNumber()` in
`services/asterisk.js` is the single place that converts one to the other, and
every generated `Goto` goes through it.

### Checking it

`scripts/asterisk-doctor.mjs` asks the switch and compares its answers to the
database — files on disk versus what the portal would write, whether Asterisk
has loaded them, whether every provisioned device exists as an endpoint,
whether the AMI user holds each permission the portal uses, and whether call
records are arriving. Exits non-zero when something is broken.

### Tenancy on the switch

Each tenant gets its own dialplan context, `tenant-<id>`, and endpoints are
named `<tenant-slug>-<extension>` (e.g. `acme-1001`). The portal derives the
tenant from the accountcode on inbound AMI events, falling back to the
context, so **calls cannot leak between tenants even if two customers use the
same extension number** — 1001 exists in
every account and never collides.

---

## 3. Inbound calls from your carrier

A **shared** trunk lands its calls in a `from-pstn` context that hands off to
the tenant that owns the dialled DID. There are two ways to get one, and which
you want follows from §1 — whether Asterisk can reach the portal's database.

A **customer's own** trunk skips all of that. Every account created in the
portal gets its own carrier connection, created at the same time as the
account, and its endpoint carries `context=tenant-<id>` and
`accountcode=tenant-<id>` — a call arriving on it can only belong to that
customer, so there is nothing to work out. Where a shared trunk has to
identify the account from the number dialled, and a number missing from that
map reaches the wrong account or none at all.

The id of that connection is written onto the account itself, in **Telnyx
connection ID**, because that is the field the rest of the portal reads:
ordering a number attaches it to the account's connection, the nightly import
decides whose a number is by it, and closing an account tears that one down.
Leaving it empty made the first number ordered create a *second* connection —
the switch registered to one, the numbers attached to the other, and half the
calls arrived nowhere. Existing accounts are pointed at their trunk's
connection on the next restart; one that two accounts' trunks somehow share is
left alone and named in the log, because guessing there would put one
customer's inbound calls in the other's phone system.

Accounts created before this have none; provision one from the customer's own
screen (**Customers → the account → Provision**). It is idempotent, so
pressing it twice cannot split a customer across two connections. A cancelled
account's trunk is left out of the generated config entirely rather than
falling back to `from-pstn`, which would put a former customer's calls through
as the platform's own.

**On generated files**, fetch it like any other config:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "$PORTAL/api/system/config/from-pstn" > /etc/asterisk/extensions.d/from-pstn.conf
```

Every DID is written out explicitly, in each of the forms a carrier might
present it, routed to the account that owns it. Refetch when numbers move.

**On realtime**, the number can be resolved as the call arrives, so nothing
needs regenerating:

```ini
[from-pstn]
exten => _X.,1,NoOp(Inbound ${EXTEN})
 same => n,Set(TENANT=${ODBC_TENANT_FOR_DID(${EXTEN})})
 same => n,GotoIf($["${TENANT}" = ""]?nowhere)
 same => n,Goto(tenant-${TENANT},${EXTEN},1)
 same => n(nowhere),Playback(ss-noservice)
 same => n,Hangup()
```

The generated per-tenant dialplan (`/api/system/config/dialplan`) already
contains the matching `exten => +1216555xxxx` entries that route each number to
its extension, ring group, queue or IVR.

### What rings when a line is rung

Endpoints are named after **devices**, one per handset, app or softphone —
`[acme-k3j9x2]`, with whatever tail the username was minted with. An extension
is the line those devices share. Every route to a line — the extension itself,
a ring group, a paging group, a queue's sign-in key, click-to-call — resolves
the number to the devices that ring for it (active, and not held by a disabled
login) and dials those by name. A member with nothing to ring is named in the
plan (`NoOp(member 1003 has no handset to ring)`) rather than dialled.

That was not always so. Ring groups, paging, queue sign-in and click-to-call
used to dial `PJSIP/<slug>-<extension>`, an endpoint named after the extension,
which exists only where a device happened to be given that exact username —
the demo seed, and the test fixtures. On a real account a ring group rang
nobody and Asterisk logged CHANUNAVAIL for a name it had never heard of. If a
group is silent on an older deployment, that is what it was: pull, restart,
and the regenerated plan rings the devices.

**Every move rings with a tone.** Dial's `r` is on wherever a call moves from
one place to another: a line ringing its handsets, a ring group ringing its
members, a line forwarded off-switch over the trunk, a parked call rung back
to whoever parked it. A caller whose channel was already answered — by a menu,
an announcement, a recording notice, the parking lot's music — hears ringing
rather than silence until somebody picks up. On a channel not yet answered it
changes nothing audible. An ordinary outbound call passes the far end's own
early media; paging answers rather than rings; queues keep their own music
setting.

On an answered channel that ringing is a tone **the switch generates**, from
the zone in `indications.conf` — the caller's phone cannot ring for itself
once the call is up. With no zone loaded the core has nothing to play, plays
nothing, and logs nothing, because it is deliberately quiet about a channel
driver declining to ring an answered call. So a switch built without `make
samples`, or with `indications.conf` removed, has a correct dialplan and a
caller who presses 1 into silence — one warning in the boot log and nothing
after. The sync installs `deploy/asterisk/indications.conf` (the stock
sample, `country=us`) whenever the file is missing and has the switch read
it — `module reload indications` on Asterisk 21 and later, where the reader
is a core module, `module load res_indications.so` before that, where it was
a module that declined to load without the file; it never touches a file
that exists. `asterisk -rx "indication show"` must list zones and `[general]
country=` must name one of them; the doctor checks both under *Ringback
tones*. The generated plan was verified on a stock Asterisk:
an answered caller pressing a menu key into a ring group, an extension, or
straight into a group hears the 440/480 Hz cadence until the phone answers.

**A decline on any phone goes to the failover at once.** Dial treats a
refusal from one of several ringing phones as that one leg finished, and
rings the rest on; so Decline on a desk phone left the app beside it ringing,
and one member declining a group left the others ringing until the ring time
ran out. Now every leg a line or a group rings carries a hangup handler
(`declpre-<tenant>`, pushed by Dial's `b()` — through `qospre` on a line, in
`RGOPTS` on a group). When a leg ends with a refusal — **486 Busy Here or 600
(cause 17), 603 Decline (cause 21)** — the handler (`declined-<tenant>`)
redirects the caller with `ChannelRedirect` to the `declined` label after
that Dial, which hangs up every phone still ringing:

- a **line** with voicemail: its mailbox (`n(declined),VoiceMail(...,u)`),
  the same one an unanswered call reaches; without voicemail, the hang-up;
- a **ring group**: its fallback (`fallback-<id>,s`), whatever it is set to —
  a mailbox, an extension, or hang up — filed as outcome `declined`. With
  holding on, a decline is not held and retried: a refusal is an answer, not
  a busy line.

Anything else that ends a leg is not a decline and changes nothing: answered
elsewhere, no answer, 480 (a phone whose Do Not Disturb answers 480), a phone
offline, an app that never woke. The caller and the target travel as
`__DECLINE_CALLER` / `__DECLINE_GOTO`, set just before the Dial (two
underscores, so a leg dialled through a Local channel — an app beside a desk
phone — carries them too), and `SHARED(DECLINED)` on the caller makes the
first decline the only one; it is cleared before each such Dial, so a caller
moved on to another line can be declined there too. Queues are left alone: a
queue member declining puts the caller back in the queue for the next agent,
which is what a queue is for. Verified on Asterisk 20.6 with the generated
handlers: a 486 and a 603-cause decline each reached the failover in 2 s
while the other phone was still ringing (20 s ring time), an app declining
through its own leg likewise, two phones declining together redirected once,
and a call nobody declined rang out its full time as before.

---

## 4d. Opus

Check it before believing it: `sudo node scripts/opus-check.mjs`, or the `Opus`
line in `asterisk-doctor.mjs`.

**The setting is the order, not the presence.** PJSIP reads `allow=` as a
preference list and answers with the first entry both ends have. `ulaw,alaw,opus`
therefore means "opus only if the other end has nothing else" — which is never,
because every phone has G.711. Opus was on every endpoint here for a year and
was never once used.

- Opus is **first** on both legs, on a switch that can convert it (see below): `TRUNK_CODECS` (default `opus,ulaw,alaw`) on
  the carrier trunk, `DEVICE_CODECS` on a new handset, `MOBILE_CODECS` on an
  app install. G.711 stays last in every list, and that is not decoration — a
  list with one codec in it can fail to negotiate; a list ending in `ulaw`
  cannot.
- The carrier has to take it too. On Telnyx that is the codec set on the SIP
  connection — OPUS has to be enabled there, or the offer comes back G.711 and
  the switch obliges. The portal does not set it when it creates a connection;
  check it in the Telnyx portal.
- **Handsets already in service do not follow a changed column default**, so
  they are moved: on every start, a device still holding a codec list this
  project once shipped as *the* default is set to the current one, and a device
  holding anything else is left alone (the same rule as `supersedes` on the
  phone templates). `DEVICE_CODECS` is the escape hatch — set it to the old
  order and the move becomes a no-op.
- **Three things stay on G.711 by name**, and none of them is about quality:
  a **fax adapter** carries a modem signal; a **paging adapter** drives an
  amplifier, so the artefacts arrive at volume out of the ceiling; and the **AI
  receptionist** leg is transcoded at the provider's end anyway, where the extra
  conversion is latency in a conversation. They are written `ulaw,alaw` where
  they are created and the estate-wide move never touches that value.
- **Fax cannot ride opus, at all.** Opus models a voice and resynthesises it,
  which is precisely wrong for a modem: the tones arrive as something else and
  the two machines give up. There is no setting that fixes it — the fax has to
  leave the audio path, which is what T.38 does. Asterisk **rejects** a T.38
  re-INVITE unless the endpoint says `t38_udptl=yes`, so the trunk now carries
  it whenever the trunk offers opus (`TRUNK_T38`), and so does a fax ATA whose
  `fax_mode` is `t38` — which until now was a setting that did nothing, and
  worked only because the trunk was G.711 too. It needs the UDPTL range open
  (4000-4999/udp by default); a T.38 call through a firewall that drops UDPTL
  connects and transfers nothing.
- Outbound fax does not touch this: it goes through the Telnyx Programmable Fax
  API, not the switch.
- The **desk phones** are left to their own factory codec lists — no shipped
  template writes one, and which models can do opus varies by series and
  firmware. They will answer in G.711, which is what the last entry is for. The
  legs that gain from opus are the app and the WebRTC softphone.
- **The switch still has to be able to convert it, and cannot out of the box.**
  End-to-end opus means the switch is *holding* opus whenever it does anything
  with the audio itself: play a prompt, record, take a voicemail, mix a
  conference. Every one of those works in linear samples. Opus is a built-in
  *codec entry* — registered by the core in `main/codec_builtin.c` — but the
  *converter* is an external module in every release to date. `codecs/codecs.xml`
  in the Asterisk source marks `codec_opus` with `<support_level>external</support_level>`
  and points at a download; there is no opus transcoder in the tarball.
- Every obvious check says yes anyway. On a switch with no converter at all:
  `allow=opus` is accepted with nothing in the log, `core show codecs` lists
  opus, `module show like opus` finds `res_format_attr_opus.so` **loaded** (it
  ships in the tarball and negotiates the fmtp line — it converts nothing),
  and the SDP offers opus. Two legs that both speak opus even talk to each
  other, because passthrough needs no converter.
- The one answer that is about capability is **`core show translation`**. It
  prints a row and a column per format, and on a switch that cannot convert
  opus every cell in the opus row and the opus column is a dash — on the same
  machine whose `core show codecs` lists opus perfectly happily.
- **What it would cost: the call.** A phone that settles on opus and is
  connected to one speaking G.711 -- another phone, the carrier, 911 -- is cut
  off the moment the other end answers, because the switch cannot join the two.
  A carrier that picks opus on the trunk cuts off a G.711 phone the same way.
- **So opus is offered only once the switch has said it can convert it**
  (`server/src/lib/switch-codecs.js`). `sync-asterisk.mjs` asks on every run,
  before it writes anything, and keeps the answer. Until there is one, and while
  the answer is no, opus is left out of every phone's list and every trunk's,
  whatever `DEVICE_CODECS`, `MOBILE_CODECS`, `TRUNK_CODECS` or the device say; a
  browser phone is given G.722 in its place, which Asterisk converts by itself.
  Nothing stored changes, so opus is back a minute after the converter is
  loaded. The doctor's `Opus` line and Settings → Calls → Browser phone say when
  it is missing.
- Installing it, on a switch built from the source (which is what
  [deploy-centos10.md](deploy-centos10.md) §6 does):

  ```bash
  cd /usr/src/asterisk-22*
  sudo ./configure
  sudo make menuselect     # Codec Translators -> codec_opus ("external"), Save & Exit
  sudo make && sudo make install
  sudo asterisk -rx "module load codec_opus.so"
  ```

  menuselect fetches a build matched to the Asterisk version and the
  architecture, which is why this is not a URL to paste. Packaged Asterisks
  (Debian, Ubuntu) ship the same thing built from libopus as
  **`codec_opus_open_source.so`**; the two names are the same job and the
  checks here recognise either.
- `res_format_attr_opus.so` is worth having loaded regardless — without it the
  sample rate, FEC and bitrate ceiling in an opus offer are neither read nor
  sent — but it is not the converter, and it is what most "opus is installed"
  claims are actually about.

## 4b. DTMF

- Every endpoint carries `dtmf_mode=auto_info`, from `dtmfMode()`. Not the
  PJSIP default of `rfc4733`, and not only the app's endpoints, which is where
  it was set first: RFC 4733 puts the tone in the RTP stream, and
  react-native-webrtc has no `insertDTMF`, so the app sends SIP INFO instead.
- `auto_info` uses RFC 4733 with anything that negotiated `telephone-event` in
  the SDP — every desk phone — and SIP INFO with anything that did not. **It
  never sends both.**
- **Incoming SIP INFO is accepted whatever `dtmf_mode` says.**
  `res_pjsip_dtmf_info` checks the content type (`application/dtmf`,
  `application/dtmf-relay`, flash) and nothing else, then queues an
  `AST_FRAME_DTMF`. Nothing coordinates that with the RTP path — so a handset
  configured to send *RFC 2833 and SIP INFO together* has every digit
  delivered twice. A PIN of 4260 arrives as 44226600 and is refused, which is
  the very failure somebody enables both to fix.
- So the provisioning templates set the phones to **RFC 2833 alone**: Yealink
  `account.1.dtmf.type = 1` (not 3) with `dtmf_payload = 101`, Polycom
  `tone.dtmf.rfc2833Control="1"` and `tone.dtmf.viaRtp="1"` without
  `voIpProt.SIP.dtmfViaSignaling.rfc2976`. Where RFC 2833 cannot get through,
  the fix is to move the phone to INFO, not to add it.
- `DTMF_MODE` overrides, validated against the five values Asterisk accepts.
  An unrecognised `dtmf_mode` makes Asterisk reject the endpoint, so a typo
  there would take every handset on the platform out of service at the next
  reload; the portal refuses it with a warning instead.
- Asterisk logs a refused mailbox login at verbose 3 as
  `Incorrect password 'XXXX' for user 'YYYY' (context = tenant-N)` — the
  quickest way to tell "no digits arrived" from "the wrong digits arrived"
  from "the mailbox was never found".
- **Where a key stopped: `sudo node scripts/call-trace.mjs`.** It adds a log
  channel of its own (`logger add channel`, Asterisk 16+), has the SIP logger
  write to a file of its own (`pjsip set logger pcap`, so that no other log on
  the server gets the messages), turns on RTP debugging, waits while you make
  the call, turns all three off
  again (on Ctrl-C too), and reads the call back: each leg's SIP exchange with
  the codecs and `telephone-event` both sides offered, the keys each RTP stream
  or SIP INFO carried, the keys the switch read on each channel, what the
  dialplan did, and what is wrong with each leg (refused, answered but never
  ACKed, BYE never answered, no `telephone-event`). Strangers' registrations
  and INVITEs are counted, not shown. What it reads holds digest
  authentication, so it is deleted once read. The printed report has those
  headers removed, and more than three keys in a row are counted rather than
  shown, because they could be a PIN; it does have the numbers people called.
  The full exchange is kept in `/var/log/asterisk/call-trace-<time>.txt`,
  root-only. The same from the portal: [support.md](support.md#tracing-a-call).

## 4c. BLF keys

- Every active line with at least one active device gets a hint in its own
  account's context: `exten => 1001,hint,PJSIP/acme-1001&PJSIP/acme-1001-soft`.
  That is what a BLF key subscribes to. **There were none**, so a phone
  subscribing to 1001 was answered "no such extension" and every key on the
  platform stayed dark -- the same shape of failure as `parkinghints` being off.
- The hint names *every* device on the line. A person with a desk phone and a
  softphone is one line ringing in two places; watching only the first shows
  them free while they are talking on the second.
- A line with **no** device is deliberately given no hint. A hint naming
  nothing resolves and reports the line permanently idle, so every phone
  watching it would show that person free for ever -- worse than a dark key.
- Keys live in `phone_keys`, per device, one row per position — twenty
  positions, `PHONE_BUTTON_COUNT` to change it. Position **1 is reserved**:
  it is the phone's own registered line, and a key written over it takes the
  line away, after which the phone cannot place a call at all. The editor
  refuses it rather than letting somebody find out on a desk.
- A key stores a **pointer** (`target_type` + `target_id`), not a number.
  A key that had saved `600` goes on dialling 600 after somebody renumbers
  the group — which is a button that reaches whatever took that number next.
  The digits are derived at render time by `resolveKey()`.
- The kinds, and what each resolves to, are in `lib/key-kinds.js`:

  | Kind | Points at | Dials | Lights |
  |---|---|---|---|
  | `speed_dial` | user, mailbox, IVR, ring group, queue, page group, DID, or typed digits | that number | no |
  | `blf` | a user | their extension | yes, + pickup |
  | `remote_line` | a user | their extension | yes, no pickup |
  | `voicemail_watch` | a user | `*98<ext>` | MWI, **Yealink only** |
  | `hunt_toggle` | a ring group | `*47<grp>*<own ext>` | yes |
  | `queue_toggle` | a queue | `*48<queue>*<own ext>` | yes |
  | `pickup_user` | a user | `**<ext>` | no |
  | `pickup_group` | a pickup group | `*8<n>` | no |
  | `pickup_any_group` | — | `*8` | no |
  | `pickup_company` | — | `*88` | no |
  | `park` | — | the orbit's park extension (`70`) | no |
  | `park_slot` | a slot | the slot number | yes |
  | `access_code` | — | whatever was typed | no |
  | `call_record` | — | the account's on-demand record code | no |
  | `page_answer` | a page group | that group's number | no |
  | `night_mode` | — | `*28` | yes |

- **"Hunt group" is a ring group and "advanced hunt group" is a queue.** They
  are the same two things this platform has always had, under the names the
  handset vendors use.
- Sign-in keys resolve to the **per-person** form (`*47600*1001`) rather than
  the bare code. A lamp cannot be anonymous: the hint has to name one member,
  so the key a phone carries names the person that phone belongs to.
- Yealink: type **16** for anything with a lamp, **13** for anything without,
  **12** for a mailbox watch. Three types out of Yealink's thirty-odd because
  those are the ones verified against real handsets — a key written with the
  wrong number does not fail, it does something else quietly on somebody's
  desk. Park slots are **16 and not 10**: type 10 parks a call and never
  lights, so a wall of them cannot tell anybody a call is waiting.
  `.extension` on a BLF key carries the directed-pickup code (`**<ext>`),
  so pressing a flashing key answers the call at that desk instead of
  dialling the person back.
- Polycom: `attendant.resourceList.N`, `type="automata"` for a park slot and
  `"normal"` for a colleague. Anything with no lamp is left out — a VVX
  watches everything in that list, and a resource that publishes no state
  sits dark. **A mailbox watch is dropped entirely**: a VVX does not
  subscribe for message-waiting on a mailbox it does not own, and a key that
  silently watched the wrong thing is worse than one that is not there. The
  editor says so beside the kind rather than shipping a dead key.
- Poly Edge E: the same list with a slot as `"normal"`. A slot's extension is
  `ParkedCall`, which only collects, so a phone that blind-transfers a live call
  to it (`"automata"`, and a Fanvil `bb` key) gets the caller cut off.
- Grandstream: P-values per model (`server/src/data/grandstream-keys.js`), only
  for positions saved on the Keys screen (`devices.keys_saved`), and only once
  the model is known. BLF for anything watched, slots included.
- Key blocks are substituted **raw** (they are several lines of settings), so
  the escaping happens in `lib/phone-keys.js` instead: labels are escaped for
  the format they land in and values are reduced to the characters a phone can
  dial. A label with a quote in it must not be able to break the file.

## 4f. Feature codes

The codes a key sends, and the ones anybody can dial by hand. They are in one
place — `lib/feature-codes.js` — because a key that dials a code the dialplan
does not answer is not an error anywhere: the phone gets a fast busy and the
button reads as broken hardware. `test/key-kinds.test.js` checks every kind
against the generated dialplan for exactly that reason, and it has already
caught one (`*98<mailbox>` was dialled by mailbox-watch keys before anything
answered on it).

| Code | What it does |
|---|---|
| `*97` | Your own mailbox, from your own handset. PIN still asked for. |
| `*98` | Any mailbox — asks which, then the PIN. The prompt is yours, not app_voicemail's "Comedian Mail": record `custom/vm-welcome` under the switch's sounds directory (`/var/lib/asterisk/sounds/custom/vm-welcome.wav`, 8 kHz mono) and re-apply the configuration; without one, callers hear "please enter your extension, then press pound". All the ways in below end in one context, `[vm-login-<id>]`: the mailbox number is read there, `VMAuthenticate(<mailbox>@tenant-<id>,s)` asks for its PIN, and `VoiceMailMain` opens that mailbox with `s`, the one place `s` is allowed because the PIN was just asked for. Wrong PINs are counted there and too many lock the way in for a while: [outbound-ceiling.md](outbound-ceiling.md), *Voicemail PIN guessing*. |
| `*98<ext>` | That mailbox directly. **The PIN is still asked for**, and that is the whole of the access control. `VoiceMailMain`'s `s` option would skip it and turn every mailbox-watch key into a button that reads somebody else's messages. |
| `*` at a greeting | Not a code, and the one way in **from any phone, including an outside line**: `*98` without the handset. While any mailbox's greeting plays — a line's, a ring group's fallback, a menu's leave-a-message — and while a menu's greeting or a ring group's announcement plays, `*` plays the login prompt (see `*98`), asks for the mailbox and then the PIN; an option or replay key on `*` wins. Only the boxes of the account the caller rang exist there — `VMAuthenticate(<mailbox>@tenant-<id>,s)` names the voicemail context app_voicemail searches, and another account's 1001 is not in it. Ring the main number from a mobile, press `*`, give the sales group's mailbox and PIN, `0` then `3`: its announcement is re-recorded. |
| `**<ext>` | Answer the call ringing at that desk (`PickupChan`). |
| `*8` | Answer a call ringing in any pickup group you are in. |
| `*8<n>` | Answer a call ringing in pickup group *n*. |
| `*88` | Answer any call ringing on the account. Built from every endpoint the account owns — that is the tenancy boundary, and it cannot reach past it. |
| `*47<grp>` | Sign in or out of ring group *grp*; asks which extension. |
| `*47<grp>*<ext>` | Sign that extension in or out. Toggles `DB(hunt/<tenant>/<grp>/<ext>)`, which the group's dial step filters on, and sets a Custom device state so the key lights. |
| `*48<queue>*<ext>` | Log in to or out of a queue, via `PauseQueueMember(<slug>-<queue>,…,,logged-out)` on each of the line's devices. (These named the bare queue number until the queue fix, which named no queue.) |
| `*46` | Start or end a break in every queue the caller answers: pauses with reason `break`, and unpauses on the second press. |
| `*51<ext>` / `*52<ext>` / `*53<ext>` | Supervisor listen / whisper / barge on that extension's call. Only on accounts that have switched monitoring on, and only from a device of an account administrator or a supervisor (checked by `CHANNEL(endpoint)` in `spyauth-<tenant>`). `ChanSpy` on one exact channel found with `CHANNELS()`; options `qESb` plus `w` or `B`. |
| `*28` | Night mode on or off for the account, with a lamp. |
| `*72<number>` / `*73` | Forward every call to an outside number / stop. Only where the account has switched phone codes on (`tenants.star_codes_enabled`). Raises a `FeatureCode` UserEvent; the portal checks the number, writes `extensions.call_forward`, logs it, re-syncs, and writes `ok.<call id>`, `number.<call id>` (refused) or `no.<call id>` to `feature/<account>/result-<phone>` in the switch's database, which the call waits up to four seconds for before it says anything. |
| `*78` / `*79` | Do-not-disturb on / off, the same way (`extensions.dnd`). |
| `*411` | Dial by name. |
| record code | On-demand recording, per account (`recording_settings.on_demand_code`, default `*3`). |
| pause code | Pauses and resumes the recording, per account (`recording_settings.pause_code`, none by default). A call feature, `recpause<id>` in `features.conf`, given to the account's own phones by `RECPAUSE` on their endpoints. It runs `[recpause]`, which raises `RecordingKey` and waits two seconds for the portal's answer in `recpause/<call id>-<press>`. See [recording-pause.md](recording-pause.md). |
| press 1 to accept | Asked of an outside phone rung by find-me or ring-together, on lines with `extensions.forward_confirm`. The leg is dialled into `fwdask-<account>` rather than `fwdout-<account>`, and once it is picked up runs `fwdkey-<account>`, which raises `ForwardAsk` and waits a second for the portal's answer in `fwdask/<account>/<call id>` before it asks. No answer connects the call. |
| `*67` + number | The ordinary outside call with the caller's number hidden. Beside `CALLERID(pres)=prohib`, the carrier's leg gets `P-Asserted-Identity` and `Privacy: id` from `cidhide-<account>`, run by a `b()` that reaches `Dial` through `REC_TOUCH_OPT`. `*67911`, `*67933`, `*67988` and `*67711` jump to the number's own entry. See [outbound-ceiling.md](outbound-ceiling.md). |

## 4a. Call parking

- `res_parking.conf` is **generated**, by `renderParkingConf()`, and installed
  by `scripts/sync-asterisk.mjs`. One file for the whole switch — res_parking
  has no `#include` — and the lot names carry the tenant (`t<id>-park-<lot>`),
  so one account cannot collect another's parked call by dialling a slot
  number they happen to share.
- **The generated dialplan carries no park extension and no slot.** Loading
  `res_parking.conf` registers the park extension, every slot and a hint per
  slot into `context=tenant-<id>` itself. res_parking refuses to build a lot
  whose extensions another registrar already owns — anything from
  `extensions.conf` is owned by `pbx_config` — and it builds every lot in one
  pass which it abandons on the first refusal, *removing the lots it had
  already built*. One account's park extension in the dialplan therefore
  disables parking for every account on the switch, with a single log line at
  load time as the only trace.
- **A lot section takes no `type=`.** res_parking is not one of the
  sorcery-configured modules and has no `type` option at all. An option it
  does not have is not ignored: `aco` refuses the **whole file** and
  `res_parking.so` does not load, so there is then no parking anywhere on the
  switch — no lot, not even `default`; `parking show` stops being a command;
  the park extension and every slot go unregistered, so dialling `70` reaches
  nothing and the caller a phone has already put on hold to transfer is
  dropped; every park key on every desk goes dark at once.

  This shipped as `type=parking_lot` and was hard to see, because **a failed
  `module reload` leaves the lots already in memory running.** The switch went
  on parking calls normally until its next restart — hours or weeks after the
  change that broke it — at which point parking "suddenly" stopped with
  nothing having been touched. `park-orbit.test.js` now checks every option
  written against the set res_parking accepts, and the sync treats Asterisk's
  `reported a reload failure` as a failure rather than printing "reloaded".
- **A timed-out call does not go to an extension named after the lot.**
  `comeback_goto` tries three things in order: the *flattened parker device
  name* (`PJSIP_acme-1001`), then `s` in `comebackcontext`, then `s@default`.
  So each lot that does not return to origin gets a context of its own —
  `t<id>-park-<lot>-timeout` — holding one `s`. Pointed at the tenant context,
  as it first was, `s` there is the inbound entry point: a caller who held for
  the full parking time was then run through night mode and inbound routing as
  though they had just rung in, and the destination the customer chose was
  never reached.
- **`comebacktoorigin` is `no` on every lot, including the ones that go back
  to whoever parked the call.** With it on, Asterisk owns the return: it
  creates the flattened parker extension in the `park-dial` context at park
  time and dials that device for `comebackdialtime`. That extension is **one
  priority with no second** — verified on a live switch — so when the parker
  does not answer, the caller who has already held for the whole parking time
  is hung up on in silence. There is nowhere to put a fallback.

  Off, the call comes back to `t<id>-park-<lot>-timeout`, which does the same
  ring-back with `Dial(${PARKER},…,r)` and then has somewhere to send a caller
  nobody claimed. Same behaviour whenever the parker answers; the difference
  is only in the case Asterisk drops. res_parking sets `PARKER` (the dial
  string), `PARKER_FLAT`, `PARKING_SPACE` and `PARKEDLOT` on the channel for
  exactly this.
- Where that caller goes is `park_groups.no_answer_type` / `no_answer_id`, set
  per lot under *Routing → Park groups*. It defaults to the account's
  **operator** — wherever pressing 0 goes — and an account with no operator
  set gets a spoken goodbye and a clean hangup rather than silence.
- The same trap applies to **patterns**: res_parking tests the running
  dialplan the way a call is routed, so a pattern that would match a slot
  counts as something already answering. The only tenant-context pattern a
  short number can reach is `_011.`, and the portal refuses a park range
  starting `011` on the way in.
- `parkinghints=yes` is what makes a slot watchable. res_parking defaults it
  to **no**, and with it off there is no hint at all: a phone subscribing to
  71 is answered "no such extension", every park key on every desk stays dark,
  and parking otherwise works perfectly.
- The hint is a device state, `park:<slot>@tenant-<id>`, published by
  res_parking's own `Park` provider. Phones subscribe to the slot number in
  their endpoint's context, which is the account's — so the same slot number
  on two accounts resolves to two different lamps.
- There is no `parking reload`. The module is `res_parking.so`, and the sync
  issues `module reload res_parking.so` when the file changes. Dynamically
  registered extensions survive a `dialplan reload` — pbx_config's merge
  carries across anything another registrar owns — so the ordering in the sync
  is safe.
- `ParkedCalls` over AMI is how the portal shows occupancy. Its event spells
  the lot **`Parkinglot`**, with a small L, while the action that asks for it
  spells it `ParkingLot`.

## 4e. Is the conversation itself encrypted?

Run `sudo node scripts/asterisk-doctor.mjs` and read three lines: **Media
encryption** (the handsets), **Carrier media** (the other end of every outside
call), and **Media path** (whether the audio reaches this switch at all).

A call has more than one leg and each is answered separately:

| Leg | Encrypted by | Turned on where | Falls back? |
|---|---|---|---|
| Desk phone ↔ switch | TLS + SDES-SRTP | by itself for new phones once the switch has `transport-tls`; on the Devices page for the rest | no, unless `SRTP_REQUIRED=false` |
| App / WebRTC ↔ switch | WSS + DTLS-SRTP | automatic on `transport-wss` (`webrtc=yes`) | no — a WebRTC stack refuses a call without it |
| Switch ↔ carrier | TLS + SDES-SRTP | the trunk's transport, `transport-tls-carrier` | **no** — the call fails instead |
| Phone ↔ phone | n/a — `direct_media=no`, so there is no such leg | | |

- **The carrier leg was the gap.** Handsets got SDES and DTLS during the media
  hardening; the trunk stayed on UDP. So a platform with every phone on TLS had
  every PSTN conversation crossing the public internet in clear — which is most
  of the distance — while the report said "all devices encrypted", truthfully,
  about the half it was counting. A trunk on a TLS transport now renders
  `media_encryption=sdes` with **`media_encryption_optimistic=no`**: the
  opposite of the handset rule, because a carrier is one deliberately
  configured peer and a silent downgrade there is the thing this exists to
  prevent. The carrier side has to match — on Telnyx, TLS and Encrypted Media
  on the connection, port 5061.
- **SDES only on TLS, never on UDP.** SDES carries the media key inside the
  SDP, so on an unencrypted transport the key travels in clear beside the audio
  it protects. An endpoint on UDP is left alone rather than given theatre.
- **`direct_media=no` everywhere.** PJSIP's default is `yes` and nothing set
  it, so two handsets were re-INVITEd to send audio straight to each other.
  That was invisible because of an implementation detail worth knowing:
  `chan_pjsip_get_rtp_peer()` returns `FORBID` as soon as an endpoint has
  `media_encryption` set — so an encrypted phone never went direct and an
  unencrypted one always did. Media topology should not be a side effect of
  whether SRTP happens to be on.
- **There is no per-call proof of SDES**, and it is worth knowing why before
  anyone tries to build one. `${CHANNEL(rtp,secure)}` looks like the answer; it
  reads `AST_SRTP_CRYPTO_OFFER_OK`, and in `res_pjsip_sdp_rtp.c` that flag is
  set in `parse_dtls_attrib()` and nowhere else. It returns 1 for a WebRTC call
  and **0 for a perfectly good SDES one**, so a call log built on it would mark
  every TLS desk phone insecure. The policy is what can be verified, so the
  policy is what the doctor reports — and it reads it back from `pjsip show
  endpoint`, not from the file on disk, because the two differ until a reload.
- **What is still in the clear, by design**: fax on a G.711 trunk (T.38 fixes
  the codec problem, not the confidentiality one — UDPTL is unencrypted);
  recordings and voicemail **at rest** on the switch's disk, which are
  protected by file permissions and not by encryption; and anything past the
  carrier, which is the PSTN.

## 4h. Paging

A page group gives each member's handset its own call, and every call listens
to the person paging. There is no conference: a page is one-way, only the pager
speaks, and nothing needs mixing. The pager's leg starts one asynchronous
`Originate` per handset (`[page-call-<tenant>]`), skipping a handset that is
not registered, a busy one when the group says so, and the pager's own phone.
Each handset, once it answers, runs `ChanSpy` on the pager's channel
(`[page-listen-<tenant>]`, options `quEo`: that one channel by unique id, end
when it hangs up, only what the pager says, silently). Nothing a paged phone
sends reaches anybody, so there is no two-way mode. An
overhead paging adapter is not a group but an extension of kind `paging`, and
it is `Dial()`ed; both want the same thing from the far end, which is for it to
answer itself rather than ring.

Two headers say so, because handsets disagree about which one they read:
`Alert-Info: Ring Answer` (Yealink, Grandstream, Algo, CyberData) and
`Call-Info: <sip:broadworks.net>;answer-after=0` (Polycom, Cisco). Both are
sent. Where they are sent from is the part that is easy to get wrong three
separate ways, each of them silent:

- **They belong on the paged handset's leg, not on the caller's.** chan_pjsip's
  `PJSIP_HEADER(add,…)` applies to the channel it is set on, so setting it
  before the page adds headers to the leg of the person *doing* the paging,
  where no handset will ever see them. Both `Originate` and `Dial()` take a
  `b(context^exten^priority)` pre-dial handler that runs on each outgoing
  channel before its INVITE — that is where they go, in a generated
  `[page-headers-<tenant>]` context, which is rendered for every account
  whether or not it has a group, because a `Gosub` into a missing context fails
  at the moment somebody presses the key.
- **`SIPAddHeader` is not available.** It belongs to chan_sip, which was
  removed in Asterisk 21. On 21, 22 and later the page answers the caller and
  then stops on `No application 'SIPAddHeader'`: no handset is rung, and
  nothing in the log mentions paging.
- **A semicolon in a config file starts a comment.** `answer-after=0` sits
  after one, so unescaped it is dropped by the parser before Asterisk ever sees
  it; the line is written `<sip:broadworks.net>\;answer-after=0`. Asterisk
  warns once about a missing parenthesis and carries on, so the only symptom is
  Polycom and Cisco phones ringing instead of answering.

- **A page has two ends.** When the pager hangs up, every phone's `ChanSpy`
  ends with it (`E`), and a phone answering after that hangs up at once. When
  the phones hang up, each answered phone has joined `GROUP(page)` for the page
  and pushed a hangup handler (`[page-over-<tenant>]`), and the last one out
  soft-hangs the pager. A phone joins on answering, not on being dialled, so a
  phone that rings and never answers cannot hold a page open. The pager's side
  (`[page-wait-<tenant>]`) waits up to fifteen seconds for the first phone, plays
  the tone if the group has one, and plays the error tone if nobody answers.

  Pages used to be `Page()`, which bridges every answered phone into one
  ConfBridge with the pager. That needed `app_confbridge`, which declines to
  load without `confbridge.conf`, and it had only one end of its own. The sync
  still installs `deploy/asterisk/confbridge.conf` where there is none; paging
  groups no longer use it.

- **A phone that answers and sends nothing is a phone the switch cannot find.**
  Every endpoint is `rtp_symmetric=yes`, which learns the phone's real address
  from the first RTP packet it sends — a phone behind NAT offers its LAN
  address in SDP, and that is the only way the switch ever learns the public
  one. A paged phone in intercom mode with its microphone muted may send no
  packets at all (a Fanvil does not; a Yealink sends silence), so the page's
  audio goes to an address inside somebody's office and the phone hears
  nothing; and if the router's SIP mapping has closed since the last
  registration, the BYE that ends the page does not arrive either, so the
  phone stays in a page the pager has already left. The fix is on the phone
  — unmuted intercom, an RTP keep-alive and a SIP keep-alive, which the
  Fanvil template now sets — because nothing at the switch can learn a path
  from silence.

A phone still has to be configured to obey the header it reads — see *A page
comes out of the speaker* and the Fanvil bullet after it in
`docs/phone-provisioning.md`. `asterisk-doctor`
reports **Paging**: every paging number checked against the dialplan the switch
has actually loaded, whether the `Originate` and `ChanSpy` applications are
registered, plus the faults above. A paging number that is missing
from the loaded dialplan is refused with **484 Address Incomplete** rather than
404, because a short number is also the beginning of a ten-digit one and the
account's outbound pattern can still match it — so the handset shows "Address
Incomplete", which reads like a dialling fault and means the switch's dialplan
is older than the portal's.

## 4g. The AI receptionist on Telnyx

A receptionist a caller talks to instead of pressing through a menu. The
listening, thinking and talking happen at Telnyx; the switch owns the two
ends — handing the call over, and acting on where the agent sends it. With
`AI_PROVIDER=telnyx` and `TELNYX_API_KEY` set there is nothing to click in
the Telnyx console:

- **Saving a receptionist writes its assistant** (`POST /ai/assistants`, then
  `POST /ai/assistants/{id}` on every later save): name, instructions with the
  options list appended, greeting, voice (`Telnyx.KokoroTTS.af_heart` and the
  like), the time limit, and the tools — a `refer` tool whose targets are
  exactly the slugged option names as `sip:<slug>@<account domain>`, and
  `hangup`. `AI_MODEL` picks the model; the default is one Telnyx runs itself.
- **The assistant gets a SIP address.** Telnyx creates a telephony (TeXML)
  application with every assistant; the sync gives that application a SIP
  subdomain, `<account slug>-ai-<n>`, open to *this account's connections
  only*, and records `ai@<subdomain>.sip.telnyx.com` on the row. A subdomain
  open to anyone would be a free number the platform pays the minutes on. An
  assistant the customer made themselves (the *Agent id* field) is read for
  its address and never written; a customer may also type the address itself.
- **The switch dials the address through the trunk's identity.** One
  endpoint, `[ai-agent]` in `pjsip.d/trunks.conf`, carries the credentials of
  the trunk whose provider is `telnyx` (its username in From and Contact, which
  is how Telnyx tells a credential connection apart), routes through
  `sip.telnyx.com`, and is never on TLS — Telnyx does not take subdomain calls
  over it. It has **no identify section**: `sip.telnyx.com` is the trunk's,
  and a second claim on it would land every inbound carrier call in the
  agent's do-nothing context. The dial is
  `Dial(PJSIP/ai-agent/sip:ai@<subdomain>.sip.telnyx.com,<seconds>,b(ai-headers-<tenant>^s^1))`.
- **The agent hands the call back with a SIP REFER**, naming the option.
  Asterisk resolves the user part of the Refer-To in the channel's
  `TRANSFER_CONTEXT`, which the caller sets to the receptionist's own context
  before dialling and the agent leg inherits — so `sales` is found there and
  nowhere else, whatever the model was talked into. Without that variable a
  REFER is resolved in the agent endpoint's own context, which contains
  nothing. No `t` or `T` on the Dial: those are DTMF transfers, and neither
  party gets one.
- **An option's key works while the agent is talking.** The caller is in
  Dial's bridge then, where the dialplan cannot read a key — the key used to
  be `exten => 2,1,Goto(billing,1)`, which nothing ever dialled, and went to
  the agent instead. Each key is now a call feature in the generated
  `features.conf`: `ai<id>key2 => 2,self,ChannelRedirect(${CHANNEL},ai-<id>,billing,1)`
  under `[applicationmap]`, enabled for the caller alone with
  `Set(DYNAMIC_FEATURES=ai<id>key2#...)` before the Dial (one underscore, so
  a digit the agent sends never triggers it). Pressing it moves the caller to
  the option at once and ends the agent's leg; a key no option has goes on to
  the agent. The agent's instructions list the keys so it can offer them.
  Checked on Asterisk 20.6 with a stand-in agent: the caller's 2 and # each
  reached their option, the agent's own 2 moved nobody, and an unassigned 5
  reached the agent.
- **"Keep conversation history at Telnyx" off also turns off Telnyx's
  recording** (`telephony_settings.recording_settings.enabled: false`).
  Telnyx records assistants' calls by default and refuses to keep no history
  while it keeps a recording; the switch's own recording is unaffected.
- **The agent is told who is calling.** The pre-dial handler puts
  `X-Caller-Number`, `X-Caller-Name` and `X-Account-Name` on the INVITE; Telnyx
  maps `X-Foo-Bar` to the dynamic variable `{{foo_bar}}`, so a greeting may
  say "thanks for calling, {{caller_name}}".
- **The editor covers what Telnyx's own assistant editor does.** Sections in
  the same order: *Agent* (model from Telnyx's model list, instructions,
  greeting — spoken, written by the model itself, or wait for the caller —
  dynamic variables and a variables webhook), *Voice* (any of Telnyx's
  voices, chosen as in Telnyx's editor — provider, model, voice language, then
  the voice by name — speed, expressive mode, background sound, a sound while
  a tool runs), *Transcription* (speech-to-text model, language, smart formatting,
  key terms, end-of-turn tuning for Deepgram Flux, interruptions), *Tools*
  (the transfer options, hang up, send keypresses, skip turn, webhooks with
  headers and a JSON Schema for their body), *Call settings* (time limit,
  status, idle check-in and give-up, noise suppression), *Insights & privacy*
  (an insight group from Telnyx, whether Telnyx keeps the history), *When it
  can't help*, and *Test* — a typed conversation with the saved agent through
  `POST /ai/assistants/{id}/chat`. The settings are stored in Telnyx's own
  field names (`ai_receptionists.agent_settings`) and pushed on save.
- **The voices are Telnyx's whole list** (`GET /text-to-speech/voices`, every
  provider — some 4,800 voices), cached ten minutes and served grouped by
  provider and model from `GET /api/routing/ai-receptionists/telnyx/voices`.
  The pickers show names only; what is saved is the voice exactly as Telnyx
  writes it (`Minimax.speech-2.8-turbo.English_CalmWoman`). Left out:
  ElevenLabs (it needs the customer's own ElevenLabs key referenced on the
  assistant, which the allowlist refuses) and the speech-to-speech models'
  voices (OpenAI Live, PersonaPlex, Nemotron), which speak only with their own
  model. A voice not in the list — a clone, say — is kept and shown as such;
  with no carrier key the voice is typed, as before.
- **Some of Telnyx's settings are left out on purpose.** `transfer` and
  `invite` tools and `telephony_settings.fallback_destination` would have
  Telnyx place calls of its own — outside the receptionist's context, on the
  platform's bill. API key references, an external LLM, MCP servers,
  integrations, shared tools and knowledge-base retrieval name things that
  belong to the platform's Telnyx account. The API refuses all of them
  (`AGENT_SETTINGS` in `server/src/services/ai-receptionist.js`), and a value
  stored before a rule existed is dropped at push time rather than sent.
- **Creating one starts from a template.** *New AI receptionist* asks first
  how it is written — **Single prompt** (Telnyx's "Classic") or
  **Conversation workflow** — then shows the templates of that kind, browsed
  by use case. Continue fills the form from the template and says what to do
  before callers reach it; the first save creates the agent at Telnyx. On an
  existing receptionist, *Start again from a template…* saves and pushes the
  chosen template at once, after saying what it replaces (name, numbers,
  transfer options and fallbacks stay).
- **The templates are our own**, sixteen of them, in
  `server/src/data/receptionist-templates.js`. Each says that it is an
  automated assistant, sends an emergency to 911, offers a person, and gives
  no price, medical or legal advice; the tests hold a new one to the same.
  They are starting copies: changing the file changes no receptionist that
  exists. After reading one through again, put the month in its `reviewed`;
  `npm run doctor` mentions any left for 18 months. A message a caller leaves
  with the agent stays with the conversation at Telnyx and is sent to nobody,
  so give the receptionist a voicemail box under *When it can't help*.
  After ours come any assistants on the
  platform's Telnyx account a login may start from, under *Your Telnyx
  account*: never one that already answers for a receptionist; the operator
  sees the rest, resellers and customers only those tagged `template`.
- **Conversation workflows.** Stored as Telnyx's `conversation_flow` and
  pushed only in workflow mode; the editor lists the steps — prompt steps
  (instructions added to or replacing the main ones, optionally their own
  model, voice and language) and scripted messages spoken word for word — and
  under each, where the conversation goes next: when the caller's intent
  matches, when a variable comparison holds, or, after a scripted message,
  otherwise (exactly one, as Telnyx requires). Telnyx's tool steps, per-step
  tool lists and LLM keys, and hand-offs to other assistants are refused —
  they reach shared tools and assistants on the platform's account, another
  customer's included. Every prompt step keeps the transfer options (a step
  that replaces the main instructions gets the options briefing added), the
  agent is told that moving between steps is not a transfer — Telnyx warns
  that wording which discourages tool calls stops transitions — and
  switching back to a single prompt clears the workflow at Telnyx
  (`conversation_flow: null`), or the row says it could not.
- **Its minutes are measured on its own leg.** `[ai-done-<account>]` runs when
  the agent's leg ends and tells the portal when it was answered and when it
  ended, once as an event (`AiLeg`) and once as a note in the switch's own
  database (`database show ai-leg`), which is read when the portal comes back
  and then deleted. Both carry the agent's channel, so that a caller somebody
  else puts through, whose record is of another call, is not charged beside
  it. The call's own record is used only for a switch still on a
  dialplan from before this, and never for a call the agent did not answer.
- **What can go wrong is on the row.** The *Agent* column shows synced, yours,
  push failed or not pushed, with Telnyx's words on hover; *Push agent*
  retries. A receptionist with no address sends callers to its fallback and
  the generated file says why. `sudo node scripts/asterisk-doctor.mjs` lists
  receptionists without an address and checks the endpoint under *AI
  receptionists*.

Vapi, Retell and a SIP agent of your own keep the older shape: the agent is
made in their console, the endpoint's contact is their host, and the
receptionist's agent id is the user part of the dial.

## 4. Recording and voicemail

- `call_recording` on an extension (`off | inbound | outbound | all`) is
  rendered into the endpoint as a `set_var`, and the dialplan applies
  `MixMonitor` accordingly.
- Voicemail boxes live per tenant: `VoiceMail(<ext>@tenant-<id>)`, so mailbox
  numbers are also isolated per account. Two customers can both have a
  mailbox 1001 — the context is what keeps them apart, which is why the
  dialplan always names one.
- **A voicemail PIN lives in one place: the mailbox row.** `voicemail.conf` is
  rendered from it and `secret.conf` in the spool is written from it, and
  every route that changes one goes through `setMailboxPin()`, which does all
  four things that have to happen together — refuse the guessable PINs, store
  it encrypted, stamp `pin_changed_at`, and write the spool file now rather
  than at the next sync.
- `extensions.voicemail_pin` is a **seed**, read once when a mailbox is created
  for that line and by nothing afterwards. It used to be separately writable,
  and the profile page wrote it and read the mailbox back — so a PIN set there
  saved cleanly, displayed as the mailbox's different number, and never
  reached the phone. It is now a mirror, written alongside the mailbox, and
  `migrate()` copies the mailbox's PIN onto any line that disagrees.
- `passwordlocation=spooldir` is why the spool write matters: app_voicemail
  reads `secret.conf` beside the mailbox and treats the PIN in
  `voicemail.conf` as a fallback for when that file does not exist. From the
  first time anybody uses the retrieval menu, the conf file's copy is never
  consulted again.
- **Writing `secret.conf` is not enough on its own.** app_voicemail reads it
  exactly once, in `append_mailbox()` while it is loading `voicemail.conf`,
  and keeps the PIN in memory from then on — every login is compared against
  that copy. So a file written perfectly, owned correctly and readable by
  Asterisk still changes nothing until `module reload app_voicemail.so`. The
  portal issues that itself after a PIN change (`applyMailboxPin`), and the
  sync issues it whenever it pushed a PIN or the conf changed. A PIN changed
  from a *handset* needs none of this, because app_voicemail writes the file
  and updates its own copy — which is exactly why the missing reload went
  unnoticed.
- The portal must be able to **write** the voicemail tree — greetings and
  `secret.conf` both live there — and so must the sync, which pushes every
  PIN set in the portal on each run. On a systemd deployment that means
  `ReadWritePaths=/var/spool/asterisk/voicemail` on *both* units
  (`install-sync.sh` writes the sync's), and in the filesystem it means group
  membership; `EROFS` is the first, `EACCES` the second, and the message
  names which — and which unit was refused. `sudo node
  scripts/voicemail-pin.mjs` follows one PIN through all four stages and
  prints what each holds.
- `reconcilePins()` settles the two sides when they differ, newest change
  winning — a PIN changed from a handset beats an older portal one, and a PIN
  changed in the portal beats an older handset one. `pin_changed_at` is its
  own column so that editing a mailbox name cannot outrank a real change.
- **`*` at a greeting is the dialplan's doing, not app_voicemail's.** The
  application listens for `*` only when an `a` extension exists in the
  mailbox's `exitcontext`, and then jumps to it — nothing built in logs
  anybody in. No `a` was generated, on the belief that `*` reached the login
  by itself, so `*` was silently ignored at every greeting on the platform.
  `[vm-operator-<id>]` — already every mailbox's `exitcontext` — now has one:
  the login prompt, `VMAuthenticate(@tenant-<id>,s)`, which asks for the
  mailbox and then the PIN, and `VoiceMailMain` on the mailbox it verified.
  Asked rather than taken from the greeting that was playing, because the
  person ringing the main number to re-record the sales group's announcement
  is at the menu's greeting, not the group's. Verified on a real switch with
  two accounts loaded: `*` at tenant 4's greeting asks "mailbox?", 1002 and
  its PIN log in, and 9001 — which exists only on tenant 5 — is refused as
  no such mailbox.
- `voicemail.conf` is **generated**, by `renderVoicemailConf()`, and installed
  by `scripts/sync-asterisk.mjs`. There is no realtime `voicemail` family:
  PINs are encrypted at rest, so an ODBC lookup handed app_voicemail
  `enc:v1:…` as the password. `extconfig.conf` must not map it.
- `mailboxes=<box>@tenant-<id>` goes on the PJSIP endpoint and the AOR, which
  is what lights the message-waiting lamp. The endpoint is the solicited half
  (a handset that SUBSCRIBEs — the shipped Yealink template does),
  the AOR the unsolicited half.
- The **email field in `voicemail.conf` is deliberately empty.** The portal
  sends the notification itself, from its own mailer, with a delivery status
  and a retry. Filling in both is how a customer gets two emails per message.
  app_voicemail's own notification is fire-and-forget — handed to a local MTA
  and forgotten — so "did they get told" would have no answer anywhere.
- The portal walks the spool every `VOICEMAIL_SWEEP_SECONDS` (default 60) and
  emails what it finds. That sweep is the only thing that notices a message
  has arrived at all; before it existed, the spool was read only when somebody
  pressed *Sync* on the voicemail page.
- A message older than `VOICEMAIL_NOTIFY_WITHIN_HOURS` (default 24) when it is
  first seen is indexed, listed and playable, and **nobody is emailed**. The
  portal can meet a spool with a year of history in it, and treating "new to
  us" as "new" would mail all of it at once.
- `delete_after_email` is applied by the portal, not by `delete=yes` in
  `voicemail.conf` — app_voicemail's flag fires when *it* sends the
  notification, which it is not doing. Only after a real send; the `file` mail
  driver writing to a directory is not grounds for destroying the only copy.

### Greetings

Recorded from the portal and written straight into the spool, under the names
app_voicemail reads:

| Portal | File | When it plays |
|---|---|---|
| Greeting | `<mailbox>/unavail.wav` | Every caller. The dialplan always uses `VoiceMail(…,u)`. |
| Temporary greeting | `<mailbox>/temp.wav` | Overrides the above entirely while it exists. |

`busy.wav` is deliberately not offered — nothing in the generated dialplan
calls `VoiceMail()` with `b`, so it would be a recording no caller could reach.

Everything is converted to **16-bit mono PCM at 8000 Hz** on the way in, which
is the only thing `format_wav` reads. Hand Asterisk the 44.1 kHz stereo file a
laptop produces and it does not complain — it plays at the wrong speed, or
plays nothing.

**Conversion happens in the browser**, using the decoders it already ships for
every format it can play: WAV, MP3, M4A, MP4, AAC, OGG, FLAC. So an MP3
greeting works on a switch with nothing installed on it, and the file that
reaches the server is the same one the portal's recorder produces.

Stereo is mixed down by the channels that **carry signal**, not by the channel
count. Dividing by the count is the textbook mixdown and it is wrong in a
common way: a voice recorded onto one channel only — what a great many USB
microphones and phone apps produce — is averaged with a channel of silence and
arrives at half amplitude. Taking channel 0 instead is worse: a voice on the
right comes out silent. A genuine stereo recording still averages, so it
cannot clip.

The result is then **levelled to −3 dBFS**, with DC offset removed first and
the boost capped at about +24 dB so a muted microphone is not amplified into a
roar of hiss. Greetings otherwise arrive twenty-odd dB apart depending on how
somebody recorded them, and over a telephone codec at 8 kHz the quiet ones are
genuinely hard to make out. The recorder gets the same treatment — browser
microphone levels vary just as much.

The server keeps two fallbacks for what does not come through the page. A PCM
WAV of any rate, depth or channel count is converted in process; anything else
goes to `ffmpeg` if it is installed. `ffmpeg` is therefore optional and only
matters to an API client posting a compressed file directly.

Clearing a greeting deletes the file as well as the column. app_voicemail reads
the directory, so a cleared column with `temp.wav` still on disk means the
holiday greeting plays to every caller while the portal shows it as off. A
temporary greeting with an end date comes down on the sweep.

### The retrieval menu

Configured on, and the defaults are not app_voicemail's:

| | |
|---|---|
| `sendvoicemail=yes` | Forward a message to a colleague, or leave one for them. |
| `review=yes` | The caller hears their message back before leaving it. |
| `operator=yes` | Press 0 for a person. |
| `callback=vm-callback-<id>` | Ring the caller back — **internal extensions only**. |
| `exitcontext=vm-operator-<id>` | Where 0 is looked up, per account. |

Two of those are load-bearing in ways that are not obvious.

`callback` names a generated context listing this account's extensions one by
one. The obvious choice — `tenant-<id>` — carries the outbound patterns, so a
callback would place a real PSTN call billed to the customer, on the authority
of a four-digit PIN, from a mailbox reachable from any phone in the world.
Voicemail PINs are the classic toll-fraud way in.

`exitcontext` is named rather than left to the default because `VoiceMail()` is
generated in seven places. By default app_voicemail looks for `o` in whichever
context the caller arrived from, so 0 would work from a line's own mailbox and
do nothing from a ring group's fallback, an IVR, or a DID dropping into a
general box. The operator destination itself is one setting per account
(`tenants.operator_type` / `operator_id`, the same shape as a DID destination).

### Dial by name

`*411`, and `exten => directory` so an IVR can point at it. `Directory()` reads
the same mailbox contexts app_voicemail does, so the list cannot drift from the
phone system. Flags `fe`: match on first names too (a caller told "Dana in
accounts" has no surname to spell), and read the extension out so people learn
a number rather than needing the directory every time.

### Voicemail by text

`SMS_PROVIDER` (`simulated` | `telnyx` | `off`) with `sms_notify` per mailbox.
Who rang and how long, plus the first line of the transcript if it fits in one
160-character segment — never the recording.

The sending number is the part that fails silently. A US long code that has not
been registered for messaging **accepts the send and delivers nothing**, so the
number comes from `dids.sms_enabled` (which is not the same as owning it),
falling back to `SMS_FROM_NUMBER` and then to the messaging profile's pool. A
notification older than `VOICEMAIL_SMS_STALE_MINUTES` is dropped rather than
sent: unlike an email, a text that arrives an hour late is worse than none.

Every send now goes through one outbox and carries a delivery receipt from the
carrier, so "accepted" and "arrived" are separate facts rather than one
optimistic one. Second-factor codes go the same way. See
[docs/sms.md](sms.md).

### Transcription

Asterisk is not involved. The portal reads the WAV out of the spool and posts
it to a transcription service, so this works the same whoever wrote the file.

`TRANSCRIPTION_PROVIDER` takes `simulated` (the default — invented text, for
the demo), `off`, one of the presets `telnyx` / `openai` / `groq`, or `custom`
with a `TRANSCRIPTION_URL`. There is one driver rather than one per vendor
because every one of them — and whisper.cpp's own server, and LocalAI — speaks
the same OpenAI-shaped `POST /audio/transcriptions`. Pointing the portal at
something on the same host is three settings, which is the answer for anybody
who does not want customer voicemail leaving the building.

The text is encrypted in the database, and some models understand English only:
see [recording-transcripts.md](recording-transcripts.md).

The notification email waits up to `VOICEMAIL_TRANSCRIPT_HOLD_MINUTES` for the
text, because a transcript is most of what makes that email worth reading —
but only that long, so a service that is down cannot sit on somebody's
voicemail. Messages older than the notify window when first seen are never
transcribed: switching this on should not bill for reading out the back
catalogue.
- `VOICEMAIL_DIR` must be the directory Asterisk writes into —
  `<astspooldir>/voicemail`. If it is not, voicemail works perfectly on the
  handset and the portal's inbox is empty forever. `asterisk-doctor` compares
  the two.
- A PIN changed from the retrieval menu lands in `secret.conf` beside the
  mailbox (`passwordlocation=spooldir`), so regenerating the file cannot
  revert it; the sync reads those back so the portal agrees.

---

## 5. Softphones over WebRTC

A desk phone and the mobile app reach this switch by different roads, and the
app's is the one that has to be built deliberately.

A SIP client in a browser or a React Native app has exactly one transport
available to it: SIP inside a secure WebSocket. It cannot open a TLS socket to
5061, so the transport handsets use is not merely inconvenient for it — it is
unreachable. And a WebSocket begins life as an HTTP request, which is why this
takes two files rather than one.

**On the switch**

1. `deploy/asterisk/http.conf` → `/etc/asterisk/http.conf`. This is the
   listener: TLS on 8089, using the same certificate the TLS transport uses.
   Asterisk must be able to read both files, and a self-signed certificate does
   not work — the app is an ordinary TLS client and will refuse it.
2. `[transport-wss]` in `pjsip-transports.conf` (already there). It has no bind
   address of its own; the socket is http.conf's.

Check both are live before blaming anything else:

```
asterisk -rx 'http show status'          ; expect a TLS listener on 8089
asterisk -rx 'pjsip show transports'     ; expect transport-wss
```

**On the portal**

Give the person a device of kind `mobile` on `transport-wss`. The endpoint
generator emits `webrtc=yes` for that transport, which is Asterisk's shorthand
for the whole set WebRTC requires — AVPF, DTLS-SRTP rather than SDES, ICE, and
rtcp-mux. Setting those individually is a well-known way to get it subtly
wrong: miss `rtcp_mux` and calls set up carrying no audio, miss `ice_support`
and they fail only for clients behind NAT, which is every mobile.

The app then signs in at `POST /api/auth/app/login` and fetches
`GET /api/app/sip-credentials`, which returns the SIP username, the decrypted
password, `wss://<registrar>:8089/ws` and the ICE servers. That endpoint is the
app's equivalent of the provisioning file a desk phone fetches by MAC address.

**TURN is not optional**

`STUN_URL`, and then `TURN_URL` with `TURN_SECRET`
([how to set one up](browser-phone.md#a-media-relay)). STUN alone
does not traverse carrier-grade NAT, which is what every mobile network puts a
handset behind, so without a relay a real share of calls connect and then carry
no audio in one or both directions. It reads as a codec fault or a firewall
problem and is neither.

Test on cellular, not on the office wifi. Wifi hides exactly this.

**Ports**

| Transport | Port | Set by |
|---|---|---|
| Desk phones (TLS) | 5061 | `SIP_PORT_TLS` |
| Carrier (UDP) | 5060 | `SIP_PORT_UDP` |
| App (WSS) | 8089 | `SIP_PORT_WSS`, and http.conf's `tlsbindaddr` |

The path is `/ws` and is not configurable — it is res_http_websocket's, and a
client pointed anywhere else gets a 404 from the HTTP server rather than a SIP
error.

---

## 6. Checklist for going live

- [ ] `JWT_SECRET` set to a real random value, `DEMO_MODE=false`
- [ ] AMI user restricted to localhost, with a strong secret
- [ ] TLS terminated in front of the portal; `SIP_ROOT_DOMAIN` set
- [ ] SIP secrets encrypted at rest (they are plaintext today so the portal can
      display them for provisioning)
- [ ] Postgres instead of SQLite if you're past a few hundred tenants
- [ ] `max_channels` per tenant enforced on the switch as well as in the portal
- [ ] Wholesale rates reviewed — the seeded ones are illustrative, not real
      carrier pricing. There is one deck and every account is costed from it;
      with no rates in it every call is recorded at $0.00 and nothing errors
- [ ] A billing state on every account — it decides the tax added to the
      wholesale rate. An account with none is costed at bare wholesale, which
      is understated and looks exactly like a correct number.
      `sudo node scripts/billing-states.mjs` sets them all in one pass
      (as root, or the flags and `DB_PATH` never reach it)
- [ ] `npm run doctor` green on the target host — in particular that
      `better-sqlite3` loads on the Node the service actually runs under
- [ ] If you issue the mobile app: `http.conf` installed, `http show status`
      showing 8089, and a TURN server reachable from a cellular connection —
      not merely from the office network, which hides the failure this catches
