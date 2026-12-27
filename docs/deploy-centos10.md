# Deploying on CentOS Stream 10 with Asterisk 22

A working install on one host: the portal behind nginx with TLS, Asterisk 22
beside it, AMI on loopback between them.

Read [asterisk-integration.md](asterisk-integration.md) first if you want to
know *why* any of the Asterisk half is shaped the way it is — this document is
the how, on this distribution.

If your ISP blocks inbound 80 and 443, read
[cloudflare-tunnel.md](cloudflare-tunnel.md) instead of §5: the portal is
reached through a tunnel and the switch still takes SIP directly, which
changes the nginx and DNS steps and nothing else.

Mail has its own guide — [amazon-ses.md](amazon-ses.md) — because most of the
work is in the AWS console and in DNS rather than on this host.

> **On the name.** "CentOS 10" is CentOS Stream 10. There is no CentOS Linux
> 10; the rebuilds are AlmaLinux 10 and Rocky 10. Everything here applies to
> all three and to RHEL 10 — only the repository you enable for extra packages
> differs.

Written against CentOS Stream 10 (Coughlan), `platform:el10`, Asterisk 22.8.2,
SELinux enforcing. The application half — preflight, the first administrator,
sign-in, the generated Asterisk configuration — is verified. The
distribution-specific half is from documented behaviour of each component, not
from a run on that host, so treat package names and module availability as the
things to check rather than assume.

---

## 0. Decide the shape first

Two decisions change the rest of the work, so make them now.

