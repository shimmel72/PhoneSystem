# Setting up Amazon SES

Start to finish: an AWS account with nothing in it, to the portal sending
mail. About twenty minutes of work, plus a wait for production access.

The portal talks to SES over its API rather than its SMTP port. The secret is
never transmitted — each request carries a signature over the exact bytes and
the minute they were sent — and it goes out on 443 rather than 587, which a
good many networks throttle.

**You may not want SES at all.** If you buy your numbers through Telnyx, their
email API sends the portal's mail with the key you already have — no AWS
account, no sandbox to escape, no IAM user, and one bill. It is opt in and
never selected for you.

**See [docs/telnyx-email.md](telnyx-email.md)**, which sets it up on your own
domain in one command:

```bash
sudo node scripts/telnyx-email.mjs --domain yourdomain.com --create
```

The rest of this page is for SES.

---

## Before you start

Decide the **region** and use the same one everywhere. Identities, IAM keys
and the endpoint are all per region, and credentials made in one are refused
in another *as though they were wrong*. `us-east-2` (Ohio) is a reasonable
default; pick the one nearest you and write it down.

You will need access to DNS for the sending domain. This guide assumes
Cloudflare, since that is where `cloudpathway.org` is.

---

## Part 1 — In the AWS console

### 1. Verify the domain

**SES → Identities → Create identity → Domain.**

Enter `cloudpathway.org`. Leave **Easy DKIM** on with RSA_2048, and leave
"Publish DNS records to Route 53" off — your DNS is at Cloudflare.

AWS gives you **three CNAME records** that look like:

```
<selector1>._domainkey.cloudpathway.org  →  <selector1>.dkim.amazonses.com
<selector2>._domainkey.cloudpathway.org  →  <selector2>.dkim.amazonses.com
<selector3>._domainkey.cloudpathway.org  →  <selector3>.dkim.amazonses.com
```

### 2. Add them at Cloudflare — **DNS only**

Cloudflare → your zone → DNS → Add record, one CNAME per row.

> **Grey cloud, not orange.** A proxied CNAME resolves to Cloudflare rather
> than to Amazon, and DKIM verification never completes — SES sits on
> "Pending" indefinitely with no error explaining why. This is the same trap
> that broke `sip.cloudpathway.org`: Cloudflare's proxy is for HTTP and
> nothing else.

Verification usually completes within a few minutes. Refresh the Identities
page until the domain shows **Verified**.

### 3. Add SPF and DMARC

Two TXT records, at the zone root. TXT records cannot be proxied, so there is
no cloud setting to get wrong here.

| Name | Type | Value |
|---|---|---|
| `@` | TXT | `v=spf1 include:amazonses.com ~all` |
| `_dmarc` | TXT | `v=DMARC1; p=none; rua=mailto:postmaster@cloudpathway.org` |

If you already have an SPF record, **edit it** — do not add a second one. Two
SPF records is a permanent error and worse than none. Merge the include into
the existing record:

```
v=spf1 include:amazonses.com include:whatever-you-already-had ~all
```

Start DMARC at `p=none`, which asks for reports and enforces nothing. Move to
`p=quarantine` once you have seen a week of reports and nothing legitimate is
failing.

> On alignment: SES sends with its own MAIL FROM domain by default, so SPF
> aligns to `amazonses.com` rather than to yours. DKIM does align, because SES
> signs with your domain's keys — so DMARC passes on DKIM. That is fine. If
> you later want SPF alignment as well, set a **custom MAIL FROM domain**
> (SES → Identities → your domain → Custom MAIL FROM), which adds an MX and a
> TXT record.

### 4. Create the IAM user

**IAM → Users → Create user.** Name it something like `phonesystem-ses`, and
**do not** give it console access.

Skip the permissions step — leave the user with none for now and click
through to create it. Permissions are easier to attach afterwards, where the
JSON editor is one click away.

### 4a. Attach the policy

