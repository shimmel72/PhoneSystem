# Carrying PHI on this platform

Written against the code in this repository, not from a template. Every claim
about what the platform does names the file it happens in, so it can be checked
rather than believed.

**This is not legal advice and nobody in this repository is your lawyer.** What
follows is an engineering gap analysis: what the HIPAA Security Rule asks of
software, what this software does today, and what would have to change.

---

## 1. The short version

**Software is never "HIPAA compliant."** HHS certifies nothing and endorses no
product; any vendor selling you a certificate sold you a PDF. Compliance is a
property of an *organization* — its risk analysis, its policies, its training,
its contracts — and the software's job is to make that possible rather than to
make it impossible.

If you sell phone service to a medical practice, **you are a Business
Associate** (45 CFR §160.103). Since the 2013 Omnibus Rule you are directly
liable to OCR for the Security Rule, not merely contractually liable to your
customer.

**The "conduit exception" does not cover you.** It is narrow: HHS guidance
limits it to entities that transmit and do not store ePHI "other than on a
random or infrequent basis" — the phone company, the post office. This platform
stores voicemail audio, call recordings, received faxes and transcripts. Once
you store it, you are a Business Associate of everyone whose PHI you hold.

So: yes, this can be made to carry PHI. The things standing in the way that
were code have been built — a per-account PHI flag, the three features that
leaked closed, a second factor, and sessions that can actually be ended. What
is left is listed in §5, and the largest item was never code at all: it is §2.

---

## 2. The blocker that is not code: subcontractor BAAs

Every service this platform hands audio, text or call detail to is *your*
subcontractor, and §164.308(b)(2) requires a BAA with each one. From this
codebase, the list is:

| What it touches | Where | PHI? |
|---|---|---|
| Carrier — calls, SMS, numbers | `services/telnyx.js`, `trunk-provider.js` | Call audio and call detail |
| Fax send/receive | `services/fax-provider.js` | Fax content — frequently the most sensitive document in the building |
| Voicemail transcription | `services/transcription.js` — Telnyx, OpenAI, or Groq | The full content of the message |
| AI receptionist | `services/ai-receptionist.js` — Telnyx, Vapi, Retell, ElevenLabs | Live patient conversation |
| Outbound mail | `services/mailer.js` — SES, Telnyx, or SMTP | Voicemail audio and transcripts, as attachments |
| Push notifications | `services/push-provider.js` — APNs, FCM | Whatever the wake payload carries |
| Recording archive | `services/recording-archive.js` | Everything, in bulk |

Two consequences worth stating plainly:

- **A provider that will not sign a BAA cannot be in the path for a PHI
  account.** Not "with a note in the risk register" — not in the path. That is
  a per-provider fact you have to establish in writing with each vendor; it is
  not something this repository can determine for you, and it changes over
  time.
- **Zero-retention matters as much as the BAA.** A transcription vendor that
  signs a BAA and retains audio for 30 days of abuse monitoring has your
  patients' messages sitting in their logs. Ask for the retention term in
  writing.

---

## 3. Technical safeguards, mapped to this code

§164.312. **(R)** = required, **(A)** = addressable — and addressable does not
mean optional: it means you implement it or document why an equivalent measure
is reasonable. "We did not get round to it" is not that documentation.

