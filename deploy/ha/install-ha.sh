#!/usr/bin/env bash
#
# Sets up Litestream and keepalived on a phone-system node.
#
#   sudo ./deploy/ha/install-ha.sh --check          look, change nothing
#   sudo ./deploy/ha/install-ha.sh --litestream     replication only
#   sudo ./deploy/ha/install-ha.sh --keepalived     the floating address only
#   sudo ./deploy/ha/install-ha.sh --all            both
#
# and, once two servers have both and one shared directory mounted:
#
#   sudo ./deploy/ha/install-ha.sh --failover --active  --shared /mnt/shared
#   sudo ./deploy/ha/install-ha.sh --failover --standby --shared /mnt/shared
#
# on the server that is serving now, and then on the other. On the one that
# will stand by, replication is set up and not started:
#
#   sudo ./deploy/ha/install-ha.sh --litestream --standby
#
# Run this on the machine that actually runs the phone system. It refuses in a
# container, because the two things it installs are meaningless there: VRRP
# needs a real L2 segment and a real interface, and replicating a container's
# throwaway database achieves nothing but a bill.
#
# ---------------------------------------------------------------------------
# What this deliberately does NOT do
# ---------------------------------------------------------------------------
#
# It installs and validates keepalived. It does not start it.
#
# Starting keepalived claims a virtual IP on your network, and that is not a
# configuration change -- it is a network change, on a live phone system. It
# also achieves nothing on its own: the VIP only matters once phones and
# Telnyx are pointed at it, which is a deliberate migration with a maintenance
# window, not something a setup script should do behind your back at 4pm.
#
# So this gets everything ready and prints the one command that commits.
set -euo pipefail

MODE="${1:---check}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LITESTREAM_VERSION="0.3.13"
fail=0

say()  { printf '  %s\n' "$*"; }
ok()   { printf '  [  ok  ] %s\n' "$*"; }
warn() { printf '  [ warn ] %s\n' "$*"; }
bad()  { printf '  [ FAIL ] %s\n' "$*"; fail=$((fail+1)); }

printf '\n  Phone system HA setup (%s)\n\n' "$MODE"

# --------------------------------------------------------------- where am I
#
# Detection order matters, and the first version of this got it wrong -- it
# checked /.dockerenv and /proc/1/cgroup, and ran happily inside a Docker
# container that has neither: no /.dockerenv file, and a cgroup line reading
# "name=systemd:/" with nothing in it about docker. It then installed both
# packages into a sandbox. systemd-detect-virt is the authoritative answer and
# is asked first; the rest are fallbacks for hosts without systemd.
in_container() {
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    systemd-detect-virt --container --quiet && return 0
  fi
  [ -f /.dockerenv ] && return 0
  [ -f /run/.containerenv ] && return 0
  grep -qa 'docker\|lxc\|containerd\|kubepods' /proc/1/cgroup 2>/dev/null && return 0
  # No systemd as PID 1 on a machine that is supposed to run systemd services
  # is itself the answer: nothing below can be installed as a unit anyway.
  [ ! -d /run/systemd/system ] && return 0
  return 1
}

if in_container; then
  bad "This is a container. Run it on the machine that runs Asterisk."
  say "      VRRP needs a real interface and a real network segment; replicating"
  say "      a container's database achieves nothing. Nothing was changed."
  printf '\n'
  exit 1
fi
ok "not a container"

if [ "$(id -u)" -ne 0 ] && [ "$MODE" != "--check" ]; then
  bad "needs root to install packages and write /etc. Re-run with sudo."
  exit 1
fi

# ------------------------------------------------------------- the database
#
# Asked of the app, so that this and the server cannot disagree about it.
NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then
  bad "node is not on root's PATH, and the portal's own rule for finding its database needs it"
  exit 1
fi
if ! DB_PATH="$("$NODE" "$REPO/scripts/ha.mjs" db-path)"; then
  bad "could not work out where the database is (above)"
  exit 1
fi

STANDBY=""
if [ "${2:-}" = "--standby" ] || { [ -f /etc/phonesystem/ha.json ] && ! "$NODE" "$REPO/scripts/ha.mjs" may-run >/dev/null 2>&1; }; then
  STANDBY=yes
fi
if [ -n "$STANDBY" ]; then
  # A standby has no database until it takes over.
  ok "the database will be at $DB_PATH"
