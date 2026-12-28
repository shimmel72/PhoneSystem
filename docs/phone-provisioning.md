# Auto-provisioning phones

A desk phone that supports provisioning boots, asks a server for a file named
after its own MAC address, and configures itself from what comes back. Nobody
types a SIP password into a handset, and replacing a broken phone is a matter
of entering the new MAC.

Every vendor implements the same idea differently, and the differences are
only two: **what the file is called**, and **what the syntax inside it is**.
So the portal stores one *phone model* per make and model — a file name pattern
and a template — and rendering a file for a handset is substitution.

**Phone provisioning** is in the sidebar: under *Phone system* when you are
inside a customer, and under *Customers* when you are in your own console. Same
screen; the per-phone half only appears when there is a customer to show it for.

---

## The short version

1. **Phone provisioning → Add a phone model**, or use one of the templates
   that ship with the platform (Yealink T4x/T5x, Yealink T8x, Yealink T58W,
   Yealink DECT bases, Yealink conference phones, Fanvil X/XU and older
   X-S/X-G, Grandstream GRP26xx/GXP21xx, Polycom VVX, Poly Edge E, Snom
   D7xx/D8xx, and Cisco 6800/7800/8800 on multiplatform firmware). The Yealink
   T8x and Poly Edge E ones were written from the makers' published lists and
   have not been tried on a real phone. The Snom and Cisco templates
   are new: they set the line, transport, encrypted audio on TLS, voicemail
   number, time server and the phone's own admin password, and nothing else.
   Test one phone of each before provisioning a fleet; each template's notes
   say where on the phone to enter the provisioning address. A new install,
   or an upgrade, gets them added automatically; one you deleted is not put
   back.
2. Under **Devices → Add device**, pick the **Make** and **Model**. Both
   dropdowns are built from the templates this account can use, so choosing a
   model *is* choosing the template — there is no separate picker. Add the
   **MAC address** (and the serial, where the vendor's cloud wants both).

   **Other** on either dropdown is for a phone the portal has no template for.
   It keeps the make and model as free text and leaves the handset without a
   template, which means its SIP details have to be typed into the phone — and
   that is the one case where the SIP username appears on the device list.

   There is no name field. A device is named after its make, because the row
   already carries who holds it and what line it rings, which is what actually
   tells two of them apart. A name typed before this change is left alone.
3. **Turn it on** under *Provisioning URL*. Copy the address.
4. Put that address in the phone — by hand once, by DHCP option 66, or through
   the vendor's redirection service. Where the setting lives is on each model's
   notes: Yealink calls it *Auto Provision → Server URL*, Fanvil
   *Auto Provision → Server Address*, Grandstream *Config Server Path*,
   Polycom *Provisioning Server*.
5. Plug the phone in. It fetches and configures itself — an account with a
   provisioning URL serves its phones whenever they ask.

If you would rather serve the files from your own web server, **Download all**
still gives you a `.tar` with one file per phone. Everything below about how to
serve them safely applies to that too.

The tab tells you which phones are ready and what each of the rest is waiting
for. That is the number worth watching: a handset with no MAC or no template
looks completely normal on the device list.

---

## About "push the config to the phone"

You cannot. It is worth being exact about this, because every product in this
space is sold with language that suggests otherwise.

A MAC address is not something anything can connect *to* — it is a name for a
network card on one segment of one network, and the portal has no route to it.
Even on the same LAN, a desk phone runs no service that accepts a configuration
being handed to it. **Provisioning is always a fetch.** The phone boots, asks
for a file named after its own MAC, and configures itself from the answer.

What differs between the approaches is only *how the phone learns which URL to
ask*, and all four end at the same endpoint:

| | Zero touch? | Needs |
|---|---|---|
| **Type the URL into the phone** | no — one visit per handset | nothing |
| **DHCP option 66** | on that LAN | control of the DHCP server |
| **Vendor redirection** (Yealink RPS, Fanvil FDPS, Polycom ZTP, Grandstream GDMS, Snom SRAPS) | anywhere in the world | an account with the vendor, MACs registered with them |
| **SIP NOTIFY `check-sync`** | for a phone already provisioned | the phone registered, and already holding the URL |

**Recommendation.** If the phones are at customer sites whose networks you do
not control — the ordinary case for a hosted provider — **vendor redirection is
the only option that fits**, because it is the only one that needs neither the
phone in your hand nor access to the network it will live on. DHCP option 66 is
excellent where you *do* control the network (your own office, a site you
install), but it is off the table when someone else runs the LAN.

**Yealink, Fanvil, Poly and Grandstream redirection are wired into the portal**
(see the next four sections). For the others you register the MAC in the vendor's own console
by hand, pointing it at this account's provisioning URL.

**Re-read** in the portal is the fourth row. For a phone that is registered and
already provisioned, it sends a SIP NOTIFY telling the handset to check for
changes, which makes it fetch again within seconds. That is as close to pushing
as anything gets — and note what it is not: the NOTIFY carries no settings, so
it does nothing for a phone that has never been provisioned. Most phones only
reboot if something actually changed, and one with check-sync switched off
answers "OK" and ignores it, which looks identical from this end. The portal
reports what it sent, not what the phone did.

**Save & restart phone** is on the **Keys** dialog, and it is the stronger
version of the same thing for the change that most often needs it. A key layout
is not visible until the handset has read its file *and restarted* — the keys
beside the screen are drawn at boot — so saving alone leaves the portal and the
phone disagreeing with nothing on either screen saying so. The button saves the
layout first and only then sends the phone away, because a restart pressed
beside unsaved edits reboots the handset onto the configuration it already had,
which reads as the change having failed. If the phone cannot be reached the
layout is still saved and the toast says so in red, rather than losing somebody's
work because a handset was unplugged.

What goes on the wire depends on the make, because plain `check-sync` leaves the
*restart* to a setting on the phone:

| | Event sent | What the portal promises |
|---|---|---|
| Yealink, Fanvil, Snom | `check-sync;reboot=true` | It restarts. These document the parameter as "restart regardless of that setting" |
| Polycom, Grandstream, anything else | `check-sync` | It fetches. Whether it restarts is that phone's own setting, and the message says so |

A make that does not document the parameter is **not sent a guess**. A phone
reaching an `Event` header it does not understand answers 200 and does nothing,
which from this end is identical to success — so an invented parameter turns a
button that half works into one that appears to work and never does.

The restart also opens the provisioning window for **thirty** minutes rather
than the ten a re-read gets. A restart is slower than a re-read by everything a
phone does on the way up — POST, network, DHCP, and on a T58W an Android boot
behind that — and a window sized for a device that answers in seconds shuts
before the phone gets back, leaving it holding exactly the configuration the
restart was meant to replace.

> **Re-read and Save & restart phone need one Asterisk module:
> `res_pjsip_notify.so`.** It is the only thing on this platform that a single
> feature depends on and nothing else does, so a switch can be entirely healthy
> — registering phones, carrying calls, answering every other AMI action the
> portal makes — and still not have it.
>
> **The portal now loads it for you.** The first time one of those buttons hits
> the missing action, it loads the module on the same AMI connection it already
> uses for `module reload` at every config sync, and retries the NOTIFY once.
> It tries once per press and only for this failure, so a switch that refuses
> is not asked in a loop and a phone that is merely unregistered never has its
> switch altered.
>
> Two AMI actions are tried, in this order, because they need **different
> privileges** and the `manager.conf` this platform ships grants only one:
>
> | Action | Privilege | Shipped `write = system,call,originate` |
> |---|---|---|
> | `ModuleLoad` | `system` | granted |
> | `Command: module load …` | `command` | **not** granted |
>
> The first version of this used only `Command` — the line the error message
> tells a human to type — and was therefore refused on every standard install,
> for a reason nothing reported. When both are refused you now get **what the
> switch actually said**, naming the action and the permission it wanted, so
> "not installed" and "not permitted" stop looking identical.
>
> **That load is live only.** Asterisk reads `modules.conf` at start, so unless
> you add the line the button quietly stops working again at the next restart,
> on a switch you now believe is fixed. The toast says so when it happens, and
> `asterisk-doctor` warns until the line is there. Do it once:
>
> ```
> sudo asterisk -rx "module load res_pjsip_notify.so"    # if you want it now
> ```
>
> and add `load => res_pjsip_notify.so` to `modules.conf` if `autoload=no`, so
> it survives a restart. **Nothing else needs it** — phones still fetch their
> files normally, they just cannot be told to go and re-read one.

---

## Zero-touch with Yealink (phones you never touch)

This is the path for a hosted provider: a phone shipped in a box to a customer
on the other side of the country, plugged into a network you have no access to,
that configures itself when it powers on.

It works because every Yealink phone, in its firmware, phones home to Yealink's
**RPS** (Redirection and Provisioning Service) on first boot. RPS looks up the
MAC and answers with one line — the URL to fetch its real configuration from.
Register the MAC there ahead of time, pointing it at this portal, and the phone
finds its way here on its own.

### One-time setup

1. Open a **Yealink Device Management / RPS** account (the reseller account you
   register your own stock under), and in it create an **API key** — an access
   key ID and secret.
2. In the portal, **Phone provisioning → Yealink zero-touch (RPS)**, paste the
   key ID and secret. Leave the base URL blank unless your Yealink account is
   in a non-global region.
3. Press **Test connection.** This makes one real call to Yealink and shows you
   what it said. Do not skip it — a key issued for the wrong region is refused
   in exactly the same way as a wrong key, and this is where you find that out,
   rather than at a customer site with a dead phone.

**If the base URL is the thing that is wrong,** the message will say the host
could not be reached rather than anything about your key. The default is
`https://dm.yealink.com`, which is what Yealink's own reference client and
Postman collection use; `https://api-dm.yealink.com:8443` appears in some of
their documents and answers for some accounts, and there are regional clouds
besides — so there is more than one right answer. Rather than guess:

```
sudo node scripts/yealink-rps.mjs --probe
```

tries each published host with *your* key and reports which one answers. Put
that in the base URL field. `sudo node scripts/yealink-rps.mjs` on its own
tests the key, lists the servers Yealink holds for you, and shows where phones
would be sent; `--mac 805ec0112233` asks whether Yealink knows a handset at
all, which is the question behind "Register failed" below. It is read-only —
registering a phone stays a button in the portal, so it lands in the audit
trail.

> Only a reseller or the platform operator sets this up — it is your account
> with the hardware vendor. Customers never see it.

### What has to be true on the YMCS side

If your base URL is a `*-api.ymcs.yealink.com` host, you are on YMCS rather
than the RPS JSON API — a different product with a different protocol, picked
automatically from the host. Four things have to be true in *your* YMCS
account, and none of them is something this portal can do for you:

1. **An API client exists, and it is enabled.** YMCS issues an access key ID
   and secret for machine access; that pair is what goes in the portal. **Test
   connection** proves it.
2. **That client may write, not only read.** Registering a phone is three
   calls — list the RPS servers, create one if there is none, then add the
   device. A read-only client passes **Test connection** (which only lists) and
   then fails on the first phone. If the console offers a role or permission
   set for the API user, it needs RPS server and device management, not just
   viewing.
3. **The handsets are in your account.** YMCS will only redirect MACs it knows
   as yours — bought through your Yealink channel, or claimed/imported into the
   account. A phone that is not there is refused with something like *device
   not found*, and no amount of correcting this end fixes it. Check one before
   you order a batch:

   ```
   sudo node scripts/yealink-rps.mjs --mac 805ec0112233
   ```

4. **No conflicting RPS server entry for the same URL.** The portal keeps one
   entry per account URL and reuses it. If you created one by hand pointing at
   the same address, it will be adopted — and if it carries a different
   username, phones will be refused. Delete hand-made entries and let the
   portal make its own; `--link` reports the mismatch by name.

**There is nothing to create in YMCS by hand.** The RPS server entry is made on
the first registration, carrying the account's provisioning URL and credential.
A copy made in the console would point at the right URL with the wrong password,
which is worse than none at all.

The rest is on your side of the wire, not Yealink's: `PUBLIC_BASE_URL` must be
**https**, publicly resolvable, and presented with a certificate the *phone*
trusts. Older Yealink firmware ships an outdated CA bundle and can reject a
certificate a browser accepts — if a phone is redirected correctly and still
fetches nothing, update its firmware before suspecting the portal. `--link`
checks reachability and scheme from here, which is necessary but not sufficient:
the phone makes the same request from much further away.

### Per phone

1. Make sure the account's **Provisioning URL** is turned on (once per account,
   not per phone).
2. Enter the phone's make, model and **MAC** under **Devices** — or add it as a
   resource, or type the MAC onto a phone you created earlier. It does not
   matter which. If the template you pick is one Yealink redirects, the form
   also asks for the **serial number**; see below.
3. Ship the phone. The customer plugs it in. It boots, contacts Yealink, is
   redirected here, authenticates with its own password, and provisions itself.

**There is no register step.** Every path that adds a phone or changes its MAC,
model or holder tells Yealink about it in the same action, and the phone's row
shows **registered** under Zero-touch straight away. That was once a button on
the Phone provisioning page, and the button was only ever pressed for phones
added on the screen next to it — so a handset added any other way went out of
the door pointing at nothing, and came up blank at a site nobody here could
reach.

Registration does three things: it tells Yealink to send that MAC to this
account's URL, it gives Yealink the HTTP credential the phone will present
back, and it records the result on the phone's row. The credential matters — a
registered phone may fetch its file *whenever it boots*, which is any time from
now until the customer unplugs it, so it is what keeps that
permanently-reachable URL from being a standing way to read a SIP password. You
phones on an account with a URL fetch whenever they boot in any case; a registered
phone is servable on its own, by its credential.

**The credential Yealink holds is the account's, not the handset's**, and that
is forced by how their cloud is shaped rather than chosen. Both Yealink clouds
keep the username and password on the RPS *server entry*, and a server entry is
one URL — which carries the account's provisioning token, so there is exactly
one per account however many phones it has. There is nowhere in their model to
put a per-phone password. Read it under **Phone provisioning → Account
credentials** when you need to compare it against what the Yealink console
shows, or to type into a handset being set up by hand.

Each handset still gets its own credential as well, and the portal prefers it —
it is what you hand an installer for one phone, and it names the handset in the
audit trail. The provisioning URL accepts either.

### The serial number

Yealink's RPS record identifies a handset by **two** things, not one: the MAC,
and what their console calls the **Machine ID** — the serial number on the
sticker underneath the phone. A handset made before 2018 will not accept a
redirection without it at all.

