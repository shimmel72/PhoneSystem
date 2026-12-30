# CPNI operating policy and breach runbook

> **DRAFT FOR A LAWYER TO REVIEW. This is not legal advice and no lawyer has
> read it.** It was written to match how this portal actually works, so that a
> telecommunications attorney has something concrete to correct. The FCC's
> CPNI rules (47 CFR 64.2001–64.2011) were changed in December 2023, carry
> forfeitures, and are read differently by different practitioners. Have the
> attorney confirm every deadline and every "must" below before you rely on it,
> and before any part of it is shown to a customer.

This page is for the owner of the platform: the operator who is the provider
of record. Under the Co-Op and revenue-share reseller agreements that is the
operator for every customer; under the wholesale agreement it is the reseller
for its own customers, and a wholesale reseller needs its own version of this
policy (see [legal/README.md](legal/README.md)).

Each section says which parts **the software does** and which are **yours to
do**. Nothing in the code files a certification, notifies a government agency
or decides whether something was a breach.

---

## 1. What CPNI is on this platform

Customer Proprietary Network Information is what the provider knows about a
customer *because it provides their telephone service*: who they called, when,
for how long, what services they take and what they are billed for. Here that
is:

| Where it lives | What it is |
|---|---|
| Call history (`cdrs` table; the **Calls** page; `GET /api/cdrs`) | Every call: from, to, when, how long, which line, cost |
| Numbers (`dids`; the **Numbers** page) | Which telephone numbers an account holds and where each one rings |
| Lines and routing (extensions, ring groups, queues, IVRs) | How the account's calls are handled |
| Invoices (`invoices`, `invoice_items`; the **Billing** and **Invoices** pages) | Services taken, quantities, amounts, taxes |
| Recordings, voicemail, faxes | The content of calls. Strictly more than CPNI, and treated at least as carefully |
| Subscriptions and plans | What each person on the account pays for |

The customer's name, address and payment card are not CPNI on their own, but a
breach of them is still reportable under the 2023 rules if it is personally
identifiable information. Treat them the same way.

## 2. Who in the portal can see it

Taken from the role checks in the code (`server/src/middleware/scope.js`,
`server/src/middleware/auth.js` and the routes), not from intentions:

