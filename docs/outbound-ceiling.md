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

## The alert

Every refusal is recorded. **At most one email per account per hour** goes out.

That second half is the whole design. A compromised extension dialling flat
out hits the ceiling on every attempt, hundreds of times a minute — emailing
each one produces a mailbox nobody can read, and the reliable consequence is a
filter rule, after which the alert fires forever and is never seen again. That
is the same silent failure as having no alert, reached by a different route and
harder to notice.

So the email carries the **count over the window** rather than describing one
call: *"412 calls refused in the last 60 minutes"* is the fact that separates
fraud from a busy Tuesday, and no single refusal can tell you which you have.
It also lists the numbers dialled, which is what actually identifies a theft.

The message gives **both readings and asserts neither**, because the portal
cannot see which one it is:

- *Fraud* — high count in a short window, numbers nobody at that account would
  call, refusals outside working hours. Suspend first, ask later.
- *A ceiling set too low* — modest count in business hours, ordinary numbers.
  Raise `max_channels`.

Raising the ceiling during the first case is the expensive mistake, so the
message says so.

### How it gets there

The dialplan raises `UserEvent(OutboundCeiling, ...)` and the portal's existing
AMI listener picks it up — the same path `CallQuality` and `PushWake` already
use. Not `CURL()` or `System()` from the dialplan: those block the channel on a
network round trip while somebody is waiting to hear something, and they would
need portal credentials sitting in a generated config file. The UserEvent costs
the channel nothing.

`recordCeilingHit` **never throws**, and there is a test that breaks the
database to prove it. It runs on the AMI event loop, where an exception takes
down the handling of every other event on the connection — registrations
included. A failed alert must not cost the portal its view of which handsets
are up.

### Who hears

The reseller who sold the account (`resellers.support_email`), then the
platform (`ALERT_EMAIL`, falling back to `MAIL_FROM`). Deduplicated, so a
platform that is its own reseller does not send twice.

**Never the customer.** They cannot act on either cause — they do not set the
ceiling, and if this is fraud they may be the compromised party. Telling them
first turns an investigation into an argument.

| Knob | Env | Default |
|---|---|---|
| Minutes between emails per account | `CEILING_ALERT_COOLDOWN_MIN` | 60 |
| Where platform alerts go | `ALERT_EMAIL` | falls back to `MAIL_FROM` |

### Seeing it

`GET /platform/ceiling-hits?minutes=1440` — which accounts hit their ceiling,
how often, and what they were dialling. The screen behind the email, so
deciding whether to suspend a customer does not require shell access to read
the Asterisk log.

---

## Where an account may dial

Separate from the ceiling, and the two work together: the ceiling bounds *how
many* calls at once, this bounds *where* they go.

**"Block international" is three rules, and the one that gets missed is the
one that gets used.**

A call to Jamaica is dialled `1 876 …` — eleven digits, no `011`, identical at
the keypad to a call to Denver. A platform that blocks `011` and stops there
has bolted the front door and left the side one open, and NANP Caribbean
numbers are the classic toll-fraud destination for exactly that reason.

So there are three gates, checked on the **normalised** number (`+E.164` after
`normaliseLines`, so one rule covers ten digits, eleven, `011` and `+` alike):

| | Blocked unless | Hangup |
|---|---|---|
| `011…` and `+<not 1>` | `international_enabled` | 21, call rejected |
| `+1` into a NANP country not on the allow-list | `international_enabled` | 21 |
| `+1900` / `+1976` premium | `premium_enabled` | 21 |

Cause **21, call rejected** — a deliberate refusal by policy. Not 34
(congestion), which says *try again later* and invites a retry loop against a
number that will never be allowed.

The caller hears "your call cannot be completed as dialed", from Asterisk's
core sounds. It is early media, so the call is not answered and not billed. The
exception is an account whose calls are answered by its recording notice before
the check is made: the caller's own phone then shows a short answered call, but
nothing went to the carrier, and the call record says `FAILED`, no seconds, no
charge. The record has the number that was dialled, not the name of the refusal.
The refusal is in the account's activity log as `call.refused`, with the number,
the phone and the reason — the same phone and number once in ten minutes, and at
most sixty an hour per account, so a stolen password does not fill it.

