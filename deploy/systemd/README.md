# Unbanning from the portal

The Security page has an Unban button. Reading fail2ban's state needs no
privilege — the portal reads its SQLite file directly — but changing it goes
through `fail2ban-client`, and the control socket is root-owned and mode 0700.
Something has to bridge that gap.

There are three ways, and the portal tries them in this order:

| | Mechanism | Works when |
|---|---|---|
| 1 | `fail2ban-client` directly | the portal is root, or has socket access |
| 2 | `sudo -n fail2ban-client` | the sudoers grant is installed **and** the unit permits sudo |
| 3 | this helper | always |

## Why the sudo route is not enough

A portal unit hardened the way the deploy guide hardens it sets:

```ini
NoNewPrivileges=true
```

which tells the kernel to ignore the setuid bit for that process and everything
it spawns. `sudo` is setuid. So it refuses before it ever opens sudoers:

```
sudo: The "no new privileges" flag is set, which prevents sudo from running as root.
```

Nothing is wrong with the grant, and editing it will not help. The choice on
offer is normally "unbanning works" or "the unit facing the internet stays
hardened" — and that is a bad choice to have to make, because unbanning is a
convenience and `NoNewPrivileges` is not.

This helper removes the choice. No setuid is involved: systemd starts a
separate unit that was already root, and the portal's entire influence over it
is one file containing one address.

## What the portal can actually cause

```
fail2ban-client set <jail> unbanip <address>
```

It does not choose `<jail>` — the helper asks fail2ban for the jail list
itself, and tries all of them, because somebody locked out does not know which
jail caught them. The address is validated by the portal before it is written
and again by the helper before it is used; being root means not assuming the
only writer is the one you had in mind.

It cannot ban, stop a jail, reload a jail, or reach any other binary.

## Install

```bash
sudo install -m 0755 -o root -g root \
  /opt/phonesystem/app/deploy/bin/phonesystem-unban /usr/local/sbin/phonesystem-unban

sudo cp /opt/phonesystem/app/deploy/systemd/phonesystem-unban.path \
        /opt/phonesystem/app/deploy/systemd/phonesystem-unban.service \
        /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now phonesystem-unban.path
```

Enable the `.path`, not the `.service`. Enabling the service instead would run
it once at boot, find an empty directory and exit — and the button would go on
timing out with no clue why.

The portal needs a writable spool directory. Its unit is hardened with
`ProtectSystem=strict`, which makes `/run` read-only along with everything
else, so add to `/etc/systemd/system/phonesystem.service`:

```ini
RuntimeDirectory=phonesystem
RuntimeDirectoryMode=0755
```

`RuntimeDirectory=` creates `/run/phonesystem` owned by the service account,
exempts it from `ProtectSystem=`, and removes it when the portal stops — which
is what you want for requests that are meaningless once nobody is waiting on
them. The portal also keeps `/run/phonesystem/known-addresses` there: the
addresses its phones have been seen on, rewritten every minute, which the SIP
jail's `phonesystem-f2b-ignore` reads so as not to count those phones'
failures (see `deploy/fail2ban/jail.d/phonesystem-exemptions.local`). Without
the directory the portal says so once at start, and the jail counts every
phone as it did before. Then:

```bash
sudo systemctl daemon-reload
sudo systemctl restart phonesystem
```

## Check it

```bash
# Should print a result file's contents within a second or so.
sudo -u phonesystem sh -c 'echo 203.0.113.9 > /run/phonesystem/unban/test.req.tmp \
  && mv /run/phonesystem/unban/test.req.tmp /run/phonesystem/unban/test.req'
sleep 2
cat /run/phonesystem/unban/test.res
```

`{"lifted":[],"failed":[],"reason":null}` is the right answer for an address
that was never banned: every jail was asked and none of them had it. A
`reason` means fail2ban could not be consulted at all, and the portal reports
that as a 503 rather than as success — a screen that says "unbanned" when
nothing happened is worse than one that says it could not.

If nothing appears, `journalctl -u phonesystem-unban -n 20`.

## If you would rather not install this

The sudo route still works. Drop `NoNewPrivileges` for the portal:

```bash
sudo systemctl edit phonesystem
```

```ini
[Service]
NoNewPrivileges=false
```

and install `deploy/sudoers.d/phonesystem-fail2ban`. That is fewer moving
parts, at the cost of letting the internet-facing service use setuid binaries.
It is a reasonable trade for a lab and a poor one for a switch on a public
address; the helper exists so you do not have to make it.

# Applying changes from the portal

A save in the portal is live on the switch within seconds: every successful
save leaves a request in `/run/phonesystem/apply` (two seconds after the last
one in a burst), and the path unit below starts the sync, which writes what
changed and reloads only that. Every administrator also has an **Apply
changes to the switch** button, on Live calls and on Settings → System, which
is the same act waited for, with every module reloaded whether or not its
file changed. `phonesystem-sync.timer` still runs every minute as the
backstop — for a change that arrives without a save (a PIN changed from a
handset, an app registering), and for a host without the path unit. It is
graceful every way — the sync reloads modules, never restarts — so calls in
progress are not touched. `AUTO_APPLY=off` in `server/.env` puts saves back
on the timer alone.

The portal cannot write `/etc/asterisk`, and should not be able to. So the
button works the way Unban does: the portal leaves a request in
`/run/phonesystem/apply`, a path unit starts the sync service that already
runs on the timer, the sync writes what changed, reloads it, and leaves its
report in the same directory for the portal to read back. A request forces
the reloads whether or not a file changed, because somebody pressed the button
to make the switch re-read now.

## Install

```bash
sudo cp /opt/phonesystem/app/deploy/systemd/phonesystem-apply.path /etc/systemd/system/
sudo cp /opt/phonesystem/app/deploy/systemd/phonesystem-sync.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now phonesystem-apply.path
```

The second copy matters: `phonesystem-sync.service` gained
`ReadWritePaths=-/run/phonesystem` so it can answer, and an older copy of the
unit will run the sync and then be refused when it writes the reply — the
portal then waits for its minute and falls back. It also gained
`ReadWritePaths=-/var/spool/asterisk/voicemail`, without which the PINs the
sync pushes into the spool every minute are refused and the sync says so on
every run. `sudo scripts/install-sync.sh` writes both lines, with the spool
path taken from `VOICEMAIL_DIR`, and is the better way to refresh the unit.

The portal needs the same `RuntimeDirectory=phonesystem` on its own unit as the
unban helper does, described above.

## Without the unit

The button still works, one step short: the portal asks the switch to re-read
the generated files it already has — those are the ones the timer last wrote,
up to a minute ago — and the answer says exactly that, rather than reporting
"applied" about a file that was not written.

# Tracing a call from the portal

`phonesystem-trace.path` watches `/run/phonesystem/trace`. A super
administrator who presses **Start** on the Support queue page leaves a request
there, and `phonesystem-trace.service` runs `scripts/call-trace.mjs` as root,
because Asterisk's console answers nobody else. It is not part of the sync: a
trace takes minutes, and every saved change would wait behind it.

`sudo scripts/update.sh` installs both and switches the path unit on once. To
have none of it: `sudo systemctl disable --now phonesystem-trace.path`; an update
does not switch it back on. The page then gives the command to type instead.
What it does is in `docs/support.md`; `journalctl -u phonesystem-trace` has
what went wrong.
