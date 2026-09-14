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

# ---- the voicemail spool, so ReadWritePaths covers that too
#
# Every run pushes a PIN changed in the portal into secret.conf beside its
# mailbox -- the only copy app_voicemail reads once anybody has used the
# retrieval menu. The unit is ProtectSystem=strict, so a tree not named here
# is read-only for it however the files are owned: the sync completes, writes
# the dialplan, and reports every minute that the PINs are not reaching the
# switch while the mailbox keeps wanting the old one. Taken from VOICEMAIL_DIR
# the same way the portal reads it, so the two agree on where the spool is.
if [ -z "${VOICEMAIL_DIR:-}" ] && [ -f "$ENV_FILE" ]; then
  VOICEMAIL_DIR="$(sed -n 's/^[[:space:]]*VOICEMAIL_DIR[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -1 | tr -d '"'"'"'' | tr -d '\r')"
fi
VOICEMAIL_DIR="${VOICEMAIL_DIR:-/var/spool/asterisk/voicemail}"
case "$VOICEMAIL_DIR" in
  /*) ;;
  # Relative, like the laptop default ./data/voicemail: against the server
  # directory, as server/src/services/voicemail.js resolves it.
  *)  VOICEMAIL_DIR="$(cd "$APP/server" && cd "$VOICEMAIL_DIR" 2>/dev/null && pwd || echo "$APP/server/$VOICEMAIL_DIR")" ;;
esac
say "voicemail: $VOICEMAIL_DIR"
[ -d "$VOICEMAIL_DIR" ] || say "  ! $VOICEMAIL_DIR does not exist yet; the unit names it anyway and PINs are pushed once it does"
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
# The apply spool: the portal's "Apply changes" leaves a request here and
# reads the answer back -- see phonesystem-apply.path. It exists only while
# the portal runs, hence the dash: a path named here that does not exist
# fails the unit (226/NAMESPACE), and the sync must still run with the
# portal down.
ReadWritePaths=-/run/phonesystem
# The voicemail spool: PINs set in the portal are written beside the mailbox.
# Same dash, for a host whose spool is not there yet.
ReadWritePaths=-$VOICEMAIL_DIR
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
  # Only this run. `-n 40` shows the last forty lines of the unit's whole
  # history, so on a host where the timer has been running the output is the
  # same six lines repeated and it is not obvious which is the run you just
  # asked for.
  INVOCATION="$(systemctl show phonesystem-sync.service -p InvocationID --value 2>/dev/null || true)"
  if [ -n "$INVOCATION" ]; then
    journalctl _SYSTEMD_INVOCATION_ID="$INVOCATION" --no-pager -o cat 2>/dev/null | sed 's/^/  /'
  else
    journalctl -u phonesystem-sync -n 20 --no-pager -o cat | sed 's/^/  /'
  fi

  # ---- did any of it actually land?
  #
  # "Installed" and "working" are different claims and only the switch can
  # settle the second. Three outcomes, not two: the previous version of this
  # collapsed "Asterisk is not running" into "Asterisk is not reading the
  # files", which sends somebody to check include lines that are fine while
  # the switch is simply down.
  say ""
  if ! command -v asterisk >/dev/null 2>&1; then
    say "Asterisk is not installed on this host, so nothing was checked on the switch."
  elif ! asterisk -rx "core show version" >/dev/null 2>&1; then
    say "WARNING: Asterisk is not running, so none of this configuration is live yet."
    say "  start it:  sudo systemctl enable --now asterisk"
    say "  then:      sudo systemctl start phonesystem-sync"
  else
    # Reachable. A reload is cheap and is the right move whenever the switch
    # does not have what the files say -- the sync only reloads what it wrote,
    # so files that were already correct before this ran are never picked up
    # by it, and adding an #include changes a file the sync does not own.
    contexts=$(asterisk -rx "dialplan show" 2>/dev/null | grep -c "Context 'tenant-" || true)
    if [ "${contexts:-0}" -eq 0 ] || [ "$ADDED_INCLUDE" = "1" ]; then
      say "Reloading so the switch picks up the generated files:"
      asterisk -rx "dialplan reload" 2>&1 | sed 's/^/  /' || true
      asterisk -rx "module reload res_pjsip.so" 2>&1 | sed 's/^/  /' || true
      contexts=$(asterisk -rx "dialplan show" 2>/dev/null | grep -c "Context 'tenant-" || true)
      say ""
    fi

    endpoints=$(asterisk -rx "pjsip show endpoints" 2>/dev/null | grep -c "^ Endpoint:" || true)
    if [ "${contexts:-0}" -gt 0 ]; then
      say "The switch has $contexts account context(s) and $(( endpoints > 0 ? endpoints - 1 : 0 )) endpoint(s) loaded."
    elif ! asterisk -rx "module show like pbx_config" 2>/dev/null | grep -E '^pbx_config\.so' | grep -qv 'Not Running'; then
      # Deliberately not `grep -q pbx_config.so`: `module show` lists a module
      # whether or not it is running, and the state that matters is the line
      # being there and saying "Not Running" -- it tried at startup and gave
      # up. Matching the name alone called that healthy.
      # The single cause that makes every other check meaningless. pbx_config
      # is what reads extensions.conf, so without it the files, the #include
      # and the ownership are all correct and all irrelevant. `dialplan
      # reload` coming back "No such command" is the same fact: the CLI verb
      # belongs to that module.
      say "The dialplan module is not loaded, which is why nothing is being read."
      say ""
      say "pbx_config.so is what reads extensions.conf. Without it the generated files"
      say "are correct and Asterisk never opens them. Load it now:"
      say ""
      say "  sudo asterisk -rx \"module load pbx_config.so\""
      say "  sudo systemctl start phonesystem-sync"
      say ""
      say "Then make it survive a restart -- check modules.conf for a noload line:"
      say "  grep -n pbx_config $ASTERISK_ETC/modules.conf"
    else
      say "WARNING: the switch is running, the dialplan module is loaded, and there are"
      say "still no tenant- contexts. The remaining causes are:"
      say ""
      say "  1. Asterisk cannot read the files:"
      say "       sudo ls -lZ $ASTERISK_ETC/extensions.d/"
      say "       sudo restorecon -Rv $ASTERISK_ETC        # SELinux"
      say "  2. The include points somewhere else:"
      say "       grep -n include $ASTERISK_ETC/extensions.conf"
      say "  3. A parse error on load:"
      say "       sudo grep -iE 'extensions\\.d|pjsip\\.d' /var/log/asterisk/messages | tail"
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