**Until December 2026 none of these gates refused anything.** The step that
puts a number in `+E.164` ended by jumping to the Dial, past the checks, and
the two regular expressions were ones Asterisk could not read (`\+` in the
dialplan loses its backslash). The daily-limit block below relied on the same
gates and did not block either. `server/test/dial-permissions-switch.test.js`
rings the numbers on a real switch, by every route a call can leave.

#### Before the update that makes these work

An account with international off that has been ringing Canada every day will
find those calls refused. The call records already say which accounts those are:

    sudo node /opt/phonesystem/app/scripts/newly-refused.mjs

`update.sh` prints the same list before it pushes the configuration, and the
doctor shows it as *Calls now refused* for as long as there are such calls in
the last 60 days and the account is still not allowed to make them. Menus, ring
groups, receptionists and extensions that send callers to such a number are on
the list as well, whether or not anybody has rung lately: there it is the
customer's own callers who would find out. For each account: turn international
on (*Switching it on later*, below), add the area code to `NANP_ALLOWED` for
everybody, or leave it and tell the customer.

To see it **before** updating, run the new script from a copy beside the live
code. It reads the live database and changes nothing. The two git commands run
as the account that owns the code, because git refuses anybody else, and the
database is worked out from `server/.env` as the portal does it. One line after
the other, in one terminal:

    cd /opt/phonesystem/app
    OWNER="$(stat -c %U .)"
    sudo -u "$OWNER" -H git fetch origin main
    sudo mkdir -p /tmp/ps-look
    sudo -u "$OWNER" -H git archive origin/main server/src server/package.json scripts | sudo tar -x -C /tmp/ps-look
    sudo ln -sfn /opt/phonesystem/app/server/node_modules /tmp/ps-look/server/node_modules
    sudo ln -sfn /opt/phonesystem/app/node_modules /tmp/ps-look/node_modules
    sudo ln -sfn /opt/phonesystem/app/server/.env /tmp/ps-look/server/.env
    DB="$(sudo node --input-type=module -e 'await import("/tmp/ps-look/server/src/lib/env.js"); const { databasePath } = await import("/tmp/ps-look/server/src/lib/db-path.js"); console.log(databasePath(process.env, "/opt/phonesystem/app/server"))' | tail -n 1)"
    sudo env DB_PATH="$DB" node /tmp/ps-look/scripts/newly-refused.mjs
    sudo rm -r /tmp/ps-look

If it says there is no database, `DB_PATH` is set by the service rather than in
`server/.env`: `systemctl cat phonesystem` shows it. Put that path in place of
`$DB` in the line before the last.

Also refused now is a `+` followed by ten digits: `+2125550123` is a number in
Morocco, not New York. The `+` belongs in front of the `1`.

Every way out goes through the same check: a desk phone, the app, a browser
phone, a shared desk, forwarding and find-me, a menu option, an extension
pointed at an outside number, a transfer, click-to-call, and forwarding set on
the handset itself. A **fax** goes to the carrier over its API and never
through the switch, so the portal applies the same rules before handing it
over, and says why when it refuses.

**911, 933, 988 and 711 have entries of their own on every account**, plain and
with the `+` or `+1` some phones add, on accounts whose calling is on hold as
well. `+911` and `+1911` jump to the entry for `911`, so they take the emergency
route with the phone's registered address and the on-site notice, exactly as
`911` does. (Until December 2026 `+911` left like an ordinary call, with
neither.) `1911` without the plus is not one of them and calls nobody unless the
account has that extension: it is how 19115 begins on a phone that sends one
digit at a time, and one key too many after 191. No check, ceiling or block is
in the way of the others.

**`*67` in front of a number** places that one call without showing whose it is.
It is the same call in every other way: the same check, the same ceiling and
daily limits, the same recording. The carrier is still told the real number, in
`P-Asserted-Identity` with `Privacy: id` beside it, because it signs, bills and
traces the call by it; `From` says anonymous. In front of 911, 933, 988 or 711
the code is ignored: they go to the entry for the number itself, with everything
that sends, on a phone kept for emergency calls as well. The code works for
outside numbers only; with an extension behind it nothing is dialled.

*Confirm it once on your own carrier.* Dial `*67` and the number of a mobile you
have in your hand. It should ring and say Private, or No caller ID. If it shows
your number, or the call is refused, ask the carrier whether it honours
`Privacy: id`; with Telnyx, look at the caller ID override on the SIP connection
first. A toll-free number sees who is calling whatever was asked for. That is so
on every network.