So the Add device form asks for the serial whenever the chosen template is one
the portal registers with Yealink, and **refuses to save without it**. It is
asked there rather than later because that is the one moment somebody has the
box in front of them; a week afterwards the sticker is on a desk in another
state. The serial is also in the handset's own status menu, shown as Machine ID.

**"The serial number is empty", says Yealink, of a phone whose serial is on
the Devices page.** Two different things answer to that sentence, and the
portal used to give the same advice for both — "no serial number recorded
here, add it under Devices" — which reads, from the desk, as the portal losing
a number that was typed in twice. It says which now, and
`sudo node scripts/phone-doctor.mjs <mac>` shows the timeline: when the refusal
was recorded, and when the serial was last saved.

- Saved **after** the refusal: the vendor has simply not been sent it yet. The
  sweep retries every quarter hour on its own; **Register** on the
  provisioning page, or `phone-doctor.mjs --register <mac>`, sends it now.
- Saved **before** the refusal: the vendor was sent a registration while the
  serial was here and still called it empty, so the field went out under a
  name that account does not read, or not at all. `--register` prints the
  exact request and the answer, credentials struck out (`REDIRECT_TRACE`), and
  that is what to send to support — with `YMCS_SERIAL_FIELD` the knob if the
  field name is the problem.

The first time that trace was read on a live account it showed a third cause,
now fixed: YMCS answered "Resource already exists" for a MAC it already held,
the driver's fallback for an *unrecognised* serial field retried without the
serial, and YMCS — which checks the serial before the duplicate — answered
"sn: Can not be empty" to that retry. The second answer was recorded as if it
were about the first request. The fallback now fires only when YMCS names the
serial field in its refusal, a refusal about anything else is reported as
itself, and a duplicate goes down the replace path: confirm the vendor holds
the MAC, delete its record, add it again with the serial.

The field appears only for models where it goes somewhere:

- **Any other make** is never refused for want of one. Grandstream's cloud does
  want the serial, but its phones can be set up by hand without it, so the form
  only says what it is good for. See *Zero-touch with Poly and Grandstream*.
- **A model whose template is empty or disabled** is never asked. It provisions
  nothing, so the phone is set up by hand and there is no zero-touch flow.

Which models require it comes from the server with the model list, so the form
that asks and the server that refuses cannot come to different conclusions.

**Editing a serial re-sends it.** The Edit form carries the same field, and a
corrected serial goes back to Yealink in the same save — as does a changed MAC,
model, or the person the phone belongs to. A rename does not, deliberately: it
changes nothing the vendor holds, and firing a supplier's API on every keystroke
of an edit form is how a key gets rate-limited.

**Whether that lands as an update or a replacement is not guessed.** Yealink's
API does not say whether a second add for a MAC it already holds is an update or
a duplicate, so the portal tries the plain add first. It removes and re-creates
the record only when **both** are true: the refusal actually says a record
already exists, *and* Yealink confirms it holds that MAC. Any other refusal —
a rejected field, a permission, an outage — leaves the existing record alone and
reports the failure.

That pairing matters. An earlier version treated any refusal as "it must already
be there", so a MAC whose add was failing for an unrelated reason got deleted and
then not re-added — the second add failed exactly like the first, and editing a
phone made it vanish from the Yealink console altogether. If that has happened to
you, the phone's row will read **failed**, and the quarter-hourly sweep puts the
record back on its own; **Register** does it immediately.

**Phones added before this existed keep working.** Their serial is blank, the
field is simply left out of the vendor call, and they register exactly as they
did — one new form field must not stop an estate provisioning.

> The portal sends the serial to YMCS as **`sn`**. It used to send `machineId`,
> matching the label on their own device form, and that was wrong: a live
> account refused the add with
>
> ```
> Can not be empty -- sn: Can not be empty
> ```
>
> which is YMCS naming the field it actually reads. A serial recorded here was
> going out under a name YMCS ignores, and YMCS then refused the registration
> for the field it does read being absent — with everything on this side
> looking correct. If your account expects something else, set
> `YMCS_SERIAL_FIELD` in `server/.env` rather than waiting for a release.

**If Yealink is unreachable when you add the phone, adding it still works.** The
failure is recorded on the row, in Yealink's own words, and retried every
fifteen minutes (`REDIRECT_SWEEP_MINUTES`) until it takes. The same sweep picks
up phones that only became registrable later — a MAC typed in before the API
key was entered, an account whose provisioning URL was switched on afterwards —
and, on the first run after upgrading, every phone that predates any of this.
Fifty at a time, so a large estate works through in minutes rather than firing
a few hundred calls at Yealink at once.

It leaves out a Yealink or Fanvil that already gets its settings here without a
password of its own, because somebody typed the address into it. Registering
gives a phone a password, and that one would be refused its own settings until
it was reset. Its row says **press Register**, and the button says the same
before it does anything. Another handset put on that row has fetched nothing
yet, so it is registered like any new phone, and tried again if the maker could
not be reached. Editing such a phone still registers it: changing its MAC,
serial number, model or make, or giving it to somebody else.

**Register** is still on the phone's row, for an operator who does not want to
wait for the next sweep. **Register all** does the account in one go.

**Deleting a phone, or correcting a mistyped MAC, unregisters the old one** —
otherwise Yealink goes on pointing a handset you no longer control at this
account's URL.

**Deregister takes a phone out of all of that, and it stays out.** The row reads
**removed**, and nothing automatic registers it again: not the sweep, and not
editing the phone, its MAC or its serial number. It comes back only when
somebody asks — **Register** on its row, **Register all** on the account, or
`phone-doctor --register`. (It used to go back to "never attempted", which is
exactly what the sweep registers, so a removal lasted a quarter of an hour.) If
the vendor refuses or cannot be reached when you press it, nothing is marked:
the request fails with the vendor's reason, the row stays as it was with that
reason on it, and you press Deregister again once the vendor can be asked. Over
the API this is `DELETE /provisioning/devices/:id/redirect`, which answers 502
in that case, and `redirect_status` is `removed` once it has worked.

**One thing at a time per phone.** Register, Deregister, Register all, the sync
an edit triggers, the sweep and the forgetting of a deleted phone each ask the
vendor something and then write down the answer. They take turns for the same
MAC, so two of them are never part-way through at once — which is how a row
used to end up saying *registered* about a MAC the vendor had just dropped, or
*removed* about one it was pointing here again. A button pressed while
something else is waiting on the vendor for that phone waits for it, then acts
on the phone as it stands; if its MAC was changed in the meantime the request
answers 409 and you press it again. With more than one node (`CLUSTER_ENABLED`)
the turn is a lease in the database, good for `REDIRECT_LOCK_SECONDS` (90) if
the node holding it dies. The one overlap this cannot order is a vendor that
carries out a request *after* the portal stopped waiting for its answer; the
vendor console is where that shows.

> The direction is worth being clear about, because it is easy to get backwards:
> **Yealink never fetches anything from this portal.** It holds one fact per MAC
> — "when this handset asks, send it to `<url>`". The phone asks Yealink, is
> told the URL, and then fetches its configuration *directly from here*. So this
> portal has to be reachable from wherever the **phone** is — a customer's
> office — and not from Yealink. A firewall that allows Yealink's addresses and
> nothing else gives you a phone that is redirected perfectly and still comes up
> blank.

### When it does not work

- **Register failed, "MAC not recognised" (or similar).** Yealink only knows
  about MACs in your account. A phone bought outside your Yealink channel may
  need to be added to your account first, or claimed — check the phone shows up
  in the Yealink console. The exact vendor message is on the phone's row and in
  the activity log.
- **Register failed, "resource already exists".** The MAC is already in your
  vendor account — commonly because phones bought through a vendor channel
  arrive already registered there. The portal now reconciles that: it repoints
  the existing record here rather than treating it as a permanent failure, and
  the sweep does it on its own within fifteen minutes. If you see this on a
  build before that fix it never clears, because the retry read the row's own
  "failed" status and declined to replace anything.
- **The phone never fetches (Last fetched stays empty).** It never reached
  Yealink, or Yealink is not redirecting it. Confirm the MAC in the Yealink
  console points at your URL, and that the phone has internet and its clock is
  set (TLS fails on a phone whose date is wrong).
- **One phone works and the rest are refused.** The RPS server entry in Yealink
  is carrying the wrong credential. There is one entry per account URL and it
  has to hold the *account's* username — an entry left over from an earlier
  setup may hold a single handset's instead, and then only that handset can
  fetch. `--link` names it:

  ```
  WRONG CREDENTIAL -- entry has "acme-aa11bb", this account uses "prov-acme"
  ```

  Delete that server entry in the Yealink console. The next registration
  recreates it correctly, and the sweep will do that within fifteen minutes.
- **Refused with 401, on every phone.** Compare **Phone provisioning → Account
  credentials** against the username on the server entry in the Yealink console.
  If they differ, the entry is stale — delete it as above.
- **Test connection fails.** The key, the region, or the base URL. The message
  is Yealink's own, and they read differently:
  - *"Could not reach"* — the host or the port. Run `--probe`.
  - *"invalid request header"* with **HTTP 401 and code `500401`** — almost
    always the wrong cloud. Your base URL is a `ymcs.yealink.com` host and the
    request was signed for the RPS JSON API, or the reverse. See *There are two
    Yealink clouds* below; the portal now picks the protocol from the host, so
    this should only appear if the URL itself is wrong for the account.
  - *"invalid request header"* on the **RPS JSON API** — a header Yealink does
    not expect. It takes exactly five: `X-Ca-Key`, `X-Ca-Timestamp`,
    `X-Ca-Nonce`, `X-Ca-Signature`, and `Content-MD5` when there is a body.
    Notably **not** `X-Ca-Signature-Headers`, which belongs to the Alibaba API
    Gateway scheme their cloud runs on but their API does not use.
  - *a signature complaint* — the secret is wrong, or **this machine's clock is
    off**: every request is signed with a timestamp Yealink checks, so a server
    a few minutes adrift is refused as though the key were bad. A reused nonce
    inside five minutes is refused as a replay for the same reason.
  - *a key complaint* — the key belongs to another region, or was revoked.

  When the call fails, the diagnostic prints **the exact string that was
  signed** and every header that went with it (never the secret). That is the
  thing that makes an argument with a vendor finishable: if Yealink support can
  say what string *they* built, the first line that differs is the bug. Ask for
  it on demand with:

  ```
  sudo node scripts/yealink-rps.mjs --show-signing
  ```

### Linking the RPS server to this portal

"Zero-touch does not work" has five separate causes and they look identical
from the phone — it boots, finds nothing, and shows a blank screen for every
one of them. So check them in the order they break:

```
sudo node scripts/yealink-rps.mjs --link
```

| | What it checks | When it fails |
|---|---|---|
| 1 | The API key reaches Yealink | Nothing below can be true. Run without `--link` for the full diagnosis, `--probe` if the host may be wrong. |
| 2 | `PUBLIC_BASE_URL` is set | This is the address a phone is told to fetch from. Without it there is nothing to register. Set it to the portal's public **https** URL in `server/.env`. |
| 3 | A phone could actually fetch it | Asks the portal what scheme it believes requests arrive on — the thing a reverse proxy in front of it usually gets wrong. Its own advice names the nginx line to fix. |
| 4 | Each account's provisioning URL | `PUBLIC_BASE_URL/prov/{token}/`, one per account. |
| 5 | Whether Yealink already points at it | Lists the RPS server entries Yealink holds and says which accounts are linked. |

Add `--tenant acme` to check one account. It is read-only throughout.

**There is nothing to create by hand.** The RPS server entry is made
automatically the first time you register a phone from the portal — *Devices →
a phone → Register for zero-touch* — because the entry has to carry that
phone's provisioning credentials, and only the portal knows them. An entry
created by hand would point at the right URL with the wrong password, which is
worse than none: the phone finds the address, is refused, and shows the same
blank screen.

Once step 5 is green for the account:

1. `--mac 805ec0112233` — does Yealink hold that handset at all? A phone bought
   outside your Yealink channel is not in your account and cannot be
   redirected until they add it. That is a conversation with your supplier.
2. Register it from the portal. This creates the server entry if it is missing
   and points the MAC at it.
3. Factory reset the phone. It asks Yealink on first boot and is sent here.

### There are two Yealink clouds

They share a vendor name and almost nothing else, and the portal picks between
them **from the base URL** — the host is what says which account you have, so
there is no separate setting that could disagree with it.

| | Host | Authentication | Paths |
|---|---|---|---|
| **RPS JSON API** | `dm.yealink.com`, `api-dm.yealink.com:8443` | Per-request HMAC over `X-Ca-*` headers | `/api/open/v1/…` |
| **YMCS** | `us-`/`eu-`/`au-api.ymcs.yealink.com` | OAuth2 client credentials → Bearer token | `/v2/rps/…` |

**If you are on YMCS, the signature is not involved at all.** The AccessKey
pair is exchanged at `POST /v2/token` for a bearer token, which is then carried
on every call along with a fresh `timestamp` and `nonce` — YMCS refuses a
repeated nonce as a replay (code `500403`).

Pointing the HMAC driver at a YMCS host answers **HTTP 401, code `500401`,
"Invalid request header"**, which reads exactly like a signing bug and is not
one: YMCS is looking for an `Authorization` header and finding
`X-Ca-Signature`. That message cost this project two rewrites of a signer that
was never the problem. If you see it, check the host before the key.

### What Yealink actually signs (RPS JSON API only)

Recorded here because it is not the scheme it looks like. Their cloud runs on
Alibaba's API Gateway and carries its `X-Ca-*` header names, so the obvious
reading is that the gateway's v1 signing applies. It does not, and every
difference is silent — a wrong canonical string produces a perfectly valid
signature over a string the far end never builds.

