# Conference rooms

A conference room is a number people dial to talk together. Find it under
**Phone system → Conference rooms**. Account administrators (and your staff,
inside the account) make and change rooms; everybody on the account can see
them, but only administrators see the PINs.

## Making a room

Press **New room** and fill in:

- **Number people dial**: 2 to 8 digits, not already used by a line, group,
  queue, menu or anything else on the account. 911, 933, 988 and 711 are
  refused.
- **PIN**: 4 to 10 digits that everybody types to get in. Leave it empty for a
  room anybody who dials the number can join.
- **Host PIN** (optional): a different PIN for the person running the call.
  With **Hold everybody on music until a host joins** on, guests wait on music
  until somebody joins with the host PIN. In a room with a host PIN but no
  guest PIN, guests just press # when asked for the PIN.
- **Most people at once**: 2 to 100.
- **Tell each person how many are already there**: on by default.

Callers get three tries at the PIN.

## Letting outside callers dial in

Open the room with **Edit**, choose a spare phone number under **Let people
dial in on**, and press **Ring this room**. You can also point a menu option
(or a menu's timeout and wrong-key choice) at a room under **Call routing**,
where "Conference room" is now one of the choices. Queue overflow and
after-hours routing cannot point at a room yet.

A room that a phone number rings cannot be removed until the number is
pointed somewhere else.

## On the switch

Nothing changes for an account with no rooms. A room's PINs are stored
encrypted in the portal. They have to be written into the switch's dialplan
to be checked, so they are readable there and in the switch's verbose log:
use a room PIN for a meeting, not as a password for anything else.

If a PIN cannot be read (for example after the encryption key was changed
without moving the data), the room closes rather than opening: callers hear
"not in service" and the Conference rooms page says to set the PINs again.

Deleting a room that a menu option still points at leaves that option saying
"not in service"; point it elsewhere first.

Not done yet: recording a conference, a list of who is in a room right now,
and muting or removing people from the portal.