What follows a semicolon is not part of a number: `+12125550123;ext=123`, which
some softphones make out of a link, rings `+12125550123`.

A handset may forward its calls to a number and to nothing else. Asterisk also
accepts a dial string in a phone's redirect (`PJSIP/18765551212@trunk-1`),
which would go round every check; such a call is cancelled as soon as it is
placed and recorded as `call.refused` with the advice to change that phone's
password. It cannot be stopped from being placed, only taken back at once.
That holds for a phone rung by another caller, and for one the switch rings by
itself: click-to-call, a page, a supervisor listening in, and the 911 alert,
where the other phones go on ringing.

Premium has its own flag on purpose: those are US numbers, and turning
international on later must not quietly turn 1-900 on with it.

### The allow-list, and why Canada is not on it

`NANP_ALLOWED` in `lib/dial-permissions.js` is an **allow-list, inverted by the
dialplan** — not a block-list. New area codes are assigned every year, and a
block-list admits each one as domestic the day it comes into service. That is
the wrong direction for a rule whose failure mode is an unpriced call. An
allow-list refuses the unknown, which is a support call rather than a bill.

The list is checked against the numbering plan administrator's report,
<https://reports.nanpa.com/public/npa_report.csv> (last read with file date 25
December 2026). Every code it gives a US state or DC is on the list, and so are
the three assigned but not yet open (451 NC, 565 GA, 761 KY). Sixteen were
missing: 357, 369, 451, 457, 465, 471, 483, 565, 621, 729, 738, 748, 761, 771,
837 and 861. 710, the US Government's emergency-priority number, is on it too.
**Read the report again once a year**: a code that is missing is a city your
customers cannot ring.

What is on it is decided by the **rate deck, not by geography**. Telnyx's
United States trunking deck prices the 48 states, Alaska, Hawaii, toll-free
and the US Virgin Islands (4.5¢/min) — and nothing else.

**US toll-free numbers (+1 800, 833, 844, 855, 866, 877, 888) can be dialled
by every account**, international or not. They were missing from the list
until December 2026, so they were refused as if they were abroad.
**International toll-free stays off by default**: another country's freephone
number (+44 800…, the global +800 range) is an international call like any
other, refused until international calling is switched on for the account.

**Canada, Puerto Rico and Guam are not in it.** However domestic they feel,
there is no priced rate, and selling unlimited calling to a destination whose
cost you do not know is the mistake the pricing model exists to prevent. Add
their area codes to `NANP_ALLOWED` once you hold a deck that prices them; that
is the whole change.

### Switching it on later

**Accounts**, *Edit*, *Where this account may call*: a switch for international
and one for premium-rate calling, for a reseller administrator or the platform
(`PATCH /tenants/:id` with `international_enabled` or `premium_enabled`).
Upstream roles only — deliberately absent from the customer-editable list,
because what an account may dial decides what it can cost, and a permission
the party being billed can grant themselves is not a control.

An account with a permission granted carries **no gate at all** in its
context. A check that is always open should not cost every call an evaluation.

### A carrier that is sent numbers as dialled

With `OUTBOUND_DIAL_FORMAT=raw` the carrier gets exactly what was keyed. The
checks are made all the same, on a normalised copy of the number that is looked
at and never dialled. (They used to be skipped.) A number of seven digits or
fewer is passed on as it always was.

---

## A daily limit on international and premium calling

The ceiling caps how many calls run at once. Toll fraud usually stays under
it: a stolen password dialling expensive countries a few calls at a time, all
night. What catches that is the day's total, so each account also has a daily
limit on **international and premium** calling, counted from finished calls
in the account's own time zone.

