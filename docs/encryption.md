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

**Phones that already exist keep the transport they were issued.** To move
one, open it in the portal (Devices → the phone → Transport → TLS), save, and
reboot the phone so it fetches its new settings. Do one phone first and check
it registers (the device shows as online) before doing the rest.

`SRTP_REQUIRED=false` in `server/.env` makes SRTP optional instead of
required, for a phone that cannot do it.

## 2. Stored passwords and PINs: the encryption key

SIP passwords, voicemail PINs, trunk passwords and carrier PINs cannot be
hashed (the switch has to present them), so they are encrypted in the database
with AES-256-GCM. So are the transcripts of voicemail and of recordings, on
every account ([recording-transcripts.md](recording-transcripts.md)), and what
people write in [team chat](team-chat.md) and the names of the files they send, though
not the names and topics of its groups and channels.
The key is either:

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
