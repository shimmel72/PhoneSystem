# Sample Asterisk configuration

Drop-in fragments for a switch driven by this portal. Full explanation in
[../../docs/asterisk-integration.md](../../docs/asterisk-integration.md).

- `manager.conf` — the AMI account the portal logs in with
- `extconfig.conf`, `sorcery.conf`, `res_odbc.conf` — realtime wiring so
  Asterisk reads endpoints straight out of the portal's database
- `http.conf` — Asterisk's HTTP server, which exists solely to carry the
  WebSocket the mobile app speaks SIP over. Without it `[transport-wss]` has no
  listener and the app cannot connect, with nothing in the pjsip log to say so
- `extensions.conf` — the `from-pstn` entry context that hands inbound calls to
  the tenant that owns the dialled number
- `pjsip_notify.conf` — **required to exist**, whatever is in it.
  `res_pjsip_notify.so` reads it at load and declines to load at all if it is
  absent, so without this file the `PJSIPNotify` AMI action is never
  registered and *Re-read* and *Save & restart phone* report a module that
  looks as though it was never built. The portal does not use the presets in
  it; it sends the Event header directly over AMI
