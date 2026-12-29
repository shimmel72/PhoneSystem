# Pricing a seat, when calling is unlimited

What to charge per plan, and — more importantly — how much a customer can talk
before that price stops working.

```bash
node scripts/pricing.mjs --csv telnyx-rates.csv
```

Everything below comes out of that command. It reads a rate deck, applies
assumptions you can see and change, and prints arithmetic. It writes nothing.

---

## The thing to get right first

**Unlimited calling means the customer's usage is your cost, and their
behaviour is not something you control.**

So the number that matters is not the price. Any margin target gives you that
in one line of arithmetic. The number that matters is the **break-even** — the
minutes per seat at which the plan you sold turns into a loss.

A plan priced for 250 minutes with a break-even at 280 looks identical to a
healthy one on every screen in this portal. It is fine until a customer hires
three salespeople, and then it is quietly losing money on every seat, and the
first place that shows up is the quarter.

That is why `pricing.mjs` prints the break-even and a sensitivity table beside
the recommendation, and why those two matter more than the recommendation.

---

## Say what it is

**This is a telephone system. A quote says that team chat and video meetings are not included.**
"UCaaS" and "cloud communications" are sold elsewhere with both in them, and
somebody comparing your price per seat with one of those is not comparing the
same thing. What there is: calls, voicemail, menus and queues, conference rooms
for sound, recording, fax, texting with customers once it is registered, a
browser phone and a mobile app. There is also a plain [team chat](team-chat.md) you
can make available to an account. It adds nothing to the bill. It has files,
search, retention and legal holds, and shows who is available. The mobile app says that there is a message; reading
and writing is in the portal.

Every quote a prospect reads says so in a sentence under the prices, on the page,
in the email and in the printed version. The wording is `SCOPE_NOTE` in
`server/src/services/quotes.js`. If you offer team chat to an account, or
sell chat or video from somebody else, put it on the quote as a line of its own: the sentence allows for that.

---

## Three rules for an unlimited plan

**1. Unlimited means unlimited *domestic*.** Never international.

The blended rate hides the tail. On a typical deck, US and Canada are under a
cent a minute and the expensive destinations are ten to a hundred times that —
the seeded deck here has US Premium at 9.5¢, eleven times domestic. One seat
dialling a premium or satellite number can cost more in an afternoon than the
account pays in a month. Meter international, or block it and sell it as an
add-on. The script prints your deck's worst rate for exactly this reason.

**2. Buy inbound capacity flat.** Channel billing, for the half it covers.

Telnyx's channel billing is worth having, and it is worth being precise about
what it is, because two things about it are easy to get backwards and both
mistakes are expensive:

- **One channel carries one simultaneous inbound call.** Not ten. Their price
  list reads *"first 10 channels $12.00 each"*, which reads naturally as $12
  buying ten calls. It does not. A platform sized on that misreading has a
  tenth of the capacity it needs, and the symptom is busy signals at the hour
  customers most want to call.
- **It covers inbound only.** The API endpoint is literally
  `/inbound_channels`. Outbound minutes are still bought by the minute, and
  **Telnyx rejects outbound calls originated from a number set to channel
  billing** — the call is refused before it is placed.

So this is a saving on the larger half of the bill, not on all of it:

| | per minute | channels |
|---|---|---|
| inbound calling, per seat | $2.55 | **$1.08** |
| outbound calling, per seat | $2.12 | $2.12 |
| international | $0.26 | $0.26 |
| **cost per seat** | **$5.82** | **$4.46** |

Worth doing — it takes the open-ended half of the liability and makes it
fixed, which is the same transformation you are selling the customer — but it
does not make calling free, and it does not retire the rate deck. Your
outbound minutes are still priced off it.

Telnyx's US channel price is tiered and the script uses the tiers: $12 each
for the first 10, $11 for the next 40, $9 for the next 200, $8 beyond that.
Pass `--channel-cost` to price a flat contract instead.

**Buy channels once, platform-wide.** Pooled across every seat you have, the
price per seat keeps falling — partly because headroom grows as the square
root of load, partly because the price is tiered:

