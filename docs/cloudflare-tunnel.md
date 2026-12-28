# Running the portal behind a Cloudflare Tunnel

For a host whose ISP blocks inbound 80 and 443.

Read the first section before doing anything else — it decides whether most of
the rest applies to you at all.

---

## 0. Inbound and outbound are different problems

A Cloudflare Tunnel solves exactly one of them.

`cloudflared` makes an **outbound** connection from your host to Cloudflare and
holds it open. Requests arriving at Cloudflare for your hostname are then sent
back down that connection. So the internet can reach a service on your machine
without any inbound port being open.

That is the *only* thing it does. It cannot make an outbound connection from
your host work, because outbound connections do not go through it.

| What | Direction | Needs the tunnel? |
|---|---|---|
| Somebody opening the portal | inbound | **yes** |
| Telnyx POSTing a webhook | inbound | **yes** |
| A customer clicking a quote link | inbound | **yes** |
| Telnyx fetching a fax document to send | inbound | **yes** |
| The portal sending mail through SES | outbound | **no** |
| The portal calling the Telnyx API | outbound | **no** |
| `git pull`, `npm ci`, `dnf update` | outbound | **no** |

### Your outbound 443 is not blocked

If it were, you could not have run `scripts/update.sh` — it does `git pull`
and `npm ci`, both over HTTPS on 443. Every successful update is a proof that
outbound 443 works from that host.

What is almost certainly blocked is **inbound** 80 and 443, which is the
ordinary ISP policy for discouraging servers on a connection, and which is
exactly what a tunnel is for. Note that inbound SIP on 5060 is evidently *not*
blocked — handsets and scanners reach it — so this is a well-known-ports
policy rather than a general block.

Prove outbound to SES in one command:

```bash
curl -sS -o /dev/null -w 'SES reachable, HTTP %{http_code}\n' \
  https://email.us-east-2.amazonaws.com/
```

A `404` or `403` is a **pass** — you reached Amazon and it declined an
unsigned request to `/`. A hang or "Failed to connect" is a fail, and would
be the first evidence any of us has seen that outbound 443 is filtered.

**So: the email service needs nothing from the tunnel.** Configure SES as in
`server/.env.example` and use Settings → Email delivery to prove it.

---

## 1. What the tunnel is carrying

Four things, and it is worth knowing all of them because three are easy to
forget until a customer hits one.

**The portal itself.** Sign-in and every screen.

**Telnyx webhooks.** Number and port events arrive as POSTs. Without them the
portal only learns about changes on its sweep, minutes later.

**Quote links.** A quote email contains a link the customer clicks to accept.
It is built from `PUBLIC_BASE_URL`, and it is opened from the customer's
machine, not yours.

**Outbound fax media.** Telnyx *fetches the document from your server* when
sending a fax. If that URL is not reachable from the public internet, the fax
is accepted and then fails at the carrier.

## 2. What the tunnel cannot carry

**SIP and RTP.** Cloudflare Tunnel is for HTTP; it does not carry UDP 5060 or
the RTP media ports. Your switch already takes SIP directly on 5060 and must
go on doing so — nothing in this document changes that, and pointing a tunnel
at Asterisk will not work.

This is the split to hold in your head: **the phone system is reached
directly, the web portal is reached through Cloudflare.**

---

## 3. Install cloudflared

```bash
sudo dnf -y install https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-x86_64.rpm
cloudflared --version
```

## 3b. Locally managed or remotely managed?

There are two kinds of tunnel, and **almost everything in §4–§6 applies to only
one of them.** Sections 4, 5 and 6 below describe a *locally managed* tunnel:
created from the CLI, configured by a YAML file on the host, routed with
`cloudflared tunnel route dns`. A tunnel created in the Cloudflare dashboard and
installed with the connector command it hands you is *remotely managed*: it
keeps its ingress rules at Cloudflare, and **ignores config files completely.**

Which one you have, on a host where `cloudflared` is already running:

```bash
systemctl cat cloudflared | grep -iE 'ExecStart|config'
```

| `ExecStart` contains | Kind | Where the routing lives |
|---|---|---|
| `--token` or `--token-file` | remotely managed | the dashboard, §3b below |
| `--config <path>`, or neither | locally managed | that file, or `/etc/cloudflared/config.yml` |

For a remotely managed tunnel, the whole of §4, §5 and §6 is inapplicable:
there is no `cert.pem`, no `config.yml` to write, and `route dns` has nothing to
authenticate with. Adding or changing a hostname is:

