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
