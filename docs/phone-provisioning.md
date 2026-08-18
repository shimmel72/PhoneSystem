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
3. **Download all** gives you a `.tar` with one file per phone. Unpack it into
   the directory your provisioning server serves.
4. Point the phones at that server. Where that setting lives is on the model's
   notes — Yealink calls it *Auto Provision → Server URL*, Grandstream
   *Config Server Path*.

The tab tells you which phones are ready and what each of the rest is waiting
for. That is the number worth watching: a handset with no MAC or no template
looks completely normal on the device list.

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

## Serving the files

**The file is the credential.** It contains the handset's SIP password in the
clear, because the phone has to be able to read it. Anybody who can fetch it
can register as that phone and place calls billed to that customer.

So, on whatever serves them:

- **HTTPS**, not HTTP. A provisioning URL on port 80 puts every SIP password on
  the account onto the wire in the clear.
- **Not browsable.** Turn directory indexing off. A phone asks for exactly one
  file name and never needs a listing; an index is a list of every MAC on the
  network with a password beside each.
- **Restrict it** if your phones are on a network you control — by source
  address, or on a management VLAN that is not reachable from the internet.
- **Delete each file** once its phone has taken it, if your provisioning server
  can be told to. Most redirect-based systems (Yealink RPS, Polycom ZTP) will
  do this.

Rotating a device's SIP password under **Devices → SIP setup → Rotate password**
invalidates whatever is in an already-served file, so it is also how you recover
from one having been exposed. Regenerate and re-serve afterwards.

> The portal does **not** serve these files to phones itself. That would mean an
> unauthenticated endpoint handing out SIP passwords to anything that asked with
> the right URL, and getting that safe needs decisions about your network that
> the portal cannot make for you. Downloading and serving them yourself keeps
> that boundary where you can see it.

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