| Role | What it can see |
|---|---|
| `super_admin` (platform staff) | Every account on the platform. Can step inside one reseller's book to see only that |
| `reseller_admin`, `reseller_tech` (a reseller's staff) | Every account whose reseller is theirs: calls, numbers, recordings, voicemail, invoices. A technician without the pricing grant does not see wholesale cost or margin |
| `customer_admin` (an account's administrator) | Their own account only: all of its calls, numbers, recordings, voicemail, invoices and its audit log |
| `customer_user` (a person holding a phone) | Cannot sign in to the portal, unless an account administrator gives them a web page of their own (`docs/personal-web-page.md`; off by default). There, and through the mobile and desktop apps: their own voicemail, their own recordings, and the calls on their own lines only. No invoices, payments or account charges |

**A plain user's call history is their own lines.** `GET /api/cdrs` (and its
totals, chart, busiest-lines and export endpoints, and the call figures on
`GET /api/dashboard`) gives a `customer_user` only the calls filed against the
extensions they hold and the line each device they carry rings as. Asking for a
colleague's line answers with an empty list rather than an error, so the app's
recents screen keeps working exactly as it did: the same answer, fewer rows.
`GET /api/billing/invoices`, `/payments` and `/payment-methods` answer a plain
user with an empty list, a named invoice is "not found", and the account's
usage and charges are refused. Account administrators, resellers and platform
staff see what they always did. The rule is in
`server/src/lib/own-lines.js` and is tested in
`server/test/plain-user-scope.test.js`.

## 3. The controls that exist

**The software does these:**

- **Authentication.** Every portal sign-in needs a password, and by default a
  second factor (an authenticator app; a texted code may be added beside it).
  `MFA_REQUIRED=false` turns the default off; accounts marked as carrying
  health information keep it regardless. The mobile and desktop apps ask for
  the same second factor (`MFA_APP`). Sessions end after inactivity and at a
  maximum age, and every request re-checks that the account is still active
  and the session still open.
- **No CPNI over an unauthenticated channel.** There is no route that reads
  call history, numbers or invoices without a signed-in session; the open
  routes are listed and reviewed in `server/test/api-security.test.js`.
- **Calls told to another company, only by the customer.** An account's own
  administrator can have a Slack channel told of missed calls, voicemail, texts
  and faxes, or a webhook of their own. That is the customer sharing their own
  records. So is having each call written into their own HubSpot, Zoho CRM, Salesforce or Zendesk, with both
  numbers, the time, the length and who answered. Staff and resellers cannot
  connect one for them, the page says what is told before they do, and
  connecting, changing and disconnecting are in the activity log. Have the
  attorney confirm that this is enough of a request ([integrations.md](integrations.md)).
- **Account-change notices (47 CFR 64.2010(f)).** The person concerned is
  emailed at once when their password is set or changed (by themselves, an
  administrator, support staff, or a reset or welcome link), when two-step
  sign-in is turned on (which also replaces their backup codes), off, or reset
  by an administrator, when they make new backup codes, when a
  phone for sign-in codes is added or removed, and when the email address they
  sign in with changes — to the old address and the new one. On a customer
  account, a change of the billing contact address is told to both addresses
  (and to the account's administrators when there was no address before), and
  a change of the postal address is told to the billing contact. The notice
  says what changed, when, and by whom in general terms, never the new value,
  and what to do if it was not them. The wording is in
  `server/src/services/email-templates.js` (`ACCOUNT_CHANGES`) and can be
  previewed on the **Email templates** page. A reset of two-step sign-in is
  told to the other administrators as well.
- **A lost authenticator.** Another administrator of the same account can take
  it off (**Users → Reset two-step**), after typing their own password and code.
  Nobody can do it for themselves. Staff from outside the account have to write
  down who asked and how they were identified, which the account can read in its
  own activity log, and for an account's only administrator that the emergency
  procedure was followed ([break-glass.md](break-glass.md)). It ends the
  person's sessions, and the next sign-in still needs the password and sets up a
  new authenticator.
- **Password reset without a support call.** "Forgot password?" emails a
  single-use link that lasts 30 minutes to the address on file — never to an
  address the requester supplies — and gives the same answer whether or not
  the address is an account. Using it does not get past two-step sign-in and
  ends the login's other sessions.
- **The audit log.** Every change anyone makes in the portal is recorded with
  who, when, from which address and what was sent (secrets masked), in the
  database and in an append-only file beside it. Playing or downloading a
  recording or a voicemail is recorded too. Account administrators see their
  own account's log; resellers see their book; platform staff see everything.
- **Customer separation.** Every query is narrowed by the tenancy scope above;
  `server/test/isolation.test.js` checks that one account cannot read another's.

**These are yours:**

- Deciding who on your own staff gets `super_admin`, and taking it away when
  they leave (disable the login under **Staff**; that ends their sessions).
- **Telephone and in-person requests.** The rules forbid releasing call detail
  over the phone unless the caller gives a password set up for the purpose, or
  you call them back at the number of record, or you send it to the address of
  record. The portal has no "telephone password". Until it does, your support
  staff must not read call details to a caller; send them to the portal or
  mail them to the address on file, and write that rule into your support
  script.
- **Marketing.** If you or a reseller use CPNI to sell anything beyond the
  service the customer already takes, the opt-in / opt-out notice and record
  rules (64.2007–64.2009) apply. The portal sends no marketing and keeps no
  consent records.
- Training staff on this policy, and a disciplinary process for misuse
  (64.2009(b)). Keep a dated record of who was trained.

## 4. The annual certification — due 1 March

Every year, by **1 March**, an officer of the company signs a certification
that the company has operating procedures that comply with the CPNI rules,
covering the previous calendar year, and files it with the FCC in **EB Docket
No. 06-36** through the FCC's Electronic Comment Filing System. It comes with a
statement explaining how the procedures comply, any actions taken against data
brokers, and a summary of customer complaints about unauthorised release of
CPNI received in the year (64.2009(e)).

**The software does not file this.** What it can give you for the statement:
this page, the audit log (the **Audit log** page, exportable as CSV), and the
list of notices in section 3. Put a recurring reminder in your calendar for
mid-February.

## 5. On a breach

A breach is somebody getting, using or disclosing CPNI (or customer personal
information) without authorisation — including by mistake. A stolen staff
password that was used to read call history is one. So is an export emailed
to the wrong customer.

**Yours to do, in this order:**

1. **Contain it.** Disable the login that was used (**Staff** or **Users** →
   disable; this ends its sessions at once). If a password was taken, have the
   person change it from their own **Settings**, which also forgets every
   browser remembered for two-step sign-in (a reset by an administrator ends
   sessions but leaves remembered browsers alone). If the switch or the server itself is involved, follow
   [backup-restore.md](backup-restore.md) and keep a copy of the database and
   `audit.log` *as they were* before changing anything.
2. **Work out what was reached.** The audit log (database table `audit_log`
   and the `audit.log` file beside the database) says who did what from which
   address. Note which accounts and which records.
3. **Report it to the federal agencies within seven business days** of
   reasonably determining that a breach happened, through the central
   reporting facility at **https://www.cpnireporting.gov**. One report there
   reaches the FCC, the United States Secret Service and the FBI. *(Lawyer to
   confirm: the 2023 amendments changed the timing and added a threshold below
   which an annual summary may be filed instead.)*
4. **Then tell the affected customers**, without unreasonable delay after the
   federal report, unless the Secret Service or FBI asks you in writing to
   wait. *(Lawyer to confirm the current waiting rule and the required content
   of the customer notice.)* Tell them what happened, what information was
   involved, what you have done, and how to reach you.
5. **Keep records for at least two years**: the date you found the breach, the
   date and copy of the federal report, the date and copy of each customer
   notice, and what was involved (64.2011(d)). Keep them somewhere other than
   the server that was breached.

State breach-notification laws may also apply, with their own deadlines and
their own regulators. That list is for the attorney.

## 6. Who does what — summary

| | The software | You |
|---|---|---|
| Passwords, two-step sign-in, session limits | Yes | Decide who gets staff roles; remove leavers |
| Notices when sign-in or contact details change | Yes, by email | Make sure mail is configured (no mail, no notices — the portal logs that it could not send) |
| Self-service password reset | Yes, when mail and `PUBLIC_BASE_URL` are set | — |
| Audit log of changes and of recordings/voicemail played | Yes | Read it; export it for the certification |
| Telephone requests for call details | No | Support script: never read CPNI to a caller |
| Marketing consent | No | Only if you market with CPNI |
| Annual certification by 1 March | No | File in EB Docket No. 06-36 |
| Breach report via cpnireporting.gov within 7 business days | No | Yes |
| Customer breach notices | No | Yes |
| Two-year breach records | No | Yes |
| Staff training and discipline records | No | Yes |