From Yealink's published reference client
([`RpsJsonOpenApiDemo`](https://github.com/yealink/RpsJsonOpenApiDemo),
`BodyParamHeaderBuilder` / `QueryFormParamHeaderBuilder`), a POST carrying JSON
signs:

```
POST\n
Content-MD5:{base64 md5 of the exact body bytes}\n   ← omitted when no body
X-Ca-Key:{key}\n
X-Ca-Nonce:{uuid}\n
X-Ca-Timestamp:{ms since epoch}\n
api/open/v1/server/list
```

and a GET carrying query parameters signs:

```
GET\n
X-Ca-Key:{key}\n
X-Ca-Nonce:{uuid}\n
X-Ca-Timestamp:{ms}\n
api/open/v1/device/checkMac\n
mac=805e0c123456
```

Four things there differ from the gateway scheme, and all four were wrong
here at first:

- **No `Accept`, `Content-Type` or `Date` lines.** The gateway opens with four
  fixed lines for those, blank when unset. Yealink's has none of them.
- **Header names keep their original case** — `X-Ca-Key:`, not `x-ca-key:`.
- **The path is signed with its leading slash removed.**
- **Query parameters follow the path after a newline**, not behind a `?`,
  sorted by name, with a blank value contributing its bare name and no `=`.

The signature is base64 HMAC-SHA256 of that string with the access key secret.

---

## Zero-touch with Fanvil (FDPS)

The same idea as the Yealink section above, and it ends at the same endpoint: a
phone in a box, plugged in at a site nobody here can reach, configures itself.
What differs is only the cloud it asks on first boot — Fanvil's **Device
Provisioning Service**, `fdps-eu.fanvil.com` or `fdps-hk.fanvil.com`.

### One-time setup

1. Open an **FDPS** account with Fanvil and ask for **OpenAPI** access. It
   issues a **client ID** and a **client secret**.
2. In the portal, **Phone provisioning → Fanvil zero-touch (FDPS)**, paste
   both.
3. Set the **API base URL** to the server your account is on. There is no
   global one: an account lives on the EU server or the HK server, and a key
   issued for the other is refused exactly as though it were wrong. Blank uses
   the EU one.
4. Press **Test connection.** This fetches a real token and lists your
   configuration groups.

`sudo node scripts/fanvil-fdps.mjs --probe` tries both servers with your real
credentials and says which answers — worth running first if the key is refused,
because a wrong server and a wrong key fail identically. `--link` walks the
whole chain, `--mac 0c383e112233` asks whether Fanvil knows a handset.

> **Test connection does not use `/oapi/ping`.** Fanvil documents ping as one
> of the two endpoints that need no authentication, so it answers `pong` to
> anybody, key or no key. The check fetches a token instead, which is the part
> that can actually fail.

### What Fanvil stores, and why it is not a URL

This is the one place FDPS is shaped differently from Yealink, and it is worth
understanding before reading its console.

Yealink stores a *server*: a provisioning URL and the credentials that go with
it. Fanvil stores a **configuration group**, which is the same idea taken
apart — the protocol as a number, the address, and the port in three separate
fields, plus the username and password the phone presents when it fetches.

So `https://portal.example/prov/<token>/` is stored as:

| Field | Value |
|---|---|
| `pfProt` | `5` (1 FTP, 2 TFTP, 4 HTTP, 5 HTTPS) |
| `pfIp` | `portal.example/prov/<token>` |
| `pfPort` | `443` |
| `apUsername` / `apPassword` | the account's provisioning credential |

**`apPassword` is capped at 22 characters.** FDPS refuses the whole group with
`apPassword exceeds maximum limit of 22`, which names a field of Fanvil's and
nothing anybody can see in this portal — so it arrives on the Devices screen
looking like Fanvil is down. The account credential used to be minted at 24,
which meant no Fanvil on any account could ever be registered; it is now
`VENDOR_PASSWORD_MAX` (20), deliberately under the cap so the next cloud's
limit costs a constant rather than a migration.

An account that minted its credential before that is still holding 24
characters. **Registering replaces it automatically** — the portal does not stop
and ask, because the replacement is safe and asking meant handing somebody an
instruction to carry out by hand.

That it is safe is not obvious, and was originally written down here the other
way round. **The account credential is only ever the first one.** A cloud hands
it over at zero-touch, the phone fetches its file with it, and that file writes
the *handset's own* credential into the phone's provisioning settings — so from
the second fetch onwards the account credential is not what it presents.
Replacing it does not disturb an estate that is already up.

What it does affect is a **factory reset**, which sends the phone back to the
cloud for a credential. That is why re-minting produces a new *username* as
well as a new password: neither cloud can edit a stored credential — Yealink
matches a server entry on URL and username and reuses it, and FDPS can add and
delete a configuration group but not change one. Under a fixed username a
re-mint left the vendor still handing out the old password while the portal
held a new one, so the documented remedy quietly did not remedy anything. A
changed username means the next registration creates a fresh entry carrying the
new password.

So after a replacement the response says how many *other* handsets are
registered: their cloud entries still hold the old password, and registering
them again is what makes a later reset work. That count is the work left, not an
instruction to re-register the estate.

The clear action is still there for a credential somebody wants gone for its own
sake. Its order is: clear the credential, then register the phones again, so every
cloud entry is rebuilt before anything is reset.

**The address keeps its path**, despite the field being called *Server IP*.
That is not optional: every account on this platform is distinguished only by
the token in its path, so a bare host would send every customer's handsets to
one address, where each is a MAC that account does not own and every fetch is a
404.

Groups are named `skyway-<12 hex>`, a hash of the URL. The name is a **key** —
FDPS looks a group up by name — so it has to be unique per account, and a hash
of the URL cannot collide unless the URLs are the same, in which case sharing
the group is correct. Do not rename them: the portal will not bind a phone to a
group whose address is not the one it expects, and says so rather than sending
the handset somewhere else.

**There is nothing to create in FDPS by hand.** The group is made on the first
registration for an account, carrying the credentials that account's phones
will actually present. One made by hand would point at the right address with
the wrong password, and the phone would be redirected perfectly and then
answered 401.

### The three things to watch

**FDPS can add and delete a configuration group, but not edit one.** If a
group ends up carrying a download username that is not the account's, every
handset on that account is redirected correctly and then refused — which looks
exactly like a redirect that never happened. The portal detects this and says
so on the phone's row rather than failing silently, and the fix is to delete
that group in the Fanvil console and register a phone again from the portal,
which recreates it correctly. `scripts/fanvil-fdps.mjs --link` reports it too.

**A group carries more than the portal writes, and one of the extra fields is
the phone's Update Mode.** A group made without one gets `pfMode=0` from
FDPS, which is *Disable*, so every phone in it is handed the address and told
never to fetch from it. That was found on a live account, and the portal now
writes `pfMode=1` — *Update After Reboot*, read off the same group after it
was edited to that in the Fanvil console — into every group it creates.
`FANVIL_PF_MODE` in `server/.env` overrides the number for a firmware that
wants a different one, and is not otherwise needed.

That cannot be done to a group that already exists, so it is done *around*
it. A group's name is now a hash of everything the portal decides about it —
URL, download username and mode — rather than the URL alone. The next
registration on each account therefore finds no group under the new name,
creates one carrying the mode, and binds the phone to it; the old group is
left behind, and nothing is done per customer by hand. A phone registered
*before* that is still bound to the old group: **Register again** on its row
moves it (FDPS has an edit endpoint for a device, so this is one call), and a
factory reset makes it ask FDPS again. The same naming is what makes a
re-minted account credential take effect at Fanvil, which under a name that
ignored the username it never did.

**The phone has to keep the credentials it is given.** Found the same way,
once the update mode was on: the phone reached the portal for the first time
and asked with **no credentials at all**, refused 401 with *sent no
provisioning password*. The group carried `apSaveAuto=0` — the phone's *Save
Auto Provision Information* switch, off — so the phone had been handed the
account's download username and password and, by the time it rebooted into
its fetch, had forgotten them. The portal now writes `apSaveAuto=1` too. The
group name is a hash of everything the portal writes except the password, so
a group from the release that wrote the mode but not this switch is
superseded the same way, on the next registration.

A group somebody has since edited in the console back to either — `pfMode=0`
or `apSaveAuto=0` — is reported on the phone's row, and `--link` flags it.

### The phone reaches FDPS and nothing happens

**FDPS fetches nothing.** It hands the phone the configuration group — address,
protocol, port, download credentials — and the *phone* then fetches its file
from this portal. A handset showing as linked in the Fanvil console says only
that the first half happened. Work through the second half in this order:

1. **Did the phone knock?** `sudo node scripts/provisioning-log.mjs` lists
   every request the provisioning endpoint has seen, newest first, and every
   refusal with its reason — the reason is also on the phone's row under
   *Last fetched*. A refusal is a different problem from silence: a 401 is a
   credential the group carries that the account does not (see above), a 404
   is a MAC this account does not own or a phone with no line to render. If
   the log shows *nothing* from the phone, it never reached the portal, and
   nothing on this side can say why. Check the web server's or Cloudflare's
   access log for the phone's public address before assuming it never tried:
   a request whose path is malformed — a port where the token should be, for
   instance — is a 404 the endpoint does not record.
2. **Is it bound to the right group?** `sudo node scripts/fanvil-fdps.mjs
   --mac <mac>` names the group Fanvil has the MAC in and compares it with the
   one this portal would register it under. `--link` prints every field FDPS
   holds on each group, not only the ones the portal wrote.
3. **What did FDPS write into the phone?** On the handset's web page, *System
   → Auto Provision → Static Provisioning Server* is the group as the phone
   received it. The address should read `portal.example/prov/<token>`,
   protocol HTTPS, port 443, and the username the account's provisioning
   user. Then look at **Update Mode**, because this is the one that was
   actually wrong. The portal writes five fields into a group — protocol,
   address, port, download username and password — and the update mode is
   not one of them. FDPS fills the rest in itself, and a group read back from
   a live account carried `pfMode=0`: the phone's Update Mode, and 0 is
   *Disable*. So the phone arrived with the address filled in and the fetch
   switched off, which is exactly a redirect that worked and a fetch that
   never happened. The portal now writes `pfMode=1`, *Update After Reboot*,
   into every group it creates — see *The two things to watch* above — so
   this applies to a group made before that, or one edited since. `--link`
   says **UPDATE MODE OFF** against such a group and names the older group
   an account still has; the next registration on the account makes a new
   one, and **Register again** on a phone's row moves the phone into it.
   Then factory-reset the phone so it asks FDPS again. For the one handset
   in front of you, setting *Update Mode* to *Update After Reboot* on the
   phone itself and rebooting works without touching FDPS.
4. **Refused with *sent no provisioning password*?** The phone reached the
   portal, so the update mode is right, and it asked with no credentials.
   FDPS hands the phone the account's download username and password with
   the group, and the phone keeps them only if *Save Auto Provision
   Information* is on — `apSaveAuto=1`, which the portal now writes. A group
   from before that, or edited since, leaves the phone forgetting them by the
   time it fetches; `--link` says **CREDENTIALS NOT KEPT** against it. The
   next registration on the account makes a new group and **Register again**
   moves the phone into it; then factory-reset the phone. For the handset in
   front of you: under *Auto Provision → Basic Settings*, enter the account
   credential from *Phone provisioning → account credentials* as the
   authentication name and password, tick *Save Auto Provision Information*,
   save, and reboot.
5. **Fetched, and nothing changed on the phone?** *Last fetched* on the
   provisioning page means the portal served the file with a 200. *Last seen*
   on the Devices screen is a different fact: when the phone last registered
   with the switch. A fetch that moved the first and not the second is a file
   the phone collected and did not apply, or applied and could not register
   with. Tell them apart on the phone's web page under *Line → SIP*: if the
   line is blank, the file was not applied; if it is filled in and shows
   *unregistered*, the file was applied and the SIP side is the problem.
   `sudo node scripts/phone-doctor.mjs --file <mac>` prints exactly what was
   served. For a file that was not applied: the template is the older
   `<VOIP_CONFIG_FILE>` XML dialect, which needs a `<Version>2.0003</Version>`
   element first — the first release shipped without it, and a live X303W
   fetched that file, applied nothing and reported nothing; it is carried
   now, and a deployment holding the first release's text is brought forward
   on restart. Newer firmware (the X303 and X5U-class phones) speaks a
   `<sysConf>` dialect natively and reads this one in compatibility mode:
   *System → Configurations → Export* on the phone shows which it speaks, and
   its *Syslog* page says what it made of the file. An `&` in a display name
   is escaped by the renderer, so it is not the file; Fanvil rejects a file
   with one unescaped.
6. **Has the phone asked FDPS since it was registered?** A Fanvil asks on its
   first boot and after a factory reset, not on every boot. One that was
   powered on before its MAC was registered has already asked, been told
   nothing, and will not ask again until it is reset.
7. **Is something on the LAN overriding it?** Fanvil's stated order is DHCP
   option 66, then a PnP (SIP SUBSCRIBE) server, then the phone's own flash —
   so a DHCP server handing out option 66, or another PBX on the same network
   answering PnP, takes the phone regardless of what FDPS wrote.
8. **Can it complete the TLS handshake?** The phone must trust the certificate
   and have the right date to check it; a handset that thinks it is 2016
   fails validation silently. See *HTTPS is required* below. Older firmware
   has known trouble with modern ciphers and roots — Fanvil's own guidance
   is to update it before anything else.

### Differences from the Yealink flow

- **No serial number.** A Fanvil device record is a MAC and a group id, so the
  Add device form does not ask for one. Yealink's RPS needs the Machine ID as
  well; see *The serial number* above, which does not apply here.
- **Re-registering a phone moves it, rather than replacing it.** FDPS has an
  edit endpoint, so a MAC that already has a record is repointed with one call.
  The Yealink drivers have to delete and re-add, and a failure between the two
  leaves the handset registered nowhere.
- **A refusal arrives as HTTP 200.** FDPS puts the verdict in the body
  (`code: 200` is success, `400`/`401`/`403` are not), so the status line says
  nothing. This matters only if you are reading a packet capture and wondering
  why a 200 did not work.

Everything else is the same: registration is automatic on every path that adds
a phone or changes its MAC, model or holder; failures are recorded on the row
in Fanvil's own words; and the sweep retries whatever did not take.

---

## Zero-touch with Poly and Grandstream

Poly's service is **ZTP** (Zero Touch Provisioning) and Grandstream's is
**GDMS** (Grandstream Device Management System). Either way a phone goes from
the box to the customer's desk and sets itself up when it is plugged in.

They work as the two above do, with four differences:

- **One account of each covers every customer.** Only a full administrator sees
  the two cards under **Phone provisioning**, or can fill them in. Resellers and
  customers never handle these keys; their phones use them.
- **Nothing changes until an account is saved.** With none, Poly and
  Grandstream phones are set up exactly as before, and nothing says otherwise.
- **Phones that are already here are left alone.** Saving the account registers
  no phone that was in the portal before it, and none that already gets its
  settings here. Those rows say **press Register**. Phones added afterwards are
  registered as they are added. **Register all** takes in the ones from before,
  except those that already work.
- **No phone is given a password of its own.** A Yealink or Fanvil gets one with
  its registration, and is refused its file without it. These two makes are also
  set up by hand from the same screen, and would be locked out, so only the
  account's login is used.

Registering a phone that already works is worth doing only for the day somebody
resets it to factory settings. Grandstream's cloud may hand it the address at
once, and it may restart, so the page asks first.

### Poly: one-time setup

1. Ask Poly for a **ZTP API account**, at ztpinfo@polycom.com. It is separate
   from your sign-in to the ZTP console. They give you a user name, a password
   and a **company ID** (they may call it the ISP name; capitals matter).
2. Enter the three under **Phone provisioning → Poly zero-touch (ZTP)**, save,
   and press **Test connection**.

### Poly: once per customer

Poly's API can put a phone under a *profile*, which holds the address and login
the phone is given. **It cannot make a profile**: Poly's guide says so. So this
one step is yours, for each customer with Poly phones:

1. Open the customer. **Phone provisioning** shows **Poly profile for** that
   customer: server type, server address, server user and server password.
2. In the ZTP console, make a profile with exactly those.
3. Back in the portal, check the profile's name and press **The profile is
   made**.

Until step 3, that customer's new Poly phones say **not set up**, with the
reason. Poly's API has no way to look at a profile either, so the portal takes
your word for it. If the customer's provisioning login is ever replaced, the
card says the profile has the old one, and no more phones are registered until
it is put right.

`sudo node scripts/poly-ztp.mjs --profiles` lists what each customer's profile
has to hold, without the password.

### Grandstream: one-time setup

1. In GDMS, apply for **API Developer** access. It gives a **client ID** and a
   **client secret**.
2. Enter those two, and your GDMS user name and password, under **Phone
   provisioning → Grandstream zero-touch (GDMS)**. Grandstream's API asks for
   all four. The password is not kept: Grandstream takes a value worked out from
   it, and only that is stored, encrypted. A separate GDMS user for the portal is
   a good idea.
3. Leave the address blank for the US cloud, or enter `https://eu.gdms.cloud`.
   `sudo node scripts/grandstream-gdms.mjs --probe` tries both.
4. Press **Test connection**. It names the organization and site phones will be
   added to, which are the ones GDMS marks as default.

There is nothing to make per customer. Each phone needs its **serial number**,
from the label under it: GDMS checks it against the MAC and refuses a wrong one.
A phone added without it says **not set up** and registers by itself once the
number is filled in.

### What the portal writes there, and what it will not touch

At Poly, phones go under a reference such as `skyway-acme-425cebb752`, one per
customer. In GDMS each phone's device name is the same sort of thing. The end of
it belongs to the customer's provisioning address, which never changes, so
renaming a customer loses nothing.

Before changing or deleting anything, the portal reads that name. A phone that
is there under any other name, because you added it yourself or because it is
another customer's, is left as it is, whatever serial number is recorded here,
and the row says so without naming whose it is. If a phone you manage in GDMS or
ZTP by hand should come here, delete it there; it is then registered within a
quarter of an hour, or at once with **Register**. The vendor console and the two
commands below show a full administrator the name it is under.

In GDMS a phone is sent four settings, by the numbers Grandstream's own
configuration templates give them: P212 (HTTPS), P237 (the address), P1360 and
P1361 (the login).

### What has not been tried

There was no Poly or Grandstream account and no phone to build this with. It
follows the makers' own documents, and was tried against stand-ins built from
them:

- Poly: [ZTP API Developer Guide](https://kaas.hpcloud.hp.com/PROD/v2/renderbinary/9684482/11723551/poly-zero-touch-ztp-product-information/ztp-api-developer-guide)
- Grandstream: [GDMS API reference](https://doc.grandstream.dev/GDMS-API/EN/) and
  [GDMS API guide](https://documentation.grandstream.com/knowledge-base/gdms-api-guide/)

So register **one** phone of each make first, reset it to factory settings and
watch it come up. What the documents leave open:

- **Poly** prints no list of its error codes, only the one for success. The
  portal goes by the words, and an answer it does not recognise is shown as it
  came and never taken for a yes. The guide also spells the reference two ways
  (`account-id`, `accountid`); the first is sent, and the second if that is
  refused.
- **Grandstream** does not say whether settings sent to a phone that has never
  been switched on are waiting for it when it is. If the phone comes up blank
  though GDMS lists it, that is the thing to look at, in GDMS under the phone's
  own settings.
- Which phone models each service accepts is the maker's to say.

If something is refused, the row has the maker's words.
`sudo node scripts/poly-ztp.mjs --mac <mac>` and
`sudo node scripts/grandstream-gdms.mjs --mac <mac>` show what this portal and the
maker each hold for one phone.

---

## The vendor console

**Phone provisioning → Vendor console**, platform operator only. It reads every
reseller's account on the deployment at once and reports MACs and customer
names belonging to all of them together, so it is not a reseller's screen even
though a reseller owns one of the accounts it reads.

Every other screen here reports the portal's own record. `redirect_status` says
*registered* because a call to the vendor once returned success — a fact about
something that happened, not about now. The two drift, both ways, and neither
drift is visible from one side alone:

| | What it means |
|---|---|
| **linked** | Both sides have the MAC. Nothing to do. |
| **orphan at vendor** | The cloud still points this MAC here and no device on this portal has it. A phone deleted while the vendor was unreachable, a MAC corrected on a row, hardware moved between platforms. It keeps being redirected here and refused, and nothing else lists it. |
| **not at vendor** | This portal says *registered* and the vendor has never heard of it. The row is wrong; the handset will boot, find nothing and come up blank, while every other screen reports it as fine. |
| **removed here, still at vendor** | The phone was deregistered on this portal and the cloud is pointing its MAC here. Either the MAC was put back at the vendor afterwards — in its own console, or by another system on the same account — or the vendor could not be asked when the phone was deregistered, which its row then says. Delete the MAC in the vendor's console, or press Register here if the phone should be pointed here after all. |

Sorted worst first. The serial column is the portal's own for every make —
FDPS carries no serial at all — with the vendor's shown underneath only when
the two disagree. **Last fetched** carries the firmware from the phone's
User-Agent, which is the first thing to check when a handset fetches its file
and nothing changes.

### What it will not claim

Two counts are withheld rather than guessed, because a console that cries wolf
is one nobody opens twice:

- **"Missing at the vendor"** is a claim about *absence*, and absence can only
  be claimed from a complete answer. If one reseller's key has expired — or no
  account for that make is set up at all — a MAC that was not found might
  simply be in the account that could not be asked. The tile then reads
  **not checked**, with how many phones it cannot speak for.
- **"Orphans at the vendor"** needs the account to be *listable*. See below.

### Poly and Grandstream

GDMS lists its phones, so both counts work. Only the ones this portal put there
are shown: a GDMS account may manage others that have nothing to do with it.

Poly has no list. It is asked about each phone the portal says is registered, up
to two hundred, which finds the ones Poly does not have. Phones Poly holds that
this portal does not know about cannot be found, and the screen says so.

### Yealink RPS accounts, and the one inferred path

Fanvil FDPS and YMCS both enumerate properly. The older **RPS JSON API** on
`dm.yealink.com` is the exception: Yealink's own published demo ships
`server/list` and `device/checkMac` and nothing else, and their JSON API
document could not be checked from this project — so the device-list path is
inferred from `server/list` as `/api/open/v1/device/list`. The *body* is not
inferred: their demo's `GetPagedList` input is `{key, status, limit, skip,
autoCount}`, which is what this sends.

If that path is wrong for your account, the console does not go blank. It falls
back to asking `checkMac` about every MAC the portal already knows, which:

- **still answers "not at vendor"** — the more serious of the two findings —
  because every MAC on this side was asked about individually;
- **cannot find orphans**, because it can only report on MACs it was given. The
  orphan tile then says *not looked for*, and the reason appears above the
  table in Yealink's own words.

The fallback is bounded (a few hundred handsets per account) so that opening a
tab is never thousands of calls to a vendor, and it is skipped entirely when
the failure was a network one — `checkMac` would fail identically several
hundred times over.

If you know the right path for your account, set `YEALINK_RPS_DEVICE_LIST` in
`server/.env` and the console enumerates properly. **YMCS accounts are not
affected**: a `*-api.ymcs.yealink.com` base URL selects the YMCS driver, whose
`/v2/rps/listDevices` is verified.

---

## Writing a template

Anything in `{{double braces}}` is replaced per phone. Everything else is
copied through byte for byte. The full list of what you can refer to is in the
editor, under *What you can put in the template*; the ones you will always
use are:

| | |
|---|---|
| `{{sip_username}}` | The credential. Goes in **both** username fields a phone offers |
| `{{sip_password}}` | This handset's own password, not the account's |
| `{{server}}` | What the phone registers to — `SIP_REGISTRAR_HOST` |
| `{{port}}`, `{{transport}}` | For this device's transport |
| `{{extension}}` | What people dial. **Not** a credential |
| `{{display_name}}` | What shows on the called party's screen |
| `{{mac}}`, `{{mac_upper}}`, `{{mac_colons}}` | The handset's MAC, three ways |
| `{{srtp_yealink}}` | Media encryption in Yealink's numbering, matched to this device's transport |
| `{{transport_polycom}}`, `{{srtp_offer_polycom}}`, `{{srtp_require_polycom}}` | The transport by Polycom's names, and whether to offer and to insist on encrypted audio |
| `{{transport_grandstream}}`, `{{srtp_grandstream}}` | The transport and encrypted audio in Grandstream's numbering |
| `{{park_ext}}` | What this account transfers a call to in order to park it |
| `{{park_slots}}` | The orbit's slot numbers — `71,72,73…` |
| `{{park_keys_yealink}}` | A BLF line key per park slot, in Yealink's syntax |
| `{{park_keys_polycom}}` | An attendant entry per park slot, in Polycom's |
| `{{keys_yealink}}` | **The whole key wall** — the keys somebody set for this phone, and nothing else. A button nobody touched stays blank. Supersedes `{{park_keys_yealink}}`, which stays for a template that wants the account's whole park orbit written to every handset regardless |
| `{{keys_polycom}}` | The same in Polycom's attendant syntax |
| `{{keys_poly_edge}}` | The same for a Poly Edge E, where a parking slot only lights and collects |
| `{{keys_grandstream}}` | The keys saved for this phone, in the numbers of its exact model. Empty until somebody presses Save on the Keys screen, and empty for a model that is not known |
| `{{codecs}}` | The device's codecs, comma separated, in preference order — the same list its `allow=` line carries |
| `{{codecs_yealink}}` | Those codecs as a Yealink codec table, both ways the firmware reads it — by name (`account.1.codec.opus.enable`, V81 and later) and as the phone's own numbered slots (older firmware) — with every other codec turned off |
| `{{codecs_polycom}}` | Those codecs as `voice.codecPref.*` attributes — chosen ones ranked, the rest zeroed |
| `{{codecs_grandstream}}` | Those codecs as preferred-vocoder P-values: `P57` to `P62`, then `P46` and `P98` |
| `{{codecs_fanvil}}` | Those codecs as a Fanvil `VoiceCodecMap` — the list *is* the preference, so nothing is ranked or zeroed |
| `{{autoprovision_yealink}}` | **Where this phone fetches from next time**, and the credential it presents — as `static.auto_provision.*` parameters. Empty when the account has no credential, so nothing blank is ever written into a handset |
| `{{autoprovision_polycom}}` | The same as `device.prov.*` attributes, each with the `.set="1"` companion it needs |
| `{{autoprovision_fanvil}}` | The same for a Fanvil in the `<sysConf>` dialect, as its `<ap>` section: address, credential, fetch at every restart |
| `{{autoprovision_fanvil_legacy}}` | The same in the older `<VOIP_CONFIG_FILE>` dialect, as `AUTOUPDATE_CONFIG_MODULE` |
| `{{provisioning_url}}` | Just the address, for a template that wants to place it itself |
| `{{provisioning_user}}` / `{{provisioning_password}}` | Just the credential |
| `{{admin_password}}` | **This handset's own web-interface password** — generated, one per device, and readable under that phone's *SIP details* |

### What every starter now sets, and what it deliberately does not

Five things, added to the templates that can carry them:

- **The right time.** The account's time zone, as numbers the phone reads:
  hours from UTC, and the rule for when the clocks change. No phone reads a
  zone the way the portal stores it (`America/New_York`), and a phone handed
  a zone it cannot place does not complain — it keeps the one it left the
  factory with. The Yealink templates did exactly that for a long time,
  writing the name into `local_time.time_zone_name` and never the offset, and
  the others set no zone at all; every phone showed the wrong time. Each
  vendor now has a block of its own, worked out from the account's zone:
  `{{time_yealink}}` (`local_time.time_zone`, `summer_time`, `start_time`,
  `end_time`), `{{time_fanvil}}` (a `<phone><date>` block; the zone is in
  quarter hours), `{{time_polycom}}` (`tcpIpApp.sntp.gmtOffset` in seconds and
  the `daylightSavings` rule) and `{{time_grandstream}}` (`P64` set to
  `customize`, with the zone written out in `P246`). The change is a rule —
  the second Sunday of March — not this year's dates, so a phone that is not
  re-provisioned for years still changes on the right day. An account's zone
  is set on the account (**Accounts → Edit**); phones pick it up the next time
  they fetch their file. A template you edited yourself is not changed by an
  update: put the variable for its make in place of whatever sets the time.
- **A 12-hour clock.** Yealink `local_time.time_format = 0` (0 is 12 Hour; 1 is
  24 Hour and is the handset's own default, so it has to be written rather than
  left out). On a DECT base it is `custom.handset.time_format` — the base has
  no screen of its own. Polycom `lcl.datetime.time.24HourClock="0"`.
- **No missed-call pop-up.** Yealink `features.missed_call_popup.enable = 0`.
  The box has to be dismissed before the phone can be used again, so on a busy
  desk it stands between somebody and the next call. The missed call is still
  in the history.
- **No voicemail pop-up either.** Yealink `features.voice_mail_popup.enable =
  0`. The switch sends the message count on every registration, and a phone
  re-registers whenever it applies a re-fetched config, reboots, or loses the
  network for a moment — so a handset on a short re-fetch schedule with one
  message its owner had already heard put the box up every few minutes, all
  day. The envelope and the lamp still show. The schedule itself is
  `PROVISIONING_REPEAT_MINUTES` (a day by default; Yealink's floor is five
  minutes, and the doctor warns below sixty).
- **A page comes out of the speaker.** The switch sends both headers a paged
  handset might read — `Alert-Info: Ring Answer` and
  `Call-Info: <sip:broadworks.net>;answer-after=0` — on each paged handset's
  own leg (see *Paging* in `docs/asterisk-integration.md` for how, and for the
  two ways that used to go wrong silently). A phone that was never told to obey
  them just rings. That is the other usual reason paging "does not work": the
  dialplan is right and the handset was never configured. Polycom
  maps the exact string to the answering class
  (`voIpProt.SIP.alertInfo.1.value="Ring Answer"` with
  `.class="autoAnswer"`); Yealink gets `features.intercom.allow = 1`. A phone
  provisioned before its template gained that line has not been told either:
  reboot it, or Re-read it from the Devices page. Fanvil gets its Intercom
  page set — see the next bullet. Grandstream is not told by this platform's
  template (see the note below on why) — on the phone itself it is *Account →
  Call Settings → Allow Auto Answer by Call-Info/Alert-Info*. The **mobile app
  rings**: an app is not a speaker and does not answer a page on its own.
  `asterisk-doctor` says all of this per paged handset under *Paging*.
- **A Fanvil answers a page in silence, and stays in it after the pager hangs
  up.** Both are one fault, and the template fixes it. A Fanvil in intercom
  mode mutes its own microphone and, muted, sends no RTP at all. A phone
  behind NAT that sends nothing is a phone the switch cannot learn the way
  back to — `rtp_symmetric` learns the return path from the first packet the
  phone sends — so the page's audio goes to an address inside the office LAN
  and never arrives. The router's mapping for SIP had closed for the same
  reason (an idle hour since the last registration), so the BYE that ends the
  page never got through either. A Yealink sends silence while muted and a
  keep-alive every thirty seconds by default, which is why the same page
  worked from one make and not the other. The Fanvil template now switches
  intercom on and leaves it **unmuted** (`EnableIntercom`, `IntercomMute 0`
  in the sysConf dialect; `Enable_Intercom`, `Intercom_Mute` in the older
  one; the switch discards a paged phone's audio on a one-way page anyway),
  plays the intercom tone, barges, sends an RTP keep-alive (`RTPKeepAlive`),
  and keeps the SIP path open with rport and a keep-alive every thirty
  seconds (`NATUDPUpdate`, `UDPUpdateTTL`). A Fanvil provisioned before this has
  to fetch its file again: Re-read it from the Devices page, or reboot it, and
  check *Phone Settings → Features → Intercom Settings* afterwards shows
  Intercom enabled and mute off. The current release also turns silence
  suppression off (`VAD 0`): a phone with VAD on sends nothing while its room
  is quiet, which is the whole of a page, and a phone that sends nothing is
  one the switch cannot find behind NAT.

  **If a page is still silent after that, read the result rather than
  guessing.** Every paged leg leaves an audio record when it ends, and the
  paging group's dialog under *Call routing* lists the last pages phone by
  phone: how many packets the switch sent, the address it sent them to, how
  many came back, and a verdict. *Silent: the audio went to a LAN address* is
  the NAT case above still happening — the phone sent nothing and its audio
  was sent to a private address while its SIP came from a public one — and
  the phone is what to look at: intercom mute, VAD, or a firmware that sends
  nothing until it hears something (STUN on the phone is the way round the
  last). *Audio flowed both ways* means the switch did its job and the phone
  received the packets and did not play them: speaker volume, or the
  intercom settings. `asterisk-doctor` reports the same verdict per paged
  handset under Paging. The switch console still has the raw view:
  `pjsip set logger on` and `rtp set debug on`, page once, and look at the
  paged leg's `c=` line and whether any RTP arrives from it.

  **Not** `account.N.auto_answer`. That is blanket auto-answer: the phone picks
  up every call, not every page, which is a desk phone that answers itself
  while its owner is out of the room.
- **The phone's own web password** — see below.

**Grandstream gets none of the four, and Fanvil gets only the page.** Grandstream configures by
numbered P-value and the numbers differ between families, so a wrong one is
stored against whatever setting that number happens to be; Fanvil does not
publish the parameter names at all. A name this project guessed at would read
as configured on the screen and do nothing on the phone. Set them on the
handset, or in an FDPS configuration group.

### The phone's own web password

Every device is issued one — twelve characters, generated, encrypted at rest,
and **different on every handset**. It is on that phone's **SIP details**,
under *Devices*, as *Phone's web password (user: admin)*.

It is shown even for a phone that provisions itself, which is the one case the
*SIP* password is deliberately withheld. Those are opposite: the SIP password
is hidden because nobody should ever need to read it — the file carries it —
and this one is shown because the file **sets** it, so that screen is the only
place anybody can learn what it now is.

This is why the starter templates left the admin password alone for so long. A
password set from a platform-wide value puts *one* password on every handset
the platform provisions, in a file any device on that network can fetch — so
learning one phone's is learning every phone's. One per device removes both
halves, and a fleet still on the vendor's factory password is worse than
either. `PHONE_ADMIN_PASSWORD` is superseded and no longer read.

**It becomes the phone's password when the phone next fetches, not before.** A
handset that has not provisioned since the password was issued still has
whatever it had. If it will not accept the new one, that phone has not fetched
yet — press *Save & restart phone* under **Keys**, or reboot it.

### A Yealink asks for a boot file first

A Yealink on **V81 or later does not ask for its `.cfg` file at all** to begin
with. It requests `<mac>.boot`, and then downloads only the configuration files
that boot file names in its `include:config <…>` statements. If the boot file
is missing it falls back to the common `y000000000000.boot`; if that is missing
too it goes on to the `.cfg`.

The endpoint answers `001565aabbcc.boot` with a real boot file — the version
header, and one `include:config` line naming whatever the device's template
generates:

```
#!version:1.0.0.1
## Dana desk -- generated by Skyway.
## The phone reads this first and then fetches whatever is included below.
include:config <001565aabbcc.cfg>
```

There is nothing to configure and nothing to add to a template. It is generated
from the same render the `.cfg` request uses, so a boot file can never name a
file the portal would not serve.

Two deliberate choices in it:

- **Serving a boot file is not a fetch.** It does not move *Last fetched* and it
  does not close the window. The handset has been handed a list and has not yet
  asked for what is on it, so recording a fetch would be a lie — and spending
  the window here would refuse the request that actually matters, which is the
  very next one. The serve is recorded on its own as
  `provisioning.boot_served`, so *boot file collected, configuration never
  asked for* is a state you can see in the activity log rather than a phone
  that looks like it never called.
- **`overwrite_mode` is not set.** At `1` the phone resets every parameter the
  file does not mention back to factory default. These templates deliberately
  leave things alone — the DECT pairing on a T58W, the Wi-Fi credentials, the
  admin password — and wiping those across a fleet to make one setting stick is
  not a trade to make on somebody's behalf.

**Before this existed** the request matched on the twelve hex digits in the
name, so `<mac>.boot` found the right handset and was answered with the
*configuration*. The phone read that as a boot file, found no `include`
statements, and downloaded nothing — while the portal recorded a 200, moved
*Last fetched* and closed the window behind it. Reported as *"reached out on a
factory default reboot, but it never grabbed the file"*, and there was nothing
on any screen to disagree with.

### A Polycom asks for a master file first

The same idea with different names, and it caught this platform the same way.
A VVX asks for `<mac>.cfg`, and that is **not** where its settings go: it is the
phone's *master file*, a list of the files to read. If there is none it asks
for the shared `000000000000.cfg`, and if that is missing too it starts with
what it already had.

The endpoint answers `0004f2aabbcc.cfg` with that list whenever the device's
template is a Polycom one:

```
<APPLICATION APP_FILE_PATH="sip.ld" CONFIG_FILES="phone-0004f2aabbcc.cfg" … />
```

The phone then fetches `phone-0004f2aabbcc.cfg`, which is the device's
configuration. There is nothing to configure. The list is behind the same
password as the file, is not counted as a fetch, and is recorded as
`provisioning.master_served`.

- **Not `<mac>-phone.cfg`**, the name the template gives the file when you
  download it: a Polycom keeps its user's own changes under that name.
- **The shared `000000000000.cfg` is answered "not found".** A name with no MAC
  address in it does not say which phone is asking.

**Before this existed** a VVX asking for `<mac>.cfg` was given its settings
where it looks only for a list, so it applied none of them, while the portal
recorded a good fetch. If you serve the files yourself, the downloaded bundle
does not include a master file: add one like the above for each phone.

### The file has to tell the phone where to come back to

This is the one that is easy to leave out and expensive to leave out.

**A vendor cloud redirects a handset once.** That is what RPS and FDPS are for:
the phone boots, asks the cloud, is told an address, and stores it. From then
on it uses what it stored, and most firmware never asks the cloud again unless
the phone is factory reset.

So a config file that does not write the server address down produces a phone
that provisions perfectly on the day it is installed and **then never checks
again**. An extension change, a new key layout, a rotated SIP password — none
of it reaches the fleet. Nothing reports a failure, because nothing failed. The
only symptom is a *Last fetched* date on the row that stops moving, which looks
exactly like a phone sitting quietly doing its job.

It is also the only way a phone set up **by hand or by DHCP option 66** ever
gets a credential. Those arrive knowing a URL and nothing else — and the moment
any handset on the account is registered with a vendor, the endpoint starts
asking *every* device on that account for HTTP authentication. Without this
block those phones are answered 401 for ever, having worked perfectly the day
before.

The five Yealink starters and the two Poly ones carry it. Of the rest:

- **Grandstream** configures by numbered P-value. Every other make here *names*
  the setting, so a name this project has wrong is simply ignored — but a wrong
  P-value is stored against whatever setting that number happens to be. Set the
  config server path, username and password on the phone, or add the P-values
  from Grandstream's own template for your model.
- **Fanvil** writes it too, as `{{autoprovision_fanvil}}` (the `<ap>`
  section) in the current dialect and `{{autoprovision_fanvil_legacy}}`
  (`AUTOUPDATE_CONFIG_MODULE`) in the older one: the address, the phone's own
  download credential, and a fetch at every restart. It used to be left to
  FDPS, which writes the address into the handset once, when it redirects it.
  Nothing said it again, and two X303Ws stopped fetching: restarts sent from
  the portal reached them and no request followed, so every change after
  that stayed in the portal. A phone holding a file from before this has to
  be pointed here once by hand, on its Auto Provision page, or factory reset
  so FDPS redirects it again. After that it keeps the portal's address.

**The address is written even when there is no credential.** An account served
through a window, or with *let phones fetch at any time* on, has no
provisioning credential at all — and on those a phone needs the address and
nothing else. Requiring a password too meant the block rendered empty, the file
told the handset nothing about where to fetch from, and a phone that had
provisioned once never came back. From every screen here that is
indistinguishable from a phone sitting idle.

**Blank is worse than absent.** These render to *nothing* when there is no
`PUBLIC_BASE_URL` or no provisioning URL for the account, rather than to an
empty value. A
parameter left out leaves the phone on what it already had; a parameter written
blank takes it away — the handset stores an empty address, asks nothing on
every later boot, and has already spent its one redirection at the vendor, so
there is no way to reach it again except by hand at whatever site it was posted
to. For the same reason, a template that uses the bare `{{provisioning_url}}`
on a deployment with no `PUBLIC_BASE_URL` is **refused** rather than rendered.

### Codecs

Picked per device, on the device's own dialog in the portal, and **in order**:
a switch answers an INVITE with the first codec both ends offer, so
`opus,ulaw` and `ulaw,opus` are two different phones. What the platform
defaults to, and how to install the Opus converter, is in
[asterisk-integration.md](asterisk-integration.md) — this is only about the
half that reaches the handset.

One choice reaches two places. It becomes the `allow=` line on that device's
PJSIP endpoint, which is what actually decides the call, and it becomes the
vendor block in that device's provisioning file, which is what makes the
handset *offer* them in the same order. Both are generated from one list
(`server/src/lib/codecs.js`) so they cannot drift apart. The switch is the
authority either way: a phone offering something nobody picked simply never
gets it answered.

The four built-in templates carry the right block already. A template you
**copied and edited** does not — an upgrade only replaces a starter row nobody
has touched, because overwriting your edits would undo decisions. Add
`{{codecs_yealink}}`, `{{codecs_polycom}}` or `{{codecs_grandstream}}` to your
copy; the editor's variable list offers them.

A codec a vendor has no stable parameter for is **left out of that vendor's
file** rather than guessed at — G.726 on Polycom, today. The generated file
says which, in a comment. A gap is recoverable; a wrong P-value is stored
against whatever setting that number happens to be on the firmware.

**Yealink reads its codec table two ways, and the file carries both.**
Firmware before V81 reads thirteen numbered slots — `account.1.codec.6.enable`
— where the number is the codec: 1 is PCMU, 2 PCMA, 5 G729, 6 G722, 13 opus.
V81 and later reads the same table by name — `account.1.codec.g722.enable`,
`.priority` — and takes a numbered line as the codec that slot has always
held, whatever `payload_type` says beside it. The release that wrote only
numbered slots, filled in the order chosen on the device, put opus in slot 1;
a T58W read slot 1 as PCMU and came up with the right codecs in the wrong
order. The block now writes each codec into the phone's own slot and then the
by-name lines, so whichever form a handset reads, it reads the order chosen.
If a Yealink shows the codecs but not the order, its file predates this: press
**Re-read**.

The two `park_keys_` variables are the exception to escaping: their value *is*
several lines of configuration, so they are substituted exactly as generated.
Every character in them comes from the orbit's own numbers, never from
anything anybody typed. See **Park keys** below.

The file name is a *single*-brace pattern, because that is how every vendor's
own documentation writes it: `{mac}.cfg`, `cfg{mac}.xml`, `{mac}-phone.cfg`.

**A placeholder that names nothing is refused when you save.** `{{sip_pasword}}`
would otherwise render as those literal characters, the phone would store them
as its password, and you would have a handset that will not register holding a
config file that looks entirely correct.

**Set the format.** It decides how a value containing `&` or `<` is escaped. An
unescaped ampersand in an XML config file makes the document unparseable, and a
phone that cannot parse its config file does not report an error — it ignores
the file and boots with the settings it already had, which looks exactly like
provisioning that has not been tried yet.

### Who owns a template

A model with no reseller is the **platform's**: offered to everybody, editable
only by the platform operator. One Yealink T54W template that every reseller
inherits, because it is the same handset.

A reseller can **Copy** any of those and change the copy, or add their own for
hardware the platform has never seen. Those are theirs alone — another reseller
inheriting a template they cannot edit and did not write is support they cannot
give.

Customers pick from what they are offered and write nothing.

### The starter templates

Seven ship with the platform. They are a head start, not an authority — each
says so at the top of the file it generates. Check one against the vendor's own
provisioning guide for your firmware before rolling it out to a fleet,
particularly:

- **Yealink T4x / T5x** covers both firmware families. Yealink moved the server
  settings between V80 and V81 and each family silently ignores the other's
  names, so the template carries both.
- **Yealink T58W / T58W Pro** is separate because the Android T5 series never
  ran firmware old enough to need the V80 names, and because three things on it
  are configured nowhere else. See below.
- **Yealink DECT bases** and **Yealink conference phones** differ from the desk
  phones only in what they have no keys for. Which handset takes which is in
  [yealink-models.md](yealink-models.md), along with what none of them do —
  notably that a DECT base registers to the switch and rings nothing until a
  handset is paired at the base itself.
- **Fanvil X / XU** is the `<sysConf>` XML dialect — the one the X303 series,
  the U series (X3U, X4U, X5U, X6U), the X7 and the V series speak natively,
  and the one the maintained open-source template sets ship for every
  current Fanvil. Earlier releases were the older `<VOIP_CONFIG_FILE>`
  dialect, which that firmware reads only in a compatibility mode that takes
  some elements and drops others: an X303W registered from it and ignored its
  keys, which from the desk looks like a phone that read half the file. A
  sysConf file is applied over the phone's running configuration, so the
  template carries only what the platform sets: the line, the codecs, the
  keys from *Devices → Keys*, and answering a page. `PhoneNumber` and
  `RegisterUser` are both the SIP username rather than the extension — the
  same trap as Yealink's `user_name`, and the same symptom: a handset refused
  with credentials that are entirely correct. TLS is `<Transport>3` in this
  dialect where the older one had 2, so the template reads
  `{{transport_fanvil_sysconf}}`. On TLS the phone is told to encrypt its
  audio (`MediaCrypto`, from `{{srtp_fanvil}}`), because the switch requires
  SRTP on a TLS endpoint: a Fanvil on TLS without it has every call, pages
  included, refused with **488 Not Acceptable Here**.
- **Fanvil X-S / X-G (older firmware)** is the older dialect kept as its own
  starter, for the X1, X2, X3, X3S, X3G, X4, X4G, X5S and X6 on their original
  firmware, which speak nothing else. **Which dialect a phone speaks is the
  root element of a configuration exported from its web page** (*System →
  Configuration → Export*): `<sysConf>` or `<VOIP_CONFIG_FILE>`. Point the
  device at whichever starter matches. DSS keys are not written in the older
  dialect.
- **Grandstream** configures by numbered `P` value and the numbers are not the
  same across every family. The ones used here are the same in the templates
  Grandstream publishes for the GRP260x, GRP261x to 267x and GXP213x to 217x,
  and include the port, the transport, encrypted audio and the voicemail
  number. The keys are written once somebody saves them, see
  [below](#line-keys). Where to fetch from next time is not written.
- **Polycom** names transports `UDPOnly` / `TCPOnly` / `TLS` rather than
  udp/tcp/tls, so the template reads `{{transport_polycom}}`, and says whether
  to offer (`{{srtp_offer_polycom}}`) and insist on
  (`{{srtp_require_polycom}}`) encrypted audio. Left out, a VVX given a port
  uses UDP, so one meant for TLS never registered. A VVX reads a list of files
  before its settings; the portal provides it, see
  [above](#a-polycom-asks-for-a-master-file-first).

#### What the T58W template leaves to the phone

Three things, each because nothing in the portal holds the answer and a guessed
one fails silently:

- **The DECT base.** A T58W has one built in and the Pro ships with a cordless
  handset. Pair it at the phone and set its line there — the parameters that
  bind a handset to a line differ by firmware.
- **The Wi-Fi radio.** SSID and passphrase are per site. Set them on the phone,
  or add `static.wifi.*` lines to a copy of the template for one customer.
- **Accounts 2 to 16.** The phone takes sixteen; the portal issues one
  credential per *device*, so a second line on the same handset is a second
  device with its own credential, added to a copy of the template as
  `account.2.*`.

What it does set, as every Yealink template does, is `account.1.srtp_encryption`
— from `{{srtp_yealink}}`, so it matches the transport the device was issued.
This is the same decision `pjsip.conf` makes, read from one place, and it is
worth understanding why it is not a fixed number: the switch offers SDES only
to a TLS endpoint, so a phone hardcoded to 0 on a TLS deployment answers an
encrypted offer with plain RTP, the call connects under optimistic encryption,
and **nothing on the handset or in the log says the audio was not encrypted**.
Hardcode 2 instead and every UDP phone on the platform stops being able to
place a call.

#### How they arrive

Each starter is offered **once**, recorded in `phone_model_starters`. After
that it is yours: edit it, disable it, delete it, and an upgrade will not
interfere. Deleting one is a decision and it stays made.

The flip side matters as much. A starter added in a later release *does* reach
an install that already has templates — before this was recorded, the load ran
only against a database with none at all, so every running system skipped it
forever and a newly shipped template existed nowhere.

An install upgrading from before the ledger is read the conservative way: the
three templates that shipped back then count as already offered, so anything
missing was deleted on purpose and stays deleted.

An unedited starter is also brought forward when the platform ships a
correction to it — but **only** when its text matches something this project
released. One parameter of your own and the row is yours, and is left alone.
Line endings and trailing spaces are not counted: a template saved from
Windows is the same template.

That applies to a **reseller's copy** of a starter as much as to the
platform's row. A copy nobody has edited holds no decision of the reseller's,
so it comes forward at the next restart like the original; a copy somebody
edited stays as they left it. (It did not always: a copy used to be frozen at
the release it was copied from, for good, which is how one fleet was
provisioned with no codec block and no admin password while every screen said
the phones were fine.)

An edited starter — the platform's or a copy — says so when opened: which
shipped version it is closest to, and the first lines added and removed, so
**Restore shipped template** is pressed knowing what it discards. What it
replaces is kept in the activity log. `scripts/phone-doctor.mjs` reports the
same standing for the model behind each phone.

---

## Testing a phone you do not have

A **virtual phone** does what a named make and model does when it is plugged
in: asks for its files by the names and in the order its maker documents, reads
them by that maker's rules, and says what the phone would then be and what is
wrong with it. There are about eighty models, covering every shipped template.

```bash
npm run virtual-phone -- --all                      # every shipped template on every model
npm run virtual-phone -- --model T46U               # one model, in full, on UDP and TLS
npm run virtual-phone -- --device 805ec0112233      # a real device here: what it would get now
npm run virtual-phone -- --device 805ec0112233 --model T54W
npm run virtual-phone -- --list                     # the models there are
```

On a server, run `--device` as the service account, from the checkout the
portal runs from, like the other scripts here. It is a rehearsal: it follows
the same rules as the real address and records nothing, so *Last fetched* does
not move and no refusal is written. Add `--http` to really fetch from the
portal's public address, which does count as a visit, and `--file` to see the
file with its passwords struck out. No password is printed.

Each check has one of four answers:

| | |
| --- | --- |
| **ok** | The file says it, the maker documents it, and the switch agrees |
| **PROBLEM** | The phone would not work |
| **warning** | It would work, but something is not as intended |
| **not known** | We could not confirm it from what the maker publishes |

Among the things it catches: a password that is not that phone's own, a line
number the model does not have, a second account pointed at another server, and
a setting that stops the phone ever fetching again.

*Not known* is never rounded up to *ok*. Fanvil publishes no list of the names
in its files, so nearly everything about a Fanvil is *not known*, even though
those templates came from working ones. The sources are listed at the top of
`server/src/data/phone-parameters.js`.

**What it cannot show.** It is a simulation built from the makers' published
documentation, not their firmware, so it cannot show a firmware bug, how the
screen really looks, or how the handset and speaker sound: try one real phone
of each family before a large roll-out.

### Plugging one in, from the portal

**Phone provisioning > Test phones.** Open the account, choose a make, a model
and a line, and press **Plug it in**. The page shows it ask for its files, read
them, register with the switch and come ready, with a drawing of a phone whose
screen and keys are what the file sets. Then:

- **Ring its extension from any phone.** It shows who is calling. Press
  **Answer**: it sends a tone and says whether sound arrived from the other
  end, and whether it was encrypted.
- **Call an extension, or \*97** for that line's voicemail, from the box under
  its screen. It rings that line's own phones and nothing more: no forwarding,
  no voicemail, no recording. That is for a test phone; plugged in as a real
  device it takes calls and does not make them.
- **Watch its lamps and voicemail light** change as they would on the desk.
- **Results** has the four answers above, **What it ignored** the settings the
  phone passes over or may pass over, and **Its files** the files themselves
  with the passwords hidden.

It unplugs itself after 10 minutes, or up to 30 if you choose. **Test** on a
row of the Devices page does the same for a device that is there already, and
**Test** beside Preview in the template editor tries the text on the screen
before it is saved. **Test every model** runs every shipped template on every
model and shows a table.

**A test phone is a device of its own**, with its own account on the switch and
a made-up MAC address. It is badged *Test phone* wherever it is listed. It is
not counted or billed, is not rung as part of a ring group or a queue, is never
sent to a maker's cloud, and is not offered for 911. It does ring when its own
line is called, along with that line's real phones. It is removed by its
**Remove** button, or by itself after 4 hours.

**What it will not do**

- *Take a real phone's place.* Plugging in a real device works only while that
  phone is off. If it comes back, the virtual one steps aside. A test phone is
  never in the way.
- *Call anybody outside.* It calls an extension on its own account that does
  not forward outside, or \*97. 911, 933, 988, 711 and every outside number are
  refused before anything is sent. The switch refuses them again: a test
  phone's account has a short dialplan of its own (`[testphone-N]`) with those
  extensions and \*97 in it and a recording for anything else. If the phone it
  rings has forwarding set on itself, the call is not followed there.
- *Work anywhere else.* Its SIP password is not shown, its file is not served
  over the network, and, where the switch is on the portal's own machine, the
  switch lets it sign in from that machine only. With the switch on another
  machine the portal cannot tell which address to allow, so that last part is
  left out.
- *Register anywhere else.* If a template points at another server, or signs in
  as somebody else, that is reported as a problem and it stops there.
- *Stay out of the call history.* Test calls are listed like any other, and a
  call to a line that records its calls is recorded.
- *Pile up.* An account can have 5 test phones and 3 plugged in at once, and
  the system 10. Restarting the portal unplugs them all.

**What it cannot show**, besides what is said above: it runs on the server
beside the switch, so it cannot find a fault in an office's internet, firewall
or router. It speaks G.711 only, and says so where the real phone would have
used something else. A colleague's phone with forwarding set on the handset
itself shows here as busy.

Administrators and technicians can test an account's phones; testing templates
and *Test every model* is for resellers and the platform. Nothing has to be
set up. If the switch is on another machine and cannot be reached at the
address phones use, `VIRTUAL_PHONE_SWITCH` in `server/.env` names it. With the
simulated switch, files are read and checked and nothing is plugged in.

The same check of every template runs in the tests
(`server/test/virtual-phone.test.js`), so a template change that breaks a model
fails them.

## Phones behind a router's SIP ALG

A SIP ALG is a router feature that rewrites SIP as it passes through, and it
finds SIP by port: 5060. When it misbehaves, the symptoms are specific and
look like a phone fault. A page connects on the paged phone and never on the
switch, so there is no audio and the paged phone's hang-up ends nothing. The
paged phone answers "100 Trying" and its "200 OK" only arrives after the page
is over. Hosted providers run their handsets off 5060 for this reason, which
is why their phones can page fine on a network where ours do not.

Turning SIP ALG off on the router is the real fix. When that is not possible,
or some gateways keep inspecting 5060 with the setting off, put the phones on
**UDP, alternate port** on the Devices page and Re-read them. That is plain
UDP on port 5080, which the ALG does not touch. The trunk stays on 5060.

The switch has to be listening on that port first. Once per server:

1. Add the `[transport-udp-alt]` block from
   `deploy/asterisk/pjsip-transports.conf` to
   `/etc/asterisk/pjsip.d/00-transports.conf`.
2. Open the port and restart Asterisk. A new transport needs a restart, not a
   reload:

   ```
   sudo firewall-cmd --permanent --add-port=5080/udp && sudo firewall-cmd --reload
   sudo systemctl restart asterisk
   ```

Until the block is there, the portal refuses the setting and says what to
add, because a phone given a port nothing listens on cannot register. A
different port is set with `SIP_PORT_UDP_ALT` in `server/.env`, and it must
match the block's `bind` line. `asterisk-doctor` reports devices on the
alternate port when the switch has no such transport loaded.

TLS also keeps SIP away from an ALG, but it needs a certificate the phones
trust and encrypted audio on both sides. The alternate port needs neither.

**Changing a phone's transport restarts it on save.** Re-read reaches a phone
over the transport its endpoint is set to. Once the switch has moved the
endpoint to the new transport, which happens within seconds of a save, a
Re-read goes out over a transport the phone is not using yet, and the phone
never hears it. So saving a new transport on a provisioned phone sends the
restart at once, over the old transport, before the switch changes. The
message after saving says whether it went. If it did not, restart the phone
by hand: until it fetches its new file, the switch cannot reach it.

## The company directory on the phone

An account can have its people and shared contacts put on its desk phones. It is
a setting on the Phone provisioning page, off until somebody turns it on, and
it is not part of any template: the few lines a make needs are added to the
file after the template has been rendered, so your own copies get them too. A
template that sets the phone's list itself is left alone. What each make does
with it, and what is different about Polycom, is in
[directory.md](directory.md#the-directory-on-desk-phones).

Reading the list is counted apart from reading settings, at ten times
`PROVISIONING_RATE_LIMIT`, so people looking up numbers cannot use up what a
phone needs to fetch its settings.

## Keys on the phone

The buttons beside a handset's screen. On every system anybody has used, this
is how a receptionist works: a lamp per colleague, lit when that person is on
a call, flashing when their phone is ringing, and pressed to call them -- or,
while it flashes, to answer the call ringing at their desk without leaving
their own.

Set them under **Devices -> Keys**. Three kinds:

| | |
|---|---|
| **Watch a colleague** | Lit when they are busy, flashing when they are ringing. Press to call, or press while flashing to answer their call |
| **Speed dial** | Dials a number. No lamp -- nothing is watched, so the key never lights |
| **One parking slot** | Lit when a call is waiting there. Press to collect it. To park a call, transfer it to the park extension |

Key 1 is the phone's own line and is left alone. The account's park orbit
fills whatever positions are left over, so adding a colleague on key 2 pushes
the orbit along rather than overwriting a slot -- the editor shows the finished
layout, because that is the part nobody can predict.

**A key that watches nothing is the failure to know about.** It sits dark, and
a dark key reads as a broken phone. Three ways to get one:

- the line was deleted, or its number changed. The editor says so against the
  key, and the key is left out of the generated file rather than written as
  something that will never light;
- the line has no handset. A line with nothing registered publishes no state,
  so no hint is generated for it -- deliberately, because a hint naming
  nothing reports the line idle for ever;
- the switch has not loaded the dialplan that carries the hints. `sudo
  asterisk -rx "core show hints"` lists them, and `sudo node
  scripts/asterisk-doctor.mjs` reports how many there are against how many
  there should be.

---

## Park keys

Parking is two features under one name, and a system that has the first
without the second is the one people complain about.

The first half is putting a call down: transfer it to `70` and Asterisk
announces the slot it landed in. The half that decides whether anybody
actually uses the feature is everybody else seeing that slot is busy —
otherwise parking a call means shouting a number across an office and hoping.

Every account is created with an orbit: park on **70**, slots **71 to 78**,
back to whoever parked it after three minutes. Change it, or add another,
under *Routing → Park groups*. An account that had those numbers taken already
was skipped and told so in the log, and one you delete stays deleted.

**And if that person does not answer either**, the caller goes to the
account's operator — wherever pressing 0 goes — rather than being cut off.
That is a setting per lot (*And if they do not answer*), because Asterisk's
own behaviour here is to hang up on them: it rings the parker once and, with
nobody home, drops a caller who has by then held for the full parking time.
An account with no operator set gets a spoken goodbye instead of silence.

### On the phones

The starter templates carry the keys. Each slot becomes one BLF key, so a
parked call is a lit button on every desk:

- **Yealink** — `linekey.N.type = 16`, starting at line key **2**. Type 16 is
  BLF, not type 10 (Call Park): type 10 parks a call and never lights, so
  there is no way to see anything is waiting. Line key 1 is left alone because
  it is the phone's own account. Set `PARK_KEY_START` in `server/.env` to move
  the whole block along if something else already sits on key 2.
- **Polycom** — `attendant.resourceList.N` with `type="automata"`. That type
  is the one nobody sets and the one that matters: it tells the phone the
  thing it is watching is a park orbit, so pressing a lit key collects a call.
  **Do not press an unlit one during a call.** The phone then transfers the
  call to the slot, and on this switch a slot's number only collects: tried on
  Asterisk 22, the caller hears that there is no call there and is cut off.
  Transfer to the park extension (`70`) instead. A Fanvil slot key transfers
  in the same way.
- **Poly Edge E** — the same list with `type="normal"`, so a press during a
  call puts it on hold and dials the slot, and nobody is cut off.
- **Grandstream** — a slot is a Busy Lamp Field key and parking is a Call Park
  key pointed at the park extension. Monitored Call Park, the obvious choice
  for a slot, is not used for the reason given for the Polycom.

A handset has eight to sixteen keys. An orbit with more slots than that still
works — the extra slots are dialable — but nobody can see them, which is why
the default is eight.

### On the switch

Everything about parking is `res_parking.conf`, and this is worth knowing
before you hand-edit anything. Loading that file registers the park extension,
each slot **and a hint per slot** directly into the account's dialplan
context. The generated `extensions.conf` deliberately carries none of them.

That is not tidiness. res_parking refuses to build a lot whose extensions
another registrar already owns — and anything in `extensions.conf` is owned by
`pbx_config` — and it builds every lot on the switch in a single pass that it
abandons on the first refusal, removing the lots it had already built. So one
account's park extension written into the dialplan does not duplicate that
account's parking. It disables parking for **every account on the platform**,
with one line in the log at load time as the only trace.

Two settings carry the lamp:

| | |
|---|---|
| `parkinghints=yes` | res_parking defaults this to **no**. With it off no slot publishes any state, a phone subscribing to 71 is told there is no such extension, and every park key stays dark for ever while parking itself works perfectly |
| `parkext_exclusive=yes` | The lot owns its own park extension, so a call parked on one account cannot land in another account's slots |

There is no `parking reload`. The module is `res_parking.so`, and
`scripts/sync-asterisk.mjs` issues `module reload res_parking.so` whenever the
file changes. To check the state of it:

```
sudo asterisk -rx "parking show"          # the lots the switch actually built
sudo asterisk -rx "core show hints" | grep park:   # what a phone can watch
sudo node scripts/asterisk-doctor.mjs     # both of the above, explained
```

The doctor reports three things separately, because they fail separately: the
orbits configured here, the orbits the switch is running, and whether any slot
is watchable at all.

### In the portal

*Live calls* draws every slot of every orbit, occupied or not, with who is
waiting and how long they have left. A list of parked calls could not answer
"does this account even have an orbit", and an empty list could not be told
from a switch that did not answer — so the slots come from the database and
only the occupancy comes from the switch.

---

## Line keys

*Devices → a phone → **Keys*** lists twenty buttons, "Button 1" to "Button
20", whether or not anything is on them. Twenty rather than only the assigned
ones because a list of three keys cannot tell anybody which button on the desk
is which. `PHONE_BUTTON_COUNT` changes the number.

**Button 1 is the phone's own line and the editor will not let you have it.**
Not a house rule — a key written over it takes the line away, and the phone
then cannot place a call at all.

Each button can be:

- **Speed dial** — a colleague, their mailbox, an IVR, a hunt group, an
  advanced hunt group, a page group, one of the account's numbers, or digits
  you type (a mobile, the head office, a supplier).
- **Busy lamp field** — a colleague's line, lit when they are on a call and
  flashing when their phone rings. Pressing it while it flashes **answers that
  call at your desk**.
- **Remote line** — the same lamp, but pressing it always calls them. The
  difference is one field and it is the whole behaviour on the desk, so they
  are two kinds rather than a checkbox.
- **Monitor a mailbox** — somebody else's, lit when they have a new message.
  **Yealink only**, and the editor says so beside the option: a Polycom does
  not subscribe for message-waiting on a mailbox it does not own, so the key
  is left off that phone rather than shipped watching the wrong thing.
- **Hunt group / advanced hunt group sign in and out** — one key, lit when
  you are signed in. "Hunt group" is a ring group here and "advanced hunt
  group" is a queue.
- **Call pickup** — a specific extension's call, any call in a pickup group,
  any group you are in, or any call on the account.
- **Park**, into the account's orbit, and **monitor a park slot** — lit when
  a call is sitting in it.
- **Access code** — any dial sequence you type, for something this list does
  not cover.
- **Call record**, which sends the account's on-demand recording code.
- **Page a group**, with the code it dials shown on the key.
- **Night mode**, lit when the account is on its after-hours routing.

A key stores **what it points at**, not a number. Renumber a hunt group and
every key that pointed at it follows; the alternative is a button that goes on
dialling 600 and reaches whatever took that number next.

### Keys that would not work are not written

Three things have to line up for a key to light — the switch publishes the
state, the phone is told to watch it in that vendor's syntax, and the thing
still exists — and **every one of them fails silently**. A key that cannot
work is left out of the file and flagged in the editor instead:

- pointing at something that has since been deleted;
- a lamp on a line with no handset (the switch publishes no hint for one,
  deliberately: a hint naming nothing reports that person idle for ever);
- a mailbox watch on a phone whose vendor cannot do it.

Shipping those anyway would produce a dark button, which from the desk is
indistinguishable from a broken phone and sends whoever investigates to the
wrong place entirely.

**Fanvil keys** are written in the sysConf dialect as `<Fkey>` entries: key 1
is the line (`Type 2`, `SIP1`), a watched key is a memory key with Fanvil's
`bb` subtype (a BLF that dials when idle and blind-transfers mid-call, which is
also how a park key and a park slot behave on the desk), and anything else is
a speed dial (`f`). A mailbox watch is a speed dial into the mailbox with no
lamp — the phone's message key watches only its own. The pickup of a flashing
colleague's call is the line's `PickupNum`, written once, rather than a field
on each key. The keys are written three ways, because the phone families spell
the place their keys live differently and each ignores the spellings it has
not got: `<dssSide>` for the side keys of the U series and the X7, `<internal>`
for the DSS keys of the X1S, X303 and V series, `<SidekeyConfig1>` for the
X3U. A phone that has two of them shows the same keys in both places.

**If a Fanvil takes the file and still shows no keys**, export its
configuration from the web page (*System → Configuration → Export*), find the
element under `<dsskey>` that holds an `<Fkey index="1">`, and compare its name
with the three above. A fourth spelling is a copy of the template with that
element's name in place of one of them, and a note here.

**Grandstream keys** are set by numbered `P` value, and the numbers differ
from one model to the next. A wrong one is not rejected: the phone stores it
against whatever setting that number happens to be. So:

- the numbers come from the configuration templates Grandstream publishes, for
  the GXP2130, 2135, 2140, 2160 and 2170, the GRP2602 to GRP2604 and the GRP2610
  to GRP2670 (`server/src/data/grandstream-keys.js`). **They have not been tried
  on a real phone.** Try one phone of each model before saving keys on the rest;
- a phone is told nothing until its model is known: from what it says when it
  fetches, or else from the one chosen on the device (*Which one*). The Keys screen says
  when it is not, and what each position is called on the phone's own page
  (*VPK 5*, *MPK 1*);
- **only keys somebody has pressed Save on are sent.** Keys chosen for a
  Grandstream before the portal could send them stay off the phone, and the
  Keys screen says which, because by now somebody may have set those keys on the
  phone by hand. Saving sends them and writes over what is there;
- a key taken off is written as *None*. A phone that had something of its own
  on that key does not get it back;
- answering a flashing colleague's call uses one prefix for the whole account
  (`**`), written once when there is a lamp to answer;
- a key that sends tones during a call may also need *Enable sending DTMF via
  specific MPKs* turned on at the phone;
- a mailbox watch is a speed dial into the mailbox, with no lamp. Extension
  boards are not written.

A **night mode** key is the one kind that can be perfectly wired and still
change nothing: with no after-hours destination chosen, pressing it sets the
account closed and lights the lamp while every call carries on to wherever it
normally goes. So the key names its destination — "While closed, callers go to
Reception (2000)" — and where there is none, offers to set one up from that
screen rather than sending anybody off to find the form in Settings.

---

## The provisioning URL

**The file is the credential.** It contains the handset's SIP password in the
clear, because the phone has to be able to read it. Anybody who can fetch one
can register as that phone and place calls billed to that customer. And the
request arrives with no session attached — a phone booting for the first time
has nothing to sign in with. So four things stand in the way, and it is worth
knowing what each is for.

**1. The token.** 32 random hex characters, in the path, one per account. Not
guessable, and **permanent**: it is issued once and there is no way to reissue
it or switch it off.

That is a deliberate loss. Rotating used to be the revocation — the answer to a
token that ended up in a screenshot, a support ticket or a captured DHCP lease.
What it also did, every time, was invalidate the copy of this address held in
the vendor's cloud for every phone registered through RPS or FDPS, *and* the
copy written into each handset by the file it fetched. Both stop resolving at
once, in every phone on the account, at sites nobody can reach — and nothing
reports it, because nothing has failed yet. It surfaces weeks later as a
handset that was factory reset and came up blank, by which time the rotation is
nobody's first suspicion.

What stands in its place is **4** below: the credential is what the endpoint
actually checks, and it can be reissued for one phone without touching anybody
else.

**2. The MAC has to be one this account owns.** The file name is matched against
the handsets on that account and nothing else. A name with no MAC in it, a MAC
belonging to another customer, and a MAC nobody has entered all get the same
404 saying nothing about which.

**3. ~~The window.~~** Gone. An account with a provisioning URL serves its
phones **whenever they ask**, and there is no switch for it.

There used to be one, on by default: a phone was served only while somebody had
pressed **Open** beside it, and the window shut the moment it fetched. One
phone, one file, one chance. That is a good rule for an installer standing at a
desk and the wrong one for every phone this platform is actually built for. A
handset redirected here by RPS or FDPS boots when it is *unboxed*, or when
somebody who is not you factory resets it — a moment nobody chose and nobody is
watching. A window it happened to arrive outside of was a phone that came up
blank at a customer site, with nothing on any screen saying why.

Understand what this means: **the URL hands out SIP passwords continuously to
anything that knows it.** That is now the permanent condition of every account
with a URL, and **4** is what stands in the way.

**4. Per-phone credentials.** Optional HTTP username and password for the fetch
itself. Yealink, Polycom and Grandstream all accept them embedded in the
provisioning URL (`https://user:pass@host/prov/…/`), which is how you give one
to a phone that has never been configured. Worth setting whenever the URL is
permanently available.

A phone that has one is **held to it**: a missing or wrong password is a 401
whatever else is true of the account. That is the point of it, and it is why
registering a handset with a vendor's cloud gives it one. With the token
permanent and the window gone, this is the only one of the four that can still
be changed — so it is the one to use.

**The account credential is not the same thing.** There is a second credential,
one per account, and it exists because both Yealink clouds and Fanvil's FDPS
keep the download password on a *server entry* or *configuration group* — one
per URL, and therefore one per customer. There is nowhere in their model to put
a per-phone password, so that is what the cloud hands out and what the portal
must accept.

It is a **key, not a gate**. A handset the cloud has never heard of — one
configured by hand, or set up by an installer inside a window — was never told
it and has no way to learn it, so it is still served by its window. Requiring it
of every phone on the account refused all of those the moment the first Yealink
or Fanvil was registered, with nobody having touched a phone; **that was a bug
and is fixed.** Read it, create it or clear it under **Phone provisioning →
account credentials**. Clearing it does not reach the vendor: any handset the
cloud is still redirecting keeps being sent the old password until you register
it again.

Every fetch, and every refusal, is written to the activity log with the source
address and what the phone said it was. **Last fetched** on the phone's row is
the only record that a handset ever collected its file — a blank there beside a
phone that is not working tells you it never asked, which is a different problem
from a bad config.

### HTTPS is required

Provisioning over plain HTTP is refused, not warned about. `PROVISIONING_ALLOW_HTTP=true`
overrides it for a lab network you control, must never be set on anything
carrying real calls, and the portal refuses to start in production with it on.

A deployment behind a **Cloudflare Tunnel** passes this check with nothing
extra: Cloudflare's edge answers 443 itself (no inbound port on your host is
involved), and the scheme the phone actually used arrives in `X-Forwarded-Proto`
or Cloudflare's own `CF-Visitor`, either of which the portal accepts. If a
request over an `https://` URL is still refused, something between the edge and
the portal is rewriting the scheme — `curl https://your-portal/prov/_check`
reports exactly what arrived and what to fix. A phone fetching the `https://`
provisioning URL through the tunnel counts as encrypted; one asking over plain
HTTP is still refused. See §9 of
[docs/cloudflare-tunnel.md](cloudflare-tunnel.md) for the two edge settings
worth flipping and how to verify from outside.

### If you serve the files yourself

Everything above applies, and it is on you rather than on the portal:

- **HTTPS**, not HTTP.
- **Not browsable.** Turn directory indexing off. A phone asks for exactly one
  file name and never needs a listing; an index is a list of every MAC on the
  network with a password beside each.
- **Restrict it** by source address, or put it on a management VLAN that is not
  reachable from the internet.
- **Delete each file** once its phone has taken it.

Either way, rotating a device's SIP password under **Devices → SIP setup →
Rotate password** invalidates whatever is in an already-served file, so it is
how you recover from one having been exposed. Regenerate and re-serve
afterwards.

### Where a SIP password is, and is not, shown

The portal will not print a device's SIP password when nothing needs a human to
type one — a handset with a working provisioning template, and an app install.
The first reads its credential out of the file it fetches; the second is handed
one when somebody signs in. The button on those rows reads **SIP details**
rather than SIP setup, and shows everything except the password: the username,
the registrar, the extension, the transport and the codecs, which is what that
screen is for once nobody is copying from it.

This is enforced by the server, not hidden by the page — the password is not in
the response at all, so it is not on the wire, in the browser, or in anything
that logs a response body.

Two things deliberately still work:

- **A phone whose model has no usable template still shows its password.** It
  provisions nothing, so somebody has to configure it by hand, and withholding
  the credential would take away the only thing that could get it working. The
  test is whether the template can actually render, not whether a model is set.
- **Rotate password still works on every device**, because cutting off a lost
  or stolen handset must never be blocked. On a self-provisioning device the
  new secret is not read back — the phone picks it up when it next fetches its
  configuration, or the app when it next signs in.

---

## A softphone, by scanning a code

A softphone somebody installs themselves has no file to fetch, so its settings
are typed in: a long name, a long password, a server, a port and a transport.
For **Linphone** (free, on iPhone, Android, Windows, macOS and Linux) there is
a code to scan instead.

**Devices → the softphone's row → Scan to set up.** It is there for a device of
the kind *Softphone* that has no provisioning template and is switched on.

1. **The 911 address comes first.** The dialog shows the address a 911 call from
   this softphone gives the dispatcher, or says in red that there is none, with
   a button to set it. A softphone is the one kind of device that is somewhere
   else tomorrow, so it also says that the address does not follow it. It does
   not refuse to go on without one: the settings could be typed in anyway, and
   then nothing would have been said.
2. **Show the code.** In Linphone, choose *Scan QR code*. On a computer choose
   *Provisioning link* (or *Remote provisioning URL*, in the advanced settings)
   and paste the address shown under the picture.
3. The dialog says when the settings were fetched and from which address, and
   whether the softphone is registered.

For any other softphone, **Type the settings instead** opens the same details
as **SIP setup**. Nothing here claims to work with other programs: Zoiper,
Groundwire and the like either have no scanner for a file of ours or need an
agreement with their maker.

**What is in the picture.** An address on this portal, `/prov/app/<code>`, and
not the password. The address

- works once, for ten minutes, and only until another code is made for that
  device, its password is rotated, it is switched off, it is given to somebody
  else, or the login or the line of whoever has it is switched off;
- is answered over HTTPS only, and only to Linphone. The phone's ordinary
  camera opens it in a browser, and a chat fetches it to draw a preview; those
  get a page that says to open it in Linphone, and the code stays good;
- is kept as a fingerprint, so neither the database, a backup nor the activity
  log holds one that could be used.

Making a code, using one and ending one are in the activity log
(`device.setup_code_made`, `device.setup_code_used`, `device.setup_code_ended`).
The people who can make one are the people who can read the device's password
under **SIP setup**: an account administrator, staff, and somebody whose device
it is. A person's own web page does not have it.

**If the wrong person scanned it,** rotate the password under **SIP setup**.
That cuts off whoever has it, and a code still out ends with it.

Things to know:

- Linphone's file has no way to say "add an account". If the app already has
  one, the first one there is replaced.
- Scanning again after a password change works, in the same app.
- Linphone has to be running to ring. A mobile phone that has put it to sleep,
  an iPhone above all, may not ring, because this switch has no way to wake
  somebody else's app. The company's own app can be woken; see
  [mobile-softphone.md](mobile-softphone.md).
- The portal needs `PUBLIC_BASE_URL` set to its https address and
  `SIP_REGISTRAR_HOST` set. When something is missing the dialog says which.
- A softphone set to the WebSocket transport cannot be set up this way; choose
  TLS.

This was checked with Linphone's own library (version 5.2, its command-line
program) against Asterisk 22: registering over TLS with encrypted sound and
over UDP, calling, starting again without asking for the file again, and
scanning a second time after a rotated password. The phone apps use the same
library and were not tried on a real phone here; try one before telling a whole
office.

---

## What the refusals mean

**"No provisioning template is set"** — the device has no model. The message
names the one that matches the make already recorded on the handset, when
there is one.

**"No MAC address"** — the file would have no name the phone will ask for. It
is on the label underneath the phone; entering it with or without colons makes
no difference.

**"Not on an extension"** — the file would give the phone a blank line to dial
from. Assign it a line under **Users** first.

**"No registrar address is configured"** — `SIP_REGISTRAR_HOST` is unset in
`server/.env`, so the phone would be told to register to nothing. This one
affects every phone on the platform, not just this handset.

**Is the phone reaching us at all?** One command answers it, and it is the
first thing to run when a handset comes up unconfigured:

```bash
npm run provisioning-log          # last 24h; pass a number for other windows
```

Every request a phone has made, newest first, in this machine's timezone —
served or refused, with the reason and the phone's own User-Agent. **Nothing at
all** is itself the answer: the handset is not reaching the portal, so the
problem is the provisioning URL on the phone or the network between them, not
anything in here.

**Last fetched is older than the last time you tried.** The phone is almost
certainly reaching the portal and being refused — look at its row, which now
says *"asked 2 minutes ago — refused"* with the reason.

It is no longer the window — an account with a URL serves its phones whenever
they ask, and there is nothing to have shut. So look at the **credential**: if
this handset has one of its own and the phone is not presenting it, every fetch
is a 401. The row says which, and the two cases have different answers.

**The phone says the provisioning credentials are invalid.** The portal answered
401, so look at which credential it was asking for. On the phone's row,
*refused* reading **"wrong or missing provisioning credentials"** means this
handset has one of its own and what it presented did not match — reissue it
under the phone's **Credentials** and put the new password on the handset, or
clear it — with no credential of its own the phone is served by the account's,
or by the URL alone.

If the phone has *no* credential of its own and is still refused, that is the
account credential being treated as a gate — the bug described under
[The provisioning URL](#the-provisioning-url), fixed in this release. Before the
fix, registering a single Yealink or Fanvil minted an account credential and
every other phone on the account began reporting exactly this, unprompted. To
confirm on an unpatched deployment:

```sql
SELECT d.label, d.mac_address,
       CASE WHEN d.provisioning_user = '' THEN 'NONE' ELSE 'own' END AS device_cred,
       d.redirect_status, d.refused_reason
  FROM devices d JOIN tenants t ON t.id = d.tenant_id
 WHERE t.provisioning_user != '' AND d.status = 'active' AND d.mac_address != '';
```

A row with `device_cred = NONE`, an empty `redirect_status` and that refusal
reason is a phone being asked for a password nothing could have given it.

**A 500 rather than a 401 is a different problem entirely** — the response body
says `SECRET_KEY does not match…`, and it means the encryption key changed under
a database written with the old one. Voicemail PINs and trunk passwords will be
failing too — set `SECRET_KEY` back to the key that wrote the database, or
restore `data/secret.key`.

**The phone fetched the file and nothing changed.** The commonest cause by
far, and it is silent by design: **a phone ignores a parameter it does not
recognise.** A config file written for one firmware family downloads perfectly
on another, applies nothing, and reports no error.

Check the firmware first, before suspecting the credentials — the phone tells
you in its User-Agent, which is on the **Last fetched** column (hover for the
full string). Yealink split its parameter names at V81:

| | V80 and earlier | V81 and later |
|---|---|---|
| server | `account.1.sip_server_host` | `account.1.sip_server.1.address` |
| port | `account.1.sip_server_port` | `account.1.sip_server.1.port` |
| transport | `account.1.transport` | `account.1.sip_server.1.transport_type` |

The shipped Yealink template now carries **both**, so each firmware takes the
half it understands. If you wrote your own, do the same — the cost is a few
duplicate lines and the alternative is a handset that looks provisioned and is
not.

Two more worth ruling out on a file that fetched but did nothing:

- **The first line must be exactly `#!version:1.0.0.1`** on a Yealink, with no
  blank line, comment or byte-order mark ahead of it. Without it the whole file
  is discarded.
- **A phone only re-reads when told.** After changing a template, press
  **Re-read** or reboot the handset; most phones also apply nothing if the file
  is byte-identical to the one they already have.
- **On a Yealink, check what it actually asked for.** A V81+ handset requests
  `<mac>.boot` before its `.cfg`. A `provisioning.boot_served` in the activity
  log with no `provisioning.served` after it is a phone that took the list and
  never came back for what was on it — so the fault is between the two
  requests, not in the file: the handset rejected the boot file (a byte-order
  mark or a proxy rewriting the body would do it) or never made the second
  call. `provisioning.served` alone, with no boot entry, is a pre-V81 handset
  and entirely normal.

**A model in use cannot be deleted.** Deleting would set those devices' model
to nothing and leave a fleet that can no longer be regenerated — discovered the
next time one is factory-reset. Disable it instead: same effect, reversible.

**The phone asked and got a 404.** Look at the activity log: every refusal is
recorded with why. `provisioning.window_closed` is a phone asking outside its
window — press **Open** and let it try again. `provisioning.unknown_device` is a
MAC nobody has entered, which usually means a typo in one or the other.
`provisioning.not_ready` is the portal being unable to build the file, and the
entry carries the same reasons the *Not ready yet* list shows.

**"Re-read" says the phone is not registered.** It is not a fault: a NOTIFY can
only reach a phone the switch has a registration for, and it tells the handset
to fetch from a URL it must already hold. A phone in that state has to be given
the URL some other way first — that is what the window and the four approaches
above are for.

**"the PJSIPNotify action is not available".** The switch has no
`res_pjsip_notify.so`. The portal tries to load it itself and retry, so seeing
this sentence at all means the load was refused too — and the rest of the
message now quotes the switch, which tells you which of these it is:

- *"Permission denied"* from **both** actions — the `[portal]` AMI user has
  neither `system` nor `command`. Add `system` to its `write=` line in
  `manager.conf` (the shipped file already has it; a hand-edited one may not),
  then `sudo asterisk -rx "manager reload"`.
- *"Module not found"* / *"Unable to load module"* / *"declined to load"* —
  two different causes that Asterisk words identically over AMI. **Check the
  config file first**, because it is the one that survives a rebuild:

  **`/etc/asterisk/pjsip_notify.conf` is missing.** `res_pjsip_notify.so` reads
  that file when it loads and **declines to load at all** if it is absent — not
  a warning, not a module that starts with no presets; it stops, and the
  `PJSIPNotify` AMI action is never registered. So a switch with the module
  built and switched on reports it as unavailable, somebody rebuilds Asterisk,
  restarts, and gets the same sentence back. This repository ships the file:

  ```bash
  sudo cp deploy/asterisk/pjsip_notify.conf /etc/asterisk/
  sudo asterisk -rx "module load res_pjsip_notify.so"
  ```

  The portal uses nothing in it — it sends the Event header directly over AMI —
  so the file only has to exist and parse.

  **The module really is absent.** Only if the file above is already there:

  ```bash
  ls /usr/lib*/asterisk/modules/ | grep notify
  ```

  Nothing back means it was never built. On a packaged Asterisk it ships in
  `asterisk-modules`. On a source build, in the Asterisk source tree:

  ```bash
  sudo make menuselect     # Resource Modules -> res_pjsip_notify, Save & Exit
  sudo make -j"$(nproc)" && sudo make install
  sudo systemctl restart asterisk
  ```

  Then add `load => res_pjsip_notify.so` to `modules.conf` if `autoload=no`.

  `node scripts/asterisk-doctor.mjs` distinguishes the two for you.
- *"AMI is not connected"* — a switch problem, not a module one. Run
  `node scripts/asterisk-doctor.mjs`.

**This breaks one button, not provisioning**: phones still fetch their files
normally, they just cannot be told to go and read one.

---

## Setting up DHCP option 66

The one-line version, for the two servers people actually run.

**ISC dhcpd** (`/etc/dhcp/dhcpd.conf`):

```
option tftp-server-name code 66 = text;
option tftp-server-name "https://portal.example.com/prov/<token>/";
```

**dnsmasq**:

```
dhcp-option=66,"https://portal.example.com/prov/<token>/"
```

Scope it to the VLAN the phones are on rather than setting it estate-wide: the
option is handed to every device that asks, and there is no reason for a laptop
to be told where the phone configuration lives.

A per-account token means one option per customer network, which is the right
shape — a shared value across customers would let any phone on any of those
networks ask for another customer's handsets, and only the unknown-MAC check
would stop it.
