# A staging copy: trying an update before your customers do

A second, small server with last night's data on it. You update it first, look
at what changed, and then update the live one. It is the only way to find out
whether a release starts on **your** data.

The danger is that a restored backup *is* your phone system: it has your
carrier login, your mail login and every customer's webhook in it. Started as
it is, it would answer your customers' calls, text them and email them. So
the order below matters: **the copy is disarmed before it is started for the
first time**, by one command, and checked by another.

- [What you need](#what-you-need)
- [The steps, in order](#the-steps-in-order)
- [Trying an update](#trying-an-update)
- [What is different on the copy](#what-is-different-on-the-copy)
- [When you are finished](#when-you-are-finished)

## What you need

- A small server with the same operating system: 2 cores, 4 GB. It does not
  need Asterisk.
- A name of its own, such as `staging.example.com`. Not the live one.
- Last night's data bundle and the key bundle
  ([backup-restore.md](backup-restore.md)).

It holds all your customers' data and the key to it. Treat it as you treat the
live one: your own SSH key only, and the web port open to your own address
only.

## The steps, in order

Section numbers are those of [deploy-centos10.md](deploy-centos10.md).

**1. On the live server**, take a backup and see that it can be restored:

```bash
sudo systemctl start phonesystem-backup
sudo node /opt/phonesystem/app/scripts/restore.mjs verify --latest
```

**2. On the new server**, prepare it and install the application: §1 and §2.
Install the version that the live server is running, or a newer one.
**Skip §3** (no `server/.env`, no database), and **start nothing**.

```bash
sudo mkdir -p /var/spool/asterisk/voicemail     # the portal's service expects it to exist
```

**3. Restore**, without `--switch-config`:

```bash
cd /opt/phonesystem/app
sudo node scripts/restore.mjs restore /root/phonesystem-data-<date>.tar.gz \
     --keys /root/phonesystem-keys-<date>.tar.gz --service-stopped
```

It ends by printing how to start the portal. **Do not do that yet.** At this
moment the copy has every live login in it.

**4. Disarm it:**

```bash
sudo node scripts/staging.mjs prepare --url https://staging.example.com --this-is-a-copy
```

It does three things, each of which would be enough:

- **`server/.env`** is written again with only the settings that are known to be
  harmless. Everything else is left out, by name, and it lists what. Carrier,
  numbers, 911, fax, texts, transcription and push are set to simulated,
  payments to none, and email to files in a folder. The sign-in secret is new,
  so nobody signed in to the live portal is signed in here.
- **The database**: trunks are switched off and their passwords removed; webhooks
  are off; customers' Slack channels, HubSpot, Zoho CRM, Salesforce, Zendesk and
  Microsoft 365 (for "In a call" in Teams) are disconnected, with any of them half
  connected, and so are the calendars people connected for "In a meeting"; phone
  maker accounts, app registrations, company
  sign-in keys and the addresses SAML fetches its provider's details from, API
  keys, codes for setting up a softphone and browsers that place
  calls from web pages are removed; staff directories are switched off and
  their tokens revoked, since a customer's Entra ID or Okta holds them; automatic payment, the
  copy of the activity log and the test calls that go outside are off.
  A line at the top of every page says that this is a copy.
- **systemd** refuses the portal's services every address but this machine's own.
  A login that somebody adds later still reaches nobody.

It refuses to run while the portal or Asterisk is running, with the live
portal's address, or on the machine that has the live portal's certificate.

It ends with **Safe**, or with a list. Do not go on until it says Safe.

**5. Remove what else came with the backup**, which holds live passwords:

```bash
sudo rm -rf /root/phonesystem-restored-* /root/phonesystem-keys-*.tar.gz /root/phonesystem-data-*.tar.gz
```

**6. Start it.** Make the portal's service as in §4 and start it, then nginx
with a certificate for the new name, §5. Leave out §6 to §9: no Asterisk, no
sync, no failover.

**7. Check it once more, now that it is running:**

```bash
sudo node scripts/staging.mjs check
```

It changes nothing, and it can be run at any time. Run it after every update of
the copy, and whenever you have changed a setting on it.

## Trying an update

```bash
sudo REF=<the release> ./scripts/update.sh        # or without REF, for the newest
sudo node scripts/staging.mjs check
```

Sign in, open the pages your customers use, and look at what the release
changed. When it is good, run the same `update.sh` on the live server.

A copy tells you that the update installs, that your database is carried over,
and that the pages work. It does not try calls. Those are tried on the live
server afterwards, with one phone, as after any update.

## What is different on the copy

- You sign in with your own password and authenticator app. Codes by text are
  off, so somebody whose only second step is a text cannot sign in.
- Emails are files in `outbox`, beside the database.
- A number you order is an invented one, an address is registered with nobody,
  and the live calls and registered phones on the pages are made up.
- Monthly billing does not run by itself. Press the button on the Billing page to
  see what it would make.
- Recordings, voicemail and faxes are listed and have no sound, unless you copy
  the files as well.

## When you are finished

Destroy the server, or its disk. To try the next release, start again from step
1: a copy a month old says little about today's data.