Only calls that got through are counted. One the switch refused, or that the
carrier could not place, is filed as `FAILED` with no seconds; the panel and the
email say how many of those there were, apart. (Until December 2026 they were
counted as calls made: an account that may not call abroad was shown "3
international calls today" when all three had been refused.)

**On by default: the alert.** At **80%** of the limit, and again when it is
passed, the reseller's support address and the platform's alert address
(`ALERT_EMAIL`) are emailed — once each per account per day. The default
limit is **$50 or 120 minutes a day**, whichever comes first.

**Off by default: the block.** Turned on — for the whole platform with
`TOLL_AUTO_BLOCK=on` in `server/.env`, or for one account on its edit screen
(*International calling limit*) — an account past its limit has its
international and premium calling switched off. Nothing else changes:
domestic calls and **911, 933, 988 and 711 are never limited or blocked**;
they are routed before the dial permissions are looked at, and the block only
closes those two gates. The configuration of an account that is not blocked
is exactly what it was.

**Unblocking** is for a reseller administrator or the platform: open the
account in **Accounts**, *Edit*, *International calling limit*, **Unblock**.
It is recorded in the activity log (`international.unblocked`, as the block
itself is as `international.blocked`), and the account is not blocked again
for the rest of that day — somebody looked and decided.

The same section sets an account's own limits (blank means the platform's;
0 means none of that kind) and whether it blocks. The platform's own
figures are at **Traceback & trust**, *Daily calling limits*. They can be in
`server/.env` instead, and then the file is what counts and the page says so. All
optional:

```
TOLL_DAILY_LIMIT_DOLLARS=50
TOLL_DAILY_LIMIT_MINUTES=120
TOLL_ALERT_PERCENT=80
TOLL_AUTO_BLOCK=off
```

What counts: outbound calls to numbers outside the priced North American
list (which includes Canada and the Caribbean, as the dial permissions do)
and to 900/976. Toll-free numbers never count. It counts calls when they end,
from their call records, on the day they started, so it stops the *next*
call, not one already in progress. A menu or receptionist option that sends
callers to an outside number is recorded as an inbound call and is not
counted; a blocked account cannot place those either. The dollar figure is
only as good as the rate deck — a destination with no rate costs $0, and only
the minutes limit applies to it. A number is priced as the number that was rung,
however it was dialled: the deck has no `011`, so until December 2026 a call
dialled that way counted as $0 here. The call record says the same for a call that
started after the portal was updated; an earlier record is left as it is, and only
counted here at the right price (see *Which number a call is priced by* in the
README). The block holds whatever
`OUTBOUND_DIAL_FORMAT` is, and stops faxes to the same places.

Every account, blocked and restricted ones included, has entries of its own
for 911, 933, 988 and 711 in its outbound context that go straight to the
carrier, so a forward or a menu option that sends one of those numbers there is
never caught by the dial permissions or the ceiling.
(A restricted account's entries used to run through both, which refused them
when international calling was off.)

## A daily limit on every outside call

The limit above does not see a stolen password used inside the country:
thousands of minutes to conference and chat lines that share the takings, or a
night of calls to one expensive rural exchange. So there is a second total over
**every call to an outside number**, in minutes and in what the calls cost at the
platform's own rates (`server/src/services/spend-guard.js`). International and
premium calls count in both.

**On by default: the alert**, at 80% and past the limit, once each per account per
day, to the reseller's support address and `ALERT_EMAIL`. **Off by default: the
block.** An update turns no blocking on for anybody.

**The figure.** Until somebody saves one, a *starting figure* is used: three times
the busiest day any account has had in the last 60, and never less than $50 and
1,000 minutes. **Traceback & trust**, *Daily calling limits* shows it, with the
account and the day it came from, and *Fill in the starting figure* puts it in
the boxes to be saved or changed. Today is left out of it, and so is a day that
was over the limit when it happened. **A starting figure only warns.** With
blocking on, an account is stopped at a figure a person saved, for the platform or
for that account, and at nothing else.

An account can have figures and a choice of its own: **Accounts**, *Edit*, *Limit
on all outside calls* (a reseller administrator or the platform). Blank follows the
platform; 0 is no limit of that kind.

**What a block does.** Calls to outside numbers are refused with "cannot be
completed as dialed", by whatever road: a phone, the app, a forward, a mobile rung
with a desk phone, a menu, a transfer, click-to-call, and a fax. It is one check in
the account's outbound context. What always works:

- **911, 933, 988 and 711** (with a `+`, a `+1` or a 9 in front as well), and 211,
  311, 511 and 811. They have entries of their own that do not reach the check;
- US toll-free numbers;
- extensions, voicemail, and everybody who rings in, **except where the call is
  sent on outside**. An extension that forwards outside rings its own phone and
  then its voicemail. An extension that *is* an outside number has no phone, so the
  caller is put through to its mailbox; without a mailbox, and at a menu option or a
  fallback that leads outside, the caller hears that the call cannot be completed.
  An account on hold for an unpaid bill does the same.