> Zero Trust → Networks → Tunnels → your tunnel → **Configure** → **Public
> Hostname** → *Add a public hostname*. Subdomain and domain on the left,
> Type `HTTP` and URL `127.0.0.1:80` on the right. Saving it **also writes the
> DNS record**, proxied, flattened at the apex if you left the subdomain blank.

No restart: the connector picks up config changes live. Skip to §7.

The trap this table exists to prevent: a remotely managed tunnel on a host that
*also* has a leftover `~/.cloudflared/config.yml` from some earlier attempt.
That file is inert — but every `cloudflared` subcommand still parses it before
running, so a typo in a file that does nothing will break unrelated commands
with a YAML error, sending you off to fix routing in the one place that cannot
affect it. If the tunnel is token-run, delete the config file rather than repair
it.

## 4. Authenticate and create the tunnel

> Locally managed tunnels only — see §3b.

```bash
# Opens a browser link; pick the cloudpathway.org zone.
cloudflared tunnel login
```

That writes **`cert.pem`** into the home directory of whoever ran it —
`~/.cloudflared/cert.pem`. Copy it somewhere both you and root can find it,
before doing anything else:

```bash
sudo mkdir -p /etc/cloudflared
sudo cp ~/.cloudflared/cert.pem /etc/cloudflared/
sudo chmod 600 /etc/cloudflared/cert.pem
```

### Why that copy is not optional

There are **two** credentials here and they are easy to confuse, because only
one of them ever appears in the config file:

| File | What it is | Used by |
|---|---|---|
| `cert.pem` | your Cloudflare **account**, and permission to change this zone | `tunnel create`, `route dns`, `tunnel delete` |
| `<UUID>.json` | the **tunnel's own** credential | `cloudflared` at runtime, and the only one named in `config.yml` |

`cloudflared` looks for `cert.pem` in `~/.cloudflared` and `/etc/cloudflared`,
in that order — and under `sudo`, `~` is **root's** home, not yours. So
`cloudflared tunnel login` as yourself followed by `sudo cloudflared tunnel
create` sends the second command looking in `/root/.cloudflared`, where there
is nothing, and it fails with:

```
Cannot determine default origin certificate path. No file cert.pem in
[~/.cloudflared ~/.cloudflare-warp ~/cloudflare-warp /etc/cloudflared ...]
Error locating origin cert: client didn't specify origincert path
```

Putting it in `/etc/cloudflared` means every later command finds it whether or
not you reach for `sudo`, which is the only reliable answer — the alternative
is remembering which subcommands need root (none of them do, for their own
sake) and which need your login (all of the API ones).

If you have already hit this: the copy above fixes it retroactively. Nothing
needs redoing.

```bash
# Creates the tunnel and writes its credentials file.
cloudflared tunnel create phonesystem
```

That prints a UUID and the path to a credentials JSON. Note both.

```bash
sudo cp ~/.cloudflared/<UUID>.json /etc/cloudflared/
sudo chmod 600 /etc/cloudflared/<UUID>.json
```

## 5. Configure it

> Locally managed tunnels only. A token-run tunnel has no config file — §3b.

> **There can be two of these, and they do not talk to each other.**
> `cloudflared` looks for `config.yml` in `~/.cloudflared` first and
> `/etc/cloudflared` second. Run as yourself it finds the one in your home; the
> systemd service runs as root with `--config /etc/cloudflared/config.yml`. So
> a host with both has a config you edit and a config that runs, and editing
> the wrong one produces the worst possible symptom: the file plainly says what
> you want, `systemctl restart cloudflared` reports success, and nothing
> changes. Keep one. If `~/.cloudflared/config.yml` exists, delete it once
> `/etc/cloudflared/config.yml` is right.
>
> Which one is live:
>
> ```bash
> systemctl cat cloudflared | grep -iE 'ExecStart|config'
> ```

`/etc/cloudflared/config.yml`:

```yaml
tunnel: <UUID>
credentials-file: /etc/cloudflared/<UUID>.json

ingress:
  - hostname: portal.cloudpathway.org
    service: http://127.0.0.1:4000
  # Every tunnel needs a catch-all, and it must be last.
  - service: http_status:404
```

Pointing straight at the portal on 4000 rather than at nginx: with a tunnel,
TLS terminates at Cloudflare, which is the only job nginx was doing in §5 of
the deploy guide. Keep nginx if you want it for other reasons — point the
tunnel at `http://127.0.0.1:80` instead — but it is no longer load-bearing.

