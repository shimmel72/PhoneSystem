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

# ---- Asterisk's copy of the certificate
#
# The app's WebSocket on 8089 and desk phones on TLS (5061) are served from a
# copy of the Let's Encrypt certificate in /etc/asterisk/keys, because
# Asterisk cannot read /etc/letsencrypt. deploy/asterisk/certbot-deploy-hook.sh
# refreshes that copy each time certbot renews -- when it is installed, which
# nothing here used to do, and when it knows which certificate is Asterisk's,
# which it did not. A switch's copy expired with the renewed certificate
# sitting beside it, and every app sat on "Registering...".
#
# So the hook is installed on every update, as the repository's, with this
# checkout's server/.env written into it for the SIP host. And a copy that is
# missing, expired, or older than certbot's is refreshed now, rather than at
# the next renewal up to two months away.
#
# Only on the switch. A portal-only host has /etc/letsencrypt for its own web
# certificate and no Asterisk to give one to, and certbot runs every hook in
# renewal-hooks/deploy on every renewal -- so the hook installed there would
# fail each time, on a host where it has nothing to do.
LE_ETC=/etc/letsencrypt
ASTERISK_KEYS_DIR=/etc/asterisk/keys
HOOK_SRC="$APP/deploy/asterisk/certbot-deploy-hook.sh"
HOOK_DST="$LE_ETC/renewal-hooks/deploy/asterisk-keys.sh"
# When a certificate expires, in seconds since the epoch; 0 if unreadable.
cert_end() {
  date -d "$(openssl x509 -in "$1" -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p')" +%s 2>/dev/null || echo 0
}
if [ -d "$LE_ETC" ] && [ -f "$HOOK_SRC" ] && [ -d "$(dirname "$ASTERISK_KEYS_DIR")" ]; then
  HOOK_TMP="$(mktemp)"
  # The .env this checkout's portal reads, in place of the default the hook
  # ships with -- unless the path has a character the hook's shell would
  # read as something other than part of a path.
  if printf '%s' "$APP" | grep -Eq '^[A-Za-z0-9_./-]+$'; then
    PORTAL_ENV_FILE="$APP/server/.env" awk '
      /^PORTAL_ENV="\$\{PORTAL_ENV:-[^}]*\}"$/ { print "PORTAL_ENV=\"${PORTAL_ENV:-" ENVIRON["PORTAL_ENV_FILE"] "}\""; next }
      { print }
    ' "$HOOK_SRC" > "$HOOK_TMP"
  else
    cp "$HOOK_SRC" "$HOOK_TMP"
  fi
  if [ ! -d "$(dirname "$HOOK_DST")" ]; then
    install -d -m 0755 -o root -g root "$(dirname "$HOOK_DST")"
  fi
  if ! cmp -s "$HOOK_TMP" "$HOOK_DST"; then
    install -m 0755 -o root -g root "$HOOK_TMP" "$HOOK_DST"
    say "Installed $HOOK_DST: each renewal of the switch's certificate is copied to Asterisk."
    say ""
  fi
  rm -f "$HOOK_TMP"

  CERT_COPY="$ASTERISK_KEYS_DIR/fullchain.pem"
  HOOK_ERR="$(mktemp)"
  # The hook says which certificate it would copy, by the same rules it
  # copies by.
  if LINEAGE="$(LETSENCRYPT_LIVE="$LE_ETC/live" ASTERISK_KEYS="$ASTERISK_KEYS_DIR" \
                "$HOOK_DST" --lineage 2>"$HOOK_ERR")"; then
    STALE=""
    if [ ! -f "$CERT_COPY" ]; then
      STALE="Asterisk had no copy"
    elif ! openssl x509 -in "$CERT_COPY" -noout -checkend 0 >/dev/null 2>&1; then
      STALE="Asterisk's copy expired $(openssl x509 -in "$CERT_COPY" -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p' || true)"
    elif [ "$(cert_end "$CERT_COPY")" -lt "$(cert_end "$LINEAGE/fullchain.pem")" ]; then
      STALE="Asterisk's copy was older than certbot's"
    fi
    if [ -n "$STALE" ]; then
      if LETSENCRYPT_LIVE="$LE_ETC/live" ASTERISK_KEYS="$ASTERISK_KEYS_DIR" RENEWED_LINEAGE="$LINEAGE" \
           "$HOOK_DST" >/dev/null 2>"$HOOK_ERR"; then
        say "Copied the certificate in $LINEAGE to Asterisk ($STALE) and reloaded"
        say "its HTTP server, so the app's WebSocket on 8089 has it now. Desk phones on TLS (5061) get it"
        say "when Asterisk restarts, which drops the calls in progress -- so at a quiet moment:"
        say "  sudo systemctl restart asterisk"
      else
        say "Asterisk's copy of the certificate needs replacing ($STALE), and copying it failed:"
        sed 's/^/  /' "$HOOK_ERR"
      fi
      if ! openssl x509 -in "$LINEAGE/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1; then
        say "certbot's own certificate in $LINEAGE has expired as well, so certbot is not renewing it:"
        say "  sudo certbot renew    and read what it says"
      fi
      say ""
    fi
  else
    say "Could not tell which certificate is Asterisk's, so its copy was not checked:"
    sed 's/^/  /' "$HOOK_ERR"
    say ""
  fi
  rm -f "$HOOK_ERR"