| Platform seats | Channels | Cost per seat |
|---|---|---|
| 25 | 4 | $1.92 |
| 100 | 12 | $1.42 |
| 500 | 48 | $1.08 |
| 1000 | 92 | $0.94 |

**Size capacity above the mean, not at it.** Required capacity is offered load
plus 1.5×√load — square-root staffing, a close enough stand-in for Erlang-B —
and then the inbound share of that, since only inbound needs channels.
Traffic arrives in bursts, and a pool sized to the average turns every burst
into a busy signal.

**In the portal**, none of this has to be managed by hand. Set
`TELNYX_CHANNEL_BILLING=true` and the portal puts each number on the right
method by itself, under one rule: *a number is billed by the channel unless
the account can present it on an outbound call.* See
[voice-billing.md](voice-billing.md).

**3. Price the seat, cap the account.** A per-seat price with no account-level
ceiling is an invitation. A fair-use limit somewhere above the break-even —
stated in the contract, monitored in the portal — costs you nothing with
ordinary customers and saves you from the one that isn't.

---

## What the script needs from you

| Assumption | Flag | Default | Why it is set there |
|---|---|---|---|
| Outbound min/seat/month | `--minutes` | 250 | The figure nobody knows in advance. Hosted PBX seats cluster 100–400; a mixed office is near the bottom, a sales floor is off the top. |
| Inbound as a multiple | `--inbound-ratio` | 1.2 | Inbound is usually the larger half and is billed too. Omitting it understates cost more than anything else here. |
| Peak calls/seat | `--concurrency` | 0.15 | ~1 channel per 7 seats, the usual planning figure. A contact centre is nearer 0.8 and should not be on an unlimited seat plan at all. |
| Numbers per seat | `--dids-per-seat` | 0.25 | A DID is a hard monthly cost that does not care whether anyone calls it. |
| Cost per number | `--did-cost` | $1.00 | Replace with yours. |
| Your infra per seat | `--platform-cost` | $0.75 | Guessed **low** on purpose. If it is wrong it is wrong in the direction that flatters the margin, so raise it rather than trust it. |
| Cost per channel | `--channel-cost` | $12.00 | Telnyx's price. |
| Calls per channel | `--calls-per-channel` | 10 | Telnyx carries ten per channel. Other carriers mean one call by the same word — check before trusting it. |
| Seats across the platform | `--total-seats` | = `--seats` | What channels are actually bought against. Set it to your whole book, not one account. |
| Target gross margin | `--margin` | 0.70 | 70% is a normal software-ish target. 60% is defensible with a lot of seats. |
| A price you have already picked | `--price` | — | In cents. Runs the model backwards: what margin does this price leave, and how much talking does it survive? |
| Hosting as a real monthly bill | `--fixed-cost` | — | In cents/month, spread across `--total-seats`. Replaces `--platform-cost`. Use this below ~100 seats, where hosting is most of the cost. |
| Revenue per account per month | `--account-fee` | 0 | In cents. The lever that makes small accounts work. |
| How many accounts | `--accounts` | 1 | Only used with `--account-fee`. |

**These are assumptions, and the script says so.** Once you have a full month
of ordinary traffic, replace them with a measurement:

```bash
node scripts/pricing.mjs --cdrs 30
```

That reads your own CDRs and reports outbound and inbound minutes per seat,
then prints the exact command to feed them back in. It **refuses** on a thin
window rather than reporting a number — a fortnight of a new platform's
traffic extrapolates to nonsense, and a confident wrong figure is worse than
the assumption it replaced because nobody argues with it.

---

## Reading the output

**On channels there are two break-evens, and only one of them is a cliff:**

```
  Where that price stops working
    inbound minutes    no longer the constraint -- channels are flat
    outbound minutes   1476 min/seat before the price is a loss (5.9x)
    inbound concurrency 512 simultaneous calls, vs 48.0 needed (11x)
```

Inbound minutes are free, and a concurrency spike costs one more channel — a
step, not a slope. Outbound minutes are still bought by the minute, so an
account that dials out heavily is the thing that can still put the plan
underwater. **Headroom under about 1.5× is thin** on either line: one heavy
account puts the plan underwater with nothing in a monthly total to show it.