The portal believes `X-Forwarded-For` from a proxy on the same machine
(`TRUST_PROXY`, unset by default: loopback and private networks), so the
address cloudflared passes on becomes the client address. That matters: the
sign-in rate limiter and the API's per-address ceiling are per address, and
the audit log records it. A visitor reaching port 4000 directly is not
believed about anything, whatever header it sends.

## 6. Route the hostname

> Locally managed tunnels only. For a token-run tunnel, saving the public
> hostname in the dashboard already did this — §3b.

```bash
cloudflared tunnel route dns phonesystem portal.cloudpathway.org
```

No `sudo`: this is an API call to Cloudflare, not a local change, and it needs
your `cert.pem` rather than root. See §4 if it cannot find one.

This creates the DNS record for you, as a **proxied** CNAME to
`<UUID>.cfargotunnel.com`.

> **This one must be orange-clouded.** That is the opposite of the rule for
> `sip.cloudpathway.org`, which must be grey — DNS-only — because Cloudflare's
> proxy carries HTTP and not SIP. A tunnel hostname only resolves to anything
> useful *through* the proxy. Two records on one zone with opposite settings,
> and getting either backwards breaks a different half of the system.

## 7. Run it

```bash
sudo cloudflared service install
sudo systemctl enable --now cloudflared
systemctl status cloudflared
```

Check it from somewhere that is not your network:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://portal.cloudpathway.org/api/health
```

## 8. Point the portal at its public name

In `server/.env`:

```ini
PUBLIC_BASE_URL=https://portal.cloudpathway.org
CORS_ORIGIN=https://portal.cloudpathway.org
```

```bash
sudo systemctl restart phonesystem
```

Both matter and they fail differently. A wrong `PUBLIC_BASE_URL` sends quote
links and fax media URLs somewhere the customer or the carrier cannot reach —
and the portal cannot tell, because it is fine from where it is standing. A
wrong `CORS_ORIGIN` refuses the browser, which at least fails loudly.

## 9. Serving 443 — you already are

A point that saves a lot of head-scratching: **nothing on your host ever
listens on 443, and nothing needs to.** For a proxied hostname, Cloudflare's
edge answers both 80 and 443 itself. TLS terminates at the edge with a
certificate Cloudflare issues and renews; the request then travels down the
tunnel — which is its own encrypted connection — and is handed to the portal
on the loopback as plain HTTP. Your ISP blocking inbound 443 is irrelevant,
because no inbound connection ever happens.

So "set up the tunnel for 443" is not a configuration change. If
`http://portal.cloudpathway.org` works through the tunnel today, then
`https://portal.cloudpathway.org` almost certainly works already. Prove it:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://portal.cloudpathway.org/api/health
```

What is left is making HTTPS the *only* door, which matters twice over here:
the portal carries sessions, and `/prov/…` hands a phone a config file with a
SIP password in it.

**1. Redirect plain HTTP at the edge.** Cloudflare dashboard → your zone →
SSL/TLS → Edge Certificates → **Always Use HTTPS: on**. A phone or browser
that asks on port 80 is redirected before it reaches you.

**2. How the portal knows a tunneled request was encrypted.** `cloudflared`
adds `X-Forwarded-Proto` carrying the scheme the visitor actually used at the
edge, and the portal runs with `trust proxy` on — so a request that arrived at
Cloudflare over HTTPS *counts as HTTPS*, even though the last hop to the
loopback is plain HTTP. The provisioning endpoint's refusal of plaintext works
correctly through the tunnel with no exception needed.

Which means:

**3. `PROVISIONING_ALLOW_HTTP` must not be set.** It was only ever the lab
switch. Behind the tunnel it buys nothing — https requests already pass — and
the only requests it would admit are the plaintext ones, which are exactly the
ones that must be refused. The portal now refuses to start in production with
it on.

Verify the provisioning door from outside, both ways:

```bash
# Nonsense token over https: 404. The request got past the transport check
# and was refused for its token -- which is the pass.
curl -sS -o /dev/null -w '%{http_code}\n' \
  https://portal.cloudpathway.org/prov/00000000000000000000000000000000/test.cfg

# Same over http: 301/308 (Always Use HTTPS) or 403. Anything but a config
# file is the pass.
curl -sS -o /dev/null -w '%{http_code}\n' \
  http://portal.cloudpathway.org/prov/00000000000000000000000000000000/test.cfg
