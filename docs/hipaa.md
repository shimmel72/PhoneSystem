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

So: yes, this can be made to carry PHI. Three of the things standing in the way
are code, and I can build those. The largest one is not code at all.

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
| §164.312(a)(2)(ii) Emergency access **(R)** | **Partly** — platform operator can reach any account; no documented break-glass procedure | `middleware/scope.js` |
| §164.312(a)(2)(iii) Automatic logoff **(A)** | **Weak** — `TOKEN_TTL` is 12h with no idle timeout, so a browser left open at a nurses' station stays signed in all shift | `middleware/auth.js:6` |
| §164.312(a)(2)(iv) Encryption at rest **(A)** | **Partial** — credentials and API keys are AES-256-GCM (`lib/secrets.js`); **recordings, voicemail audio, faxes and transcripts are plaintext files** | `services/recording-store.js`, `voicemail-store.js`, `fax-store.js` |
| §164.312(b) Audit controls **(R)** | **Done, and better than most** — reads are logged, not just writes: `recording.played`, `recording.downloaded`, `voicemail.played`, `voicemail.downloaded`, `voicemail.pin_read` | `lib/audit.js`, `routes/recordings.js`, `routes/voicemail.js` |
| §164.312(c) Integrity **(A)** | **Partial** — no checksums on stored media; nothing detects a recording altered on disk | |
| §164.312(d) Person or entity authentication **(R)** | **Done** — bcrypt, single-use setup tokens, throttled sign-in | `middleware/auth.js`, `middleware/throttle.js` |
| §164.312(e)(2)(ii) Transmission encryption **(A)** | **Available, not default** — TLS + SRTP on handsets and the carrier leg, DTLS-SRTP for the app; UDP is still the default transport | `services/asterisk.js`, [asterisk-integration.md §4e](asterisk-integration.md) |
| **MFA** | **Absent.** Not named in the current Security Rule, but on every healthcare security questionnaire you will ever be sent | |

A note on where the rule is going: the Security Rule NPRM published 6 January
2025 would make encryption at rest and MFA **required** rather than
addressable. As of this writing it is still proposed and final action has
slipped — check its status rather than trusting this sentence. The direction is
not in doubt, and both are worth building for now.

---

## 4. Three things this platform does that a covered entity cannot accept

These are features working exactly as designed. They are also, for a medical
account, disclosures.

1. **Voicemail-to-SMS** (`services/voicemail-sms.js`) puts the caller's number
   and a slice of the transcript into a text message. A text is carried and
   stored by carriers you have no agreement with and lands on a lock screen
   anyone can read. This is the single most-cited failure of this kind. For a
   PHI account it has to be off — not shortened, off.

2. **Voicemail-to-email with the recording attached** (`services/voicemail-delivery.js`)
   sends the message itself to whatever address is on file, over a path that
   ends at a mail provider you may have no BAA with, and often at a personal
   inbox. The compliant shape is a notification with **no content**: "you have
   a new message, sign in to hear it."

3. **Transcription and the AI receptionist** send patient audio to a third
   party by design. Neither is wrong — they need a BAA, zero retention, and a
   per-account switch so an account without those cannot silently use them.

---

## 5. What would have to be built

In the order I would do it:

1. **A PHI flag per account**, because a platform will have some healthcare
   customers and not others, and a global switch would either cripple everyone
   or protect no one. Everything below keys off it.
2. **Turn off the leaks for those accounts**: voicemail-to-SMS refused;
   voicemail-to-email reduced to a content-free notification; transcription and
   AI receptionist refused unless the deployment has recorded a BAA with that
   provider.
3. **Encrypt stored media at rest** — recordings, voicemail, faxes — with the
   existing `lib/secrets.js` envelope, decrypted only on the way to an
   authenticated, audited download.
4. **Retention and disposal** (§164.310(d)(2)(i)): a per-account retention
   period that actually deletes, and deletes the archive copy too. Keeping a
   recording for ever is a liability, not a feature.
5. **MFA** on portal logins, and a short idle timeout for PHI accounts.
6. **Media integrity**: a hash stored with each recording, checked on read.
7. **A compliance report** in the portal: for a given account, what is
   encrypted, what is retained, who accessed PHI and when — the thing you hand
   a customer's compliance officer instead of a promise.

None of that makes you compliant on its own. It makes the software stop being
the reason you are not.

---

## 6. What is yours and not the software's

- A signed BAA with every customer that is a covered entity, and with every
  subcontractor in §2.
- A written risk analysis (§164.308(a)(1)(ii)(A)) and the risk management plan
  that follows from it. This document is an input to that, not a substitute.
- Workforce training and sanctions, access authorisation and termination
  procedures.
- A breach notification procedure (§164.410) — as a Business Associate you
  notify the covered entity, generally without unreasonable delay and within 60
  days.
- Six years of retained documentation (§164.316(b)(2)).
- Physical safeguards for wherever the switch actually lives (§164.310). A
  server under a desk fails this no matter what the code does.
