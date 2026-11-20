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

You need a Stripe account and its **secret key**. **Start in test mode**:
Stripe gives every account a sandbox where nothing real is charged.

### 1. Get the key

In the Stripe dashboard: **Developers → API keys**. You want the **secret
key** — `sk_test_…` in the sandbox, `sk_live_…` for real money. Not the
publishable key (`pk_…`); the setup says so if you paste that one.

### 2. Run the setup, on the server

```
cd /opt/phonesystem/app
sudo npm run stripe-setup
```

It asks for what it does not have, checks each answer with Stripe, and writes
the result to `server/.env`:

1. **The portal's public address** (`PUBLIC_BASE_URL`), if it is not set —
   where Stripe sends a customer back to after they pay.
2. **The secret key**, at a prompt that does not show what you type. It asks
   Stripe whether the key is good and tells you which mode it is for.
3. **The webhook.** It creates one at Stripe for
   `https://<your portal>/api/webhooks/stripe`, with the events the portal
   acts on, and saves the signing secret Stripe answers with. You do not
   create a webhook in the dashboard or copy a secret by hand.

   If you already made a webhook for that address in the dashboard, it offers
   to replace it — Stripe shows a webhook's secret only once, so a fresh one
   is the way to have a secret that is known to be right — or to keep yours
   and take its secret at another hidden prompt.

Nothing it prints contains the key or the signing secret.

### 3. Restart, and check

```
sudo systemctl restart phonesystem
sudo npm run stripe-setup -- --check
```

`--check` changes nothing: it asks Stripe whether the key is accepted, whether
the account may take payments, and whether the webhook exists, is enabled and
is sent every event — and lists anything that is not right.

The same check is in the portal: **Invoices → Card payments → Check
connection** (platform operator only). It also shows when Stripe's last
notice arrived, which is the proof that the signing secret is the right one.
The portal's log says at start whether cards are on and in which mode.

### 4. Keeping the keys safe

- **The keys live in `server/.env` on the server and nowhere else.** That
  file is not in git, and should be readable only by the portal's service
  account (`chmod 600`); `--check` says if anybody else can read it.
- **They are not in the code.** The test suite fails the build if a
  Stripe key or signing secret — or any other credential — is ever committed.
- **The portal never shows them.** No screen, API response or log line
  carries the key or the signing secret; a screen is told what kind of key is
  in place and whether it works.
- **Never put a key on a command line**, in a chat, an email or a ticket. A
  command line is kept in the shell's history. The setup refuses a key given
  as an argument and tells you to roll it.
- **If a key is ever exposed, roll it** in the Stripe dashboard (Developers →
  API keys → Roll key), then `sudo npm run stripe-setup -- --rotate` to enter
  the new one and make a new webhook secret, and restart.
- **Optional, and tighter:** a *restricted* key (`rk_…`) that can only do
  what the portal does. Give it write access to Customers, Checkout Sessions,
  PaymentIntents, PaymentMethods, SetupIntents and Refunds, and read access
  to Balance (the dashboard's names for these may differ slightly; a missing
  permission shows up as a refusal that names it). Without access to Webhook
  Endpoints the setup cannot create the
  webhook for you: make it in the dashboard (the URL above; events
  `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `payment_intent.succeeded`, `payment_intent.payment_failed`,
  `charge.refunded`, `charge.dispute.created`) and paste its signing secret
  when the setup asks.

**Sandbox and live are separate.** Each has its own key and its own webhook
with its own secret. Going live is the same setup run again with the live key
(step 6).

**Without a webhook secret**, payments still work: a payment is recorded when
the customer lands back on the portal. What is lost is the customer who closes
the tab first, a refund made in Stripe's dashboard, and disputes.

### 5. Try it, in test mode

1. Sign in as a customer administrator and open **Billing**.
2. **Add card** → Stripe's page → card `4242 4242 4242 4242`, any future
   expiry, any CVC. You come back to Billing with the card listed.
3. Open an unpaid invoice → **Pay now** → pay with the same test card. The
   invoice turns *paid* and the payment appears in Stripe's dashboard.
4. Press **Check connection** on the Invoices page: *Last notice received*
   should now show a time. (In Stripe's dashboard the webhook's deliveries are
   green, `200`. A `401` there means the signing secret saved here is not
   that webhook's — run the setup with `--rotate`.)
5. Turn **Pay each invoice automatically** on, issue an invoice for that
   account, and watch it get charged (see *When autopay charges* below for
   the timing).

Stripe's other test cards exercise the failures: `4000 0000 0000 9995` is
declined for insufficient funds, `4000 0025 0000 3155` asks for
authentication.

### 6. Go live

Activate the Stripe account (business details, bank account). Then, with the
`sk_live_…` key to hand:

```
sudo npm run stripe-setup -- --rotate
sudo systemctl restart phonesystem
sudo npm run stripe-setup -- --check
```

`--rotate` asks for the key afresh and makes the live webhook and its secret.
The check should now say *LIVE mode*. Cards saved in the sandbox do not exist
in live mode; customers add theirs again.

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