elif [ -f "$DB_PATH" ]; then
  ok "database: $DB_PATH"
  # Litestream replicates the WAL. Without WAL journalling there is nothing to
  # stream and it will not work -- so this is checked rather than hoped for.
  mode="$("$NODE" "$REPO/scripts/ha.mjs" journal-mode 2>/dev/null || echo unknown)"
  if [ "$mode" = "wal" ]; then
    ok "journal_mode is wal, which litestream requires"
  else
    bad "journal_mode is '$mode' -- litestream needs wal and will replicate nothing"
    say "      The portal sets WAL when it opens the database. 'unknown' means it could"
    say "      not be read; anything else means another program changed it."
  fi
else
  bad "no database at $DB_PATH -- set DB_PATH or check server/.env"
fi

# ------------------------------------------------------------------ units
#
# A unit or a hook, with the two paths in it replaced by where this checkout
# and node really are. Both go through sed, so they have to be plain paths.
if printf '%s\n%s\n' "$REPO" "$NODE" | grep -Evq '^/[A-Za-z0-9_./-]+$'; then
  bad "this checkout or node is at a path with unusual characters in it ($REPO, $NODE)"
  exit 1
fi
place() { # <file in deploy/ha> <where to> <mode>
  local tmp
  tmp="$(mktemp)"
  sed -e "s|/opt/phonesystem/app|$REPO|g" -e "s|/usr/bin/node|$NODE|g" \
      -e "s|/usr/local/bin/litestream|$(command -v litestream || echo /usr/local/bin/litestream)|g" "$REPO/deploy/ha/$1" > "$tmp"
  install -D -m "$3" -o root -g root "$tmp" "$2"
  rm -f "$tmp"
  if command -v restorecon >/dev/null 2>&1; then restorecon -F "$2" 2>/dev/null || true; fi
}
in_bucket() { # whether there is a copy of the database there
  ( set -a
    # shellcheck disable=SC1091
    [ ! -f /etc/default/litestream ] || . /etc/default/litestream
    timeout 20 litestream snapshots -config /etc/litestream.yml "$DB_PATH" ) 2>/dev/null | tail -n +2 | grep -q .
}
why() { journalctl -u "$1" -n 5 --no-pager -o cat 2>/dev/null | sed 's/^/             /' || true; }

# ------------------------------------------------------------- litestream
#
# The program is checked against the published archive's own digest, taken
# when this version was tested, because it is about to be run as root.
setup_litestream() {
  if ! command -v litestream >/dev/null 2>&1; then
    say "installing litestream $LITESTREAM_VERSION"
    case "$(uname -m)" in
      x86_64)  arch=amd64; sum=eb75a3de5cab03875cdae9f5f539e6aedadd66607003d9b1e7a9077948818ba0 ;;
      aarch64) arch=arm64; sum=9585f5a508516bd66af2b2376bab4de256a5ef8e2b73ec760559e679628f2d59 ;;
      *) bad "no litestream build for $(uname -m) -- install it by hand, then run this again"; return ;;
    esac
    tmp="$(mktemp -d)"
    if ! curl -fsSL -o "$tmp/ls.tar.gz" \
      "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-${arch}.tar.gz"; then
      bad "litestream could not be downloaded from github.com"
      rm -rf "$tmp"
      return
    fi
    if ! printf '%s  %s\n' "$sum" "$tmp/ls.tar.gz" | sha256sum -c --quiet - >/dev/null 2>&1; then
      bad "the litestream download is not the file it should be -- not installed"
      rm -rf "$tmp"
      return
    fi
    tar xzf "$tmp/ls.tar.gz" -C "$tmp"
    install -m 0755 "$tmp/litestream" /usr/local/bin/litestream
    rm -rf "$tmp"
  fi
  ok "litestream $(litestream version)"

  if [ ! -f /etc/litestream.yml ]; then
    ( umask 077; sed "s#/opt/phonesystem/data/phonesystem.db#${DB_PATH}#" \
      "$REPO/deploy/ha/litestream.yml" > /etc/litestream.yml )
    warn "wrote /etc/litestream.yml -- it still has a placeholder bucket"
  fi

  if grep -q 'YOUR-BUCKET' /etc/litestream.yml; then
    bad "/etc/litestream.yml still says YOUR-BUCKET -- this replicates nowhere"
    say "      Edit it, then re-run. Put the credentials in the environment,"
    say "      never in the file: LITESTREAM_ACCESS_KEY_ID / _SECRET_ACCESS_KEY"
    say "      in /etc/default/litestream, mode 0600."
    return
  fi
  if ! grep -qF "$DB_PATH" /etc/litestream.yml; then
    # The failure that looks like success: replication running beautifully,
    # against a file nothing writes to.
    bad "/etc/litestream.yml does not mention $DB_PATH -- wrong database"
    return
  fi
  ok "/etc/litestream.yml points at the live database"

  # The archive holds the program and nothing that runs it. A unit from the
  # litestream package, or one somebody has written, is left as it is.
  if ! systemctl cat litestream.service >/dev/null 2>&1; then
    place litestream.service /etc/systemd/system/litestream.service 0644
    systemctl daemon-reload || true
    ok "installed litestream.service"
  fi

  if [ -n "$STANDBY" ]; then
    ok "this is the standby: litestream starts when it takes over, and not before"
    return
  fi
  if [ ! -f "$DB_PATH" ]; then
    bad "there is no database here to replicate, so litestream was not started"
    return
  fi
  # Two servers copying into one bucket path is two databases taking turns to
  # be "the latest". One that has never copied from here, and finds a copy
  # there already, is most likely the standby.
  if [ ! -d "$(dirname "$DB_PATH")/.$(basename "$DB_PATH")-litestream" ] && in_bucket; then
    bad "the bucket already holds a copy that this server did not make, so litestream was not started"
    say "      If this is the standby:  sudo $0 --litestream --standby"
    say "      If it is not, give this server a path of its own in /etc/litestream.yml."
    return
  fi

  if ! said="$(systemctl enable --now litestream 2>&1)"; then
    bad "litestream did not start, so NOTHING is being replicated:"
    say "             $(printf '%s' "$said" | tail -1)"
    why litestream
    return
  fi
  # Started is not running, and running is not copying. A wrong bucket or key
  # leaves the service up, trying again for ever.
  copied=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 2
    systemctl is-active --quiet litestream || break
    if in_bucket; then
      copied=yes
      break
    fi
  done
  if ! systemctl is-active --quiet litestream; then
    bad "litestream started and did not stay running, so NOTHING is being replicated:"
    why litestream
  elif [ -z "$copied" ]; then
    bad "litestream is running and has copied nothing yet. It is most likely the bucket or the credentials:"
    why litestream
  else
    ok "litestream is running, and the bucket holds a copy of the database"
  fi
}

