# The outbound ceiling

A cap on how many calls one account can have out at once. It is a **fraud
ceiling, not a capacity limit**, and that distinction decides every number in
it.

---

## Why the two are not the same thing

Outbound minutes are bought by the minute, so reserving outbound concurrency
costs nothing — headroom for fifty simultaneous calls is free until somebody
makes them. That is the exact opposite of inbound channels, which are prepaid
(see [voice-billing.md](voice-billing.md)).

So there is no commercial reason to set this tightly, and one very good reason
not to: **a limit that bites in normal use is a busy signal**, and a busy
signal is the worst thing a phone system can do to a paying customer.

What it is for is the other end of the distribution. A compromised extension
dialling premium-rate numbers is how a small carrier wakes up to a five-figure
bill. At the seeded deck's worst rate of 9.5¢/min, ten concurrent calls left
running over a weekend is about $2,700; uncapped, it is whatever the switch
can carry.

## What was there before

Nothing. `tenants.max_channels` sat in the table with a default of 20, and the
generated pjsip config carried the line

```
; max_channels=20 is enforced by the dialplan, not PJSIP
```

while nothing anywhere counted anything — no `GROUP()`, no `GROUP_COUNT()`, in
any generated context. A control that asserts itself in a comment and does not
exist is worse than no control, because it is the one you stop checking. That
comment is gone; the ceiling is real.

---

## The rule

> **The ceiling is never below what the account plausibly needs.**

```
need     = seats × 0.15 + 1.5 × √(seats × 0.15)     square-root staffing
derived  = max(FLOOR, ceil(need × MULTIPLE))
ceiling  = max(derived, max_channels)
```

| Knob | Env | Default | Why |
|---|---|---|---|
| Multiple over need | `OUTBOUND_CEILING_MULTIPLE` | 3 | Too generous costs money in the tail and is bounded; too tight loses a customer and is not. Err toward the recoverable failure. |
| Floor | `OUTBOUND_CEILING_FLOOR` | 10 | A two-seat office works out at 4, and 4 refuses an owner who conferences while the fax dials. |
| Per-seat peak | `CONCURRENCY_PER_SEAT` | 0.15 | The usual mixed-office planning figure. |

**`max_channels` can only raise the ceiling, never lower it.** That looks like
ignoring the operator and is deliberate: the column defaults to 20 on every
account this portal has ever created, so honouring it literally would cap a
hundred-seat account at 20 when it needs about 21 at peak — and the failure
would arrive as busy signals at that customer's busiest hour, with a column
nobody remembers setting as the cause. To sell a smaller plan, sell fewer
seats.

Worked examples, all with `max_channels` at its default 20:

| Seats | Needs at peak | Ceiling | Why |
|---|---|---|---|
| 2 | 1.1 | 20 | floor would give 10; the column raises it |
| 10 | 3.3 | 20 | derived 11; the column raises it |
| 100 | 20.8 | **63** | 3× need — the column would have capped it at 20 |

## What a refusal does

```
exten => ceiling,1,NoOp(Outbound ceiling of 63 reached for Grown)
 same => n,Verbose(0,Skyway: tenant-3 (Grown) hit its outbound ceiling ...)
 same => n,Congestion(5)
 same => n,Hangup(34)
```

Cause **34, no circuit available**. The caller hears fast busy — what running
out of lines has always sounded like — and anything retrying upstream treats it
as temporary rather than as a number not worth dialling again.

`Verbose(0)` so it appears without anybody having raised logging first. Hitting
this is either fraud in progress or a ceiling set too low, and both want
somebody looking today. A refusal that only surfaces as a customer complaint is
how the whole control gets switched off instead of corrected.

The channel joins the group **before** the count is read, so two calls arriving
together cannot both see the figure from before either of them joined — which
would admit N+1 under exactly the burst the ceiling exists to catch. There is a
test for the ordering.

## Seeing it

`GET /tenants/:id` carries `outbound_ceiling`, with the arithmetic that
produced it:

```json
{ "ceiling": 63, "seats": 100, "need": 20.8, "derived": 63, "configured": 20,
  "reason": "63 = 3x the 20.8 calls 100 seat(s) need at peak" }
```

Derived rather than stored, so it moves with the seat count on its own: an
account that doubles in size does not need anybody to remember a column.

---

## This is the smaller of your two limits

**Telnyx caps concurrent outbound calls at the account level, and the default
is 2.** Level 2 verification raises it to 10; beyond that you email support,
and up to 100 is routine. There are two further limits below it: the outbound
voice profile's Channel Limit, and the SIP connection's channel limit for
outbound calls. Exceeding any of them returns a 403 and the call never leaves.

None of that is visible from this portal, and the ceiling here is irrelevant
while the carrier's is lower. **Raise the Telnyx limits first**, then let this
one be the thing that actually binds — it is the only one of the four that
knows which customer a call belongs to.

## Not yet done

The ceiling refuses calls but nothing alerts on it. The `Verbose(0)` line is
in the Asterisk log and nowhere else, so today you find out by reading logs or
by a customer telling you. An account hitting its ceiling is exactly the event
worth an email, and it is not wired to one.
