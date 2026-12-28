# Emergency access ("break-glass") procedure

> **DRAFT FOR THE OWNER'S REVIEW. Not adopted, and not legal advice.** It was
> written to match how this portal works. Nothing here is your policy until the
> blanks are filled in, somebody with the authority has signed it, and it has
> been rehearsed once. Have whoever advises you on HIPAA read it.

45 CFR §164.312(a)(2)(ii) requires a written way to get at electronic health
information **in an emergency**, when the ordinary way does not work. This is
that, for the platform. Each customer needs one for its own practice: this says
what we can do for them, not who may see a patient's record there.

An emergency is one of the four cases below. Convenience, a forgotten password
on an ordinary day, and "the customer asked us to have a listen" are not.

| | |
|---|---|
| Owner of this procedure | ______________________ |
| May declare an emergency | ______________________, or if unreachable ______________________ |
| Where the sealed envelope is (below) | ______________________ |
| Adopted on / next review | ____________ / ____________ |

## What has to be ready beforehand

None of this can be made on the day.

1. **A second platform administrator login**, used for nothing else, called
   something that says so. Make it with
   `node scripts/create-admin.mjs <email> "Emergency access"`, sign in once, and
   set up its authenticator on a device that stays with the envelope.
2. **A sealed envelope** with that login's password and its backup codes, and how
   to reach the server as root. Sealed and dated, in a safe two named people can
   open.
3. **The key bundle** (`phonesystem-keys-….tar.gz`), or `SECRET_KEY` by itself,
   somewhere the database backup does not go. Without it recordings, voicemail
   and faxes of an account that carries health information cannot be opened by
   anybody, on any server. See [backup-restore.md](backup-restore.md).
4. **A backup that has been restored once**, on a machine that is not this one.
5. **The carrier login**, for sending calls elsewhere if the whole server is gone.

## The four cases

**1. The customer cannot get in, and needs a message, a recording or a fax now.**
Its only administrator has left, or is ill. Confirm who is asking, by calling a
number already on the account and not one they give you. Prefer giving *them*
access: reset the password of a person they name (Users), or send that person a
new invitation. If what is lost is their authenticator **and** its backup codes,
press **Reset two-step** beside their name on the account's Users page. Another
administrator of the account can do that by themselves, and should. When you do
it, it asks who asked and how you made sure of them, and for the account's only
administrator it also asks you to say that you followed this procedure: identify
them by calling a number already on the account, with a second person there, and
keep the record. They are emailed, and so are the account's other administrators,
or its billing contact and the platform administrators when there is no other.
The password is still needed, and they set up a new authenticator at the next
sign-in. Only if that cannot be done in time, open the item yourself in
the portal as the emergency login. Read or play the one thing that is needed.

**2. No platform administrator can sign in.** Passwords or authenticators are
lost. (If one of them still can, it is not an emergency: they press **Reset
two-step** on the other's row under Staff logins. Nobody can reset their own.)
Use the envelope. If it is lost too, somebody with root on the server can
make a new administrator with `scripts/create-admin.mjs`. That command writes
nothing to the activity log, so the record below is the only trace that it was
used. (Its `--reset` sets a password and does not remove an authenticator: for a
lost authenticator with no backup codes, make a new login.)

**3. The portal or the server is down.** Follow
[backup-restore.md](backup-restore.md), or [multi-node.md](multi-node.md) if there
is a second server. Do not copy sound files off the disk to hand to somebody: on
an account that carries health information they are encrypted, and any that are
not would leave no record of who took them.

**4. The encryption key is gone.** Restore it from the key bundle. If no copy
exists the stored recordings, voicemail and faxes are lost: treat that as an
incident, and tell the customers it concerns.

In every case 911 comes first, and does not need the portal: calls run in
Asterisk.

## While you are in

- Two people, or one and a second on the telephone. Never alone.
- Open what the emergency needs and nothing else. Every play and download by a
  signed-in person is recorded (`recording.played`, `voicemail.played` and the
  like), and so is every change.
- Do not turn anything off: not the health-information setting on the account, not
  the authenticator requirement, not encryption.

## Afterwards, within one working day

1. Sign the emergency login out, change its password, cross off the backup codes
   that were used (each works once), and seal a new envelope. When few codes are
   left, make a new set while you are signed in as that login: **Settings →
   Two-factor authentication → Make new backup codes**. It takes the password and
   a code from its authenticator, and the old codes stop, so the new list goes in
   the envelope at once.
2. Disable any login made in case 2, once the ordinary ones work.
3. If the key was seen by anybody it was not meant for, rotate it
   ([encryption.md](encryption.md#rotating-the-key)).
4. Take the activity log for the period (Activity log, export) and compare it with
   the record below. Anything opened that is not explained by the emergency is a
   possible breach: §164.410 clocks may already be running.
5. Tell the customer what was opened, by whom and why, as your agreement with them
   says. Their notice of it: ______________________
6. Keep the record for six years.

## The record

Fill one in each time, rehearsals included.

| | |
|---|---|
| Date and time started / ended | |
| Case (1–4), and what the emergency was | |
| Declared by | |
| Who used the access, and who was with them | |
| Who asked, and how they were identified | |
| Account, and exactly what was opened | |
| Commands run as root, if any | |
| New envelope sealed on, by | |
| Activity log compared by, and what was found | |
| Customer told on, by | |

**Rehearse it once a year**: open the envelope, sign in, look at the activity log,
seal a new one. An emergency login nobody has tried is a guess.