# -------------------------------------------------------------- keepalived
setup_keepalived() {
  if ! command -v keepalived >/dev/null 2>&1; then
    say "installing keepalived"
    if command -v dnf >/dev/null 2>&1; then dnf install -y keepalived >/dev/null
    elif command -v apt-get >/dev/null 2>&1; then apt-get install -y keepalived >/dev/null
    else bad "no dnf or apt-get -- install keepalived by hand"; return; fi
  fi
  ok "keepalived installed"

  install -m 0755 "$REPO/deploy/ha/ha-check.sh" /usr/local/bin/ha-check.sh
  ok "health check at /usr/local/bin/ha-check.sh"
  place ha-notify.sh /usr/local/sbin/phonesystem-ha-notify 0755
  ok "notify hook at /usr/local/sbin/phonesystem-ha-notify"

  if [ ! -f /etc/keepalived/keepalived.conf ]; then
    mkdir -p /etc/keepalived
    cp "$REPO/deploy/ha/keepalived.conf" /etc/keepalived/keepalived.conf
    chmod 0600 /etc/keepalived/keepalived.conf
    warn "wrote /etc/keepalived/keepalived.conf -- it needs editing"
  fi

  if grep -q 'CHANGE-ME' /etc/keepalived/keepalived.conf; then
    bad "auth_pass is still CHANGE-ME"
    say "      Anything on the segment can advertise a higher priority and take"
    say "      the address. Set a real one on BOTH nodes, identical."
  fi
  if grep -q '203.0.113.10' /etc/keepalived/keepalived.conf; then
    bad "the virtual IP is still the documentation address 203.0.113.10"
  fi
  if ! grep -q 'track_script' /etc/keepalived/keepalived.conf; then
    bad "no track_script -- the VIP would move only when the host dies"
  fi

  if ! grep -Eq '^[[:space:]]*notify[[:space:]].*phonesystem-ha-notify' /etc/keepalived/keepalived.conf; then
    warn "/etc/keepalived/keepalived.conf does not run the notify hook"
    say "      The address would move and the portal would not. Compare it with"
    say "      deploy/ha/keepalived.conf: the notify, nopreempt and weight lines."
  fi

  # Validated but not started. See the header.
  if keepalived --config-test -f /etc/keepalived/keepalived.conf 2>/dev/null; then
    ok "keepalived config parses"
  else
    warn "keepalived --config-test not available on this build; not verified"
  fi

  if systemctl is-active --quiet keepalived; then
    ok "keepalived is already running"
  else
    warn "keepalived is installed and NOT started, deliberately"
    say "      Starting it claims a virtual IP on your network. That is a network"
    say "      change on a live phone system, and it does nothing until phones and"
    say "      Telnyx point at the VIP -- which is a migration, not a side effect."
    say ""
    say "      When you have a window:   systemctl enable --now keepalived"
  fi
}

