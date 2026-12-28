# Channel billing, and what deleting a number does

Two things, wired together because they are both about the gap between what
the portal shows and what Telnyx actually holds.

```bash
# switch it on
TELNYX_CHANNEL_BILLING=true
```

---

## What channel billing is, precisely

Telnyx bills voice on a number one of two ways:

- **`pay-per-minute`** — every inbound minute is charged.
- **`channel`** — inbound minutes are free, and you instead pay a flat monthly
  fee per *channel* from a pool the whole account shares.

Two facts about it are easy to get backwards, and both mistakes are expensive
in ways nothing on a screen would show you.

**One channel carries one simultaneous inbound call.** Not ten. Telnyx's price
list reads *"first 10 channels $12.00 each"*, which reads naturally as $12
buying ten calls. It does not. Sizing a platform on that misreading buys a
tenth of the capacity it needs, and the symptom is customers hearing busy at
the hour they most want to call — which produces no CDR, no error, and no row
in any report.

**Channel billing is inbound only, and it blocks outbound.** The endpoint that
provisions it is literally `/inbound_channels`. Outbound minutes are still
bought by the minute — and, critically:

> **Telnyx rejects an outbound call originated from a number whose billing
> method is `channel`.** The call is refused before it is placed.

So "put every number on channel billing to save money" is not a saving. It is
an outage. Every account in this portal presents one of its own numbers on
outbound calls — `extensions.outbound_cid`, failing that the caller ID of the
line's site, failing that `tenants.default_outbound_cid`, failing that the account's first number — so
blanket-enabling channel billing would stop every customer dialling out, and
the people who noticed would be their customers.

---

## The rule the portal enforces

> **A number is billed by the channel unless the account can present it on an
> outbound call. Numbers it can present stay on pay-per-minute.**

That puts the flat inbound cost on every number where it is safe — IVR and fax
numbers, published lines nobody dials out from, unassigned reseller stock,
suspended numbers — and never on one where it would break dialling out.

The set of presentable numbers is **not** written out by hand in the billing
code. It is asked of `presentedBy()` in `services/caller-id.js`, the same
function the dialplan uses to decide what actually goes out on the wire. That
matters more than it looks: `presentedBy` has a fallback — present the
account's first number when nothing is configured — so a number can become the
presented one without anybody ever choosing it. A rule written by hand would
have missed exactly that case, put that number on a channel, and stopped the
account calling out. There is a test for it.

**Every site's caller ID counts, whether or not anybody is on the site yet**,
and so does what the account falls back to. People and phones are moved between
sites on an ordinary morning, and a number has to be able to take calls out
before the first call after such a move, not once the next check has run.

### When it is re-checked

Any change that moves what an account can present re-checks **the whole
account**, not just the row that was edited. One caller-ID change moves two
numbers in opposite directions: the new one has to come off channels before
the next outbound call, and the one it replaced is free to go back on. Doing
only the edited number fixes half of it and leaves an account that cannot dial
out.

| What happened | Where |
|---|---|
| A number is ordered | `POST /dids/order` |
| A number moves between accounts, or is suspended | `PATCH /dids/:id` |
| A number is deleted | `DELETE /dids/:id` |
| The account default caller ID changes | `PUT /caller-id/default` |
| A line's caller ID changes | `PATCH /extensions/:id` |
| A site's caller ID changes, or a site with one is removed | `POST /organisation/sites`, `PUT` and `DELETE /organisation/sites/:id` |
| Anything else, ever | `POST /platform/voice-billing/sweep` |

Every per-number call is **best effort and never throws**. The caller is
always doing something else — buying a number, saving a caller ID — and a
billing method is not worth failing that work over. A purchase must not be
lost because a follow-up PATCH timed out; the number is bought and paid for
either way, and an hour on the wrong tariff costs some metered minutes. What
the failure does instead is get reported, and the sweep finishes the job.

The sweep is also the only thing that catches numbers which arrived by a route
that never ordered them — ported in, or bought in the Telnyx console and
picked up by `POST /dids/sync`. Those sit on whatever the carrier defaulted
them to, which is pay-per-minute. Run it after a port or an import.

---

## Capacity — the part that causes busy signals

`GET /platform/inbound-channels` reports what is bought against what is
needed:

```json
{ "channels": 48, "seats": 500, "needed": 48, "short_by": 0,
  "calls_per_channel": 1 }
```

`needed` is offered load plus 1.5×√load — square-root staffing, a close enough
stand-in for Erlang-B — taken down to the inbound share, since only inbound
needs channels. It is deliberately **above** the mean: traffic arrives in
bursts, and a pool sized to the average turns every burst into a busy signal.

`PUT /platform/inbound-channels` with `{"channels": N}` buys or releases them.
Nothing calls it automatically. Capacity is the one number here whose right
value is a business decision — too few is busy signals, too many is money — so
a person sets it, not a sweep that watched traffic for an afternoon.

