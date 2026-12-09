# Sample Asterisk configuration

Drop-in fragments for a switch driven by this portal. Full explanation in
[../../docs/asterisk-integration.md](../../docs/asterisk-integration.md).

- `manager.conf` — the AMI account the portal logs in with. Its `read=` line
  must include `user`: that is the class of every `UserEvent` the generated
  dialplan raises, including the one that wakes a mobile app before a call,
  and a session without it is not refused — the events just never arrive.
  `scripts/asterisk-doctor.mjs` checks for it
- `extconfig.conf`, `sorcery.conf`, `res_odbc.conf` — realtime wiring so
  Asterisk reads endpoints straight out of the portal's database
- `http.conf` — Asterisk's HTTP server, which exists solely to carry the
  WebSocket the mobile app speaks SIP over. Without it `[transport-wss]` has no
  listener and the app cannot connect, with nothing in the pjsip log to say so.
  Its `sessionlimit` is every connected app at once, not a limit per address:
  each app's WebSocket holds one session for as long as it is connected, and
  the app that finds the server full cannot register. It ships at 1000.
  Each session is a thread and a file descriptor in Asterisk, so Asterisk must
  be allowed to open comfortably more files than that, with room for every
  call's sockets. Under systemd the default is often 1024:

  ```bash
  sudo mkdir -p /etc/systemd/system/asterisk.service.d
  printf '[Service]\nLimitNOFILE=8192\n' | sudo tee /etc/systemd/system/asterisk.service.d/limits.conf
  sudo systemctl daemon-reload
  sudo systemctl restart asterisk      # at a quiet moment: it drops calls
  cat /proc/$(pidof asterisk)/limits | grep 'open files'
  ```

  (`maxfiles` in `asterisk.conf` raises it from inside Asterisk instead.)
  `scripts/update.sh` raises a `sessionlimit = 100` left from the old file,
  and `asterisk-doctor` reports the sessions in use against the limit and the
  open-files limit against both
- `certbot-deploy-hook.sh` — copies the Let's Encrypt certificate for
  `SIP_REGISTRAR_HOST` into `/etc/asterisk/keys` each time certbot renews it,
  because Asterisk cannot read `/etc/letsencrypt`. On a host with Asterisk,
  `scripts/update.sh` installs it as
  `/etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh` and runs it at once
  when Asterisk's copy is missing, expired or older than certbot's; on one
  without, it installs nothing, and a copy put there by hand does nothing.
  Without it the copy runs out ninety days after it was made, the WebSocket
  on 8089 goes on answering, and every app sits on "Registering...". The
  WebSocket takes a new copy at the hook's `module reload http`; TLS on 5061
  only when Asterisk restarts. The doctor compares the copy, certbot's
  certificate and the one actually served.

  The hook copies a renewal; it cannot make one. A certificate issued with
  `certbot certonly --manual` (a TXT record put in DNS by hand) is never
  renewed: `certbot renew` fails on it with "An authentication script must be
  provided with --manual-auth-hook" from the day it is due until it runs out.
  Issue the SIP host's certificate with a DNS plugin instead. With DNS at
  Cloudflare: `sudo dnf install python3-certbot-dns-cloudflare` (EPEL); an API
  token from *My Profile → API Tokens → Create Token*, the *Edit zone DNS*
  template, limited to the one zone; `dns_cloudflare_api_token = <token>` in
  `/etc/letsencrypt/cloudflare.ini`, root's, mode 0600; then

  ```bash
  sudo certbot certonly -a dns-cloudflare \
    --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
    --dns-cloudflare-propagation-seconds 30 -d sip.example.com
  ```

  For one already issued by hand, `sudo certbot reconfigure --cert-name
  <its name>` with the same `-a dns-cloudflare ...` options, then
  `sudo certbot renew`. Other DNS providers have their own `certbot-dns-*`
  plugins; `--standalone` (HTTP-01) works only with port 80 on the switch open
  to the internet. Never `--manual` without hooks. `sudo certbot renew
  --dry-run` shows that every certificate renews; the details are in
  [docs/deploy-centos10.md](../../docs/deploy-centos10.md), §7.9, *A
  certificate that renews itself*. The doctor fails the switch's certificate
  when it was issued by hand and is due, and `scripts/update.sh` says so
- `extensions.conf` — the `from-pstn` entry context that hands inbound calls to
  the tenant that owns the dialled number
- `confbridge.conf` — the two profiles `Page()` needs (`default_user`,
  `default_bridge`) and the settings a page must not have (hold music when
  alone, join chimes, a participant count). Not generated and never
  overwritten: the sync copies it in only when `/etc/asterisk` has none, and
  then loads `app_confbridge` and `app_page`. Paging is a conference under
  the hood: `app_page` requires `app_confbridge`, and `app_confbridge`
  declines to load without this file — so at boot the loader refuses both,
  and a page answers the caller and hangs up in the same second with
  `No application 'Page'` in the log. The doctor reports it under *Paging*.
- `indications.conf` — the stock Asterisk sample, `country=us`. Not
  generated and never overwritten: the sync copies it into `/etc/asterisk`
  only when there is no such file, and then has the switch read it (`module
  reload indications`, or `module load res_indications.so` on builds older
  than 21). A switch without it starts with no tone zones at all, and a
  caller already answered by a menu hears silence instead of ringing while a
  line or ring group rings. The doctor reports the state under *Ringback
  tones*.
- `pjsip_notify.conf` — **required to exist**, whatever is in it.
  `res_pjsip_notify.so` reads it at load and declines to load at all if it is
  absent, so without this file the `PJSIPNotify` AMI action is never
  registered and *Re-read* and *Save & restart phone* report a module that
  looks as though it was never built. The portal does not use the presets in
  it; it sends the Event header directly over AMI