```

### If `/prov/…` returns 403 over an https URL

This is the one failure worth knowing in advance, because the message used to
send people hunting a certificate problem that does not exist. Ask the portal
what it saw:

```bash
curl -sS https://portal.cloudpathway.org/prov/_check
```

It reports the scheme the portal believes the request used, both proxy headers
verbatim, and what to do about it. `"would_serve": true` means phones can
provision over that path.

`"x-forwarded-proto": "http"` on a request you made over https means a hop
between Cloudflare and the portal rewrote it — almost always an **nginx in
front of the app**, left over from when nginx was the TLS terminator. The
default `proxy_set_header X-Forwarded-Proto $scheme;` reports *nginx's own*
loopback hop, not the visitor's. Fix it there:

```nginx
# Pass through what Cloudflare said the visitor used, falling back to the
# local scheme only when there is no upstream header.
proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;
proxy_set_header CF-Visitor        $http_cf_visitor;
```

then `sudo nginx -t && sudo systemctl reload nginx`.

The portal also reads Cloudflare's own **`CF-Visitor`** header, which is set at
the edge and which nothing in between has a reason to rewrite — so in most
cases this now works without touching nginx at all. It is reconciled once, in
middleware, ahead of every route, so `req.secure` is right for the whole
application rather than for provisioning alone. That matters beyond phones:
**HSTS is only sent over HTTPS**, so a deployment whose `X-Forwarded-Proto`
said `http` was serving every page of the portal without it.

It is only ever used to *grant*: a request Cloudflare says was plain http is
still refused, so is a malformed header, and with `trust proxy` off it does
nothing at all.

Worth fixing at the hop anyway. `/prov/_check` reports `scheme_taken_from`, so
a header your deployment is quietly rewriting stays visible instead of hiding
behind the correction that compensates for it.

The cleanest arrangement, if nginx is no longer doing anything else, is to
point the tunnel straight at the portal (`service: http://127.0.0.1:4000`) and
take the extra hop out entirely.

Do **not** reach for `PROVISIONING_ALLOW_HTTP` here. It would also admit
genuinely plaintext requests — the ones that must be refused — and the portal
refuses to start in production with it set.

**One caveat for the phones themselves.** A handset fetching over HTTPS has to
trust the certificate Cloudflare's edge presents, and to check it, the phone's
clock has to be roughly right. Yealink firmware ships a CA bundle that
includes the roots Cloudflare uses, and syncs time by NTP before
provisioning — the templates set `{{ntp_server}}` for exactly this reason. If
a phone fetches fine by URL from a browser but never provisions, its date is
the first thing to suspect: TLS validation fails silently on a phone that
thinks it is January 2016. A phone with "Only Accept Trusted Certificates"
disabled will skip the check entirely, which works but gives up the protection.

---

## 9b. A second hostname on the same tunnel

The website at `cloudpathway.org` and the portal at `portal.cloudpathway.org`
share one tunnel. There is nothing to duplicate: **a tunnel carries hostnames,
not sites.** One `cloudflared`, one connection, as many public hostnames as you
like.

What routes between them is the **Host header**. `cloudflared` passes it
through untouched, so if the tunnel points at nginx on port 80, nginx picks the
`server` block whose `server_name` matches — exactly as it would for two sites
on a normal public IP. The tunnel is invisible to that decision.

> **Prefer a subdomain to the apex** unless something specifically requires the
> bare domain. This section uses `cloudpathway.org` because that is the address
> people type, but the root of a zone is the one name that usually already
> carries records — MX for mail, an A record for whatever answers there today —
> and a CNAME cannot legally coexist with them. Cloudflare's flattening papers
> over that, but it is still the only edit here with a blast radius beyond the
> hostname being added. `info.cloudpathway.org` costs nothing and cannot break
> mail. Everything below applies unchanged: name the subdomain instead, and
> ignore the apex paragraphs.

Three edits, in this order.

**The ingress rules.** `/etc/cloudflared/config.yml`:

```yaml
tunnel: <UUID>
credentials-file: /etc/cloudflared/<UUID>.json

ingress:
  - hostname: portal.cloudpathway.org
    service: http://127.0.0.1:80
  - hostname: cloudpathway.org
    service: http://127.0.0.1:80
  - hostname: www.cloudpathway.org
    service: http://127.0.0.1:80
  # Still last, still required.
  - service: http_status:404
```