```
  Sensitivity -- profit per seat if the usage guess is wrong
  (both columns at the $14.88 price above, which was set from channels)
                     per minute            channels
     250 min          $9.06             $10.41
    1000 min         $-5.38 LOSS         $3.25
    2000 min        $-24.65 LOSS        $-6.30 LOSS
```

Note that the channel column goes negative too, at 2000 minutes. Channels do
not make usage risk disappear — they halve it.


This is the table to look at before agreeing a price. It answers "what if I am
wrong about usage", which — given you do not yet have traffic — you might be.

---

## Checking a price you have already picked

`--price` runs the model backwards. Given a number chosen for commercial
reasons, it reports the margin that number actually leaves rather than making
you fiddle with `--margin` until the output matches — which is how you end up
believing a figure you reverse-engineered.

```bash
node scripts/pricing.mjs --price 1099 --total-seats 100
```

```
  At $10.99/seat/month on channels, the margin is 56%
    cost per seat         $4.81
    gross profit          $6.18 per seat

    The same price as the platform grows
        25 seats   cost   $5.31   profit   $5.68    52%
       100 seats   cost   $4.81   profit   $6.18    56%
       500 seats   cost   $4.46   profit   $6.53    59%
      1000 seats   cost   $4.33   profit   $6.66    61%
```

The growth table is the part worth reading. A price is set once and lived with
for years, so the question is not the margin today but whether it improves or
decays — and on channel billing it improves, because the fixed half of the
cost is shared across more seats.

**A wholesale price is a different trade from a retail one.** If resellers set
their own retail, your margin is the first of two and does not need to be 70%;
theirs is the second. The script says when a price is under the target rather
than treating it as an error.

---

## Starting from nothing

Below roughly a hundred seats, the per-seat margin is not the number that
decides anything. Your costs are **fixed-plus-per-seat** — channels come in
whole units, hosting is one monthly bill, only minutes are really per seat —
so at ten seats the fixed half is most of the cost and a healthy-looking
percentage is a rounding error in money.

```bash
node scripts/pricing.mjs --price 1099 --seats 10 --total-seats 10 \
  --fixed-cost 5000 --account-fee 4900
```

`--fixed-cost` is the correction that matters. `--platform-cost` is per seat,
which quietly assumes hosting scales with seats; it does not, and at ten seats
its $0.75 default means you have assumed $7.50/month of servers, backups and
monitoring.

At 10 seats on $10.99, with hosting as a real bill:

| Hosting | No base fee | + $49 base | + $99 base |
|---|---|---|---|
| $20/mo | $39.53 (36%) | $88.53 (56%) | $138.53 (66%) |
| $50/mo | $9.53 (9%) | $58.53 (37%) | $108.53 (52%) |

Two levers, and the base fee is the bigger one. **A price that is purely per
seat asks a small account to carry a share of the fixed half it cannot** —
which is why a pure per-seat number has to be absurd to work at ten seats, and
why wholesale UCaaS charges a platform fee per account plus a price per seat.
It also dilutes itself as an account grows, so it is easy to sell: $49 + 10
seats is $15.89 a seat, $49 + 100 seats is $11.48.

---

## Charging for features

The invoice model is per-seat and, by default, all-inclusive for calling: no
per-minute line unless the plan is set to bill usage (see *Usage* under
*Billing runs on its own*). Numbers are the one thing outside the seat — each is billed every month
at the price on the number (`monthly_price_cents`, set when it is bought or
handed to the account), because a number is a hard monthly cost that does not
care whether anyone calls it. Extras are added alongside, the way the
recording archive already is (billed per GB).

The script lists the candidates with a cost column, and shows anything not yet
costed as **not costed** rather than assuming it is free — "it is just
software" is how a per-minute speech bill arrives as a surprise. Add your
figures:

```bash
--cost-transcription 2 --cost-ai 15 --cost-recording 10 --cost-fax 100
```

Two of these are not like the others:

- **Voicemail transcription** and **the AI receptionist** carry a real
  per-minute charge from the speech provider. Meter them or cap them — a plan
  can bill them per minute (below). The AI
  receptionist is the most expensive thing per call in this system and should
  never be inside an unlimited bundle.
