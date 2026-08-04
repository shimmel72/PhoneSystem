# Sample Asterisk configuration

Drop-in fragments for a switch driven by this portal. Full explanation in
[../../docs/asterisk-integration.md](../../docs/asterisk-integration.md).

- `manager.conf` — the AMI account the portal logs in with
- `extconfig.conf`, `sorcery.conf`, `res_odbc.conf` — realtime wiring so
  Asterisk reads endpoints straight out of the portal's database
- `extensions.conf` — the `from-pstn` entry context that hands inbound calls to
  the tenant that owns the dialled number