| Safeguard | State | Where |
|---|---|---|
| §164.312(a)(2)(i) Unique user identification **(R)** | **Done** — one login per person, no shared accounts | `users`, `middleware/auth.js` |
| §164.312(a)(2)(ii) Emergency access **(R)** | **Partly** — the platform operator can reach any account, and what they open is recorded. The written procedure is a [draft](break-glass.md): it counts once the owner has filled it in, adopted it and rehearsed it | `middleware/scope.js` |
| §164.312(a)(2)(iii) Automatic logoff **(A)** | **Done on the portal for everyone; off for handsets by default** — a session row per sign-in carries an idle clock and an absolute ceiling. Idle: 15 minutes for anyone who can reach a PHI account (`PHI_IDLE_MINUTES`), an hour for everyone else (`IDLE_MINUTES`), the stricter of the two winning. Ceiling: 12 hours (`SESSION_MAX_HOURS`) whether or not anything was idle — a console clicked once an hour is never idle, so the idle clock alone leaves that session open indefinitely, and the token's own expiry was holding the line by accident rather than by decision. What a page fetches by itself for the notice at the top, the browser phone and the log copy does not count as use. Neither reaches the mobile app: an idle clock on a phone expires while it sits in a pocket doing exactly what a phone does, and the consequence is a missed call rather than a locked screen. Set `APP_IDLE_MINUTES` to apply one to handsets, knowing that. The device's own lock screen is the control for an unattended handset, and revoking the install, disabling the account or changing the password all end an app session on its next request | `lib/sessions.js` |
| §164.312(a)(2)(iv) Encryption at rest **(A)** | **Done** — recordings, voicemail and faxes are AES-256-GCM on disk for accounts that carry PHI (`MEDIA_ENCRYPTION`, default `phi`), decrypted only on the way to an authenticated, audited read. One caveat, in §6a | `lib/media-vault.js` |
| §164.312(b) Audit controls **(R)** | **Done, and better than most** — reads are logged, not just writes: `recording.played`, `recording.downloaded`, `voicemail.played`, `voicemail.downloaded`, `voicemail.pin_read`. Every change any signed-in person makes is logged, including ones a route does not record itself; entries are append-only, kept in the database and in `audit.log` for seven years by default (`AUDIT_LOG_RETENTION_YEARS`, never less than the six years §164.316(b)(2) expects), and size-capped (`AUDIT_LOG_MAX_MB`) with the trim recorded — a trim that would remove entries younger than the retention is reported so the limit can be raised. Account administrators export their account's log as CSV, and the whole account's data as a zip. Erasure and retention: `docs/privacy-erasure.md`. See `docs/security.md` | `lib/audit.js`, `middleware/audit-all.js`, `routes/recordings.js`, `routes/voicemail.js` |
| §164.312(c) Integrity **(A)** | **Done** — a SHA-256 taken when the switch finishes writing, checked on every download and by a sweep; a file that no longer matches is refused rather than served | `lib/media-vault.js`, `services/media-custody.js` |
| §164.312(d) Person or entity authentication **(R)** | **Done** — bcrypt, single-use setup tokens, throttled sign-in | `middleware/auth.js`, `middleware/throttle.js` |
| §164.312(e)(2)(ii) Transmission encryption **(A)** | **Available, not default** — TLS + SRTP on handsets and the carrier leg, DTLS-SRTP for the app; UDP is still the default transport | `services/asterisk.js`, [asterisk-integration.md §4e](asterisk-integration.md) |
| **MFA** | **Done** — TOTP (RFC 6238, verified against the published test vectors) with single-use backup codes; **required and non-removable for every portal login** (`MFA_REQUIRED`, on by default; PHI accounts are required regardless and cannot be exempted). It was previously required only for PHI accounts, which meant an ordinary login was never once asked to enrol — the control worked perfectly and guarded only the people who had gone looking for it. The softphone doors (`/auth/app/login`, `/auth/mobile/login`) now carry it too (`MFA_APP`, `required` by default): the sign-in reply withholds `config` — and with it the SIP credential — until the factor is presented, because SIP registration does not go through this API and a challenge that handed the credential over first would guard nothing. Nothing is minted at the password step either, so a stolen password cannot evict a colleague's install. A browser can be remembered for 30 days (`MFA_TRUST_DAYS`), which is a stored hash presented alongside the password — not a session, not a bearer credential, and dropped on a password change or when the authenticator is removed. A code can also be texted (`lib/mfa-sms.js`), and that channel is deliberately **not** accepted where a factor is required: a SIM swap defeats a texted code, so a PHI account is still told to enrol an authenticator however many numbers are verified on it, and its last factor cannot be removed | `lib/totp.js`, `lib/mfa-sms.js`, `lib/trusted-devices.js`, `routes/auth.js` |