- **Extra numbers** are a hard recurring carrier cost. Bundle one; anything
  beyond that is margin given away by default.

To add a feature, add a row to `FEATURES` in `scripts/pricing.mjs`. It appears
in the output with its own margin.

---

## What this does not tell you

It is a cost model, not a market study. It says what you must charge to make a
given margin; it says nothing about what anyone will pay. Check the number
against what comparable hosted PBX seats sell for before quoting it — if the
model says $19 and the market says $25, the gap is yours; if it says $34 and
the market says $25, something in the assumptions is wrong and it is probably
`--platform-cost`.

Tax and E911 are already handled separately, per state, and are not part of
this — see the tax rates screen.

---

## Surcharges: a state billed line by line

Most states carry one percentage and a 911 fee per line, and a bill shows
"State tax". A state can instead be **billed line by line**: each charge is
its own line on the invoice and the quote, at its own rate, owed to its own
body. Ohio ships this way; any other state is one switch on **Tax rates →
(state) → Bill this state line by line**, after which its lines are added by
hand.

What an Ohio bill carries, as shipped:

| Line | Rate | Owed to | Source |
|---|---|---|---|
| Federal Universal Service Fund | the FCC's quarterly factor, on 64.9% of the bill | USAC | FCC contribution-factor notice; 64.9% is the interconnected-VoIP safe harbor |
| Ohio Universal Service Fund | 0% — puts no line on a bill | — | none found for VoIP; the row is there to hold a rate if one arrives |
| Ohio state sales tax | 5.75% | Ohio | ORC 5739.02 |
| *County* sales tax | 0.75%–2.5%, by county, transit authority included | Ohio, for the county | the Department of Taxation's rate file |
| Ohio Next Generation 9-1-1 Access Fee | 60¢ a line a month | Ohio | ORC 128.41 |
| *City* surcharge | none shipped | — | Ohio's cities levy no sales tax; a line can be added for one |

Every rate is on **Tax rates**, can be changed there by the platform
operator, and stays marked *not checked by you* until somebody ticks it.
**They are shipped figures, not advice** — confirm them with whoever files
your returns before the first invoice goes out.

**Which county.** The county chosen on the account wins. With none chosen
the portal uses the ZIP code of the account's verified 911 address, then of
its typed address — but only when that ZIP lies in one county. About a third
of Ohio's ZIPs cross a county line; for those the account form lists the
candidates, and until one is picked the bill carries no county line and says
so. The form shows the county an invoice would use.

**Keeping the rates current.**

- *Federal USF* changes every quarter. The page warns when a new quarter has
  started and the row has not been looked at since. Set the new factor on the
  row, or take it with the next update: an update moves a row that still
  holds the shipped figure, and leaves alone one you have changed (the page
  then shows the two disagree).
- *County rates* change a few times a year. `npm run ohio-tax-rates` reads
  the Department of Taxation's current file and rewrites
  `server/src/data/ohio-sales-tax.json` (`-- --dry-run` to look first); the
  next restart applies it by the same rule.

**What the charge is taken on.** Percentage lines are taken on the invoice's
whole subtotal after discount, and the 911 fee on its seats. The statute
counts the 911 fee per voice channel — the outbound calls a customer can
have at once, at most 100 — which is the same number only where every seat
has one line. If part of what you bill is not taxable service, lower the
line's "Charged on % of the bill" rather than its rate.

An invoice keeps the lines it was charged, with the rate and the amount each
was taken on, so a rate changed later does not rewrite a bill already sent.

---

## Billing runs on its own

Each account is billed on **the day of the month its service began**, for the
month that starts that day. An account whose first person was put on a plan
on the 14th is billed on the 14th of every month, for the 14th to the 14th.

- **The day sets itself** the first time service is assigned — somebody put
  on a plan, or a priced number held. It is on the account form as *Service
  began*, where whoever bills the account can correct it or move the billing
  day. An account that began on the 29th–31st is billed on the last day of a
  shorter month and goes back to its own day afterwards.
- **The run is hourly** and decides from the data, by each account's own
  timezone: the first run on the billing day makes the invoice, the rest find
  it done, and a server that was down on the day bills when it comes back.
  Invoices are issued as they are made.
