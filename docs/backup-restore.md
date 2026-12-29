# Backups, and getting everything back

One server runs everything: the portal, the database, Asterisk. This document
is what stands between losing that server and losing every customer's
configuration, voicemail and billing history.

Read it once now. The day it is needed is not the day to read it for the
first time — and **rehearse the rebuild once before you take customers**
([below](#rehearse-it-once-before-you-take-customers)).

- [What happens every night](#what-happens-every-night)
- [What is backed up, and what is not](#what-is-backed-up-and-what-is-not)
- [The three things only you can do](#the-three-things-only-you-can-do)
- [How much can be lost, and how long a rebuild takes](#how-much-can-be-lost-and-how-long-a-rebuild-takes)
- [Check a backup every month](#check-a-backup-every-month)
- [Putting the database back on the same server](#putting-the-database-back-on-the-same-server)
- [Rebuilding on a blank server](#rebuilding-on-a-blank-server)
- [Rehearse it once before you take customers](#rehearse-it-once-before-you-take-customers)
- [When a backup says something went wrong](#when-a-backup-says-something-went-wrong)

---

## What happens every night

`sudo ./scripts/update.sh` installs a timer, `phonesystem-backup.timer`, the
first time it runs after this was added. There is nothing to set up. Some
time between 03:15 and 04:00 by the server's clock it runs
`scripts/backup.mjs`, which writes two files to two different places:

| | Where (default) | What is in it |
|---|---|---|
| **the data bundle** `phonesystem-data-<date>.tar.gz` | `/var/backups/phonesystem` | the database, the audit log, the switch's hand-installed configuration, this server's own settings |
| **the key bundle** `phonesystem-keys-<date>.tar.gz` | `/root/phonesystem-keys` | `data/secret.key`, `server/.env`, the files in `/etc/asterisk` with a password in them, the mobile apps' push keys |

Both are readable by root only.

**Why two.** Every SIP password, voicemail PIN and trunk password in the
database is encrypted, and the key is kept outside the database. A copy of the
database with the key beside it is all of those in clear for whoever gets the
copy. A copy of the database with the key *nowhere* is a database that can
never give a phone its password again, and recordings sealed for a medical
account that can never be played. So the key is backed up, and separately.

**How long they are kept.** The newest of each of the last **14 days** that
have one, then the newest of each of the **8 weeks** before those — about ten
weeks back. A second backup on the same day replaces the first. Older ones are
removed only after a new good one is in place; if backups stop working, the
old ones stay.

**A backup will not fill the disk.** Before writing, it measures. If the
backup would leave the disk with less than the larger of 2 GB and 5% free, it
writes nothing, removes nothing, and says so (`BACKUP_MIN_FREE_MB` changes the
floor).

To take one now, see what it said, and see when the next one is due:

```bash
sudo systemctl start phonesystem-backup
journalctl -u phonesystem-backup -n 40 --no-pager
systemctl list-timers phonesystem-backup.timer
```

The doctor has a **Backups** section, and fails when there has been no good
backup for two days:

```bash
sudo node /opt/phonesystem/app/scripts/asterisk-doctor.mjs
```

Each run also writes what it did to `/var/lib/phonesystem/backup-status.json`
— when, what it wrote, how large, what it left out and why, whether the copy
to a second place arrived. That file holds no passwords.

Every setting is optional and is listed, with its default, under **backups**
in `server/.env.example`. The backup reads `server/.env` each time it runs, so
a change takes effect that night with nothing to restart.

---

## What is backed up, and what is not

### In the data bundle

| What | Notes |
|---|---|
| **The database** | Every account, user, line, number, invoice, call record. Taken through SQLite itself while the portal runs — not a copy of the file, which with its write-ahead log beside it is not the whole database — and kept only after it passes SQLite's integrity check. |
| **The audit log** | `audit.log` beside the database (or `AUDIT_LOG_FILE`). |
| **`/etc/asterisk`** | Everything you installed by hand following the deploy guide: `pjsip.conf`, `extensions.conf`, `http.conf`, `cdr.conf`, `cdr_manager.conf`, `logger.conf`, `modules.conf`, `pjsip.d/00-transports.conf` and the rest. See the exceptions below. |
| **This server's own settings** | The nginx site (`/etc/nginx/nginx.conf`, `conf.d`), fail2ban's `jail.local`, `jail.d` and this system's filters, the systemd units for the portal and Asterisk and any overrides, log rotation, firewalld's zones, certbot's renewal settings and hooks, the sudoers grant. |
| **A list of certificates** | Which names had a Let's Encrypt certificate and when each ran out. The list, not the certificates. |

### In the key bundle

| What | Notes |
|---|---|
| **`data/secret.key`** | The encryption key, when the portal generated one. |
| **`server/.env`** | Every setting and credential the portal has — and the encryption key itself, when you set `SECRET_KEY` there. |
| **`/etc/asterisk/manager.conf`** | It holds the AMI password, the same one as `AMI_PASSWORD` in `server/.env`. |
| **`/etc/asterisk/pjsip-emergency.conf`** | The 911 trunk you installed from the deploy guide, with your carrier SIP password in it. |
| **Any other file in `/etc/asterisk` with a password in it** | Any line setting `password=`, `secret=` or `md5_cred=` — a trunk you typed into `pjsip.conf` yourself, for instance. The backup looks inside each file rather than going by its name, and lists each one it moved here. |
| **The mobile apps' push keys** | The Apple `.p8` file `APNS_KEY` names and the Google service-account file `FCM_SERVICE_ACCOUNT` names, when `server/.env` gives paths to them. Apple lets a `.p8` be downloaded only once, and without these the apps stop ringing while closed. |
| **A systemd unit that sets `SECRET_KEY`** | Only if you gave the portal its key on an `Environment=` line. |

### NOT backed up, and why

| What | Why | What to do |
|---|---|---|
| **Call recordings, voicemail and faxes** | They can be many times the size of everything else, and where that much data goes is your decision. | Set `BACKUP_MEDIA_DIR` — [below](#2-name-somewhere-for-recordings-voicemail-and-faxes). Until you do, **they are not backed up**, and the backup and the doctor say so every time. |
| **The files the sync writes** (`pjsip.d/tenant-*.conf`, `pjsip.d/trunks.conf`, `pjsip.d/portal-probe.conf`, `voicemail.conf`, and any `….tmp-<number>` it left half-written) | They hold every phone's password in clear. They are made from the database, and the sync writes them again within a minute of a restore. | Nothing. |
| **TLS certificates and their private keys** (`/etc/letsencrypt/live`, `/etc/asterisk/keys`) | A private key does not belong in a file that is copied to other machines. | certbot issues new ones on the new server; the rebuild steps say when. |
| **The application** | It is in git. | `git clone`, as in the deploy guide. |
| **Asterisk itself** | It is built from source. | The deploy guide, §6. |
| **Mailbox PIN files** (`secret.conf` in the voicemail spool) | A PIN in clear; the sync writes each again from the database. | Nothing. |
| **A second server** (keepalived, Litestream) | The standby has its own. | [multi-node.md](multi-node.md). |

---

## The three things only you can do

The timer runs with no setting at all, and a backup that exists only on the
server it protects is better than none. But the doctor will warn about three
things until you have decided each, because only you can.

### 1. Get the key off the server

On a server with one disk, `/root/phonesystem-keys` is on the same disk as
everything else. If the disk is lost the key is lost — and then the copies of
the data you sent somewhere else can never give back one stored password or
open one sealed recording.

The key itself changes only if you change it, so this is done once:

```bash
sudo ls -t /root/phonesystem-keys | head -1          # the newest key bundle
```

Copy that file somewhere that is not this server and not the place the data
bundles are sent: a password manager that stores attachments, a USB stick in
a drawer. Then tell the doctor you have:

```bash
sudo node /opt/phonesystem/app/scripts/backup.mjs --keys-copied
```

It stops warning, and starts again only if the encryption key ever changes.
The bundle also holds `server/.env`; copy the newest one again after changing
a setting you would not want to work out twice.

Or have it sent every night, to a **different** place from the data bundles
(the next section says how each tool is set up):

```ini
BACKUP_KEYS_OFFSITE_RSYNC=keys@other-host:/srv/phonesystem-keys
```

### 2. Name somewhere for recordings, voicemail and faxes

```ini
# in /opt/phonesystem/app/server/.env
BACKUP_MEDIA_DIR=/mnt/backup/phonesystem-media
```

A directory on **another disk**, or a share mounted from another machine.
Make the directory yourself, once, with the disk or share mounted:

```bash
sudo mkdir -m 700 /mnt/backup/phonesystem-media
```

The backup never makes it. If it is not there — the disk is not mounted, the
share did not come back after a reboot — the backup copies nothing, says
`NOT COPIED this time: … there is no directory there`, and the doctor warns.
Made by the backup it would be an ordinary directory on the system disk,
which the recordings would fill.

If you do point it at the same disk as `/var/backups/phonesystem`, the copy
leaves room for the next database backup (twice the size of the database,
on top of the free-space floor) and skips the recordings rather than take it.

Each night makes a dated directory there holding everything in `RECORDINGS_DIR`,
`RECORDINGS_ARCHIVE_DIR`, `VOICEMAIL_DIR` and `FAX_DIR`, with the pictures sent
by text (`TEXTING_MEDIA_DIR`), the files sent in team chat (`CHAT_MEDIA_DIR`, or a
`chat` folder beside the database), the signed papers of number ports
(`PORTING_DIR`), and the tax forms resellers sent (`reseller-forms`, beside the
database). A file that has not
changed since the night before takes no more room (it is a hard link), so a
night's copy costs the size of that day's new recordings, not the size of all
of them. Old dated directories are removed on the same count as the bundles —
so a recording your retention settings deleted is gone from the backups too,
about ten weeks later.

How large it gets: roughly the size of the three directories now, plus what is
added in ten weeks. See how large they are today:

```bash
sudo du -sh /var/spool/asterisk/monitor /var/spool/asterisk/voicemail /var/spool/asterisk/fax
```

The first copy is the whole of that, and can take hours. If it is stopped part
way, the next night carries on from where it got to.

Recordings sealed for an account that carries health information are copied
as they are, still sealed. They open only with the encryption key — another
reason for step 1.

### 3. Name a second place for the bundles

A backup on the same disk is lost with the disk. Name a target and each
night's data bundles are sent there. Sending never removes anything there.
Afterwards the old bundles there are pruned on the same count as here (the
newest of each of 14 days, then of each of 8 weeks), from a list of what is
actually there — so after a rebuild, or with `BACKUP_DIR` moved to a new
disk, the second place keeps its own history instead of being emptied to
match this server. Nothing at the target that is not a bundle is touched.

The target must name the other machine or remote, with its colon:
`backup@other-host:/srv/phonesystem-backups`, `offsite:my-bucket/phonesystem`.
Without the colon both tools would copy to a directory on this server and
report it sent, so the backup refuses such a target and says why.

Both tools are ones **you** install and set up, as root, so that no password
or key for the other machine is ever in this repository or in `server/.env` —
only the name of where to send.

**rsync over ssh, to another machine you run:**

```bash
sudo dnf -y install rsync
sudo ssh-keygen -t ed25519 -N '' -f /root/.ssh/id_ed25519     # skip if root already has a key
sudo ssh-copy-id backup@other-host                            # asks for that account's password, once
sudo ssh -o BatchMode=yes backup@other-host true && echo it works
```

The last line must print `it works` without asking for anything: the backup
runs with nobody there to type a password, and fails at once rather than
waiting for one. Then, in `server/.env`:

```ini
BACKUP_OFFSITE_RSYNC=backup@other-host:/srv/phonesystem-backups
```

**rclone, to a bucket (Backblaze B2, S3, and so on):**

```bash
sudo dnf -y install rclone          # or the package from rclone.org
sudo rclone config                  # make a remote; it asks for the bucket's keys and keeps them in /root/.config/rclone
sudo rclone lsd offsite:            # must list your buckets
```

```ini
BACKUP_OFFSITE_RCLONE=offsite:my-bucket/phonesystem
```

Then take a backup and read what it says:

```bash
sudo systemctl start phonesystem-backup; journalctl -u phonesystem-backup -n 40 --no-pager
```

`Sent the data bundles to …` is what you are looking for. `NOT SENT: …` comes
with what the tool said.

---

## How much can be lost, and how long a rebuild takes

**How much can be lost: up to a day.** The backup is nightly. Lose the server
at five in the afternoon and what is gone is everything since about half past
three that morning: accounts and lines added, settings changed, the day's call
history, the day's voicemail and recordings. If the copies to a second place
have been failing, it is everything since the last one that arrived — which is
why the doctor reports that. Customers' phones keep their own settings, and
numbers stay with the carrier, so nobody loses their number.

If a day is too much, `deploy/ha/litestream.yml` copies the database
continuously to a bucket. It copies the database only — not the key, not
`server/.env`, not Asterisk's files — so it is something to add to this, not
instead of it.

**How long a rebuild takes: plan for half a working day**, and a full one the
first time. Honestly, by step:

| Step | Time |
|---|---|
| A new server, its packages and Node | 30 minutes |
| Building Asterisk from source | 45–60 minutes |
| Installing the app and restoring the backup | 15 minutes |
| DNS pointed at the new address, and waiting for it | 5 minutes to a few hours — it depends on the records' TTL, so [shorten it now](#rehearse-it-once-before-you-take-customers) |
| Certificates, nginx, firewall, fail2ban | 45 minutes |
| Checking: sign in, register a phone, call in and out | 30 minutes |
| Copying recordings and voicemail back | as long as the copy takes; phones work before it finishes |

Phones are down for the whole of it. Rehearsing is how you find out your own
number rather than this estimate.

---

## Check a backup every month

A backup nobody has tried to restore is a hope. This tries, without changing
anything on the server:

```bash
sudo node /opt/phonesystem/app/scripts/restore.mjs verify --latest
```

It unpacks last night's data bundle into a scratch directory, opens the
database, runs SQLite's integrity check, counts the accounts, lines, numbers
and invoices and compares them with what was recorded when the backup was
made, and proves the key bundle is the right one by opening one stored
password with it (which it does not show). It ends with either

```
This backup can be restored. Nothing on this server was changed.
```

or `THIS BACKUP CANNOT BE RELIED ON:` and the reason.

Do the same, now and then, with the copies that matter most — the data bundle
fetched back from the second place, and the key bundle from wherever you put
it:

```bash
sudo node /opt/phonesystem/app/scripts/restore.mjs verify /tmp/phonesystem-data-….tar.gz --keys /media/usb/phonesystem-keys-….tar.gz
```

---

## Putting the database back on the same server

For when the server is fine and the data is not — something was deleted that
should not have been, or an upgrade went wrong. This goes back to a night's
backup; **everything changed since that backup is lost**, so be sure.

```bash
cd /opt/phonesystem/app
sudo ls -t /var/backups/phonesystem | head              # pick a night
sudo systemctl stop phonesystem.service phonesystem-sync.timer phonesystem-sync.service
sudo node scripts/restore.mjs restore /var/backups/phonesystem/phonesystem-data-<date>.tar.gz
```

It checks the bundle first, exactly as `verify` does, and refuses — having
changed nothing — if the bundle is damaged, if the portal or the sync is still
running, or if the key on this server does not open the passwords in that
backup. The database that was there is **moved aside, not deleted**
(`phonesystem.db.before-restore-<date>`), and the command prints what to run
next:

```bash
sudo systemctl start phonesystem
sudo systemctl start phonesystem-sync.timer phonesystem-sync
sudo node scripts/asterisk-doctor.mjs
```

`server/.env` and `secret.key` are left alone unless you give `--keys`; on the
same server they are already the right ones. `/etc/asterisk` and the rest of
`/etc` are never changed by this form of the command — a copy of them as they
were on the night of the backup is laid out under `/root/phonesystem-restored-<date>`
to compare with or copy from.

To undo a restore, stop the services again and move the files back:

```bash
cd /opt/phonesystem/data
sudo mv phonesystem.db phonesystem.db.unwanted
sudo rm -f phonesystem.db-wal phonesystem.db-shm
sudo mv phonesystem.db.before-restore-<date> phonesystem.db
sudo mv phonesystem.db.before-restore-<date>-wal phonesystem.db-wal     # these two only if they are there
sudo mv phonesystem.db.before-restore-<date>-shm phonesystem.db-shm
```

---

## Rebuilding on a blank server

The server is gone. You have a data bundle (from the second place) and a key
bundle (from wherever you put it). Without the key bundle, stop and find it:
the rebuild works without it, and every phone's password, every voicemail PIN
and every sealed recording is then lost for good.

Section numbers are those of [deploy-centos10.md](deploy-centos10.md).

**1. Prepare the server — §1.** Packages, Node 24, the `phonesystem` account.

**2. Install the application — §2.** Clone, `npm ci`, build, prune.
**Skip §3 altogether**: do not create `server/.env`, do not run `init-db` or
`create-admin`. The restore brings the configuration and the database.

**3. Build Asterisk — §6, "If you are starting from a bare host".** Up to and
including `make config`. Do not start it yet.

**4. Restore.** Copy the two bundles onto the server (from the second place,
or from where you keep the key — leave the copies at the second place where
they are), then:

```bash
cd /opt/phonesystem/app
sudo node scripts/restore.mjs restore /root/phonesystem-data-<date>.tar.gz \
     --keys /root/phonesystem-keys-<date>.tar.gz --switch-config
```

This puts back `server/.env`, the database, the audit log and `secret.key`,
owned by `phonesystem` with the modes they had, the mobile apps' push key
files where `server/.env` says they are, and — because of
`--switch-config` — the hand-installed files in `/etc/asterisk` (what
`make samples` put there is copied to `/etc/asterisk.before-restore-<date>`
first). It prints where it laid out the rest of the old server's settings:
`/root/phonesystem-restored-<date>/host`. The next steps copy from there;
call it `$OLD`:

```bash
OLD=/root/phonesystem-restored-<date>/host
```

**5. The portal's service — §4.**

```bash
sudo cp $OLD/etc/systemd/system/phonesystem.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now phonesystem
curl -s localhost:4000/api/health
```

Check that `ExecStart` in that file names where node is on this server
(`command -v node`).

**6. Point DNS at the new server.** The portal's name, the name phones
register to (`SIP_REGISTRAR_HOST` in `server/.env`), and the wildcard for
`*.SIP_ROOT_DOMAIN` if you have one. Certificates cannot be issued until the
names resolve here. `sudo node scripts/asterisk-doctor.mjs` checks the names
once the switch is up.

**7. Certificates, nginx, firewall — §5.** The restore printed which names
had certificates. Ask for them again, before nginx is started (it will not
start while its configuration names certificates that are not there):

```bash
sudo dnf -y install nginx certbot python3-certbot-nginx
sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload
sudo certbot certonly --standalone -d portal.example.com -d pbx.example.com     # your names
sudo cp $OLD/etc/nginx/conf.d/*.conf /etc/nginx/conf.d/
sudo setsebool -P httpd_can_network_connect 1
sudo nginx -t && sudo systemctl enable --now nginx
```

Then the SIP and RTP ports from §6 (*Firewall for SIP and RTP*), or compare
with the old server's zones in `$OLD/etc/firewalld/zones`.

**8. The switch.**

```bash
sudo usermod -a -G asterisk phonesystem            # and the rest of "Spool permissions", §6
sudo ./scripts/install-sync.sh                     # writes the switch's configuration from the database
sudo ./scripts/update.sh                           # the certificate hook, log rotation, the backup timer
sudo systemctl enable --now asterisk
sudo systemctl restart phonesystem
```

**9. fail2ban — §7.9, step 3**, then your own addresses back from the old
server: `sudo cp $OLD/etc/fail2ban/jail.d/phonesystem-asterisk.conf /etc/fail2ban/jail.d/`
and `sudo fail2ban-client -t && sudo systemctl restart fail2ban`.

**10. Recordings, voicemail and faxes**, if `BACKUP_MEDIA_DIR` was set. Mount
the disk or share they were copied to; the newest dated directory has the
three trees:

```bash
M=/mnt/backup/phonesystem-media/<newest date>
sudo cp -a $M/recordings/. /var/spool/asterisk/monitor/
sudo cp -a $M/voicemail/.  /var/spool/asterisk/voicemail/
sudo cp -a $M/fax/.        /var/spool/asterisk/fax/
sudo chown -R asterisk:asterisk /var/spool/asterisk/monitor /var/spool/asterisk/voicemail /var/spool/asterisk/fax
```

and then the `chmod` lines under *Spool permissions* in §6. The directory
names on the right are the ones in `server/.env` (`RECORDINGS_DIR`,
`VOICEMAIL_DIR`, `FAX_DIR`, `TEXTING_MEDIA_DIR`, `PORTING_DIR`, `CHAT_MEDIA_DIR`); `reseller-forms` goes beside the
database, and so does `chat` where `CHAT_MEDIA_DIR` is not set. Then `sudo systemctl start phonesystem-sync` puts
each mailbox's PIN file back.

**11. What the carrier needs.** With the same names in DNS, almost nothing:
trunks made in the portal register *to* Telnyx from the switch, with a
username and password that came back with the database, and Telnyx's webhooks
go to the portal by name. Two things to check in the Telnyx portal if the
server's address changed: a SIP connection set to authenticate by **IP
address** rather than by credentials needs the new address, and so does any
address allow-list you set on a connection or on the API key. Numbers, E911
addresses and caller-name listings are held by the carrier and are not
affected.

**12. Check it.**

```bash
sudo node scripts/asterisk-doctor.mjs
```

Then by hand: sign in; open a phone under *Devices* and check its SIP password
is shown (that is the key working); watch a desk phone register; call between
two extensions; call in from a mobile; call out; leave and play a voicemail.
Phones find the new server by name once DNS has moved and need nothing done to
them.

**13. Turn the backups on again.** `update.sh` installed the timer in step 8.
Put the `BACKUP_…` lines you had back to work: mount the media disk, set up
rsync or rclone as root again (their keys were root's, on the old server, and
are not in any backup), and take one. The second place keeps the bundles it
already had: this server's first backup is added to them, and the older ones
there are pruned only on the usual count.

```bash
sudo systemctl start phonesystem-backup; journalctl -u phonesystem-backup -n 40 --no-pager
```

---

## Rehearse it once before you take customers

The backup and the restore command are run by this repository's tests
against a scratch copy of a deployment. The part that cannot be tested from
here is yours: that the bundles really are somewhere else, that you can find the key,
and that the steps work on your hosting. So, once, before the first customer:

1. Start a throwaway server at your hosting provider.
2. Fetch last night's data bundle **from the second place**, and the key
   bundle **from where you put it** — not from the live server. If you cannot,
   that is the finding, and it cost nothing to find today.
3. Follow [Rebuilding on a blank server](#rebuilding-on-a-blank-server) to
   the end of step 4, and **stop before step 5** — read the next item first.
4. **Before you start the portal on the throwaway server**, turn off what it
   would do to the outside world. The restored `server/.env` is production's:
   started as it is, the portal would email customers their invoices and
   charge their cards on its hourly billing run, work on your real Telnyx
   account, and send push notifications to real phones. Add these lines to
   the **end** of the restored file (a later line wins over an earlier one):

   ```bash
   sudo tee -a /opt/phonesystem/app/server/.env <<'EOF'
   # REHEARSAL COPY -- nothing below may reach a customer or the carrier
   TELNYX_API_KEY=
   NUMBER_PROVIDER=simulated
   TRUNK_PROVIDER=simulated
   E911_PROVIDER=simulated
   CNAM_PROVIDER=simulated
   PORTING_PROVIDER=simulated
   PORTING_DRIVER=simulated
   SMS_PROVIDER=simulated
   FAX_PROVIDER=simulated
   TRANSCRIPTION_PROVIDER=simulated
   PUSH_PROVIDER=simulated
   MAIL_DRIVER=none
   BILLING_AUTO=false
   INVOICE_EMAILS=false
   PAYMENT_PROVIDER=none
   EOF
   ```

   One sentence each on why: `TELNYX_API_KEY=` and the `simulated` lines keep
   it off your carrier account; `MAIL_DRIVER=none` stops every email;
   `BILLING_AUTO=false`, `INVOICE_EMAILS=false` and `PAYMENT_PROVIDER=none`
   stop it issuing invoices and charging cards; `PUSH_PROVIDER=simulated`
   stops it waking customers' phones.
5. Now step 5, and sign in to the portal on the new server by its address.
   Check an account is there and a phone's SIP password is shown.
6. **Do not start Asterisk or the sync on the throwaway server** (steps 8 and
   later). The trunks in the restored database register to Telnyx with
   production's credentials, and while they are registered Telnyx can deliver
   your customers' inbound calls to the throwaway server instead of the real
   one. Going that far is for a rehearsal in which you have first deleted
   every trunk in the throwaway copy's portal; a name in DNS, a certificate
   and signing in by name are safe without that.
7. Write down how long it took, here or somewhere you will look.
8. **Destroy the throwaway server.** It holds your customers' data and the key.

While you are there, look at the TTL on your DNS records. An hour or less
means a rebuilt server is found within the hour; a day means phones look for
the dead one for a day.

---

## When a backup says something went wrong

The backup's own words are in the journal, and the last run's are also in
`/var/lib/phonesystem/backup-status.json`:

```bash
journalctl -u phonesystem-backup -n 60 --no-pager
```

| It says | It means | Do |
|---|---|---|
| `NO BACKUP WAS TAKEN: there is … free where … is` | Writing it would have left the disk too full. Nothing was written and no old backup was removed. | Free some space (`sudo du -xh / --max-depth=2 \| sort -h \| tail`), or point `BACKUP_DIR` at a disk with room. |
| `NO BACKUP WAS TAKEN: the copy of the database failed SQLite's integrity check` | The live database has a fault. The copy was thrown away rather than kept as if it were good; the older backups are still there and are not removed while this goes on. | Run `verify --latest` to confirm the last good backup is sound, and do not delete anything. Then decide: carry on and investigate, or go back to that backup ([above](#putting-the-database-back-on-the-same-server)). |
| `NOT SENT: … did not reach …` | The copy to the second place failed; the backup on this server is fine. | The message includes what rsync or rclone said. Run the `ssh … true` or `rclone lsd` check from [step 3](#3-name-a-second-place-for-the-bundles). |
| `THE KEY BUNDLE IS ON THE SAME DISK AS THE DATA BUNDLES` | True of any server with one disk. | [Get the key off the server](#1-get-the-key-off-the-server). The doctor stops warning once you have; this line is said every run regardless. |
| `THE ENCRYPTION KEY ON THIS SERVER DOES NOT OPEN THE PASSWORDS STORED IN THE DATABASE` | `SECRET_KEY` or `secret.key` is not the one the database was written with. The portal cannot read them either. | See *Encryption key* in the doctor. Find the right key before anything else — a key bundle from an earlier night may hold it. |
| `NOT BACKED UP: call recordings, voicemail and faxes` | No `BACKUP_MEDIA_DIR`. | [Name somewhere for them](#2-name-somewhere-for-recordings-voicemail-and-faxes), or accept that they are not. |
| `NOT COPIED this time: call recordings, voicemail and faxes -- …` | The media copy failed or had no room; the bundles are fine. | The reason follows the dashes. `there is no directory there` means the disk or share for `BACKUP_MEDIA_DIR` is not mounted: mount it. |
| `… could not be removed, and is still there: …` | An old copy past the count could not be deleted (made immutable, a read-only disk). Everything else in the run happened. | Remove it by hand if you do not mean to keep it: `sudo rm` the file it names (`sudo chattr -i` it first if you made it immutable). |
| `… names no other machine` / `… names no rclone remote` | An offsite target is missing its colon, so nothing was sent there. | Correct it in `server/.env`: `user@host:/directory` for rsync, `remote:bucket/directory` for rclone. |
| `Another backup is running` | Two were started at once. | Nothing; the first one carries on. |

### Turning it off, or running it differently

```bash
sudo systemctl disable --now phonesystem-backup.timer     # off; updates leave it off, and the doctor fails until it is on again
sudo systemctl edit phonesystem-backup.timer              # a different time: OnCalendar= on a line by itself, then OnCalendar=*-*-* 01:30:00
```

The unit files themselves belong to the repository and `update.sh` puts them
back when they differ, so make changes with `systemctl edit`, which it never
touches. To install the timer by hand, see the top of
`deploy/systemd/phonesystem-backup.service`.