fi

# ---- room for every app's WebSocket
#
# deploy/asterisk/http.conf shipped `sessionlimit = 100` and called it a limit
# per address. It is the whole server's: every connected app holds one session
# for as long as it is connected, so the hundred-and-first could not open its
# WebSocket or register. The shipped line, exactly as shipped, is raised to
# what the file ships now; any other value is somebody's choice and is kept.
#
# Not reloaded here: the update has never reloaded Asterisk's modules itself
# (the sync reloads only what it writes), and a reload of the HTTP server is
# for a quiet time.
HTTP_CONF=/etc/asterisk/http.conf
ASTERISK_PIDFILE=/var/run/asterisk/asterisk.pid
PROC=/proc
if [ -f "$HTTP_CONF" ] && grep -qx 'sessionlimit = 100' "$HTTP_CONF"; then
  HTTP_BACKUP="$HTTP_CONF.$(date +%Y%m%d%H%M%S).bak"
  cp -p "$HTTP_CONF" "$HTTP_BACKUP"
  HTTP_TMP="$(mktemp)"
  sed 's/^sessionlimit = 100$/sessionlimit = 1000/' "$HTTP_CONF" > "$HTTP_TMP"
  # Into the file that is there, so it keeps its owner, mode and SELinux label.
  cat "$HTTP_TMP" > "$HTTP_CONF"
  rm -f "$HTTP_TMP"
  say "Raised sessionlimit in $HTTP_CONF from 100 to 1000: it is how many apps can be connected"
  say "at once, not a limit per address. The file as it was is $HTTP_BACKUP."
  say "Asterisk takes it when its HTTP server reloads; at a quiet time (apps reconnect on their own):"
  say "  sudo asterisk -rx 'module reload http'"
  # Each session is a file descriptor in Asterisk, and calls need theirs
  # too. Read from the running process, which is the limit that applies.
  AST_PID="$(cat "$ASTERISK_PIDFILE" 2>/dev/null || true)"
  if ! printf '%s' "$AST_PID" | grep -Eq '^[1-9][0-9]*$'; then
    AST_PID="$(systemctl show asterisk -p MainPID --value 2>/dev/null || true)"
  fi
  NOFILE=""
  if printf '%s' "$AST_PID" | grep -Eq '^[1-9][0-9]*$'; then
    NOFILE="$(awk '/^Max open files/ { print $4 }' "$PROC/$AST_PID/limits" 2>/dev/null || true)"
  fi
  if printf '%s' "$NOFILE" | grep -Eq '^[0-9]+$' && [ "$NOFILE" -lt 1512 ]; then
    say "Asterisk may open only $NOFILE files, and each of those sessions is one. Raise that first and"
    say "restart Asterisk at a quiet moment instead of the reload (a restart drops calls, and takes both):"
    say "  sudo mkdir -p /etc/systemd/system/asterisk.service.d"
    say "  printf '[Service]\\nLimitNOFILE=8192\\n' | sudo tee /etc/systemd/system/asterisk.service.d/limits.conf"
    say "  sudo systemctl daemon-reload && sudo systemctl restart asterisk"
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