- **The first bill is made the morning after** service began, for a period
  that starts on the day it began. An account is set up over an afternoon, one
  person at a time, and a bill made an hour in charges for the three people on
  it so far. To bill a new account the same day, use *Run billing now*.
- **Only active accounts** are billed on their own. A suspended or trial
  account is not; bill it by hand if it should be.

**By hand.** *Invoices → Run billing now* bills one account or every active
one, for the period each is in or for a month from a date you choose, as
issued invoices or as drafts. A suspended or trial account is billed only
when it is chosen by name. A period that already has an invoice is reported as
already billed and left alone, so pressing it twice bills nobody twice.

**Taking one back.** Tick invoices on the list and *Delete* — or *Delete* on
the invoice itself. A deleted invoice is gone, with its lines; its number and
its period are free to be billed again, and what it was goes to the activity
log. Two rules:

- An invoice with a payment recorded against it cannot be deleted. It is
  evidence of what the money was for; *Void* is what takes back a real bill.
- The automatic run does not remake an invoice that was deleted. If it should
  exist after all, run billing by hand.

**Being paid.** Payments are recorded by hand, with how the money came and a
reference (a cheque number, a transfer's id) that the invoice then shows. No card processor is built in
at the moment; with one connected, each account is emailed its invoice and can
pay it by card, and one on autopay is charged for it —
[payments.md](payments.md).

**A one-time charge.** *Invoices → One-time charges and credit*, choose the
account, *Add a charge*: what it is, the price each, how many, and whether
sales tax applies. It goes on the account's next invoice, once, and is not
discounted by the account's agreed discount. *Remove* takes it off while it is
waiting; once it is on an invoice it stays there — void the invoice and it
waits for the next one again. The platform and a reseller (for its own
customers) can add one; a customer cannot add one to their own account.
Converting a quote carries the quote's one-time lines over as waiting charges.

**Credit.** *Give credit* in the same place: an amount and a reason. It comes
off the next invoice, never below $0.00, and what is left carries to the one
after; or *Apply credit* on an invoice already issued pays it from the credit.
Voiding an invoice gives back the credit it used. Credit applied is not money
received: a revenue-share reseller is not paid a share of it and the tax
report's payments leave it out. Under Co-Op, a credit the reseller gave comes
out of their margin however it is used, and one the platform gave leaves the
margin whole, even when it takes the bill to $0.00. Every charge and credit is in
the activity log, and both show on the customer's Billing page.

**Part months (proration), off by default.** With it on, a person put on a
plan or taken off one part way through a billed month adds a line to the next
invoice for the rest of that month, by the day: "Business - 1 user added Mar
10, 2027: Mar 10, 2027 – Apr 1, 2027, 22 of 31 days". A removal is the same, as
a credit. Phone numbers are never billed by the day.

Turn it on under **Invoices → Part months**. *See what it would do* lists each
account's next invoice as it stands, and as it would have been had every change
since the last one been billed by the day. *Turn on from now* counts only
changes made from that moment. An earlier one is never charged or credited,
and neither is a later one that only undoes it: filling a seat that was paid
for and left empty costs nothing, and removing somebody who was never charged
for gives nothing back.

`BILLING_PRORATION` in `server/.env` still decides when it is there, either
way, and the page says so. Turned on there, it also counts the changes already
made since each account's last invoice, as it always has.

**Usage, off by default.** On *Plans*, edit one of the platform's plans and
tick *Bill usage on top of the seat price*. Calls are billed at their rated
cost plus the markup you set (0% is at cost); the AI receptionist and voicemail
transcription at a price per minute (0 leaves that one included). The
receptionist's minutes are the time callers talk to it, not the menu before it
or the person it puts them through to. The invoice
then has one line for each, with how many and how much, and *Download the
detail (CSV)* on the invoice lists every call and minute behind them. An
account bills usage when the plan set on the account (the one new users are
put on) does; a reseller's version of a plan bills usage as the platform plan
does. The first
invoice after turning it on bills what was used since the previous invoice.

A call is charged as the number it rang, whether it was dialled as ten digits,
with a 1, with 011 or with a +. That counts for calls that started after the
update that brought it in, from the date and time on the rates page. Earlier
calls keep the price they had, on bills already made and on the next one (*Which
number a call is priced by* in the [README](../README.md)).

**Spreadsheets.** *Export CSV* on **Invoices** (and on a customer's own
**Billing** page) downloads every invoice the status filter matches, not only
the ones listed: period, due date, tax, total, paid and balance. It has no
wholesale figure in it for anybody. Queue figures download from **Call routing
→ Queues**: one row per queue for the last day, 7, 30 or 90 days, and from a
queue's *Performance* tab a row per day, per agent or per hour, or every call.
A person who is not an administrator gets only their own lines' rows, as on
the screen. Each download is in the activity log.

**Contract terms.** An account's start and term are under **Settings →
Account → Status and contract**. When the term is up nothing happens by
itself: the phones work, the billing carries on, and the account is marked
*out of term* on **Customers**, where a filter lists those and the ones up
within 90 days. If the signed contract renews by itself, tick *The contract
renews by itself* and say for how many months; the date then moves on by that
much each time. No price changes either way.

90, 60 and 30 days before a term is up, a reminder is emailed to the
reseller's support address, and, for accounts the platform provides, to
`ALERT_EMAIL` as well (a wholesale reseller's contracts are the reseller's, so
only they are told). Each goes once. A month-to-month account has no term and
gets none, and a contract of a month or two only gets the reminders shorter
than itself. *Invoices → Collections → Settings* turns this off, and can tell
the customer's billing contact too. That is off, and cannot be turned on until
you have written what they are told: what must be said about a contract that
renews is a question for your lawyer.

**Settings**, in `server/.env`:

| Setting | Default | What it does |
|---|---|---|
| `BILLING_AUTO` | `true` | `false` turns the automatic run off; overdue marking keeps running |
| `BILLING_AUTO_STATUS` | `open` | `draft` makes drafts for a person to issue from the Invoices page |
| `BILLING_SWEEP_MINUTES` | `60` | how often the run looks |
| `BILLING_PRORATION` | — | `true` or `false` decides part months for the whole server; unset, the switch on the Invoices page does |

**Coming from the calendar month.** Accounts that were already in service are
given the day their first subscriber was added. The month they were last
billed for is not billed again from the middle of it: the account's first
bill on its own day is the first one that starts after that invoice's month
has ended, and the days between the two — the 1st to its billing day, once —
are not charged. Drafts the old hourly job left behind are still on the Invoices
page: issue the ones that are right and delete the rest.

---

## The Tax Tool: the year's money, laid out for a return

For the platform operator only, under Invoices: **Tax Tool** opens the year in
its own tab. It reads every dollar that went through the portal and splits it
the way a federal and a state return want it.

- **In.** What was invoiced, and what was actually collected — the same year
  on an accrual basis (gross receipts invoiced) and a cash basis (payments
  received), both given, so either kind of return can be filed from it.
- **Held for the states.** The tax those invoices charged, split into the
  state percentage and the per-line 911 fee, by state. That money is the
  state's, not income, and the table is the remittance schedule.
- **By surcharge.** For a state billed line by line, each line by quarter —
  federal universal service, the state, each county, each city — with the
  rate it was charged at and the amount it was taken on. This is what a
  quarterly filing is filled in from, since those lines are owed to
  different bodies.
- **Out.** What the platform paid or owes on the business: the carrier cost
  of every call it carried at the wholesale rate deck, the state tax on that
  cost, and what each reseller earned under their agreement.
- **Net**, then all of it by month, by quarter, by state, by reseller, by
  customer, and invoice by invoice and payment by payment. Every table
  downloads as CSV; **Download everything** is the year as one archive with a
  README of how the figures are made; the page prints.

An invoice made since the tool arrived keeps its tax state, the 911 part of
its tax, the seats it billed and the wholesale value of each line. One made
before that does not, so its split is worked back from the account's state
and today's rates and it is marked *estimated* wherever it appears — check
those against the paper. What the carrier actually charges for number rental
is not recorded in the portal and is not in the tool.