If the number a dispatcher would ring back after a 911 call leads to such an
extension, **Emergency** says so while it lasts. The number that 911 is shown does
not change: the carrier has the phone's address under it.

The account's administrators are emailed when it happens, without what the calls
cost, and their home page says it for as long as it lasts. It lasts **until a
reseller administrator or the platform presses Unblock** in the same place, not
until midnight. After that the account is not stopped again that day. Both are in
the activity log (`outside_calls.blocked`, `outside_calls.unblocked`). To say
something of your own to the callers, put a recording at `custom/calling-stopped`
in the sounds directory.

**What counts.** Calls that got through, on the day they started in the account's
own time zone, **added when the call ends**: it stops the next call, not the one in
progress. A forward, and a mobile rung beside a desk phone, count once each. A
caller who rings in and is sent on outside by a menu or a receptionist counts too,
from the moment the menu answered, because the switch keeps one record for the
whole call. The record stays an inbound call and the customer is not charged for it
(`cdrs.sent_out` has the number it went on to). Those are counted from this update
on; earlier records do not say. Toll-free numbers and the three-digit services
never count.

Settings, all optional, and each comes before what is saved in the portal:

```
SPEND_DAILY_LIMIT_DOLLARS=
SPEND_DAILY_LIMIT_MINUTES=
SPEND_AUTO_BLOCK=off
```

`TOLL_ALERT_PERCENT` is the threshold for both limits.
`server/test/spend-guard-switch.test.js` makes the calls on a real switch, counts
them, and then rings everything that must still connect.

### Voicemail PIN guessing

A mailbox can be opened from any telephone: `*` at a greeting or a menu asks
which one and for its PIN. Three wrong PINs end the call, and the wrong ones are
**counted from one call to the next** (`server/src/services/mailbox-lock.js`):

- **Ten wrong PINs in an hour lock that way in for 15 minutes.** The next lock is
  30, then an hour, two, and four at the most. A day without one starts again at
  15 minutes. While it is locked a caller hears "We're sorry. Please try your call
  again later", before any PIN is asked for, and the right PIN is no use either.
- **Two counts for each mailbox.** `*97` from the mailbox's own line has one to
  itself. Everything else, which is `*98`, `*98` with a number after it and `*`
  at a greeting or a menu, shares the other. So somebody guessing from outside
  cannot lock a person out of their messages on their own phone.
- **The portal and the mobile app are never locked**, messages are still taken,
  and nothing else about the mailbox changes.
- The person is emailed once for a run of locks (and again if it is still going on
  after a week), at the address they sign in with, or the one the mailbox sends
  to. A mailbox that is nobody's goes to the account's administrators. Each lock
  is in the activity log as `voicemail.locked`.
- To lift one: **Voicemail**, *Mailboxes*, **Let in again**
  (`POST /voicemail/boxes/:id/unlock`, an administrator of the account or whoever
  sells to it). Giving the mailbox a new PIN lifts it as well.

The switch does not say how many PINs a caller keyed who hung up before the third,
so that is taken from how long they were at the prompt: as many as there was time
for, or on the person's own line one or two. No more than three calls can be at
one mailbox's PIN prompt at a time.

The lock is a time in the switch's own database (`database show vmlock`), so it
holds while the portal is being restarted. The counting is done by the portal:
while it is down, a caller has three tries a call and no more is remembered.
Signing in to a hot desk with a voicemail PIN has its own count and its own lock,
as before.

It is a count for each mailbox, not each caller. Somebody trying the same few
PINs on every mailbox in turn is not slowed by it; what stops that is that the
portal refuses the PINs people guess first.

A mailbox with no PIN at all cannot be opened by telephone. Until December 2026 it
could, by anybody and without being asked: the file said `-`, which Asterisk reads
as "no PIN needed" and not as a PIN nobody can key.

---

## Not yet done

Nothing alerts on a *near miss*. An account running at 80% of its ceiling for
an hour is about to start getting busy signals, and nothing says so until it
does. The data is there (`outbound_ceiling_hits` plus the live channel count);
the watcher is not.

The ceiling also still needs its Telnyx counterpart raised by hand. See above:
their account-level default is 2 concurrent outbound calls, and no limit in
this portal matters while the carrier's is lower.
