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
# And when the pull changes this file, it is the new copy that does the rest
# of the update, not the one bash had already started on ("the rest is the
# new copy's", after the pull).
#
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRANCH="${BRANCH:-main}"
# This file, and what was in it when bash started on it, for after the pull.
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SELF_SUM="$(sha256sum 2>/dev/null < "$SELF" || true)"

say()  { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run this with sudo -- it restarts the service and writes /etc/asterisk"

# Given to git on the command line, and it can come from the environment --
# `sudo BRANCH=stable ./scripts/update.sh` -- so it has to be a branch name,
# and not something git would take for an option.
case "$BRANCH" in
  ''|-*|*[!A-Za-z0-9._/+-]*) fail "BRANCH=\"$BRANCH\" is not a branch name" ;;
esac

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

# ---- picking up from the copy that pulled
#
# When a pull changes this file, the copy that pulled hands the rest of the
# update to the new one (after the pull, where it says why), and tells it in
# PHONESYSTEM_UPDATE_PULLED that the pull is done: "process:commit", the
# process it handed over in and what HEAD was before the pull. exec keeps the
# process, so the number is this one's. The commit is BEFORE from here on, for
# a step that wants to know what the pull brought, and it can go to git on the
# command line, so it has to be one, as rev-parse --short writes it -- or
# "unknown", when that could not be read.
#
# Anything else is refused, before anything is pulled, rather than taken as a
# reason not to pull: an update that skips the pull and then builds and
# restarts is exactly the one that looks as if it worked. sudo's env_reset
# keeps the variable out of a plain `sudo ./scripts/update.sh`, whatever the
# caller's shell has set. Somebody who sets it by hand anyway -- with `sudo
# PHONESYSTEM_UPDATE_PULLED=...`, or in a root shell -- names a process that
# is not this one, and is refused. Only a shell that sets it to its own number
# and then execs this script gets past, and the update then says, where it
# would have pulled, that it is going on without a pull.
#
# It is taken out of the environment either way, so that nothing the update
# runs sees it. Its name and form stay as they are: the copy a pull brings
# next is the one that reads it.
PULLED_FROM=""
if [ -n "${PHONESYSTEM_UPDATE_PULLED+set}" ]; then
  HANDOFF="$PHONESYSTEM_UPDATE_PULLED"
  unset PHONESYSTEM_UPDATE_PULLED
  case "$HANDOFF" in
    "$$:unknown") PULLED_FROM=unknown ;;
    "$$:"*)
      if [[ ${HANDOFF#"$$:"} =~ ^[0-9a-f]{4,64}$ ]]; then
        PULLED_FROM="${HANDOFF#"$$:"}"
      fi
      ;;
  esac
  [ -n "$PULLED_FROM" ] || fail "PHONESYSTEM_UPDATE_PULLED=$(printf '%q' "$HANDOFF") was not set by the copy of this script that pulled, and would skip the pull. Nothing has been changed; run the update without it."
fi

if [ -z "$PULLED_FROM" ]; then
  say "app:     $APP"
  say "owner:   $OWNER"
  say "branch:  $BRANCH"
  say ""
fi

# ---- pull
#
# Loud on failure. A pull that could not run must not be followed by a build
# and a restart that together look like a successful update.
#
# And once an update. A copy handed the update after a pull, above, starts
# here with the pull done.
if [ -n "$PULLED_FROM" ]; then
  BEFORE="$PULLED_FROM"
  say "Continuing the update with the new copy of $SELF, without pulling again."
  say ""
else
  BEFORE="$(asowner "$GIT" -C "$APP" rev-parse --short HEAD 2>/dev/null || echo unknown)"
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
fi
AFTER="$(asowner "$GIT" -C "$APP" rev-parse --short HEAD)"

# ---- what the pull brought
#
# Said once, by the copy that pulled, as soon as it has: it is the one that
# knows where the checkout was before. Whatever comes after -- a hand-over, a
# new copy that does not parse and stops the update, a hand-over that fails,
# or a copy from before there were hand-overs, which pulls again and finds
# nothing new -- what this pull brought has been said, and the next update,
# which will find nothing new either, would not say it. A copy handed the
# update has nothing to add.
if [ -z "$PULLED_FROM" ]; then
  say ""
  if [ "$BEFORE" = "$AFTER" ]; then
    say "Already at $AFTER -- nothing new on origin/$BRANCH."
  elif [ "$BEFORE" = unknown ]; then
    say "Now at $AFTER. Where the checkout was before could not be read, so what changed is not listed."
  else
    say "Updated $BEFORE -> $AFTER"
    asowner "$GIT" -C "$APP" --no-pager log --oneline "$BEFORE..$AFTER" | sed 's/^/  /'
  fi
  say ""
fi

# ---- the rest is the new copy's
#
# git does not change this file in place when a pull changes it: it writes a
# new one where it was. bash goes on reading the old one, which it has open,
# so a step added here used to run only on the update after the one that
# brought it -- and nothing said so. That is how a switch's copy of its
# certificate expired: the update that installs the certbot hook had been
# run, by the copy from before, which did not install it.
#
# So when the file is not what it was when this started, the new copy takes
# over from here: after the pull, before anything is built, with the same
# arguments, and told (above) that the pull is done, so it neither pulls nor
# hands over again. The file is compared by checksum, not by asking git
# whether the pull touched it: the checksum answers the question that
# matters -- is what is running what is there -- and needs nothing from
# git, so it works when the commit before the pull is "unknown". With
# nothing to compare, it hands over anyway, which costs nothing: the new
# copy does not pull.
#
# The file is read through first, changed or not. bash reads a script as it
# runs it, so a copy with a mistake halfway down would do the first half of an
# update and then stop; this stops before either half, with nothing built or
# restarted. (bash -n runs nothing, a shopt included, so this file has to
# parse without one.) Unchanged, the file is this copy, which may not have
# come through here -- pulled by hand, say -- and would otherwise run on into
# its own mistake.
#
# And a pull that brought a copy that does not parse is undone. Left in the
# checkout, that copy is the next update, from the start, and with its
# mistake above the pull it could never pull the copy that mends it. Put
# back, the next update is this copy again, which pulls, and stops here
# again or hands over to the mended one. reset --keep is the pull run
# backwards: it changes only what the pull changed, and stops rather than
# lose anything edited in place. Where the checkout cannot be put back --
# that failed, or where it was is "unknown" -- the update says how to go on
# by hand.
#
# Run by the bash running this, not by the file's first line: under `sudo
# bash scripts/update.sh` the file need not be executable, and the bash that
# read it through is the one that runs it. BRANCH goes with it, so the new
# copy works on the branch this one pulled, whatever its own default.
if [ -z "$PULLED_FROM" ]; then
  if ! PARSED="$("$BASH" -n "$SELF" 2>&1)"; then
    say "bash cannot read $SELF:"
    printf '%s\n' "$PARSED" | sed 's/^/  /'
    say ""
    say "So the update stops here, with nothing built or restarted: the portal is running"
    say "what it ran before."
    if [ "$BEFORE" != "$AFTER" ] && [ "$BEFORE" != unknown ]; then
      if PUT_BACK="$(asowner "$GIT" -C "$APP" reset -q --keep "$BEFORE" 2>&1)"; then
        say "The pull is undone, and the checkout back at $BEFORE: the next update is the copy"
        say "that ran now, which stops here again until the copy on origin/$BRANCH is mended."
        say "Once it is, run the update again."
        exit 1
      fi
      say ""
      say "Putting the checkout back at $BEFORE failed:"
      printf '%s\n' "$PUT_BACK" | sed 's/^/  /'
    fi
    say ""
    say "The checkout is at $AFTER, and the copy bash cannot read is the one the next"
    say "update would run, which may stop before it pulls anything. Once the copy on"
    say "origin/$BRANCH is mended, pull it by hand, and then run the update:"
    say "  sudo -u $OWNER git -C $APP pull --ff-only origin $BRANCH"
    exit 1
  fi
  if [ -z "$SELF_SUM" ] || [ "$(sha256sum 2>/dev/null < "$SELF" || true)" != "$SELF_SUM" ]; then
    if [ -n "$SELF_SUM" ]; then
      say "That pull changed $SELF, and the copy running is the one from before it."
    else
      say "Whether that pull changed $SELF could not be checked, so the copy there takes over."
    fi
    export PHONESYSTEM_UPDATE_PULLED="$$:$BEFORE"
    export BRANCH
    # An exec that fails comes back here, to say where that leaves things
    # rather than end the update on bash's one line about the file: execfail
    # lets it come back, and only with -e off. Under -e bash exits from a
    # failed exec whatever follows it, execfail or not. The new copy sets its
    # own options.
    shopt -s execfail
    set +e
    exec "$BASH" "$SELF" "$@"
    fail "could not start the new copy of $SELF. Nothing has been built or restarted; run the update again, and the new copy runs from the start."
  fi
fi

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
# And it says, loudly, when certbot cannot renew that certificate at all. The
# same switch's certificates had been issued with `certbot certonly --manual`,
# somebody putting a DNS record in by hand, which certbot cannot do for
# itself: every `certbot renew` failed on them from the day they were due,
# there was never a renewal for the hook to copy, and nothing here noticed.
# The update goes on regardless -- nothing in it depends on the certificate.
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
# One setting, $1, from the [renewalparams] section of certbot's renewal
# configuration $2, which says how the certificate was issued and so how
# certbot renews it. certbot reads the file with configobj: `key = value`,
# # comments on their own line or after a value that is not quoted, a value
# in quotes or not. Empty when it is not set.
#
# Or in triple quotes, which certbot writes for a hook with both kinds of
# quote in it (manual_auth_hook = '''/a.sh "x" 'y''''), or a newline: on one
# line, the value ends at the first closing quotes with nothing after them
# but a comment, so a quote at its end stays in it; otherwise it goes on to
# the first line after it with the quotes in, and those lines are the value
# whatever they look like. Read as anything else, such a hook was empty, and
# the update said certbot could not renew a certificate that it could.
renewal_param() {
  awk -v key="$1" '
    # Where on s the value in triple quotes q ends, as above; 0 for nowhere.
    function closing(s, q,    at, p) {
      at = 0
      while ((p = index(substr(s, at + 1), q)) > 0) {
        at += p
        if (substr(s, at + 3) ~ /^[[:space:]]*(#.*)?$/) return at
      }
      return 0
    }
    { sub(/\r$/, "") }
    multi != "" {
      if (index($0, multi)) {
        at = closing($0, multi)
        if (mine) found = at ? value "\n" substr($0, 1, at - 1) : ""
        multi = ""
      } else {
        value = value "\n" $0
      }
      next
    }
    /^[[:space:]]*(#|$)/ { next }
    /^[[:space:]]*\[/ { section = $0; gsub(/[[:space:]]/, "", section); sub(/#.*$/, "", section); next }
    /=/ {
      line = $0
      sub(/^[[:space:]]*/, "", line)
      name = line
      sub(/[[:space:]]*=.*$/, "", name)
      gsub(/^["\047]|["\047]$/, "", name)
      mine = section == "[renewalparams]" && name == key
      value = line
      sub(/^[^=]*=[[:space:]]*/, "", value)
      q = substr(value, 1, 3)
      if (q == "\047\047\047" || q == "\"\"\"") {
        value = substr(value, 4)
        at = closing(value, q)
        if (at) {
          if (mine) found = substr(value, 1, at - 1)
        } else if (index(value, q)) {
          # Something after the closing quotes: configobj refuses the file.
          if (mine) found = ""
        } else {
          multi = q
        }
        next
      }
      if (!mine) next
      q = substr(value, 1, 1)
      if (q == "\"" || q == "\047") {
        value = substr(value, 2)
        end = index(value, q)
        if (end) value = substr(value, 1, end - 1)
      } else {
        sub(/[[:space:]]*#.*$/, "", value)
        sub(/[[:space:]]+$/, "", value)
      }
      found = value
    }
    END { print found }
  ' "$2"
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
    # Whether certbot can renew it. Issued with --manual and no
    # --manual-auth-hook, it cannot: certbot renews non-interactively, even
    # run from a terminal, and the manual plugin will not start that way
    # without a hook. certbot reads "None" back as no hook at all.
    CERT_NAME="$(basename "$LINEAGE")"
    RENEWAL_CONF="$LE_ETC/renewal/$CERT_NAME.conf"
    MANUAL=""
    if [ -r "$RENEWAL_CONF" ]; then
      case "$(renewal_param authenticator "$RENEWAL_CONF")" in
        manual | *:manual)
          AUTH_HOOK="$(renewal_param manual_auth_hook "$RENEWAL_CONF")"
          if [ -z "$AUTH_HOOK" ] || [ "$AUTH_HOOK" = None ]; then MANUAL=1; fi
          ;;
      esac
    fi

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
      # Why, when that is known, is said below.
      if [ -z "$MANUAL" ] && ! openssl x509 -in "$LINEAGE/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1; then
        say "certbot's own certificate in $LINEAGE has expired as well, so certbot is not renewing it:"
        say "  sudo certbot renew    and read what it says"
      fi
      say ""
    fi

    if [ -n "$MANUAL" ]; then
      ENDS="$(date -u -d "@$(cert_end "$LINEAGE/fullchain.pem")" +%Y-%m-%d 2>/dev/null || echo 'an unknown date')"
      if openssl x509 -in "$LINEAGE/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1; then
        WHEN="It runs out on $ENDS, and every certbot renew from a month before that fails on it."
        THEN="When it runs out, every app sits on \"Registering...\" and desk phones on TLS cannot connect."
      else
        WHEN="It ran out on $ENDS, and every certbot renew for a month before that failed on it."
        THEN="Until it is renewed, every app sits on \"Registering...\" and desk phones on TLS cannot connect."
      fi
      say "------------------------------------------------------------------------------------------"
      say "certbot CANNOT RENEW the switch's certificate, in $LINEAGE."
      say "It was issued with certbot --manual, a DNS record put in by hand, and $RENEWAL_CONF"
      say "names no --manual-auth-hook. $WHEN"
      say "$THEN"
      say "With DNS at Cloudflare, have certbot prove the name itself from now on:"
      say "  sudo dnf install python3-certbot-dns-cloudflare    (from EPEL)"
      say "  a Cloudflare API token that can edit DNS in the one zone, in /etc/letsencrypt/cloudflare.ini as"
      say "    dns_cloudflare_api_token = <token>; then sudo chmod 0600 /etc/letsencrypt/cloudflare.ini"
      say "  sudo certbot reconfigure --cert-name $CERT_NAME -a dns-cloudflare \\"
      say "    --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini --dns-cloudflare-propagation-seconds 30"
      say "  sudo certbot renew"
      say "$HOOK_DST copies the renewal to Asterisk; TLS on 5061 takes it when Asterisk restarts."
      say "Another DNS provider has its own certbot-dns-* plugin: docs/deploy-centos10.md, 7.9,"
      say "\"A certificate that renews itself\". The host's other certificates: sudo node $APP/scripts/asterisk-doctor.mjs"
      say "------------------------------------------------------------------------------------------"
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

# ---- being told when it breaks
#
# Nothing used to tell anybody when Asterisk stopped, the carrier trunk
# dropped, the disk filled or a certificate was about to run out: the doctor
# finds all of those, and is run by hand by somebody who already suspects
# something. So the timer that runs scripts/watchdog.mjs every five minutes
# is put in place here, where it cannot be a step somebody skipped
# (docs/deploy-centos10.md, "Being told when it breaks", has what it watches).
#
# The same rules as the backup's units below: the repository's files with
# where this checkout and node really are written into them, put back
# whenever they differ, and the timer switched on once, when it is first
# installed. Switched off since, it stays off: that is somebody's decision,
# and the doctor says so.
#
# Nothing is sent from here. Where alerts go is read from server/.env by each
# run, and the one thing an update cannot know is whether a message arrives,
# so the owner is told how to send a test -- once, when it is first installed.
#
# And none of it can fail the update. A server with no watchdog is where
# every server was yesterday.
WATCHDOG_UNITS=/etc/systemd/system
WATCHDOG_SRC="$APP/deploy/systemd"
if [ -d "$WATCHDOG_UNITS" ] && [ -f "$WATCHDOG_SRC/phonesystem-watchdog.service" ] && [ -f "$WATCHDOG_SRC/phonesystem-watchdog.timer" ] \
   && [ -f "$APP/scripts/watchdog.mjs" ] && systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  # node, by the path the unit will run it by. Beside npm, when sudo's PATH
  # does not have it.
  WATCHDOG_NODE="$(command -v node || true)"
  if [ -z "$WATCHDOG_NODE" ] && [ -x "$(dirname "$NPM")/node" ]; then
    WATCHDOG_NODE="$(dirname "$NPM")/node"
  fi
  WATCHDOG_NEW=0
  WATCHDOG_CHANGED=0
  WATCHDOG_OK=1
  [ -f "$WATCHDOG_UNITS/phonesystem-watchdog.timer" ] || WATCHDOG_NEW=1
  # Both paths go into a unit file through sed, so they have to be paths and
  # nothing sed or systemd would read as more than that.
  if [ -n "$WATCHDOG_NODE" ] && ! printf '%s\n%s\n' "$APP" "$WATCHDOG_NODE" | grep -Evq '^/[A-Za-z0-9_./-]+$'; then
    for WATCHDOG_UNIT in phonesystem-watchdog.service phonesystem-watchdog.timer; do
      WATCHDOG_TMP="$(mktemp)"
      sed -e "s|/opt/phonesystem/app|$APP|g" -e "s|/usr/bin/node|$WATCHDOG_NODE|g" "$WATCHDOG_SRC/$WATCHDOG_UNIT" > "$WATCHDOG_TMP" || WATCHDOG_OK=0
      if [ "$WATCHDOG_OK" -eq 1 ] && ! cmp -s "$WATCHDOG_TMP" "$WATCHDOG_UNITS/$WATCHDOG_UNIT"; then
        if install -m 0644 -o root -g root "$WATCHDOG_TMP" "$WATCHDOG_UNITS/$WATCHDOG_UNIT" 2>/dev/null; then
          WATCHDOG_CHANGED=1
        else
          WATCHDOG_OK=0
        fi
      fi
      rm -f "$WATCHDOG_TMP"
    done
  else
    WATCHDOG_OK=0
  fi
  if [ "$WATCHDOG_OK" -eq 1 ] && [ "$WATCHDOG_CHANGED" -eq 1 ]; then
    command -v restorecon >/dev/null 2>&1 \
      && restorecon -F "$WATCHDOG_UNITS/phonesystem-watchdog.service" "$WATCHDOG_UNITS/phonesystem-watchdog.timer" 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if [ "$WATCHDOG_OK" -eq 0 ]; then
    say "The watchdog's timer could NOT be installed, so nothing will tell you when the service breaks."
    say "  $APP/deploy/systemd/phonesystem-watchdog.service says how to install it by hand."
    say ""
  elif [ "$WATCHDOG_NEW" -eq 1 ]; then
    if systemctl enable --now phonesystem-watchdog.timer >/dev/null 2>&1; then
      say "Installed a watchdog (phonesystem-watchdog.timer). Every five minutes it checks that the portal,"
      say "Asterisk, the carrier trunk, the phones, the disk, the certificates, the sync and the backups are"
      say "working, and emails you when one is not. It emails ALERT_EMAIL from server/.env, or the address the"
      say "portal sends from when that is not set. Send yourself a test now, to see that it arrives:"
      say "  sudo node $APP/scripts/watchdog.mjs --test-alert"
      say "It cannot tell you when this whole server is gone. What can, and every setting, is in"
      say "  $APP/docs/deploy-centos10.md  (\"Being told when it breaks\")"
    else
      say "Installed the watchdog's units, but the timer did not start. Nothing will tell you when the service breaks until it does:"
      say "  sudo systemctl enable --now phonesystem-watchdog.timer"
    fi
    say ""
  fi
fi

# ---- a backup every night
#
# Nothing used to take a copy of the database: losing this one server lost
# every customer's configuration, voicemail and billing history. So the timer
# that runs scripts/backup.mjs each night is put in place here, where it
# cannot be a step somebody skipped (docs/backup-restore.md has what it
# keeps and how to get it back).
#
# The units are the repository's, with where this checkout and node really
# are written into them, and are put back whenever they differ -- a setting
# of your own belongs in a drop-in (systemctl edit phonesystem-backup), which
# this never touches. The timer is switched on once, when it is first
# installed. Switched off since, it stays off: that is somebody's decision,
# and the doctor says so.
#
# No backup is taken now. The first is the timer's, tonight: an update is not
# the moment to find out how long a first backup takes.
#
# And none of it can fail the update. A server with no backup timer is where
# every server was yesterday; an update that stopped here would leave the
# switch without the configuration the next step pushes.
BACKUP_UNITS=/etc/systemd/system
BACKUP_SRC="$APP/deploy/systemd"
if [ -d "$BACKUP_UNITS" ] && [ -f "$BACKUP_SRC/phonesystem-backup.service" ] && [ -f "$BACKUP_SRC/phonesystem-backup.timer" ] \
   && [ -f "$APP/scripts/backup.mjs" ] && systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  # node, by the path the unit will run it by. Beside npm, when sudo's PATH
  # does not have it.
  BACKUP_NODE="$(command -v node || true)"
  if [ -z "$BACKUP_NODE" ] && [ -x "$(dirname "$NPM")/node" ]; then
    BACKUP_NODE="$(dirname "$NPM")/node"
  fi
  BACKUP_NEW=0
  BACKUP_CHANGED=0
  BACKUP_OK=1
  [ -f "$BACKUP_UNITS/phonesystem-backup.timer" ] || BACKUP_NEW=1
  # Both paths go into a unit file through sed, so they have to be paths and
  # nothing sed or systemd would read as more than that.
  if [ -n "$BACKUP_NODE" ] && ! printf '%s\n%s\n' "$APP" "$BACKUP_NODE" | grep -Evq '^/[A-Za-z0-9_./-]+$'; then
    for BACKUP_UNIT in phonesystem-backup.service phonesystem-backup.timer; do
      BACKUP_TMP="$(mktemp)"
      sed -e "s|/opt/phonesystem/app|$APP|g" -e "s|/usr/bin/node|$BACKUP_NODE|g" "$BACKUP_SRC/$BACKUP_UNIT" > "$BACKUP_TMP" || BACKUP_OK=0
      if [ "$BACKUP_OK" -eq 1 ] && ! cmp -s "$BACKUP_TMP" "$BACKUP_UNITS/$BACKUP_UNIT"; then
        if install -m 0644 -o root -g root "$BACKUP_TMP" "$BACKUP_UNITS/$BACKUP_UNIT" 2>/dev/null; then
          BACKUP_CHANGED=1
        else
          BACKUP_OK=0
        fi
      fi
      rm -f "$BACKUP_TMP"
    done
  else
    BACKUP_OK=0
  fi
  if [ "$BACKUP_OK" -eq 1 ] && [ "$BACKUP_CHANGED" -eq 1 ]; then
    command -v restorecon >/dev/null 2>&1 \
      && restorecon -F "$BACKUP_UNITS/phonesystem-backup.service" "$BACKUP_UNITS/phonesystem-backup.timer" 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if [ "$BACKUP_OK" -eq 0 ]; then
    say "The nightly backup timer could NOT be installed, so nothing is backing this server up."
    say "  $APP/deploy/systemd/phonesystem-backup.service says how to install it by hand."
    say ""
  elif [ "$BACKUP_NEW" -eq 1 ]; then
    if systemctl enable --now phonesystem-backup.timer >/dev/null 2>&1; then
      say "Installed a nightly backup (phonesystem-backup.timer). The first one is taken tonight; to take one now:"
      say "  sudo systemctl start phonesystem-backup"
      say "It keeps its copies on this server until you name somewhere else for them, and does not copy"
      say "recordings or voicemail until you say where to. Both, and how to restore, are in:"
      say "  $APP/docs/backup-restore.md"
    else
      say "Installed the nightly backup's units, but the timer did not start. Nothing is backing this server up until it does:"
      say "  sudo systemctl enable --now phonesystem-backup.timer"
    fi
    say ""
  fi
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