# ---- our own phones are not attackers
#
# A handset whose credentials the switch does not have fails exactly the way
# a scanner does, and the SIP jail used to ban the office it sat in for it.
# deploy/fail2ban/jail.d/phonesystem-exemptions.local has the jail ask
# deploy/bin/phonesystem-f2b-ignore before it counts a failure, and the
# helper looks in the list of addresses the portal has seen its phones on.
# The same file has the repeat jail leave out bans logged before
# /var/lib/phonesystem/repeat-jail-since.
#
# Unlike the jail files, these two belong to the repository and are put back
# on every update, overwriting what is there. The .conf files beside them are
# still never touched: the .local changes only the settings it names.
#
# Before the repeat jail below, so that on a server getting both at once the
# date is already written when that jail first reads fail2ban's log, and the
# four weeks it reads back are left out.
F2B_ETC=/etc/fail2ban
SIP_JAIL="$F2B_ETC/jail.d/phonesystem-asterisk.conf"
IGNORE_SRC="$APP/deploy/bin/phonesystem-f2b-ignore"
IGNORE_DST=/usr/local/sbin/phonesystem-f2b-ignore
EXEMPT_SRC="$APP/deploy/fail2ban/jail.d/phonesystem-exemptions.local"
EXEMPT_DST="$F2B_ETC/jail.d/phonesystem-exemptions.local"
REPEAT_SINCE=/var/lib/phonesystem/repeat-jail-since
# What one section of a jail file sets, from its [header] to the next, with
# the comments and blank lines left out: two copies that differ only in what
# they say about a setting give the same answer.
f2b_settings() {
  awk -v want="[$1]" '
    /^\[/ { sub(/[[:space:]]+$/, ""); on = ($0 == want); next }
    on && !/^[[:space:]]*([#;].*)?$/ { print }
  ' "$2" 2>/dev/null || true
}
if command -v fail2ban-client >/dev/null 2>&1 && [ -f "$SIP_JAIL" ] \
   && [ -f "$IGNORE_SRC" ] && [ -f "$EXEMPT_SRC" ]; then
  F2B_SAID=0
  F2B_NEW_SINCE=0
  # The helper first: the .local names it, and a jail asking a command that
  # is not there logs an error for every failure and counts it anyway.
  if ! cmp -s "$IGNORE_SRC" "$IGNORE_DST"; then
    install -m 0755 -o root -g root "$IGNORE_SRC" "$IGNORE_DST"
    say "Installed $IGNORE_DST, which the SIP jail asks before it counts a failure."
    F2B_SAID=1
  fi
  # Written once, never moved. Bans logged before it are not counted towards
  # a permanent one, which on a server where the repeat jail is already
  # running means from now: what it counted so far included bans from before
  # it was installed, and there is no telling those apart afterwards.
  # Root's, and not writable by the portal: whoever can move this date can
  # excuse any ban from the count. A directory already there is left as it is.
  if [ ! -f "$REPEAT_SINCE" ]; then
    if [ ! -d "$(dirname "$REPEAT_SINCE")" ]; then
      install -d -m 0755 -o root -g root "$(dirname "$REPEAT_SINCE")"
    fi
    date +%s > "$REPEAT_SINCE"
    chmod 0644 "$REPEAT_SINCE"
    say "Recorded $(date -d "@$(cat "$REPEAT_SINCE")" 2>/dev/null || cat "$REPEAT_SINCE") in $REPEAT_SINCE:"
    say "  the repeat-offender jail does not count bans logged before it."
    F2B_SAID=1
    F2B_NEW_SINCE=1
  fi
  if ! cmp -s "$EXEMPT_SRC" "$EXEMPT_DST" || [ "$F2B_NEW_SINCE" -eq 1 ]; then
    EXEMPT_OLD=""
    if [ -f "$EXEMPT_DST" ]; then
      EXEMPT_OLD="$(mktemp)"
      cp -p "$EXEMPT_DST" "$EXEMPT_OLD"
    fi
    # Whether the repeat jail's count is wrong, which is the only reason to
    # restart it: the date has just been written, so the count can hold bans
    # from before it; or what this file tells that jail to leave out has
    # changed (a server with no copy was told nothing), so the count was made
    # by the old rule. A comment, or a setting of the SIP jail's, is not a
    # reason. A restart forgets every ban the jail has counted, and fail2ban
    # does not read them again -- it carries on from where it had got to in
    # each log -- so an address one ban short of permanent starts from none.
    F2B_RESTART_REPEAT="$F2B_NEW_SINCE"
    if [ "$(f2b_settings phonesystem-repeat "$EXEMPT_SRC")" != \
         "$(f2b_settings phonesystem-repeat "${EXEMPT_OLD:-/dev/null}")" ]; then
      F2B_RESTART_REPEAT=1
    fi
    install -m 0644 -o root -g root "$EXEMPT_SRC" "$EXEMPT_DST"
    F2B_SAID=1
    # Checked before it is taken, as below: one fail2ban refuses is taken
    # back out, and the copy that was there before is put back.
    if fail2ban-client -t >/dev/null 2>&1; then
      if systemctl is-active --quiet fail2ban 2>/dev/null; then
        # The SIP jail is reloaded, which keeps what it has counted. The
        # repeat jail is RESTARTED when its count is wrong (above), and
        # otherwise not touched at all. Never reloaded: a reload would keep
        # the wrong count, and it also reads a newly rotated log as new and
        # counts its bans a second time (see the note on logpath in
        # phonesystem-repeat.conf). A restart starts its count afresh from
        # here, and the permanent bans it has made are put back from
        # fail2ban's database.
        F2B_OK=1
        fail2ban-client reload phonesystem-asterisk >/dev/null 2>&1 || F2B_OK=0
        F2B_REPEAT=0
        if [ "$F2B_RESTART_REPEAT" -eq 1 ] && fail2ban-client status phonesystem-repeat >/dev/null 2>&1; then
          F2B_REPEAT=1
          fail2ban-client reload --restart phonesystem-repeat >/dev/null 2>&1 || F2B_OK=0
        fi
        if [ "$F2B_OK" -eq 1 ]; then
          say "The SIP jail no longer counts failures from an address the portal has seen one of its"
          say "phones on ($EXEMPT_DST)."
          say "  sudo $IGNORE_DST known 203.0.113.7; echo \$?    0 means that address is exempt"
          if [ "$F2B_REPEAT" -eq 1 ]; then
            if [ "$F2B_NEW_SINCE" -eq 0 ]; then
              say "What the repeat-offender jail leaves out of its count has changed."
            fi
            say "The repeat-offender jail was restarted to count from now. Permanent bans it made before"
            say "stand: the portal's Security page lists them, marked permanent, if one is an office's."
          fi
        else
          say "Installed $EXEMPT_DST, but fail2ban did not reload. Check: sudo systemctl status fail2ban"
        fi
      else
        say "Installed $EXEMPT_DST. fail2ban is not running, so nothing is being banned at all:"
        say "  sudo systemctl enable --now fail2ban"
      fi
    else
      if [ -n "$EXEMPT_OLD" ]; then
        install -m 0644 -o root -g root "$EXEMPT_OLD" "$EXEMPT_DST"
      else
        rm -f "$EXEMPT_DST"
      fi
      say "$EXEMPT_DST was NOT installed: fail2ban refused the configuration with it in place."
      say "  sudo fail2ban-client -t    shows what it objects to, with the file copied in by hand from"
      say "  $APP/deploy/fail2ban/jail.d"
    fi
    if [ -n "$EXEMPT_OLD" ]; then
      rm -f "$EXEMPT_OLD"
    fi
  fi
  if [ "$F2B_SAID" -eq 1 ]; then
    say ""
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
REPEAT_JAIL="$F2B_ETC/jail.d/phonesystem-repeat.conf"
REPEAT_FILTER="$F2B_ETC/filter.d/phonesystem-repeat.conf"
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
