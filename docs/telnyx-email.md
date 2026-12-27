# Sending the portal's mail through Telnyx, on your own domain

Everything the portal emails — password setup links, voicemail-to-email,
received faxes, invoices, quotes — goes through one transport. This page sets
that transport to Telnyx, sending as **your** domain rather than a shared one.

If you already buy numbers through Telnyx this is the cheapest path there is:
the same account, the same API key, the same dashboard, one bill. No AWS
account, no sandbox to escape, no IAM user.

---

## Why your own domain, and not the shared one

Telnyx will send on a shared domain the moment you have a key. It is quicker to
start and worse in every way that matters afterwards:

- **Reputation is shared.** Deliverability depends on what everybody else
  sending from that domain did this week. You cannot see it, influence it, or
  fix it.
- **Recipients see a sender that is not you.** A password reset arriving from
  somebody else's domain is the exact shape of a phishing email, and it is
  treated as one — by spam filters and by people.
- **You cannot move.** SPF, DKIM and DMARC on your own domain are portable. A
  shared domain is not; changing provider means starting reputation over.

So the portal **refuses** a `MAIL_FROM` with no real domain rather than sending
on whatever it is handed. A deployment with a Telnyx key and no `MAIL_FROM`
reports mail as *not configured*, which is true, instead of quietly sending
from `no-reply@localhost`.

---

## Setup

### 1. Turn the Email API on

It is enabled per account in the Telnyx portal, separately from numbers and
messaging. If you cannot see **Email** in the portal, nothing below will work —
the key is fine, the product is not on.

### 2. Point the portal at your domain

```bash
sudo node scripts/telnyx-email.mjs --domain yourdomain.com --create
```

That one command walks the whole chain and stops at the first thing that is
actually wrong:

1. **The key** — does it work against the Email API at all.
2. **The domain** — is it on your account, and created if `--create` is given.
3. **The DNS records** — the five Telnyx wants (ownership, SPF, DKIM, MX,
   DMARC), printed, *and checked against real DNS from this machine*.
4. **`MAIL_FROM`** — is the address the portal sends as actually on that domain.
5. **`MAIL_DRIVER`** — is Telnyx the transport in use.

Re-run it as often as you like; it changes nothing without `--create`.

> **The endpoint is discovered, not assumed.** Telnyx's email API is young and
> their developer docs are not reachable from every network, so the script tries
> the candidate paths with your key and reports which one answered. If none
> does and you *can* see Email in your portal, add the current path to
> `DOMAIN_PATHS` in `scripts/telnyx-email.mjs` — one line, no code change
> anywhere else. This project has already paid once for a vendor path written
> from inference and left to look correct.

### 3. Publish the DNS records

Add them at your DNS provider exactly as printed, then re-run the command. Any
line that still says `MISSING` is one this machine could not resolve.

**Copy the whole value.** The DKIM key is around 400 characters and the script
prints all of it; a terminal that wraps it is still showing all of it. A key
published as its first part resolves, reads as live, and fails Telnyx's check.
(An earlier version of this script cut the printed value at 150 characters,
which is exactly how one deployment ended up with a 150-character key in DNS.)

**The mistake that costs an afternoon:** most DNS interfaces append the zone
for you. Pasting `tlnx1._domainkey.yourdomain.com` into a form that already
appends `yourdomain.com` gives you
`tlnx1._domainkey.yourdomain.com.yourdomain.com`, which resolves nowhere and
looks perfectly correct in the dashboard. If a record stays `MISSING` after
propagation, that is almost always why.

Each record is compared with what Telnyx asked for, after the normalisation
that makes comparing TXT safe (a long key comes back from a resolver in
pieces, and quoting and spacing are not part of the value). Three words:

- **live** — published, and says what it should.
- **DIFFERS** — something is published under that name and it is not this.
  The two usual reasons: a DKIM key cut short by a DNS provider that keeps
  only the first 255 characters (enter it as one record made of several quoted
  strings), or a verification token left over from creating the domain twice.
  The line says what was found.
- **MISSING** — nothing of that type under that name, from this machine.

**"the domain … Telnyx says failed" with every record live.** Telnyx's check
ran before the records existed, and it does not run again on its own. Ask for
another:

```bash
sudo node scripts/telnyx-email.mjs --domain yourdomain.com --verify
```

or press **Verify** on the domain in the Telnyx portal under Email → Domains.
The re-check is `POST /v2/email_domains/{id}/verify`, confirmed against a real
account (it answered 200 and the domain went from failed to verified in the
same run); the script still tries the alternatives after it in case the path
moves.

### 4. Switch the transport over

```bash
# server/.env
MAIL_DRIVER=telnyx
MAIL_FROM=Skyway <no-reply@yourdomain.com>
# TELNYX_API_KEY is already set, for numbers and SMS
```

Then restart the portal. The file is read once, at start; editing it changes
nothing until the service restarts. The first lines of the log say which
transport is in use and why:

```
[mail] Telnyx Email as Skyway <no-reply@yourdomain.com> -- MAIL_DRIVER=telnyx
```

If that line names SES or SMTP instead, the value did not reach the process,
and preflight will say why just above it. The usual cause: `MAIL_DRIVER` is in
the file twice. `server/.env.example` ships it as an empty placeholder
(`MAIL_DRIVER=`), and a `MAIL_DRIVER=telnyx` added *above* that line loses to
it, because the later line wins. Preflight reports the two line numbers;
remove the one you did not mean. **Settings → Email delivery** shows the same
transport and reason beside the test button, so this can be checked from a
browser too.

**Telnyx is never selected for you.** `TELNYX_API_KEY` is already set on any
deployment that buys numbers there, and moving every password reset and
voicemail onto an email product because a key for something else happens to
exist is not a decision the portal should make on your behalf.

### 5. Prove it before it matters

```bash
sudo node scripts/telnyx-email.mjs --to you@example.com
sudo node scripts/telnyx-email.mjs --to you@example.com --attach
```

`--attach` sends a small PDF, which is the shape a received fax arrives in. Run
it **before** pointing fax delivery or voicemail-to-email at this driver — a
voicemail emailed without its recording is a bad way to find out the attachment
fields moved.

**Settings → Email delivery** in the portal does the same thing from a browser
and prints whatever Telnyx said back.

> Accepted is not delivered, and nobody can promise otherwise. Accepted means
> Telnyx took the message. Check the inbox, and the Telnyx portal under Email
> for what happened to it afterwards.

### 6. Hear about mail that comes back

Telnyx accepts a message first and finds out afterwards that the address is
bad, or that somebody marked it as spam. It tells the portal once you ask:

```bash
sudo node scripts/telnyx-email.mjs --domain yourdomain.com --bounces https://portal.yourdomain.com
```

That adds one webhook to the domain at Telnyx, for `email.bounced`,
`email.complained` and `email.delivered`, pointing at
`/api/mail-webhooks/telnyx`. Running it again changes nothing. To do it by
hand, it is one request:

```bash
curl -X POST https://api.telnyx.com/v2/email_domains/DOMAIN_ID/webhooks \
  -H "Authorization: Bearer $TELNYX_API_KEY" -H "Content-Type: application/json" \
  -d '{"url":"https://portal.yourdomain.com/api/mail-webhooks/telnyx","events":["email.bounced","email.complained","email.delivered"]}'
```

`TELNYX_PUBLIC_KEY` must be set in `server/.env` (Telnyx portal → Keys &
Credentials → Public Key). It is the same key texting and porting use. Without
it every notice is refused.

Try it by emailing `hard-bounce@test.telnyx.com`, an address Telnyx keeps for
this. **Settings → System → Mail that came back** lists it.

The list says what each address is used for, and an account whose billing
address it is shows *billing email is bouncing*. A refusal the other server
called temporary is left out. A later delivery clears it, or **Clear** does.
**Nothing is held back**: 911 notices and sign-in codes are always tried.

**Telnyx holds mail back even so.** It puts an address that bounced or
complained on its own suppression list and refuses the next message to it, a
911 notice included. The refusal is shown as such. When the address is good
again, remove it from the suppressions in Telnyx.

---

## When it does not work

- **"MAIL_FROM is not set" / "no sendable domain".** The portal refused before
  contacting Telnyx. Set `MAIL_FROM` to an address on your verified domain.
  Nothing retries this — no amount of waiting sets an environment variable — so
  it fails immediately rather than sitting in the queue backing off.
- **401 or 403.** The key, or the Email API not being enabled on the account.
  It is the same key numbers and SMS use, so a key that works for those tells
  you nothing about this.
- **A complaint naming the domain or the sender.** `MAIL_FROM` is not on a
  domain Telnyx will send for. Re-run `--domain` and read step 3.
- **A complaint naming a field.** The API has moved, or the value is the
  wrong shape. The request body is built in one place — `telnyxBody()` in
  `server/src/services/mailer.js` — and attachments in one function beside it,
  `telnyxAttachment()`; the script sends exactly that body, so a test that
  passes proves the portal's own request. The From goes in `from` as the
  address alone, with the display name beside it in `from_name`. Two real
  refusals settled that: `from_email has invalid format` was the display-name
  form, `Skyway <no-reply@…>`, sent in `from` (their validator names the value
  `from_email`); and `from, to, and subject (or template_id) are required`
  was the address sent as `from_email`. If Telnyx ever rejects `from_name` by
  name, the message is sent again without it.
- **Mail stops after a while.** Telnyx monitors the DNS records for drift. If
  they are removed or edited at your DNS provider, sending stops. `--domain`
  re-checks all of them.

---

## What this replaces

Nothing else has to change. Every feature that sends mail goes through the same
seam, so switching `MAIL_DRIVER` moves all of them at once, and switching it
back moves them back. `docs/amazon-ses.md` covers the SES path if you would
rather run that.
