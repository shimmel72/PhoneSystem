# A test call from another machine

Everything that watches this phone system runs on it: the watchdog, the test
calls it makes, the doctor. None of them can tell you that the server is gone,
that its network is down, or that a firewall has shut phones out, because from
the inside all of that looks fine.

`scripts/outside-probe.mjs` runs somewhere else. It signs in to your switch the
way a phone does, calls an echo kept for it, plays a tone, and has to hear that
tone come back. If it does, the name, the way in, the certificate, the switch
and the sound in both directions are all working.

You need another machine that is always on and **not in the same building or
the same hosting account**: a small cloud server, or a computer at home. It
needs a public IP address that stays the same, and node 20 or newer.

## What it is given, and what that is good for

An account of its own on the switch, `portal-probe-remote`. It can be used from
the address you give and no other, and it can reach the echo and nothing else.
There is no way out from it to a phone, a customer or the carrier, and no 911.
It is not a phone anybody is standing at. It costs nothing to call.

## Setting it up

1. On the other machine, find its public address: `curl -4 https://ifconfig.me`

2. In the portal, **Security → Test calls → From another machine**: put that
   address in and save. The switch has it within a minute. Press **Show its
   settings**.

3. Your switch must be reachable from there on the port it shows, and on
   Asterisk's sound ports (UDP 10000 to 20000, unless `rtp.conf` says
   otherwise), as it is for any phone outside your office.

4. On the other machine, get a copy of the repository. Nothing has to be
   installed in it, and it needs no database and no `server/.env`:

   ```bash
   sudo git clone --depth 1 <the address you cloned it from> /opt/phonesystem-probe
   ```

5. Put the settings in a file only root can read:

   ```bash
   sudo install -m 0600 /dev/null /etc/phonesystem-probe
   sudoedit /etc/phonesystem-probe
   ```

   ```
   PROBE_SERVER=sip.example.com
   PROBE_TRANSPORT=tls
   PROBE_PORT=5061
   PROBE_PASSWORD=as shown
   ```

6. Try it:

   ```bash
   sudo bash -c 'set -a; . /etc/phonesystem-probe; exec node /opt/phonesystem-probe/scripts/outside-probe.mjs'
   ```

   `OK: the call was answered and its sound came back, in 1.3 seconds.` Anything
   else begins with `FAILED` and says how far it got.

## Having it run by itself, and tell you

The script tells nobody by itself. The simplest way to be told is a check that
expects a visit and writes to you when one does not come. Make one at
[healthchecks.io](https://healthchecks.io) or any service like it, expecting a
visit every 15 minutes with a grace time of 20, and add its address to
`/etc/phonesystem-probe`:

```
PROBE_PING_URL=https://hc-ping.com/your-check-id
```

It is visited after every call that worked and not after one that did not, so
you hear from it when calls stop working and also when the machine making them
has died. Use a check of its own, not the watchdog's.

Then a timer. `/etc/systemd/system/phonesystem-probe.service`:

```ini
[Unit]
Description=Make a test call to the phone system
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=/etc/phonesystem-probe
ExecStart=/usr/bin/node /opt/phonesystem-probe/scripts/outside-probe.mjs
DynamicUser=yes
TimeoutStartSec=60
```

`/etc/systemd/system/phonesystem-probe.timer`:

```ini
[Unit]
Description=Make a test call to the phone system every 15 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now phonesystem-probe.timer
journalctl -u phonesystem-probe -n 20 --no-pager      # what the last calls came to
```

## When it says FAILED

| It says | Look at |
|---|---|
| has no address that can be found from here | the name in `PROBE_SERVER`, and your DNS |
| The switch did not answer on ... | the server, its network, the firewall, `PROBE_PORT`. Also fail2ban: a wrong password tried again and again bans the address, and the Security page lists who is banned |
| the certificate ... | the certificate the switch presents to phones: every phone on TLS has the same trouble |
| the call was not answered (401 ... or 403 ...) | the password, and whether the address in the portal is still that machine's |
| the call was answered, and no sound came back | the sound ports, and `external_media_address` in `pjsip.conf` |

## Changing the password, and turning it off

Blank the address in the portal and save: the account is gone from the switch
within a minute. Putting an address back gives it a new password, and the old
one never works again.
