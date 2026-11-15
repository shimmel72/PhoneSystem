# Taking card payments

The portal can charge cards through **Stripe**. Until it is set up, payments
are recorded by hand ("Record payment" on an invoice) and nothing is charged.

What it does once it is on:

- **Pay now.** An account's administrator opens an invoice on their Billing
  page and pays it by card.
- **Cards on file.** They can save a card, and turn on **autopay**: each new
  invoice is charged to that card when it is issued.
- **Email.** Each account is emailed its invoice — as due, with a link to pay
  it, or as paid when autopay charged it — and is told when a card is refused.
- **For whoever bills the account:** charge the card on file for an invoice,
  email an invoice now, and (the platform only) refund a card payment in full
  or in part, all from the invoice.

All payments go to one Stripe account: the platform's. Resellers are paid
what they earned separately, as the Tax Tool reports. Cards only — no bank
debits.

**The card number never reaches your server.** It is typed on a page Stripe
hosts; the portal stores Stripe's id for the card, its brand and its last four
digits, and nothing else. That keeps your PCI obligation to Stripe's shortest
self-assessment (SAQ A) — confirm that with Stripe when you activate the
account.

---

## Setting it up

You need a Stripe account, two values from it, and the portal's public
address. **Start in test mode**: Stripe gives every account a sandbox where
nothing real is charged.

### 1. The portal's address

Stripe sends customers back to the portal after they pay, so the portal has to
know its own address. In `server/.env`:

```
PUBLIC_BASE_URL=https://portal.example.com
```

(You have this already if quote links and provisioning work.)

### 2. The secret key

In the Stripe dashboard: **Developers → API keys**. Copy the **secret key**
— `sk_test_…` in the sandbox, `sk_live_…` for real money — into `server/.env`:

```
STRIPE_SECRET_KEY=sk_test_...
```

Not the publishable key (`pk_…`): the portal says so if you paste that one.
The key goes in `server/.env` on the server and nowhere else — not in the
portal's screens, not in a chat, not in the repository.

### 3. The webhook

Stripe tells the portal about payments through a webhook. In the dashboard:
**Developers → Webhooks → Add destination** (or *Add endpoint*):

- **URL:** `https://portal.example.com/api/webhooks/stripe`
- **Events:**
  - `checkout.session.completed`
  - `payment_intent.succeeded`
  - `payment_intent.payment_failed`
  - `charge.refunded`
  - `charge.dispute.created`

Stripe then shows a **signing secret** (`whsec_…`). Into `server/.env`:

```
STRIPE_WEBHOOK_SECRET=whsec_...
```

The sandbox and live mode each have their own key **and** their own webhook
with its own secret. When you go live, change both.

Without the webhook secret, payments still work: a payment is recorded when
the customer lands back on the portal. What is lost is the customer who closes
the tab first, a refund you make in Stripe's dashboard, and disputes. The
Invoices page says so while it is missing.

### 4. Restart, and check

```
sudo systemctl restart phonesystem
```

**Invoices** now shows *Card payments: on — test mode*, with anything that is
misconfigured listed under it.

### 5. Try it, in test mode

1. Sign in as a customer administrator and open **Billing**.
2. **Add card** → Stripe's page → card `4242 4242 4242 4242`, any future
   expiry, any CVC. You come back to Billing with the card listed.
3. Open an unpaid invoice → **Pay now** → pay with the same test card. The
   invoice turns *paid* and the payment appears in Stripe's dashboard.
4. In Stripe's dashboard, open the webhook: the deliveries should be green
   (`200`). A `401` means the signing secret in `.env` is not this webhook's.
5. Turn **Pay each invoice automatically** on, issue an invoice for that
   account, and watch it get charged (see *When autopay charges* below for
   the timing).

Stripe's other test cards exercise the failures: `4000 0000 0000 9995` is
declined for insufficient funds, `4000 0025 0000 3155` asks for
authentication.

### 6. Go live

Activate the Stripe account (business details, bank account), then replace
both values in `server/.env` with the live ones — the `sk_live_…` key and the
live webhook's `whsec_…` — and restart. Cards saved in the sandbox do not
exist in live mode; customers add theirs again.

---

## When autopay charges, and when it does not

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
- **If the bank wants the cardholder to confirm the payment** (3-D Secure),
  that cannot happen with nobody there. It counts as a refusal, and the
  customer pays that invoice with *Pay now*, where they can confirm it.

A payment is recorded once, whichever arrives first — the customer coming back
to the portal or Stripe's notice — so nothing is counted twice.

## Refunds, disputes and deleting

- **Refund** is on each card payment on the invoice, for the platform
  operator. The money goes back to the card; the invoice is owed again by that
  amount, and can then be voided. A refund made in Stripe's dashboard is
  written down from Stripe's notice.
- **A dispute** (chargeback) is put on the invoice and in the activity log.
  It is answered in Stripe's dashboard, not here.
- **An invoice with a payment against it cannot be deleted** — refund it and
  void it.

## What it costs

Stripe charges a percentage plus a fixed fee per successful card charge, taken
out of what it pays you; see its pricing page for the current rate. The portal
adds nothing and passes none of it on: an invoice for $100 charges the card
$100.

## Settings

| `server/.env` | Default | |
|---|---|---|
| `STRIPE_SECRET_KEY` | — | Turns card payments on |
| `STRIPE_WEBHOOK_SECRET` | — | Lets Stripe's notices be believed |
| `PUBLIC_BASE_URL` | — | Where Stripe sends customers back to |
| `PAYMENT_PROVIDER` | `stripe` when the key is set | `none` turns cards off with the key left in place |
| `AUTOPAY_RETRY_DAYS` | `3,5,7` | Days after each refusal before trying again |
| `INVOICE_EMAILS` | on when cards are on | `true` emails invoices with no processor too; `false` never emails them. An account whose card was charged is told either way |

## What was and was not tested

The portal's side — what it asks Stripe for, how it records what comes back,
who may do what — is covered by the test suite against a stand-in for Stripe's
API, written from Stripe's current API reference. It has **not** been run
against a real Stripe account. Do step 5 in test mode before taking a real
payment; if Stripe refuses a request there, its message appears on the screen
that made it.
