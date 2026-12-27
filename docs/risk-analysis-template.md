# Security risk analysis: template

> **DRAFT TEMPLATE FOR THE OWNER TO COMPLETE. This is not a risk analysis, and it
> is not legal advice.** 45 CFR §164.308(a)(1)(ii)(A) requires an accurate and
> thorough assessment of *your* risks. A template with the blanks left in it is
> evidence that none was done. What is filled in describes the software; the
> ratings, the decisions and everything about your people, premises and suppliers
> are yours. Have whoever advises you on HIPAA read the result.

The parts follow the elements in HHS's guidance on risk analysis. Work from top to
bottom; keep every finished version for six years (§164.316(b)(2)).

| | |
|---|---|
| Organization | ______________________ |
| Done by / approved by | ______________________ / ______________________ |
| Date / next review | ____________ / ____________ |
| What prompted it | first / yearly / a change: ______________________ |

## 1. Scope: where health information is

Everything that creates, receives, keeps or sends it. Rows 1–7 are what this
software has; strike any you do not use, and add what is missing. Things people
forget: laptops, exported files, a support mailbox, an old server in a cupboard.

| # | What | Where | Protected at rest by | Leaves the server to |
|---|---|---|---|---|
| 1 | Call recordings | Asterisk's spool, then the recordings directory; the archive if you set one | AES-256-GCM on accounts marked as carrying health information, shortly after the call | the archive |
| 2 | Voicemail and its transcripts | Asterisk's voicemail spool; transcripts in the database | audio as above; transcripts are encrypted in the database, on every account | a transcription provider, only if listed in `BAA_PROVIDERS` |
| 3 | Faxes | the fax directory | as recordings | the fax carrier |
| 4 | Call detail: who called whom, when | the database, Asterisk's logs | **not encrypted by the software** | the carrier |
| 5 | Text messages and pictures | the database, the texting directory | **not encrypted by the software** | the carrier, and every carrier after it |
| 6 | Activity log | the database, `audit.log` | not encrypted by the software | wherever you send logs |
| 7 | Backups, and the replica if you use one | ______________________ | ______________________ | ______________________ |
| 8 | Staff laptops and phones | ______________________ | ______________________ | ______________________ |
| 9 | | | | |

How the facts were gathered (`node scripts/compliance-report.mjs --account <id>
--deep` counts what is stored for one account, and what of it is encrypted):
______________________

## 2. Who else holds it

One row for each supplier in [hipaa.md §2](hipaa.md). Without a signed agreement it
may not be used for these accounts.

| Supplier | What it gets | Agreement signed on | How long it keeps it, in writing | Last checked |
|---|---|---|---|---|
| Carrier (calls, texts, fax) | | | | |
| Outbound mail | | | | |
| Transcription / AI receptionist | | | | |
| Server or hosting | | | | |
| Backup or object storage | | | | |

## 3. How to rate

Likelihood within a year, given what is already in place: **1** unlikely, **2**
possible, **3** likely. Impact: **1** one person, little harm; **2** many people, or
real harm to one; **3** a whole practice, or care affected. Risk is one times the
other: 1–2 low, 3–4 medium, 6–9 high. Every high needs an action, an owner and a
date. If you use another scale, say so here: ______________________

## 4. Threats, what is in place, and what is left

"In place" is what the software does **if it is set up that way**. Check each on your
own server before you rely on it, and write how. Leave no rating blank.

| # | What could happen | In place in the software | Known gap | Checked how, on | L | I | Risk |
|---|---|---|---|---|---|---|---|
| 1 | A stolen or guessed password | Authenticator required for the portal, sign-in throttled, sessions end when idle | People share codes when asked nicely | | | | |
| 2 | Somebody who has left can still sign in | Disabling a login ends its sessions | Nobody is told that they left | | | | |
| 3 | One of our own people looks without a reason | Plays and downloads are recorded | Recorded is not prevented. Who reads the log, how often? | | | | |
| 4 | The server's disk, or a copy, is taken | Media encrypted on these accounts | Texts and call detail are not. Database backups from before transcripts were encrypted still hold them. Seconds between the end of a call and encryption. Full-disk encryption is yours to set up | | | | |
| 5 | A backup is taken | Data and key are separate bundles | They are together if kept in the same place | | | | |
| 6 | The encryption key is lost | The backup makes a key bundle; the doctor warns | Never restored means not known to work | | | | |
| 7 | The encryption key is seen | `scripts/rotate-key.mjs` replaces it | Copies made before then still open with the old key | | | | |
| 8 | Calls are listened to on the network | TLS and SRTP for phones, when the switch has a certificate | Phones set up earlier stay as they were. The carrier leg is a separate setting | | | | |
| 9 | Health information goes out by text or e-mail | Voicemail by text is refused, and e-mail notices have no content, on these accounts | Only on accounts that are **marked**. Ordinary texts are not checked | | | | |
| 10 | An account that carries health information is not marked | Turning the mark on or off is recorded | Nothing can tell from the calls. Who asks each new customer? | | | | |
| 11 | The server is broken into through the internet | Firewall and fail2ban per the deploy guide; updates by `update.sh` | Only as current as the last update of the operating system, too | | | | |
| 12 | Ransomware, or a server lost | Backups off the server; a restore procedure | Backups the server itself can delete are not a protection | | | | |
| 13 | Failure of power, network, carrier or building | Failover to a second server, if set up | Untried until you have tried it | | | | |
| 14 | A phone or laptop is lost | An app sign-in can be revoked | Somebody has to say that it is lost | | | | |
| 15 | A supplier is breached | None | The agreement says how soon they tell you | | | | |
| 16 | A phone is sold on with its settings in it | Removing the device ends its registration | Reset it before it leaves | | | | |
| 17 | | | | | | | |

## 5. What will be done

The risk management plan that §164.308(a)(1)(ii)(B) asks for. Accepting a risk is
allowed for a reason you can defend; write the reason.

| Risk # | Action, or why it is accepted | Who | By | Done on |
|---|---|---|---|---|
| | | | | |
| | | | | |

For every *addressable* safeguard in [hipaa.md §3](hipaa.md) that is not in place,
the reason, and what is done instead: ______________________

## 6. When to do it again

Yearly, and after any of these: a new supplier that touches the data, a move to
another server, a new way for information to leave (an integration, an app), an
incident, a use of [emergency access](break-glass.md), or a change in the rule.

| Version | Date | What changed | Approved by |
|---|---|---|---|
| 1 | | | |
