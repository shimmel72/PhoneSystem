# STIR/SHAKEN, know-your-customer and robocall mitigation: where this platform stands

> This is a written position for the operator, not legal advice. Every
> statement marked **Confirm** is something to check with Telnyx in writing
> and with a telecommunications lawyer before relying on it.

## Who signs the calls

STIR/SHAKEN is the system that lets the carrier at the far end check that a
caller ID was really entitled to be used. The *originating* provider signs
each call with an attestation level:

- **A (full)** — the provider knows the customer and knows the customer is
  entitled to the number.
- **B (partial)** — the provider knows the customer but cannot vouch for the
  number.
- **C (gateway)** — the provider only knows where the call came in.

This platform does not hold its own STIR/SHAKEN certificate (an SPC token from
the Policy Administrator). **Telnyx signs the calls** that leave through it.
The platform's part is to make sure each call presents a number the account
really holds, so that Telnyx can give it the best attestation:

- Every outbound call presents one of the account's own numbers. A line set to
  present a number the account no longer holds falls back to the account's
  main number instead (`services/caller-id.js`, `presentedBy`).
- A transfer out of a menu presents the account's number, never the original
  caller's (`services/asterisk.js`, the `external` destination).
- Numbers on the **do-not-originate list** (Traceback & trust page) are
  refused by the switch before the call leaves.

**Confirm with Telnyx:**

1. That calls from your Telnyx account presenting a number on that same
   account are signed with **A** attestation, and what Telnyx requires of you
   (its own know-your-customer check of your business) for that to happen.
2. What attestation calls get when they present a number ported in but not yet
   complete, or a number not on your Telnyx account at all (B or C).
3. Whether Telnyx signs calls on your behalf under its own certificate (the
   usual arrangement for a reseller of its service) and that this satisfies
   your obligation, or whether you must obtain your own SPC token. This depends
   on whether you are a voice service provider in your own right in the FCC's
   eyes — **confirm with a lawyer**.

## Know your customer

Each account carries a know-your-customer record (on the account's edit
screen): the legal business name, its identifier (an EIN or state
registration, stored encrypted, only the last four digits shown), a contact,
notes on what was checked, and which member of platform staff marked it
verified and when. Changing the business name or identifier after verification
removes the verification.

Optional: **Traceback & trust → Verify before international calling**. When
on, accounts created from that moment cannot dial abroad until they are
verified. It is off by default and never affects an account that existed
before it was switched on.

**Confirm with a lawyer** what the FCC's rules expect you to collect and keep
for your customers (47 CFR 64.6305 asks providers to describe their
know-your-customer procedures in the Robocall Mitigation Database).

## Traceback

The Industry Traceback Group (ITG) and carriers send traceback requests: "a
call presenting this number reached this person at this time; who placed it?"
The FCC expects a response within 24 hours. The procedure is in
[traceback-runbook.md](traceback-runbook.md); the tool is **Traceback & trust**
in the portal (platform staff only).

## Do-not-originate list

Staff add numbers one at a time or import a list. Sources worth importing:

- The **ITG Do-Not-Originate list** (numbers of government agencies, banks and
  others that never place calls), available to providers who register with the
  ITG.
- Numbers named in traceback requests as spoofed.
- Your own inbound-only numbers (for example, a support line that never dials
  out).

Emergency calls (911, 933, 988, 711) never pass this check: they leave by
their own route before it.

Limits worth knowing:

- The list holds up to **5,000 numbers**. It is compiled into the switch's
  dialplan, and Asterisk's reload slows sharply beyond a few thousand exact
  numbers. Adding past the limit is refused with that reason. A full
  industry list larger than this needs a lookup the switch does at call time
  (not built yet); import the numbers that matter most to your customers.
- A call **forwarded** out of the platform keeps the original caller's number
  and is not checked. Ordinary outbound calls, transfers out of a menu and
  211/311/511/811 are.

## What is not done here

- The Robocall Mitigation Database filing, the FCC Form 499 and any state
  registrations are the operator's own filings.
- Analytics-based blocking of *inbound* calls is the spam filter
  (`services/spam.js`), which relies on the verification result Telnyx passes
  in; it is a separate feature. The switch could not read that result until
  December 2026, so an account that already had the filter on keeps every
  caller it had: a call that fails verification rings, labelled, until somebody
  saves the filter's settings again, and only then is it refused or sent to
  voicemail if that is what they say. A failed verification is not proof of a
  false number: a phone company with a certificate fault gives it to all its
  customers' calls. For the same reason a new filter lets them ring, labelled.