All three point at the same nginx. Rules are matched **top down, first match
wins**, and the catch-all has to stay at the bottom — a rule after it is dead.

Do **not** set `httpHostHeader` on any of these. It rewrites the Host on the
way to the origin, which is the one field nginx is routing on: set it and both
hostnames arrive looking identical, and whichever `server` block nginx picks
first answers for everything.

`sudo systemctl restart cloudflared` after editing.

> Dashboard-managed tunnel instead of a config file? Same idea: Zero Trust →
> Networks → Tunnels → your tunnel → **Public Hostnames** → *Add a public
> hostname*, twice. That also writes the DNS, so skip the next step.

**The DNS.**

```bash
cloudflared tunnel route dns phonesystem cloudpathway.org
cloudflared tunnel route dns phonesystem www.cloudpathway.org
```

Again no `sudo` — see §4. If a record for the name already exists (an old A
record for the website, say), add `--overwrite-dns`; it refuses rather than
clobbering by default.

`route dns` needs only `cert.pem` and the tunnel name — it never reads the
ingress rules. But `cloudflared` parses its config file before running *any*
subcommand, so a YAML error blocks even the commands that do not care:

```
error parsing YAML in config file at ...: yaml: line 6: mapping values are
not allowed in this context
```

To create the records while the config is still broken, hand it an empty one:

```bash
cloudflared --config /dev/null tunnel route dns phonesystem cloudpathway.org
```

The tunnel itself still needs the file fixed — this only unblocks DNS.

If `cloudflared tunnel login` was never run on this host — a tunnel created in
the dashboard and installed with a token has no `cert.pem` at all — there is
nothing to fix locally. Add the records by hand instead: **DNS → Records → Add
record → CNAME**, name `@` and `www`, target `<UUID>.cfargotunnel.com`, proxy
**on**. That is precisely what `route dns` would have written.

The apex is a CNAME, which is not normally legal at the root of a zone —
Cloudflare flattens it, so this works where it would not at another registrar.
Both records must be **orange-clouded**, for the same reason
`portal.cloudpathway.org` is: a `cfargotunnel.com` target only means anything
*through* the proxy.

**The nginx blocks.**

```nginx
# Anything whose Host matches no block below. Without this, nginx falls back to
# the first block in the file, and one of the two sites quietly starts
# answering for hostnames nobody configured -- including scanners hitting the
# server by IP.
server {
    listen 80 default_server;
    server_name _;
    return 444;
}

server {
    listen 80;
    server_name cloudpathway.org www.cloudpathway.org;

    root /var/www/cloudpathway.org;
    index index.html;
    # A static site, and a document root on disk: refuse server-side scripts
    # outright, so a .php file that ever lands here is never run, even after
    # php-fpm is installed for something else.
    location ~* \.(php[0-9]?|phtml|phar|pht|phps|cgi|pl|asp|aspx|jsp|cfm)(/|$) { return 404; }
    location / { try_files $uri $uri/ =404; }
}

server {
    listen 80;
    server_name portal.cloudpathway.org;

    # Nothing in the portal is a server-side script; the portal refuses these
    # too, and this stops them before they reach it.
    location ~* \.(php[0-9]?|phtml|phar|pht|phps|cgi|pl|asp|aspx|jsp|cfm)(/|$) { return 404; }

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        # Not $scheme -- see the X-Forwarded-Proto note above. nginx's own hop
        # is plain http, and reporting that loses HSTS and breaks provisioning.
        proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;
        proxy_set_header CF-Visitor        $http_cf_visitor;
        proxy_http_version 1.1;
        proxy_set_header Upgrade    $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

### No https redirect in nginx

The usual `return 301 https://$host$request_uri;` block belongs to a server
that terminates its own TLS. This one does not: `cloudflared` speaks **plain
http to the origin, always**, so nginx would redirect a request that is
*already* https at the edge, Cloudflare would follow it back down the tunnel as
http again, and the browser would give up after twenty hops. Cloudflare is
doing TLS; nginx should just answer.

### Prove which half is wrong

The single most useful command here, because it tests nginx's name routing with
Cloudflare entirely out of the picture:

```bash
curl -sS -H 'Host: cloudpathway.org'        -o /dev/null -w 'site   %{http_code}\n' http://127.0.0.1/
curl -sS -H 'Host: portal.cloudpathway.org' -o /dev/null -w 'portal %{http_code}\n' http://127.0.0.1/
```

