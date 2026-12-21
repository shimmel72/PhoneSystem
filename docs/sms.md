# Texting, on Telnyx

(Two-way business texting and 10DLC registration, built on this outbox, are
in [texting.md](texting.md).)

Every text this platform sends — voicemail notifications, second-factor codes,
whatever comes next — goes through one place, on one carrier.

---

## The shape

```
  caller                    services/sms.js                 the carrier
  ──────                    ───────────────                 ───────────
  voicemail-sms.js  ──┐
                      ├──►  sendSms()  ──► sms_provider ──►  Telnyx
  lib/mfa-sms.js    ──┘         │                              │
                                ▼                              │
                          sms_messages                         │
                          (the outbox)  ◄──── message.finalized┘
                                              (routes/webhooks.js)
```

`sms-provider.js` is the driver and knows only how to hand a message to Telnyx.
Everything above it is `sendSms()`, and everything that sends a text goes
through it.

## Why one path and not a `driver.send()` per caller

Three things that only show up once there is more than one sender.

**A text that vanishes leaves no trace otherwise.** `POST /messages` answering
200 means Telnyx accepted the message, not that a handset buzzed. A US long
code that is not registered for messaging accepts every send and delivers none
of them — indefinitely, with a 200 each time, and indistinguishable from a
customer who did not look at their phone. `sms_messages` is what turns that
into a row that says `sent` and never `delivered`.

**The destination is a spending decision.** Every send is billed, and an
endpoint that texts an arbitrary number on request is the shape of SMS pumping
fraud. The rules that stop it have to sit somewhere every sender passes.

**Not every message may be written down.** A second-factor code stored in the
outbox would be a live credential in the database and in every backup taken
during the ten minutes it is worth stealing. So `redactAs` exists: those rows
store a description and set `redacted = 1`.

## Configuration

```
SMS_PROVIDER=telnyx           unset means telnyx wherever TELNYX_API_KEY is set
TELNYX_API_KEY=...
TELNYX_MESSAGING_PROFILE_ID=  lets Telnyx pick a number from the pool
SMS_FROM_NUMBER=              the platform's own, when no account owns the text
```

Leaving `SMS_PROVIDER` unset resolves to Telnyx when a key is present.
`simulated` and `off` are explicit choices and are always honoured as written,
which is what keeps a test rig and a demo from texting anybody. Preflight says
so loudly if production is running `simulated`.

**Which number a text goes out from** is resolved per account: the account's
own DID marked for messaging first, then `SMS_FROM_NUMBER`, then the messaging
profile's pool. The account's own comes first because a customer should see a
number they recognise — and because US carriers filter on the sender, so one
long code carrying every account's traffic is the one that gets blocked.

A staff login has no account number to fall back on, which is why the preflight
warning about having neither `TELNYX_MESSAGING_PROFILE_ID` nor
`SMS_FROM_NUMBER` matters more now than it did: without one of them, no staff
member can be texted a second-factor code at all.

## Delivery receipts

Point the Telnyx messaging profile's webhook at `/api/webhooks/telnyx` — the
same endpoint the porting and number events already use, with the same Ed25519
signature check in front of it.

| Event | What it means |
|---|---|
| `message.sent` | it left Telnyx |
| `message.finalized` | the carrier's verdict — the one that matters |

Neither is promised in order, so a late `sent` cannot walk a `delivered` row
backwards. A status the mapping does not recognise leaves the row alone rather
than guessing: an unmapped value turning a delivered message into a failed one
is worse than knowing nothing.

A receipt naming a message with no row is logged and ignored, never inserted.

---

# A second factor by text

## Read this part first

**This is weaker than the authenticator app, and not by a little.**

A TOTP secret lives on a device somebody physically holds. A phone number lives
at a carrier, and a carrier will hand it to whoever convinces a shop assistant
they are you. That is a SIM swap; it costs an attacker a fake ID and twenty
minutes, and it is the most common way a texted second factor is defeated. NIST
has discouraged SMS as an out-of-band authenticator since 2016 for exactly this.

So it is an **additional channel**, never a replacement:

| | May use a texted code | Must have the app |
|---|---|---|
| Every portal login (`MFA_REQUIRED`, default on) | beside the app | **yes** |
| PHI (`phi_mode`) | beside the app | **yes**, and cannot be exempted |
| An ordinary account with `MFA_REQUIRED=false` | yes, alone or beside the app | no |

An account that is *made* to have a second factor is one where a SIM swap would
be a breach. Letting a texted code satisfy that requirement would trade the
control for a convenience — so `/auth/login` returns `mfa: 'enrol'` for those
accounts until an authenticator is enrolled, whatever number is on the row, and
`/auth/mfa/sms/remove` refuses to take away the last factor.