**IAM → Users → phonesystem-ses → Permissions tab → Add permissions →
Create inline policy → JSON.**

Inline rather than a managed policy: it belongs to this one user, it is
deleted with them, and it cannot be attached to something else by accident.
A managed policy is for a rule you intend to reuse, and this one is not.

Replace everything in the editor with:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SendSkywayMail",
      "Effect": "Allow",
      "Action": ["ses:SendEmail", "ses:SendRawEmail"],
      "Resource": "*"
    }
  ]
}
```

Next → name it `phonesystem-send-mail` → Create policy.

Two actions because the portal sends raw MIME — it attaches received faxes,
which SES's structured form cannot carry. Nothing else is granted: these keys
cannot read your account, list identities, or spend money on anything.

**Tightening `Resource` (optional, better).** `"*"` lets the key send from any
identity the account has, now or later. Scoped to the one domain:

```json
"Resource": "arn:aws:ses:us-east-2:123456789012:identity/cloudpathway.org"
```

Region and account id are your own — the account id is the 12-digit number
under the account menu, top right. Worth doing if this account will ever hold
a second sending domain; remember to update it if you add one, because the
symptom of a stale ARN is `not authorized to perform ses:SendRawEmail` on a
setup that used to work.

### 5. Create the access key

Open the user → **Security credentials → Create access key** → *Application
running outside AWS*.

> **Not the root user's keys.** The account menu at the top right also offers
> to create access keys, and those belong to the root user — they can buy
> services, delete everything and change billing, and they would be sitting in
> a `.env` file on a host that is scanned continuously. The IAM user above can
> do exactly one thing: send mail. If its key leaks, somebody sends email as
> you, which is bad and revocable in one click.

You get an **Access key ID** (`AKIA…`) and a **Secret access key**. Copy both
now — the secret is shown once and never again.

> These are ordinary IAM keys. They are *not* the separate "SMTP credentials"
> SES also offers; you do not need those, because the portal uses the API.

### 6. Request production access

**SES → Account dashboard → Request production access.**

Do this now, because it takes a day or so and nothing real works until it
lands. A new account is in the **sandbox**: it can only send to addresses you
have verified, at 200 messages a day.

Say what you actually do. Something like:

> Transactional email for a hosted business phone system: quotes to
> prospective customers, received faxes forwarded to the account holder, and
> account credentials to users we provision. Recipients are our own customers
> and their staff. No marketing mail. Roughly N messages a day.

While you wait, verify your own address so you can test:
**SES → Identities → Create identity → Email address.**

---

## Part 2 — In the portal

### 7. Configure it

```bash
sudo -u phonesystem vi /opt/phonesystem/app/server/.env
```

```ini
SES_REGION=us-east-2
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...
MAIL_FROM=Skyway <noreply@cloudpathway.org>
```

`MAIL_FROM` must be at the domain you verified in step 1, or SES refuses every
message — and the refusal names the From address rather than this setting,
which sends people looking in the wrong place.

Two cautions on the file itself, both learned the hard way on this
deployment:

- **Do not quote the `MAIL_FROM` value.** `Skyway <noreply@…>` is fine
  unquoted. An unterminated quote makes everything below it part of that
  value, and those settings vanish silently.
- **Type it rather than pasting**, or check afterwards with
  `grep -n SES_REGION server/.env | cat -A`. An invisible character from a
  browser paste makes a line that looks perfect and parses as nothing.

### 8. Restart

```bash
sudo systemctl restart phonesystem
```

The file is read once, at start. The portal reports at boot if anything in it
failed to load:

```bash
sudo journalctl -u phonesystem -n 20 | grep '\[config\]'
```

### 9. Send a test

**Settings → Email delivery → Send a test email.**

It goes to your own signed-in address and nowhere else. On success you get
SES's message id. Check the inbox — and the spam folder, which on a new domain
is where the first few land until reputation builds.

---

## Part 3 — Hear about mail that comes back

Amazon accepts every message and finds out afterwards that an address is bad,
or that somebody marked the message as spam. It tells the portal if you set
this up; until you do, the portal does not know. The portal must have its
public address in `PUBLIC_BASE_URL`.

1. **SNS → Topics → Create topic.** Type **Standard** (a FIFO topic cannot be
   used), in the same region as SES. Name it `mail-bounces`. Copy its ARN.
2. Let SES write to it. On the topic, **Edit → Access policy**, and add this
   statement, with your own region, account number and domain:

   ```json
   {
     "Effect": "Allow",
     "Principal": { "Service": "ses.amazonaws.com" },
     "Action": "sns:Publish",
     "Resource": "arn:aws:sns:us-east-2:123456789012:mail-bounces",
     "Condition": {
       "StringEquals": {
         "AWS:SourceAccount": "123456789012",
         "AWS:SourceArn": "arn:aws:ses:us-east-2:123456789012:identity/cloudpathway.org"
       }
     }
   }
   ```

3. In the portal, **Settings → System → Mail that came back**: paste the ARN
   in **SNS topic** and **Save**. Do this before the next step. The portal
   answers for that topic and refuses every other.
4. **SNS → Subscriptions → Create subscription.** Topic ARN: the topic.
   Protocol: **HTTPS**. Endpoint: the address the portal shows, which ends in
   `/api/mail-webhooks/amazon`. Leave **raw message delivery** off: without
   Amazon's envelope there is no signature, and the portal refuses it.
5. The portal confirms the subscription by itself, within a minute. It says
   **Connected**. If it still says *Waiting for Amazon*, check that the
   ARN in step 3 is the topic's, then delete the subscription at Amazon and
   create it again.
6. **SES → Identities → your domain → Notifications → Feedback notifications →
   Edit.** Choose the topic for **Bounce** and **Complaint**. Choose it for
   **Delivery** too if you want a bounce to clear as soon as a later message
   is delivered.

Try it: send a message to `bounce@simulator.amazonses.com` (make it an
account's billing email for a moment and email that account an invoice). It is
listed within a minute or so.

**What the portal does with it.** Lists the address, says what it is used for,
and shows *billing email is bouncing* on an account whose billing address it
is. A mailbox that is only full, and an out-of-office reply, are left out.
**Nothing is held back**: 911 notices and sign-in codes are always tried.

**Amazon holds mail back even so.** A new SES account puts an address that
bounced or complained on its own suppression list, and does not deliver to it
again, a 911 notice included. When an address is good again, take it off:
**SES → Configuration → Suppression list → Remove email address.** Then press
**Clear** in the portal.

---

## What the failures mean

**"Email address is not verified"** — the sandbox. Expected until production
access is granted. Verify the recipient, or wait for the request in step 6.

**"The security token included in the request is invalid"** — the access key
is wrong, or belongs to a different account.

**"Signature does not match"** — the secret is wrong, or `SES_REGION` is not
the region the identity was verified in. The right keys against the wrong
region fail exactly like the wrong keys.

**"User is not authorized to perform ses:SendRawEmail"** — the policy in step
4 is missing or attached to a different user.

**"Could not reach email.<region>.amazonaws.com"** — outbound HTTPS, DNS, or
a typo in the region. Note this is *outbound*: no firewall rule of yours and
no Cloudflare Tunnel is involved.

The portal prints the server's own words first and adds an explanation only
where the wording sends people to the wrong place.

---

## When production access arrives

Nothing to change in the portal. Send another test, then send a real one —
switch service on for a user with a real email address and confirm the welcome
message arrives, since that one carries their sign-in and voicemail PIN.

Watch the SES **Account dashboard** for the first week. Bounce rate above 5%
or complaints above 0.1% put an account under review, and the usual cause is a
typo in an address somebody typed into the portal rather than anything wrong
with the setup.