Two different, sensible answers means nginx is right and anything still broken
is DNS or ingress. Both the same means nginx is not distinguishing them — check
`server_name`, and check nothing is setting `httpHostHeader`.

Then from outside:

```bash
curl -sSI https://cloudpathway.org | head -1
curl -sS -o /dev/null -w '%{http_code}\n' https://portal.cloudpathway.org/api/health
```

### `PUBLIC_BASE_URL` does not change

It stays `https://portal.cloudpathway.org`. It is the address the *portal*
builds links from — quote links, fax fetches, and the "set your password" link
in a welcome email — and none of those belong on the marketing site. Pointing
it at the apex would send every new user to a page that knows nothing about
them.

## 10. Point Telnyx at it

In the Telnyx portal, set the webhook URL for your connection and number
orders to:

```
https://portal.cloudpathway.org/api/webhooks/telnyx
```

Deliveries are signature-verified against `TELNYX_PUBLIC_KEY`, so set that
too or every one is refused. Notices of mail that came back arrive at
`/api/mail-webhooks/telnyx` or `/api/mail-webhooks/amazon` ([Telnyx](telnyx-email.md),
[Amazon](amazon-ses.md)) and need nothing more from the tunnel.

---

## Checking the whole thing

```bash
# The portal, from outside.
curl -sS https://portal.cloudpathway.org/api/health

# Outbound to SES, which the tunnel is not involved in.
curl -sS -o /dev/null -w '%{http_code}\n' https://email.us-east-2.amazonaws.com/

# The switch, which is not behind the tunnel and must not be.
sudo asterisk -rx "pjsip show transports"
```

Then in the portal: Settings → Email delivery sends a test message and prints
what SES said.

## When something is wrong

**The portal is unreachable but `cloudflared` is running.** Check the ingress
hostname matches the DNS record exactly, and that the catch-all is last in the
list — an entry after it is never reached.

**Quote links go nowhere.** `PUBLIC_BASE_URL` is wrong or still the old value;
it is read once at start, so it needs a restart.

**Faxes are accepted and then fail.** Same cause. Telnyx fetches the document
from `PUBLIC_BASE_URL`, so a value that only works on your LAN produces a fax
that looks sent and never arrives.

**Handsets stop registering after any of this.** Nothing here should touch
that — but check `sip.cloudpathway.org` is still a grey-cloud A record to the
switch's real address. It is the one record on the zone that must not be
proxied.

**A new hostname shows a Cloudflare login screen, or a terminal.** The public
hostname's **Type** is `SSH`, not `HTTP`. This is what happens when you take an
existing SSH entry and rename it rather than adding a new one — it keeps its
service and answers under the new name.

Changing the Type back to HTTP is only half of it. Browser SSH requires a Zero
Trust **Access application**, and an Access application is bound to the
*hostname*, not to the service behind it — so it keeps intercepting after the
Type changes, and your public website sits behind a login. Check **Access →
Applications** for one covering the name, and delete it or repoint it at the
hostname you actually want gated. While you are there, note that renaming the
SSH entry also removed your SSH route; add it back as its own hostname.

**`nginx: [warn] conflicting server name "..." on 0.0.0.0:80, ignored`.** Two
server blocks claim the same name on the same port. nginx keeps the first it
loads and silently discards the other — so which site answers is decided by
filename order in `conf.d/`, which is not a decision anybody made. `nginx -t`
still passes and the reload still succeeds; this is a warning that behaves like
an error. Find both and delete one:

```bash
grep -rn 'cloudpathway' /etc/nginx/nginx.conf /etc/nginx/conf.d/
```

Usually it is a block left inside `nginx.conf` from an earlier attempt,
duplicating one in `conf.d/`. Keep the `conf.d/` copy: `nginx.conf` is replaced
by package upgrades and `conf.d/` files are not.

**A site block exists, looks right, and the tunnel gets the other site.**
Check what it listens on. A block carried over from a directly-served setup
often has only `listen 443 ssl;` — and `cloudflared` delivers plain http to
port **80**, so that block is never consulted through the tunnel. The request
falls through to whatever is default on 80. Add `listen 80;`; the tunnel needs
nothing on 443.

**One name works and another 404s.** Three places have to agree on a hostname —
the Cloudflare public hostname, the DNS record it wrote, and `server_name` in
nginx — and they are edited in two different systems. A 404 from the catch-all
block means DNS and ingress agree but nginx was never told that name.
