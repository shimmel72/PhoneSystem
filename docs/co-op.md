# Co-Op: the platform bills, the reseller is paid the difference

Co-Op is the agreement every reseller is on unless the platform puts them on
another. It answers one question differently from wholesale: **who sends the
customer's bill.**

| | Co-Op | Wholesale |
|---|---|---|
| The customer's provider, and the name on invoices and emails | **The platform** | The reseller |
| Sets the customer's price | The reseller, at or above their buy price | The reseller |
| Sends invoices, takes payments, chases late ones | **The platform** | The reseller |
| Tax and 911 fees collected and remitted by | **The platform** | The reseller |
| A customer who does not pay is a loss to | **The platform** | The reseller, who still owes the platform wholesale |
| The reseller is paid | The customer's price less the buy price, **when the customer pays** | Whatever they collect, less a wholesale bill |

The reseller still finds the customer, quotes them, sets up their phones and
answers their questions. They no longer run billing, and no longer owe the
platform anything.

## What a reseller earns

For each invoice to one of their customers:

```
margin  = the invoice before tax − the buy price of everything on it
earned  = margin × (what the customer has paid ÷ the invoice total)
```

- **Before tax.** Tax and surcharges are held for whoever levied them. They
  are in neither the margin nor the buy price.
- **On money collected, not money billed.** An unpaid invoice has earned
  nothing. One paid in half has earned half its margin. There is no waiting
  period: what is collected this month is earned this month.
- **Refunds take it back.** Money returned to a customer takes the same share
  of the margin back out of what the reseller is owed. If it was already paid
  out, it comes off the next statement.
- **Never below zero on an invoice.** A reseller cannot sell below their buy
  price (below), so a margin is not negative; an invoice from before the rule
  that was is counted as nothing, not as a debt.

## When it is paid

**On the last day of each month, once at least $100 is owed.** Less than that
is not lost: it carries into the next month, and the one after, until the
total reaches $100.

- The last day is by the platform's calendar (`PLATFORM_TIMEZONE`).
- The minimum is `PAYOUT_MINIMUM_CENTS` in `server/.env`, in cents; unset, it
  is `10000`.
- The portal cuts a **statement**: a numbered list (`PAY-202612-0004`) of the
  invoices the amount is for. The hourly billing run does this on the day; it
  cuts one a month per reseller, however often it runs.

**The portal does not move the money.** A statement says what to pay. Send it
from your bank, then open **Payouts**, choose **Mark paid** and type the
transfer's reference. The reseller sees the statement as due until you do,
and as paid, with the date and reference, afterwards. Where to send it, their
tax form, and emailing them each statement:
[reseller-programme.md](reseller-programme.md#where-a-reseller-is-paid-and-their-tax-form).

**Pay out now** on the same page cuts statements on any other day, for
paying somebody early. It still pays nothing under the minimum.

## Who sees what

- **A reseller** has a **Payouts** page: what they have earned and not yet
  been paid, when the next statement is, every statement so far, and the
  invoices behind each amount.
- **The platform** sees every reseller on that page, and the statements
  waiting to be paid. Inside one reseller it sees that reseller's.
- **Invoices** stay visible to a Co-Op reseller for their customers, to
  answer questions with. The buttons that bill are gone: running billing,
  issuing, sending, charging a card, recording a payment, voiding and
  deleting are the platform's, and the API refuses them from a Co-Op reseller
  whatever the page shows.

## The buy-price floor

A Co-Op reseller cannot price a plan, a phone number or a quote line below
what it costs them. The platform is the one who would be out of pocket: it
bills the customer the reseller's price and has nothing left to cover its own
cost. The portal refuses the price and says what the floor is.

## Moving to Co-Op

**Every existing reseller is moved to Co-Op the first time the portal starts
on a version that has it.** That happens once; a reseller the platform later
puts on other terms stays there.

From that start:

- Their customers' invoices, emails and portal carry the platform's name, not
  the reseller's. That name is `PLATFORM_NAME` in `server/.env` (Cloud Pathway
  unless set), and each invoice says "Billed by" it.
- The reseller can no longer bill, and the platform does it: the automatic
  monthly run already invoices every account.
- Earnings are counted **on invoices issued from that day on**. Older invoices
  were billed under the old arrangement and may have been collected by the
  reseller; nothing is paid out on them.

Before updating, tell resellers, and settle with each who collects what is
still owing on invoices they sent. Anything a reseller's customers paid them
directly should be recorded on the invoice so it is not chased twice.

To put one reseller on different terms: **Resellers → Edit → Agreement**.
Moving a reseller onto Co-Op later starts their earnings from that day.

## The agreement itself

`docs/legal/reseller-agreement-co-op.md` is the contract that matches this:
who does what, how the margin is worked out, and the payout rule. It is a
draft for a lawyer, like the others in that folder.
