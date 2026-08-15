#!/usr/bin/env bash
#
# Installs the timer that pushes portal configuration into Asterisk.
#
#   sudo ./scripts/install-sync.sh
#
# Nothing in the portal writes to /etc/asterisk by itself. Save an extension
# and the screen updates, the audit log records it, and the handset still
# cannot register -- because Asterisk is reading a file written last week.
# This is the thing that closes that gap, and until it is installed the portal
# is a system of record for a switch nobody told.
#
# Everything here is derived rather than assumed, because the two things that
# are usually wrong on a real host are exactly the two the shipped unit file
# hardcoded: where node lives, and where the database lives. A unit with the
# wrong ExecStart fails with status=203/EXEC, which systemd reports as
# "Failed with result 'exit-code'" and nothing about a missing interpreter.
#
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Overridable so this can be exercised against a scratch directory rather than
# only ever being tried for the first time on a live switch.
UNITS="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"

say()  { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run this with sudo -- it writes to $UNITS and /etc/asterisk"
command -v systemctl >/dev/null 2>&1 || fail \
  "no systemd here. Run the sync from cron instead: * * * * * root $APP/scripts/sync-asterisk.mjs --quiet"

# ---- node
#
# Resolved by asking, not by guessing. Under sudo the caller's PATH may not
# include a node installed under /usr/local or a version manager, so the
# invoking user's PATH is consulted too.
NODE="$(command -v node || true)"
if [ -z "$NODE" ] && [ -n "${SUDO_USER:-}" ]; then
  NODE="$(sudo -u "$SUDO_USER" -H bash -lc 'command -v node' 2>/dev/null || true)"
fi
[ -n "$NODE" ] || fail "cannot find node. Install it system-wide, or set NODE=/path/to/node and re-run."
[ -x "$NODE" ] || fail "$NODE is not executable"
say "node:      $NODE ($("$NODE" -v))"
say "app:       $APP"

# ---- the database, so ReadWritePaths covers it
#
# SQLite in WAL mode writes a -wal and a -shm file beside the database, so the
# directory has to be writable and not just the file. A DB_PATH the unit
# cannot write turns every sync into a read-only-database error a minute
# apart, forever.
ENV_FILE="$APP/server/.env"
DB_PATH=""
if [ -f "$ENV_FILE" ]; then
  DB_PATH="$(sed -n 's/^[[:space:]]*DB_PATH[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -1 | tr -d '"'"'"'' | tr -d '\r')"
fi
if [ -z "$DB_PATH" ]; then
  DATA_DIR="$APP/server/data"
else
  case "$DB_PATH" in
    /*) DATA_DIR="$(dirname "$DB_PATH")" ;;
    # A relative DB_PATH resolves against the server directory, the same way
    # server/src/db/index.js resolves it. Anything else would name a second
    # database and the sync would render an empty switch.
    *)  DATA_DIR="$(cd "$APP/server" && cd "$(dirname "$DB_PATH")" 2>/dev/null && pwd || echo "$APP/server/data")" ;;
  esac
fi
[ -d "$DATA_DIR" ] || fail "the database directory $DATA_DIR does not exist -- has the portal been started yet?"
say "database:  $DATA_DIR"

ASTERISK_ETC="${ASTERISK_ETC:-/etc/asterisk}"
[ -d "$ASTERISK_ETC" ] || fail "$ASTERISK_ETC does not exist -- is Asterisk installed on this host?"
say "asterisk:  $ASTERISK_ETC"
say ""

# ---- the include lines
#
# The sync never writes extensions.conf or pjsip.conf. Those are yours, and
# overwriting them would throw away your trunk, your [outbound] context and
# anything else you have there. It writes extensions.d/ and pjsip.d/ instead,
# and each needs one #include line to be read at all.
#
# Without them everything works and nothing happens: the timer runs, the files
# are written, the portal shows the change, `ls` shows a fresh timestamp -- and
# Asterisk has never heard of any of it, because nothing told it to look in
# that directory. It is the quietest failure in the whole deployment, and the
# symptom is "I'm not seeing any changes to extensions.conf", which is correct
# and expected and not the thing to look at.
ADDED_INCLUDE=0
ensure_include() {
  main="$ASTERISK_ETC/$1"
  dir="$2"
  if [ ! -f "$main" ]; then
    say "  ! $1 does not exist -- skipping. Asterisk will not read $dir/ until it does."
    return
  fi
  # Matches "#include dir/*.conf" with or without quotes, commented lines
  # excluded -- a `;#include` is a line somebody turned off deliberately.
  if grep -qE '^[[:space:]]*#include[[:space:]]+"?'"$dir"'/' "$main"; then
    say "  ok $1 already includes $dir/"
    return
  fi
  cp -n "$main" "$main.before-phonesystem" 2>/dev/null || true
  {
    printf '\n; ---- PhoneSystem portal ----------------------------------------\n'
    printf '; Generated per-account configuration. Written by\n'
    printf '; scripts/sync-asterisk.mjs; do not edit those files by hand.\n'
    printf '#include "%s/*.conf"\n' "$dir"
  } >> "$main"
  ADDED_INCLUDE=1
  say "  + added #include \"$dir/*.conf\" to $1 (backup: $1.before-phonesystem)"
}

say "Making sure Asterisk reads the generated files:"
ensure_include extensions.conf extensions.d
ensure_include pjsip.conf pjsip.d
command -v restorecon >/dev/null 2>&1 && restorecon -F "$ASTERISK_ETC/extensions.conf" "$ASTERISK_ETC/pjsip.conf" 2>/dev/null || true
say ""

# ---- the unit
#
# Written here rather than copied, so the paths above are baked in. Hardening
# is the same as the shipped file: this is the one unit in the deployment that
# runs as root, because writing /etc/asterisk and reaching the control socket
# are root's, and the alternative -- giving the web-facing portal user write
# access to the switch's entire configuration directory -- is a worse trade.
cat > "$UNITS/phonesystem-sync.service" <<UNIT
[Unit]
Description=Push PhoneSystem configuration into Asterisk
Documentation=file://$APP/docs/deploy-centos10.md
After=asterisk.service
# Wants, not Requires: if Asterisk is down the sync should still write the
# files, so the configuration is correct the moment it comes back up. Only the
# reload fails, and it says so.
Wants=asterisk.service

[Service]
Type=oneshot
WorkingDirectory=$APP
ExecStart=$NODE scripts/sync-asterisk.mjs

NoNewPrivileges=true
PrivateTmp=true
PrivateNetwork=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictRealtime=true
RestrictSUIDSGID=true
# Unix sockets only: that is the Asterisk control socket, and PrivateNetwork
# above means there is no network for anything else to reach anyway.
RestrictAddressFamilies=AF_UNIX

ReadWritePaths=$ASTERISK_ETC
ReadWritePaths=$DATA_DIR
ReadWritePaths=/var/run/asterisk
ReadOnlyPaths=$APP
UNIT

cat > "$UNITS/phonesystem-sync.timer" <<UNIT
[Unit]
Description=Keep Asterisk in step with the PhoneSystem portal
Documentation=file://$APP/docs/deploy-centos10.md

[Timer]
# Once shortly after boot, so a switch that restarts comes up on current
# configuration rather than on whatever was last written to disk.
OnBootSec=2min
# Then every minute. A run that finds nothing changed reads the database,
# compares the rendered files and exits without touching Asterisk, so checking
# often costs close to nothing.
OnUnitActiveSec=1min
AccuracySec=10s
Persistent=false

[Install]
WantedBy=timers.target
UNIT

# SELinux: a unit file written here inherits the right label, but a system
# with a relabel pending will refuse to load it. Cheap to be sure.
command -v restorecon >/dev/null 2>&1 && restorecon -F "$UNITS/phonesystem-sync.service" "$UNITS/phonesystem-sync.timer" 2>/dev/null || true

systemctl daemon-reload
systemctl enable --now phonesystem-sync.timer >/dev/null

# ---- run it once now, and report honestly
#
# Enabling a timer proves nothing about whether the job works: the first run
# is a minute away and its failure goes to the journal where nobody is
# looking. Running it here means the answer arrives while somebody is reading.
say "Running the first sync..."
say ""
if systemctl start phonesystem-sync.service; then
  journalctl -u phonesystem-sync -n 40 --no-pager -o cat | sed 's/^/  /'

  # Adding an #include changes extensions.conf and pjsip.conf themselves, and
  # the sync only reloads what *it* wrote -- so without this the generated
  # files sit there correct and unread until the next restart.
  if [ "$ADDED_INCLUDE" = "1" ] && command -v asterisk >/dev/null 2>&1; then
    say ""
    say "Reloading, because the include lines are new:"
    asterisk -rx "dialplan reload" 2>&1 | sed 's/^/  /' || true
    asterisk -rx "module reload res_pjsip.so"    2>&1 | sed 's/^/  /' || true
  fi

  # Did any of it actually land? The whole point of this script is that
  # "installed" and "working" are different claims, and only the switch can
  # settle the second one.
  if command -v asterisk >/dev/null 2>&1; then
    contexts=$(asterisk -rx "dialplan show" 2>/dev/null | grep -c "Context 'tenant-" || true)
    say ""
    if [ "${contexts:-0}" -gt 0 ]; then
      say "The switch has $contexts account context(s) loaded."
    else
      say "WARNING: the switch has no tenant- contexts loaded. The files are written but"
      say "Asterisk is not reading them. Check: sudo asterisk -rx \"dialplan show\" | head"
    fi
  fi

  say ""
  say "Installed. The switch is now kept in step every minute."
  say "  watch it:   journalctl -u phonesystem-sync -f"
  say "  next run:   systemctl list-timers phonesystem-sync.timer"
  say "  check all:  sudo $NODE $APP/scripts/asterisk-doctor.mjs"
else
  say ""
  say "The timer is installed, but the first run failed. What it said:"
  say ""
  journalctl -u phonesystem-sync -n 40 --no-pager -o cat | sed 's/^/  /'
  say ""
  say "Nothing has been pushed to Asterisk. Fix the above and re-run:"
  say "  sudo systemctl start phonesystem-sync"
  exit 1
fi
