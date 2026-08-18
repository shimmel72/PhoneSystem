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

1. **Phone provisioning → Add a phone model**, or use one of the three that
   ship with the platform (Yealink T4x/T5x, Grandstream GRP26xx/GXP21xx,
   Polycom VVX).
2. On each handset under **Devices**, set **Provisioning template** and the
   **MAC address**.
3. **Turn it on** under *Provisioning URL*. Copy the address.
4. Put that address in the phone — by hand once, by DHCP option 66, or through
   the vendor's redirection service. Where the setting lives is on each model's
   notes: Yealink calls it *Auto Provision → Server URL*, Grandstream
   *Config Server Path*, Polycom *Provisioning Server*.
5. Press **Open** beside the phone and plug it in. It fetches, configures
   itself, and the window closes behind it.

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
| **Vendor redirection** (Yealink RPS, Polycom ZTP, Grandstream GDMS, Snom SRAPS) | anywhere in the world | an account with the vendor, MACs registered with them |
| **SIP NOTIFY `check-sync`** | for a phone already provisioned | the phone registered, and already holding the URL |

**Recommendation.** Use DHCP option 66 where you control the network — it is
free, it takes one line, and a phone plugged in anywhere on that LAN comes up
configured. Use the vendor's redirection service for phones you ship to a
customer site you do not control; it is the only true out-of-the-box path, and
it is worth the account you have to open with each vendor. Type the URL by hand
for the occasional one-off.

**Re-read** in the portal is the fourth row. For a phone that is registered and
already provisioned, it sends a SIP NOTIFY telling the handset to check for
changes, which makes it fetch again within seconds. That is as close to pushing
as anything gets — and note what it is not: the NOTIFY carries no settings, so
it does nothing for a phone that has never been provisioned. Most phones only
reboot if something actually changed, and one with check-sync switched off
answers "OK" and ignores it, which looks identical from this end. The portal
reports what it sent, not what the phone did.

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

Three ship with the platform, loaded once on a database that has none. They are
a head start, not an authority — each says so at the top of the file it
generates. Check one against the vendor's own provisioning guide for your
firmware before rolling it out to a fleet, particularly:

- **Yealink** moved the transport setting between firmware families. The
  template uses the V84 name.
- **Grandstream** configures by numbered `P` value and the numbers are not the
  same across every family. Check them against the XML configuration template
  Grandstream publishes for your exact model.
- **Polycom** names transports `UDPOnly` / `TCPOnly` / `TLS` rather than
  udp/tcp/tls, so the template leaves that attribute out rather than
  substituting a value the phone would silently reject. A VVX also wants a
  master `000000000000.cfg` on the server listing which files to read.

Deleting a starter template is a decision, and an upgrade will not put it back.

---

## The provisioning URL

**The file is the credential.** It contains the handset's SIP password in the
clear, because the phone has to be able to read it. Anybody who can fetch one
can register as that phone and place calls billed to that customer. And the
request arrives with no session attached — a phone booting for the first time
has nothing to sign in with. So four things stand in the way, and it is worth
knowing what each is for.

**1. The token.** 32 random hex characters, in the path, one per account. Not
guessable. **New URL** issues a fresh one and the old address stops resolving
immediately, which is how you revoke a token that ended up somewhere it should
not have — a screenshot, a support ticket, a DHCP lease somebody captured. Every
phone still pointed at the old address stops being able to re-fetch, which is
the point.

**2. The MAC has to be one this account owns.** The file name is matched against
the handsets on that account and nothing else. A name with no MAC in it, a MAC
belonging to another customer, and a MAC nobody has entered all get the same
404 saying nothing about which.

**3. The window.** This is the one that matters most, and it is on by default. A
phone is served only while you have pressed **Open** beside it, for
`PROVISIONING_WINDOW_MINUTES` (60 by default) — **and the window closes the
moment it fetches**. One phone, one file, one chance. An installer needs the
handset to be able to fetch for the next few minutes; nothing needs it to be
able to fetch next March.

*Let phones fetch at any time* turns that off, account-wide. Turn it on for a
DHCP-based deployment, where phones re-read their file on every boot and a
closed window makes a factory-reset handset come up blank. Understand what it
means: the URL then hands out SIP passwords continuously to anything that knows
it. Pair it with per-phone credentials.

**4. Per-phone credentials.** Optional HTTP username and password for the fetch
itself. Yealink, Polycom and Grandstream all accept them embedded in the
provisioning URL (`https://user:pass@host/prov/…/`), which is how you give one
to a phone that has never been configured. Worth setting whenever the URL is
permanently available.

Every fetch, and every refusal, is written to the activity log with the source
address and what the phone said it was. **Last fetched** on the phone's row is
the only record that a handset ever collected its file — a blank there beside a
phone that is not working tells you it never asked, which is a different problem
from a bad config.

### HTTPS is required

Provisioning over plain HTTP is refused, not warned about. `PROVISIONING_ALLOW_HTTP=true`
overrides it for a lab network you control and should never be set on anything
carrying real calls.

Note what this means for a deployment behind a **Cloudflare Tunnel on port 80**:
phones will be refused. The tunnel needs to terminate TLS for the hostname in
`PUBLIC_BASE_URL` before handsets can provision through it.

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
