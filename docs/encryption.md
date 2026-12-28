# Encryption: calls, stored passwords and media

What is encrypted, what decides it, and what to type to change it.

## 1. Calls between desk phones and the switch: TLS and SRTP

**New phones get encrypted calls by default once the switch can serve
them.** When Asterisk has a TLS transport (a `[transport-tls]` section in its
pjsip configuration, see [deploy-centos10.md §7.9](deploy-centos10.md#79-before-live-traffic-sip-exposure)),
every new device is issued SIP over TLS on port 5061, and the switch offers
SRTP (encrypted audio) to it and, by default, insists on it. The provisioning
files the portal generates turn SRTP on to match, on every make it has a
template for. Until a TLS transport exists, new devices are issued plain UDP, because
a phone pointed at a port nothing listens on cannot register at all and says
nothing about why.

Nothing needs setting for this. `SIP_DEFAULT_TRANSPORT` in `server/.env`
overrides it only when you have a reason: `transport-udp` there gives every new
phone an unencrypted line whatever the switch can do. **Servers set up before
January 2027 probably have that line**, and `SRTP_REQUIRED=false`, because the
example settings file had both switched on. Nothing changes them for you;
`sudo node scripts/asterisk-doctor.mjs` says when either is set, and what
taking it out does.

**Phones that already exist keep the transport they were issued.** Nothing
moves them by itself. There are two ways to do it.

### From the portal, for Yealink phones

**Phone provisioning → Encrypted connections** lists the account's phones that
connect without encryption. Choose some, press *Move*, and the portal does the
rest, one step at a time:

1. The switch is set to take the phone's calls either way: over the old
   connection or the new one, encrypted or not. The phone is not told anything
   until the switch itself says it has this.
2. The phone gets a settings file with both connections in it, the encrypted
   one first and its old one second, and is told to restart. If the first does
   not answer, the phone goes to the second by itself.
3. Once it is signed in on the encrypted one, **make a call from it**, to its
   voicemail for example. The switch listens for whether that call was
   encrypted. Only then is the phone counted as moved.

**A phone moved this way keeps its old connection in reserve, for good.** If the
encrypted one is closed to it on any later day (a new firewall, the phone carried
to another office), it is on its old one by itself and 911 goes out. For the
same reason the switch goes on taking its calls either way, and does not insist on
encryption as it does for a phone that was new here: a call it makes from its
old connection is not encrypted, and the list says so. Where a phone must
never make a call that is not encrypted, put it back and move it by hand,
below, knowing that it is silent, 911 included, whenever that one connection
is closed to it.

A phone cannot make a call for the minute or two it takes to restart, 911
included. At every other moment 911 goes out from it, whichever connection it
is on. A call *to* it can miss it between the phone changing over and the
switch being told, usually a few seconds and at most about twenty.

- One phone of each model on the account goes first, all the way through its
  call. After that at most five phones on the whole server restart at a time.
- A phone on a call is left alone until it has hung up. After a 911 call from
  an account, its phones are left alone for an hour.
- A phone that is not on the encrypted connection for ten minutes, after it was
  told or on any later day, is put back to its old setting and listed with the
  reason, and the account's phones still waiting are not started. Start it again
  when the reason has gone. Usually a firewall blocks port 5061, or the phone's
  firmware does not know the certificate's authority.
- Changing the phone's template keeps all of this. If the new one, or an edit of
  the one it has, cannot hold two connections (it has a second line, an outbound
  proxy or a second server of its own), the phone is put back by itself, the
  list says why, and whoever saved the edit is told how many phones it was.
- Another handset in its place, with another MAC address, is a new phone: it
  gets the encrypted connection and nothing in reserve.
- A phone that has gone quiet is marked in red. Go and look at it: switched on
  again it uses its old connection.
- *Put back* undoes it, for a phone on its way or one that was moved. *Start no
  more* takes the ones not yet told off the list. Stopping the portal or the
  switch in the middle loses nothing: it goes on from where each phone was.

It needs the switch's encrypted port to answer with a certificate a phone would
accept: from a public authority, for the name in `SIP_REGISTRAR_HOST`, with a
week or more left. The card says what is wrong if not, and
`sudo node scripts/asterisk-doctor.mjs` says how to mend it.

Listed and left alone, each with its reason: **every make but Yealink**, and the
Yealink T7 and T8 desk phones, because it is not certain they go back to their
old connection by themselves; firmware older than version 81; a phone that is
switched off, has not fetched its settings here in two days, or that this portal
does not set up; and a template of your own that already has a second server, an
outbound proxy or a second line in it.

### By hand, for any phone

Open it in the portal (Devices → the phone → Transport → TLS) and save. The
phone is told to restart and fetch its new settings. **Do this standing beside
it**: it has no second connection to go to, and until it is back on the new one
it cannot call, 911 included. Check that the device shows as online and make a
933 test call before doing the next.

`SRTP_REQUIRED=false` in `server/.env` makes SRTP optional instead of
required, for a phone that cannot do it.

## 2. Stored passwords and PINs: the encryption key

SIP passwords, voicemail PINs, trunk passwords and carrier PINs cannot be
hashed (the switch has to present them), so they are encrypted in the database
with AES-256-GCM. So are the transcripts of voicemail and of recordings, on
every account ([recording-transcripts.md](recording-transcripts.md)). The key
is either:

- `data/secret.key`, beside the database (made automatically on first start), or
- `SECRET_KEY` in `server/.env`, which wins when set.

### Moving the key off the data volume

With the key beside the database, anyone who takes a copy of the data
directory takes both halves. To keep the key in `server/.env` instead (a
different directory, and a separate bundle in the nightly backup), rotate it
with `--to-env` — that makes a new key, re-encrypts everything under it, writes
it into `server/.env` as `SECRET_KEY` and deletes `secret.key`:

```bash
cd /opt/phonesystem/app
sudo systemctl stop phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer
sudo node scripts/rotate-key.mjs --yes --to-env
sudo systemctl start phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer
sudo node scripts/asterisk-doctor.mjs
sudo node scripts/backup.mjs
```

Then copy the new key bundle off the server, as you did after the first backup
([backup-restore.md](backup-restore.md)).

### Rotating the key

Do this when the old key may have been seen: a copy of the data directory left
somewhere, a laptop lost, someone with root access leaving. Same commands as
above, without `--to-env` if you want the key to stay in `secret.key`:

```bash
sudo systemctl stop phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer
sudo node scripts/rotate-key.mjs            # checks, and says what it will do
sudo node scripts/rotate-key.mjs --yes      # does it
sudo systemctl start phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer
```

What it does, in order: refuses if the portal or the sync is still running;
takes a backup with `scripts/backup.mjs` (whose key bundle keeps the old key —
the way back); makes the new key; re-encrypts every encrypted value in the
database and every sealed recording, voicemail and fax; puts the new key in
place; and checks a stored password opens with it. Phones stay registered the
whole time; nothing new can be saved in the portal until it is started again.

**If it is interrupted** (power cut, full disk, Ctrl-C), run the same command
again: it finishes from where it stopped. A value it cannot open with either
key is left exactly as it was and listed.

Before it changes anything it checks that the key in use really opens the
stored passwords and the sealed files. If it does not (the wrong `secret.key`,
or a `SECRET_KEY` line the portal reads differently), it stops and changes
nothing. If a few values open with no key at all (damaged before now), it lists
them and stops; `--accept-unreadable` goes ahead and leaves them as they are.
Only one rotation can run at a time.

**To go back**, take the old key out of the key bundle of the backup the
rotation took first ([backup-restore.md](backup-restore.md) says where it is),
put it in a file only root can read, and move everything back onto it:

```bash
sudo systemctl stop phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer
sudo node scripts/rotate-key.mjs --yes --use-key /root/old-secret.key
sudo systemctl start phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer
sudo rm /root/old-secret.key
```

Do not restore the whole backup to undo a rotation: it puts the old key and
the old database back, but recordings, voicemail and faxes on disk stay on the
new key unless `BACKUP_MEDIA_DIR` was set.

The script never prints a key.

## 3. Recordings, voicemail and faxes on disk

`MEDIA_ENCRYPTION` in `server/.env` decides which accounts' media files are
encrypted on disk (with the same key):

| Value | Who |
|---|---|
| `phi` (default) | accounts marked as carrying health information |
| `all` | every account |
| `off` | nobody |

To encrypt everybody's:

```bash
echo 'MEDIA_ENCRYPTION=all' | sudo tee -a /opt/phonesystem/app/server/.env
sudo systemctl restart phonesystem
```

New files are sealed as they arrive; files already on disk are sealed by the
portal's background sweep, a batch at a time, so a large archive takes a while.
The Data protection page shows the progress. Playback is unchanged for people
using the portal.

What this does not do: a file is written by Asterisk in the clear and sealed
seconds later, so full-disk encryption underneath is still what protects that
moment (see [hipaa.md §6a](hipaa.md)).
