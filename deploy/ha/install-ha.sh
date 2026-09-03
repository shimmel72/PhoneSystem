#!/usr/bin/env bash
#
# Sets up Litestream and keepalived on a phone-system node.
#
#   sudo ./deploy/ha/install-ha.sh --check          look, change nothing
#   sudo ./deploy/ha/install-ha.sh --litestream     replication only
#   sudo ./deploy/ha/install-ha.sh --all            both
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
DB_PATH="${DB_PATH:-}"
if [ -z "$DB_PATH" ] && [ -f "$REPO/server/.env" ]; then
  DB_PATH="$(grep -E '^\s*DB_PATH\s*=' "$REPO/server/.env" | tail -1 | cut -d= -f2- | tr -d ' "'"'"'' || true)"
fi
DB_PATH="${DB_PATH:-$REPO/server/data/app.db}"
case "$DB_PATH" in /*) ;; *) DB_PATH="$REPO/server/$DB_PATH" ;; esac

if [ -f "$DB_PATH" ]; then
  ok "database: $DB_PATH"
  # Litestream replicates the WAL. Without WAL journalling there is nothing to
  # stream and it will not work -- so this is checked rather than hoped for.
  mode="$(sqlite3 "$DB_PATH" 'PRAGMA journal_mode;' 2>/dev/null || echo unknown)"
  if [ "$mode" = "wal" ]; then
    ok "journal_mode is wal, which litestream requires"
  else
    bad "journal_mode is '$mode' -- litestream needs wal and will replicate nothing"
    say "      The portal sets WAL at server/src/db/index.js. If this says otherwise,"
    say "      something else opened the database and changed it."
  fi
else
  bad "no database at $DB_PATH -- set DB_PATH or check server/.env"
fi

# ------------------------------------------------------------- litestream
setup_litestream() {
  if ! command -v litestream >/dev/null 2>&1; then
    say "installing litestream $LITESTREAM_VERSION"
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/ls.tar.gz" \
      "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-amd64.tar.gz"
    tar xzf "$tmp/ls.tar.gz" -C "$tmp"
    install -m 0755 "$tmp/litestream" /usr/local/bin/litestream
    rm -rf "$tmp"
  fi
  ok "litestream $(litestream version)"

  if [ ! -f /etc/litestream.yml ]; then
    sed "s#/opt/phonesystem/server/data/app.db#${DB_PATH}#" \
      "$REPO/deploy/ha/litestream.yml" > /etc/litestream.yml
    chmod 0600 /etc/litestream.yml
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

  systemctl enable --now litestream >/dev/null 2>&1 || true
  sleep 2
  if systemctl is-active --quiet litestream; then
    ok "litestream is running"
    say "      confirm it is really replicating:  litestream snapshots $DB_PATH"
  else
    bad "litestream did not stay running -- journalctl -u litestream"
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

case "$MODE" in
  --check)      say "check only -- nothing will be installed or changed" ;;
  --litestream) setup_litestream ;;
  --keepalived) setup_keepalived ;;
  --all)        setup_litestream; setup_keepalived ;;
  *)            bad "unknown option $MODE (--check, --litestream, --keepalived, --all)" ;;
esac

printf '\n'
if [ "$fail" -gt 0 ]; then
  say "$fail thing(s) need fixing before this node can fail over."
  printf '\n'
  exit 1
fi
say "Next:  node scripts/ha-check.mjs"
printf '\n'
