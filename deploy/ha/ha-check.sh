#!/bin/sh
# What keepalived asks before deciding this node deserves the floating IP.
#
# Exit 0 to keep it, non-zero to give it up.
#
# Checks the two things that have to be true for a call to work here, and
# nothing else. A check that tests more than that gives the address away
# during a hiccup in something that was never on the call path.
set -e

# One of a pair is asked according to which one it is. A standby has no
# portal until it takes over, so asked for one it could never be healthy --
# and the address would stay on a server that was failing.
portal=yes
if [ -f "${PHONESYSTEM_HA_CONFIG:-/etc/phonesystem/ha.json}" ]; then
  run="${PHONESYSTEM_HA_RUN_DIR:-/run/phonesystem-ha}"
  now="$(date +%s)"
  read -r role since 2> /dev/null < "$run/role" || role=standby
  read -r until 2> /dev/null < "$run/paused" || until=0
  case "$role" in
    # The other server is still there. Let it have the address back; and ask
    # again in a minute, in case it was dying.
    refused)
      since="${since%???}" # it is in thousandths of a second
      if [ "$((now - ${since:-0}))" -lt 60 ]; then exit 1; fi
      portal=no
      ;;
    # The portal was stopped here because the shared directory is gone.
    # Calls go on through Asterisk, and there may be nowhere better for them.
    standby | promoting | storage) portal=no ;;
  esac
  # Somebody is working on this server (ha.mjs pause).
  if [ "${until:-0}" -gt "$now" ]; then portal=no; fi
fi

# 1. The portal answers. Not "the port is open" -- a Node process wedged on a
#    stalled disk holds its listener open and answers nothing.
if [ "$portal" = yes ]; then
  curl -fsS --max-time 2 http://127.0.0.1:4000/api/health > /dev/null
fi

# 2. Asterisk answers its own control socket. `systemctl is-active` reports a
#    process that is running, which is not the same as one that is working.
asterisk -rx 'core show version' > /dev/null 2>&1

exit 0