# ---------------------------------------------------------------- failover
#
# Makes this server one of a pair. Everything that could refuse is asked
# before anything is changed, and on the server that is serving, the portal
# is tied to the guard only once the guard is seen to be running.
setup_failover() {
  as="${1:-}"; shift || true
  case "$as" in --active|--standby) ;; *) bad "say which this is: --failover --active, or --failover --standby"; return ;; esac
  # What keeps a standby from serving is ExecCondition, and an older systemd
  # ignores a line it does not know.
  if [ "$(systemctl --version | sed -n '1s/^systemd \([0-9]*\).*/\1/p')" -lt 243 ]; then
    bad "failover needs systemd 243 or later, and this server has $(systemctl --version | head -1)"
    return
  fi
  if ! command -v litestream >/dev/null 2>&1 || [ ! -f /etc/litestream.yml ] || grep -q 'YOUR-BUCKET' /etc/litestream.yml; then
    bad "set up replication first, on both servers:  sudo $0 --litestream  (and --standby after it on the other)"
    return
  fi
  if [ "$as" = --active ] && ! systemctl is-active --quiet litestream; then
    bad "litestream is not running, so a standby would have nothing to take over with:  sudo $0 --litestream"
    return
  fi
  if ! grep -qF "$DB_PATH" /etc/litestream.yml; then
    bad "/etc/litestream.yml does not mention $DB_PATH -- wrong database"
    return
  fi
  if ! "$NODE" "$REPO/scripts/ha.mjs" join "$as" "$@"; then
    bad "not joined; nothing was changed"
    return
  fi
  place phonesystem-ha.service /etc/systemd/system/phonesystem-ha.service 0644
  place phonesystem-ha-promote.service /etc/systemd/system/phonesystem-ha-promote.service 0644
  systemctl daemon-reload || true
  systemctl enable --now phonesystem-ha >/dev/null 2>&1 || true
  # Three beats, and a margin.
  sleep 20
  if ! systemctl is-active --quiet phonesystem-ha ||
     { [ "$as" = --active ] && ! "$NODE" "$REPO/scripts/ha.mjs" may-run >/dev/null 2>&1; }; then
    bad "phonesystem-ha is not running, or did not confirm this as the active server, so this server was NOT made one of a pair:"
    why phonesystem-ha
    systemctl disable --now phonesystem-ha >/dev/null 2>&1 || true
    mv /etc/phonesystem/ha.json "/etc/phonesystem/ha.json.failed-$(date +%s)"
    say "      Check that the portal is as it was:  systemctl status phonesystem"
    return
  fi
  for unit in phonesystem litestream phonesystem-sync phonesystem-backup phonesystem-watchdog; do
    systemctl cat "$unit.service" >/dev/null 2>&1 || continue
    place phonesystem-ha.conf "/etc/systemd/system/$unit.service.d/phonesystem-ha.conf" 0644
  done
  for unit in phonesystem litestream; do
    place phonesystem-ha-portal.conf "/etc/systemd/system/$unit.service.d/phonesystem-ha-portal.conf" 0644
  done
  systemctl daemon-reload || true
  ok "this is the ${as#--} server of a pair:  node scripts/ha.mjs status"
  if [ "$as" = --standby ]; then
    say "      Its server/.env has to match the other's, SECRET_KEY above all, or"
    say "      it cannot open the database when it takes over. If the key is in"
    say "      secret.key beside the database there, copy that file here too."
  fi
}

case "$MODE" in
  --failover)   shift; setup_failover "$@" ;;
  --check)      say "check only -- nothing will be installed or changed" ;;
  --litestream) setup_litestream ;;
  --keepalived) setup_keepalived ;;
  --all)        setup_litestream; setup_keepalived ;;
  *)            bad "unknown option $MODE (--check, --litestream, --keepalived, --all, --failover)" ;;
esac

printf '\n'
if [ "$fail" -gt 0 ]; then
  say "$fail thing(s) need fixing before this node can fail over."
  printf '\n'
  exit 1
fi
say "Next:  node scripts/ha-check.mjs"
printf '\n'
