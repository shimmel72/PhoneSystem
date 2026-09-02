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

## Three rules for an unlimited plan

**1. Unlimited means unlimited *domestic*.** Never international.

The blended rate hides the tail. On a typical deck, US and Canada are under a
cent a minute and the expensive destinations are ten to a hundred times that —
the seeded deck here has US Premium at 9.5¢, eleven times domestic. One seat
dialling a premium or satellite number can cost more in an afternoon than the
account pays in a month. Meter international, or block it and sell it as an
add-on. The script prints your deck's worst rate for exactly this reason.

**2. Buy capacity flat.** Channel billing, not per-minute.

At Telnyx's **$12 per channel carrying 10 simultaneous calls**, this is not a
close call — it is roughly a 4× difference on the calling line, and the gap
widens as you grow:

| | per minute | channels |
|---|---|---|
| calling, per seat | $4.82 | $0.22 |
| what happens at 1000 min/seat | **loss** | unchanged |

But the cost is the smaller half of the argument. Selling unlimited on metered
wholesale means taking an open-ended liability and hedging it with nothing.
Channels convert a variable cost into a fixed one — *the same transformation
you are selling your customer* — so your exposure and theirs move together
instead of against each other.

**Buy channels once, platform-wide.** A channel is a minimum of ten
simultaneous calls, which is more than a small account will ever use, so
buying per account wastes most of what you pay for. Pooled across every seat
you have, the price per seat keeps falling:

| Platform seats | Channels | Cost per seat |
|---|---|---|
| 25 | 1 | $0.48 |
| 100 | 3 | $0.36 |
| 500 | 9 | $0.22 |
| 1000 | 17 | $0.20 |

**Size capacity above the mean, not at it.** Required channels are computed as
offered load plus 1.5×√load — square-root staffing, a close enough stand-in
for Erlang-B. Traffic arrives in bursts, and a pool sized to the average turns
every burst into a busy signal. What improves with scale is the *margin*: the
square-root term grows slower than the load, which is where the pooling
benefit above actually comes from.

Pass `--channel-cost`, `--calls-per-channel` and `--total-seats` to model your
own contract. They are separate flags on purpose — carriers do not agree on
what "a channel" means, and a misread price list should be a one-flag fix
rather than a costing that is wrong tenfold in the flattering direction.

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

**On channels, the break-even stops being about minutes at all**, and the
script switches what it reports:

```
  Where that price stops working
    minutes            no longer the constraint -- domestic is flat
    concurrency        1520 simultaneous calls before the price is a loss
    needed now         88.0  (17x headroom)
```

That is the trade: unlimited minutes cost you nothing extra, and a concurrency
spike costs you a channel. Because channels come in blocks of ten, the risk is
a step rather than a slope — you do not drift into a loss, you buy another $12
channel.

On metered it reports minutes instead, and **headroom under about 1.5× is
thin** — one heavy account puts the plan underwater with nothing in a monthly
total to show it.

```
  Sensitivity -- profit per seat if the usage guess is wrong
     250 min   cost   $5.82   profit   $13.57   70%
    1000 min   cost  $20.26   profit   $-0.88   -5%  LOSS
```

This is the table to look at before agreeing a price. It answers "what if I am
wrong about usage", which — given you do not yet have traffic — you might be.

---

## Charging for features

The invoice model is per-seat and all-inclusive: no per-minute line, no
per-DID line. Extras are added alongside, the way the recording archive
already is (billed per GB).

The script lists the candidates with a cost column, and shows anything not yet
costed as **not costed** rather than assuming it is free — "it is just
software" is how a per-minute speech bill arrives as a surprise. Add your
figures:

```bash
--cost-transcription 2 --cost-ai 15 --cost-recording 10 --cost-fax 100
```

Two of these are not like the others:

- **Voicemail transcription** and **the AI receptionist** carry a real
  per-minute charge from the speech provider. Meter them or cap them. The AI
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