Buy it **once, platform-wide**. Pooling is worth real money for two separate
reasons: headroom grows as the square root of load, so a large pool pays
proportionally less for it, and Telnyx's price is tiered, so a large pool pays
less per channel as well. See [pricing.md](pricing.md) for the numbers.

---

## Deleting a number detaches it at the carrier

Unrelated to channel billing, and broken for much longer.

`DELETE /dids/:id` used to delete the row and stop. That left the number
attached to the customer's connection at Telnyx, and every consequence of it
is silent:

- it keeps delivering calls into that customer's dialplan, with no row in the
  portal to explain where they are coming from;
- it keeps being billed;
- it cannot be given to anybody else, because Telnyx already has it on a
  connection;
- it is what makes the connection undeletable when the account is eventually
  closed.

Nothing in the portal showed any of that. The number simply disappeared from
the screen.

**Detached, not released.** Those are different acts and only one is
reversible. Detaching takes the number off the trunk and leaves it owned, so
it can be re-imported or handed to another account. Releasing gives it back to
Telnyx, stops the billing, and somebody else can buy it minutes later.
"Delete this row" is not authority to give a number away for good, so the
delete path takes the reversible half; the number stays in the carrier
inventory where `POST /dids/sync` will find it again.

The detach runs **before** the row is deleted and is allowed to fail the
request. If the carrier cannot be reached, the number is not deleted and the
error says so. Deleting the row anyway is precisely how a number ends up
receiving a customer's calls with nothing anywhere recording that it exists.

---

## Checking our call records against Telnyx's

**Carrier check**, under Platform, compares a month of our call history with
Telnyx's own records (`GET /detail_records`, record type `sip-trunking`). It
reads only. No call record, balance or invoice is changed by it.

Two calls are the same one when the direction and the number called match and
they started within two minutes of each other. What is left over is the result:

| It says | What it usually is |
|---|---|
| Telnyx charged for a call that is in nobody's history | A call that was never billed: the portal was down when the call ended, or the record was lost |
| Telnyx charged for a call on a number not on this system | A number missing from **Phone numbers**, or something else signed in to the same Telnyx account |
| An answered call is not at Telnyx | A call that went out another way, or a record written twice |
| The lengths differ by more than a minute | The switch lost track of when the call ended |
| Outgoing calls cost more than our wholesale rates say | **Wholesale rates** needs a newer rate list |

Things to know when reading it:

- **Days and months are in UTC**, because Telnyx's are.
- **Accounts on their own trunk with another carrier are left out.** Telnyx
  never carried their calls. The result says how many calls that was.
- **911 and other short numbers are not compared.** They are counted and left
  out; the Emergency page is where those calls are.
- **The platform's own test calls** out by the carrier and back in are on nobody's
  call history. They are left out, and a line says how many there were and what
  they cost.
- **Incoming calls are not compared on price.** We file them at no cost, so
  the difference would be the whole bill.
- **It refuses rather than guesses.** If Telnyx does not send a whole day, or a
  record has no number or length in it, the run fails and says which. A month
  that is half read would report every other call as missing.

Last month is compared by itself once, on the 3rd, when a Telnyx key is saved
and the calls go through Telnyx. It is tried again twice if Telnyx does not
answer. The alert address is emailed only when something differs or all three
tries failed. The switch on the page turns the automatic run off; a month can
still be compared by hand. The calls listed are deleted with the call history
they came from.

---

## Testing without a carrier

The simulated provider can be told to refuse, so each failure path is
reachable without spending money or waiting for a bad day at Telnyx:

| Variable | Makes the carrier refuse to |
|---|---|
| `NUMBER_SIMULATED_UNAVAILABLE` | sell a number |
| `NUMBER_SIMULATED_UNRELEASABLE` | release one |
| `NUMBER_SIMULATED_UNBILLABLE` | move one onto channel billing |
| `NUMBER_SIMULATED_UNDETACHABLE` | take one off a connection |

Each takes a comma-separated list of numbers or endings. `server/test/
voice-billing.test.js` uses all of them.

---

## What is not done

`YMCS_SERIAL_FIELD`-style uncertainty applies here too: **none of this has been
run against a live Telnyx account.** The endpoints and field names come from
Telnyx's API reference —

- `PATCH /phone_numbers/{id}/voice` with `usage_payment_method`, one of
  `pay-per-minute` or `channel`
- `GET` / `PATCH /inbound_channels` with `channels`

— and the behaviour that outbound is rejected from a channel-billed number
comes from Telnyx's own support documentation, not from an observed call. The
first thing to do on a real account is set one spare number to `channel`, try
an outbound call from it, and confirm it is refused. If it is not, the rule
above is more conservative than it needs to be and more numbers could go onto
channels — but find that out deliberately rather than by assuming it.
