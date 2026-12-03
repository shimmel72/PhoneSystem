#!/usr/bin/env bash
#
# Updates the deployment: pull, build, restart, push config to the switch.
#
#   sudo ./scripts/update.sh
#
# Every step here is one somebody has done by hand and got wrong in a way that
# looks like success.
#
# The repository is owned by the service account, and git refuses to operate on
# a repository owned by somebody else -- "detected dubious ownership". Run as
# yourself it fails; run under sudo it fails as root for the same reason. So
# the pull happens as the owner, whoever that is, worked out from the directory
# rather than assumed.
#
# And it reports the commit before and after. A pull that fetched nothing and a
# pull that failed look identical from the outside, and the symptom of the
# second is a portal that keeps behaving exactly as it did before it was
# "updated" -- which sends somebody debugging code they are not running.
#
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRANCH="${BRANCH:-main}"

say()  { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run this with sudo -- it restarts the service and writes /etc/asterisk"

OWNER="$(stat -c '%U' "$APP")"
[ -n "$OWNER" ] || fail "cannot determine who owns $APP"
asowner() { sudo -u "$OWNER" -H "$@"; }

# Resolved here and called by absolute path below. sudo replaces PATH with its
# own secure_path, so `sudo -u someone npm` finds nothing when npm lives
# outside it -- and the failure is "command not found" partway through an
# update that has already pulled.
NPM="$(command -v npm || true)"
[ -n "$NPM" ] || fail "cannot find npm on PATH"
GIT="$(command -v git || true)"
[ -n "$GIT" ] || fail "cannot find git on PATH"

say "app:     $APP"
say "owner:   $OWNER"
say "branch:  $BRANCH"
say ""

BEFORE="$(asowner "$GIT" -C "$APP" rev-parse --short HEAD 2>/dev/null || echo unknown)"

# ---- pull
#
# Loud on failure. A pull that could not run must not be followed by a build
# and a restart that together look like a successful update.
say "Pulling..."
if ! asowner "$GIT" -C "$APP" pull --ff-only origin "$BRANCH" 2>&1 | sed 's/^/  /'; then
  say ""
  say "The pull failed. Nothing has been changed."
  say ""
  say "If it says 'dubious ownership', the repository belongs to $OWNER and you are not"
  say "them. That is what the sudo -u above is for, so this is something else --"
  say "read the message. If it says the working tree is dirty, something was edited"
  say "in place: sudo -u $OWNER git -C $APP status"
  exit 1
fi

AFTER="$(asowner "$GIT" -C "$APP" rev-parse --short HEAD)"
say ""
if [ "$BEFORE" = "$AFTER" ]; then
  say "Already at $AFTER -- nothing new on origin/$BRANCH."
else
  say "Updated $BEFORE -> $AFTER"
  asowner "$GIT" -C "$APP" --no-pager log --oneline "$BEFORE..$AFTER" | sed 's/^/  /'
fi
say ""

# ---- build
#
# The order matters and is easy to get wrong: vite is a devDependency, so
# installing without dev dependencies first leaves nothing to build the
# interface with. Install everything, build, then prune.
say "Installing and building..."
asowner "$NPM" --prefix "$APP" ci --silent 2>&1 | tail -3 | sed 's/^/  /' || fail "npm ci failed"
asowner "$NPM" --prefix "$APP" run build --silent 2>&1 | tail -3 | sed 's/^/  /' || fail "build failed"
asowner "$NPM" --prefix "$APP" prune --omit=dev --silent 2>&1 | tail -2 | sed 's/^/  /' || true
say ""

# ---- restart
#
# The portal reads server/.env once, at start, so a configuration change is not
# live until this happens -- and neither is any of the code just pulled.
if systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  say "Restarting the portal..."
  systemctl restart phonesystem
  sleep 2
  if systemctl is-active --quiet phonesystem; then
    say "  running"
  else
    say "  FAILED to start:"
    journalctl -u phonesystem -n 20 --no-pager -o cat | sed 's/^/    /'
    exit 1
  fi
  say ""
fi

# ---- keep the switch's logs from filling the disk
#
# Nothing trims /var/log/asterisk unless something is told to, and a full
# disk takes the portal's sign-in and every phone's registration with it
# (see deploy/logrotate.d/phonesystem-asterisk). So the rotation is put in
# place here, where it cannot be a step somebody skipped -- unless a
# rotation for that directory is already there, which is somebody's
# decision and is left alone.
LOG_DIR=/var/log/asterisk
ROTATE_SRC="$APP/deploy/logrotate.d/phonesystem-asterisk"
ROTATE_DST=/etc/logrotate.d/phonesystem-asterisk
if [ -d "$LOG_DIR" ] && [ -d /etc/logrotate.d ] && [ -f "$ROTATE_SRC" ] && command -v logrotate >/dev/null 2>&1; then
  if [ ! -f "$ROTATE_DST" ] && grep -rlqs "$LOG_DIR" /etc/logrotate.d; then
    say "Log rotation for $LOG_DIR is already set up by another file in /etc/logrotate.d; left as it is."
    say "  sudo node $APP/scripts/asterisk-doctor.mjs says whether it covers every log."
  else
    ROTATE_TMP="$(mktemp)"
    LOG_OWNER="$(stat -c '%U %G' "$LOG_DIR" 2>/dev/null || true)"
    # Rotate as whoever owns the directory, which logrotate insists on when
    # that is not root.
    if printf '%s' "$LOG_OWNER" | grep -Eq '^[A-Za-z0-9_.-]+ [A-Za-z0-9_.-]+$' && [ "$LOG_OWNER" != "root root" ]; then
      sed "s|^    # su OWNER GROUP\$|    su $LOG_OWNER|" "$ROTATE_SRC" > "$ROTATE_TMP"
    else
      cp "$ROTATE_SRC" "$ROTATE_TMP"
    fi
    if ! cmp -s "$ROTATE_TMP" "$ROTATE_DST" 2>/dev/null; then
      install -m 0644 -o root -g root "$ROTATE_TMP" "$ROTATE_DST"
      say "Installed log rotation for $LOG_DIR (a week kept, compressed): $ROTATE_DST"
    fi
    rm -f "$ROTATE_TMP"
  fi
fi

# ---- the third ban is for good
#
# deploy/fail2ban/jail.d/phonesystem-repeat.conf: an address the other jails
# have banned three times in four weeks is banned with no end date. Put in
# place here on a server that already runs this repository's SIP jail, for
# the same reason as the rotation above -- and only when it is not there
# yet. A copy that is there is somebody's, with their own addresses and
# their own number of chances in it, and is left alone.
F2B_ETC=/etc/fail2ban
REPEAT_JAIL="$F2B_ETC/jail.d/phonesystem-repeat.conf"
REPEAT_FILTER="$F2B_ETC/filter.d/phonesystem-repeat.conf"
SIP_JAIL="$F2B_ETC/jail.d/phonesystem-asterisk.conf"
if command -v fail2ban-client >/dev/null 2>&1 && [ -f "$SIP_JAIL" ] && [ ! -f "$REPEAT_JAIL" ] \
   && [ -f "$APP/deploy/fail2ban/jail.d/phonesystem-repeat.conf" ]; then
  REPEAT_TMP="$(mktemp)"
  # The addresses the SIP jail never bans are never banned here either: its
  # ignoreip line, and any lines it continues onto, replace the shipped one.
  IGNORE="$(awk '
    /^[[:space:]]*#/ { next }
    /^ignoreip[[:space:]]*=/ { keep = 1; text = $0; next }
    keep && /^[[:space:]]+[^[:space:]#]/ { text = text "\n" $0; next }
    { keep = 0 }
    END { print text }
  ' "$SIP_JAIL")"
  if [ -n "$IGNORE" ]; then
    # Through the environment, not -v: the list can run over several lines,
    # and awk reads a -v value for escapes.
    IGNORE="$IGNORE" awk '/^ignoreip[[:space:]]*=/ { print ENVIRON["IGNORE"]; next } { print }' \
      "$APP/deploy/fail2ban/jail.d/phonesystem-repeat.conf" > "$REPEAT_TMP"
  else
    cp "$APP/deploy/fail2ban/jail.d/phonesystem-repeat.conf" "$REPEAT_TMP"
  fi
  install -m 0644 -o root -g root "$APP/deploy/fail2ban/filter.d/phonesystem-repeat.conf" "$REPEAT_FILTER"
  install -m 0644 -o root -g root "$REPEAT_TMP" "$REPEAT_JAIL"
  rm -f "$REPEAT_TMP"
  # fail2ban checks the whole configuration before it is asked to take it.
  # One it refuses is taken back out, so a mistake here cannot leave the
  # server with no jails at its next restart.
  if fail2ban-client -t >/dev/null 2>&1; then
    if systemctl is-active --quiet fail2ban 2>/dev/null; then
      if fail2ban-client reload >/dev/null 2>&1; then
        say "Installed the repeat-offender jail: an address banned three times in four weeks is banned for good."
        say "  sudo fail2ban-client status phonesystem-repeat"
      else
        say "Installed the repeat-offender jail, but fail2ban did not reload. Check: sudo systemctl status fail2ban"
      fi
    else
      say "Installed the repeat-offender jail. fail2ban is not running, so nothing is being banned at all:"
      say "  sudo systemctl enable --now fail2ban"
    fi
  else
    rm -f "$REPEAT_JAIL" "$REPEAT_FILTER"
    say "The repeat-offender jail was NOT installed: fail2ban refused the configuration with it in place."
    say "  sudo fail2ban-client -t    shows what it objects to, with the files copied in by hand from"
    say "  $APP/deploy/fail2ban"
  fi
  say ""
fi

# ---- push to the switch
#
# The last step, and the one that makes any of the above visible on a phone.
if systemctl list-unit-files phonesystem-sync.service >/dev/null 2>&1; then
  say "Pushing configuration to Asterisk..."
  systemctl start phonesystem-sync || true
  INVOCATION="$(systemctl show phonesystem-sync.service -p InvocationID --value 2>/dev/null || true)"
  if [ -n "$INVOCATION" ]; then
    journalctl _SYSTEMD_INVOCATION_ID="$INVOCATION" --no-pager -o cat 2>/dev/null | sed 's/^/  /'
  fi
else
  say "No sync timer installed, so nothing has been pushed to Asterisk."
  say "  sudo $APP/scripts/install-sync.sh"
fi

say ""
say "Now at $AFTER. Check the switch:"
say "  sudo node $APP/scripts/asterisk-doctor.mjs"