A note on where the rule is going: the Security Rule NPRM published 6 January
2025 would make encryption at rest and MFA **required** rather than
addressable. As of this writing it is still proposed and final action has
slipped — check its status rather than trusting this sentence. The direction is
not in doubt, and both are worth building for now.

---

## 4. Three things this platform does that a covered entity cannot accept

These are features working exactly as designed. They are also, for a medical
account, disclosures.

**All three are now refused for an account with the PHI flag on**, at the point
of sending rather than in the interface — a control that only removes a button
is walked past by an API call, an old client, or the same function being called
from somewhere else next month.

1. **Voicemail-to-SMS** (`services/voicemail-sms.js`) put the caller's number
   and a slice of the transcript into a text message: carried and stored by
   carriers you have no agreement with, landing on a lock screen anyone can
   read. The single most-cited failure of this kind. Now recorded as skipped
   with the reason, so it reads as a decision on the voicemail screen rather
   than as a text that vanished.

2. **Voicemail-to-email** (`services/voicemail-delivery.js`) attached the
   recording and sent it wherever the address pointed, often a personal inbox.
   Now a notification with **no content at all** — not the recording, not the
   transcript, and not who rang, because that this person telephoned a medical
   practice is itself the disclosure. What is left is which of your own
   mailboxes has something waiting. Forwarding one by hand is refused too.

3. **Transcription and the AI receptionist** hand patient audio to a third
   party by design. Both are now refused unless the deployment has recorded a
   BAA with that specific provider in `BAA_PROVIDERS` — nothing can discover
   whether a piece of paper was signed, so it is asserted, and the default is
   that nobody has signed anything.

---

## 5. What would have to be built

**Done** (see §4 above and the table in §3):

- **A PHI flag per account** (`tenants.phi_mode`, set by the operator or the
  reseller and not by the customer — it changes what the people there receive,
  so it belongs with whoever signed the BAA). Turning it on or off is its own
  audit entry, because "when did this become a HIPAA account, and who said so"
  is a question somebody will have to answer from the log.
- **The three leaks closed** for those accounts.
- **MFA**, and an idle timeout that actually ends a session — which needed
  sessions to exist first: a bearer token cannot be withdrawn, so signing out
  used to mean forgetting a token the server went on honouring for twelve
  hours.

- **Encryption at rest for the stored media.** AES-256-GCM, the same key as the
  credentials, sealed by the sweep that indexes each file. See §6a for the one
  thing this cannot do.
- **Retention and disposal** (§164.310(d)(2)(i)). Recordings, voicemail and the
  archive already expired; **faxes had no clock at all** and now do, per
  account. Every disposal leaves the row behind carrying the date and the
  reason, because a file that vanishes with no record is indistinguishable from
  one that never arrived.
