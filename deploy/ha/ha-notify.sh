#!/bin/sh
# What keepalived runs each time the shared address comes to this server or
# leaves it:  ha-notify.sh INSTANCE <name> <MASTER|BACKUP|FAULT|STOP> <priority>
#
# It passes the word on and returns at once. Whether this server may take
# over is not decided here, nor by keepalived: two servers that cannot see
# each other both believe the address is theirs. See scripts/lib/ha.mjs.
#
# On a server that is not one of a pair it does nothing.
[ -f "${PHONESYSTEM_HA_CONFIG:-/etc/phonesystem/ha.json}" ] || exit 0
exec /usr/bin/node /opt/phonesystem/app/scripts/ha.mjs vrrp "$3"
