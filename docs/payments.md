# Card payments

**The portal does not take cards at the moment.** No card processor is built
in. Payments are recorded by hand — *Record payment* on an invoice — for money
that arrived some other way, and nothing in the portal charges anybody.

The part of the portal that takes cards is still there, switched off, and
comes on when a processor is connected to it:

- **Pay now.** An account's administrator opens an invoice on their Billing
  page and pays it by card.
- **Cards on file.** They can save a card, and turn on **autopay**: each new
  invoice is charged to that card when it is issued.
- **Email.** Each account is emailed its invoice — as due, with a link to pay
  it, or as paid when autopay charged it — and is told when a card is refused.
- **For whoever bills the account:** charge the card on file for an invoice,
  email an invoice now, and (the platform only) refund a card payment in full
  or in part, all from the invoice.

With no processor, none of that is offered: the Billing page shows no *Pay
now*, *Add card* or autopay switch, and the Invoices page says card payments
are off. Emailing invoices does not depend on a processor — see
`INVOICE_EMAILS` below, or the *Email each new invoice with a PDF* switch
under *Collections*.

## Collections without a processor

Reminders, late fees and restricting calls do not need a card processor:
they chase invoices that are paid by cheque or transfer and recorded by hand.
Everything is off until the platform turns it on under **Invoices →
Collections → Settings**; the README's *Invoice emails, reminders, late fees
and restricted calling* has each setting, and docs/deploy-centos10.md §9.8 the
steps on the server. In short:

- **Email each new invoice with a PDF** — the invoice email gains the PDF and
  the *How to pay* text. `INVOICE_EMAILS` in `server/.env`, when set,
  overrides it. A connected processor emails invoices as before, and they
  carry the PDF once this switch is on.
- **How to pay** — free text printed on invoices the platform bills. Not a
  secret: it is shown to every customer.
- **Reminders** at 3, 10 and 20 days past due (configurable), each once;
  they stop on payment, when credit covers the balance, or on cancellation.
- **A late fee**, fixed or a percentage, once per invoice, as a one-time
  charge on the next invoice.
- **Restricting calls**: a final notice, then outgoing calls refused except
  911, 933, 988 and 711 (and 211, 311, 511, 811), including through call
  forwarding or an extension or menu pointed at an outside number; calls in
  and voicemail keep working. A reminder or notice the mail server did not
  take, for any reason but a bad address, is tried again next hour rather
  than counted as sent. A bad address shows on the account as *billing email
  is bouncing*; with Amazon or Telnyx sending the mail, set up
  [Amazon's notices](amazon-ses.md) or [Telnyx's](telnyx-email.md) to hear
  about the ones that come back later. Lifted when the account pays — recording the payment here lifts it
  straight away.

Recording a payment, voiding an invoice or applying credit checks the
account at once and lifts a restriction that is no longer owed. Card charges,
autopay, refunds and processor webhooks are unchanged; a restriction is
lifted for those by the next hourly run.

---

## Connecting a processor

A processor is one file: a *driver* that knows that company's API, registered
under a name with `registerProcessor()` in
`server/src/services/payment-processor.js`. The comment at the top of that
file lists what a driver has to provide. Everything else — what is charged and
when, what is recorded, who may do what — is in
`server/src/services/payments.js` and does not change with the company.

Whichever company it is, a driver has to keep to this:

- **The card number never reaches your server.** Paying and saving a card
  both happen on a page the processor hosts. The portal stores the
  processor's id for the card, its brand and its last four digits, and
  nothing else. That is what keeps your PCI obligation to the shortest
  self-assessment (SAQ A); confirm it with the processor.
- **Credentials live in `server/.env` only** — not in the code, not in the
  database, not in a log, and not in any response the portal gives.
- **Notices from the processor are signed**, and are believed only with the
  signature. They arrive at `https://<your portal>/api/webhooks/payments`,
  which answers 404 while no processor is connected.

The portal must also know its own public address (`PUBLIC_BASE_URL`, https):
it is where a customer is sent back to after the processor's page.

## What a former processor left behind

The portal used to be connected to Stripe. If cards were saved or payments
taken through it:

- **Payments stay on their invoices**, as the record of what was paid.
- **Refunding one is done in Stripe's dashboard.** The portal cannot send
  that money back, and says so if asked to. The invoice here is not changed
  by a refund made there; adjust it by hand.
- **Saved cards are kept but cannot be charged**, and show as *not
  chargeable* on the account's Billing page. With a new processor, each
  account adds its card again on that processor's page.
- **Autopay was turned off on every account** when the portal was updated. It
  is consent to charge the card on file, and there is no longer one. An
  account turns it on again after adding a card with the new processor.

Two things to do by hand, since the portal no longer talks to Stripe:

1. Remove `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `PAYMENT_PROVIDER`
   from `server/.env`. Nothing reads the keys any more; a `PAYMENT_PROVIDER`
   line naming a processor the portal does not have shows as a warning at
   start.
2. In Stripe's dashboard, delete the webhook endpoint that points at this
   portal, and roll or delete the API key that was on the server.

## When autopay charges, and when it does not

This is the portal's behaviour once a processor is connected; it is the same
for any processor.

Autopay is the account's consent to be charged, given by turning the switch on
(theirs to turn off at any time).

- **An invoice the automatic billing run makes** is charged in the same hourly
  run, on the billing day.
- **An invoice a person makes** — *Run billing now*, or a draft that is issued
  — is charged, and emailed, **the next day**. That day is the time there is
  to delete a run made by accident before a customer is emailed or charged
  for it. To collect sooner, *Charge card* on the invoice.
- **Not for invoices from before autopay was turned on.** Switching it on does
  not reach back and charge arrears; those are paid with *Pay now*, or with
  *Charge card* by whoever bills the account.
- **Not for an invoice that has had a refund.** That one was taken back on
  purpose.
- **If the card is refused,** the account is emailed what the bank said, and
  the card is tried again 3, 5 and 7 days after each failure
  (`AUTOPAY_RETRY_DAYS=3,5,7`). After the last attempt it is left for a
  person; the invoice shows what happened.

A payment is recorded once, whichever arrives first — the customer coming back
to the portal or the processor's notice — so nothing is counted twice.

## Refunds, disputes and deleting

- **Refund** is on each card payment on the invoice, for the platform
  operator, and only for a payment the connected processor took. The money
  goes back to the card; the invoice is owed again by that amount, and can
  then be voided.
- **A dispute** (chargeback) is put on the invoice and in the activity log.
  It is answered at the processor, not here.
- **An invoice with a payment against it cannot be deleted** — refund it and
  void it. One with a card payment still on it cannot be voided until that is
  refunded.

## Paying more than is owed

Every cent recorded as received stays on the books. When a cheque or transfer
is recorded for more than an invoice comes to, all of it is recorded, and what
the invoice did not need becomes the account's own credit. It pays anything
else the account owes at once, oldest first, and otherwise the next invoice as
it is issued — after tax, as the payment it is. Voiding a part-paid invoice
does the same with what was paid on it.

On the invoice it is a second line in **Payments**, "not needed here, kept";
in the API and `payments.csv` its method is `to_credit` and its amount is
negative. The tax report lists the payment once, whole, as it arrived. A
revenue-share or Co-Op reseller earns on it when an invoice uses it.

To send it back instead, send it, then record it: **Invoices → Charges, credit
and calling**, choose the account, and press **Money returned** beside the
credit. It takes the amount, the day, how it went and a reference, and that
much of the credit is gone. The portal sends nothing. If it was recorded by
mistake, *Undo* beside it makes it credit again, and it pays whatever is owed.

## A payment recorded by mistake

**Undo** is beside each payment on the invoice that a person recorded. It asks
what was wrong and adds a second line of minus the amount; the first stays. The
invoice is owed again. If the payment was more than the invoice needed, the
credit it made is taken back too, and so is whatever that credit paid on other
invoices: the message says which are owed again. Then record it correctly.

The second line has the day it was undone, so in the Tax tool a payment from
December that is undone in January still counts in the old year and is taken
off the new one. Both years' reports then have a note with the amount.

Calling that was let back on when the mistaken payment was recorded stays on;
restrict it again by hand if it should not be. What a revenue-share or Co-Op
reseller earned on the payment is taken back, from their next payout if they
have already been paid it.

It is refused for a card payment (refund that), and while some of the money is
recorded as returned to the customer (undo that first). API: `POST
/api/billing/payments/:id/undo` `{reason}`, `POST
/api/billing/credits/:id/return` `{amount_cents, returned_on, method,
reference}`.

Payments recorded before the portal did this are not changed by the update.
Open the invoice: if money on it was never used, it says how much, with
**Keep as credit**.

## Settings

| `server/.env` | Default | |
|---|---|---|
| `PUBLIC_BASE_URL` | — | The portal's own address; where a processor sends customers back to |
| `PAYMENT_PROVIDER` | — | Names the processor to use, once there is one. `none` turns cards off with its credentials left in place |
| `AUTOPAY_RETRY_DAYS` | `3,5,7` | Days after each refusal before trying again |
| `INVOICE_EMAILS` | off with no processor | `true` emails each account its invoice anyway; `false` never does. Unset, the *Email each new invoice with a PDF* switch under Collections decides |

## What was and was not tested

The portal's side — what it asks a processor for, how it records what comes
back, who may do what — is covered by the test suite against a processor that
does not exist (`server/test/helpers/fake-processor.js`), registered the way a
real one would be. No real processor is connected, so nothing here has been
run against one.
