#!/bin/sh
# What keepalived asks before deciding this node deserves the floating IP.
#
# Exit 0 to keep it, non-zero to give it up.
#
# Checks the two things that have to be true for a call to work here, and
# nothing else. A check that tests more than that gives the address away
# during a hiccup in something that was never on the call path.
set -e

# 1. The portal answers. Not "the port is open" -- a Node process wedged on a
#    stalled disk holds its listener open and answers nothing.
curl -fsS --max-time 2 http://127.0.0.1:4000/api/health > /dev/null

# 2. Asterisk answers its own control socket. `systemctl is-active` reports a
#    process that is running, which is not the same as one that is working.
asterisk -rx 'core show version' > /dev/null 2>&1

exit 0