- **Key rotation.** `scripts/rotate-key.mjs` makes a new key and re-encrypts
  every stored credential and every sealed file under it. It takes a backup
  first, runs with the portal stopped, carries on where it was if interrupted,
  and proves a stored credential opens before it finishes. Backups from before
  still open only with the old key, so keep that key bundle for as long as you
  keep them. How and when: [encryption.md §2](encryption.md#rotating-the-key).
- **Integrity.** A SHA-256 taken when the switch finishes writing; checked on
  every download, and over the estate by a sweep and by a button on the report.
  A file that no longer matches is refused, and the discrepancy is audited.
- **A compliance report**, per account, in the portal under Data protection and
  from `npm run compliance -- --account <id> --deep`. What is encrypted counted
  off the disk, what is retained and whether the sweep is keeping up, who has
  opened a recording and how often, who has no second factor, and which ways
  out are open. No score, and it does not use the word compliant about anybody.

**Still to do**, in the order I would do it:

1. **Full-disk encryption under Asterisk**, which is the only thing that closes
   the window in §6a. A deployment decision rather than code: LUKS on the
   volume holding `/var/spool/asterisk`.
2. **Adopt the emergency access procedure** for §164.312(a)(2)(ii). There is a
   draft in [break-glass.md](break-glass.md), for the owner to fill in, adopt and
   rehearse. The emergency login and the sealed envelope it needs have to exist
   before the emergency does.

None of that makes you compliant on its own. It makes the software stop being
the reason you are not.

---

## 6a. What encryption at rest does not do here

Worth reading before anybody repeats the claim to a customer.

**The portal does not write these files.** Asterisk does — MixMonitor writes
the recording, app_voicemail writes the message, ReceiveFax writes the TIFF —
so there is no moment at which this code could encrypt on the way to disk.
What happens instead is that each file is **sealed shortly after** the switch
writes it, by the sweep that indexes it. Between the switch closing the file
and the seal there is a window, usually seconds, in which the plaintext is on
disk. `MEDIA_ENCRYPTION` cannot close that window; only full-disk encryption
under Asterisk can.

What sealing does buy is everything that happens to a file *afterwards*: a
backup tarball, a copied directory, a disk sent back under warranty, an
operator with shell access and no business listening to a patient's voicemail.

**And the key is now load-bearing.** Without `SECRET_KEY` the audio cannot be
opened again — not by you, not by a restore. Set it explicitly and keep a copy
somewhere the database backup does not go; unset, one is generated into
`data/secret.key` beside the database, which puts both halves in the same
backup. The portal warns about this at boot.

## 6. What is yours and not the software's

- A signed BAA with every customer that is a covered entity, and with every
  subcontractor in §2.
- A written risk analysis (§164.308(a)(1)(ii)(A)) and the risk management plan
  that follows from it. This document is an input to that, not a substitute.
  A blank one, with what the software does already written in, is
  [risk-analysis-template.md](risk-analysis-template.md).
- Workforce training and sanctions, access authorisation and termination
  procedures.
- A breach notification procedure (§164.410) — as a Business Associate you
  notify the covered entity, generally without unreasonable delay and within 60
  days.
- Six years of retained documentation (§164.316(b)(2)).
- Physical safeguards for wherever the switch actually lives (§164.310). A
  server under a desk fails this no matter what the code does.

## 7. Features added since, and how each treats health information

- **API keys and webhooks** (Settings → Integrations): not offered to an
  account in PHI mode, and an existing key stops working the moment an
  account is switched to it. Webhooks send nothing new for such an account; messages already queued
  before the switch are dropped rather than sent. A
  key or a receiver is outside the account's agreement with you.
- **Connected services** such as a Slack channel, HubSpot, Zoho CRM, Salesforce or Zendesk: the same. An account in PHI
  mode cannot connect one, and one that was connected is told nothing more
  from the moment the account is switched ([integrations.md](integrations.md)).
- **Calling from web pages** ([browser-extension.md](browser-extension.md)): the
  same. An account in PHI mode cannot connect a browser, and one that was connected
  can neither call nor see who is calling while the account is in it.
- **Single sign-on**: relying on the identity provider's own second step
  is never allowed where this platform requires an authenticator, which
  includes every PHI account. The authenticator is still asked for.
- **Pausing a recording**: an account can let people pause a recording for
  a card number or similar. It is off by default; leave it off for an
  account whose recordings must be complete.
- **[Team chat](team-chat.md)**: off until the platform makes it available and
  the account turns it on. Messages and files are encrypted where they are
  kept on every account, read only by the people in the conversation, and never in the
  activity log. The names and topics of channels are not encrypted, so no
  patient's name belongs in one. Files are not checked for viruses. How long messages
  are kept is the account's to choose, and is for ever until it does; legal holds,
  and copies for an audit or a patient's request, are under Settings → Calls. The
  Data protection page says how many there are, how long they are kept, and
  whether any is past its date. The phone app is told that there is a message, through
  Apple or Google: the name of who wrote and the name of the channel, never a word of the message. An account that
  wants none of that turns it off under Settings → Calls → Team chat.
- **[Who is available](presence.md)**: says that a colleague is on a call and never with
  whom. The few words people write beside their name are read by everybody on the account and are not
  encrypted, so nothing about a patient belongs there.
- **Directory, sites, departments, conference rooms**: carry no health
  information themselves. A conference room's PIN is stored encrypted.
- **Support requests**: what a customer types into a support request is
  kept in the portal's database and readable by your staff. Tell PHI
  customers not to put patient details in one.