**Where Asterisk gets its configuration.** The portal offers realtime (Asterisk
reads the portal's database directly over ODBC) or generated flat files.
Realtime is the better answer and it is *not* the one to start with on EL10 —
see [§7](#7-configuration-realtime-or-files). **Start with generated files.**

**Whether the portal and Asterisk share a host.** This guide assumes yes,
because AMI then binds to loopback and never crosses a network. Splitting them
is fine; you will need AMI over a private interface or an SSH tunnel, and
`AMI_HOST` changes accordingly.

---

## 1. Host preparation

```bash
sudo dnf -y update
sudo dnf -y install git nginx policycoreutils-python-utils
# better-sqlite3 is a native module. A prebuilt binary is used where one
# exists; these are what it falls back to when there is not one.
sudo dnf -y install gcc-c++ make python3
```

### Node 24

The app pins Node 24 (`.nvmrc`, and `engines` in `package.json`). Check what
the distribution offers before reaching for a third-party repo:

```bash
dnf list nodejs --showduplicates | tail
```

If 24 is not there, NodeSource is the usual route:

```bash
curl -fsSL https://rpm.nodesource.com/setup_24.x | sudo bash -
sudo dnf -y install nodejs
node -v   # expect v24.x
npm -v    # expect 11.x
```

Another major version will install and run — npm only warns — but the native
module is compiled against one ABI, and a Node upgrade underneath it is the
failure that reports an error never mentioning Node versions. `npm run doctor`
checks exactly this, and is worth running after any Node change.

### A service account

```bash
sudo useradd --system --home-dir /opt/phonesystem --shell /sbin/nologin phonesystem
sudo mkdir -p /opt/phonesystem
sudo chown phonesystem:phonesystem /opt/phonesystem
```

---

## 2. Install the application

```bash
sudo -u phonesystem git clone https://github.com/shimmel72/PhoneSystem.git /opt/phonesystem/app
cd /opt/phonesystem/app

sudo -u phonesystem npm ci                 # dev deps included: vite builds the SPA
sudo -u phonesystem npm run build          # builds the SPA into web/dist
sudo -u phonesystem npm prune --omit=dev   # now drop them
sudo -u phonesystem npm run doctor         # node, npm, python, native ABI
```

The order matters. vite is a devDependency, so `npm ci --omit=dev` first
leaves you with nothing to build the interface with — install everything,
build, then prune. `web/dist` is what the server serves and it survives the
prune. The `prestart` hook rebuilds the interface if it is missing, which on a
pruned install cannot work, so the systemd unit in §4 sets `SKIP_WEB_BUILD=1`
rather than leaving it to fail and warn on every restart.

---

## 3. Configuration

```bash
sudo -u phonesystem cp server/.env.example server/.env
sudo -u phonesystem chmod 600 server/.env
sudo -u phonesystem openssl rand -hex 32   # paste into JWT_SECRET
sudo -u phonesystem vi server/.env
```

The settings that matter on a real host:

```ini
NODE_ENV=production
PORT=4000
JWT_SECRET=<the 32-byte hex you just generated>
DEMO_MODE=false
CORS_ORIGIN=https://portal.example.com
DB_PATH=/opt/phonesystem/data/phonesystem.db

# Used by quote links, fax delivery emails and outbound fax media URLs.
# HTTPS, and reachable from outside — a carrier fetches from it.
PUBLIC_BASE_URL=https://portal.example.com

ASTERISK_DRIVER=ami
AMI_HOST=127.0.0.1
AMI_PORT=5038
AMI_USER=portal
AMI_PASSWORD=<a real secret>
SIP_ROOT_DOMAIN=sip.example.com
# Each account gets <slug>.${SIP_ROOT_DOMAIN} as its SIP domain, and NOTHING
# CREATES DNS FOR IT. Unless you have a wildcard A record for
# *.${SIP_ROOT_DOMAIN} pointing here, that name resolves nowhere and every
# handset provisioned from the portal's credentials fails to register with
# perfectly correct credentials -- the switch never hears the attempt, so its
# log is empty too.
#
# Set this to a hostname that does resolve to this machine. The portal then
# prints it as the server for phones to register to, and keeps the per-account
# name as the SIP domain only. asterisk-doctor.mjs checks both.
#
# A BARE HOSTNAME. No scheme, no port, no path -- "pbx.example.com", not
# "sip:pbx.example.com:5060". A handset takes this as a host and builds the
# SIP URI itself, so anything else fails inside the phone with
#
#   Unable to create proxy address
#
# which names neither this setting nor the value. The portal strips what it
# can and tells you what it stripped, on the credentials screen and at boot,
# but the field is easier to read when it is what you meant. Ports live in
# SIP_PORT_UDP / SIP_PORT_TLS below, because they differ per transport.
SIP_REGISTRAR_HOST=

# Point these at Asterisk's own spool, not at the portal's data directory --
# the portal reads what the switch writes. See §6 for the permissions.
VOICEMAIL_DIR=/var/spool/asterisk/voicemail
RECORDINGS_DIR=/var/spool/asterisk/monitor
FAX_DIR=/var/spool/asterisk/fax

# Mail, through Amazon SES's API. The secret is never transmitted -- each
# request is signed -- and it goes over 443 rather than 587, which a good many
# hosting networks throttle. Ordinary IAM keys, scoped to ses:SendRawEmail and
# nothing else. MAIL_FROM must be an address SES has verified, or it refuses
# the message and names the From address rather than the setting.
#
# Any other provider: set SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASSWORD
# instead. SES is chosen first when both are configured.
#
# Once the portal restarts, Settings -> Email delivery sends you a test and
# prints what the mail server replied. Do that before you rely on it: nothing
# else reports a wrong credential, and the first symptom otherwise is a fax
# that arrived overnight and was never emailed on. A brand new SES account is
# in the sandbox and can only send to addresses you have verified -- request
# production access before real customers are meant to receive anything.
SES_REGION=us-east-2
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...
MAIL_FROM=Skyway <no-reply@example.com>
```

**The server checks this at boot and refuses to start on an unsafe
production configuration** — the example `JWT_SECRET`, `DEMO_MODE=true` with
`NODE_ENV=production`, `CORS_ORIGIN=*`, or a live carrier driver with no API
key. Incomplete-but-safe settings warn and start. You can dry-run the check
before installing the service:

```bash
cd /opt/phonesystem/app/server
sudo -u phonesystem node --input-type=module -e \
  "import 'dotenv/config'; (await import('./src/lib/preflight.js')).reportPreflight({ exit: false });"
```

### The first administrator

**Do not run `npm run seed` on a real install.** It builds the demo platform —
two resellers, eight customer accounts, months of invented invoices — which is
not what you want on a switch about to carry calls.

Create an empty one instead, then the single account you need to get in:

```bash
sudo -u phonesystem mkdir -p /opt/phonesystem/data
cd /opt/phonesystem/app
sudo -u phonesystem npm run init-db
sudo -u phonesystem node scripts/create-admin.mjs you@example.com "Your Name"
```

`init-db` prints what it built — table and view counts, account counts at zero,
and the tax table's verified count. Run it again with `--check` any time to
report on an existing database without touching it.

It prompts for the password twice without echoing, creates the database if it
is not there, and refuses to overwrite an existing account unless you pass
`--reset`. For an unattended install set `ADMIN_PASSWORD` in the environment —
the script will not take a password as an argument, because argv is visible in
`ps` to everyone on the host.

Everything else — resellers, tenants, plans — you create from the portal.

---

## 4. systemd

`/etc/systemd/system/phonesystem.service`:

```ini
[Unit]
Description=Skyway portal
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=phonesystem
Group=phonesystem
WorkingDirectory=/opt/phonesystem/app
Environment=NODE_ENV=production
Environment=SKIP_WEB_BUILD=1
ExecStart=/usr/bin/node server/src/index.js
Restart=on-failure
RestartSec=5
# The portal stops itself within its grace period; this only bounds how long
# systemd waits before SIGKILL if something is genuinely wedged.
TimeoutStopSec=20

# The portal needs its own data directory, read access to Asterisk's spool,
# and write access to the voicemail tree inside it -- see below.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/phonesystem/data
ReadOnlyPaths=/var/spool/asterisk
# Narrower than the line above, and it wins: greetings recorded in the browser
# and the mailbox PIN file both land here. Without it they are saved in the
# database, reported as saved, and never reach the switch.
ReadWritePaths=/var/spool/asterisk/voicemail

# Where the portal leaves unban requests for the root helper (§7.9), and the
# list of its phones' addresses the SIP jail reads. systemd creates this
# owned by the service account and exempts it from ProtectSystem=strict,
# which would otherwise make /run read-only along with everything else.
# Removed again when the portal stops, which is right for a request nobody is
# waiting on any more, and for a list nobody is keeping current.
RuntimeDirectory=phonesystem
RuntimeDirectoryMode=0755

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now phonesystem
sudo systemctl status phonesystem
curl -s localhost:4000/api/health | python3 -m json.tool
```

`/api/health` reports which carrier providers are live, whether mail is
configured, whether `PUBLIC_BASE_URL` is set, and how many preflight problems
remain. `config.unsafe` should be `0`.

`WorkingDirectory` no longer decides anything — the server finds `server/.env`
by its own path, so it is configured identically started from here, from
`server/`, or from a cron entry with no directory of its own. That was not
always true: it used to read `.env` out of the working directory, so this unit
started the portal with no configuration at all and a second, empty database,
while `server/.env` sat there looking correct.

`ExecStart` runs node directly rather than `npm start` so systemd supervises
the process that actually serves traffic — npm in between makes signals and
exit codes somebody else's problem. `SKIP_WEB_BUILD=1` is set because the
build happened in §2; without it the prestart hook looks for vite, which the
prune removed.

If it exits immediately, read `journalctl -u phonesystem -n 50`: a refusal to
boot is preflight doing its job and the lines say exactly which setting.

---

## 5. nginx, TLS, SELinux and the firewall

`/etc/nginx/conf.d/portal.conf`:

```nginx
server {
    listen 80;
    server_name portal.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name portal.example.com;

    ssl_certificate     /etc/letsencrypt/live/portal.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/portal.example.com/privkey.pem;

    # Faxes and recordings are the large bodies here.
    client_max_body_size 25m;

    # Nothing here is PHP or any other server-side script. Refused at the
    # edge so that php-fpm installed on this host later -- which drops a
    # `location ~ \.php$` into nginx's config -- can never run a file that
    # reached the disk through the portal. The portal refuses these too.
    location ~* \.(php[0-9]?|phtml|phar|pht|phps|cgi|pl|asp|aspx|jsp|cfm)(/|$) {
        return 404;
    }

    location / {
        proxy_pass         http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        # The app trusts this to decide it is on HTTPS, and it is what puts
        # the real client address on a quote acceptance record rather than
        # nginx's own.
        proxy_set_header   X-Forwarded-Proto $scheme;
    }
}
```

**SELinux is enforcing on EL10 and will silently break the proxy.** nginx is
not allowed to open outbound sockets by default:

```bash
sudo setsebool -P httpd_can_network_connect 1
```

If the portal returns 502 and `/var/log/nginx/error.log` says *Permission
denied* while `curl localhost:4000` works, that boolean is the reason.

The node process itself runs unconfined under systemd, so it is not subject to
a domain policy of its own — its access to `/var/spool/asterisk` is decided by
ordinary Unix groups (§6), not by SELinux. When something does get denied, the
audit log names it rather than leaving you guessing:

```bash
sudo ausearch -m AVC -ts recent
```

Read what it says before reaching for `setenforce 0`. Turning enforcement off
to see whether SELinux is the cause is a reasonable five-minute diagnostic and
a bad permanent answer — and on a box carrying phone calls it is the kind of
temporary that lasts a year.

```bash
sudo systemctl enable --now nginx
sudo firewall-cmd --permanent --add-service=http --add-service=https
sudo firewall-cmd --reload
sudo dnf -y install certbot python3-certbot-nginx
sudo certbot --nginx -d portal.example.com
```

---

## 6. Asterisk 22

### If it is already running

Most people arrive here with a working switch. Do not rebuild it — check that
it has the modules the portal drives, and skip to the AMI account below.

```bash
asterisk -V
asterisk -rx "module show like res_pjsip"      # endpoints
asterisk -rx "module show like app_queue"      # queues
asterisk -rx "module show like app_mixmonitor" # recording
asterisk -rx "module show like app_voicemail"  # voicemail
asterisk -rx "module show like res_fax"        # fax, incl. res_fax_spandsp
asterisk -rx "module show like odbc"           # only for realtime (§7)
asterisk -rx "core show translation"           # opus — see below, and read the matrix
```

Anything showing `0 modules loaded` is a feature the portal will offer and the
switch will not deliver. `res_fax_spandsp` is the usual gap — the fax stack is
frequently left out, and the portal's fax screens look entirely healthy right
up to the first send. On a source build, that means rebuilding with the module
selected; from a package, it is generally a separate subpackage.

**Opus is the gap that does not show up that way.** `module show like opus`
finds `res_format_attr_opus.so` loaded on essentially every switch — it ships
in the tarball and it converts nothing — while the converter is an external
module that is not in the tarball at all. Without it
the sync offers opus to no phone and no trunk, and every call is G.722 or
G.711 instead. The check that actually
answers is `sudo node scripts/opus-check.mjs`, and the reasoning is in
[asterisk-integration.md §4d](asterisk-integration.md).

### If you are starting from a bare host

Asterisk is not in the EL10 base repositories. Build from source:

```bash
sudo dnf -y install epel-release
sudo dnf -y groupinstall "Development Tools"
sudo dnf -y install wget libedit-devel jansson-devel libxml2-devel \
                    sqlite-devel openssl-devel libuuid-devel

cd /usr/src
sudo wget https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-22-current.tar.gz
sudo tar xzf asterisk-22-current.tar.gz && cd asterisk-22*

sudo contrib/scripts/install_prereq install     # pulls the rest
sudo ./configure --with-jansson-bundled --with-pjproject-bundled
sudo make menuselect        # see below
sudo make -j"$(nproc)" && sudo make install && sudo make samples && sudo make config
```

In `menuselect`, make sure these are on — each backs a portal feature:

| Module | What it is for |
|---|---|
| `res_pjsip*` | endpoints, the whole SIP stack |
| `res_pjsip_notify` | **Tick it explicitly, and see the note below.** It is the one module a single portal feature depends on and nothing else does, so a switch built without it registers phones and carries calls perfectly and only *Re-read* and *Save & restart phone* fail — with an error that reads like a fault in the portal. Leaving it out is invisible until somebody presses one of those buttons |
| `app_queue` | call queues |
| `app_mixmonitor` | call recording, including one-touch |
| `app_voicemail` | taking and playing back messages (the portal sends the email) |
| `res_fax`, `res_fax_spandsp` | receiving and sending fax |
| `res_config_odbc` | only if you go realtime (§7) |
| `func_odbc` | inbound DID → tenant lookup |
| `codec_opus` | opus on the handset leg, converted to G.711 for the carrier. Listed under Codec Translators as **external** — ticking it makes `make` download a build matched to this Asterisk and architecture, so the host needs to reach `downloads.digium.com` during the build |

> **`res_pjsip_notify` needs a config file to start, and building it is not
> enough.** It reads `/etc/asterisk/pjsip_notify.conf` when it loads and
> **declines to load at all** if the file is absent — so a switch with the
> module compiled in reports the `PJSIPNotify` action as unavailable, exactly
> as though it had never been built. Rebuilding does not fix it. Copy the file
> this repository ships:
>
> ```bash
> sudo cp deploy/asterisk/pjsip_notify.conf /etc/asterisk/
> sudo asterisk -rx "module load res_pjsip_notify.so"
> ```
>
> `make samples` also installs a sample copy, which is why this is only ever
> seen on a switch whose configs are managed by hand. The portal uses nothing
> in the file — it sends the Event header directly over AMI — so it only has to
> exist and parse.

> **`indications.conf` is the other file a hand-managed switch goes without,
> and the symptom is stranger.** It holds the tone zones, and a switch
> started without it has none — one warning in the boot log, and nothing
> else. Everything works —
> calls, menus, voicemail — except that a caller who has already been answered
> by a menu hears **silence** instead of ringing while a line or ring group
> rings, because the ringing on an answered call is a tone the switch
> generates from its default zone, and there is none. Nothing is logged. The
> sync installs `deploy/asterisk/indications.conf` (the stock sample,
> `country=us`) when the file is missing and has the switch read it (`module
> reload indications` on 21 and later, `module load res_indications.so`
> before); the doctor reports the state under *Ringback tones*, and
> `asterisk -rx "indication show"` should list `us`.

> **`confbridge.conf` is the third, and it takes paging with it.** `Page()`
> is a conference: `app_page` requires `app_confbridge`, and `app_confbridge`
> declines to load when the file is missing — so at boot the loader refuses
> both, and a page **answers and hangs up in the same second** with
> `No application 'Page'` in the log. A source build without `make samples`
> has no such file. The sync installs `deploy/asterisk/confbridge.conf` (the
> two profiles `Page()` uses) when the file is missing and loads both
> modules, the dependency first; the doctor reports it under *Paging*, and
> `asterisk -rx "core show application Page"` should describe the
> application rather than say it is not registered.

`ffmpeg` is optional and most deployments do not need it. The portal converts
greetings in the browser — recording, and uploading a WAV, MP3, M4A or MP4 —
and the server converts a plain WAV in process. It only matters for an API
client posting a compressed file directly to `/api/voicemail/boxes/:id/
greetings/:kind`. `dnf install ffmpeg-free` if you want that accepted.

### The AMI account

This is how the portal talks to the switch: live channels, endpoint state,
click-to-call, hangup. `deploy/asterisk/manager.conf` in this repository is the
account, bound to loopback, with the narrow permission set explained in
[asterisk-integration.md §2](asterisk-integration.md).

**On a switch that is already running, do not copy that file over
`/etc/asterisk/manager.conf`** — it would drop whatever AMI users you have, and
anything else logging in stops without a message that says so. Add the stanza
instead:

```bash
sudo cp /etc/asterisk/manager.conf /etc/asterisk/manager.conf.bak
sudo sh -c 'sed -n "/^\[portal\]/,\$p" \
  /opt/phonesystem/app/deploy/asterisk/manager.conf >> /etc/asterisk/manager.conf'
sudo vi /etc/asterisk/manager.conf     # set the secret; check [general] has enabled = yes
sudo asterisk -rx "module reload manager"
sudo asterisk -rx "manager show users"
```

On a fresh source build with nothing to preserve, copying the whole file is
fine. Either way the secret is the one you put in `AMI_PASSWORD`, and it must
not be the example.

### Call records — the step that is easy to miss

**Without this the portal has no call history at all.** Not a degraded one:
empty, permanently, while everything else looks healthy.

The portal learns about a finished call from exactly one place, the `Cdr`
event on the manager interface. That event comes from `cdr_manager.so`, which
ships **disabled**. Miss it and AMI connects, the live calls screen updates in
real time, phones register — and call history stays empty, invoices show no
minutes, and every recording the switch makes goes unindexed, because the file
path arrives on the CDR user field. Nothing about it looks like a missing
config file.

Two files, both in `deploy/asterisk`:

```bash
sudo cp /opt/phonesystem/app/deploy/asterisk/cdr.conf         /etc/asterisk/cdr.conf
sudo cp /opt/phonesystem/app/deploy/asterisk/cdr_manager.conf /etc/asterisk/cdr_manager.conf
sudo asterisk -rx "module reload cdr"
sudo asterisk -rx "module reload cdr_manager"
sudo asterisk -rx "cdr show status"
```

`cdr.conf` is there for one setting: `unanswered = yes`. Asterisk defaults it
to no, which means **a call nobody picked up leaves no record of any kind** —
so "who rang while we were out", the report a small business looks at most,
is permanently empty.

`cdr_manager.conf` carries two mappings the generated dialplan depends on.
Without `direction => CallDirection` the portal falls back to guessing which
way a call went from how many digits were dialled, and files every inbound
call to an extension as an internal one. Without `did => DialedNumber` an
inbound call that lands in a menu is recorded as a call to `s`, because
Asterisk's own CDR destination is the last extension the channel reached.

```bash
sudo systemctl enable --now asterisk
```

### Call records through an outage

The `Cdr` event is sent once, to whoever is connected at that moment. While
the portal restarts, updates or loses the switch, calls still end — and their
records used to go nowhere: missing from call history and from the bill.

So Asterisk also writes every record to a local file,
`/var/log/asterisk/cdr-custom/phonesystem.csv`, and the portal reads it back
every time it connects to the switch (at start and after each reconnect) and
files any call it did not already have. Each record is matched on the call's
unique id and its times, so nothing is counted or billed twice.

**`sudo ./scripts/update.sh` sets this up for you**: it installs
`deploy/asterisk/cdr_custom.conf` as `/etc/asterisk/cdr_custom.conf`, creates
the folder, asks Asterisk to load it (this touches no call in progress), and
installs `/etc/logrotate.d/phonesystem-cdr`, which keeps the file to two weeks,
compressed, and rotates it early if it passes 100 MB. If you already had a
`cdr_custom.conf` with mappings of your own, it is left alone and the update
prints the one line to add.

To check it is working, make a test call and then:

```bash
sudo tail -1 /var/log/asterisk/cdr-custom/phonesystem.csv     # the call, starting "ps1"
sudo journalctl -u phonesystem | grep 'call record' | tail -3
```

After a restart the portal says, in its log, `filed N call record(s) that
ended while the portal was not listening` when it found any, and once if it
could not read the file (with the reason). The portal
user must be able to read the folder: it is in the `asterisk` group (see
*Spool permissions* below), and the folder is created group-readable.

The portal looks back seven days (`CDR_BACKFILL_DAYS` in `server/.env` to
change it). A switch on a different host from the portal has no local file
for it to read; the portal says so once and carries on as before.

**How long call records are kept.** By default, for as long as the account's
records are kept: nothing deletes a call record by age, and a cancelled
account's records go only when it is purged after its retention period
(§9.6). `CDR_RETENTION_YEARS` in `server/.env` deletes records older than that
many years, on every account, but never sooner than
`ACCOUNT_RECORD_RETENTION_YEARS` (seven unless you changed it) — a smaller
number is raised to it. Each deletion is recorded in the activity log.

**Comparing with the carrier's records.** The portal does not fetch Telnyx's
usage records (the Telnyx connection here has no access to them), so a
monthly check is by hand: in the Telnyx portal open *Reporting → Detail
Records*, choose *Voice*, last month, and download the CSV; in this portal open
**Call history**, set *From* and *To* to the same month and *Direction* to
*Outbound*, and press **Export CSV**. Compare the number of calls and the total
talk time. A handful of differences are normal (calls that never left the
switch); dozens of carrier calls missing here mean records were lost — check
the file above is being written.


### Check the whole integration in one command

```bash
cd /opt/phonesystem/app
sudo -u phonesystem -H node scripts/asterisk-doctor.mjs
```

It asks the switch directly and compares the answers to the database: whether
the generated files on disk match what the portal would write now, whether
`pjsip.conf` and `extensions.conf` actually include them, whether Asterisk has
loaded each account's context, whether every provisioned device exists as an
endpoint, whether the AMI user holds each permission the portal uses, and
whether call records are arriving. It exits non-zero when something is broken,
so it works as a monitoring check as well as a thing you run by hand.

Each of those can fail on its own while the portal looks perfectly healthy —
a stale dialplan on disk is a phone that cannot register, and a dialplan
Asterisk has not reloaded is a number that rings nowhere.

**Firewall for SIP and RTP** — adjust to your carrier and your trunk:

```bash
sudo firewall-cmd --permanent --add-port=5060/udp --add-port=5061/tcp
sudo firewall-cmd --permanent --add-port=10000-20000/udp
sudo firewall-cmd --permanent --add-port=4000-4999/udp   # UDPTL, i.e. fax over T.38
sudo firewall-cmd --reload
```

The UDPTL range is only needed if you receive fax, and then it is needed
absolutely: the trunk prefers opus, a fax cannot survive a speech codec, and
T.38 is what moves it out of the audio path. Negotiating T.38 through a
firewall that drops UDPTL gives a fax that connects and transfers nothing.
The range is `udptlstart`/`udptlend` in `/etc/asterisk/udptl.conf`.

**And two more if you issue the mobile app.** 8089 is where the app speaks SIP,
over a WebSocket rather than over 5061, and 3478 is TURN. Neither is in the
list above because a deployment of desk phones needs neither.

```bash
sudo firewall-cmd --permanent --add-port=8089/tcp                  # SIP over WSS
sudo firewall-cmd --permanent --add-port=3478/udp --add-port=3478/tcp   # TURN
sudo firewall-cmd --reload
```

Leaving 8089 closed is a connection refused in the app and complete silence in
the pjsip log, because no SIP packet was ever formed — it looks like a broken
account and is a shut port. Section 5 of `asterisk-integration.md` has the rest
of what the app needs.

### Spool permissions

The portal reads what the switch writes: voicemail, recordings, received
faxes. Give it group access rather than making it root:

```bash
sudo usermod -a -G asterisk phonesystem
sudo chmod -R g+rX /var/spool/asterisk/monitor
# The voicemail tree is written as well as read -- see below.
sudo chmod -R g+rwX /var/spool/asterisk/voicemail
# New mailbox directories inherit the group, so a mailbox created next month
# is as writable as the ones created today.
sudo find /var/spool/asterisk/voicemail -type d -exec chmod g+s {} +
```

**The voicemail tree is not read-only.** Three things the portal writes there:

- **greetings** recorded or uploaded from the browser (`unavail.wav`,
  `temp.wav`, `greet.wav` beside the mailbox);
- **`secret.conf`**, which is where app_voicemail reads a mailbox PIN from.
  `voicemail.conf` only supplies one when that file does not exist, so from
  the first time anybody uses the retrieval menu it is the only copy that
  counts — a PIN that cannot be written here is a PIN the portal displays and
  the phone refuses;
- **deleting a message** on expiry, if you use retention.

All three fail the same silent way: the portal saves, the screen agrees, and
the switch keeps the old greeting or the old PIN. Two separate things can
cause it and they are fixed in different places —

`EROFS` is the **systemd sandbox**, not the file mode: `ProtectSystem=strict`
with `ReadOnlyPaths=/var/spool/asterisk` makes the tree read-only for that
process however it is owned, and no chmod will move it. That is what the
`ReadWritePaths=/var/spool/asterisk/voicemail` line in §4 is for — and there
are **two** units that write here, each under a sandbox of its own. The portal
writes a greeting or a PIN when somebody saves it; the sync
(`phonesystem-sync.service`, root, every minute) pushes every PIN set in the
portal into `secret.conf` beside its mailbox. The sync's unit is
`ProtectSystem=strict` too, so it needs the same line, and a unit installed
before the sync pushed PINs does not have it: the sync completes, writes the
dialplan, and says every minute

```
PROBLEM      voicemail PINs are not reaching the switch: …/secret.conf is read-only for the phonesystem-sync unit
```

The message names the unit that was refused. For the sync, re-run
`sudo ./scripts/install-sync.sh`, which writes the unit with the line (taken
from `VOICEMAIL_DIR` in `server/.env`); for the portal, add it to
`phonesystem.service` by hand as in §4.

`EACCES` is **group membership**: the commands above. Remember that adding a
user to a group only takes effect for new processes, so restart the portal
afterwards.

`sudo node scripts/asterisk-doctor.mjs` reports the two apart, under
*Voicemail spool writes*, and works out the unix side against the portal
user's own identity rather than root's.

There is a third stage past the file, and it catches people out: **app_voicemail
reads `secret.conf` once**, while it is loading `voicemail.conf`, and holds the
PIN in memory from then on. A file written after that moment is a PIN on disk
that the phone still refuses. The portal asks the switch to re-read after every
PIN change, and the sync does too — but if the AMI user has no `command`
privilege, neither can, and the answer is `module reload app_voicemail.so`.

`sudo node scripts/voicemail-pin.mjs` follows one PIN through all four stages —
database, `voicemail.conf`, `secret.conf`, and whether the module has re-read
it — and prints what each holds. `--fix` writes and reloads.

Nothing else in the spool needs write access, which is why the read-only
mount above stays and one directory is carved out of it.

---

## 7. Configuration: realtime or files

### Start with generated files

```bash
TOKEN=$(curl -s https://portal.example.com/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"..."}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

curl -s -H "Authorization: Bearer $TOKEN" \
  "https://portal.example.com/api/system/config/pjsip?tenantId=1"    | sudo tee /etc/asterisk/pjsip.d/tenant-1.conf
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://portal.example.com/api/system/config/dialplan?tenantId=1" | sudo tee /etc/asterisk/extensions.d/tenant-1.conf
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://portal.example.com/api/system/config/features"            | sudo tee /etc/asterisk/features.conf
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://portal.example.com/api/system/config/from-pstn"           | sudo tee /etc/asterisk/extensions.d/from-pstn.conf

sudo asterisk -rx "module reload res_pjsip.so"
sudo asterisk -rx "dialplan reload"
sudo asterisk -rx "module reload features"
```

Each file includes **its own directory and only its own**:

```ini
; in /etc/asterisk/pjsip.conf
#include "pjsip.d/*.conf"

; in /etc/asterisk/extensions.conf
#include "extensions.d/*.conf"
```

Not both lines in both files. Cross them over and the dialplan module parses
your SIP endpoints while the SIP stack parses your dialplan — and neither
complains in a way that stops anything, because each module ignores what it
does not recognise. What you get is a log full of
`Unknown directive: type ... -- IGNORING!!!`, SIP usernames showing up as
empty dialplan contexts, and a switch behaving as though the configuration
were not there at all. `scripts/install-sync.sh` adds these correctly; the
listing above is for doing it by hand.

Those `curl` commands are the manual form, useful for seeing what a setting
produces. **Do not run a deployment that way** — see §7.5, which automates the
whole thing.

Create the tenant in the portal first; `?tenantId=` for an account that does
not exist returns `404 Tenant not found`, which is the same answer you get for
an account you are not allowed to see.

`features` and `from-pstn` take no tenant and are platform-administrator only.
Both are switch-wide: there is one featuremap, and one entry context carrying
every account's numbers. `from-pstn` in particular maps each DID to the account
that owns it, which is the customer list of every reseller on the platform in a
single file.

Refetch `from-pstn` whenever a number is added, removed, or moved between
accounts — a stale copy is an inbound call that reaches "not in service" while
the portal shows the number as routed.

## 7.5 Keeping the switch in step

**Nothing in the portal pushes to Asterisk.** Save an extension and the screen
updates, the audit log records it, and the handset still cannot register —
because Asterisk is reading a file written last week. The failure shows up
later and does not look like stale configuration; it looks like a broken
phone.

`scripts/sync-asterisk.mjs` closes that gap. It renders every account's config,
writes what changed, and reloads only the modules affected:

```bash
cd /opt/phonesystem/app
sudo node scripts/sync-asterisk.mjs --dry-run    # look first
sudo node scripts/sync-asterisk.mjs
```

It reads the database directly rather than calling the API. The portal and the
switch share a host, so going over HTTP would mean keeping a platform
administrator's password on disk for a timer to read — a credential that
reaches every account on the platform. Reading the same tables the API would
read is simpler and less to protect. (For a split deployment, fetch the same
four endpoints over HTTPS; the file layout is identical.)

What it does that the `curl` commands do not:

- **writes atomically** — a temp file renamed into place, so Asterisk never
  reads a config that ends halfway through an endpoint
- **only what changed** — an added extension reloads the dialplan and leaves
  the SIP stack alone, instead of churning every registration on the switch
- **removes files for accounts that are gone** — otherwise a cancelled
  account's endpoints keep registering and its dialplan keeps answering
- **fails loudly on a failed reload**, because a sync that wrote new config and
  did not reload has left the switch running the old one

Then put it on a timer. One command:

```bash
cd /opt/phonesystem/app
sudo ./scripts/install-sync.sh
```

After that, `sudo ./scripts/update.sh` is the whole update: a copy of the
database, pull, build, restart, a wait for the portal to answer, push to the
switch — and `sudo ./scripts/update.sh --rollback` undoes it (§10). It runs git as whoever owns the checkout, because
git refuses to operate on a repository owned by somebody else — "detected
dubious ownership" — which fails as you and fails as root, and leaves a
deployment quietly running the code it had yesterday. It also prints the
commit before and after, since a pull that fetched nothing and a pull that
failed look identical from the outside.

When the pull changes `update.sh` itself, the rest of the update is done by
the new copy. git puts a new file in place of the old one, and bash would go
on running the old one it had open — so a step added to the update would
first run on the update *after* the one that brought it, with nothing to say
so. It says when it hands over ("That pull changed …/scripts/update.sh" and
"Continuing the update with the new copy"), and does not pull a second time.
If the new copy does not parse ("bash cannot read …"), the update stops with
nothing built or restarted and undoes the pull, so that the next update is
not that copy; once the copy on origin is mended, run the update again.

An `update.sh` from before the hand-over does not know to hand over, so the
update that brings it in is still finished by the old copy, without the steps
that came with it. That is every copy until the hand-over was added, those
from early December 2026 included, so go by what is in the file rather than
by its date. Before updating:

```bash
grep -c PHONESYSTEM_UPDATE_PULLED /opt/phonesystem/app/scripts/update.sh
```

prints 0 for such a copy. On such a server, run the update twice the first
time; from then on, once is enough. (After one run the file is already the
new copy, so the `grep` no longer tells you which copy ran; the output does. A
pull that lists `scripts/update.sh` among the files it changed, and then goes
on to "Installing and building..." with no "Continuing the update with the
new copy" before it, was finished by an old copy: run the update again.)

The installer writes the unit rather than copying it, because the two things
that are usually wrong on a real host are the two a shipped unit file has to
guess: **where node lives** and **where the database lives**. A unit whose
`ExecStart` names an interpreter that is not there fails with `203/EXEC`,
which systemd reports as `Failed with result 'exit-code'` and nothing about a
missing interpreter — so the timer looks installed and enabled while every run
dies a minute apart into a journal nobody is reading. The installer resolves
both by asking, runs the first sync immediately, and prints what it said
rather than leaving the first result to be discovered later.

If you would rather do it by hand, `deploy/systemd/` has both units — but
check `ExecStart` matches `command -v node` and that `ReadWritePaths` covers
your `DB_PATH` directory, since SQLite in WAL mode writes `-wal` and `-shm`
files beside the database, and your `VOICEMAIL_DIR`, since the sync pushes
PINs into the spool (*Spool permissions*, §6). The installer derives both from
`server/.env`; re-run it after changing either, or after an update that adds a
path the unit did not have — it is safe to run again.

Every minute, and a run that finds nothing changed exits without touching
Asterisk — so a change is live within a minute rather than whenever somebody
remembers. Watch it with `journalctl -u phonesystem-sync -f`.

This is the one unit that runs as root: writing `/etc/asterisk` and reaching
the control socket are root's, and the alternative — giving the web-facing
portal user write access to the switch's whole configuration directory — is a
worse trade. The unit is hardened accordingly (`ProtectSystem=strict`,
`PrivateNetwork=true`, `AF_UNIX` only, and an explicit `ReadWritePaths`).

### Why not realtime yet

Realtime means Asterisk reading the portal's database over ODBC, and the views
for it (`ps_endpoints`, `ps_aors`, `ast_queues`, `ast_queue_members`) already
exist in the schema. Two do not, and will not: `ps_auths` and `voicemail` were
dropped because SIP passwords and voicemail PINs are encrypted at rest, so a
realtime lookup handed Asterisk `enc:v1:…` as the credential — registration and
mailbox entry failing while both ends looked correctly configured. Those two
come from generated files whatever else moves to realtime. The obstacle for the
rest is the driver:
**there is no packaged SQLite ODBC driver on EL10**, so you would be building
`sqliteodbc` from source and pointing two processes at one SQLite file — which
is a poor arrangement for concurrent writers regardless of the driver.

The clean version is Postgres: `postgresql-odbc` is packaged, and one database
serves both. That is a **port, not a configuration change** — the portal talks
to SQLite through `better-sqlite3` and moving it means changing that layer. The
schema itself carries over.

So: files now, and treat realtime as the thing you do when you move to
Postgres. The data half of that move is built and verified —
[postgres-migration.md](postgres-migration.md) has the translator, the load
procedure and the checks. The application half is still ahead.

---

## 7.9 Before live traffic: SIP exposure

A switch on a public address is scanned continuously from the moment it
answers. The log you will see is registration attempts against guessed
extension numbers — 100, 1001, 5677, 6798 — arriving every few seconds and
never stopping.

None of it will guess a 24-character password. The reasons to act on it are
that it costs a challenge and a log line each time, and that the volume is
what stops you noticing a real event among it.

**Do this before the first handset is issued.** Every item below is free now
and means reprovisioning the estate later.

### 1. Handsets on TLS, the carrier on UDP

The combination that removes the problem rather than reducing it: nothing on
5060 for a scanner to reach, and 5061 is not a port anybody sweeps.

```bash
sudo cp deploy/asterisk/pjsip-transports.conf /etc/asterisk/pjsip.d/00-transports.conf
sudo mkdir -p /etc/asterisk/keys
# fullchain.pem and privkey.pem for the SIP host, readable by asterisk -- from
# a certificate certbot renews by itself (below), which the hook copies here
sudo chown -R asterisk:asterisk /etc/asterisk/keys && sudo chmod 640 /etc/asterisk/keys/*
sudo restorecon -Rv /etc/asterisk
```

The `00-` prefix matters: `pjsip.d` is read in filename order, and an endpoint
naming a transport that has not been defined yet fails to load.

On the switch, with a Let's Encrypt certificate, `scripts/update.sh` installs
`deploy/asterisk/certbot-deploy-hook.sh` as
`/etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh`, which copies each
renewal of the certificate for `SIP_REGISTRAR_HOST` into `/etc/asterisk/keys`;
and when Asterisk's copy is missing, expired or older than certbot's, the
update copies the current one there itself. The app's WebSocket on 8089 picks
a new copy up at once, the TLS transport on 5061 only when Asterisk restarts.
A host with no `/etc/asterisk` (the portal on its own) gets no hook: certbot
would run it after every renewal of the portal's own certificate, with nothing
to copy to.

The hook copies a renewal; it cannot make one. The certificate itself has to
be one certbot can renew with nobody there — see *A certificate that renews
itself*, below, before the first handset is issued.

Nothing more is needed in `server/.env`: once a TLS transport exists, new
devices are issued on TLS and the provisioning details the portal shows carry
5061. `SIP_DEFAULT_TRANSPORT` is the override, not the switch — set it only to
force something other than what the switch can serve.

The condition is deliberate. Until a TLS transport is deployed, new devices are
issued UDP, because a handset given a transport nothing is listening on does
not report an error — it retries into a void, with nothing in Asterisk's log,
because the packets never reach a port anybody is bound to.

**Existing devices keep the transport they were issued.** The column holds the
real value per device, so this changes what the *next* phone gets. Moving an
estate is a re-provision; `asterisk-doctor` counts how many are still on UDP.

#### A certificate that renews itself

certbot renews a certificate unattended, from a timer, by doing again whatever
proved the name the first time. A certificate issued with
`certbot certonly --manual` — the way that asks you to put a TXT record in DNS
by hand and press Enter — gives it nothing it can do again. Every
`certbot renew` from the day it is due (the last third of its life, 30 days
for a 90-day certificate) fails with

```
Failed to renew certificate sip.example.com with error: The manual plugin is not working; there may be problems with your existing configuration.
The error was: PluginError('An authentication script must be provided with --manual-auth-hook when using the manual plugin non-interactively.')
```

and fails the same way run by hand, since `renew` is non-interactive whoever
runs it. It goes on failing until the certificate runs out: the hook never has
a renewal to copy, and every app sits on "Registering...". So get the SIP
host's certificate a way certbot can repeat on its own — and the portal's too,
if that was issued by hand: its running out stops everybody signing in.

**A DNS plugin** is the way for a switch: it needs no web server and no port
80, and it can prove a wildcard. certbot puts the TXT record in through the DNS
provider's API, waits for it to be served, and takes it out again. With DNS at
Cloudflare:

```bash
sudo dnf -y install epel-release            # if EPEL is not enabled yet
sudo dnf -y install python3-certbot-dns-cloudflare
```

In the Cloudflare dashboard, **My Profile → API Tokens → Create Token**, start
from the **Edit zone DNS** template, and under *Zone Resources* choose the one
zone — `example.com` — not all zones. The token can then change that zone's
DNS records and nothing else. Keep it in a file only root can read; the plugin
warns about one anybody else can:

```bash
sudo install -m 0600 -o root -g root /dev/null /etc/letsencrypt/cloudflare.ini
sudoedit /etc/letsencrypt/cloudflare.ini
#   dns_cloudflare_api_token = <the token>

sudo certbot certonly -a dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30 \
  -d sip.example.com
```

The plugin waits 10 seconds by default for Cloudflare to serve the record,
which is sometimes not long enough; 30 is. certbot keeps all of it in the
lineage's renewal configuration, `/etc/letsencrypt/renewal/sip.example.com.conf`,
and renews the same way from then on.

**A certificate already issued by hand** keeps its name and its files; change
only how it is renewed (certbot 2.3 or later — `certbot --version`):

```bash
sudo certbot certificates                   # the names, and what each covers
sudo certbot reconfigure --cert-name sip.example.com -a dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30
sudo certbot renew
```

`reconfigure` tries the new way against Let's Encrypt's staging server first
and saves it only if that works, so a token that cannot edit the zone is found
there, with the certificate as it was. `--cert-name` is the lineage, the
directory under `/etc/letsencrypt/live`, which is named for whatever was first
on the original command line — the apex, often. `certbot renew` then renews
whatever is due, and the hook copies the switch's to Asterisk; TLS on 5061
takes it when Asterisk restarts.

**The portal's certificate**, if it was issued by hand too, is mended the same
way, with one thing more. The hook copies only the switch's certificate, and
nothing else reloads nginx after a renewal: a certificate issued with
`certonly` has no installer, as one from `certbot --nginx` does, and nginx
goes on serving the certificate it read at its last start or reload until that
runs out — the same failure as the switch's, one step further on. So give the
lineage a deploy hook of its own as it is reconfigured, which certbot keeps in
its renewal configuration and runs after each renewal of it:

```bash
sudo certbot reconfigure --cert-name example.com -a dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30 \
  --deploy-hook 'systemctl reload nginx'
```

certbot asks whether to run the hook during its dry run; either answer will
do. Leave `--deploy-hook` off a lineage whose renewal configuration says
`installer = nginx`, which certbot reloads nginx through already, or has a
`renew_hook` (what certbot calls a saved deploy hook), which the one given
would replace. `asterisk-doctor` gives the command for each lineage as its
renewal configuration stands.

**Another DNS provider** has its own plugin, `certbot-dns-<provider>`: Route 53,
DigitalOcean, Google Cloud DNS, Linode, OVH, RFC 2136 for a BIND server of your
own, and others. `dnf search certbot-dns` lists the ones EPEL packages; the
rest install with pip. Each takes its own credentials and options — its
documentation says which — and the commands are otherwise the ones above.

**HTTP-01** (`certbot certonly --standalone -d sip.example.com`) has certbot
answer the challenge itself on port 80, so it works only with port 80 on the
switch open to the internet, and free, at every renewal. A switch firewalled
down to its SIP ports, or with nginx on 80, fails each one.

**Never `--manual` without hooks.** It is for a one-off test. A certificate
issued with it is not renewed, and nothing says so until certbot's timer
starts failing a month before it runs out, in a log nobody reads.

Check that every certificate on the host renews by itself — against the
staging server, changing nothing:

```bash
sudo certbot renew --dry-run
```

Each should say it succeeded. `asterisk-doctor` reads every lineage's renewal
configuration and fails the switch's when it was issued by hand and is due, or
has run out; any other on the host is a warning. `scripts/update.sh` says so
too, for the switch's.

#### SRTP is required, not offered

On a TLS endpoint the switch insists on SRTP for the audio
(`media_encryption_optimistic=no`). The alternative — what this used to
default to — offers SRTP and accepts plain RTP when a handset answers with it,
so the call connects, sounds normal, and is not encrypted. Nothing logs it, and
the portal reports the device as being on TLS the whole time, which is true and
is about the signalling.

The cost is that a handset which genuinely cannot do SRTP now fails to
negotiate media rather than quietly running without it. That is the right way
round — a phone with no audio is reported in a minute, a call in the clear is
never reported — but on an estate already in service, check first:

```bash
sudo node scripts/asterisk-doctor.mjs   # counts devices by what encrypts their audio
```

`SRTP_REQUIRED=false` puts the old behaviour back if you need it. WebRTC
softphones are unaffected either way: they require DTLS-SRTP and cannot be
downgraded.

### 2. Firewall 5060 to the carrier

Once handsets are on 5061, nobody else needs 5060. Use the carrier's published
signalling ranges:

```bash
sudo firewall-cmd --permanent --new-zone=carrier
sudo firewall-cmd --permanent --zone=carrier --add-source=<telnyx range>
sudo firewall-cmd --permanent --zone=carrier --add-port=5060/udp
sudo firewall-cmd --permanent --remove-port=5060/udp     # from the public zone
sudo firewall-cmd --reload
```

**You cannot do this while handsets are on 5060** — they register from
arbitrary residential addresses, so restricting the port locks out your own
phones. That is the whole argument for step 1.

### 3. fail2ban

The one control that acts on traffic already arriving.

```bash
sudo dnf -y install fail2ban
sudo install -m 0755 -o root -g root \
  deploy/bin/phonesystem-f2b-ignore /usr/local/sbin/phonesystem-f2b-ignore
sudo install -d -m 0755 /var/lib/phonesystem
date +%s | sudo tee /var/lib/phonesystem/repeat-jail-since
sudo cp deploy/fail2ban/filter.d/* /etc/fail2ban/filter.d/
sudo cp deploy/fail2ban/jail.d/*   /etc/fail2ban/jail.d/
sudo vi /etc/fail2ban/jail.d/phonesystem-asterisk.conf   # add your office IP to ignoreip
sudo fail2ban-client -t
sudo systemctl enable --now fail2ban
sudo fail2ban-client status phonesystem-asterisk
```

**Our own phones are not counted.** A handset whose credentials the switch
does not have — its endpoint not written yet, its secret rotated under it, an
app signed in a moment before the switch heard about it — fails exactly the
way a scanner does, and eight of those in an hour used to ban the office it
was in. The portal writes every address it has seen one of its phones on
(registered in the last day, the app signed in or opened in the last day, a
configuration fetched in the last week) to `/run/phonesystem/known-addresses`
every minute, and `jail.d/phonesystem-exemptions.local` has the SIP jail ask
`phonesystem-f2b-ignore` before it counts a failure from one of them. A list
nobody has written for fifteen minutes is believed for nobody. The cost is
that a scanner on the same address as a working phone — the same office, or a
carrier's shared address — is not counted by the SIP jail either; SIP secrets
here are long random strings, so that is a small price for not banning
offices. The same file has the repeat jail leave out bans logged before
`/var/lib/phonesystem/repeat-jail-since`. `scripts/update.sh` installs and
refreshes both, writes the date if it is missing, and leaves the `.conf`
files alone. The portal needs `RuntimeDirectory=phonesystem` (§4) to write
the list.

**First make sure Asterisk writes security events at all.** They are their own
log level and a stock `logger.conf` routes none of them anywhere, so the jail
runs, reports zero, and looks exactly like a quiet night on a switch that is
being hammered. In `/etc/asterisk/logger.conf` under `[logfiles]`:

```ini
security => security
```

then `sudo asterisk -rx "logger reload"`. Route them to **one** file and point
the jail at that one: security events in both `security` and `messages`, with
a jail reading both, counts every attempt twice and silently halves `maxretry`.

**And rotate the logs.** A switch on a public address writes a line per scan
attempt, continuously, to `messages` and to `security`, and nothing trims
either file unless something is told to. On one server they reached 48 GB in
eleven weeks and filled the disk — and a full disk is not a slow portal: the
portal cannot write a sign-in, Asterisk cannot save a registration, and every
phone drops at once with nothing to say why. Long before that, a security log
measured in gigabytes stops fail2ban working in a way that looks like nothing
at all: it reads a log from the *beginning* whenever it has no stored position
— a fresh install, a lost database, a renamed jail — so it spends its time on
months of history while the attack in front of it goes unanswered.

`sudo ./scripts/update.sh` installs the rotation for you
(`deploy/logrotate.d/phonesystem-asterisk`: daily, a week kept, compressed)
unless something under `/etc/logrotate.d` already covers `/var/log/asterisk`.
By hand:

```bash
sudo cp deploy/logrotate.d/phonesystem-asterisk /etc/logrotate.d/
stat -c '%U %G' /var/log/asterisk     # if not "root root", set the su line in the file to it
sudo logrotate --debug /etc/logrotate.d/phonesystem-asterisk
```

If you set up `/etc/logrotate.d/asterisk-security` from an earlier version of
this guide, remove it first: it covers the security log alone, and two files
naming the same log is an error to logrotate.

**Then prove a ban reaches the firewall.** fail2ban counts a ban when it
decides on one; carrying it out is a command to the firewall, and if the
firewall refuses the command the count goes up all the same. The jail in this
repository once asked for both protocols in a single rule, which firewalld
refuses (`INVALID_PROTOCOL: udp,tcp`) — so `fail2ban-client status` showed
thousands of bans and none of them existed. The jail now uses
`banaction = nftables-allports`, which handles both protocols, cuts off a
flood that is already under way, and refuses a banned address on every port —
the switch answers SIP on more than 5060 and 5061 (UDP 5080, the WebSocket
port), and a ban on a list of ports is answered on the rest. Check it with an
address nobody uses:

```bash
sudo fail2ban-client set phonesystem-asterisk banip 192.0.2.1
sudo nft list table inet f2b-table | grep -c 192.0.2.1     # must print 1
sudo fail2ban-client set phonesystem-asterisk unbanip 192.0.2.1
```

`asterisk-doctor.mjs` fails on a ban the firewall refused, on logs nothing
rotates, and on a disk that is nearly full.

**The third ban is for good.** The SIP jail bans a guessing address for a day,
then for a week, and a week is as long as it goes. A scanner that waits that
out and starts again would be answered every eighth day for ever, so a second
jail, `phonesystem-repeat`, reads fail2ban's own log and counts bans: an
address banned **three times in four weeks**, by any jail, is banned with no
end date, on every port. The ban is kept in fail2ban's database and put back
into the firewall after a restart or a reboot.

`scripts/update.sh` installs it on a server that already runs the SIP jail,
copying that jail's `ignoreip` list, and never overwrites a copy that is
there. By hand:

```bash
sudo cp deploy/fail2ban/filter.d/phonesystem-repeat.conf /etc/fail2ban/filter.d/
sudo cp deploy/fail2ban/jail.d/phonesystem-repeat.conf   /etc/fail2ban/jail.d/
sudo fail2ban-client -t && sudo fail2ban-client reload
sudo fail2ban-client status phonesystem-repeat
```

To change the number of chances, edit `maxretry` in
`/etc/fail2ban/jail.d/phonesystem-repeat.conf` and reload. Four weeks is the
window because that is how much of its own log fail2ban keeps by default.
What the jail has counted lives in memory: a restart forgets the bans in the
logs it had already read, and a *reload* after the weekly rotation counts the
week just rotated out a second time, so restart fail2ban rather than
reloading it after a rotation. `phonesystem-repeat.conf` has the detail.

A permanent ban does not expire, so a wrong one has to be lifted by somebody:
an office whose handset sat on a stale password three times in a month is out
until it is. The portal's **Security** page lists it, marked permanent, with
**Unban**; from the shell it is `sudo fail2ban-client unban 203.0.113.7`. Then
add the site's address to `ignoreip` in **both** jail files, so it cannot
happen again — a phone the portal has seen is already left out, but one it has
not, or anything on that address that is not a phone, is not. The doctor fails if a carrier's address, or one a phone
provisioned from, is in either jail.

Check the filter matches your log before trusting it — a filter that matches
nothing bans nothing and looks identical to one that works:

```bash
sudo fail2ban-regex /var/log/asterisk/security \
  /etc/fail2ban/filter.d/phonesystem-asterisk.conf
```

On a switch that has been reachable for a day this should report matches in
the hundreds. The regexes were written against real log lines from a public
switch rather than from the documentation, but your Asterisk version and
`logger.conf` decide the exact format, so verify rather than assume.

### 4. Let the portal lift a ban

The Security page lists what is banned and offers to unban it. Reading needs
no privilege — the portal opens fail2ban's SQLite file directly — but
unbanning goes through `fail2ban-client`, whose control socket is root-owned
and mode 0700.

The obvious bridge is sudo, and there is a pinned grant for it in
`deploy/sudoers.d/phonesystem-fail2ban`. It will not work with the unit in §4,
and the reason is worth knowing before you spend an afternoon on it:

```
sudo: The "no new privileges" flag is set, which prevents sudo from running as root.
```

`NoNewPrivileges=true` tells the kernel to ignore the setuid bit for the
service and everything it spawns. `sudo` is setuid, so it refuses before it
ever opens sudoers. The grant is correct; the mechanism is unavailable. You
can drop the flag — but it is there because this service faces the internet,
and unbanning is a convenience.

So instead, a small root helper that needs no setuid at all:

```bash
sudo install -m 0755 -o root -g root \
  deploy/bin/phonesystem-unban /usr/local/sbin/phonesystem-unban
sudo cp deploy/systemd/phonesystem-unban.{path,service} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now phonesystem-unban.path
```

Enable the `.path`, not the `.service`. The portal writes an address into
`/run/phonesystem/unban`, the path unit starts the service as root, and it
writes the result back. The portal does not choose which jail — the helper
asks fail2ban and tries all of them, because somebody locked out does not know
which one caught them. It cannot ban, stop a jail, reload, or run anything
else.

This needs the `RuntimeDirectory=phonesystem` line from §4; without it
`ProtectSystem=strict` leaves `/run` read-only and the portal has nowhere to
put the request. `deploy/systemd/README.md` has the full reasoning and a test
you can run by hand.

### 5. Check it

```bash
sudo node scripts/asterisk-doctor.mjs
```

It reports whether fail2ban is running with an Asterisk jail, whether the jail
is reading the file Asterisk actually writes security events to, whether its
bans reach the firewall, whether the switch's logs are being rotated and the
disk has room, whether the unban helper is installed, and whether any handset
is still on an unencrypted transport.

---

## 8. Wiring your carrier trunk

Your trunk endpoint stays hand-managed in `pjsip.conf`. The portal generates
endpoints for *devices* — desk phones and softphones — and never touches
trunks, so nothing you fetch in §7 will overwrite it.

Two seams connect it to the generated configuration, one in each direction.

### Inbound: point the trunk at `from-pstn`

On the trunk endpoint (and on its `identify`, if you have one):

```ini
[telnyx]
type=endpoint
context=from-pstn        ; <- this line
...
```

`from-pstn` is the file you fetched in §7. It matches each DID explicitly and
jumps into the owning tenant's context. It accepts `+12165550100`, `12165550100`
and `2165550100` for the same number, because carriers disagree about which one
to present and the mismatch shows up as an inbound call reaching "not in
service" while the portal insists the number is routed.

Note what it does *not* do: `include => tenant-1` and let the DID match wherever
it lives. That would also expose each tenant's internal extensions and their
outbound patterns to the carrier — `_NXXNXXXXXX` arriving from outside would
match, dial straight back out through your trunk, and bill the account for it.

If you later move to realtime, `deploy/asterisk/extensions.conf` has the
`func_odbc` version that looks the tenant up live instead of being refetched.

### Outbound: generated, like everything else

Every tenant context ends its outbound patterns with `Goto(outbound,${EXTEN},1)`,
and **the portal generates that context**. It used to be hand-written, naming a
single endpoint for the whole platform — which was right when a trunk was a
platform-wide thing, and wrong the moment every customer got their own. A
shared file would put one account's calls on another account's carrier
connection: billed to them, presenting their caller id.

The generated version dispatches on the channel's accountcode, so each account
leaves by its own trunk:

```
[outbound]                      -> reads ${CHANNEL(accountcode)}
  [outbound-tenant-1]           -> Dial(PJSIP/${DIALNUM}@trunk-7)
  [outbound-tenant-2]           -> Hangup(38): no trunk on this account
```

`phonesystem-sync` writes it with the rest:

```bash
sudo systemctl start phonesystem-sync
sudo asterisk -rx "dialplan reload"
sudo asterisk -rx "dialplan show outbound"
```

Or fetch it directly, as with `from-pstn`:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "$PORTAL/api/system/config/outbound" > /etc/asterisk/extensions.d/outbound.conf
```

**Delete any hand-written `outbound.conf` first.** One naming `trunk-primary`
will keep working and keep sending every account's calls out of one trunk,
which is a billing problem rather than a broken one — the calls connect.

**Numbers are sent as +E.164**, which is what Telnyx wants: `2165550123`,
`12165550123` and `011442071234567` all leave as `+…`. A carrier that wants
national format instead takes `OUTBOUND_DIAL_FORMAT=raw` in `server/.env`,
which sends exactly what was dialled and guesses nothing.

**Two things the portal cannot do for you**, both at the carrier:

- **Name an outbound voice profile.** Without one a connection registers,
  receives calls perfectly, and rejects every outbound call. Create the profile
  in the Telnyx console — it is where the spending limit and the allowed
  destinations live, which is why the portal does not create one — then put its
  id in `server/.env` and the portal attaches it to every connection it makes
  from then on:

  ```bash
  npm run telnyx-profiles              # the ids on your account
  # TELNYX_OUTBOUND_VOICE_PROFILE_ID=<id> in server/.env, then restart
  npm run telnyx-profiles -- --check   # which existing trunks have none
  npm run telnyx-profiles -- --attach  # put those on it
  ```

  `--attach` exists because every connection made before this was configured
  has the problem, and fixing them one at a time in the console is the sort of
  task somebody abandons half way through.
- **Set the caller id** each line presents, under Phone numbers. A call
  presenting a number the account does not own is rejected by the carrier, or
  delivered with the carrier's own number substituted.

`npm run doctor` reports which accounts have no trunk, and therefore cannot
call out at all.

### Emergency calls: the road to the carrier

**911 has to have somewhere to go, and until you have heard 933 read your
address back you do not know that it does.** The first server this ran on
answered every 911 and 933 call with "Not Found" for exactly this reason, and
nothing on any screen said so. It is said now — but do this step anyway,
before a customer is on the system.

911 and 933 are dialled as those digits, not through `[outbound]`. Each
account's entry tries two roads — and the second one a second way — in this
order:

| | Endpoint | Where it comes from | Tried |
| --- | --- | --- | --- |
| 1 | `telnyx-emergency` | **Optional.** Installed by hand from `deploy/asterisk/pjsip-emergency.conf`. The portal never writes it. | Always, first |
| 2 | `trunk-<id>-e911` for a **registered** phone — the account's own carrier connection, sending the form Telnyx documents (below); `trunk-<id>`, the trunk itself, for every other phone | Both generated by the portal, installed by `phonesystem-sync`. Nothing to edit. | When the first attempt ended `CHANUNAVAIL` or `CONGESTION` — which is at once, with nothing sent, on a switch that has no `telnyx-emergency`. A registered phone whose `trunk-<id>-e911` attempt never left the switch (it is not loaded) is sent by `trunk-<id>` instead, as before this release |
| 3 | The same trunk once more, **as an unregistered caller** — the phone's callback number, no address | `trunk-<id>`. Nothing to edit. | Only when the carrier itself **refused** the call as the phone is registered. A last resort: see *Not yet proven* below |

`trunk-<id>-e911` is the same Telnyx connection as `trunk-<id>` — the same
address, credentials, transport, codecs and encryption — written a second
time with one difference that matters: it does not build
`P-Asserted-Identity` from the caller id (`send_pai=no`). That is what lets a
registered phone's call carry its callback number in `From` and its
`sip_from_id` in `P-Asserted-Identity`, which the trunk itself cannot do. It
only places calls: it has no registration of its own and no `identify`
section, so the trunk's registration and the way inbound calls are matched
are exactly as they were.

So for an account with a carrier trunk of its own there is **nothing to
install**: Telnyx takes 911 and 933 on an ordinary connection. An account
with **no trunk of its own** has only the first road, and needs one of:

- a trunk — *Trunks* in the portal, then `sudo systemctl start phonesystem-sync`
  — which is the usual answer, since without one it cannot call out at all; or
- the dedicated endpoint: copy `deploy/asterisk/pjsip-emergency.conf` to
  `/etc/asterisk/`, **type the SIP username and password into that copy on
  the server** (never into the file in the repository, where the next update
  would trip over it and where a credential does not belong), add
  `#include pjsip-emergency.conf` to `/etc/asterisk/pjsip.conf`, and then:

  ```bash
  sudo asterisk -rx "module reload res_pjsip.so"
  sudo node scripts/asterisk-doctor.mjs      # "Emergency calling" must be green
  ```

  That spelling matters: Asterisk has no `pjsip reload` command, answers
  "No such command" to it, and loads nothing. The doctor's line is what
  proves the endpoint is on the switch.

**Never install that file with the placeholders still in it.** An endpoint
that exists with `YOUR_TELNYX_SIP_USER` is offered every 911 call first, and
the carrier refuses it. The portal does not generate this endpoint for you
for a related reason: two PJSIP objects with one name make Asterisk refuse
the whole PJSIP configuration, every phone included, and the portal cannot
see what was installed by hand.

**Check the switch's side:**

```bash
sudo node scripts/asterisk-doctor.mjs
```

The **Emergency calling** line is first among the 911 checks. It fails with
`911 CALLS FROM THIS SYSTEM WILL NOT CONNECT`, naming each account and which
of its roads is missing, unanswered by the carrier, or installed with
placeholder credentials, and prints the fix. `phonesystem-sync` prints the
same headline as a `WARNING` on every run for as long as an account has no
road — whether or not that run changed anything — so it is in
`journalctl -u phonesystem-sync` every minute until it is fixed, and in what
`update.sh` shows you at the end of every update.
Green here means the switch has an endpoint and the carrier answers it. It
does **not** mean the carrier accepts emergency calls from it.

**Prove it with 933 before you take a customer.** On each account, from a
phone whose address shows as registered on the *Emergency (E911)* page, dial
**933**. Never dial 911 to test. Then read the account's Emergency page,
under *911 calls and tests*.

| What you hear, and what the page says | What it means | What to do |
| --- | --- | --- |
| The carrier reads back the phone's **callback number** and the **right address**, and says **emergency routing is active**. | **Pass.** This is the only pass. | Nothing. Do it once per account, and again after changing a trunk or an address. |
| It reads an address but calls the number **unregistered**, or says routing is **inactive** / not enabled. | The call reached Telnyx, and Telnyx would not route a real one to the right dispatcher: a real 911 call would be answered by a national centre that has to ask the caller where they are, and Telnyx charges a penalty for each such call. **A fail**, however right the address sounds. | Open the phone on the Emergency page and *Save & register* again; check `E911_PROVIDER=telnyx` (§9); in the Telnyx portal check the emergency endpoint for that phone is active. Dial 933 again. |
| The page shows **REFUSED AS REGISTERED — OFFERED AGAIN WITHOUT THE ADDRESS**, and you are emailed `TEST (933): … the carrier REFUSED the 911 test call as registered`. You most likely heard the carrier answer and call the number unregistered. | Telnyx turned the call down as the phone is registered — the page gives its answer in words — and the switch offered it again with the phone's callback number (the one shown for it on the Emergency page) and no address, which is what it would do for a real 911 call rather than let it fail. **A fail**, whatever was read back: a real call from that phone would reach a national centre that does not know where the caller is, and Telnyx bills each one as unregistered. | Open the phone on the Emergency page and *Save & register* again, then dial 933 again. If it is refused again, this is the case under *Not yet proven* below: capture the call and send it to Telnyx support. |
| It reads back the **wrong address**, another phone's, or none. | The registration is stale, or Telnyx did not take the location from what the call carried. | Register the phone again and retest. If it is still wrong, see *Not yet proven* below — capture the call and send it to Telnyx support. |
| The call **ends at once** or gives a fast busy; the page shows **THE CALL DID NOT CONNECT**; you are emailed `TEST (933): … DID NOT CONNECT`. | No road connected it, and a real 911 call from that phone would fail the same way. The page and the email give the reason in words. | *"the switch has no emergency trunk it can use"* — the account has no trunk and `telnyx-emergency` is not installed: give it one of the two, above. *"the carrier answered 404"* — Telnyx does not know the number or the address the call presented: register the phone; check the account holds a number. *"refused the call (401 or 403)"* — the trunk's credentials, or the carrier's IP rules. *"did not reply"* / *"could not be reached"* — DNS, the firewall, or the carrier. |
| The call ends at once and **nothing new is listed** on the page. | The portal was never told. Either the switch is still running a dialplan from before this release, or the portal is not connected to the manager interface. | `sudo systemctl start phonesystem-sync`, then the doctor — it checks both. |
| The on-site alert arrives, marked `TEST ONLY`. | The **notice** works. It says nothing about the call: the notice is sent beside the call, not after it connects. | Read the *The call itself* column and listen to what the carrier said. |

**Write down what you heard.** The switch knows a 933 call was made; only the
person listening knows what the carrier read back. On the account's
*Emergency (E911)* page, the card *933 tests, phone by phone* lists every
phone with its last 933 call. Choose *Record a test* on that phone and pick
what you heard: **passed**, **wrong number**, **wrong address** or **no
routing**, with a note if it helps. The page keeps who recorded it and when,
and the address and callback number the phone was registered with at the
time. It then flags three kinds of phone: those **never tested**, those
whose last test **failed**, and those **registered differently since they
passed** (a new address, a new callback number, or registered again at the
carrier) -- test those again. Account administrators and staff can record a
result; a plain user cannot. Nothing waits on a test: a phone is registered
and works whether or not one has been recorded, so the record is only as good
as the habit of keeping it.

When a real 911 call does not connect, the same things happen without the
word TEST: the switch logs an `ERROR` line containing `could not connect 911`,
the page shows THE CALL DID NOT CONNECT, and the reseller's support address
and `ALERT_EMAIL` are emailed **every time**, with no hourly limit. (Failed
933 tests are limited to one email per account per hour, so a morning of
testing is one message.) A call that shows *not known* is one the switch
reported nothing about; nothing reports a success, so the page never says
*connected*.

A real 911 call that the carrier refuses as registered is treated the same
way, one step earlier: the switch logs a `WARNING` containing
`was refused by the carrier as registered`, offers the call again as an
unregistered caller, and you are emailed `A 911 CALL WAS REFUSED AS
REGISTERED` every time. If that last attempt fails too, the DID NOT CONNECT
email follows it. Either email means the same first thing: ring the account.

**Not yet proven.** Nothing in this release has been tested against a live
Telnyx connection, and one part of it is a judgement:

- Telnyx's current page for dynamic E911 asks for the callback number in
  `From` (in +E.164), the device's `sip_from_id` in `P-Asserted-Identity`, and
  its `sip_geolocation_id` in `Geolocation`. **What changed:** until this
  release the switch sent the `sip_from_id` in *both* `From` and
  `P-Asserted-Identity` — the trunk builds one from the other — with no
  telephone number anywhere. On the first production server both 933 tests
  from registered phones (a desk phone and a mobile app) were **refused as
  registered** in that form, and the switch offered them again on the last
  resort, without the address. A registered phone's trunk attempt now goes by
  `trunk-<id>-e911` and sends exactly the documented form:

  ```
  INVITE sip:933@sip.telnyx.com:5060 SIP/2.0
  From: "…" <sip:+16145550100@sip.telnyx.com>;tag=…      the callback number Telnyx holds for the phone
  P-Asserted-Identity: <sip:SIP_FROM_ID@sip.telnyx.com>   the phone's sip_from_id
  Geolocation: SIP_GEOLOCATION_ID                         the phone's address id
  ```

  The number in `From` is the one the phone was registered with — the one
  Telnyx keeps until the phone is registered again, shown for it on the
  Emergency page — not whatever the rule would choose today. That the
  refusal was caused by the missing number is inferred from Telnyx's page and
  from the last resort getting through; it has not been seen in a capture.
  **What the 933 test must now read back** from a registered phone: that
  phone's callback number, its address, and *emergency routing is active* —
  and the Emergency page must show the call with **no** *REFUSED AS
  REGISTERED*. See *Proving the registered form* below.
- The `Geolocation` header is added on the **trunk** road only. A call that
  leaves by a hand-installed `telnyx-emergency` still carries the
  `sip_from_id` in both `From` and `P-Asserted-Identity` and no
  `Geolocation` — the old form. Making that road send the documented form
  takes `send_pai=no` in your copy of the file *and* a dialplan change the
  portal does not make (the first `Dial()` is left exactly as it was);
  `deploy/asterisk/pjsip-emergency.conf` says what. If Telnyx refuses a call
  there, the switch goes on to `trunk-<id>-e911`; if Telnyx connects it as
  unregistered, nothing goes on. An account with a trunk does not need that
  file, and is better without it.
- A phone with no registered address presents its callback number (see
  [the callback number](#emergency-calls-the-callback-number) below). Telnyx
  connects that as an unregistered call — better than the 404 an empty caller
  id gets, and still a fail on 933.
- Because the first of these is a judgement, a registered phone has a last
  resort: if Telnyx **refuses** its call as registered, the switch offers it
  once more by the same trunk exactly as an unregistered phone would — its
  callback number, no `Geolocation` — and tells you (the row above
  that begins *REFUSED AS REGISTERED*). That keeps a real 911 call from
  failing over the form of a header. It does not make the address arrive,
  and Telnyx bills such a call as unregistered. **So a 933 call from a
  registered phone that passes is the gate**: until you have heard one, 911
  from this system is connected at best without its address.
- **Registering a phone again** (see
  [the callback number](#emergency-calls-the-callback-number) below) makes
  the new registration on the address Telnyx already holds for the phone,
  while the old registration is still there — and, where only the name
  changed, with the same callback number. Nothing Telnyx publishes says it
  accepts a second endpoint on one address, or two with one number, and
  nobody has pressed it against a live account. If Telnyx refuses, the phone
  **keeps the registration it had** and the page says so, in Telnyx's words.
  **Send those exact words from the first real press to whoever looks after
  this system** before doing anything else: whether the portal should then
  remove the old registration first is the owner's decision, and it has not
  been made. The only way round it today is to change the address (even just
  the unit), save, and register: that registers the address afresh, but the
  phone has **no registration from the save until that succeeds**. The old
  registration is listed on the account's Emergency page under *Left at the
  carrier* and removed at Telnyx by the portal within about a quarter of an
  hour. Do it only when the phone is not needed for a 911 call meanwhile.
- Telnyx gives an endpoint a status — *pending*, *activated*, *rejected* —
  and says a 911 call placed before the endpoint is activated reaches a
  national call centre without the address. It does not say how long
  activation takes. After creating an endpoint the portal reads it back
  until Telnyx says *activated*, for as long as it waits for an address
  (twenty seconds, `E911_ACTIVATION_WAIT_MS`). If Telnyx rejects it, the
  portal deletes that new endpoint again and says so. If Telnyx has simply
  not activated it by then:
  - a phone that was already registered **keeps the registration it had**,
    exactly as it was, and the new endpoint is deleted again. Press again a
    few minutes later; if it never activates in time, report Telnyx's words.
  - a phone that was not registered keeps the new endpoint, as it always
    did, and shows **registered, not yet activated**: it has nothing to
    lose, and once Telnyx activates the endpoint its 911 calls carry the
    address. Press **Check with carrier** a few minutes later; when it says
    activated the warning clears, and then test with 933.

  **Check with carrier** fails a registration whose endpoint Telnyx does
  not hold as *activated*.

A 933 call that passes settles the first four of them; the last two show
themselves the first time a phone is registered again. One that does not is what to take
to Telnyx support, with the call as the switch sent it:

```bash
sudo asterisk -rvvv
  pjsip set logger on        # then dial 933 once, and copy the INVITE and its reply
  pjsip set logger off
  exit
```

#### Proving the registered form

Do this once after the update that brings `trunk-<id>-e911`, on an account
with a trunk of its own, from a phone whose address shows as **registered**
on its Emergency page — the desk phone first, then the mobile app.

1. **Update**, as always: `sudo ./scripts/update.sh`. The sync it runs
   writes the companion into `/etc/asterisk/pjsip.d/trunks.conf` and reloads
   the SIP stack; nothing is edited by hand.
2. **Check the switch loaded it.** Find the trunk's number (`trunk-<id>`) on
   the doctor's *Emergency calling* line or under *Trunks*, then:

   ```bash
   sudo asterisk -rx "pjsip show endpoint trunk-4-e911" | grep -E "Endpoint:|send_pai|send_rpid|trust_id_outbound|identify_by|aors|outbound_auth|from_domain"
   sudo node scripts/asterisk-doctor.mjs        # "Emergency calling" must not warn
   ```

   A pass: an `Endpoint:  trunk-4-e911` line with the same state as
   `trunk-4`, `send_pai : false`, `send_rpid : false`,
   `trust_id_outbound : true`, `identify_by : ip`, and the trunk's own
   `aors`, `outbound_auth` and `from_domain`. `Unable to find object
   trunk-4-e911` means it did not load: the doctor says
   `REGISTERED PHONES ARE SENT TO THE CARRIER IN THE FORM IT REFUSED`, and the
   reason is in `/var/log/asterisk/messages` (search for `trunk-4-e911`).
   Until it loads, a registered phone's call goes by `trunk-4` in the old
   form, so nothing is worse than before the update.
3. **Start the capture**, so whatever happens is kept:

   ```bash
   sudo asterisk -rvvv
     pjsip set logger on
   ```

4. **Dial 933 from the desk phone** and listen to the end of the readback.
5. **Stop the capture:** `pjsip set logger off`, then `exit`.

**A pass reads back** that phone's **callback number** (the one shown for it
on the Emergency page), its **address**, and says **emergency routing is
active**. On the Emergency page, under *911 calls and tests*, the call is
listed and does **not** say *REFUSED AS REGISTERED*. In the capture, the
first INVITE to `sip:933@` the Telnyx host after the one to
`telnyx-emergency` (if any) is the companion's: `From` holds the callback
number with its `+`, `P-Asserted-Identity` holds the phone's `sip_from_id`
(as on the Emergency page's *Check with carrier*), there is one
`P-Asserted-Identity` and one `Geolocation`, and Telnyx's final answer to it
— after the usual `407` asking for credentials and the same INVITE sent again
with them — is `200 OK` (often after a `183`), not a refusal such as `403` or
`404`. Record the result on the Emergency page (*Record a test*), then repeat
from the mobile app.

**A fail** is anything else. If the page says *REFUSED AS REGISTERED*,
Telnyx answered the companion's INVITE with a refusal: copy that INVITE,
Telnyx's reply to it (the status line and reason, e.g. `404 … D8` or
`403 … D35`), and the INVITE and reply that followed. **Before you share
them, delete every `Authorization:` and `Proxy-Authorization:` line** — they
carry the trunk's SIP username and a digest of its password. The logger
never prints the password itself. Send the rest, with the time of the call,
to whoever looks after this system and to Telnyx support.

### Emergency calls: the callback number

**The number 933 reads back has to be the caller's own, and ringing it has to
ring somebody.** It is the number a dispatcher rings when a 911 call drops.
The first account to pass the test above heard a number that was the
account's and was routed nowhere: it had been picked because it was the
account's first, and nothing had asked whether it rang anything.

**How it is chosen.** By one rule, for every phone, and only ever from the
active numbers the account itself holds:

1. a number routed **straight to the line the phone is on** — it rings that
   phone back (of several, the one that is also the line's caller ID);
2. the **line's caller ID**, when something answers it;
3. the **account's caller ID**, when something answers it;
4. **another number of the account that somebody answers** — a ring group, a
   queue, a menu or a receptionist first, then a colleague's line, then one
   that only reaches a voicemail box;
5. only when the account has nothing else, **a number that rings nothing** —
   and then every screen below says so.

"Something answers it" means what *Phone numbers* means by it: routed, to
something that exists and is switched on. A number an administrator **types**
for a phone is used instead of all of this, shown as typed, and kept until it
is cleared. The **name** sent is the one typed for the phone, else the
account and the person the phone is assigned to — or, for a phone assigned to
nobody, the person whose line it is on.

**The carrier keeps what it was given.** The callback number and the name go
to Telnyx once, when a phone is **registered**, and stay there until it is
registered again — whatever happens to the number afterwards. So the portal
keeps what it gave the carrier beside what it would send today, and says when
they differ. **Nothing registers a phone again by itself** — not an update,
not a restart, not the sync: it is a change at the carrier under the
account's name, and a person makes it.

**How to see it.** On the account's *Emergency (E911)* page, the column
**911 calls back to** shows, for every phone, the number and what ringing it
reaches. A number that reaches nobody reads **RINGS NOTHING — a dispatcher
calling back reaches nobody**. **Gaps to close** lists every registered phone
whose number at the carrier:

- is no longer one of the account's active numbers (it was moved, suspended
  or released — and may now ring somebody else's customer) — or, on a phone
  registered before this release, is simply **not one of the account's
  numbers**: the portal did not record who chose a number in those days, so
  it cannot tell a number that left the account from one somebody typed on
  purpose, such as a remote worker's mobile. The line says both, and what to
  do in each case;
- **rings nothing**, or only a voicemail box;
- is not the one that would be sent now; or whose name at the carrier is not
  the phone's name now.

Each has the number it would send instead and one button, **Register again
with …**; **Register all … again** does every one on the account — except a
phone whose number may have been typed on purpose, which is left to its own
button so that one press cannot replace a number that reaches its user. The
phone keeps the registration it has until the carrier has accepted the new
one and says it is activated, and keeps it if the carrier refuses. A press
works for at most forty seconds; on a large account it says how many phones
are left, for the next press. A line that offers no button says what to do
first — usually: route a number to that phone's line under *Phone numbers*.
The doctor says the same for every account at once, as a warning named
**Emergency callback numbers**. If that line says it **could not be checked**
for some accounts, nothing is known about them — it is not an all-clear.
The usual cause is running the doctor before the portal has been restarted
on the new release (the portal brings its database up to date when it
starts): restart it, and run the doctor again.

A callback number is typed with its country code, like `+15125550199`.
Exactly ten digits with no `+` are read as a US or Canadian number and stored
with `+1`, and eleven starting with `1` likewise; any other number without a
`+` is refused, with words that say to type it with its country code.

**After updating to this release, check every phone registered before it.**
The portal did not use to record what it gave the carrier, so for those
phones it assumes the number on file, and cannot know the name. For each
account:

1. Open *Emergency (E911)*. Read **Gaps to close** and the **911 calls back
   to** column.
2. Read each line before pressing anything. Where a line says the number at
   the carrier **is not one of this account's active numbers** and that the
   portal cannot tell whether somebody typed it on purpose, it is one of two
   things, and the line says both: **if it was typed on purpose, open the
   phone, type it in as the callback number and save: it is then kept. If
   not, register the phone again**, which sends the number the line names.
   (**Open this phone**, then **Keep …** and **Save only** does the first;
   that phone's own **Register again** does the second.) **Register all**
   never touches these.
3. Press **Register again** on each other phone listed (or **Register
   all**). For a phone that is not listed but was registered before this
   release, open it and press **Check with carrier**: it reads the number
   and the name Telnyx really holds and compares them with what would be
   sent now. If a press is refused, or says the carrier had not activated
   the new registration in time, the phone has kept what it had: see *Not
   yet proven* above for what to do next.
4. Wait a minute. Registering again gives the phone a new id at the carrier
   and removes the old one, and the switch sends the old one until
   `phonesystem-sync` has run (about two seconds after the press where the
   apply unit is installed, otherwise within the minute). A 911 call from
   that phone in between names a registration the carrier no longer has;
   what Telnyx does with one is not known, and at best it is connected
   without its address. So do this when the phone is not in use, and do not
   leave an account half done.
5. Dial **933** from the phone. The number read back must be the one shown
   for that phone — its own — and the row under *911 calls and tests* shows
   the same number as "calls back". Ring it from a mobile: the phone, or
   somebody who can find its user, has to answer.

On a call from a registered phone the switch does not send the callback
number at all — Telnyx has it from the registration — so a wrong number read
back there is put right by registering again, not by anything on the switch.
On a call from a phone with **no** registered address the number read back is
the caller ID of the call, chosen by the same rule and written into the
dialplan at the next sync.

---

## 9. Before you take real calls

- [ ] `curl -s localhost:4000/api/health` on the server → `config.unsafe: 0`
      (from the internet, health answers only that the portal is up)
- [ ] `npm run doctor` green **on this host**, under the Node systemd runs
- [ ] `phonesystem-sync.timer` is enabled, and a change made in the portal
      appears in `/etc/asterisk` within a minute — without this the portal is
      a system of record the switch has never been told about
- [ ] Sign in over HTTPS as the administrator from §3; `DEMO_MODE=false` means
      no one-click logins, so that account is the only way in
- [ ] No demo data: the platform dashboard should show no resellers you did
      not create
- [ ] Place a call between two extensions on one tenant, and check it appears
      in Live calls and then in Call history
- [ ] Leave a voicemail and play it back from the portal — this proves the
      spool permissions
- [ ] Send a fax and receive one; the received one should arrive by email **as
      a PDF**
- [ ] Send a quote to yourself and accept it from the link
- [ ] `sudo node scripts/watchdog.mjs --test-alert` has put a test message in
      your inbox, and an outside check is set — see
      [Being told when it breaks](#95-being-told-when-it-breaks). Without the
      first nobody is told when the service breaks; without the second
      nobody is told when the server itself is gone
- [ ] `sudo node scripts/asterisk-doctor.mjs` shows **Emergency calling**
      green, and on each account a **933** call from a registered phone has
      read back the callback number and the right address **and said
      emergency routing is active** — see
      [Emergency calls: the road to the carrier](#emergency-calls-the-road-to-the-carrier).
      Nothing else proves 911 connects.
- [ ] The number 933 read back was that phone's **own**, and ringing it
      rings the phone — and the doctor's **Emergency callback numbers** line
      names no phone. See
      [Emergency calls: the callback number](#emergency-calls-the-callback-number).
- [ ] On each account, fill in **Emergency (E911) → Send the alert to**. The
      same 933 call sends the on-site 911 notice marked `TEST ONLY` — to the
      email address, or by ringing the extension — and is listed on that page
      with its result. An account that skips this still has its 911 calls
      placed; nobody on site is told, and you are emailed when it happens. See
      [The on-site notice](../README.md#the-on-site-notice-karis-law)
- [ ] **Record each phone's 933 test** on its account's Emergency page
      (*933 tests, phone by phone* → *Record a test*), and keep doing it when
      a phone is added or moved: the card flags phones never tested and
      phones registered differently since they passed
- [ ] **Put a 911 warning sticker on every phone you send out**, and send
      spare ones for phones the customer buys elsewhere. The rules for this
      kind of service (47 CFR 9.11(b)(5)) expect a label on the equipment as
      well as the notice; the portal shows the notice and records who
      accepted it, but it cannot stick a label on a phone
- [ ] **Read the 911 limitations notice** in `docs/legal/911-notice.md`
      (Agreements → *911 limitations notice*). Every customer administrator
      is asked to accept it once, at sign-in, before they can use the portal;
      staff and resellers are never asked. If you change it, raise the
      version line at the top (`**Version 2, dated …**`) and everyone is asked
      again. A notice that still has a `[bracketed placeholder]` in it, or no
      version line, is shown to nobody, and the portal's log
      (`journalctl -u phonesystem`) has a line starting `[legal]` saying why
- [ ] **Publish the service terms only once a lawyer has approved them.**
      Until you do, nobody is asked to accept terms, at sign-in or on a quote.
      Have `docs/legal/customer-service-agreement.md` finished until every
      `[bracketed placeholder]` is filled in, and approved. **Do not edit it
      on this server**: the checkout belongs to `update.sh`, and a file
      changed in place makes the next update stop with "something was edited
      in place". Commit the approved text to the repository's `main` branch
      (or have whoever looks after the code do it), run `sudo
      ./scripts/update.sh` as for any update (§10), then as the
      platform operator open Agreements → *Customer Service Agreement* and
      choose *Publish this version*. The portal refuses to publish a text with
      a placeholder left in it, or with the opening *Draft … not reviewed by
      a lawyer* note still at the top: take that note out once it is approved. Publishing freezes that text in the database;
      editing the file afterwards changes nothing anyone has accepted, and
      publishing the new text asks every account's administrator again
- [ ] Download the evidence when you need it: Customers → *911
      acknowledgements (CSV)* (one line per account: accepted or not, when,
      by whom) and *Every acceptance* (every row ever recorded, including
      accounts since closed). Resellers see their own customers
- [ ] **Review the tax table** — it ships as 51 unverified estimates and the
      screen says so
- [ ] **Review the Ohio surcharges** on the same screen — federal USF, state
      and county sales tax and the 911 fee go on every Ohio bill as their own
      lines, at shipped rates nobody at your company has checked. See
      [pricing.md](pricing.md#surcharges-a-state-billed-line-by-line)
- [ ] Review the wholesale rates; the seeded ones are illustrative. One deck
      costs every account, and an empty one records every call at $0.00. A call
      is priced by the number it rang, for calls that started after the date on
      the rates page; earlier ones keep their price
- [ ] Set the billing state on each account — it is the tax added on top of
      wholesale, resolved when the trunk is created. Accounts that predate
      this have none, and `sudo node scripts/billing-states.mjs` fills them
      in from the addresses already on file (`--dry-run` first if you want to
      look). Run it as root: `server/.env` is not world-readable, so as
      yourself the script cannot find the database and refuses
- [ ] **Backups** — `update.sh` installs a nightly one
      (`phonesystem-backup.timer`), and the doctor's *Backups* lines say what
      it still needs from you: the key bundle copied off this server,
      somewhere named for recordings and voicemail (they are **not** backed
      up until you name it), and a second place for the bundles. Then prove
      one restores — `sudo node scripts/restore.mjs verify --latest` — and
      rehearse the rebuild once before the first customer. All of it is in
      [backup-restore.md](backup-restore.md)
- [ ] Set `E911_PROVIDER` / `CNAM_PROVIDER` / `PORTING_PROVIDER` to `telnyx`
      only when you mean it: E911 provisioning creates billable records, CNAM
      publishes to the caller-name databases, and porting files real requests
      with a losing carrier for numbers that belong to somebody
- [ ] **Nothing a customer relies on is still simulated** — the list below

### Carrier providers: nothing left simulated

Every carrier integration starts on a simulated driver, so the demo runs with
no credentials. A simulated driver looks finished from every screen: a
simulated E911 registration registers nothing and shows the address as
registered, and a simulated number order invents a number. Nothing fails, so
nothing tells you — which is why this is a list to go down rather than
something to notice. In `server/.env`, with `TELNYX_API_KEY` set beside them:

- [ ] `E911_PROVIDER=telnyx` — **the serious one.** Left simulated, 911
      addresses are not registered with the carrier and a 911 call would
      arrive with no location, while the portal shows each address as
      registered
- [ ] **Every 911 address saved before that change is registered again.**
      Changing the setting sends nothing: an address saved while E911 was
      simulated was never sent to the carrier, and the portal goes on showing
      it as registered. For each account open *Emergency (E911)*, open each
      phone's location and choose *Save & register with carrier*. *Check with
      carrier* on a location shows what the carrier really holds for it
- [ ] `NUMBER_PROVIDER=telnyx` — otherwise a number ordered in the portal is
      invented (555-01xx), and numbers bought at the carrier never appear
- [ ] `ASTERISK_DRIVER=ami` — otherwise the portal is not connected to the
      switch, and the calls and registrations it shows are invented
- [ ] `TRUNK_PROVIDER=telnyx`, or left out so it follows `NUMBER_PROVIDER` —
      otherwise the carrier connection made for a new account is invented.
      Trunks whose credentials you entered by hand are not affected
- [ ] `SMS_PROVIDER=telnyx` — or `off` if this platform does not text.
      Simulated, every text is written to the log and sign-in codes never
      arrive. Left out, it means `telnyx` wherever `TELNYX_API_KEY` is set
- [ ] `PORTING_PROVIDER=telnyx` — otherwise a port request is never sent, and
      is marked complete on a clock while the number stays where it was
- [ ] `CNAM_PROVIDER=telnyx` — otherwise a caller-name listing is never
      submitted
- [ ] `FAX_PROVIDER=telnyx`, with `TELNYX_FAX_CONNECTION_ID` — otherwise a
      fax sent from the portal is never dialled
- [ ] `TRANSCRIPTION_PROVIDER` set to `telnyx`, `openai` or `groq` (or
      `custom` with `TRANSCRIPTION_URL`) — or `off`. Simulated, voicemail
      transcripts are invented text

Set `TELNYX_API_KEY` **before or with** the first of these: a carrier provider
set to `telnyx` with no key is one of the configurations the portal refuses to
start on. Then `sudo systemctl restart phonesystem`.

Going live does not go back over anything. Whatever was done while a provider
was simulated stays as the stand-in left it: a 911 address shown as registered
that the carrier never received, a number that was invented, a port marked
complete that never moved, a caller-name listing that was never submitted. The
911 addresses are the ones that matter and the ones the portal counts for you
— see below. The rest have to be ordered, filed or submitted again.

Three places tell you what is left, and they read the same list:

- **The banner.** Sign in as the platform administrator. While anything above
  is simulated on a production server, a banner at the top of every page names
  each one, E911 first, with the line to set. Only platform staff see it — a
  reseller or a customer never does. *Hide for now* lasts until the browser
  tab is closed; the banner goes away for good when the setting is changed.
  Once E911 is live it stays, in red, for as long as any 911 address is still
  one registered while E911 was simulated, and names the accounts. No banner
  means no provider is simulated and no 911 address is left that way; it does
  not vouch for numbers, ports or caller-name listings made while theirs were.
- **The doctor.** `sudo node scripts/asterisk-doctor.mjs` **fails** on a
  simulated E911 provider once there is an account on the server, warns for
  each of the others, and prints `Carrier providers -- none simulated` when
  the list is done. With E911 live it also **fails** on
  `E911 addresses never sent to the carrier`, listing each account and how
  many, until every one has been registered again.
- **The log.** `journalctl -u phonesystem -b | grep '\[config\]'` shows one
  warning per simulated provider from the last start, and one for 911
  addresses never sent to the carrier. They are warnings: the portal starts
  regardless, because the phones on it are still somebody's phones.

A server counts as production when `NODE_ENV=production` or `DEMO_MODE=false`
(§3 sets both). In demo mode none of this is said: the demo is meant to be
simulated.

---

## 9.5 Being told when it breaks

The doctor finds what is wrong when you run it. Nothing ran it for you, so
Asterisk could stop, the carrier trunk could drop or the disk could fill and
the first you heard was a customer. A **watchdog** now checks every five
minutes and tells a person. `scripts/update.sh` installs it
(`phonesystem-watchdog.timer`); there is nothing to install by hand.

**The one thing you have to do is say where alerts go, and send a test:**

```bash
sudoedit /opt/phonesystem/app/server/.env        # add:  ALERT_EMAIL=you@yourdomain.com
sudo node /opt/phonesystem/app/scripts/watchdog.mjs --test-alert
```

The test sends one message, marked as a test, by every route that is set, and
says which worked. Look for it in your inbox (and the spam folder) before you
rely on it. No restart is needed: the watchdog reads `server/.env` on every
run.

### What is watched

| Check | It alerts when | What customers notice |
|---|---|---|
| The portal | `/api/health` on the server does not answer, or the `phonesystem` service is not running | Nobody can sign in; phones cannot fetch their settings |
| The portal's link to Asterisk | the portal says its manager connection is down | Calls still connect, but the portal shows no live calls and records no call history, so those calls are missing from billing |
| Asterisk | it is not running, or does not answer `asterisk -rx` | No calls at all |
| The carrier trunk | a registration to the carrier is not `Registered`, or the carrier does not answer | No calls in or out; extensions still reach each other |
| Registered phones | the number registered falls to zero, or by more than half since the last run (when there were at least 5) | Those phones cannot make or receive calls |
| Disk space | a disk holding the database, recordings, voicemail, `/var/log` or `/var/spool/asterisk` is low | A full disk stops voicemail, recordings and then the portal |
| Certificates | a certificate the portal or Asterisk presents runs out in under 21 days (warning) or 7 (broken), or has run out | Phones on TLS and the browser softphone stop connecting |
| Configuration sync | `phonesystem-sync.timer` is stopped, its last run failed, or it has not run for 10 minutes | Changes made in the portal never reach the phones |
| Backups | the last good backup is more than two days old, or the last run failed or was refused (not while you have switched the backup timer off: that is your decision, and the doctor reports it) | Nothing yet — until the day the server is lost |
| fail2ban | it is not running, or the SIP jail is not | Nothing yet — the switch is open to password guessing |
| Phones after an update | a desk phone that was registered before the last update is not, ten minutes after it — by account and name | That phone cannot make or receive calls |
| A test call on the switch | a call to an echo on this server is not answered, or its sound does not come back | Calls fail, or connect with no sound |
| A test call out and back (off until you turn it on) | two calls in a row, out by the carrier and back in, do not work | Calls to or from outside fail or have no sound |

**Disk space** is a warning below 15% free and broken below 7%, with two
adjustments so that it means the same thing on a small disk and a large one:
under 1 GB free is always broken, and a disk with more than 20 GB free is
never called broken (nor one with more than 100 GB free warned about),
whatever the percentage.

**Phones** registering fewer than before is only an alert when the drop is
sudden. A drop that is still there a day later is taken as the new normal
(an office closed, phones were removed); zero never is.

**Phones after an update.** `update.sh` writes down which desk phones are
registered before it changes anything. Ten minutes after it has finished the
watchdog looks for each of them. It is a warning, not a failure, and it undoes
nothing: a phone somebody has unplugged looks the same. The list, at any time
in the day after an update: `sudo node scripts/phones-back.mjs`. Apps on
mobiles and in browsers are left out; they come and go all day.

**Test calls.** Everything can look right and calls still have no sound, so the
watchdog makes one. Every 15 minutes a phone that exists only for this calls an
echo on the switch, plays a tone, and has to hear that tone come back. The call
never leaves the server and costs nothing. A test that has never worked on your
server tells nobody: it shows as *not checked*, with the reason, on the
Security page. Turn it off there.

The one **out by the carrier and back in** costs money, so it is off until you
pick a number for it on the Security page and agree to the price shown there. It
rings one of the numbers on your own platform, one to three times a day,
and the switch itself refuses a fifth in a day. The call comes back in on that
number and goes to the echo: nobody's phone rings, and it is on no account's
history or bill. Anybody else who rings the number gets through as always, even
at that moment, unless they show the very caller ID the test does in the few
seconds it is out: they get the echo.

That depends on your carrier **passing on the caller ID**, which is how the
switch knows its own call. A carrier that changes it delivers the call to the
business whose number it is: their phone rings, and it is on their history. So
a failure stops it. If the first call after you pick the number does not come
back, or a later one is answered and its sound is not heard, no more are made;
one that nobody answered is tried once more, and then stopped too. You are told,
and it starts again when you press **Try again** on the Security page. There is
nowhere to type a number, so 911, 933, 988 and 711 can never be one. It is put
off while an emergency call is in progress.

Neither can tell you that the server is gone or cannot be reached. A test call
**from another machine** can: [outside-probe.md](outside-probe.md).

A check that cannot be made on this server — no `asterisk` command, not run
as root, no HTTPS on the portal — is reported as *not checked* and never
alerts.

### When it tells you, and when it does not

- Something has to be wrong on **two runs in a row** before anybody is told,
  so a restart or an update is not an alarm. That makes it about ten minutes
  from breaking to the message.
- You are told **once**, then reminded **every six hours** for as long as it
  stays wrong, and told **once more when it is working again**.
- Several things wrong at once arrive as **one message**.
- Every message says what is wrong, since when, what customers are
  experiencing, and the first command to run.
- Something newly broken, and something working again, is always sent.
  Reminders stop for the rest of the day once 24 messages have gone in a
  day.
- A check that keeps flapping — broken, working, broken again — is told
  twice as it happens. After that, its "working again" waits until it has
  stayed working for an hour (twice as long each further time that day, up
  to six hours), and while it waits nothing new is sent about it: the
  reminders carry on and say it has been on and off. So one flaky check is a
  handful of messages a day, and it never stops anything else being told.
- A message that could not be sent is kept and tried again on the next run,
  for up to a day.

### Where alerts go

All in `server/.env`; `server/.env.example` describes each.

| Setting | What it does |
|---|---|
| `ALERT_EMAIL` | Who is emailed. Several addresses with commas between them. **Set this.** Unset, alerts go to `MAIL_FROM`, which is usually a no-reply address nobody reads |
| `ALERT_SMS` | Also text this mobile number. Only when texting is live in the portal (a Telnyx key, and `SMS_FROM_NUMBER` or `TELNYX_MESSAGING_PROFILE_ID`) |
| `ALERT_WEBHOOK_URL` | Also POST the alert as JSON to this address (Slack, Teams, PagerDuty). Must be `https://` |
| `WATCHDOG_PING_URL` | An outside check to visit after every run that finds nothing broken — see below |
| `WATCHDOG_IGNORE` | Checks never to send anything about — see below. Unset, nothing is ignored |

Email is sent by the watchdog itself, through the mail settings the portal
uses (§3), so it still arrives when the portal is down. If mail is not set
up, or is set to `MAIL_DRIVER=file`, nothing can be emailed and the doctor
says so.

### Leaving something alone

Some things stay wrong on purpose, or are for somebody else to put right — a
customer's own carrier trunk whose password they never fixed, say. Left as
it is, that is a reminder every six hours for good, and the outside check
(below) is never visited while it lasts, so that service tells you the server
is dead around the clock. Name it in `WATCHDOG_IGNORE` instead, with commas
between:

```bash
sudoedit /opt/phonesystem/app/server/.env        # add, for example:  WATCHDOG_IGNORE=trunk-7
```

It takes the name of one check — `portal`, `manager-link`, `asterisk`,
`trunks`, `phones`, `disk`, `certificates`, `sync`, `backups`, `fail2ban`,
`update-phones`, `test-call`, `outside-call` —
or one carrier trunk by the name the switch gives it, `trunk-` and its
number (the name is in the alert: `trunk-7-reg is Rejected`). Naming one
trunk leaves the platform's own trunk watched. What is named is still
checked and still shown on the Security page and by `--once --verbose`;
nobody is told about it, and it does not stop the outside check being
visited. The doctor lists what is ignored every time it runs. Take it out
again once it is put right; the next run reads it.

A backup timer you have switched off yourself
(`systemctl disable --now phonesystem-backup.timer`) needs nothing here: the
watchdog does not report backups while the timer is off.

### The thing it cannot tell you: the whole server is gone

The watchdog runs **on** this server. If the server loses power or its
network, the watchdog goes with it and sends nothing. **You still need a
check from outside.** Any of:

- **A dead man's switch.** Make a check at [healthchecks.io](https://healthchecks.io)
  (or any service like it), tell it to expect a visit every 5 minutes with a
  grace time of 15, and put the address it gives you in `WATCHDOG_PING_URL`.
  The watchdog visits it after every run in which nothing is broken (what
  `WATCHDOG_IGNORE` names does not count); when the visits stop — the server
  is gone, or something on it is broken — that service emails or texts you
  itself.
- **An uptime monitor** (UptimeRobot, Pingdom, your hosting company's)
  pointed at `https://your-portal/api/health`. From the internet that address
  answers only that the portal is up, which is all a monitor needs.
- **A test call from another machine**, which is the only one of the three that
  proves a call can be made: [outside-probe.md](outside-probe.md).

Until one of these is set the doctor warns: *if this server dies, nothing
will tell you.*

### Looking for yourself

```bash
sudo node /opt/phonesystem/app/scripts/watchdog.mjs --once --verbose   # every check, now. Records nothing, tells nobody
sudo systemctl start phonesystem-watchdog                              # one of the timer's runs, now
sudo journalctl -u phonesystem-watchdog -n 40 --no-pager               # what the last runs said
systemctl list-timers phonesystem-watchdog.timer                       # when it last ran and runs next
```

The portal shows the same findings to the platform administrator on the
**Security** page, and says so there when the watchdog itself has stopped.
`sudo node scripts/asterisk-doctor.mjs` has a **Watchdog** section: whether
the timer is running, when it last ran, where alerts go, and whether an
outside check is set.

What it found is kept in one small file,
`/var/lib/phonesystem/watchdog-state.json`, replaced on each run. Beside it, for
a day after an update, is the list of phones to look for. It writes nothing
else, so it cannot fill the disk it is watching.

To switch it off: `sudo systemctl disable --now phonesystem-watchdog.timer`.
An update does not switch it back on.

---

## 9.6 Closing a customer's account

**Cancel it; do not delete it.** On **Customers**, *Cancel account* (or the
account's Settings → Account → *Status and contract*) asks for the date it
takes effect — today, or a day already past — and a reason, and lists what
will happen before you confirm. The README's *Closing an account* has the
whole of it; on the server, this is what you will see:

- **The switch.** The push that follows (automatic, or `sudo node
  scripts/sync-asterisk.mjs`) removes `pjsip.d/tenant-<id>.conf` and
  `extensions.d/tenant-<id>.conf` and drops the account's numbers from the
  inbound dialplan; it logs them as removed "(account gone or cancelled)". Its
  phones stop registering at once. Every other account's configuration is left
  exactly as it was.
- **Sign-in.** The account's people are refused at every sign-in with a plain
  message telling them to contact their provider, and sessions they already
  had stop on their next request. Staff are not affected.
- **Billing.** The automatic run makes nothing for it, and *Generate invoices*
  skips it with the reason. Invoices already issued stay open and payable.
- **Numbers and 911.** Nothing is released at the carrier. The numbers stay
  on the account — and on your carrier bill — until somebody releases or ports
  them, and the idle-numbers report lists them as *Account cancelled*. Its 911
  registrations stay at the carrier until somebody removes them there; the
  account's Emergency page lists them. Release the numbers and remove the 911
  registrations yourself once you know the customer is not porting away: both
  are done in the carrier's own portal (Telnyx: *Numbers* to release a number,
  and the number's or *Dynamic E911* settings to remove its emergency address).
  Removing a phone's location on the Emergency page, or deleting the phone,
  now asks the carrier to remove its registration as well; what the carrier
  could not be made to remove is listed under *Left at the carrier* there (see
  §9.7).

*Reactivate* undoes all of it. Both are in the audit log.

**Delete** refuses an account that has any invoice, payment, call record or
911/terms acceptance, and says to cancel it instead. An account with none of
those (one made by mistake) is deleted as before.

**How long records are kept.** Seven years, unless
`ACCOUNT_RECORD_RETENTION_YEARS` in `server/.env` says otherwise (whole
years; unset or invalid means 7), counted from the latest of the effective
date, the day the cancellation was recorded, and the account's newest
invoice, payment or call record. A backdated effective date therefore never
makes records purgeable early. After that, the platform's
super administrator — nobody else — can purge the account with Delete and its
name typed to confirm; that removes its invoices, payments and call records
with it. Nothing is ever purged on its own. 911 and terms acceptances are
never deleted, even by a purge. Database backups still hold whatever was in
them when they were taken, so a purge is not complete until those age out
too.

Nothing needs doing on update: existing accounts keep their status, the new
columns are added on the next start, and no new setting is required.

---

## 9.7 911 addresses are per device

**A 911 address belongs to a device and to nothing else** — not to the person
holding it, not to their line, not to a phone number. The README's *Where a
device's 911 address is set* has the whole of it; in short, every screen that
shows a device sets its address with the same form: the **911** column and the
edit dialog on **Devices** (and a prompt straight after a device is added),
each device on a person's **Devices** tab under **Users**, the full list on
**Emergency (E911)**, and the mobile app itself. The **911 (devices)** column
on **Users** is a roll-up of the person's devices, never an address of theirs.

Registering stays an account administrator's job, except that the person a
**mobile app or softphone** is assigned to may register it themselves, since
it moves with them. A desk phone or ATA is registered by an administrator.

**What this update does on its first start.** A line used to be able to hold a
911 location of its own (`extensions.e911_location_id`). No 911 call read it,
and it let one account read another's address on a profile page. On the first
start after updating, the portal writes an audit-log row for every line that
pointed at a location (action `e911.line_location_removed`) and then removes
the column; it logs `[db] dropped extensions.e911_location_id`. No device's
address changes. Nothing needs doing. To see what was recorded:

```bash
cd /opt/phonesystem/app/server
sudo -u phonesystem node --input-type=module -e \
  "import 'dotenv/config'; const { db } = await import('./src/db/index.js');
   console.table(db.prepare(\"SELECT created_at, tenant_id, entity_id, detail FROM audit_log WHERE action = 'e911.line_location_removed' ORDER BY id\").all());"
```

It only reads. A row with no
`tenant_id` is one whose line pointed at another account's location, or at
one that no longer existed; it is shown to platform staff only, and without
the address.

**Deleting a device removes its 911 registration at the carrier** — from the
Devices page, and when a device goes with its line, its person, an app install
retired over the limit, or a fax line. The carrier is never allowed to stop
the delete: when it cannot be reached or refuses, the device is deleted
anyway, the server logs `[e911] the carrier's 911 registration of deleted
device … is still there`, and the account's Emergency page lists it under
**Left at the carrier** with a **Remove at carrier** button. One the carrier
keeps refusing can be removed in the Telnyx portal by hand, and the button
pressed once more to clear it.

**Changing a registered device's address** lists its old registration there
too (reason *its 911 address was changed*), and the server removes it at
Telnyx within about a quarter of an hour; it waits a minute first, because the
switch can still name the old endpoint until its next push. Deleting an
account asks once more about anything still listed, then drops those rows
with the account; the ids of everything Telnyx still holds for it are in the
delete's audit entry under `e911_left_at_carrier`.

**Check the Telnyx portal once, by hand.** Look through your phone numbers'
settings in the Telnyx portal for an emergency address set on a *number*
(Telnyx's static E911). The portal never sets one, and on a number that also
carries a device's calls it can put the wrong address on a 911 call. Remove
any you find there.

## 9.8 Call queues: the wallboard, agents and supervisors

**What changed.** Call queues now actually exist on the switch. Before, a
queue saved in the portal was never given to Asterisk, so callers went straight
to the queue's overflow and no agent ever rang. The sync now writes
`/etc/asterisk/queues.conf` and reloads the queue module whenever a queue or
its agents change. **After this update, a queue that has agents will ring them**
— which is what it was set up to do. Look at your queues once (Call routing →
Queues) and check the agents listed are the people who should be answering.

Also new: queue reports fill in as calls happen, each queue has a live
**Wallboard**, agents can log in, log out and take breaks from the portal or
their phone, and an account can switch on supervisor listen / whisper / barge.

**What to type.** Nothing beyond the usual update:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

Then check the switch has the queues:

```bash
sudo asterisk -rx "queue show"
```

You should see each queue as `<account>-<number>` with its agents. If the sync
log says `WARNING ... queues.conf has queues in it that were not written by the
portal`, somebody wrote that file by hand; move it aside and the next sync
(within a minute) writes it:

```bash
sudo mv /etc/asterisk/queues.conf /etc/asterisk/queues.conf.by-hand
```

The reports need the switch to send queue events to the portal, which it does
under the `agent` class on the portal's line in `/etc/asterisk/manager.conf`.
The sync adds it there if it is missing and tells the switch to re-read the
file; you do not need to do anything.

**Codes on the phone.** `*48` and the queue number logs in or out of a queue;
`*46` starts or ends a break in every queue you answer.

**Supervisor monitoring is off** on every account. An account's own
administrator switches it on at the bottom of any queue's wallboard, after
ticking that callers are told calls may be monitored. Before you switch it on
for your own account, put a "this call may be monitored or recorded" message
at the start of your calls if any of your phones are in an all-party state
(the card lists them). Once on, administrators — and people marked
**Supervisor** on the Users page — get **Listen / Whisper / Barge** buttons on
the wallboard (their own phone rings first), or dial `*51` / `*52` / `*53`
followed by an extension. Every use is in the activity log.

---

## 9.8 Invoice emails, reminders and restricting calls for non-payment

**Nothing needs doing on update, and nothing changes until you turn it on.**
The new tables and columns are added on the next start. Every switch is off,
so the next billing run makes and sends exactly what it did before, and no
account's switch configuration changes.

To start collecting:

1. **Mail first.** Settings → *Email delivery* → send yourself a test. With
   no mail configured nothing below is sent, and no account is ever
   restricted, because a restriction follows a notice that was delivered.
2. **Invoices → Collections → Settings.** Write *How to pay* (bank details or
   where to send a cheque — it is printed on invoices and is not a secret
   store), then turn on what you want: emailing invoices with a PDF,
   reminders (3, 10 and 20 days past due unless you change them), a late fee,
   and restricting calls (final notice 30 days past due, restriction 7 days
   after it). Each applies to invoices issued from the day you turn it on.
   If `INVOICE_EMAILS` is set in `server/.env`, it decides whether invoices
   are emailed and the switch says so; remove the line to let the switch
   decide.
3. **Look at the messages** under *Email templates*: *Invoice issued, with
   PDF*, *Payment reminder*, *Final notice before calling is restricted* and
   *Outgoing calls restricted*.

All of it runs from the hourly billing sweep (even with `BILLING_AUTO=false`,
like the invoice emails it follows); the service log has a `[billing]` line
for each reminder, fee, notice, restriction and lift.

**The recording a restricted caller hears.** By default Asterisk's
`cannot-complete-temp-error` where it is installed -- it is in the *extra*
sounds package, not the core one -- and otherwise `cannot-complete-as-dialed`,
which is in the core package every install has.
To use your own, put `custom/calling-restricted.wav` (or `.gsm`, `.ulaw`,
`.sln`) in Asterisk's sounds directory, readable by the asterisk user, and
push the configuration again (`sudo node scripts/sync-asterisk.mjs`): the
portal looks for it when it writes the dialplan. (An account stopped for passing
its daily calling limit has a recording of its own, `custom/calling-stopped`; see
`docs/outbound-ceiling.md`.) Restricting an account
changes only its own `extensions.d/tenant-<id>.conf` and its own
`[outbound-tenant-<id>]` section of `extensions.d/outbound.conf` (so a call
forward, or an extension or menu pointed at an outside number, is refused
too); 911, 933, 988 and 711 lines are never touched, and an account that is
not restricted gets files identical to before.

**When mail cannot be sent.** A reminder or final notice that the mail server
did not take — it was down, or it refused the message for a fault of its own
such as an unverified sending domain or a wrong password — is not recorded
and is tried again on the next hourly run; the log says once a run how many
are waiting and why. Only a message that went, or one refused because the
address itself does not exist (a bounce), counts as done. Each is sent at
most once even if two runs overlap.

**Bounces you must watch yourself.** The portal records a refusal the mail
server gives while a message is being handed over (a 5xx to the recipient),
which is what an SMTP relay gives for an address that does not exist. It does
**not** receive bounces that arrive afterwards: a bounce email to `MAIL_FROM`,
or Amazon SES and Telnyx bounce notifications. With SES or Telnyx as the mail
driver, most bad addresses show up only that way. Either read the `MAIL_FROM`
mailbox, or forward SES bounce notifications (SES → *Configuration sets* /
the identity's *Feedback notifications*) to a mailbox somebody reads, and
correct the account's billing email when one arrives — the *bouncing* badge
clears itself the next time a message to the corrected address is accepted.

## 9.9 Tax-exempt accounts and the Form 499 worksheet

**Nothing needs doing on update.** Two tables (`tax_exemptions`,
`tax_exemption_certificates`) and two invoice columns (`tax_exempt_cents`,
`tax_exemption`) are added on the next start. No account is exempt until
somebody records it, so the next billing run makes exactly the invoices it
did before.

**Recording an exemption.** Customers → *Edit* on the account → *Tax
exemption*. The platform, and the account's reseller with pricing access, can
change it; the account's own administrators see it (on their Billing page)
but cannot change it. Tick what the certificate exempts, and enter its
number, the state that issued it and its expiry date, then *Save exemption*.
Upload a copy of the certificate (PDF, PNG or JPEG, up to 5 MB) beside it.

- **Sales and communications tax** is what a state's exemption certificate
  is for. It takes off the state's tax lines and its county and city lines,
  **only in the issuing state**: a Texas certificate on an account billed in
  Ohio exempts nothing, and the panel says so.
- **911 fees** and **universal service funds** start off, and should stay off
  unless you are sure. Almost no state exempts its 911 fee, and only a buyer
  that contributes to the federal fund itself (a carrier reselling the
  service, with its own FCC filer ID) is exempt from USF. Ticking either by
  habit leaves off charges you owe.
- It applies to invoices made **from now on**, while the certificate is in
  date in the account's own time zone. The day after it expires, new invoices
  are taxed in full again; invoices already made are never changed. The
  invoice, its PDF and the account's billing estimate carry a line saying
  what was not charged and under which certificate.
- **The 30-day warning.** The hourly billing sweep (it runs even with
  `BILLING_AUTO=false`) emails the account's reseller support address and
  `ALERT_EMAIL` once, 30 days before a certificate expires; the service log
  has a `[billing] told ... tax exemption certificate` line. With no mail
  configured, or neither address set, nobody is told: the panel's status
  badge (*Certificate expiring*, *Certificate expired*) is then the only
  warning. Look at the message under *Email templates* → *Tax exemption
  certificate expiring*.

**Where the certificates are kept.** In the database (`tax_exemption_certificates`),
so the nightly database backup carries them and nothing else needs adding to
it. Every upload is kept, the newest is the one in force; each upload and each
download is in the audit log, with the file's SHA-256. A certificate is read
only by platform staff, the account's reseller and the account's
administrators.

**The Form 499 worksheet.** Invoices → *Tax Tool* (platform operator only)
→ *Form 499 revenue worksheet*, or `GET /api/platform/form-499.csv?from=YYYY-MM-DD&to=YYYY-MM-DD&method=records|safe_harbor`.
It lays the platform's revenue for the range out the way Form 499-A asks:
interstate, intrastate and international; by monthly service, calls billed by
use and one-time charges; end users apart from wholesale resellers (carrier's
carrier). It is **for your accountant; not a filing** — the page and the CSV
both say so.

- Revenue is each invoice before tax, by the day it was issued; voids and
  drafts are left out. Taxes and surcharges are not revenue and are shown
  separately so the figures add up, to the cent, to what was invoiced. If they
  ever do not, the page says so in red.
- A wholesale reseller's customer counts at what the reseller owes the
  platform; what the reseller keeps is its revenue, not yours. Co-Op and
  revenue-share customers are your end users.
- *From the call records* places revenue by where each account's calls went
  (the far end's area code against the account's billing state). An account
  with no calls, or no state, is shown as *not placed* rather than guessed.
  *Safe harbor* puts 64.9% of every figure interstate, as the FCC's safe
  harbor for interconnected VoIP allows; it is labelled as such everywhere it
  appears. Which one you may use, and whether your resellers' revenue counts
  as carrier's carrier, is for whoever files to decide.

## 9.9 Forwarding on busy / no answer, find-me, ring-at-the-same-time and phone codes

**What changed.** Each person's page has a new **Forwarding** tab: forward
when busy, when nobody answers, when no phone is connected, "find me" (try
another number after the phones ring out) and "ring at the same time". All are
empty (off) until somebody fills them in, and nothing changes for a line that
does not use them. A number typed there is checked when it is saved; 911 and
other emergency numbers, numbers outside the US that your account is not
allowed to call, and your own phone numbers are refused with the reason.

Calls forwarded to an outside number show the line's own caller ID and count
toward the account's outbound limits like any other outside call.

**Ask the person who answers to press 1.** For *find me* and *ring at the same
time*, when they are outside numbers. A mobile that is off answers with its own
voicemail, and the caller would be left talking to that. With this on, whoever
picks up hears "You have an incoming call. Press 1 to accept this call, or 2 to
reject it", and has ten seconds; until then the caller hears ringing and the
line's other phones go on ringing. No key, 2, or hung up, and the call goes on to
the other phones or to voicemail here. A line that already rang a mobile keeps
working as it did, without the question, until somebody turns it on; a number
set up from now on starts with it on. *Forward every call* and the forwards on
busy, no answer and not connected never ask, because there the caller is meant
to reach that number, its voicemail included.

The question is skipped, and the call put straight through, for an hour after
anybody on the account has called 911, since it may be the dispatcher ringing
back; when the portal is not running to say so; and when the switch has no
recording of the question (the doctor says when that is). Your carrier may still
charge for a mobile that picked up and was not accepted: the call record shows
it as busy, with no time on it.

**Phone codes** (Settings → Calls → Phone codes) shows every code your people
can dial. The forwarding and do-not-disturb codes — `*72` plus a number,
`*73`, `*78`, `*79` — are **off** until you press **Turn them on** for an
account.

**`*67` and a number** calls it without showing yours, for that one call. It is
on for every account. 911, 933, 988 and 711 ignore the code and are reached as
they always are. Try it once after the update, from a desk phone to a mobile in
your hand: it should ring and say Private.
[outbound-ceiling.md](outbound-ceiling.md) says what to look at if it does not.

**What to type.** Nothing beyond the usual update:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

## 9.10 Your own hold music and prompts

**What changed.** Under **Settings → Calls → Hold music and prompts** an
account administrator can upload recordings and pick them for queues, menus,
calls on hold and an after-hours announcement. A name that does not exist is
refused when saved, and a file that goes missing shows as broken in the portal
rather than failing on a call.

**What to type.** The usual update. It also installs `ffmpeg-free` if it is
missing, which converts MP3 and M4A uploads; if your server cannot install it
(it comes from EPEL), WAV uploads still work and the update carries on:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

To install the converter by hand: `sudo dnf install epel-release && sudo dnf install ffmpeg-free`.

The first time any account uploads hold music, the sync writes
`/etc/asterisk/musiconhold_portal.conf` and adds one line to
`/etc/asterisk/musiconhold.conf` to read it. Check with:

```bash
sudo asterisk -rx "moh show classes"
```

## 9.11 The browser phone

**What changed.** People on an account can make and take calls from the
portal in their web browser (**Browser phone** in the menu). It is **off**
for every account. An account administrator turns it on under **Settings →
Calls → Browser phone**, and then for each person. Each browser phone is a
device of that person with its own 911 address; until it has one, a 911 call
from it still connects but without a location, and the page says so. The
whole story is in `docs/browser-phone.md`.

**What to type.** The usual update first:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

The browser phone talks to Asterisk over the same secure WebSocket as the
mobile app (port 8089). **If the mobile app already registers on your server,
you are done.** Otherwise, once, on the switch:

1. The certificate. Asterisk reads a copy in `/etc/asterisk/keys`, which the
   certbot hook keeps fresh (§7.9). Check it is there and readable:

   ```bash
   sudo ls -l /etc/asterisk/keys/fullchain.pem /etc/asterisk/keys/privkey.pem
   ```

   Both must exist and belong to `asterisk`. If not, run the update again
   (it copies them when certbot has a certificate for `SIP_REGISTRAR_HOST`).

2. Asterisk's HTTPS server and the WebSocket transport. Each is installed
   only when it is missing, and the old `http.conf` is kept beside it:

   ```bash
   sudo grep -qsE '^\s*tlsenable\s*=\s*yes' /etc/asterisk/http.conf || {
     sudo cp -p /etc/asterisk/http.conf /etc/asterisk/http.conf.before-browser-phone 2>/dev/null
     sudo cp /opt/phonesystem/app/deploy/asterisk/http.conf /etc/asterisk/http.conf
     sudo chown asterisk:asterisk /etc/asterisk/http.conf
   }
   sudo grep -qs '^\[transport-wss\]' /etc/asterisk/pjsip.conf /etc/asterisk/pjsip.d/*.conf \
     || printf '[transport-wss]\ntype = transport\nprotocol = wss\nbind = 0.0.0.0:0\n' \
        | sudo tee /etc/asterisk/pjsip.d/00-transport-wss.conf
   sudo chown asterisk:asterisk /etc/asterisk/pjsip.d/00-transport-wss.conf 2>/dev/null; true
   sudo restorecon -Rv /etc/asterisk
   ```

   The shipped `http.conf` points at `/etc/asterisk/keys/fullchain.pem` and
   `/etc/asterisk/keys/privkey.pem` and listens with TLS on 8089. The
   WebSocket transport is added only when there is none: a second
   `[transport-wss]` (or a second copy of any transport) makes Asterisk refuse
   the whole pjsip configuration, and every phone with it.

3. The firewall:

   ```bash
   sudo firewall-cmd --permanent --add-port=8089/tcp
   sudo firewall-cmd --reload
   ```

4. SELinux. Only if Asterisk runs confined — check with
   `ps -eZ | grep asterisk`. If the first word is `system_u:system_r:asterisk_t`,
   let it listen on 8089 (if the first command says the port is already
   defined, the second one changes it):

   ```bash
   sudo semanage port -a -t asterisk_port_t -p tcp 8089 \
     || sudo semanage port -m -t asterisk_port_t -p tcp 8089
   ```

   If it says `unconfined_service_t`, there is nothing to do.

5. Load it (at a quiet time; phones re-register on their own):

   ```bash
   sudo asterisk -rx 'module reload http'
   sudo asterisk -rx 'module reload res_pjsip.so'
   sudo asterisk -rx 'http show status'          # "HTTPS Server Enabled and Bound to 0.0.0.0:8089"
   ```

**Check it.** Settings → Calls → Browser phone shows a yellow note if the
switch is not ready, naming what is missing. Then turn it on for yourself,
open **Browser phone**, press **Connect**: the badge says *ready for calls*.
`sudo asterisk -rx 'pjsip show contacts' | grep -- -web-` lists connected
browser phones. If it stays on *connecting*, `sudo ausearch -m AVC -ts recent`
shows whether SELinux refused the port.

**Recommended:** a TURN relay (`TURN_URL`, `TURN_USERNAME`, `TURN_PASSWORD` in
`server/.env`, port 3478 open), as for the mobile app. Without one, browser
phones on some home and hotel networks connect calls with no audio.

---

## 9.12 Business texting (10DLC)

**What changed.** People on an account can text customers from the account's
numbers and read replies (**Texting** in the menu, and the mobile API). It is
**off for every account** until you turn it on, and a local number does not
send until its 10DLC registration is approved. The whole story is in
`docs/texting.md`.

**What to type.** The usual update first:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

Nothing else is needed on the server. Check these lines in `server/.env`
(they are probably already there for voicemail texts):

```
TELNYX_API_KEY=...            without it texting is simulated: nothing is sent
TELNYX_PUBLIC_KEY=...         inbound texts are refused without it
PUBLIC_BASE_URL=https://...   needed only to send pictures
```

**In the Telnyx portal (once):**

1. **Messaging → Messaging Profiles →** your profile (the one in
   `TELNYX_MESSAGING_PROFILE_ID`, or create one). Set its **Inbound webhook
   URL** to `https://YOUR-PORTAL/api/webhooks/telnyx` and API version 2.
2. **Numbers → My Numbers →** for each number that will text, set its
   **Messaging Profile** to that profile. A number not on the profile cannot
   send or receive texts.
3. **10DLC** (local numbers): either let the portal submit (see below), or
   register here under **Messaging → 10DLC → Brands** and **Campaigns**, then
   assign the numbers to the campaign under the campaign's **Phone Numbers**.
4. **Toll-free numbers:** nothing here; the form is sent from the portal (see
   below). One already submitted under **Messaging → Toll-Free Verification**
   is found from the portal with **Look for it at Telnyx**.

**In the portal, for each account that will text:**

1. Sign in as the platform, open the account, **Texting → Turn texting on**,
   and set the daily limit.
2. The account administrator fills in **Business registration** and adds a
   **campaign** (Texting → Set-up), turns texting on for the numbers and picks
   the campaign.
3. You press **Submit to Telnyx** on the brand, then on the campaign once the
   brand is approved, then **Attach to campaign at Telnyx** on each number —
   or, if you registered in the Telnyx portal, **Record by hand** with the ids
   and statuses Telnyx shows. For a toll-free number, open **Fill in the form**
   on the number, check every field, tick the box and press **Save and send to
   Telnyx**. Carriers usually answer in one to two weeks.

**Check it.** A number that can send shows **Can send**; one that cannot says
why in red. Text it from a mobile: the reply appears under **Texting**.
`journalctl -u phonesystem | grep -i "inbound text"` shows texts that arrived
but were not stored, and why.

---

## 9.13 Hot desking

**What changed.** A desk phone can be made a **hot desk** that anybody on the
account signs in to with `*60`, their extension and their voicemail PIN
(`*61` signs out). It is **off for every account**; nothing changes for an
account until its administrator turns it on. The whole story is in
`docs/hot-desking.md`.

**What to type.** Only the usual update:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

No new settings in `server/.env`, and nothing in the Telnyx portal.

**In the portal, for an account that wants it:**

1. **Emergency (E911)** → make sure each phone that will be a hot desk has its
   own registered address. A phone without one cannot be signed in to.
2. **Hot desks** → turn hot desking on, switch on **Hot desk** for those
   phones, and optionally set the automatic sign-out time.
3. On Yealink and Fanvil phones, add **Hot desk: sign in** and **Hot desk:
   sign out** keys under **Devices → Keys** if wanted.

**Check it.** On a hot desk, dial `*60`, an extension, `#` and its voicemail
PIN: you hear "logged in", the Hot desks page shows who is signed in, and
calls to that extension ring the desk. Dial `*61` to sign out.
`sudo asterisk -rx "database show hotdesk"` lists any locked extensions.

---

## 9.14 Opening-hours schedules

**What changed.** **Opening hours** in the menu: separate weekly hours,
holidays and special days for an office, team, number, menu or queue, each in
its own time zone, plus a "who is open now" view. The account's own hours
(Settings → Calls) stay the default; nothing changes for an account until it
makes a schedule and gives it to something. The whole story is in
`docs/opening-hours.md`.

**What to type.** Only the usual update:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

No new settings in `server/.env`, and nothing in the Telnyx portal.

**Check it.** Make a schedule, give it to a number (Phone numbers → the
number → Opening hours), and press **Close now** on the schedule: a call to
that number goes where the schedule (or the account) sends callers while
closed. `sudo asterisk -rx "database show nightmode"` shows the buttons that
are pressed.

---

## 9.15 App updates

**What changed.** The portal can offer new builds of the Android app to the
phones that have it. The app is installed from an APK published on a release
in its GitHub repository, and that repository is private, so a phone cannot
download from it. The portal does instead: it fetches each new build with a
token kept in `server/.env`, checks its size and SHA-256 against the
`update.json` on the release, keeps it in `/opt/phonesystem/data/app-updates`,
and hands it to apps that are signed in. Phones never hold a GitHub
credential. It is **off** until the two settings below are set; until then the
app is told this phone system does not offer updates, and the portal never
contacts GitHub.

Once a build is held, nothing that goes wrong afterwards takes it away — an
expired token, GitHub down, a bad build on the release. Phones go on being
offered the last good one, and the log says once what is wrong.

**Make the token (once).** Signed in to GitHub as somebody who can read the
app's repository:

1. **Settings → Developer settings → Personal access tokens → Fine-grained
   tokens → Generate new token.**
2. Give it a name you will recognise ("phone system app updates"), set
   **Resource owner** to the account or organisation that owns the app's
   repository, and choose an expiry. Note the date: when it passes, the log
   says *GitHub refused the token (401)* and no new build arrives until it is
   replaced.
3. **Repository access → Only select repositories →** the app's repository,
   and nothing else.
4. **Permissions → Repository permissions → Contents → Read-only.** Nothing
   else (GitHub adds *Metadata: Read-only* by itself).
5. **Generate token**, and copy it now: GitHub shows it once.

If the repository belongs to an organisation that requires approval for
fine-grained tokens, the token reads nothing until an owner of the
organisation approves it, in the organisation's settings under personal
access tokens. Until then GitHub refuses it, and the log says so.

**What to type.** Add the repository and the token to `server/.env`,
replacing the empty lines already there:

```bash
sudo -u phonesystem vi /opt/phonesystem/app/server/.env
```

```ini
APP_UPDATE_GITHUB_REPO=owner/name
APP_UPDATE_GITHUB_TOKEN=<the token you just copied>
# These are the defaults; set them only to change them.
#APP_UPDATE_TAG=apk-full-main
#APP_UPDATE_POLL_MINUTES=15
#APP_UPDATE_DIR=/opt/phonesystem/data/app-updates
```

The settings are read when the portal starts, so restart it:

```bash
sudo systemctl restart phonesystem
```

It looks at the release at once and every 15 minutes after. An unchanged
release costs one request that GitHub does not count against the token's
limit. The portal reaches `api.github.com`, and the GitHub storage address a
download is redirected to, on port 443; the token is sent to the first only.
If outbound traffic from this host is filtered, allow both. On more than one
node, each fetches and keeps its own copy. `APP_UPDATE_DIR`, if you set it,
must be a directory of its own (any other `.apk` in it is removed), and
anywhere outside `/opt/phonesystem/data` needs its own `ReadWritePaths=` line
in the unit (§4).

**Check it.**

```bash
journalctl -u phonesystem --since -10min | grep app-update
```

shows `following the release tagged apk-full-main of owner/name every 15
minute(s)`, then, within a minute, `now offering 1.2.0 (<versionCode>, build
<id>), <bytes> bytes, SHA-256 checked`. A problem is one line saying what
GitHub answered — the token refused, no release under that tag (a wrong tag, a
token not allowed the repository, or a build replacing the release at that
moment), a file that did not match its `update.json` — said once until it
changes. A setting left half done is in the boot warnings instead.

What the phones are being told, without signing in as one:

```bash
curl -s localhost:4000/api/health | python3 -c 'import json,sys; print(json.load(sys.stdin)["app_updates"])'
```

`{'available': True, 'versionCode': ..., 'versionName': '1.2.0', 'buildId': ...}`
when a build is held; otherwise `available` is false and `reason` and
`detail` say why. The files are in `/opt/phonesystem/data/app-updates`:
`current.json` and the APK, and after the next build the one before it too —
never more than two.

---

## 10. Upgrades

```bash
sudo /opt/phonesystem/app/scripts/update.sh
```

That is the whole thing, and it is the recommended way because it does the
steps in the order that works. (The first time on a server whose `update.sh`
does not hand over yet — `grep -c PHONESYSTEM_UPDATE_PULLED` on it, before
updating, prints 0 — run it twice: §7.5 says why.)

### What an update does

1. **Takes a copy of the database**, before anything changes:
   `Took a copy of the database before changing anything: /opt/phonesystem/data/pre-update/phonesystem-<date>-<commit>.db`.
   The name has the commit the server was at. It is taken through SQLite
   while the portal runs, checked by SQLite before it is kept, and only the
   newest five are kept (and the one the last update took, which is the one
   `--with-database` would put back). When there is no database yet, not enough free disk
   (it keeps the same floor as the nightly backup, `BACKUP_MIN_FREE_MB`), or
   nothing to take it with, it says `No copy of the database was taken
   first:` and why, and the update goes on.
2. **Pulls**, and says what came: `Updated <before> -> <after>` and the
   commits.
3. **Writes it down** in `/opt/phonesystem/data/releases.log` (beside the
   database): when, the commit before and after, and the copy it took. This
   is what `--rollback` reads.
4. **Builds and restarts**, then **waits for the portal to answer** its
   health check, for up to a minute and a half:
   `running <commit>, and answering its health check at http://127.0.0.1:4000/api/health`.
5. Installs or refreshes what it looks after on the host, and pushes the
   configuration to the switch.

Before it builds it also writes down which desk phones are registered. Ten
minutes after it has finished the watchdog looks for each of them, and tells you
which are not there, by account and name ([§9.5](#95-being-told-when-it-breaks)).

If the portal does not come up, it prints the end of the portal's log and
then the one command that undoes the update:

```
  FAILED: the portal did not answer its health check at http://127.0.0.1:4000/api/health within 90s
  ...
Nothing has been undone. To go back to the code from before this update (abc1234), leaving the
database as it is:
  sudo /opt/phonesystem/app/scripts/update.sh --rollback
```

It never goes back by itself. Read the log lines first: a setting missing
from `server/.env` is fixed by setting it and `sudo systemctl restart
phonesystem`, with no rollback at all. (On a slow server, give the portal
longer: `sudo UPDATE_HEALTH_WAIT=300 ./scripts/update.sh`.)

### Undoing an update

```bash
cd /opt/phonesystem/app
sudo ./scripts/update.sh --rollback
```

This puts the code back to the commit the last update started from,
rebuilds, restarts and waits for the portal, exactly like an update. **The
database is left as it is.** That is the right choice almost every time:
what an update changes in the database is only ever added to, and the older
code starts on a database the newer one has opened — so nobody loses what
they entered since the update.

One thing to know: transcripts of voicemail and recordings are encrypted in the
database since December 2026. Code from before that shows them as a line of
nonsense beginning `enc:v1:`, on the page and in the email of a message that
arrives just then. Nothing is lost: they read normally again after the next
update.

It refuses, having changed nothing, when there is nothing to go back to:
no update written down yet, the last thing done was already a rollback, or
the checkout has been moved since the last update (it then gives the
`REF=` command that goes there anyway).

A rollback that stops partway — the build fails, the connection drops — is
not written down as done. It says so, and the same command, run again,
finishes it.

Afterwards, the next ordinary `sudo ./scripts/update.sh` simply brings the
newest code back — so run it once the problem is fixed on `main`, not
before.

#### `--with-database`: only when the update damaged the data

```bash
sudo ./scripts/update.sh --rollback --with-database
```

This also puts the database back to the copy taken just before that update.
**Everything entered in the portal since that update is lost from it** —
new accounts, lines, numbers, settings, call records, invoices. Use it only
when the update itself broke the data and the old code cannot work with the
database as it is now. The database there now is not deleted: it is moved
aside as `phonesystem.db.before-rollback-<date>` beside the database, and
the portal is stopped only for the seconds it takes to swap them. If no copy
was taken before that update, it refuses and says so.

The copy is laid out beside the database before anything is stopped, so
the swap itself is two renames. If the rollback is interrupted in the
middle of them (Ctrl-C, a dropped connection), it moves the database back
where it was, starts the portal again, and says to run the same command
again. If the server lost power at exactly that moment, the next update —
whatever it was asked to do — finds no database but the one moved aside,
starts nothing, and prints the `sudo mv` commands that put it back.

### Updating to a named release instead of the newest code

```bash
sudo REF=v2026.12.1 ./scripts/update.sh      # a tag
sudo REF=3f9c2e1 ./scripts/update.sh         # or a commit
```

It must be a tag or commit on `main` (so the next ordinary update can pull
forward from it), and it can be older than what is running. Going back to
an older one is finished by the `update.sh` that started it, as a rollback
is, so it works even when that release's own `update.sh` is from before
any of this. Tagging a
release, on your own computer, once `main` is the code you want to call a
release:

```bash
git tag -a v2026.12.1 -m "December release" && git push origin v2026.12.1
```

### Trying a release on a staging copy first

A throwaway server with yesterday's data is the safe place to find out
whether a release starts on your data.

1. On the live server, take a backup and check it can be restored:
   `sudo systemctl start phonesystem-backup`, then
   `sudo node /opt/phonesystem/app/scripts/restore.mjs verify --latest`.
2. Build the staging server by [Rebuilding on a blank server](backup-restore.md#rebuilding-on-a-blank-server)
   from that backup (the data bundle and the key bundle). Give it a
   different `PUBLIC_BASE_URL`, and **no carrier credentials** — a staging
   copy must not take or place real calls or send real mail.
3. On the staging server, `sudo REF=<the release> ./scripts/update.sh`, sign
   in, and look at what the release changed.
4. When it is good, run the same command on the live server. Then destroy
   the staging server: it holds your customers' data and the key.

### By hand

What `update.sh` does, without the copy, the record or the health check:

```bash
cd /opt/phonesystem/app
sudo -u phonesystem git pull
sudo -u phonesystem npm ci
sudo -u phonesystem npm run build      # ← see below. Skipping this is silent.
sudo -u phonesystem npm prune --omit=dev
sudo systemctl restart phonesystem
```

> **`git pull` and `systemctl restart` on their own are not an upgrade.**
>
> They look like one. The service comes up, the log is clean, the API serves
> the new code, migrations run — and the browser is handed the **old
> interface**, because nothing rebuilt `web/dist`.
>
> Two reasonable decisions cause it together: the unit in §4 runs `node`
> directly rather than `npm start`, so the prestart hook that would rebuild
> never fires; and it sets `SKIP_WEB_BUILD=1`, because §2 prunes the
> devDependency (`vite`) that does the building.
>
> The symptom is a fix that "did not work", investigated in code nobody is
> running. Since 2026-09 the server notices and says so at boot:
>
> ```
> [web] ***** the interface in web/dist is OLDER than web/src *****
> ```
>
> and `/api/health` carries it, so a check can catch it without reading logs:
>
> ```bash
> curl -s localhost:4000/api/health | jq .web
> { "present": true, "stale": true, "built_at": "...", "source_at": "..." }
> ```
>
> The stale interface cannot warn you itself — the banner would be drawn by
> the old bundle — which is why both of these are server-side.

Migrations run on boot and are idempotent; new columns are added in place.
`update.sh` takes a copy of the database before it pulls; by hand, take a
backup first — `sudo systemctl start phonesystem-backup`, which is safe with
the portal running — because the cost of having it is nothing next to the
cost of wanting it. [backup-restore.md](backup-restore.md) says
how to go back to it.