Since an authenticator is now required of every portal login by default, **a
texted code is in practice always the second channel and never the only one.**
`requiresStrongFactor()` delegates to `mfaRequirement()` rather than restating
the rule, so the two cannot drift — when it did mirror the logic by hand, the
requirement went platform-wide and this file kept reading `MFA_REQUIRE_STAFF`,
which would have quietly let a texted code stand alone for everybody.

The Settings page says this to the person choosing, in those words. Somebody
picking between the two is making a security decision and should be able to
make it knowingly.

## What a code is

Six digits from `crypto.randomInt` — not `Math.random()`, whose internal state
can be recovered from a handful of outputs, and the outputs here are handed to
whoever asked. Stored as a SHA-256 digest and never in the clear, for the same
reason the backup codes are: anybody who can read the database can read that
table, and a live code sitting in it is a working second factor.

**Attempt-limited, which is what makes six digits a factor at all.** A million
combinations is unguessable by a person and about four minutes for a script, so
five wrong answers spend the row exactly as if it had been used — including the
real code. Without that, a ten-minute code with no attempt ceiling is a short
password.

Single use, ten minutes, and superseded by the next one.

## What stops it becoming a bill

Every send costs money, so "send me a code" is an endpoint somebody can turn
into an invoice. Four things, all load-bearing:

1. **The number is never taken from the request.** A login code goes to the
   verified number on the account, full stop. `sendCode()` ignores `to` for
   `purpose: 'login'`, and there is a test that reintroducing that would fail.
2. **Sending needs the password.** Codes go out on a half-signed-in session, so
   bcrypt has already been paid before a message can be caused.
3. **North America only** (`services/sms.js`), which is where nearly all
   fraudulent termination revenue is not.
4. **A cooldown and a daily ceiling per account.** Forty clicks of "resend" is a
   person being impatient; it is also forty messages.

A refused resend deliberately does **not** spend the code already in flight —
otherwise pressing a throttled button would invalidate the digits somebody is
in the middle of typing.

Note the destination rule is *wider* than the outbound voice rule, which allows
only the US area codes the rate deck prices. Refusing a Canadian mobile a
second-factor code would be a lockout, and a lockout is the most expensive
failure an MFA system has — while the message costs a fraction of a cent.

## Enrolling

Two steps, and the second cannot be skipped: **the number is not stored until a
code sent to it comes back.** A number saved on the strength of somebody typing
it correctly is a lockout waiting for a transposed digit, discovered on the
morning that person is signing in from a hotel.

```
POST /auth/mfa/sms/start    { number }   → texts a code, stores nothing
POST /auth/mfa/sms/confirm  { code }     → stores the number, enables the channel
POST /auth/mfa/sms/send                  → a login code, to the stored number
POST /auth/mfa/sms/remove   { password } → forgets it
POST /auth/mfa/verify       { code }     → accepts TOTP, a texted code, or a backup code
```

`/auth/mfa/sms/confirm` issues backup codes **when the account has none** —
which, with the requirement on, means never, since the authenticator path has
already handed them out. It stays for a deployment running `MFA_REQUIRED=false`.
Somebody whose only factor is a texted code is one lost number away from being
locked out of their own phone system; the authenticator path has handed these
out at enrolment since it shipped and this one now does the same. An account
that already has codes keeps them — issuing fresh ones would silently
invalidate the card in somebody's drawer.

`/auth/mfa/verify` is still the single place a factor is accepted. All three
kinds are checked there, and every failure gets the same sentence, so the form
cannot be used to learn whether a guess was close.

The number is shown as its last four digits and nowhere in full — on the
screen, in the API response, and in every audit line. A settings page carrying
the whole number is a shopping list for the SIM swap this section is about.

## Configuration

```
MFA_SMS=true                 false disables the channel entirely
MFA_SMS_TTL_MINUTES=10
MFA_SMS_MAX_ATTEMPTS=5       five wrong answers spend the code
MFA_SMS_RESEND_SECONDS=60
MFA_SMS_DAILY_LIMIT=10       per account
MFA_SMS_RATE_LIMIT=5         per minute, per session, on the route
MFA_CODE_RETENTION_DAYS=30
```

## What has actually been run

Everything above is exercised against the **simulated** driver — 38 tests,
including the end-to-end sign-in with a texted code read out of what the driver
printed. Each of the security properties was checked by reintroducing the bug
and confirming the test failed: a login code honouring a destination from the
request, a code surviving its attempt limit, a throttled resend spending the
live code, the outbox storing a secret it was told to redact, a late receipt
walking a delivered row backwards, and a texted code satisfying a requirement
that demands the app.

**Nothing has run against a live Telnyx account.** In particular: no real
message has been sent, no delivery receipt has arrived from Telnyx, and the
`message.sent` / `message.finalized` payload shape is taken from their
documentation rather than from a delivery observed here. Point the messaging
profile's webhook at the endpoint, send one text, and check
`sms_messages.status` reaches `delivered` — that is the one test that cannot be
written from this side.
