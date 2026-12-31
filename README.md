# Skyway — multi-tenant Asterisk portal

A React front end and Node/SQLite back end for running an Asterisk-based phone
service as a **wholesale platform**: you operate the switch, resellers sell it
under their own brand, and their customers administer their own PBX and pay
their own bills.

**It is a telephone system.** Video meetings are not in it; team chat, with who is
available, is, and is off until you make it available to an account. How far the portal can be used with a keyboard or a screen reader is in
[docs/accessibility-statement.md](docs/accessibility-statement.md).

Three consoles, one codebase, one API — each role sees a different slice of the
same data:

| Console | Who signs in | What they see |
|---|---|---|
| **Platform** | `super_admin` | Every reseller, every customer account, the whole switch, rate decks, trunks, platform-wide billing |
| **Reseller** | `reseller_admin` | Only the customers *they* sold: accounts, DID inventory, their own plans and branding, their invoice book |
| **Customer** | `customer_admin` / `customer_user` | One account: extensions, phone numbers, call routing, call history, invoices and payment methods |

![Platform overview](docs/screenshots/02-superadmin-dashboard.png)

---

## Requirements

| Tool | Version | Why |
|---|---|---|
| **Node.js** | **24 LTS** (pinned in `.nvmrc`) | Runtime for the API and the build. Another version only warns — npm prints `EBADENGINE` and carries on. |
| **npm** | 11+ | Ships with Node 24. Install scripts are approved explicitly via `allowScripts` in `package.json`. |
| **Python 3** | 3.9+ | `better-sqlite3` is a native module. A prebuilt binary is used where one exists; otherwise npm falls back to node-gyp, which requires Python 3. Also runs `npm run doctor`. |

```bash
nvm use              # picks up .nvmrc (24.19.0)
npm run doctor       # checks node, npm, python and the native module's ABI
```

`npm run doctor` is the first thing to run when something is off. It separates
two things that are easy to confuse:

- **Warnings** — you're off the pinned Node or npm. Advisory: the project is
  tested on 24, but it does still install, test and build on Node 22.
- **Failures** — something is actually broken right now. The one this stack is
  prone to: `better-sqlite3` compiled against one Node ABI and then loaded on
  another, which otherwise reports an error that never mentions Node versions.

Add `--strict` to treat version drift as a failure too — CI uses it, since a
mismatch there means the pin has slipped rather than that a contributor is on a
different machine.

---

## Run the demo

```bash
npm install          # installs both workspaces
npm run seed         # loads demo data (3 resellers, 8 customers, ~21k CDRs)
npm run demo         # builds the SPA and serves everything on :4000
```

`npm run start` builds the interface first if it is missing or out of date, so
it serves the whole portal rather than the API on its own. That check costs a
directory walk and nothing else once the build is current, which is every
restart of a running deployment. `npm run demo` forces a rebuild regardless;
`SKIP_WEB_BUILD=1` turns the whole thing off, for images that build separately.


Or `npm run setup` to install, seed and check the toolchain in one go.

Open <http://localhost:4000>. The sign-in page has **one-click demo logins** for
each role. Every demo account uses the password `demo1234`:

| Role | Email | Scope |
|---|---|---|
| Platform admin | `super@platform.demo.com` | Everything |
| Reseller admin | `admin@northwind.demo.com` | Northwind's 4 customers |
| Reseller admin | `admin@beacon.demo.com` | Beacon's 3 customers |
| Customer admin | `admin@acme.demo.com` | Acme Manufacturing only |
| Customer user | `user@acme.demo.com` | Acme, self-service only |

Sign in as the reseller and then as the platform admin to see the same screens
narrow and widen — that contrast *is* the demo.

For development with hot reload:

```bash
npm run dev          # API on :4000, Vite on :5173 with a proxy
```

`npm run reset` rebuilds the demo database from scratch.

---

## What's in the demo data

Deliberately not uniform, so the dashboards show something real: an overdue
invoice, a suspended account, a trial, a reseller whose trunk is offline, spare
DIDs sitting in inventory, and 90 days of call records with weekday/weekend
shape and a growth trend.

Out of the box the PBX driver is **simulated** — calls start and end on their
own, so "Live calls" moves and CDRs accumulate while you watch, with no
Asterisk attached. Point it at a real switch by setting `ASTERISK_DRIVER=ami`
(see [docs/asterisk-integration.md](docs/asterisk-integration.md)).

Putting it on a real server: [docs/deploy-centos10.md](docs/deploy-centos10.md)
walks through CentOS Stream 10 (or Alma/Rocky/RHEL 10) with Asterisk 22 —
systemd, nginx and TLS, SELinux, spool permissions, and what to check before
you take live calls. [docs/backup-restore.md](docs/backup-restore.md) is what
is backed up every night, what is not, and how to rebuild the server from a
backup. [docs/postgres-migration.md](docs/postgres-migration.md)
covers moving the data to PostgreSQL, which is what realtime needs.

Handing somebody a phone that configures itself:
[docs/phone-provisioning.md](docs/phone-provisioning.md) covers the templates,
the file each vendor asks for, and how to serve them without publishing every
SIP password on the account. Phone provisioning > Test phones tries a make and
model with no phone on the desk: software that reads the file by that maker's
rules, registers with the switch and takes a call. It is a simulation, so try
one real phone of each family before a large roll-out.

Card payments — Pay now, cards on file, autopay, refunds — are
[docs/payments.md](docs/payments.md). No card processor is built in at the
moment, so they are off and payments are recorded by hand; that page says what
connecting one involves.

Selling to a medical practice makes you a Business Associate, and this platform
stores voicemail, recordings and faxes — so the conduit exception does not
cover it. [docs/hipaa.md](docs/hipaa.md) maps the Security Rule's technical
safeguards onto this code: what is already there, the three features that leak
PHI by design, and what is contract work rather than engineering.

Call records, numbers and invoices are CPNI under the FCC's rules.
[docs/cpni.md](docs/cpni.md) is a draft operating policy and breach runbook,
for a lawyer to review: who in the portal can see it, the controls the code
provides (two-step sign-in, the audit log, "Forgot password?" and the notices
sent when sign-in details change), the annual certification due 1 March, and
what to do on a breach. It says which parts are the software's and which are
yours.

---

## A guided tour

`docs/demo.html` is a self-contained walkthrough of all three consoles — open it
in any browser, filter by role, and click any screenshot to view it full size.
Regenerate it after retaking screenshots with `node docs/build-demo.mjs`.

## Screens

| Platform | Reseller | Customer |
|---|---|---|
| ![](docs/screenshots/03-superadmin-resellers.png) | ![](docs/screenshots/10-reseller-customers.png) | ![](docs/screenshots/14-customer-extensions.png) |
| Resellers and their revenue | The reseller's own book | Extensions and SIP setup |
| ![](docs/screenshots/05-superadmin-live-calls.png) | ![](docs/screenshots/12-reseller-plans.png) | ![](docs/screenshots/17-customer-billing.png) |
| Live channels and registrations | Plans they can sell | Usage, invoices, payment |

---

## Look and feel

**One palette, taken from the mark.** `brand` is the blue of the logo's frame
(500 is `#3B82F6`, the exact value in it) and is the portal's single accent —
buttons, links, the active nav item, anything selected. It replaced a
hardcoded indigo that matched nothing. `accent` is the orange of the S, and is
deliberately **not** a general accent: orange already means something here — a
handset that has not registered, a plan priced below cost, a line nobody holds
— and spending it on ordinary buttons would leave the portal with no colour
that means *look at this*. It appears in the mark, and as the gradient rule
under a page heading, where it cannot be read as a status. Both are `@theme`
tokens in `web/src/index.css`; changing the ramp there recolours the portal.

**Light and dark, decided before the first paint.** `web/public/theme-boot.js`
puts the class on the document, then `src/lib/theme.tsx` reads it back and
lets the toggle change it. It is a file rather than an inline script because
the portal's CSP is `script-src 'self' blob:` with no `unsafe-inline` — an
inline block is refused outright and the only sign of it is a console error,
which is how the first attempt at this failed silently. A stored choice wins;
with nothing stored the operating system decides, and keeps deciding, so a
machine that switches at sunset takes the portal with it. Nothing is written
to storage until somebody actually picks one.

Doing it there rather than in an effect inside the app shell fixed two things.
Every load used to flash white before React mounted, worst on the slowest
connection. And the shell only mounts once you are signed in — so the sign-in
screen had **no dark mode at all**: it carried the `dark:` classes and nothing
ever set the class they hang off.

**The logo is the platform's, and only shows where that is true.** A reseller
who has set `brand_name` gets their own name, colour and initial on their
sidebar, because to their customers this portal is theirs and Skyway is nobody
they have heard of. Everyone else gets the Skyway mark. The sign-in screen
always shows it — nobody has signed in yet, so there is no reseller whose
brand should be standing there. `web/src/components/Brand.tsx` is the one
place the mark is drawn; `web/public/favicon.svg` is the same geometry for the
browser tab.

---

## Architecture

```
web/     React 18 + Vite 8 + TypeScript + Tailwind v4 + TanStack Query
server/  Node 24 + Express + SQLite (better-sqlite3), JWT auth, zod validation
```

No build step on the server, no ORM, no external services. The API serves the
built SPA, so production is one process and one file on disk.

### Lists and paging

Every list that grows with use shows **10 rows**, with **10 / 25 / 50 / 100**
on the footer of the table. It lives in `DataTable` rather than in each page,
so a list cannot be added without it and the control cannot drift between
screens.

**The chosen size is remembered per table.** Per table rather than one setting
for the portal, because the answer genuinely differs — a hundred phone numbers
at a time is useful and a hundred invoices is not — and re-picking it on every
visit is the kind of small friction nobody reports and everybody feels. Which
is why every paging table names itself: an unnamed one would silently share a
neighbour's setting, or silently forget. Only the size is kept; restoring a
page *number* would drop somebody on page seven of a list that has changed
since they last looked. A stored value that is not currently on offer falls
back to 10 rather than putting an unreachable option in the select.

Two modes, and which one a table uses depends on where the rows come from:

- **Client-side** (`paginate="devices"`) for lists the API returns whole —
  extensions, devices, numbers, users, resellers, customers, resources,
  routing, queues, trunks, registrations, live channels, rate decks, port
  orders.
- **Server-side** (`paginate={{ ...paging, total }}`) for lists that are
  fetched a page at a time — call history, recordings, voicemail, the activity
  log and the fax log. `usePaging(name, query)` holds the state, takes the same
  name, and takes what the query depends on — because **narrowing a filter
  while on page seven** asks for rows that no longer exist and blanks a list
  that plainly has matches.

Deliberately not paged: the dashboard's "top five" and "recent ten" panels, and
the payment-methods table. Those are summaries with a fixed size, and a footer
under three rows is furniture.

**The count in the footer is the whole list, not the page.** That needs the
endpoint to report a `total` alongside the rows, and needs the client to keep
it: `api()` unwraps the `{ data }` envelope, which quietly dropped `total`, so
the call-history footer counted the rows it held and said "1–50 of 50" on a
list of three thousand. `apiPage()` keeps the envelope. `/system/audit` gained
`offset` and `total` at the same time — it took a limit and nothing else, so
the screen could show the first hundred entries with no way to reach the
hundred-and-first.

### Tenancy model

```
platform  ──<  reseller  ──<  tenant (customer)  ──<  users ──< extensions
                    │              ├──< DIDs, ring groups, queues, IVRs      │
                    │              ├──< CDRs                                 │
                    └──< plans  >──┴──< invoices, payments                   │
                                                        plan (subscription) ─┘
```

**Users, extensions and devices are three different things.** A user is a
login; an extension is a number people dial; a device is a thing that
registers — a desk phone, a softphone, a mobile app, an ATA.

```
user ──< devices >── extension
```

One person may have several devices, and they all ring together on their
line. Either may also be unheld: a device with no user is a shared handset
(lobby, conference room), and a line with no user is a shared line.

**An extension can land on anything a call can reach**, not only on a person:
a ring group, a queue, an IVR menu, a mailbox, a fax line, or a number
somewhere else. `assigned_type` says which, and the tenant's dialplan reaches
the first three by `Goto` to the number they already have — one definition,
not a second copy of it. A line pointed at something other than a person has
no holder and no SIP credential, because a number that opens a menu has no
handset to give one to.

**The PIN the portal shows is the PIN the phone wants.** `voicemail.conf` sets
`passwordlocation=spooldir`, so app_voicemail reads the PIN from `secret.conf`
beside the mailbox and falls back to the generated file only when that does not
exist — which is what stops a PIN changed from a handset being reverted by the
next sync. Both directions are written now: a PIN changed in the portal is
pushed to the spool immediately, and the sync reconciles the two with the most
recent change winning (`pin_changed_at` against the file's mtime, so editing a
mailbox name cannot outrank a real handset change). `npm run doctor` reports any
mailbox where the two disagree, because otherwise the symptom is somebody
reading out a correct-looking PIN that the phone refuses.

**A menu option can go anywhere a call can go.** "Press 1 for sales" reaches
an extension, a ring group, a queue, a mailbox, another menu (including
itself, for "press 9 to hear this again"), the dial-by-name directory, an
outside number, or a plain hang-up. Before this an option could reach the
three things that are a number in the tenant context and nothing else, so
"press 2 to leave a message" was not something the product could express.

The types live in one place, `lib/destinations.js`, shared by the form that
validates a save and the generator that renders the dialplan — so a type
offered on screen is a type that will save, and a type that saves is one the
switch can carry out.

Every destination is checked against the account making it, **when it is
saved**. `dest_type` used to be a bare string with no lookup: a typo saved
cleanly, rendered an option pointing at nothing, and was discovered by a caller
pressing 2 and hearing the not-in-service tone weeks later. Two options
claiming the same digit are refused for the same reason — both render, Asterisk
takes the first, and the second silently does nothing. A destination deleted
*after* the fact still renders as a warning plus the not-in-service prompt,
because the switch has to do something, and `npm run doctor` lists every option
in that state.

An option that dials an outside number goes through the account's own outbound
context, so it uses their trunk, is rated against the wholesale deck and counts
against their channel cap. The account's caller ID is set explicitly first:
the normal path picks that up from `cid-<tenant>`, which is keyed by the
extension placing the call, and a menu transfer has no extension — without it
the leg out would present the number of whoever rang in.

**Somewhere to go when nobody presses anything.** A menu also answers the
caller who pressed something that is not on it and the one who pressed nothing
at all. Both are retried first, and then land wherever the menu says — any of
the destinations above. Hanging up is still the default, and is now a choice
rather than the only thing the product could do.

**One account, listed under a company.** A person may only be given a line at
a company they are an *endpoint user* of — a row in `endpoint_users` pairing
their login with that tenant. A plain customer login gets one when it is
created, since holding a phone is what a phone account is for. An
administrator who needs a desk phone does **not** get a second account: their
existing login is added to that company's list, and the listing is what makes
them assignable. Remove it and they are an administrator again with no lines;
the login is untouched either way.

**A customer administrator may hold a line, and loses nothing by it.** The
person who runs a small company's phone system usually also sits at a desk on
it, so service is theirs to have. Switching it on leaves their role and their
`account_kind` alone: they sign in at the same door and see the same screens.
That is asserted rather than assumed — service touches `account_kind`,
`endpoint_users` and a subscription, and any of those could plausibly be made
to imply "phone account, not administrator" by a later tidy-up, which would
take screens away with nothing saying so.

**Service is three things at once, granted and revoked together.** A line, a
number the outside world can reach it on, and the **subscription plan** it is
sold under — all asked for in one act, on the Service toggle. Switching it off
puts all three back: the line is released as a shared one, the number returns
to the account's spare pool, and the plan comes off the login so the seat
stops billing. The line and the number stay with the account; the company
keeps what it is paying for.

**That toggle is the only place a subscription is assigned.** It used to be
set when a login was created and editable on the login form afterwards, so one
fact was decided on three screens — producing people billed for a seat with no
line, and people holding a line subscribed to nothing, with no screen showing
the other's answer. Creating a login now never subscribes anybody, and the
login form refuses a plan change and says where to make it. *Reseller* plans
are a different thing entirely — how a reseller earns, set on the reseller —
and are untouched by any of this.

**The platform publishes the plans; a reseller prices them.** There is one
shelf, and it is the operator's: what a plan is called, how many lines it
carries, and what a seat on it costs a reseller are all set under **Platform →
Subscription plans**. A reseller's editing power over that shelf is exactly one
number — what *they* charge — set from their own Plans page, which stores their
priced version of the plan and leaves the platform's untouched. Two resellers
can sell the same plan at different prices; neither can change what it is.

That boundary is the money. Wholesale is what a reseller owes the platform, so
an edit box around it is an edit box around their own bill — a reseller who
could name their own cost would name zero, and on a markup agreement that is
the whole price kept and nothing owed. Which is also why resellers no longer
publish plans of their own: an invented plan has no platform plan behind it,
so there is nothing it costs. Plans made under the old rule are left alone —
they carry a source plan and a real wholesale, so they bill correctly.

Two things follow, and both are deliberate. A platform plan **nobody has
priced still sells**, at the platform's own price, so publishing one makes it
available that day rather than invisible until every reseller has been round
to price it. And a plan a reseller *has* priced replaces the platform's on
their list rather than appearing beside it — one entry per sellable plan, so
the picker on the Service dialog never offers the same plan twice with the
money quietly different depending on which was clicked.

Repricing sets the price for **new** subscriptions. Anyone already on a plan
stays on what they were sold; moving them is an act on that person, done under
Service on their own row.

The operator's way in went missing for a while: "Plans" was moved under a
reseller along with "Accounts", on the reasoning that the platform operator has
no customers of their own. True of accounts, and not of the shelf — it answers
to nobody's name but the operator's — so the effect was an operator who could
only reach their own plans through some reseller's pricing page. It sits in the
Platform section now, beside Wholesale rates, which is the same kind of
question.

**And a handset needs somebody who holds a line, not merely somebody who
could.** Those are two questions and both are asked: being an endpoint user is
what makes a person *assignable*, and holding a line is what makes a phone
assigned to them ring. Only the first used to be checked, so adding a phone
for somebody with no service succeeded — a real SIP credential, registered to
Asterisk, shown as assigned on every screen, ringing nothing, because a
device's line is derived from the person's. The check asks *"would
`impliedExtensionFor` find them one"* rather than counting rows, so it cannot
drift from the derivation that actually decides it: a person whose only line
is **disabled** is refused for the same reason as a person with none. Shared
handsets belong to nobody and are unaffected. The same rule guards mobile app
sign-in, which reaches the same place from the other end.

**Platform and reseller staff are a different table, and cannot hold a line
at all.** `staff` carries them; `users` is the people at a customer. That is
not bookkeeping — `endpoint_users.user_id` references `users(id)`, so there is
no row a staff login could occupy, and the customer role enum on `users` has
no staff role in it. A reseller admin written into `users` used to appear
among a customer's people with a Service toggle beside their name, and turning
it on gave an extension to somebody who sells accounts rather than answers a
phone. Reseller logins are created and edited from the reseller itself —
*Resellers → Edit → Sign-in* — or on the Staff page; both write through the
same `/staff` routes.

**Deleting a person frees what they held.** Their extension number, their SIP
credential and their email address all become available again, because the
lines and handsets that were solely theirs go with them. The confirmation
names them first — the numbers, the handsets, and that callers to those
numbers will reach nothing — because the consequences of deleting somebody
mostly land on other people. Only on delete:
**disabling** somebody keeps their number reserved, which is the point of
disabling rather than deleting — a person on leave comes back to their own
extension. A shared line has no owner and is never touched by either.

**The SIP credential belongs to the device**, not to the extension. That is
what makes revoking a lost laptop a one-device job instead of changing the
password on someone's line and re-provisioning the handset on their desk as
well. Asterisk gets one PJSIP endpoint per device, and the dialplan dials all
of an extension's active devices at once.

That ownership is what makes self-service safe. A plain user may change call
forwarding, DND and voicemail on **the lines they hold**, rename **their own
devices**, and read only their own SIP credentials. Before extensions had an
owner, "same tenant" was the only check — so any colleague could forward your
calls, or read your SIP password and register as you.

Isolation is enforced in **one place** — `server/src/middleware/scope.js` —
which attaches a `req.scope` describing what the caller may touch. Routes ask
the scope for a SQL predicate or call `assertTenant()`; they never re-derive
the "which rows are mine" rule:

```js
super_admin     -> every tenant
reseller_admin  -> tenants where reseller_id = theirs
customer_*      -> exactly their own tenant
```

Two details that matter:

- A customer passing `?tenantId=` for someone else's account is **ignored**,
  not rejected — they are pinned to their own tenant.
- Cross-tenant reads return **404, not 403**, so the API never confirms which
  tenant ids exist.

### Numbers at the carrier that are not on the page

**First, check the portal is talking to a carrier at all.**
`NUMBER_PROVIDER` defaults to `simulated`, so pasting a `TELNYX_API_KEY` into
`server/.env` and reading no further gives a deployment where every symptom is
an absence: the five-minute reconcile does nothing, numbers assigned in the
carrier's console never appear, and numbers ordered through the portal are
invented. The portal now says so at boot and on the page, and:

```
sudo node scripts/carrier-numbers.mjs
```

prints which carrier answered, what it holds, what the portal holds, the state
of every number and the trunk it is on, and every connection the portal knows.
`--csv` for a spreadsheet. Read-only — it imports nothing.


**Phone numbers** shows what the portal holds. That is not always what the
carrier holds, and every way the two drift apart is silent — the number keeps
being rented and nothing anywhere accounts for it.

So a platform administrator gets **"N numbers at the carrier are not on this
page"**, which names the trunk each one is on and why it is missing:

| State | What happened |
|---|---|
| **On another account's trunk** | The portal has it under one account, the carrier has it on another's trunk. A call lands in the trunk's account on the switch while every screen here says otherwise — both look healthy |
| **On a trunk this portal did not create** | Made by hand in the carrier's console. An imported number is attributed by the connection it is on, and the portal only knows the ones it created, so this cannot be filed automatically |
| **On no trunk at all** | Bought at the carrier, never attached. Rented, and no call on it can reach the switch |
| **Not imported yet** | On a known trunk; the reconcile has not run since it appeared. Arrives within a few minutes |
| **Held as spare stock** | In the inventory under a reseller and given to no account — which is why it does not show while this page is scoped to a customer |

**Claim** files one number under an owner you name. One number and one explicit
owner, deliberately: the reconcile leaves these alone precisely because it
cannot tell whose they are, and an "import everything" button would be the same
guess with a nicer surface — on a platform with several resellers, that is one
of them silently receiving another's numbers and their monthly charge. Claimed
numbers arrive **unrouted**, because whose a number is and what it rings are two
separate decisions.

Platform only. There is one carrier account and it is the platform's; a reseller
reading its raw inventory would be looking at numbers about to be attributed to
somebody else.

### Number porting

Reached from **Phone numbers**, as two buttons that each open their own tab —
because you want a number brought in while looking at the numbers you already
have, and a port is then followed over days rather than read once:

| Button | Opens | For |
|---|---|---|
| **Port a number in** | `/porting` | Raising an order, adding numbers, uploading the LOA, submitting |
| **Port status** | `/porting/status` | Watching one: where each number has got to and when it moves |

They are separate screens because raising an order and waiting on one are
different jobs. The status board is read-only, carries the numbers and the
committed date on the card, refreshes itself every minute, and says **how old
each answer is** — an unqualified status is worth much less than a stale one
you know is stale. "Check with carrier" (`POST /porting/refresh`) asks the
carrier about every order still in flight in one go, skipping drafts and
finished orders, which have nothing to tell us.

**Who may do what**, and why:

| Role | Sees | Can do |
|---|---|---|
| `customer_user` | nothing — the area is closed to them | nothing |
| `customer_admin` | their own company's orders and the board | watch, and ask the carrier for a fresh status |
| `reseller_admin` / `super_admin` | their whole book | everything |

Porting is not self-service. Submitting a port is a commitment made to a third
party under the **reseller's** carrier relationship, so the reseller owns the
order from the start — an order half-filled by somebody who then cannot submit
it is worse than one the reseller drives throughout. A customer administrator
still gets a live answer to "where is my number" without ringing anyone, which
is what refreshing is for. The API enforces this; the UI just stops offering
buttons that would 403.

**Both screens follow the account picker.** Selecting Acme shows Acme's ports
and nobody else's — with an explicit toggle back to the whole book, where
orders are **grouped by company**, in-flight companies first, since a shared
board is otherwise a stack of references with no way to see whose port is
whose. Raising an order while working in a company assigns it to that company:
the create form pre-fills it, and `POST /porting?tenantId=` accepts it, so
nobody has to say it twice and no order lands unassigned.

Both screens search by number (`?number=`), matching on digits so
`216-555-0100`, `(216) 555 0100` and `+12165550100` all find the same order;
people ring up about a number, not about PORT-00042.

An order raised before a company is chosen is the reseller's own work in
progress and groups under "not assigned to a company yet". A customer must
never reach one even though they carry their provider's `reseller_id`: the
carrier account number on it belongs to whichever company it is about to be
assigned to, which is not theirs.

Bringing numbers in from another carrier is a slow conversation with someone
else's company, so it is modelled as an **order that accumulates state**
rather than a request that returns an answer:

```
draft ──> submitted ──> pending ──> foc ──> completed
   │           │            │         │
   └───────────┴────────────┴─────────┴──> rejected / cancel_pending / cancelled
```

Those names follow the industry flow rather than being invented here, so
Telnyx's own states (`in-process`, `exception`, `foc-date-confirmed`,
`ported`…) map on without translation loss. `foc` is the firm order
commitment — the date the losing carrier has agreed to.

Forward moves are allowed from any live state; **backward ones never are**.
That is deliberate: a carrier can confirm an FOC date without ever reporting
in-process, and a lost webhook makes the next one skip a step. Insisting on
our ordering would leave the portal showing "submitted" for numbers that have
already moved. The one exception is `draft`, which can only be submitted —
nothing can report a port as complete that was never filed.

`cancel_pending` is not `cancelled`: the losing carrier still has to be told,
and a port occasionally completes anyway. Showing "cancelled" while numbers
are still moving is a lie somebody then has to unpick.

- **Numbers are tracked individually**, not as a list on the order, because
  carriers routinely accept some and reject others.
- **Every transition is recorded**, ours and the carrier's. A port is slow
  and someone will ask why their number has not moved yet.
- **A completed port creates the DIDs**, assigned to the customer and left
  `unrouted` — a number that starts ringing somewhere arbitrary the moment it
  lands is worse than one that says "not in service".
- A customer **raises and tracks** a port for their own account; the reseller
  **submits** it, since it commits their account with the carrier. The
  account PIN is withheld from customer-facing responses.

**Telnyx does the porting.** The flow is: portability check → create order →
attach the LOA and a bill copy → confirm. Nothing is with the losing carrier
until the confirm step. The LOA is generated by Telnyx *from the order*, so
the details on the form are the ones the losing carrier matches against,
rather than a template we fill in separately and get subtly wrong.

Status afterwards arrives by **webhook** (`porting_order.status_changed`),
verified by Ed25519 signature — see below. Polling still exists for
reconciliation, because webhooks get lost and a port that silently stopped
moving is the failure customers notice.

**Ports out** are tracked too. We cannot block one — the FCC expects a losing
carrier not to obstruct a port — but the account has to be told and billing
has to stop on the right day rather than the day someone notices. A port-out
webhook is matched to an account by looking the numbers up in our own DIDs,
never by trusting the payload to say whose they are.

Set `PORTING_DRIVER=telnyx`, `TELNYX_API_KEY` and `TELNYX_PUBLIC_KEY`. The
default is a simulator: orders advance as a pure function of how long ago
they were submitted, one in twelve is rejected, and any number ending `00` is
not portable — so every branch is reachable on demand rather than by luck.

### Webhooks

`POST /api/webhooks/telnyx` is unauthenticated by definition, so the
signature is the only thing between a stranger and *"your port completed"*.
Three details it gets right, each of which is a way this is commonly got
wrong:

- Mounted **before `express.json`**, with `express.raw`. The signature covers
  the exact bytes sent; letting the JSON parser touch the body first replaces
  it with a parsed object and every signature fails for a reason that looks
  like a crypto bug.
- The signed message is `{timestamp}|{body}`, and the timestamp is checked
  against a 5-minute window — a genuinely-signed delivery replayed an hour
  later is refused.
- Once the signature is good it **always answers 200**, including for events
  it does not understand. A 500 turns one unknown event type into a retry
  storm.

An event naming an order we do not hold is recorded and ignored — never
created.

### Emergency calling (E911)

**A dispatchable location belongs to a device, and to nothing else** -- not
to the person who holds it, not to the line it rings as, and not to a phone
number. A number's billing address
says nothing about where the human holding the handset is sitting, and a
person is not in one place either — someone with a desk phone at the office
and a softphone on their laptop at home is in two, and a single address would
be wrong for one of them. So each *device* has a registered location: company
name, the holder's name, and the full street address including the floor,
suite or room needed to find them inside the building.

**Telnyx does the actual 911 delivery**, via *dynamic emergency endpoints*:
one endpoint per device, pre-registered with an address and a callback
number. Telnyx returns a `sip_from_id` and a `sip_geolocation_id`, and the
call to `911` carries them: the `sip_from_id` as the caller id, which the
trunk sends as `From` and `P-Asserted-Identity`, and the
`sip_geolocation_id` in a `Geolocation` header — see
[The road to the carrier](#the-road-to-the-carrier-and-what-happens-when-there-is-none)
for exactly what is sent on which road, and what has not been proven yet.
That is why locations are per device — Telnyx's static E911 keys an address
to a *phone number*, which cannot distinguish a desk phone from a home
softphone sharing one.

**Recording an address is not the same as registering it.** An address typed
into the portal that the carrier has never seen will not reach a PSAP, so the
two states are tracked separately and the screens say which is which. Only a
device that is both complete *and* registered counts as covered.

```
type in address ──> "Check address"  ──> "Save & register"  ──> covered
                     (carrier         (carrier stores it and
                      validates)       returns the SIP ids)
```

Changing the address afterwards clears the registration, because the carrier
is now holding the wrong one.

Two US rules shape this:

- **Kari's Law** (47 CFR 9.16) — 911 must be reachable by dialling 911, with
  no prefix, and someone on site must be alerted when it happens. The
  generated dialplan puts `exten => 911` first in the context so nothing can
  shadow it, accepts `9911` as well (what the law forbids is *requiring* the
  prefix), and tells somebody on site as the call is placed — see
  [The on-site notice](#the-on-site-notice-karis-law) below.
- **RAY BAUM'S Act §506** (47 CFR 9.8) — what reaches the PSAP must be a
  validated street address plus enough detail to locate the caller. The
  location is compiled into a lookup context keyed by the **endpoint that
  placed the call**, so the address that travels with a 911 call is the one
  registered to the device it was dialled from — not to the number it rings
  as, which cannot answer "where is this caller".

A device with no registered location **is still dialled through** — refusing
to place a 911 call would be far worse — but it is tagged `UNREGISTERED` so
the gap is visible in the logs and on the Emergency page rather than passing
silently. It presents its callback number (below), never an empty caller id:
Telnyx answers a call
with no caller id with 404, and connects one from a real number it holds no
address for as an *unregistered* emergency call, which reaches a person who
has to ask where the caller is. An account that holds no number at all has
nothing to present. `/e911/coverage` lists every device that would send no
location.

**It is said before anybody has to look.** Adding a phone is never refused,
and the answer that makes one carries `e911` beside `data` when the phone has
no registered address, or when nobody on site would be told of a 911 call. The
Devices page and the account's home page show the same in red, and the
account's administrators and the reseller are emailed
(`server/src/services/e911-missing.js`): once a phone has gone fifteen minutes
without an address, at most every four hours for new ones, and once a week
while anything is left. It is always one message for the whole account, and it
stops by itself when the last one is put right. The first look after an update
finds the phones that never had an address, and sends each account one message.

Unlike plans or extension assignment, **a plain user may change the location
of their own devices**: they are the one who moves, and making them file a
ticket to correct the address an ambulance is sent to would be the less safe
design. They cannot read a colleague's — where somebody works from is not the
office's business. **Registering** an address with the carrier commits the
account to a third party, so it stays an administrator's job — except for a
**mobile app or softphone**, which moves with the person it is assigned to:
that person may register it themselves (RAY BAUM'S Act), and the audit log
says it was them. A desk phone, an ATA or any other device that stays where
it is installed is registered by an administrator only.
Every change is audited with the previous address, because the question asked
after an incident is what the system held at the time of the call.

> **Not yet verified against a live Telnyx account.** The request shapes come
> from Telnyx's docs, not from a 200. Run `npm run telnyx:smoke` with a
> sandbox key before trusting either integration -- it calls the real API and
> reports every field the code assumes but Telnyx does not send.

Set `E911_PROVIDER=telnyx` and `TELNYX_API_KEY` to talk to Telnyx; the
default is a simulator that validates addresses the way an MSAG lookup does
(rejecting a PO box, or a street with no number) so the screens work without
credentials. 911 leaves by the account's own carrier trunk, which the portal
generates; `deploy/asterisk/pjsip-emergency.conf` is an optional dedicated
endpoint, needed only by an account that has no trunk of its own, and worse
than nothing when installed with the placeholder credentials it ships with.
`deploy/asterisk/scripts/notify-911.sh` is the switch's own copy of the
Kari's Law on-site alert: the portal sends the notice without it, and it is
worth installing as the way out that still works when the portal is down.

**Test by dialling 933, never 911.** The dialplan generates a 933 entry that
takes the same road and sends the same things. **A pass is Telnyx reading
back the phone's callback number and the right address, and saying that
emergency routing is active.** Anything else is a fail: the wrong address, no
address, the right address described as *unregistered* or with routing
*inactive*, or a call that ends at once. The same call sends the on-site
notice, marked as a test — and the notice arriving proves the notice, not the
call.

#### When a login or a line is switched off

A desk phone, a conference phone or an adapter on it is not taken off the
switch, because somebody may still pick it up. It is kept for **emergency calls
only** (`devices.status = 'emergency_only'`): it calls 911, 933, 988 and 711,
by the same entries and with the same address and callback number as before, and
every other number is answered with the not-in-service recording. An app, a
softphone or a speaker on the line is switched off.

The phone's number tells callers it is not in service, as any switched-off line
does, with one exception: **for two hours after a 911 call from it (fifteen
minutes after a 933 test) calls to the number it gave ring that phone**,
whatever the opening hours or the blocked callers say, so a dispatcher who is
cut off can ring back. The switch keeps that by itself, in its own database,
and needs nothing from the portal while it does.

- Everything comes back when the login or the line is switched on again, and
  only what went with it: a phone somebody switched off or changed by hand since
  stays as they left it (`devices.disabled_by`).
- A person whose login is switched off is signed out everywhere, and the PIN of
  their mailbox stops working until the login is on again. Their line, number,
  messages, recordings and 911 registrations are not touched.
- The account's administrators are emailed the names of the phones, and the
  Activity log has them.
- **Devices → Edit → Status** chooses *Emergency calls only* for a phone by hand,
  and says that one switched off completely will not reach 911.
- Phones that were on a switched-off line before this existed are listed on
  **Emergency (E911)** and changed only when an administrator presses the button.

The rules are in `server/src/lib/leaver.js`, the switch's part in
`renderEmergencyOnly` and `renderEmergencyBack` (`services/asterisk.js`), and an
account with no such phone gets the configuration it always did. The only active
administrator of an account, and the only platform administrator, cannot be
switched off, deleted or given another role (`lib/last-admin.js`).

#### Where a device's 911 address is set

Every screen that shows a device sets its address, with the same form and the
same requests (`PUT /e911/:deviceId`, *Check address*, `POST
/e911/:deviceId/register`, *Check with carrier*):

- **Devices** — a **911** column on every device (*registered and live*,
  *saved, not registered*, *no address*); click it to set the address. The
  edit dialog has a 911 section, and adding a device asks straight away for
  its 911 address, since a new phone rings within a minute and nothing about
  it says a 911 call from it would carry no address.
- **Users → a person → Devices tab** — each of their devices with its 911
  address and status, and **Edit** and **Register**.
- **Users** — the **911 (devices)** column is a roll-up of the person's
  devices (*2 of 3 devices located*), linking to their devices. A person has
  no address of their own.
- **Emergency (E911)** — the full list, as before.
- **The mobile app** — the configuration it fetches carries an `emergency`
  block, and it may set its own address; see
  [docs/mobile-softphone.md](docs/mobile-softphone.md#emergency-this-phones-911-address).

A line once had a 911 location of its own as well
(`extensions.e911_location_id`). No 911 call ever read it — the dialplan
looks up the calling device — and it let an administrator read another
account's address back on their own profile page. **The update removes it**:
on its first start the portal writes one audit-log row per line that pointed
at a location (`e911.line_location_removed`; under the account when the
location was its own, with the address; for platform staff only, without the
address, when it was another account's or no longer existed) and then drops
the column. No device's address changes, and nothing is copied anywhere. A
browser tab opened before the update that still sends the field has it
ignored, not refused. `dids.e911_address` is likewise no longer read or
written; the column is kept, empty on new rows, so nothing reading `dids.*`
breaks.

#### What deleting a device does at the carrier

The carrier keeps a registered device's address and endpoint — and bills for
them — until they are removed. **Deleting a device now removes them**: from
the Devices page, and when a device goes with its line, with a person, with an
app install retired over the limit, or with a fax line. The ids are written to
`e911_carrier_leftovers` with the delete, in one transaction, and then the
carrier is asked (endpoint first, then the address); the row is deleted once
it has answered. An endpoint or address that another device still uses is
never removed.

**The carrier never stops a device being deleted.** When it cannot be
reached, or refuses, the device is deleted all the same, the Devices page says
so, and the account's Emergency page lists it under **Left at the carrier**,
with the carrier's words and a **Remove at carrier** button (`POST
/e911/leftovers/:id/remove`, an account administrator's). One still listed
after the carrier keeps refusing can be removed in the Telnyx portal by hand,
then the button pressed once more to clear the line. With the simulated
carrier, `E911_SIMULATED_REMOVAL=unreachable` or `refused` makes the removal
fail the same two ways, for trying the screens; nothing has to set it.

**Changing a registered device's address** does the same for the old
registration: the carrier cannot move an endpoint, so registering again makes
a new one, and the old endpoint and address used to stay at the carrier with
nothing to say so. The save now lists them under **Left at the carrier**, and
the server's background sweep removes them a few minutes later (not at once:
the switch can go on naming the old endpoint for up to a minute after a save).
One the carrier refuses stays listed with its words, as above.

**Deleting an account** asks once more about anything still listed there, and
the rows go with the account. Whatever the carrier still holds for it —
those, and its phones' own registrations, which closing has always left alone
— is given by the carrier's ids in the delete's answer and in the audit log
(`tenant.deleted` / `tenant.purged`, `e911_left_at_carrier`), to remove in the
Telnyx portal. The cancellation summary counts both kinds.

**Check the Telnyx portal once by hand:** an emergency address set on a phone
*number* (Telnyx's static E911, in each number's settings in the Telnyx
portal) is not something this portal sets, reads or removes, and on a
number that also carries a device's calls it can put the wrong address on a
911 call. If any number shows one that somebody set by hand, remove it there;
addresses belong to devices.

#### The callback number, and the name

What a dispatcher rings back when a 911 call drops is chosen by **one
function**, `emergencyCallback()` in `server/src/services/e911.js`, and it
asks who answers: a number routed straight to the line the phone is on; else
the line's caller ID, then the account's, when something answers them; else
another number of the account that somebody answers; and a number that rings
nothing only when the account has nothing else — said, then, wherever the
number is shown. Only ever an active number the account itself holds. A
number an administrator types for a phone is used instead and kept. Both
places that need the number read that function and nothing else: the
registration sent to the carrier, and the caller id the location table gives
a phone with no registered address (`E911_FROM_ID`) and a registered phone's
last resort (`E911_CALLBACK`). A registered phone's own trunk attempt presents
the number the carrier already holds for it (`E911_FROM_NUM`), which is the
one that function gave when the phone was registered. Ordinary outbound calls are not affected; they
present what `presentedBy()` chooses, as before. The name is likewise one
function, `emergencyName()`: the name typed for the phone, else the account
and the user the phone is assigned to, else the user whose line it is on.

**The carrier keeps the number and the name it was given** when a phone was
registered, until it is registered again, so both are stored beside what
would be sent today (`e911_locations.registered_callback`,
`registered_name`; `callback_source` says whether the number on file was
typed or chosen). The Emergency page shows **911 calls back to** for every
phone, with what ringing it reaches, and lists under **Gaps to close** each
registered phone whose number at the carrier is no longer the account's,
**rings nothing**, or is not what would be sent now — with the number it
would send instead and a **Register again** button (`POST
/e911/:deviceId/register`; `POST /e911/reregister-flagged` does every flagged
phone on the account, except one whose number at the carrier is not the
account's and may have been typed on purpose before the portal recorded who
chose it — that one says so and keeps its own button; one press works for
about forty seconds and reports the phones it did not reach as remaining).
Registering again creates the new endpoint before removing the old one,
reads it back until the carrier says it is activated, and leaves the phone on
the registration it had — the new endpoint deleted again — if the carrier
refuses, rejects it, or has not activated it in time. A phone registered for
the first time keeps an endpoint the carrier is still activating, as it
always did, and shows *registered, not yet activated* until **Check with
carrier** finds it activated. Whether the carrier
takes a second endpoint on an address it already holds is not yet proven; if
it refuses, the phone keeps what it had and the refusal says what to do (see
*Not yet proven* in the guide). Nothing registers a phone again
automatically. `scripts/asterisk-doctor.mjs` warns under **Emergency
callback numbers**, naming each account and phone, and warns too — never an
all-clear — when it could not read an account. A callback number is typed
with its country code; exactly ten digits are stored as `+1` and those
digits, and any other number without a `+` is refused.

**After updating, check each phone registered before this release** on the
account's Emergency page; where it is flagged, register it again, wait a
minute for the sync, and prove it with 933 — the number read back must be
the phone's own. See
[Emergency calls: the callback number](docs/deploy-centos10.md#emergency-calls-the-callback-number).

#### The road to the carrier, and what happens when there is none

911 and 933 are dialled as those digits, never through the outbound context
that ordinary calls use. Each account's entry tries, in order:

1. **`telnyx-emergency`** — a dedicated endpoint an operator may install by
   hand from `deploy/asterisk/pjsip-emergency.conf`. It is first because it
   always was, and nothing ahead of that first `Dial()` has changed.
2. **The account's own carrier trunk** (`trunk-<id>`), when the first attempt
   ended with `CHANUNAVAIL` or `CONGESTION` — the endpoint is not on the
   switch, the carrier could not be reached, or it turned the call away at
   the door. A switch with no `telnyx-emergency` at all fails that first
   attempt at once, without sending anything, and goes straight on. A call
   the carrier took and answered `BUSY` or left unanswered is not placed
   twice. A **registered** phone with a number to present is placed through
   the trunk's **911 companion**, `trunk-<id>-e911`, instead (below); if that
   attempt never left the switch (cause 3 — the companion is not loaded) it
   is placed by `trunk-<id>` as before.
3. **The same trunk once more, as an unregistered caller**, when the carrier
   itself *refused* the call as the phone is registered — the trunk attempt
   ended `CHANUNAVAIL` with any cause but 3 (nothing was sent) or 18 (the
   carrier never replied). This time the call presents the phone's callback
   number, and no location id. It exists because what a registered
   phone presents is the unproven part (below): without it, registering a
   phone could be the thing that stops its 911 call, while the unregistered
   phone on the next desk — which presents a plain number — gets through. A
   call that connects this way reaches a national centre that has to ask the
   caller where they are, and Telnyx bills it as an unregistered call; that
   is a worse call than a registered one and a far better one than none. A
   phone with no registered address has already presented its plain number
   and is not offered a third time.

An account with no trunk of its own has only the first road, exactly as
before. **The portal does not write `telnyx-emergency` itself**: two PJSIP
objects of one name make Asterisk refuse the whole PJSIP configuration —
every phone and trunk — and the portal cannot see an endpoint somebody
installed by hand, so generating one would risk the entire switch to fix one
call. Using the trunk the portal already generates adds no object at all.

**What the carrier is sent.** Telnyx's dynamic E911 page asks for the
callback number in `From` (+E.164), the device's `sip_from_id` in
`P-Asserted-Identity`, and its `sip_geolocation_id` in `Geolocation`. A
registered phone's trunk attempt sends exactly that. The trunk endpoint
cannot: it builds `P-Asserted-Identity` from the caller id (`send_pai`), so
the two are always the same, and a hand-added one beside it arrives twice or
not at all. So `renderTrunks()` writes, for the trunk an account's 911 calls
use, a companion endpoint `trunk-<id>-e911`: the same aor, outbound auth,
transport, `from_domain`, codecs, media encryption, DTMF and NAT settings and
accountcode — taken from the trunk's own option list — with `send_pai=no`,
`send_rpid=no`, `trust_id_outbound=yes`, `identify_by=ip`, a context nothing
defines, and no registration or `identify` section, so it only ever places
calls and the trunk's registration and inbound matching are untouched. The
dialplan sets the caller id to `E911_FROM_NUM` — written into the location
table for a registered phone, the callback number the carrier holds for it
(`registered_callback`, else the number on file, else the rule's), digits and
a leading `+` only — and the pre-dial handler `[e911-out-<account>]` adds
`P-Asserted-Identity: <sip:sip_from_id@trunk host>` and the `Geolocation`
header on the carrier's leg. Every other phone, and the last resort, goes by
`trunk-<id>` exactly as before, with the id cleared so no second identity is
added. The older lines that add headers on the *calling phone's* channel are
still in the entry and still do nothing: a header added there does not travel
to the carrier's leg. They were left because removing them changes lines
ahead of the first `Dial()` for no gain. So the hand-installed
`telnyx-emergency` road still sends the `sip_from_id` in both `From` and
`P-Asserted-Identity` and no `Geolocation`; `deploy/asterisk/pjsip-emergency.conf`
says what would have to change for it to send the documented form.

> **Not proven against Telnyx.** Until this release the trunk sent the
> `sip_from_id` in both `From` and `P-Asserted-Identity`, and the first
> production server's 933 tests from two registered phones were refused in
> that form. That the missing number was the reason is inferred from
> Telnyx's page, not seen in a capture. Until a 933 call from a registered
> phone reads back its callback number and the right address and says
> routing is active — with no *refused as registered* on the page — treat the
> location as unproven; when it does not, a SIP trace of that 933 call is
> what Telnyx support will ask for (see *Proving the registered form* in the
> guide).

**When no road connects, it is said — four times.** The lines after the last
`Dial()` run only when nothing answered:

- the switch logs an `ERROR` naming the account, the phone, and what each
  attempt ended with (`could not connect 911 from …`);
- it raises `UserEvent(EmergencyCallFailed, …)`, every call-time value
  filtered, and the portal writes the outcome on that call's row;
- the account's Emergency page shows **THE CALL DID NOT CONNECT** beside the
  notice's own result, with the reason in plain words — *the switch has no
  emergency trunk it can use*, *the carrier answered 404 — this phone's number
  or address is not enabled for emergency calls there*, and so on;
- the operator is emailed at once (below).

A call nothing was reported about reads **not known**, never *connected*: the
switch reports failures, and the absence of one is not proof of a
conversation.

**When the carrier refuses a phone as registered, that is said too** — before
the third attempt, because a call that then connects leaves no line to say it
from. The switch logs a `WARNING` (`was refused by the carrier as registered`)
and raises `UserEvent(EmergencyCallRetried, …)`; the row's outcome becomes
`retried`; the Emergency page shows **REFUSED AS REGISTERED — OFFERED AGAIN
WITHOUT THE ADDRESS** with the carrier's answer in words; and the operator is
emailed on the same terms as a failure — every time for 911, once per
cooldown for 933 tests. If the third attempt fails as well, the failure
replaces it on the row within the second and its own email follows. On a 933
test this outcome is a **fail** whatever the carrier then reads back: it
means a real 911 call from that phone would not carry its address.

**Finding it before anybody dials.** `sudo node scripts/asterisk-doctor.mjs`
asks the switch which endpoints it has and puts an **Emergency calling** line
first among its 911 checks. It **fails** with
`911 CALLS FROM THIS SYSTEM WILL NOT CONNECT`, naming each account, when an
account's roads are all missing from the switch, not being answered by the
carrier, or installed with the placeholder credentials; and it only warns
when it cannot ask the switch at all. The sync prints the same headline as a
`WARNING` — which `--quiet` does not silence — on **every run for as long as
an account has no road**, whether or not that run changed anything. So it is
in `journalctl -u phonesystem-sync` every minute until it is fixed, and in
what `update.sh` prints whichever run happened to write the new files. (A
switch on which every account has a road says so once, on a run that
reloaded it, and is not repeated.) Both also **warn** —
`REGISTERED PHONES ARE SENT TO THE CARRIER IN THE FORM IT REFUSED`, naming
the endpoint — when an account has a road but its trunk's `trunk-<id>-e911`
companion is not on the switch: those calls still go, by the trunk in the old
form. Both check the switch's side only. That the carrier *accepts* the call
is something only 933 proves.

#### The on-site notice (Kari's Law)

When 911 is dialled, somebody at the site has to be told, so a person can
unlock the door and meet the responders. Each account names one place for
that on its **Emergency (E911)** page — *Send the alert to* — and it is
either an email address or an extension to ring.

**The portal sends it.** The 911 entry in the dialplan raises an event on the
manager interface as the call is placed (`UserEvent(EmergencyCall, …)`), and
the portal, which is already listening there, does the rest
(`server/src/services/emergency-notice.js`):

- **An email address** gets an email through the portal's own mail transport
  (the one every other message uses — `MAIL_DRIVER`), in the account's brand.
  It says who dialled, from which extension and phone, the registered
  location, and the time in the account's timezone. The subject is
  `911 CALL PLACED from extension 1001 (Dana Reeves)`.
- **An extension** is rung. The phones on that line show `911 CALL EXT 1001`
  and the call comes *from* 1001, so calling the missed call back reaches the
  person who dialled. Whoever answers hears a beep, "nine one one",
  "extension", and the digits of the extension that dialled, three times.
  The announcement is built from prompts in Asterisk's core sound set and
  the contexts it runs through (`e911-alert-<id>` and `e911-say-<id>`) are
  generated per account; there is nothing to record or install. The alert
  rings the line's phones directly, so Do Not Disturb, a forward or a
  voicemail greeting cannot turn it away. An app that is asleep rings only
  if push is configured — put a desk phone on the alert extension.
- **Mobile numbers, by text, as well.** Up to five, under *Text these mobiles
  as well* on the same page (`server/src/services/notice-text.js`). The texts
  leave at the same moment as the notice above and do not wait for it, so a mail
  server that hangs does not hold them up. Each records its own result, and what
  the carrier later says about delivery replaces it. They are an addition: the
  account's alert target above is still what every check asks about. A text is
  sent only from a number approved for texting — one of the account's, or the
  platform's `SMS_FROM_NUMBER` or messaging profile — and otherwise the page says
  that it will not arrive. It carries the phone, the address and the time, and
  not the caller's name. The dialplan has no part in it.

**Nothing about it can hold the emergency call.** Raising the event costs the
channel nothing, the alert to an extension is a separate call the switch
places, and the line that runs the script starts it in the background with
`TrySystem()`. (It used to be `System()`, which ends the call when the script
is not installed.)

**The switch keeps a second way out.** `notify-911.sh` is still run by the
dialplan, beside the event, when the account has a target. It writes
`/var/log/asterisk/e911-notify.log`, emails through the host's own `sendmail`
if there is one, and rings the alert extension through the same contexts. It
depends on nothing but the switch. So one 911 call to an email target can
produce two emails — one from each path, each saying which path sent it — and
that is the intended trade. An alert extension rings once: whichever path is
second finds the call already ringing and stops. (That guard is the dialplan
function `TRYLOCK()`, and the alert reads which extension dialled with
`CUT()`. Both are in every standard build; the doctor warns when the switch
is missing either one, names the module to load — `func_lock`, `func_cut` —
and says what the alert loses without it. It still rings.) Nothing installs
or updates the script; a server keeps the copy it has, and an older copy
keeps working with the arguments it has always been given:

```bash
sudo install -D -m 0755 deploy/asterisk/scripts/notify-911.sh /var/lib/asterisk/scripts/notify-911.sh
```

**Every call is recorded**, in the `emergency_calls` table: the account, the
extension and phone, the caller name and location the call carried, the time,
where the notice was sent, by which path, and what became of it — `sent`,
`ringing`, `answered`, `unanswered`, `no_target` or `failed`, with the mail
server's or the switch's own words when it failed. (`filed` is the `file`
mail driver, which writes the message to disk and sends nothing.) The call
itself is recorded beside that, separately, because one says nothing about
the other: `call_outcome` is `failed` when the switch reported that no road
connected it, with the dial status, the cause and the reason in words;
`retried` when the carrier refused it as registered and the switch offered it
again as an unregistered caller with no failure reported since; and empty —
*not known* — otherwise, including for every call made before this was
recorded.

The name and the address are shown **as they were registered**. What the
switch reports on the event has lost its commas, apostrophes and accents —
`37-11 30th Ave, Suite 2-B` arrives as `37-11 30th Ave Suite 2-B`, and from a
dialplan older than `lib/dialplan-filter.js` with no hyphen either —
so where the phone is known the notice, the row and the page take both from
the portal's own record of that phone, the one the dialplan was written
from. Only when that record is still what the switch sent: an address saved
since the last sync is not shown as the one the call carried, and a call the
switch sent with no address stays `UNREGISTERED`. In those cases, and for a
phone the portal cannot name, the text is the switch's, without its
punctuation.

**What the account's administrator sees.** The Emergency page lists the most
recent 911 calls and 933 tests under *911 calls and tests*, each with who
dialled, the location that was sent, what became of the call itself — **THE
CALL DID NOT CONNECT** and why, or *not known* — and the result of the
notice. The
*On-site alert* tile reads *Not working* when the target is an extension the
account does not have or one with no phone on it. Plain users do not see the
list.

**What the operator sees.** When 911 is dialled and the account has no alert
target, or the notice could not be delivered — the mail server refused it, no
phone on the alert extension could be reached — the portal emails the
reseller's support address and the platform alert address (`ALERT_EMAIL`, then
`MAIL_FROM`; the same people an outbound ceiling tells), naming the account,
what was attempted, what went wrong and how to fix it. At most one such email
per account per hour (`E911_ALERT_COOLDOWN_MIN`, default 60), counted
separately for real calls and for tests, so an afternoon of 933 calls is one
message and does not use up the one a real call is owed. Every call is also a
line in the portal's log beginning `[e911]`.

**The operator is texted as well**, when `ALERT_SMS` is set: the mobile the
watchdog texts, under the same rule for whether texting is live. About a real
911 call the text leaves beside the email; about a 933 test, only when the email
could not be sent. The text has a cooldown of its own. When neither way works
the call's row on the Emergency page says so in red, with the reason for each
for staff, and the platform operator is told on that page beforehand.

**A 911 call that did not connect is emailed every time**, to the same
people, under the subject `<account>: A 911 CALL DID NOT CONNECT`, with what
the switch said and what to do. No cooldown applies to it — there is no
number of failed 911 calls it is right to stay quiet about. A failed **933**
test is emailed once per account per cooldown, counted apart from the notice
emails above, so a morning spent testing a broken route is one message and
the real call that follows is still told.

**A 911 call placed while the portal was not listening is added late.** The
event is sent once, so a call placed while the portal was restarting,
updating or cut off from the switch is one nobody told it about. When it
reconnects it reads the switch's own call records back
([Call records survive an outage](#call-records-survive-an-outage)), and any
911 or 933 call in them that is not on the Emergency page is added there, once,
at the time it was dialled and marked *Added late*. For a 911 call the account's
alert address, when it is an email, and the people who run the platform are each
sent one message whose subject starts with `LATE NOTICE` and which says that
this is not happening now; several calls are one message. The alert extension is
not rung for an old call, and a 933 test is listed without a message. The
switch's own script does not need the portal and may have told the site at the
time. The address shown is the one on file when the call was added, because the
record does not say what the call carried. A notice that could not be sent is
tried again at each reconnection for a day. Needs the switch's local copy of the
records; without it, only a call that ends after the portal is back is found
(`server/src/services/late-emergency.js`).

**Testing it.** Dial **933** from any phone on the account. The carrier reads
back the address it holds, and the portal sends the same notice it would send
for 911 with `TEST ONLY` at the front of the subject (the alert extension
shows `TEST 933 EXT 1001` and hears "nine three three"). The call then
appears on the Emergency page as a *933 test* with its result. That is the
whole proof of the *notice*: if the front desk received the test, they will
receive the real one. The proof of the *call* is what the carrier says on the
line — the callback number, the right address, and that emergency routing is
active.

**Finding the gap before an emergency.** `node scripts/asterisk-doctor.mjs`
lists every account that has a phone in service and nowhere for its alert to
go, and says whether the switch's own copy of the script is installed and
current. It is a warning: a missing target never blocks a phone from being
added or a call from being placed. (Whether the call has a road to the
carrier is its own line, **Emergency calling**, and that one fails.)

#### The 911 notice, the service terms, and 933 tests

The FCC rules for this kind of service (47 CFR 9.11(b)(5)) expect every
customer to be told plainly how 911 here differs from a landline, and the
provider to keep a record that they were. The portal does what it can about
that, and leaves three things to you.

**The notice.** `docs/legal/911-notice.md` is the notice: power and internet
outages, a registered address that is not a location, softphones and the
mobile app, testing with 933, keeping the address current, and what happens
while the service is interrupted. Its first line under the title carries a
version (`**Version 1, dated …**`). After signing in, a customer
administrator whose own acknowledgement of the current version is not on
record sees a full page with the notice, a checkbox and a box for their typed
name, and nothing else of the portal until they accept; *Sign out* still
works. Each administrator is asked once per version. Raise the version and
everyone is asked again. Platform staff and resellers are never asked, and
are refused if they try to accept for a customer. Plain users are phone
accounts that sign in only to the desktop and mobile apps, so the web portal
never shows them the page; the server already answers `/api/legal/pending`
and `/api/legal/accept` for their app tokens, ready for the apps to ask.

**Nothing on the server waits on it.** No route refuses because an
acknowledgement is missing: the phones, the apps, the mobile sign-in and the
API carry on exactly as before, and if the question cannot be asked (an
older server, a restart) the portal is shown. A notice file that is missing,
has no version line or still holds a `[bracketed placeholder]` is shown to
nobody, and the log says why in a line starting `[legal]`.

**The service terms**, `docs/legal/customer-service-agreement.md`, are a
draft until the platform operator publishes them, and while they are a draft
nobody is asked to accept them anywhere. Publish them only once a lawyer has
approved them. The approved text reaches the server like any other change:
commit it to `docs/legal/customer-service-agreement.md` on `main` and run
`update.sh`. Do not edit the file on the server itself, because the next
update stops at a file changed in place. Then: Agreements → *Customer
Service Agreement* → *Publish this version*. Publishing is refused while
any `[bracketed placeholder]` is left (including one that runs over a line
break) or the text still opens with its *Draft … not reviewed by a lawyer*
note, and refused if the file changed since the page was loaded. The published
text is frozen in the database, so editing the file later changes nothing
anyone accepted; publishing the edited file is a new version, and each
account's administrators are asked again. One administrator accepts the
terms for the account. There is no unpublish.

**On a quote.** The public quote page shows the notice, and the terms once
published, each with its own checkbox above the name box; *Accept* stays off
until each is ticked. What was accepted (version, a hash of the exact text,
the typed name, time, address and browser) is recorded with the quote and
copied to the account when the quote is converted, so its first
administrator is not asked to accept the same terms again. The 911 notice is
acknowledged by each administrator personally, so they are still asked for
that once at their first sign-in. A quote accepted from
a page opened before this release still goes through; nothing is recorded,
and the administrator is asked at first sign-in.

**The record.** Every acceptance is a row in `legal_acceptances`: account,
person, document, version, a SHA-256 of the text they saw, when, the IP
address, the browser, and the typed name. The table has no foreign keys and
the database refuses to change or delete a row, so closing an account or
removing a person leaves the evidence in place. Customers shows, per account,
whether the current notice (and the terms, once published) were accepted,
when and by whom, with two downloads: *911 acknowledgements (CSV)*, one line
per account, and *Every acceptance*, every row ever recorded, including
accounts since closed. Resellers see their own customers.

**933 tests, phone by phone.** On the Emergency page, *933 tests, phone by
phone* lists every phone with its last 933 call and what the switch recorded
about it. Only the person listening hears what the carrier read back, so an
account administrator or staff records it: **passed**, **wrong number**,
**wrong address** or **no routing**, with a note. Each result keeps who
recorded it, when, and the address, callback number and carrier endpoint the
phone was registered with at that moment. The card flags phones never
tested, phones whose last test failed, and phones registered differently
since they passed (a new address, a new callback number, or registered with
the carrier again). A plain user can neither read nor record the list. A
missing test never holds up registering or provisioning a phone.

**Softphones.** The browser phone shows its own 911 notice before it is first
used ([docs/browser-phone.md](docs/browser-phone.md)), and setting up a
softphone by scanning a code shows its 911 address, and what that address does
not cover, before the code ([docs/phone-provisioning.md](docs/phone-provisioning.md#a-softphone-by-scanning-a-code)).
The account's notice covers the desktop and mobile apps.

**What the portal cannot do for you:**

- Publish the terms, and only once a lawyer has approved them.
- Put a 911 warning sticker on every phone you send out, with spares for
  phones the customer buys elsewhere.
- Dial 933 from each phone, listen, and record the result on the Emergency
  page; and do it again for every phone the card flags.

#### 988, 711 and the other three-digit numbers

Two more numbers connect from every line on every account, written into each
account's dialplan straight after 911 so nothing the account has numbered can
answer instead:

- **988** — the Suicide & Crisis Lifeline. Every interconnected VoIP provider
  has had to connect it since July 2022.
- **711** — the Telecommunications Relay Service, which a deaf or
  hard-of-hearing caller reaches the telephone network through.

They are dialled straight at the account's own carrier trunk as `988` and
`711` — which is what Telnyx routes — and deliberately skip everything that
can refuse an ordinary outside call: the outbound ceiling, the international
and premium dial permissions, and call recording (no recording, no
announcement). A suspended account can dial them. The line's normal outbound
caller ID is presented, so a counsellor who is cut off can ring back. An
account with no trunk of its own sends them by the emergency endpoint 911
uses, and that endpoint is also the second attempt when the account's trunk
cannot carry the call. For a carrier that wants a different number, set
`DIAL_988_AS` or `DIAL_711_AS` in `server/.env`; nothing needs setting
otherwise.

The rest of the N11 range:

| Dialled | What happens |
| --- | --- |
| 211, 311, 511, 811 | Sent to the carrier as dialled, under the account's normal outbound rules (ceiling, recording, caller ID). |
| 411, 611 | Not sent anywhere. The caller hears the not-in-service recording. `*411` is still the company directory. |

**None of these can be given to anything new.** 211, 311, 411, 511, 611, 711,
811, 911, 933, 988 (and 9911, which is answered as 911) are refused as the
number of an extension, ring group, queue, menu, receptionist, paging group,
mailbox or parking range, with a message that says why. Anything an account
*already* had on one is left exactly as it was, and
`sudo node scripts/asterisk-doctor.mjs` lists it under **Service numbers**:

- a desk or group numbered **711, 988, 911 or 933** can no longer be dialled
  from a phone on the account — the service is answered first — so give it
  another number. A call already in progress that is *routed* or
  *transferred* to something on 711 or 988 — from an outside number, from a
  queue, or a customer the account rang and then passed to a colleague —
  still reaches it: an update must not send a company's own callers to a
  crisis line. The other side of that is that a call with somebody outside
  on it cannot be transferred to the service itself on such an account until
  the number is freed. **An internal call that is sent on to the number is
  not protected in the same way.** When one of the account's own phones
  reaches it with nobody outside on the call — by pressing a menu key that
  leads there, dialling an extension pointed at it, ringing a group whose
  fallback it is, pressing 0 at a colleague's voicemail greeting when it is
  the operator, or picking it in the `*411` directory — the caller gets the
  service, not the desk or group. Outside callers taking the same routes are
  unaffected. Renumbering is what ends it, so do not leave these for later;
- a **parking lot** whose range covers 711 or 988 keeps that account from
  reaching the service at all (the switch refuses a lot whose numbers the
  dialplan already answers, so the entry is left out for that account).
  The doctor reports this as a failure. Move the lot;
- something numbered 211, 311, 411, 511, 611 or 811 keeps its number and goes
  on ringing, and that one service cannot be dialled from the account.

**Testing 988 and 711 on the production trunk.** There is no echo test for
these as there is for 911, so the only test is a real call — keep it to one
and keep it short:

1. Ask Telnyx to confirm that 988 and 711 are enabled on your outbound voice
   profile, before relying on either. This is a carrier-side setting and
   nothing in the portal can see it.
2. From a registered handset, dial **988** once. Hearing the Lifeline's
   recorded greeting is the proof that it connected, and you can hang up
   there. If a person answers, say *"This is a test call from a telephone
   provider, no help is needed, thank you"* and hang up. Do not repeat it and
   do not automate it: every test call is taken by somebody who could be
   talking to a person in crisis.
3. Dial **711**, tell the relay operator it is a test call, and hang up.
4. Check the call in the portal's call history as an outbound call to 988 or
   711, and on the switch with
   `sudo asterisk -rx "dialplan show 988@tenant-<id>"`.

If a call fails, `sudo grep -E "988|711" /var/log/asterisk/messages.log | tail`
shows what the carrier answered. A 988 or 711 call that did not connect by
either road is written there as an error — `Skyway: tenant-<id> (<name>) could
not connect 988 from <phone> -- <status> cause <code>` — and in the portal's
own log (`sudo journalctl -u phonesystem | grep "DID NOT CONNECT"`), so it is
found without waiting for somebody to report it. The status and cause are the
last attempt's. `CHANUNAVAIL` is either a carrier that could not be reached or
one that refused the number, and the cause says which: 1 or 28 means the
carrier does not take the number as it was sent, which is what `DIAL_988_AS`
and `DIAL_711_AS` are for; anything else, check that the trunk is registered.

> This is the part software can do: hold the locations, put them on the call,
> and show you the gaps. It cannot make you compliant on its own — Kari's Law
> and RAY BAUM'S Act bind whoever operates the phone system.

### Caller ID and caller name (CNAM)

Two things that look like one field and are not, carried by two completely
different mechanisms. Getting this wrong is the single most common
misunderstanding in telephony, so the code keeps them apart everywhere.

**The number travels with the call. The name does not.** In North America the
caller *name* is not sent at all: the terminating carrier takes the calling
number, dips a shared CNAM/LIDB database, and shows whatever it finds there.
Setting `CALLERID(name)` on the way out is close to decorative — most carriers
discard it. The only way to change what somebody sees is to **publish** the
name to that database, keyed by the number. That is why there is a publish
step, a provider driver, and a background sweep, rather than a text field.

**So the name belongs to the number, not the person.** Two extensions
presenting the same number get the same displayed name, and no setting can
separate them — that is how the lookup works, not a limitation here. CNAM
therefore lives on the DID; which number a line presents lives on the
extension.

**Publishing is slow, so what was asked for and what is being served are
stored separately.** `cnam` is what the account wants; `cnam_registered` is
what the databases actually hold. They differ for the 24–72 hours a listing
takes to propagate, and longer where carriers cache. Collapsing them into one
field is how a portal ends up telling somebody their new name is live while
every carrier still serves the old one — so the screen leads with *what
callers currently see* and names the gap explicitly. A sweep re-checks pending
listings on a timer, because nobody comes back on Sunday to press refresh.

Four states, and only one means done: `unset` (typed in, never published —
the failure that looks finished and reaches nobody), `pending`, `registered`,
and `rejected`, which keeps the provider's own reason because that is the only
part anybody can act on.

**A line may only present a number the account holds.** Not house style:
47 U.S.C. §227(e) and 47 CFR 64.1604 make transmitting misleading caller ID
unlawful, and STIR/SHAKEN gives a call presenting a number the originating
carrier cannot vouch for a lower attestation — increasingly the difference
between ringing and being labelled a nuisance. So it is a picker over the
account's own inventory, not a text box, and the number is **re-checked when
the config is generated**, not only when it is saved. A line configured with a
number that has since been moved to another customer falls back to the account
default and says so, rather than carrying on presenting somebody else's
number. It never blocks the call: refusing to dial because a number moved
would be a far worse failure.

A **site** can have a caller ID too, for the lines there that have none of
their own: line, then site, then account (`presentedBy()` in
`server/src/services/caller-id.js`). Sites are under Directory, with the people
and phones on each, and a site's address is *offered* as the 911 address of a
phone put there and never applied by itself: see `docs/directory.md`.

Picking which of the account's numbers your own line shows is self-service,
the same way call forwarding is. Publishing a listing is not — it writes a
name into a third-party database under the account's identity, which is the
same reasoning that makes registering an E911 address an administrator's
action.

The resolved answer is compiled into a `[cid-<tenant>]` context and entered
with `Gosub(cid-<tenant>,<exten>,1)` from the outbound patterns. **Ordering is
load-bearing:** the outbound block captures the extension number into
`CALLER_LINE` first, because the recording gosub identifies the line by that
number and running caller ID first would hand it `+12125550100` — the call
would generate cleanly and silently stop being recorded. Emergency calls are
untouched: 911 sets its own caller ID from the registered E911 endpoint and is
generated above every other pattern.

`P-Asserted-Identity` is deliberately *not* added as a header. Setting
`PJSIP_HEADER` on the calling channel adds headers to that channel's own
messages, not to the INVITE `Dial()` is about to create — a line there would
look right and do nothing. PAI on the trunk comes from `send_pai=yes` on the
trunk endpoint, which makes Asterisk build it from the caller ID the context
sets.

Set `CNAM_PROVIDER=telnyx` with `TELNYX_API_KEY` to publish for real;
otherwise a simulated provider stands in. It models the two things a UI has to
cope with and that instant success would hide: listings go `pending` before
they go live (`CNAM_SIMULATED_PROPAGATION_SECONDS`, default 90 so the change
can be watched rather than described), and some are refused — the rule
modelled is the real one, a name that misrepresents who is calling.
`CNAM_SWEEP_MINUTES` sets how often pending listings are re-checked.

> A CNAM record holds **15 characters**, upper case. Carriers truncate rather
> than reject, so a longer name reaches a handset cut off mid-word — the API
> refuses it instead and says so, on the grounds that you should choose where
> your own company name gets shortened.

### Call recording

A recording is the conversation, not just a record that it happened, so the
whole design is about three questions kept deliberately separate: what gets
recorded, whether the people on the call were told, and who may listen
afterwards.

**Policy resolves in two layers.** The account has a default — nothing,
inbound, outbound or every call — and each extension is `inherit` (follow the
account), `off`, or a direction of its own. `inherit` is the default so that
switching an account on actually reaches the lines nobody has touched; `off`
is an explicit exclusion that survives an account recording everything, which
is how an HR or legal line stays off the tape. The resolved policy is compiled
into the dialplan as a `[rec-<tenant>]` context, entered with
`Gosub(rec-<tenant>,<exten>,1(<direction>))`, which sets `REC_FILE` or leaves
it empty. Nothing reads a policy string at call time.

**Consent is law, not preference.** Federal law (18 U.S.C. §2511(2)(d)) needs
one party to consent and the recording party counts, but around a dozen states
require every party to agree — and an interstate call is judged by the
stricter end. So the defaults are all-party with the announcement on, and the
settings screen warns when an account is recording silently. It works out
which states to name from the E911 locations already registered against that
account's devices, which is the one place the system knows where a phone is
standing. What each call's parties actually heard is stored *on the
recording*, so turning the announcement off next year does not rewrite what
happened on a call that was announced.

**Listening is a narrower permission than listing.** A plain user sees and
hears only their own calls — not a colleague's, and asking for one by id
returns 404 rather than 403. An account administrator sees the whole account
and can narrow to one person, or to the shared lines nobody holds. A reseller
or the platform can see that a recording exists — support needs that — and
cannot hear it unless the account switches `allow_provider_playback` on, which
only the account itself can do. The audio contains that account's own
customers, who agreed to be recorded by their supplier and not by their
supplier's supplier. Every play and every download is written to the activity
log with who did it; that log is the answer to "who has listened to this
call".

Voicemail draws the same line for a reseller, and a different one for the
platform. The platform admin can do anything for any customer or reseller:
record or clear any greeting, read a PIN, change where a mailbox's messages
go, delete or forward a message, with or without the playback grant. A
reseller records the greeting on a mailbox that is not a person's — a menu's,
a ring group's, a department box — because that greeting *is* the menu and
whoever builds it records it; a person's own greeting, PIN and messages stay
the account's.

**A recording belongs to the line whose policy started it** — the answering
line on an inbound call, the calling line otherwise. On an internal call
between two colleagues that is whoever dialled, not whoever picked up and not
both. The dialplan picks that line into `REC_LINE` and `resolveExtension()`
reads it back out of the channel name; the two have to agree, or a call gets
recorded under one person's policy and filed under another's. Every extension
runs the gosub regardless of its own setting, because on an internal call the
policy that applies is the caller's — gating it on the dialled line is what
would silently drop a call the caller records.

There is deliberately no "first extension on the account" fallback: a call
that cannot be attributed is left with no holder, visible to administrators
and to nobody else. Guessing here would hand one person everybody else's
conversations.

**Anybody on a call can start recording it part-way through.** A standing
policy is decided before anybody knows how a call will go, and the calls worth
keeping are often the ones nobody anticipated — the one that turned difficult,
the one where a customer started reading out an account number. So one-touch
recording is a separate switch from the policy, on by default, and it works on
an account that records nothing automatically. Two ways in, producing the same
kind of recording: the feature code on a handset (`*3` by default, per
account), or the Record button on the live calls page.

Three things about it are deliberate:

*It always announces itself, at the start and again at the stop, and there is
no setting to turn that off.* The announcement setting governs a notice at
call setup, which cannot possibly cover a recording that begins ten minutes
in — everything before the key press is neither recorded nor announced. The
row is stored with `announced-mid-call` rather than plain `announced`, because
when the parties were told is the whole difference.

*It is never offered on a call already being recorded.* `automixmon` toggles,
and `StopMixMonitor` stops every MixMonitor on the channel — so somebody handed
the key on a recorded call could switch off the recording the account decided
to make. The `[rec-<tenant>]` context clears `TOUCH_MIXMONITOR` and
`REC_TOUCH_OPT` on exactly those calls.

*It is never offered to the outside party.* `x` on `Dial()`/`Queue()` is the
called party and `X` the calling one; the dialplan picks whichever is ours —
`x` on an inbound call, `X` on an internal or outbound one. An extension whose
own policy is an explicit `off` is excluded too: that value is how a line stays
off the tape, and a feature code that defeated it would make it worthless.

The file is named up front by `TOUCH_MIXMONITOR` and carried on the CDR user
field as `otr:<path>`, alongside `rec:<path>` for an automatic recording — a
call can produce one of each. Left to itself Asterisk would invent a name in
the monitor spool, where the portal never finds it: the recording would exist,
be indexed nowhere, expire never, and be visible to nobody entitled to it. The
dialplan cannot know whether the key was pressed, so at index time the file
existing on disk is the answer. `GET /system/config/features` generates
`features.conf`; without `automixmon` in `[featuremap]` — which stock Asterisk
ships commented out — the key press is silently ignored.

**Queue calls are recorded from the queue, and the two kinds are not the same
setting.** A queue call never traverses the agent's extension block, so neither
the per-extension policy nor `[rec-<tenant>]` sees it. Recording every call
through a queue is `monitor_type` in the `ast_queues` realtime view; the queue
block sets `MONITOR_FILENAME` so the audio lands in the portal's tree rather
than the monitor spool. One-touch on a queue is the `x` option on `Queue()`,
offered to the agent and only on a queue that is not already recording.

**Playback URLs are worth as little as possible.** An `<audio>` element cannot
send an Authorization header, so `GET /recordings/:id/audio` is authorised by
a token in the query string instead — bound to one recording and one user,
valid for two minutes, and signed with a key derived from the session secret
rather than the secret itself, so it cannot be replayed as a session token in
either direction. It serves range requests, so seeking does not pull the whole
file. Stored paths are resolved against the recordings root and refused if
they escape it.

**Retention runs.** Recordings carry an `expires_at` and a sweep deletes the
audio past it, hourly and once at startup. Changing retention re-dates the
recordings already held, because a setting that only applied to future calls
is not what anyone means by "keep these for 30 days". A deleted recording
keeps its row, marked deleted and by whom — "recorded and destroyed on
schedule" and "no idea whether this was ever recorded" are different answers,
and only the first is any use later. A legal hold is absolute: it blocks both
retention and manual deletion, and it has to say why.

Set `RECORDINGS_DIR` to where Asterisk writes (default
`server/data/recordings`), `RECORDING_SWEEP_MINUTES` for the retention
interval, `RECORDING_BEEP_SECONDS` for the periodic-beep interval, and
`RECORDING_TOUCH_CODE` for the switch-wide one-touch code that
`features.conf` is generated with. The simulated PBX writes real, playable
WAVs — including for a recording started mid-call — so the player, the seek
bar and the duration are exercised without a switch attached.

> Two things here have not been run against a live switch from this
> environment — see the note on Telnyx below for the same caveat:
>
> The periodic beep uses MixMonitor's `B(interval)` option, which needs
> Asterisk 13 or later.
>
> `Set(AUTOMIXMON=<code>)` overrides the featuremap code per channel, which is
> what lets one account use a code other than the switch-wide one. It needs
> Asterisk 12 or later, and a switch that does not honour it falls back to the
> code in `features.conf` rather than losing the feature.

### Resources

Everything on an account that is not a person: fax adapters, forward-only
numbers, mailboxes a department shares, fax lines with no hardware at all.

They are one screen because of how they fail rather than what they are.
Nobody holds them, so nobody notices when one stops working — and they arrive
in tens rather than one at a time, because a practice moving in brings forty
fax numbers.

**The column that matters is "working", not "status".** A row that exists is
not a thing that functions: a fax line with no number receives nothing, a web
fax with no delivery address answers and throws away what it receives, a
virtual line that neither forwards nor takes messages rings out to nothing.
Each gap is computed per resource, and there is a filter for exactly the ones
that have one — the same distinction the E911 and CNAM screens draw between
typed in and actually live.

**Three of the four already existed and could not be told apart from a
half-finished setup.** An extension with no device was indistinguishable from
a user line somebody forgot to provision; both are empty and only one is a
gap. `extensions.kind` records the intent, so a virtual line stops looking
like an unfinished one.

**Bulk creation is the centre of it.** The block of numbers is allocated up
front and the whole run is one transaction — a run that fails halfway leaves
somebody to work out which twenty of the forty exist, with the numbering
already moved under them. Numbers already taken are stepped over, checked
against extensions, ring groups, queues and IVRs together, so a block can be
laid across a range with a queue in the middle. The form asks what is free
while you type, so a range that will not fit is known before the run.

Fax gets its own table rather than a flag on extensions, because a fax number
need not be dialable internally — most are reached only by DID, and inventing
an extension number for them would put a number in the dialplan that exists
solely to satisfy a foreign key. Two shapes:

*A fax adapter* has a fax machine on it. The switch gets out of the way: no
`Answer()` before handing over, `ulaw,alaw` only and no Opus, because fax does
not survive a compressing codec.

*A web fax* has no hardware, so the switch is the fax machine — `ReceiveFax`
answers, demodulates, and writes a TIFF whose path goes on the CDR user field
the same way a recording's does. Answering is not optional: a sending machine
waits for CED and gives up without it, so a fax line that merely rings
receives nothing.

Two things the dialplan does differently for fax, neither cosmetic:

- **No MixMonitor on a fax line.** Recording inserts itself into the media
  path, and that alone is enough to break a T.38 negotiation — a recorded fax
  line is a fax line that does not work.
- **No voicemail.** A caller who reaches it hears tones, and the mailbox would
  collect a minute of them per call.

`FAX_DIR` sets where received faxes land (default beside the recordings tree).

#### Sending, and the fax log

A fax line that can only receive is half a fax line, and a fax that was sent
with no record of what happened to it is worse than not sending it — the whole
reason anyone still faxes is that it comes back and says it arrived.

**One log, both directions**, because the question asked of a fax is the same
either way: did it go, to whom, how many pages, and can I see the thing that
went. Received faxes are filed by the CDR indexer off `fax:<path>` on the user
field, exactly as recordings are filed off `rec:<path>`; sent ones are filed
by the send route. They land in one table and one list, filterable by
direction and by line.

**The row is written before the carrier is called.** A send that the carrier
refuses outright — no connection configured, a rejected number, an API that is
down — still leaves a row saying so. Writing the row after a successful submit
would have made exactly the failures worth knowing about the ones that vanish.

**Nothing but the provider moves a fax off `queued`.** The portal never
decides from its own clock that a fax arrived; `sending`, `delivered` and
`failed` all come from asking the carrier, and the failure text on the row is
the carrier's reason, not a generic one. This is the same rule the E911 and
CNAM screens follow: what is displayed is what the far end confirmed, never
what was submitted.

**A sweep asks, on a timer**, so the answer appears without anybody sitting on
the screen — `FAX_SWEEP_SECONDS`, default 10. That default is the freshness of
the log, not just its polling cost: the screen cannot show a fax as delivered
any earlier than the next sweep, and at 30s a send that had already landed
still read as queued long enough to look stuck. The list itself polls only
while something is actually in flight, and stops when nothing is.

**Telnyx fetches the document; it does not accept an upload.** Programmable
Fax takes a `media_url` and pulls it over the public internet, so sending
requires `PUBLIC_BASE_URL` to be a URL that reaches this portal from outside,
and `TELNYX_FAX_CONNECTION_ID` to name the fax application that places the
call. Neither is guessable, so a send is refused with the reason rather than
queued against a URL nothing can fetch. `FAX_PROVIDER=simulated` (the default)
settles its own sends after `FAX_SIMULATED_SECONDS`, with a minority failing,
so the states are all reachable without a carrier.

**The document URL is a signed, single-document token**, because a carrier has
no session here. It is minted against a real session — that is where the
permission check and the audit entry happen — and is short-lived and bound to
one message; the HMAC key is derived per media kind, so a recording token
cannot open a fax and a fax token cannot open a voicemail.

#### Emailing a received fax on

Receiving a fax and telling nobody is most of the way to not receiving it.
A fax line with a delivery address emails each received fax to it, with the
pages attached — and `delivery_status` is deliberately a **separate axis from
`status`**, because a fax can arrive perfectly and still not reach the person
waiting for it. Those are two different failures with two different fixes, and
one column would have made the mail problem look like a carrier problem.

**Setting `SMTP_HOST` is enough to turn it on**, for this and for emailing a
quote to a prospect — one transport, one retry policy, two callers.
`MAIL_DRIVER` overrides: `smtp` really sends, `file` composes the identical
message and writes it to `MAIL_OUTBOX`, and `none` is the default. Composition is nodemailer's in both
cases, so the file driver writes byte-for-byte what SMTP would have
transmitted — a file driver with its own MIME writer tests something other
than what ships.

**Every state says what to do about it**, which is the whole reason the column
exists:

| | what it means |
|---|---|
| `sent` | a mail server accepted it. Not "it reached an inbox", which nobody can know |
| `filed` | the `file` driver wrote it to the outbox. **Not** `sent`, because nothing carried it anywhere |
| `pending` | queued, or waiting out a retry |
| `failed` | permanently rejected, or out of attempts — with the server's own reason |
| `skipped` | no mail transport configured. The one state that is not this fax's fault |

**A 5xx is an answer; a 4xx is a hiccup.** The SMTP reply code decides, and it
has to be checked *before* the error code — nodemailer raises `EENVELOPE` for
any rejected recipient, so treating that as permanent turns a 451 (standard
greylisting, which succeeds on the retry) into a fax nobody ever receives.
Permanent failures stop immediately; everything else backs off 1, 5, 15, 60,
240 minutes and then gives up saying so. The attempt count and next attempt
live on the row, so a restart mid-backoff neither drops the delivery nor
restarts the clock.

**"Email again" is for the afternoon somebody fixes the mail server.** A batch
of faxes sitting at `skipped` needs a way to actually go out without
re-receiving anything, so the resend clears the attempt count and tries
immediately rather than waiting for the sweep — the person pressing it is
watching to see whether the fix worked. It is also honest when it does not:
the request succeeding is not the mail going out, so a resend against a server
that is still refusing reports the failure rather than a green toast.

**No credential is ever mailed.** The email links to the fax log page, which
asks for a login — never to the document URL. A media token in an email
outlives the email and would sit in an inbox indefinitely. Attachments over
`MAIL_MAX_ATTACHMENT_MB` are dropped in favour of that link, because a bounce
for an oversized attachment is worse than a notification.

**Faxes are emailed as PDF, converted from the TIFF.** A fax is a TIFF because
that is what `ReceiveFax` writes, and almost no mail client will preview one —
so the person waiting on a purchase order gets an attachment they have to find
software for.

The conversion is a **re-wrap, not a re-encode**. PDF has supported
`CCITTFaxDecode` since 1993 with exactly the parameters fax uses, so a Group 4
page's compressed bytes are copied into the PDF untouched and the viewer
decodes them: no image library, no quality loss, no decoding of a format whose
decoders have a long history of memory bugs, and output about the size of the
input. Pages are laid out at their real physical size — fax resolution is
asymmetric (204×196, or 204×391 for fine), so converting both axes through
their own resolution is what stops a received page coming out as a wide smear.

The trap is `/BlackIs1`: TIFF photometric 0 means a zero bit is white, and
PDF's CCITT decoder defaults to the opposite, so getting it backwards produces
a page that is perfectly readable and entirely inverted. Nothing in the parser
trusts the input either — every offset is bounds-checked and self-referencing
IFD chains terminate — and anything it cannot handle falls back to attaching
the original TIFF, because a PDF built from a file we did not fully understand
is worse than an awkward attachment. `FAX_EMAIL_PDF=false` turns it off.

### Call queues

The most configurable thing on the system, and nearly every option is a trade
between the caller's patience and the agents' time. The whole of app_queue's
surface is exposed, grouped by the question each group answers rather than by
queues.conf's ordering:

| Group | Covers |
|---|---|
| **Distribution** | strategy (8 of them), ring time, retry gap, wrap-up, ring-in-use, autofill, member delay, penalty limit, weight |
| **What callers hear** | hold music, join announcement, position and hold-time announcements with their frequencies and rounding, periodic announcement, what the *agent* hears on answering |
| **Limits & overflow** | how long a caller may wait, how many may wait, join-empty and leave-when-empty, the answer target the service level is measured against, and where a caller goes when the queue gives up |
| **Agents** | penalty tiers, pause state, auto-pause and its delay |

**The queue had to exist before any of it mattered.** The dialplan generates
`Queue(<slug>-<number>)`, and app_queue only answers for a queue it has been
told about. The `ast_queues` / `ast_queue_members` realtime views describe the
queues, but a file-based switch (every install: EL10 has no SQLite ODBC driver)
never reads them — so a saved queue did not exist on the switch, every caller
went straight to the overflow and no agent ever rang. The sync now writes
**`/etc/asterisk/queues.conf`** from the same rows (`services/queue-config.js`)
and reloads `app_queue.so` when it changes. Each account's queues are named
`<slug>-<number>`; agents are static members, one per device that rings for
their line, with the extension number as the member name. A `queues.conf`
somebody wrote by hand (anything with a queue section the portal did not write)
is left alone and the sync prints a WARNING saying how to move it aside.

**Agents are rows, not a list of numbers.** An agent has state — a penalty
deciding when they are reached, and whether they are paused — and both change
during a shift. Penalty is what makes a tier an escalation rather than a bigger
pool: the queue exhausts one tier before touching the next, so the UI groups by
it. A member expands to one row per registered *device*, so an agent is
reachable at their desk phone or their softphone.

**Pausing is not an administrative edit.** It happens several times a day, so
it is its own endpoint that an agent can call for themselves — and only for
themselves. Making it an edit of the queue means either nobody does it and
calls ring an empty desk, or everybody can reconfigure the queue.

**A queue that gives up sends the caller somewhere.** Timed out, full, or
nobody able to take it — app_queue hands the call back with `QUEUESTATUS` set,
and with nothing after `Queue()` the caller is hung up on without a word. The
overflow destination is part of the queue, and a queue without one is flagged.

Queue calls **never traverse the agent's own extension**, so the per-extension
recording policy cannot see them; recording a queue is a queue-level setting
and the only place it can be done. Automatic recording is `monitor_type` in
the realtime view — not the `Queue()` `x` option, which is the one-touch key
and gives a queue that records nothing until an agent presses something. An
agent can still record an individual call on a queue that does not record
everything; see [Call recording](#call-recording).

`queue_calls` records what actually happened — offered, answered, abandoned,
how long each waited. Service level is computed over everything offered, not
just what was answered: excluding abandons flatters the figure by hiding
exactly the callers who gave up waiting, which is the thing being measured.

**Where the figures come from.** Until now only the demo seed wrote
`queue_calls`, so every real report was empty. It is written from app_queue's
own AMI events (`services/queue-events.js`): `QueueCallerJoin` makes the row
(outcome `waiting`), `AgentConnect` marks it answered with the wait and who took
it, `AgentComplete` adds the talk time, `QueueCallerAbandon` marks it abandoned.
A caller turned away at the door (queue full, nobody logged in) never joins, so
the dialplan raises a `QueueResult` UserEvent after `Queue()` returns with
`QUEUESTATUS`, which records timeouts, full and empty queues. Every write moves
a row only from the state it expects, so an event seen twice (or re-read after
the AMI connection drops and comes back, when the portal asks the switch who
is still waiting) changes nothing twice. A caller whose ending the portal never
heard is settled as `unknown` and left out of the figures. These events are in
the AMI `agent` read class; the sync adds `agent` (and `user`) to the portal's
`read=` line in `manager.conf` if it is missing.

**The wallboard.** Each queue has a live page — **Call routing → Queues →
Wallboard**, or `/queues/<id>/wallboard` — refreshed every five seconds:
callers waiting and for how long, the longest wait, agents available / on a
call / on a break / logged out, and today's calls, answers, abandons and
service level (today is midnight in the account's time zone). It reads the
switch with the AMI `QueueStatus` action, and says so plainly when it is
showing the portal's last record instead.

**Agents log in, log out and take breaks** from the queue's Agents tab or the
wallboard (an agent for themselves; an administrator for anyone), or from the
phone: `*48<queue>` logs in or out of one queue, `*46` starts or ends a break in
every queue the caller answers. The portal's buttons reach the switch by
placing a call into the account's `qctl-<id>` context, whose extensions do the
pausing — the portal's AMI account has no `agent` *write* permission, and this
needs none. app_queue's `QueueMemberPause` events are mirrored back onto the
agent's row, so a key pressed on a phone shows in the portal. The `*48` keys
used to name the queue by its bare number, which named no queue, and paused
nobody.

**Supervisor listen / whisper / barge.** Off until an account's own
administrator switches it on (on any queue's wallboard), ticking that the
people on calls are told they may be monitored where the law asks for it.
Then account administrators, and anyone an administrator marks
**Supervisor** on the Users page, can press **Listen**, **Whisper** or
**Barge** beside an agent on a call: their own phone rings first, and answering
connects them. From a desk phone: `*51` (listen), `*52` (whisper, only the
agent hears), `*53` (barge, both hear) followed by the extension. It is
`ChanSpy` on one exact channel found at call time from that account's own
device names (`CHANNELS()` with an anchored pattern), with `q` (silent), `E`
(stop when the call ends), `S` (stop if there is nothing to monitor), `b` (only
connected calls) and `w` or `B`. Never across accounts, never for reseller or
platform staff, and every request — from the portal or a phone code — is in the
activity log (`queue.monitoring_started`).

**Monitoring and the law.** Listening in on a call is treated like recording
it in many US states, and some (California, Florida, Illinois, Pennsylvania,
Washington and others — the same all-party list the recording page uses)
require everybody on the call to be told, or to agree. The monitoring card
names any such state where the account's phones are registered. A recorded
"this call may be monitored or recorded" announcement and a written policy
staff have seen are the usual ways to meet it. This is a prompt to take advice,
not advice.

### Call forwarding, find-me and simultaneous ring

Per line, on a person's **Forwarding** tab (a person sets their own; an
administrator anybody's), each empty and off by default:

| Setting | When |
|---|---|
| Forward every call | always (the old setting; rings that number first) |
| Ring at the same time | a mobile or a colleague rings together with the line's phones |
| When every phone is busy | all the line's phones are on calls |
| When nobody answers | the phones rang for the line's ring time |
| When no phone is connected | no phone on the line is registered, or it has none |
| Find me: then try | rung for N seconds after the phones ring out, before voicemail |

Each destination is an extension on the account or a full outside number,
checked when it is saved: 911, 933, 988, 711 and other N11 numbers are
refused, as are international and premium numbers the account may not dial,
and the account's own numbers (the call would go out and straight back in).
An outside leg is dialled through `fwdout-<account>` with the **line's caller
ID**, then the account's normal outbound path, so it counts against the
outbound ceiling and its international / premium permissions, and is refused
on an account whose calling is restricted for non-payment (where no outside
leg is dialled at all). A forward to another number on the account counts as
a hop for loop protection. A line that uses none of the settings is rendered
exactly as before (`services/forward-dialplan.js`).

**Phone codes.** Settings → Calls → **Phone codes** lists every code people
can dial. The forwarding and do-not-disturb codes are off until an
administrator turns them on there: `*72` + number forwards every call to an
outside number, `*73` stops it, `*78` / `*79` turn do-not-disturb on and off.
The phone tells the portal, which checks the number like the screen does,
saves it on the line, writes it in the activity log and applies it to the
switch within seconds. The caller hears "activated" only once the portal has
answered that it is saved; a number it may not forward to, a code that is not
switched on, and a portal that does not answer within four seconds are each
said to have failed. "Forward every call" (the older setting) is checked the
same way when saved, from the portal or the mobile app, and an outside number
goes through the same path; a stored value that is neither a number on the
account nor one it may dial (it used to be sent straight to the carrier) is
no longer followed. Outside legs are checked again every time the
configuration is written, so switching international calling off drops a
forward to another country rather than answering callers with a refusal. A
phone that answers busy (486) or declines sends the caller to the line's busy
forward, or else on to find-me and the no-answer forward, before voicemail.
Ringing a colleague alongside or after a line skips them while they are on
do-not-disturb or out of service.

### The browser phone

People on an account can call from the portal in their browser: **Browser
phone** in the menu, once an account administrator has turned it on under
**Settings → Calls** (off by default, for the account and for each person).
It is a device of the person — it rings with their other phones and shows on
**Devices** — with its own 911 address; without one, 911 still connects but
without a location, and the page says so plainly. It transfers with or without
speaking to the colleague first, shows the person's voicemail beside it, and
connects again by itself after a reload. Pressing a phone number anywhere in
the portal calls it, from the browser phone or by ringing the person's desk
phone first; never 911 or another short number. It uses the mobile app's
secure WebSocket on port 8089. Server steps: `docs/deploy-centos10.md` §9.11;
everything else: [docs/browser-phone.md](docs/browser-phone.md).

### Business texting

Accounts can text customers from their own numbers and read replies
(**Texting** in the menu; pictures too). Off until the platform turns it on
for an account; a local number sends only once its 10DLC brand and campaign
are approved, a toll-free number once verified, and every refusal says why.
STOP/START/HELP are handled, each account has a daily limit, and
conversations are kept as long as the account chooses. Registration is
submitted to Telnyx from the portal, toll-free verification forms included, or
recorded by hand. Steps:
`docs/deploy-centos10.md` §9.12; everything else: [docs/texting.md](docs/texting.md).

### Team chat

The people on an account write to each other in the portal, one to one, in groups
and in channels (**Chat** in the menu). Off until the platform makes it available
to an account and an administrator there turns it on. Messages can carry files, which
are encrypted and not checked for viruses, and can be searched. Only the people in a
conversation can read it: not the account's administrator, a reseller or you, unless
somebody signs in as them: with a new password, which they are told of by email, or
through single sign-on that whoever looks after the account set up. Of that the person is
not told, but the account's administrators are: when anybody sets up, changes or switches
off single sign-on, every other administrator is emailed at once who it was, and so they are
when a login is made an administrator of the account, whoever made it.
It does not reach 911, and says so. The account's administrator chooses how long it is
kept (for ever until they do), places legal holds, erases what one person wrote, and
can have a copy made with a reason that is recorded, which the other administrators are emailed of. [docs/team-chat.md](docs/team-chat.md).

With it comes who is available, away or on a call, beside each name; an account can also have
that without chat (Settings → Calls). It never changes how a call goes and never says with whom somebody is
talking. [docs/presence.md](docs/presence.md). Somebody away from the portal is told on the phone app
that there is a message, never what it says.

### Opening-hours schedules

Besides the account's own hours (Settings → Calls), named schedules — their
own week, holidays, special days, time zone, open/closed button and closed
destination — for sites, departments, numbers, menus and queues. A call to a
number follows the most specific one (number, then menu or queue, then
department, then site, then the account). **Opening hours** in the menu shows
who is open now. Nothing changes until a schedule is given to something.
Steps: `docs/deploy-centos10.md` §9.14; everything else:
[docs/opening-hours.md](docs/opening-hours.md).

### Hot desking

Shared desk phones anybody on the account can sign in to: dial `*60`, your
extension and your voicemail PIN, and the phone rings and calls as you until
you dial `*61` (or the account's automatic sign-out time). Off until an
account administrator turns it on under **Hot desks**. 911 stays with the
phone: it must have its own registered 911 address before anybody can sign
in, and its address and callback number never change. Repeated wrong PINs
lock the extension for 30 minutes. Steps: `docs/deploy-centos10.md` §9.13;
everything else: [docs/hot-desking.md](docs/hot-desking.md).

### Slack

A customer can have a Slack channel told of missed calls, voicemail, texts and
faxes: who and when, never what was said or written, and nothing of 911, 933,
988 or 711. No page mentions it until you have registered an app at Slack and
put its client ID and secret under **Settings → System**.
[docs/integrations.md](docs/integrations.md).

### HubSpot

A customer can have each call written into their own HubSpot, beside the contact
who has that number: who rang whom, when, how long, and who answered. Never a
recording or a voicemail, and nothing of 911, 933, 988 or 711. Like Slack, it is
not mentioned until you have registered an app there.
[docs/integrations.md](docs/integrations.md#hubspot).

### Zoho CRM

The same for a customer who has Zoho CRM: each call beside the contact or the lead
who has that number, under the same rules, and not mentioned until you have
registered the portal at Zoho. That takes ten minutes and nobody has to approve it.
[docs/integrations.md](docs/integrations.md#zoho-crm).

### Salesforce

The same for a customer who has Salesforce: each call a completed task beside the
contact or the lead who has that number, under the same rules, and not mentioned
until you have registered the portal there as an external client app. Not tried
against Salesforce itself yet. [docs/integrations.md](docs/integrations.md#salesforce).

### Zendesk

A customer can have missed calls and voicemail made into tickets in their own
Zendesk, for the customer who has that number, with an internal note that is not
sent to anybody. Other calls too, if they tick them. The same rules as for HubSpot,
and likewise not mentioned until you have registered the portal there. For your
customers Zendesk has to approve that registration, so ask early.
[docs/integrations.md](docs/integrations.md#zendesk).

### Calendars

"In a meeting" beside somebody's name while their own Google or Outlook calendar
says they are busy, where the account shows who is available. Each person connects
their own; only start and end are kept, never what a meeting is. It changes nothing
about how a phone rings. Not mentioned until you have registered an app at Google or
Microsoft, and an account on Google Workspace can use its own.
[docs/integrations.md](docs/integrations.md#calendars).

### Who is calling

While a phone on somebody's line rings, the portal they have open can show who it
is: the number, the name from the account's Directory, and the contact in the
company's HubSpot, Zoho CRM, Salesforce or Zendesk if one is connected. Each person switches it on for themselves
(**Settings → You**, or **Password and sign-in** on the page of somebody who only
has a phone). It is a notice and answers nothing; nothing is shown of calls with
911. [docs/integrations.md](docs/integrations.md#who-is-calling).

### Calling from web pages

An extension for Chrome and Edge calls a number on any web page: a press rings the
person's own phone, and when they pick it up the number is called. It can also show
who is calling while the portal is closed. Off for every account until one of its
administrators switches it on (**Settings → Calls → Calling from web pages**). The
portal hands the extension out itself, with your name and address in it; putting it in
a browser's store is up to you. It never dials 911.
[docs/browser-extension.md](docs/browser-extension.md).

### Microsoft Teams

A **Calls** tab in Microsoft Teams does the same from inside Teams: a person types a
number and their own phone calls it, with the extension's key, limits and refusals.
Hidden until the platform's owner registers the portal at Microsoft (**Settings →
System → Services customers can connect → Microsoft Teams**); an account's
administrators then download the app under **Settings → Integrations** and upload it
in the Teams admin center. `/teams` is the one page Teams' hosts may frame; every
other page still refuses to be framed. Once an administrator of the customer's
Microsoft 365 approves it (**Connected services → Microsoft Teams**), Teams can also
show **In a call** while a matched person is on their phone here: never during a call
with 911, 933, 988 or 711, nor for an hour after anybody on the account called 911, and
each person can switch it off for themselves. [docs/teams.md](docs/teams.md).

### Hold music and prompts

An account administrator uploads its own recordings under **Settings → Calls →
Hold music and prompts**: *prompts* (menu greetings, queue announcements, an
after-hours announcement) and *hold music* (per queue, per park group, or for
every call put on hold from the account's phones). WAV is converted inside the
portal; MP3, M4A and other compressed files are converted in the browser where
it can, and on the server by ffmpeg (`scripts/update.sh` installs
`ffmpeg-free` when it can, and WAV still works without it). Everything becomes
the 8 kHz mono WAV Asterisk plays. Limits: 12 MB per upload, prompts up to 5
minutes, hold music up to 20. The converter picks its decoder from the file's
bytes, never its name, so a renamed document or a playlist that names other
files is refused.

Files live in `<VOICEMAIL_DIR>/portal-media/tenant-<id>/` — inside the voicemail
spool, the one place the portal already writes and Asterisk already reads.
Queues, menus, park groups and the account refer to them as `prompt:<name>` or
`moh:<name>`, always resolved within the account that stores the reference, so
no account can play another's file; no path is ever stored. Hold-music classes
are written by the sync to `/etc/asterisk/musiconhold_portal.conf` as
`t<account>-<name>`, and `musiconhold.conf` gets one `#tryinclude` line for it
(the rest of that file is left alone; nothing is written until the first
upload).

**A name is checked when it is saved.** Naming an upload that does not exist
on the account is refused with the reason. If a file later disappears, the
queue, menu or account shows it as **broken** in the portal, the library marks
it **file missing**, and calls carry on without it (the default music, or the
call without that announcement) instead of failing. Sound names that ship with
the switch (`custom/welcome`, `default`) are still accepted as before.

### Voicemail

A message is somebody speaking to one person in confidence, believing only
that person will hear it — **more** private than a call recording, which at
least announces itself. So access is the narrowest in the platform: a plain
user reaches their own mailbox and no other, an account administrator reaches
any on the account (somebody has to, when a person leaves), and a reseller
reaches none unless the account has granted provider playback — the same
switch that governs recordings, because it is the same question.

**The switch owns taking and retrieving messages**; `app_voicemail` is good at
both. What it did not have was mailboxes. The dialplan had always generated
`VoiceMail()` for every line with voicemail enabled, and nothing had ever
created a mailbox for it to write into — so a caller was invited to leave a
message the switch had nowhere to put. Mailboxes now live in the portal and
are read live through a `voicemail` realtime view, so the PIN and the email
settings the switch uses are the ones on screen, with no `voicemail.conf` copy
to drift out of step. Add `voicemail => odbc,portal` to `extconfig.conf`.

Two dialplan jumps were also dangling: `Goto(vm-<account>-<ext>)` for do-not-disturb and
`Goto(fallback-<group>)` for an unanswered ring group both pointed at contexts
that were never generated, so those calls fell off the end of the dialplan and
hung up in silence. Both contexts are now emitted, along with `*97` (your own
mailbox) and `*98` (any mailbox).

The account is in that name because the switch has one list of contexts for
every account on it. It was not always: two accounts with an extension 1001
shared one `vm-1001`, and a message left for a line on do-not-disturb could land
in the other account's mailbox. `scripts/asterisk-doctor.mjs` lists any message
that is still where the old name put it, and `test/account-separation.test.js`
fails if anything generated for one account is named the same for another.

**A mailbox is edited where its holder is** — the PIN, the message length and
where messages are emailed sit in the **Users** form beside that person's plan
and lines, because they are settings about a person. Somebody holding two
lines gets two mailboxes there, each with its own. The Voicemail page keeps
the messages and a mailbox overview; a mailbox nobody holds — a lobby phone, a
department box — has no user page to live on, so that one is still set there.

Who may change what follows the same line as everything else: a provider
**provisions** a mailbox (name, PIN, message length) as ordinary support, and
cannot change **where its messages go**. Pointing a mailbox at a different
inbox, or having it delete the only copy once sent, is a quiet redirect of
somebody's private messages and stays the account's own decision. A PIN can be
reset by the provider and read back only by the account — like any other
password.

**Retention is 90 days from being listened to — never from arrival.** A
message nobody has heard is not deleted on a timer however old it is: coming
back from three months away should not mean coming back to an empty mailbox.

Playback shares the token machinery with recordings (`lib/media-token.js`),
with the *kind* baked into the signing key — so a recording token cannot fetch
a voicemail message and the reverse, and there is one implementation of that
crypto rather than two. Set `VOICEMAIL_DIR` to Asterisk's spool; the portal
reads the same `msgNNNN.wav` / `.txt` pairs the handset does, so both show one
inbox rather than two that disagree.

### Call records survive an outage

Asterisk keeps a local copy of every call record
(`/var/log/asterisk/cdr-custom/phonesystem.csv`, from
`deploy/asterisk/cdr_custom.conf`), and the portal reads it back whenever it
connects to the switch, filing any call that ended while it was restarting or
cut off — matched on the call's id and times, so never twice.
`scripts/update.sh` installs the file and its log rotation (two weeks kept).
Call records are kept for as long as the account's records unless
`CDR_RETENTION_YEARS` says otherwise, and never less than
`ACCOUNT_RECORD_RETENTION_YEARS`. Details and the monthly comparison with
Telnyx's records: `docs/deploy-centos10.md`, *Call records through an outage*.

### Toll fraud: two daily limits

Each account has a daily limit on international and premium calling ($50 or
120 minutes by default). At 80% and past it, the reseller and the platform
alert address are emailed. Automatic blocking of international calling past
the limit is **off** unless you turn it on (`TOLL_AUTO_BLOCK=on`, or per
account on its edit screen); domestic calling and 911/933/988/711 are never
blocked. A reseller administrator or the platform unblocks it from the
account's edit screen. A second limit covers every call to an outside number, in
minutes and in cost. It warns by email from the start, at a figure worked out
from the last 60 days; stopping an account's outside calls is a choice, made for
the platform under **Traceback & trust** or for one account on its edit screen,
and never stops 911/933/988/711, toll-free numbers, extensions or calls coming
in, except one that is sent on to an outside number. Ten wrong voicemail PINs in
an hour lock a mailbox to callers for a while; the portal, the app and `*97` on
the person's own phone go on working. Details: `docs/outbound-ceiling.md`.

### Your customers' data: copies, retention and erasure

**Data protection → Download account data** gives an account's
administrator (or you, for any account) a zip of the account, its people,
lines, devices, numbers, sites, call records, invoices, payments and activity log —
never passwords, credentials or card details. The activity log is kept seven
years by default (`AUDIT_LOG_RETENTION_YEARS`, never under six). New passwords
must be at least 12 characters and not easy to guess: common and leaked
passwords, small changes to them ("Password2026!"), and ones built on the
person's own name, email or company are refused. That is checked against a list
on the server (`server/src/data/common-passwords.txt.gz`, from SecLists, MIT
licence); nothing is sent anywhere. Anyone whose existing password would not
pass still signs in with it and meets the rule when they next change it. What is
kept for how long, and how to handle a request to delete someone's data:
`docs/privacy-erasure.md`.

### Call history: export and emailed summaries

**Export CSV** on the Call history page downloads every call the page's
filters match (dates, direction, result, number search, account) — all of
them, not just the page on screen, up to 100,000 rows. A plain user's export,
like their list, holds only the calls on their own lines. Each download is
recorded in the activity log as `cdrs.exported`.

What a call costs the platform to carry is shown to the platform and the
reseller, never to the customer. A customer whose plan includes calling sees no
cost at all, on the page, in the export or through the API; one whose plan
bills calls sees the price that will be on the invoice, markup included.

**Scheduled reports** (same page, for account administrators and the staff
who look after the account) email a call summary — calls in, out and missed,
answer rate, talk time and the busiest lines — daily, weekly or monthly, to
the account administrators you tick. Nothing is sent until somebody adds a
report. Days and weeks run on the account's own time zone; weeks are Monday to
Sunday. Each period is sent once, whatever restarts in between. **Send now**
mails the last finished period so you can see one. If email is not set up on
the server, reports simply wait (the page says so) and nothing else is
affected. The email can be previewed on the Email templates page.

### Closing an account

**Cancel, don't delete.** Deleting an account takes its invoices, payments and
call records with it, and those are records somebody may have to produce years
later. So **Cancel account** (on Customers, and on the account's own Settings →
Account → *Status and contract*) is how a customer leaves. It asks for the date
it takes effect (today if left empty; never a date still to come, so nothing
cuts a customer off on a timer) and a reason, and shows what will happen before
anybody confirms. Reseller staff can cancel and reactivate their own customers;
the platform can do it for anybody; an account's own administrator cannot.

What cancelling does, at once:

- **Service stops.** The account's endpoints and dialplan are taken out of the
  switch's configuration on the next push, so its phones stop registering and
  calls to its numbers reach nothing. Nothing else in the configuration moves.
- **Its people cannot sign in** — on the web, the desktop app or the mobile
  app — and sessions they already hold stop. They are told the account is
  closed and to contact their provider (the reseller's name). The apps get the
  answer they already sign out on; no new screen is involved.
- **No new invoice is made for it** from that day, automatically or by hand.
  Invoices already issued stay, and can still be paid.
- **Its numbers stay on it.** Nothing is released at the carrier, so they keep
  costing money there until somebody releases or ports them; the idle-numbers
  report lists each one as *Account cancelled*.
- **Its 911 registrations stay at the carrier** until somebody removes them
  there. The cancel answer, the account's Emergency page and the idle-numbers
  report all say how many it still holds.
- It is audited (`tenant.cancelled`, with the reason, the date and what was
  left behind), and stays listed — Customers hides cancelled accounts until
  *Show cancelled* is ticked, or a search finds one.

**Reactivate** makes the account **active** again, whatever it was before it
was cancelled (an account that was on trial or suspended comes back active,
and so is billed by the automatic billing run). Its people can sign in, its
configuration comes back on the next push, and it is billed again from its
next billing day. Audited as `tenant.reactivated`.

**Delete** is still there, for an account made by mistake: one with no
invoice, payment, call record or 911/terms acceptance is deleted as before. One
with any of those is refused with *cancel the account instead*.

**How long records are kept.** A cancelled account's records are kept for
seven years (`ACCOUNT_RECORD_RETENTION_YEARS` to change it; unset means 7),
counted from the latest of its effective date, the day the cancellation was
recorded, and its newest invoice, payment or call record — so a backdated or
mistyped effective date never brings a purge forward. After that, and only
then, the platform's super administrator can **purge** it — the same Delete
button, with the account's name typed to confirm — and it goes with its
invoices, payments and call records. Nothing is purged automatically. 911 and
terms acceptances are never deleted, even then. The account's page shows the
date a purge becomes allowed.

**Contract dates.** Each account carries a contract start, a term in months
(0 is month to month) and a trial end date, editable by its reseller and the
platform on the account's Settings page and read-only to the account's own
administrator. The day the term is up is **worked out, not stored**, so it can
never go stale or disagree with the start and term it comes from. Nothing
renews unless *The contract renews by itself* is ticked; after that day the
account is marked out of term and carries on as it was. Reminders go 90, 60
and 30 days before ([docs/pricing.md](docs/pricing.md)). The trial end date is shown and nothing acts on it. Turning
an accepted quote into an account sets the contract start to the day the quote
was accepted and the term to the quote's term.

### Billing

**Invoices are drafted automatically, and issued by a person.** An hourly
sweep creates the current month's invoice for every active account as a
**draft**, then a human presses Issue. This is deliberately split: nothing used
to generate invoices at all — every other sweep in `index.js` had a timer and
billing had none, so a month nobody pressed Generate was a month nobody was
billed, and it left no trace, because an account with no invoice looks exactly
like an account with nothing to bill. Drafting fixes that without letting a job
send real demands for money that no human has looked at.

Both halves are idempotent: `generateInvoice` returns the existing invoice for
a (tenant, period) rather than making a second, so the hourly pass creates each
one once and a hand-run Generate for the same period changes nothing. An
account with nobody on a plan is skipped, not failed. Set
`BILLING_AUTO_DRAFT=false` to bill from somewhere else; overdue marking keeps
running either way, because it reports on invoices that already exist.

**Overdue is a state something reaches.** Issued invoices past their due date
are moved to `overdue` by the same sweep. Nothing did this before — the status
existed in the schema, the dashboard counted it, and only the seed ever set it,
so on a real deployment no invoice ever became overdue however long it went
unpaid. Drafts are never swept (they have not been issued, so they cannot be
late) and neither are paid or void ones.

**"Owed" means what is left, everywhere.** Arrears used to sum `total_cents`
over open invoices, which counts a part-paid bill at its full value — an
account that had paid all but ten dollars was reported as owing the lot.
There is now one definition (`OUTSTANDING_SQL` / `outstandingForTenant`) and
every report uses it.

`tenants.balance_cents` is no longer maintained. It was credited on every
payment and never debited for an invoice, so it counted money received and
called it a balance: an account that had been billed a hundred dollars and
paid it in full read as a hundred dollars *in credit*. Nothing read it, so
nothing was visibly wrong — it was a wrong number waiting for a screen. What is
owed comes from the invoices, which is the record that can be checked.

**Nothing charges a card.** `POST /billing/invoices/:id/pay` writes a payment
and marks the invoice settled when covered; there is no processor behind it,
and `payment_methods` holds only brand, last four and expiry — no PAN and no
processor token. So it records money that arrived some other way, and the
portal says so rather than offering a "Pay" button that moves nothing.

That is also why **a customer cannot record a payment.** The route used to
admit account administrators, which with a real processor would be right;
without one it meant a customer could open their own overdue invoice, press
Pay, and have the portal thank them and clear the debt — no money, no
transaction anywhere, and an arrears report that had just been told by the
debtor that the debt was gone. Customers see every invoice and what is
outstanding; recording money belongs to whoever can see it arrive.

**A plan belongs to a person, not to an account.** Each user holds one
subscription, and the account's invoice is the sum of them — one line per
plan, priced by how many users are on it. A login with no plan (reseller and
platform staff, or a customer who has not been given a seat) is not billed.
The account's own `plan_id` is only a default: what a newly added user is put
on.

**Subscriptions are all-inclusive unless a plan says otherwise.** One monthly
price covers the person, every line they hold and their calling. There is no
minute allowance, no overage rate and no minute cap, and by default an invoice
never carries a usage line. Calls are still rated, because carrying those
minutes costs the platform money, and that number is reported as margin. The
platform can turn usage billing on for one of its plans (below); nothing else
changes until it does.

#### One-time charges, credit, part months and usage

Everything here is off, or empty, until somebody uses it: an account nobody
adds a charge or credit to, on a plan that does not bill usage, with proration
left off, is billed exactly as before.

- **A one-time charge** — an installation fee, a handset, a site visit. On
  **Invoices**, under *One-time charges and credit*, choose the account and
  press **Add a charge**: a description, the price each, how many, and whether
  sales tax applies. It waits on the account and goes on its next invoice, once.
  Until then **Remove** takes it off; once it is on an invoice it cannot be
  removed — void that invoice and the charge waits for the next one again. The
  platform and a reseller (for its own customers, with the pricing permission)
  can add one; a customer sees theirs on the **Billing** page but cannot add
  or remove one. A Co-Op reseller's accounts are billed by the platform, so
  only the platform adds charges there. Converting a quote turns the quote's
  one-time lines into waiting charges on the new account (untaxed, as quoted),
  and its credit lines into account credit. API: `POST /api/billing/charges`
  `{tenant_id, description, unit_cents, quantity?, taxable?}`, `DELETE
  /api/billing/charges/:id`.
- **Carrier check** — on **Carrier check**, for the platform: a month of call
  records beside Telnyx's own, call by call. It lists the calls Telnyx charged
  for that nobody was billed for, the ones it has no record of, and wholesale
  rates that are too low. Last month is compared by itself on the 3rd and
  emails you only when something differs. It changes nothing.
  [docs/voice-billing.md](docs/voice-billing.md).
- **Filings** — on **Filings**, for the platform: the FCC and USAC dates to
  confirm, with reminders 30 and 7 days before; an outage log with the user-minutes
  worked out; and lines by state as a spreadsheet, kept on June 30 and December
  31. It files nothing. [docs/filing-calendar.md](docs/filing-calendar.md), and
  a draft for your lawyer on
  [requests from the police and the courts](docs/legal-requests.md).
- **Trace a call** — on **Support queue**, for the platform: what the switch did
  with a call that goes wrong, up to 3 minutes at a time, without passwords,
  kept 7 days. And a **maintenance notice** (Settings → System) at the top of
  the portal and on the sign-in page, for everybody or a reseller's customers.
  [docs/support.md](docs/support.md).
- **A lost authenticator** — new backup codes for yourself under **Settings**, and
  **Reset two-step** beside somebody else on **Users** and **Staff logins**: it
  takes your own password and code, ends their sessions and emails them and the
  other administrators. [docs/break-glass.md](docs/break-glass.md).
- **Narrower staff logins** — on **Staff logins**: Support, Billing or Read-only
  for people of your own who do not need to be able to do everything. Nobody has
  one until you give it. [docs/platform-roles.md](docs/platform-roles.md).
- **The activity log on your own log system** — on **Activity log**, for the
  platform: every entry sent on by syslog over TLS or HTTPS. Off until you set
  it. [docs/security.md](docs/security.md). And a **staging copy** that cannot
  call, text, email or bill anybody, for trying an update first:
  [docs/staging.md](docs/staging.md).
- **Unusual calling** — on **Traceback & trust**: each account's calls of a day
  against its own last 30 days, by email once a day at most. Nothing is stopped
  by it. [docs/traceback-runbook.md](docs/traceback-runbook.md).
- **Paying resellers** — on **Payouts**, inside a reseller: where their money
  is sent, their W-9, and emailing them each statement. A change of bank
  details waits three days. The reseller that is really your own direct sales
  can be marked as that, and earns nothing.
  [docs/reseller-programme.md](docs/reseller-programme.md).
- **Account credit** — a goodwill credit, an outage refund that is not a card
  refund. **Give credit** in the same place: an amount and a reason. It comes
  off the account's next invoice, never taking it below zero; what is left
  carries to the one after. Or, on an invoice already issued, **Apply credit**
  pays it from the credit the way a payment would (it is recorded as a payment
  with method `credit`; it is not money received, so revenue-share earnings
  and the tax report's payments leave it out, and voiding the invoice gives
  it back). Money a customer paid beyond a bill, or on one since voided, is
  kept as credit too, but as their own payment: it pays what they owe by itself
  (see [docs/payments.md](docs/payments.md)). Both are in the audit log, and the credit shows on the
  invoice and on the customer's Billing page. API: `POST /api/billing/credits`
  `{tenant_id, amount_cents, reason}`, `POST
  /api/billing/invoices/:id/apply-credit`.
- **Part months (proration)** — **off by default.** Turn it on under
  **Invoices → Part months**, which first shows what it would have done to each
  account's next invoice and then counts changes from that moment; or set
  `BILLING_PRORATION=true` in `server/.env` and restart. Then a person put on a
  plan, or taken off one, part way through a billed month adds a line to the
  next invoice for the days left in the month already billed: a charge for an
  addition, a credit for a removal, with the dates and the number of days on
  the line. Turning it on in the file also counts the changes made since each account's
  last invoice, which show on that account's next one; nothing from before
  the last invoice is ever charged. A removal worth more than the whole next
  bill leaves a $0.00 invoice, settled as it is issued, and the rest as credit.
- **Usage** — **off by default, per plan.** On **Plans**, the platform edits
  one of its plans and ticks *Bill usage on top of the seat price*: calls at
  their rated cost plus a markup you choose, and AI receptionist and voicemail
  transcription minutes at a price per minute (0 leaves that one included).
  A receptionist's minutes are the time callers talk to it: the menu or queue
  before it, the person it puts them through to and a call it never answered
  are not in them (`server/src/services/ai-usage.js`). Each invoice then carries one line per kind, with the count, minutes and
  amount, and **Download the detail (CSV)** on the invoice lists every call and
  minute behind them. Whether an account bills usage follows the plan set on
  the account (the one new users are put on), and a reseller's priced version
  of a plan follows the platform plan. The first invoice after turning it on
  bills what was used since the previous invoice. A call is charged as the number
  it rang, for calls that started after the update that brought this in; earlier
  ones keep the price they had (*Which number a call is priced by*, below).

On a Co-Op account each new line has a buy price like a seat does: a charge's
is what the platform sets for it (the whole charge, unless it says otherwise;
a reseller's own charge has none, so it is all theirs), usage is the
platform's, a part month uses the plan's buy price for the days, and a
platform-funded credit comes off the platform's share.

**Recording a payment** asks how the money came (cheque, bank transfer, ACH,
card taken elsewhere, cash, other) and a reference — the cheque number or the
transfer's id — which is what the invoice and receipts then show. Leave the
reference empty and it is made up as before.

**Phone numbers are billed monthly, beside the seats.** Each number carries
its own price (`dids.monthly_price_cents`, set when it is bought or handed to
the account and shown beside the number) and a wholesale price the reseller
pays the platform for it. The invoice carries one line per price — "Phone
numbers - 5: (216) 555-0100, …" — for the numbers the account holds when the
invoice is made, the same snapshot rule as seats. An account that holds
numbers with nobody on a plan yet is still invoiced for the numbers.

**A reseller chooses how they earn.** Separate from the plans they sell, each
reseller signs up to one `reseller_plans` agreement:

| Model | What the reseller keeps |
|---|---|
| `markup` | They set retail freely and keep retail − wholesale |
| `discount` | A percentage of what the accounts are billed |
| `fixed_margin` | A flat amount per subscribed user, whatever the plan |
| `revshare` | A percentage of what is actually collected |

Only the platform assigns an agreement — picking your own would be marking
your own homework. A reseller with none yet is read as a `discount` deal at
their old `wholesale_discount_pct`.

**Earnings follow the invoice, not the price list.** A reseller's MRR is the
sum of what their accounts are actually billed, net of each account's
negotiated discount — the same percentage `generateInvoice` applies. It used to
sum plan list price, so a reseller who granted a customer 10% was still paid
their full share of the undiscounted figure: the platform funded a discount it
never agreed to, and the reseller's dashboard reported income nobody had been
charged. A discount now comes out of the margin of whoever granted it.

Money is integer cents; call rates are integer *millicents per minute* so
sub-cent pricing survives arithmetic and is rounded exactly once. Rating does
longest-prefix matching and applies carrier-style billing increments. Invoice
generation is idempotent per `(tenant, period)`.

#### Invoice emails, reminders, late fees and restricted calling

**All of it is off until the platform turns it on.** A server updated to
this code sends nobody anything new, adds no fee and restricts nobody. The
switches are on **Invoices → Collections → Settings** (the platform's
administrators only), and each one acts only on invoices issued from the day
it was turned on — turning reminders on does not chase last year's bills, and
turning one off and on again starts the clock again from that day. Invoices
made before this update have no record of how they were made and are never
chased automatically.

| Setting | Default | What it does |
|---|---|---|
| Email each new invoice with a PDF | off | Each new invoice is emailed to the account's billing email (or its first administrator) with the invoice attached as a PDF. `INVOICE_EMAILS=true/false` in `server/.env`, when set, overrides this switch either way |
| How to pay | empty | Free text — bank details, a cheque address — printed on the PDF, the invoice email and reminders. Shown only on accounts the platform bills: a wholesale (markup or discount) reseller's customers pay the reseller, so theirs say to contact that reseller instead. Never put a password here |
| Remind accounts of past-due invoices | off, at 3, 10 and 20 days | One email per listed day past the due date, each sent once and recorded. A server that was down past a day sends the latest one due, not every one it missed |
| Add a late fee | off | A fixed amount or a percentage of what is still owed, added once per invoice that many days past due, as an untaxed one-time charge on the account's next invoice. It can be removed from *Charges and credit* before then, and is not put back |
| Restrict outgoing calls | off, notice at 30 days, restrict 7 days later | A final-notice email, then — only if that notice was delivered — the account's outgoing calls are restricted that many days later. Lifted on its own once the account has paid |

Reminders and notices stop as soon as the invoice is paid, when the account's
credit would cover what is left, and when the account is cancelled. They use
the email templates (*Email templates* shows each one), carry the invoice as a
PDF, and go out from the hourly billing sweep. With no mail configured nothing
is sent, nothing is recorded as sent, and no account is restricted — a
restriction always follows a notice that reached somebody.

**Anyone who can see an invoice can download it as a PDF** — the *Download
PDF* button on the invoice, for the account's own people as well as staff
(`GET /api/billing/invoices/:id/pdf`). The PDF is drawn by the portal itself:
no browser, no extra package. Its totals are the invoice's own.

**What a restricted account experiences.** Restricted calling is a flag on
the account, separate from *suspended*, which keeps meaning exactly what it
did. On a restricted account:

- a call to an outside number (10 or 11 digits, international, or `+…`) is
  answered by a short recording — Asterisk's stock *"your call cannot be
  completed because of a temporary error"*, or your own if you put one at
  `custom/calling-restricted` in the sounds directory — and hung up;
- **911, 933, 988 and 711 connect exactly as before**, as do 211, 311, 511
  and 811, and calls between the account's own extensions;
- calls in and voicemail keep working. What does **not** go out is any
  other road to an outside number: a line's call forwarding is not followed
  (the call rings the line and then its voicemail instead), an extension
  that is an outside number goes to its voicemail, and one without a
  mailbox, a menu option, ring group or fallback pointed at an outside
  number plays the same recording — otherwise anybody could dial out by
  ringing their own forwarded extension. 911, 933, 988 and 711 are never
  refused, whichever way a call reaches them. Signing in to the portal and
  the mobile app is unaffected;
- the Billing page says that calls out are restricted, that emergency numbers
  still work, and that paying lifts it.

Staff with billing access (the platform, or the reseller that bills the
account, with the pricing permission — not a Co-Op reseller) can restrict or
lift an account by hand under *Invoices → Charges, credit and calling*,
optionally emailing the account. A restriction made by hand is lifted when a
payment is recorded that leaves nothing past due; one made by the collections
run is lifted as soon as nothing is past due, however that happened. The
switch has the change within a minute. Each restriction and lift is in the
audit log. An account that is not restricted gets exactly the configuration
it had before this feature existed.

**Bounces.** When the mail server refuses an address while the message is
being sent (a 5xx answer to the recipient — "no such user"), the refusal is
recorded on that address and the account shows *billing email is bouncing*,
on the Accounts list and with its billing. The next message the address
accepts clears it. Mail that comes back later is recorded the same way once
Amazon SES or Telnyx is set to say so (`/api/mail-webhooks/amazon` and
`/telnyx`, signed; docs/amazon-ses.md part 3, docs/telnyx-email.md step 6), and
is listed under **Settings → System → Mail that came back**. Nothing is ever
held back because of it. With a plain SMTP server, watch the `MAIL_FROM`
mailbox for those.

API: `GET|PUT /api/billing/collections/settings` (platform only),
`GET /api/billing/collections/account?tenantId=`,
`PUT /api/billing/collections/account/:tenantId/restriction`
`{restricted, reason?, notify?}`.

#### Tax-exempt accounts

An account can be exempt from tax under a certificate its state issued. The
platform, and the account's reseller with pricing access, record it on the
account (Customers → *Edit* → *Tax exemption*); the account's administrators
see it on their Billing page and cannot change it. Each kind of tax is
exempted on its own:

| Kind | Starts | What it takes off |
|---|---|---|
| Sales and communications tax | off | the state's tax lines and its county and city lines, in the issuing state only; for a state with no rates on file, the flat fallback rate |
| 911 fees | off | the state's per-line 911 fee. Almost no state exempts it; the panel says so |
| Universal service funds | off | the federal (and state) USF lines. Only for a buyer that contributes to the fund itself; a state certificate does not cover it |

An exemption needs the certificate's number and issuing state, and counts on
invoices made while the certificate is in date in the account's own time
zone: the day after it expires, the next invoice is taxed in full, and an
invoice already made is never changed. The invoice records what was left off
(`tax_exempt_cents`) and says why on a line of its own (`tax_exemption`),
which the invoice page, its PDF and the billing estimate print. An account
with no exemption gets exactly the invoice it got before this existed; the
two new columns are 0 and empty on it.

The certificate itself (PDF, PNG or JPEG, checked by its first bytes, at most
5 MB) is stored in the database, so the database backup carries it. Every
upload is kept; the newest is the one in force. It can be read by platform
staff, the account's reseller and the account's administrators, and by
nobody else; every upload and download is in the audit log. Thirty days before
a certificate expires, the hourly billing sweep emails the reseller's support
address and `ALERT_EMAIL`, once per certificate.

API: `GET|PUT /api/tenants/:id/tax-exemption`
`{exempt_sales, exempt_e911, exempt_usf, certificate_number, issuing_state, expires_on, note}`,
`POST /api/tenants/:id/tax-exemption/certificate` `{document (base64), filename}`,
`GET /api/tenants/:id/tax-exemption/certificate`.

#### Form 499 revenue worksheet

The tax tool (platform operator only) has a **Form 499 revenue worksheet**:
the platform's revenue for any range of dates up to three years, split the way
the FCC's Form 499-A asks for it. It is **for your accountant; not a filing**,
and says so on the page and on the first line of its CSV.

- **What counts.** Every invoice issued in the range that is not void or a
  draft, at its figure before tax. Taxes, surcharges and 911 fees are not
  revenue; they are given beside the table, so service plus tax adds up to
  what was invoiced, to the cent.
- **By service.** Monthly service (seats, numbers, storage, part months and
  discounts), calls billed by use, one-time charges, AI receptionist and
  transcription minutes (shown apart and never placed: they are most likely
  not telecommunications), and account credit.
- **End users and resellers.** Customers of the platform and of Co-Op and
  revenue-share resellers are end users. A wholesale reseller's customer is
  revenue from that reseller (carrier's carrier) at what the reseller owes the
  platform; what the reseller keeps is shown so the totals reconcile and
  counted in neither column.
- **Interstate, intrastate, international.** *From the call records*: each
  account's calls in the range, by the far end's area code against the
  account's billing state (else its 911 address, else its typed address);
  usage lines by the very calls behind them; everything else by the account's
  minutes. Revenue with nothing to weigh it by is shown as *not placed*.
  *Safe harbor*: 64.9% of every figure interstate, the rest intrastate, as the
  FCC's safe harbor for interconnected VoIP allows, labelled wherever it shows.

API: `GET /api/platform/form-499?from=&to=&method=records|safe_harbor`
(defaults: last calendar year, from the records) and
`GET /api/platform/form-499.csv` with the same query.

#### One wholesale deck, plus tax by state

There is exactly one rate deck. Every account on the platform is costed from
it, and what separates two accounts is the tax for the state each is billed
in — resolved onto the account when its trunk is created, and stored there as
`tax_state` / `tax_pct`.

Decks used to be per-owner, with a reseller's deck displacing the platform's,
and every arrangement of them shared one failure: a deck is created empty, an
empty deck matches no prefix, and a call priced against no prefix costs zero.
Not an exception — `rateCall()` is simply never reached. Call history fills up
normally, every line reads `$0.00`, and the first sign of it is an invoice.
So the deck is now created on demand rather than able to be missing, cannot be
deleted, and cannot be swapped for an empty one.

The state is worked out in order of how much somebody meant it: the account's
**billing state** if it is set, then a **verified E911 location**, then the end
of the account's address if it is in the shape a US address ends in. Nothing
less than that resolves — guessing from free text is how an account in Ontario
gets billed Ohio's communications tax. An account that resolves to nothing is
costed at bare wholesale with 0% on it, said out loud on the rates page, in the
account's response and by `asterisk-doctor`.

The tax is a **snapshot**, not a live lookup. Correcting a typo in the tax
table changes what new accounts are costed at; re-costing an existing one is
the re-rate button, a deliberate act with an audit entry. On a CDR the two
stay in separate columns — `cost_cents` is the wholesale cost, `tax_cents` is
the state tax on it — because two accounts in two states pay the same
per-minute rate for the same call and cost different amounts to carry, and one
column leaves nothing on the row to say which part is which.

**Which number a call is priced by.** The number it rang, however it was dialled:
614 555 0123 is Ohio and is priced under `1`, and 011 44 20 7123 4567 is London
and is priced under `44`. This counts for calls that **started after the portal
first ran the version that brought it** (December 2026); the rates page shows the
date and time. Before that the digits were looked up as they were typed, so a
number dialled as ten digits could be priced as another country (614 555 0123 as
Australia, 61) or at nothing, and one dialled with 011 cost $0.

- **Earlier calls keep their price, tax and rate**, and so does every bill, draft
  and month not billed yet. That includes one whose record arrives after the
  update. The re-rate button and `--rerate` put today's rates and tax on earlier
  calls, as they always did, and still look them up as they were typed.
- A call is on one side or the other by when it **started**, so one in progress
  during the update has the old price.
- 911, 933, 988, 711 and the other service numbers, extensions, and calls coming
  in cost nothing, as before. A toll-free number dialled with its 1 costs what the
  deck says; dialled as ten digits it costs nothing.
- Seven digits have no area code, so they cannot be priced and cost $0. A 9 in
  front is not taken off, because the switch sends it: phones here need no 9 for
  an outside line. Star codes such as `*67` are never sent outside and cost $0.
- The moment is decided once and never moves. It is in the database
  (`platform_settings`, `calls_priced_as_rung_from`), with a copy in a file beside
  it (`phonesystem.db.calls-priced-as-rung-from`) in case a database from before
  the update is put back. Leave both alone. After a rollback, the older version
  prices calls its own way for as long as it runs, and those calls keep that price
  unless they are re-rated.

An account whose plan does not charge for calls pays what it paid. The cost shown
for its calls, and the margin worked out from it, follow the same rule.

Both are platform cost, reported for margin. Neither reaches a customer's
invoice unless their plan bills usage (above); by default a plan is
all-inclusive, with no allowance and no cap.

Accounts that predate this carry no state at all.
`sudo node scripts/billing-states.mjs` resolves every one of them the same way
account creation does, prints what it worked out and from where, and lists
anything it could not resolve rather than guessing — `--set acme=TX` names one,
`--state OH` fills in the rest, `--rerate` recosts calls already made,
`--dry-run` changes nothing.

`npm run billing-states` is the same script and works on a checkout you own,
but not on a deployment: npm runs it as you, and `server/.env` is not readable
by you because it holds credentials, so `DB_PATH` never loads. Call `node` by
path under `sudo` — `sudo npm run` does not help, because sudo replaces `PATH`
and the flags after `--` do not survive the wrapper.

Decks from before this was collapsed are retired rather than deleted — the
rates in them are somebody's work — and the rates page lists them as pricing
nobody, which is the part that matters.

### Quoting

What a deal would cost, and what it would earn, before it exists. A **selling**
tool, so it belongs to the two roles that sell — the platform and its
resellers. A customer administers what they already bought; pipeline and
margin are the seller's business, and there is no filtered view of this for
them.

Quotes sit beside billing rather than inside it: an invoice is a demand for
money owed on service delivered, a quote is an offer for service not yet sold,
and conflating them puts unsold business in the revenue figures.

**Two audiences, two shapes, built separately.** The seller sees the offer plus
what it costs and what it pays. The customer sees the offer. `proposalFor()` is
its own function on the server rather than the same object with columns the UI
is trusted to hide — the shape that leaves the building has to be safe by
construction, not by remembering. It also carries the *reseller's* brand, so a
prospect never learns from a document who actually runs the switch.

**Prices are captured when the line is added,** not read through to `plans` at
display time. A quote is a price somebody was given: if list pricing moves next
week, a quote sitting in an inbox must not move with it. Same rule the
recording notice follows — what the parties were told is fixed at the time they
were told it.

**Recurring and one-time never merge.** They are separate the whole way
through, and a deal discount applies only to the monthly. A single total over
both is the mistake that turns a $450 install fee into $450 a month, and by the
time anyone notices the customer has the number.

**Margin is the same arithmetic as the earnings dashboard.** `earningsOn()` is
pure and shared, so the figure a reseller decides a deal on is the figure they
are actually paid. The panel also prices the deal under all four agreements at
once — the platform uses it to set a reseller's terms; a reseller sees what
their own choice is worth against the alternatives. Revenue share says out loud
that it assumes the customer pays, because nothing has been collected on a deal
that has not closed.

**Expiry is computed, never stored.** A status column that has to be swept is
wrong between sweeps, and that window is exactly when somebody honours a lapsed
price. Accepting an expired quote is refused with the date rather than quietly
allowed.

**Sending is two different claims, and the portal only makes one of them.**
"I sent it myself" records that a person sent it — from their own mail client,
on a call, however they did. **Email it** hands the message to a mail server
and moves the quote to `sent` only once one has accepted it; a refusal leaves
the quote exactly where it was, in draft, with the server's reason on it.
Both exist because both happen, and neither may borrow the other's evidence —
which is why the delivery columns are separate from the status. A quote marked
sent by hand reports no delivery state at all, rather than an invented one.

The email is built from the same `proposalFor()` as the customer version, so it
cannot carry a wholesale price or a margin figure even by accident. It goes out
as text *and* HTML: a quote is a table, and a table in plain text is unreadable
while HTML alone is what a spam filter likes least. The envelope stays
`MAIL_FROM` with the reseller's display name and **Reply-To** — sending as the
reseller's own domain would fail their SPF and land the quote in a junk folder,
while a reply still needs to reach them.

Retries share one policy with fax delivery (`nextDeliveryState()` in
`services/mailer.js`): a 5xx is final, everything else backs off 1/5/15/60/240
minutes and then gives up. Two things retrying mail on two schedules is one of
them being wrong, silently, because nobody watches a backoff.

**The prospect answers from their own link, not from an account.** They have
none and will not be made to create one to say yes, so `/q/:token` is a page
outside the portal entirely — no sidebar, no sign-in, no mention of who runs
the switch. It renders the same proposal shape as everything else customer-
facing, so there is no margin figure to leak.

The token is **stored, not signed**, and that is the whole design: a signed
blob is valid until it expires and cannot be taken back, while this one is
revocable and — more importantly — **revoked automatically when the offer
changes**. Editing a quote somebody is already holding a link to rotates it,
because otherwise they could open it, see terms that had silently moved, and
accept something they were never sent. Rotating on purpose is one click, and
says out loud that the old link stops working.

256 bits of randomness, so guessing is not a threat model and a plain equality
lookup on an unauthenticated route is fine. It is kept in plaintext
deliberately: hashing would protect nothing, since the token unlocks exactly
one quote and anyone holding that table already has the quote — while costing
the seller the ability to re-send the same link, which is the common case. The
raw column never leaves over the API; responses carry the URL.

The route takes **no id** — a `/public/:id?token=` shape would be one missing
check away from serving quote 7 with quote 8's token, so the token *is* the
identifier and there is no second thing to get wrong. A wrong token, a
withdrawn one and a deleted quote all answer the same way, because the
difference between "never existed" and "was taken back" is an oracle.

Accepting records a **typed name, the time and the IP**. That is not
verification and is not claimed to be — it is what a paper signature is, and
saying more would be the dishonest part. A lapsed or already-answered link
still opens, so the person can see what they missed or what they agreed to; it
simply stops offering the buttons, and a second click cannot overwrite the
first answer or its evidence.

**Tax is per state, and it is two numbers.** A percentage covers state sales
and communications tax; **911 is levied per line, per month, as a flat fee**.
Folding the second into the first under-bills a cheap plan and over-bills an
expensive one — wrong in opposite directions at once, which is the kind of
wrong nobody spots. `tax_rates` carries both for all fifty states and DC,
seeded on first migrate and editable by the platform.

A quote with no billing state shows **no tax and says the state is unknown**,
rather than falling back to a default: quietly applying somebody else's rate is
worse than showing none, because a number with no caveat on it is the number
that gets signed. Margin is computed pre-tax throughout — tax is collected on
somebody else's behalf and is not revenue.

This is an **estimate and is labelled as one on every screen**. Real
communications tax is federal USF plus state USF plus state, county and city
surcharges, varies well below state level, and depends on how the service is
classified. Anyone billing at scale wires in a tax engine; this stops a quote
being confidently wrong by omission.

**The seeded table is mostly a sales-tax proxy, and that is the wrong basis
for telecom in several states.** Five were corrected on the way in, because
their error was structural rather than a matter of drift:

| State | Was | Now | Why |
|---|---|---|---|
| FL | 7% | 13.2% | Communications Services Tax, not the 6% sales tax — state CST + gross receipts is ~7.44%, local CST adds up to ~7.6% |
| NH | 0% | 7% | No sales tax, but a Communications Services Tax applies |
| MT | 0% | 3.75% | No sales tax, but a telecommunications excise applies |
| DE | 0% | 5% | No sales tax, but a public utility / gross receipts tax applies |
| IL | 8.8% | 12% | Telecom excise is state plus municipal; Chicago is materially higher |

All four of the original 0% entries were wrong for the same reason: no sales
tax is not no telecom tax. The remaining 46 still carry
`basis = 'sales-tax proxy'` and say so on screen.

**Every rate ships unverified, and an edit does not verify it.** `verified_at`
is only ever set by somebody explicitly saying they checked it against a
source — correcting a typo is not the same act, and a table that treated them
alike would mark itself reviewed by being used. The screen leads with
"0 of 51 verified" for exactly that reason: fifty-one plausible percentages
read as a finished configuration, and the count is what stops that.

911 fees vary further below state level than the percentages do — Illinois is
~$1.50 statewide and Chicago is ~$5.00 — so those rows carry their own note.

**The terms that were signed reach the account.** Converting carries the
billing state, the negotiated discount and the seat count onto the tenant, and
`generateInvoice` applies the discount as a credit line and the state's rate as
the tax. Before this the discount lived only on the quote and every user added
afterwards billed at plan list price — the deal that was signed was not the
deal that got invoiced. The quoted monthly and the first invoice now agree to
the cent.

Nobody is created by conversion. A quote says *how many* people, never who, and
logins with invented addresses would be worse than an honestly empty account —
so `sold_seats` records what was sold and the account can say how much of it
has actually been provisioned.

**Answers and deadlines both send mail.** A prospect accepting or declining
notifies the reseller at their registered support address — the same one the
quote told the prospect to reply to. It is best effort by design: the answer is
recorded before the mail is attempted, because somebody clicking Accept cannot
be made to fail because a mail server was down. Quotes approaching their expiry
nudge the prospect on the same sweep, at `QUOTE_REMIND_DAYS` (default 7 and 1
day out), counted in whole calendar days so "expires tomorrow" reads correctly
all day.

**Accepting and converting are separate acts.** Accepting is the customer's
answer; converting opens the account. Doing it automatically would mean a
mis-clicked status provisions a tenant. Conversion creates the account and its
default plan and nothing else — a quote says *how many* seats and numbers,
never *which*, so extensions and DIDs are still assigned where they always
were. It refuses to run twice, and a converted quote can no longer be deleted:
it is the record of what those people were actually sold.

---

## Tests

```bash
npm run build        # once, and after changing web/: some tests serve the built interface
npm test
```

```bash
npm run doctor       # toolchain: node, npm, python, native ABI
```

### Verifying the Telnyx integration

```bash
export TELNYX_API_KEY=KEY...
npm run telnyx:smoke                      # read-only: auth, address validation, portability,
                                          # number search, fax, messaging profiles
npm run telnyx:smoke -- --number +12165550123   # adds that number's caller-name listing
npm run telnyx:smoke -- --provision --porting --number +12165550123
npm run telnyx:smoke -- --number +12165550123 --sms-to +12165550199   # sends one text
npm run telnyx:smoke -- --buy-number +15125550123                     # BUYS that number
npm run telnyx:smoke -- --number +12165550123 --fax-to +12165550124   # faxes one page between two of your numbers
npm run telnyx:smoke -- --transcribe      # turns one of the switch's own prompts into words
```

This is what closes the gap between "written against the docs" and "known to
work". It calls the real API and checks that every request shape and response
field the integration depends on is what Telnyx actually returns, naming the
source file to fix for each mismatch.

It is cautious about what it creates: read-only by default, `--provision`
creates a dynamic emergency address and endpoint then deletes both, and
`--porting` creates a *draft* order then deletes it. **It never confirms a
porting order** -- confirming files a request with a losing carrier for
somebody's live numbers, which is not a thing a smoke test gets to do. It
never buys a number or sends a text or a fax unless that exact number is named
after `--buy-number`, `--sms-to` or `--fax-to`. Those, and `--transcribe`, cost
money: each says what it will do and what it costs, and waits for `yes` to be
typed. A fax goes only to a number that is on the same Telnyx account.

304 tests run against the real HTTP surface with a throwaway database. They
cover the things that would be expensive to get wrong: cross-tenant reads,
privilege escalation, extension ownership, per-user subscriptions (including
that no minute ever reaches an invoice, and that wholesale cost never reaches
a customer), devices (the credential is per device, rotating one does not
disturb the others, and a colleague's cannot be read), each reseller earning
model, emergency locations (911 dials
direct, the calling device's own address travels with the call, moving a
laptop does not move the desk phone, and where a colleague works from stays
private, and — the one that matters most — that an address recorded but never
sent to the carrier does not read as covered), number porting (the state machine, that a
number cannot be ported twice, that a completed port creates the DIDs, that a
customer cannot reach an order not assigned to their company, that a plain
user cannot touch porting at all while a customer administrator can watch but
not drive one, that selecting a company narrows both porting screens to it,
and that a number search finds an order however the number is typed without
reaching across a boundary),
webhook signatures (unsigned, forged, replayed and body-edited deliveries are
all refused, and an endpoint with no public key configured fails closed),
call recording (a plain user hears only their own calls and cannot widen that
with the user filter, a recording is filed under the line whose policy started it
(the caller on an internal call, the answerer on an inbound one) rather than
guessed at, a reseller sees that a recording exists and cannot play
it unless granted, a playback token opens exactly one recording, a legal hold
refuses deletion, deleting keeps the row, changing retention re-dates what is
already held, and what the parties were told is fixed at the time of the
call),
the 911 notice and service terms (who is asked and who never is, a new
version asks again, terms are never asked before they are published and
cannot be published with a placeholder in them, nothing on the server is
refused for want of an acknowledgement, a quote's acceptance is recorded and
carried to the account, and the record outlives the account and cannot be
changed), 933 tests (who may record one, never for another account's phone,
and the flags for phones never tested, failed, or registered again since
they passed),
resources (a number a queue already answers on is refused rather than
shadowed, the suggested extension is one nothing has taken, a number chosen at
creation is pointed at the thing created and one already answering elsewhere is
refused, a MAC that could never match a phone is refused rather than stored, a
web fax with nowhere to deliver is refused rather than silently discarding what
it receives, a paging adapter answers instead of ringing and is never recorded
or sent to voicemail, what is missing is reported per resource, a plain user
cannot create any of them, a fax line is invisible across a tenant boundary and
only accepts a number the account holds, and the dialplan keeps MixMonitor and
voicemail away from a fax line),
the line a device rings as (derived from whoever holds the handset rather than
picked, so the two cannot disagree: a phone added before its owner had a line
picks one up when they get one, handing a phone over moves both people in one
write, losing a line falls back to another or to nothing, an extension sent
directly to the API is ignored, and a shared handset nobody holds rings
nothing),
the welcome email (it names the person, the company and what to sign in with,
never carries the password or a voicemail PIN, links to the portal only when
the platform knows its own address, and records on the row whether it was sent,
filed, skipped for want of a mail server, or refused -- so a resend can tell
the difference),
a way back from every disabled state (disabling is a Friday decision reversed
on a Monday, so a state with no way out of it turns a five-second toggle into
a support ticket: a login, a line, a handset, a staff account and a
receptionist can each be switched back on, the switch hears about it with
nothing rebuilt, and a re-enabled staff member can sign in again -- staff
logins had a complete API and no screen at all until now, which meant the
person most likely to need reinstating was the one who could no longer sign
in to ask),
a disabled login means no service (their line stays defined in the dialplan --
an undefined number could fall through to an outbound pattern -- but answers
not-in-service instead of ringing, their handsets lose their PJSIP endpoints
so they cannot even register, a handset of theirs on a shared line stops
ringing while everybody else's keeps on, and re-enabling the login restores
all of it instantly because service is derived at render time rather than
cascaded onto the rows; a fresh virtual line ships with its mailbox already
made, so it takes messages from the first call instead of ringing out to
nothing; and every line created or switched on through the API gets the
mailbox it promises at that moment rather than at the next restart's sweep),
service as a precondition for assignment (nothing is assigned to anything
without service: a device cannot be given to somebody who is not an endpoint
user or whose login is disabled, a disabled login cannot be granted service or
hold a line, its line cannot be a destination, a group member or a queue agent
-- and the refusal names the person and the toggle, a number, menu option, queue overflow or receptionist option cannot
point at a disabled line, mailbox or receptionist -- and the refusal says
"disabled", which is safe because the row is the account's own -- ring group
members must be real, active lines rather than the unvalidated JSON they were,
a disabled line cannot be a queue agent, and a cancelled account -- the one
status the dialplan itself treats as serviceless -- accepts no new lines,
devices, resources, routing, numbers or logins, while reactivating it stays
ungated so cancellation is not one-way),
the AI receptionist (the caller is put in the receptionist's own context
before the agent is dialled, which is what confines the agent to the options
the account chose -- an extension number is not dialable from there, a target
nobody configured reaches a warning and the unresolved destination, and an
option name that could carry dialplan syntax is refused on save rather than
skipped at render time; a keypad shortcut reaches the same place as the words;
an agent that answered and ended is told apart from one that never answered,
because the first is a conversation and the second is an outage; with no
provider configured the call goes to the fallback and the file says why; and
the briefing the agent is given is assembled from the same options the
dialplan renders, so what it offers cannot drift from what can be routed; on
Telnyx the portal creates and maintains the agent itself -- the transfer tool
carries exactly the slugged options and nothing a customer typed, saving
updates the same agent rather than minting another, one deleted in their
console is recreated rather than retried, a customer's own assistant_id is
never written to, a refused push is recorded on the row in Telnyx's words,
and deleting the row retires only the agent the portal made),
the password setup link (single-use by construction rather than by a table:
setting a password moves the fingerprint the token is signed over, so the same
link stops verifying, and so does the temporary password it replaced. An
administrator resetting the password in the meantime invalidates it too. A
staff token cannot open a customer with the same id, a forged or tampered one
is refused, an expired link says it expired and a used one says it was used,
rubbish never throws, and the link is read out of the message the server
actually sent rather than minted in the test -- so it fails if the link ever
stops reaching the email),
sending a fax (a line with no number cannot send, a send queues rather than
claiming it arrived, only the carrier moves it off queued, a refused send is
still in the log, nothing a fax machine cannot render is accepted, a plain
user cannot send, the log stops at the account boundary, the document needs a
token and the token opens exactly that one fax, and a recording token cannot
open a fax),
emailing a received fax on (it goes out with the page attached and no
credential in the message, a rejected address is not retried and says why, a
mail server having a bad moment is retried rather than written off, a line
with nowhere to deliver does not claim to have emailed anything, a resend
gets a backlog moving after the transport is fixed, and neither a plain user
nor another account can re-send somebody's fax) --- over real SMTP, against a
mail server the suite runs, rather than a stub of one,
caller ID (a line may only present a number the account holds, a number the
account has since lost stops being presented and says so rather than blocking
the call, a plain user may set their own line and not a colleague's, a listing
too long for a CNAM record is refused rather than truncated, a refused listing
keeps the provider's reason, publishing does not make a name live and only the
provider saying so does, re-publishing a live name does not invent a wait, the
listing state never overwrites the number's own status, and the caller ID
gosub runs after the recording gosub so attribution survives — with 911
untouched by any of it),
voicemail (every line with voicemail on has a mailbox behind it, no dialplan
jump lands in a context that does not exist, a plain user cannot reach a
colleague's message, a recording token cannot open a voicemail, that a provider can
provision a mailbox and not redirect it, and that retention never sweeps a
message nobody has heard),
call queues (the switch is given a queue to join at all, a queue that gives up
sends the caller somewhere, agents keep their tier and paused state, an agent
can pause themselves and nobody else, settings that quietly do nothing are
flagged, and the service level counts the callers who gave up),
paged lists (a page reports the size of the whole list rather than of the
page, each page is a different slice, a filter moves the count as well as the
rows, every size the screen offers is honoured, and a wide page is still only
one account's rows),
quoting (a customer cannot reach it at all, a quote is invisible across a
reseller boundary, a reseller may only quote plans they can sell, the customer
version carries no cost or margin figure, a seat count is counted rather than
squared, a discount never touches a one-time fee, an unfinished quote cannot be
sent, a lapsed one reports itself expired and cannot be accepted, an answered
one can no longer be edited, and a won one opens exactly one account),
emailing a quote (it really reaches a mail server, with both a text and an HTML
part and no wholesale figure in either; a refused address leaves the quote in
draft rather than claiming it was sent; a greylisting 4xx queues a retry
instead of writing it off; an unfinished quote is not emailed; and marking one
sent by hand claims nothing about email) --- over real SMTP, against a mail
server the suite runs,
the prospect's own link (it opens the quote with no session and carries no
cost figure, the raw token never appears in a list response, a wrong link says
exactly what a withdrawn one says, holding it opens nothing else in the
portal, accepting records who and cannot be done twice, changing a sent quote
invalidates the link somebody is holding, and a lapsed or unsent link is
readable but cannot be answered),
tax and terms (a quote with no billing state shows no tax and says the state is
unknown rather than applying a default, tax is per state with 911 charged per
line rather than as a percentage, a no-sales-tax state still levies 911, and
the billing state, negotiated discount and seat count all reach the account and
the first invoice -- which matches the quoted figure to the cent),
quote notifications (a prospect accepting tells the reseller at their
registered address, and a prospect is reminded before the quote lapses, once
per stage),
tax rates as a reviewable table (every seeded rate starts unverified and says
what basis it is on, the states where telecom is not taxed like a coffee are
corrected, a reseller may read the rates and not change them, editing one does
not mark it verified, and a changed rate reaches the next quote),
production readiness (an unsafe production configuration is refused while a
laptop is not, a live carrier with no key is unsafe rather than merely
incomplete, health reports what is missing, every response carries the headers
a browser needs, and sign-in is rate limited per address),
the shared numbering space, idempotent invoicing, double payment, and the
generated Asterisk config.

---

## API

Everything the UI does is a call to `/api`, authenticated with a bearer token
and scoped by role — there is no privileged back channel.

```bash
TOKEN=$(curl -s localhost:4000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"admin@acme.demo.com","password":"demo1234"}' | jq -r .token)

curl localhost:4000/api/dashboard   -H "Authorization: Bearer $TOKEN"
curl localhost:4000/api/extensions  -H "Authorization: Bearer $TOKEN"
```

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/login`, `GET /auth/me`, `POST /auth/change-password`, `POST /auth/forgot-password` (no session — always the same answer), `GET /auth/set-password/:token` and `POST /auth/set-password` (no session — the link is the credential) |
| Overview | `GET /dashboard` (returns the aggregate matching your role) |
| Resellers | `GET/POST/PATCH/DELETE /resellers` |
| Accounts | `GET/POST/PATCH/DELETE /tenants` |
| Logins | `GET/POST/PATCH/DELETE /users`, `POST /users/:id/{reset-password,welcome}` |
| Staff | `GET/POST/PATCH/DELETE /staff`, `POST /staff/:id/welcome` |
| PBX | `/extensions`, `/devices`, `/dids`, `/routing/{ring-groups,ivrs,ai-receptionists}`, `POST /routing/ai-receptionists/:id/sync` |
| Queues | `GET/POST/PATCH/DELETE /queues`, `/queues/options`, `/queues/:id/{stats,calls}`, `/queues/:id/members{,/:extensionId,/:extensionId/pause}` |
| Emergency | `GET/PUT/DELETE /e911/:deviceId`, `POST /e911/:deviceId/site-address`, `GET /e911`, `GET /e911/coverage`, `GET /e911/calls` |
| Resources | `GET /resources`, `/resources/{options,next-number}`, `POST /resources`, `PATCH/DELETE /resources/fax/:id` |
| Fax | `GET/POST /resources/fax-messages`, `POST /resources/fax-messages/:id/{refresh,redeliver,document-token}`, `GET /resources/fax-messages/:id/document` (token, no session) |
| Sites and the directory | `GET /organisation/directory`, `GET/POST /organisation/sites`, `PUT/DELETE /organisation/sites/:id`, `PUT /organisation/{devices,people}` |
| Caller ID | `GET /caller-id`, `/caller-id/numbers`, `PUT /caller-id/default`, `PUT/DELETE /caller-id/numbers/:didId`, `POST /caller-id/numbers/:didId/{publish,refresh}` |
| Porting | `GET/POST/PATCH /porting`, `/porting/{status,refresh,port-outs}`, `/porting/:id/{numbers,check-portability,loa,documents,submit,refresh,cancel}` |
| Webhooks | `POST /webhooks/telnyx` (signature-verified, no session) |
| Calls | `/cdrs`, `/cdrs/summary`, `/cdrs/timeseries`, `/cdrs/top-extensions` |
| Voicemail | `GET /voicemail`, `/voicemail/{summary,boxes,sync}`, `/voicemail/boxes/:id{,/pin}`, `/voicemail/:id/{playback-token,audio,unread}` |
| Recordings | `GET /recordings`, `/recordings/{summary,people,settings,sweep}`, `/recordings/:id/{playback-token,audio,download,hold}` |
| Billing | `/billing/{plans,reseller-plans,reseller-earnings,invoices,usage,payment-methods,payments}` |
| Quotes | `GET/POST /quotes`, `/quotes/options`, `GET/PATCH/DELETE /quotes/:id`, `GET /quotes/:id/proposal`, `POST /quotes/:id/{status,email,link,convert}`, `POST /quotes/reminders/run` |
| Quote link | `GET /quotes/public/:token`, `POST /quotes/public/:token/answer` (no session — the link is the credential) |
| Carrier | `/platform/{trunks,rate-decks}`, `GET /platform/providers` (which carrier features are simulated; platform staff only) |
| Tax | `GET /platform/tax-rates` (sellers read), `PUT /platform/tax-rates/:state` (platform writes), `GET /platform/form-499{,.csv}` (platform only), `GET/PUT /tenants/:id/tax-exemption`, `GET/POST /tenants/:id/tax-exemption/certificate` |
| Switch | `/system/{status,channels,registrations,originate,reload,audit}`, `GET /system/originate/:id` (did they pick up), `/system/config/{pjsip,dialplan,features}`, `POST /system/channels/:uniqueid/{hangup,record,record/stop}` |

---

## Production notes

**The server checks its own configuration at boot** (`lib/preflight.js`) and
splits what it finds in two. *Unsafe* settings — the example `JWT_SECRET`,
`DEMO_MODE=true` in production, `CORS_ORIGIN=*`, a live carrier driver with no
API key — **refuse to start** when `NODE_ENV=production` or `DEMO_MODE=false`.
*Incomplete* ones — no `PUBLIC_BASE_URL`, no mail transport, a simulated switch
— warn loudly and carry on, because a half-configured feature should not take
the phone system down with it. On a laptop everything is a warning: the demo
has to run with no configuration at all, which is the whole reason those
defaults exist. `GET /api/health` reports the same counts, so a deployment can
be checked without reading the logs.

**A production server says which carrier features it is only simulating.**
Every carrier provider defaults to a simulated driver, and a simulated one
looks finished from every screen — a simulated E911 registration registers
nothing and shows the address as registered. So when `NODE_ENV=production` or
`DEMO_MODE=false` (and not in demo mode), each provider still simulated gets
one warning at start-up, E911 first and marked `SERIOUS`; platform staff see
the same list in a banner at the top of every page (`GET
/api/platform/providers`, refused to resellers and customers), each with the
line to set; and `scripts/asterisk-doctor.mjs` fails on a simulated E911
provider once the server has accounts and warns for the rest. Setting E911
live sends nothing saved before it: 911 addresses registered while it was
simulated still show as registered, so all three go on reporting them, by
account, until each has been registered again. `GET /api/health` calls a
provider live only when its real driver runs, so a misspelt setting reads
`live: false`. None of it stops the portal starting. The settings are listed in
[the go-live checklist](docs/deploy-centos10.md#carrier-providers-nothing-left-simulated).

**A production server backs itself up every night, and says what that does
not cover.** `scripts/update.sh` installs `phonesystem-backup.timer`, which
runs `scripts/backup.mjs`: a snapshot of the database taken through SQLite
while the portal runs and kept only once it passes the integrity check, with
the audit log and the server's hand-installed settings, in
`/var/backups/phonesystem`; and, in a different place, the encryption key and
`server/.env`, without which the stored SIP passwords and sealed recordings in
that database cannot be read. Fourteen daily and eight weekly copies are kept,
and a backup that would leave the disk too full is refused. Three things are
the owner's to decide and are reported by the backup and by
`scripts/asterisk-doctor.mjs` until they are: a copy of the key off the server,
a destination for recordings, voicemail and faxes (`BACKUP_MEDIA_DIR` — they
are not backed up without one), and a second machine or bucket for the
bundles (`BACKUP_OFFSITE_RSYNC`, `BACKUP_OFFSITE_RCLONE`).
`scripts/restore.mjs verify --latest` proves a backup restores without
touching the server, and `restore` puts one back. The runbook, with the
rebuild on a blank server, is [docs/backup-restore.md](docs/backup-restore.md).

**A production server tells a person when it breaks.** `scripts/update.sh`
installs `phonesystem-watchdog.timer`, which runs `scripts/watchdog.mjs` every
five minutes: is the portal answering, is Asterisk, is the carrier trunk
registered, have the phones dropped off, is a disk filling, is a certificate
about to run out, has the sync or the nightly backup stopped, is fail2ban
running. What has been wrong for two runs in a row is emailed to `ALERT_EMAIL`
once — what is wrong, since when, what customers are experiencing and the first
command to run — again every six hours while it lasts, and once when it is
over. The email is sent by the watchdog itself through the portal's mail
settings, so it arrives with the portal down; a text (`ALERT_SMS`) and a
webhook (`ALERT_WEBHOOK_URL`) are optional. `sudo node scripts/watchdog.mjs
--test-alert` proves a message arrives, the portal's Security page shows the
platform administrator the last results, and the doctor fails in plain words
while no address is set. It cannot report the whole server being gone: for
that, `WATCHDOG_PING_URL` or any outside uptime check. See
[Being told when it breaks](docs/deploy-centos10.md#95-being-told-when-it-breaks).

**An update can be undone.** `scripts/update.sh` takes a copy of the database
before it pulls (the newest five are kept, beside the database in
`pre-update/`), writes the commit before and after in `releases.log`, and after
the restart waits for the portal to answer `/api/health` rather than taking a
running process for a working one. When the portal does not come up it prints
the log and the one command that goes back, `sudo ./scripts/update.sh
--rollback`, which puts the code back and leaves the database alone;
`--with-database` puts the copy back too, losing what was entered since.
`sudo REF=<tag> ./scripts/update.sh` updates to a named release. See
[Upgrades](docs/deploy-centos10.md#10-upgrades).

Unauthenticated routes are rate limited per address — sign-in (20/min), the
prospect quote link (60/min) and fax document fetches (120/min). The limiter is
**in-memory and counts per process**, so two instances behind a balancer allow
twice what one does; that is a documented limit rather than an oversight, and
it is stated in the source. It exists for the ordinary case — a looping client,
a scanner, a slow password list — not to stop a determined attacker, who is
already stopped by bcrypt and by 256-bit link tokens.

An open page can be told something at once instead of asking for it, over one
long answer to an ordinary request: no port and no proxy setting, 300 at a time
unless `LIVE_STREAMS_MAX` says otherwise, and every page works without it.
What it needs of nginx when there are more: [docs/live-connection.md](docs/live-connection.md).

Every response carries `X-Content-Type-Options`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer` (full URLs would otherwise leak media and quote
tokens through the `Referer` header), `Cross-Origin-Opener-Policy` and a
`Permissions-Policy` that switches off everything unused. HSTS is sent only
over HTTPS, so a dev server cannot pin a browser to a scheme it does not serve.
`X-Powered-By` is off.

### Go-live checklist

Work down this list on the server before the first real customer, and again
after any big change. Each line says what to type or where to look. Most of
it is checked for you by `sudo node scripts/asterisk-doctor.mjs`, which says
what is still wrong in plain words; run it first and last.

1. **Settings that refuse to start when wrong.** In `server/.env`: a real
   `JWT_SECRET` (48 characters or more), `NODE_ENV=production`,
   `DEMO_MODE=false`, `CORS_ORIGIN` set to the portal's own address. Preflight
   refuses to start without them, so check them before an update finds out.
2. **Nothing left simulated.** Every carrier feature defaults to a stand-in.
   Set `E911_PROVIDER=telnyx`, `NUMBER_PROVIDER=telnyx`,
   `PORTING_PROVIDER=telnyx`, `CNAM_PROVIDER=telnyx`, `FAX_PROVIDER=telnyx`
   (with `TELNYX_FAX_CONNECTION_ID`), `TRUNK_PROVIDER=telnyx`, and either
   `SMS_PROVIDER=telnyx` or `SMS_PROVIDER=off`, with `TELNYX_API_KEY`. Set
   `TRANSCRIPTION_PROVIDER` to a real service or to `off`. The red banner at
   the top of every page for platform staff names each one still simulated and
   what that means for customers; the doctor lists the same. See
   [Carrier providers: nothing left simulated](docs/deploy-centos10.md#carrier-providers-nothing-left-simulated).
3. **Prove the carrier answers the way the code expects.**
   `npm run telnyx:smoke -- --number +1XXXXXXXXXX` with one of your own
   numbers. It is read-only: it searches numbers (never buys one unless you
   add `--buy-number +1...`), reads that number's caller-name listing, the
   fax application and the messaging profiles, and checks 911 address
   validation. See [Verifying the Telnyx integration](#verifying-the-telnyx-integration).
4. **911 on every phone.** Each device carries its own 911 address; there is
   no other kind. Register each one with the carrier (Emergency (E911), each
   phone, "Save & register with carrier") and place a 933 test call from it.
   See [911 addresses are per device](docs/deploy-centos10.md#97-911-addresses-are-per-device).
5. **Mail works.** Settings → Email delivery → send a test. Request SES
   production access before customers need to receive anything.
6. **TLS for the portal and the phones.** nginx with a certificate that renews
   itself, and handsets on SIP over TLS with SRTP:
   [§5](docs/deploy-centos10.md#5-nginx-tls-selinux-and-the-firewall) and
   [§7.9](docs/deploy-centos10.md#79-before-live-traffic-sip-exposure).
   Look for `SIP_DEFAULT_TRANSPORT=transport-udp` and `SRTP_REQUIRED=false` in
   `server/.env`: older copies of the example file had both, and they keep new
   phones unencrypted. Unless you chose them, take them out; the doctor says so
   under "Less private than the default".
7. **Backups leave the building.** Set `BACKUP_OFFSITE_RSYNC` or
   `BACKUP_OFFSITE_RCLONE`, and `BACKUP_MEDIA_DIR`, keep a copy of
   `data/secret.key` somewhere other than the server, and run
   `sudo node scripts/restore.mjs verify --latest` once.
   See [docs/backup-restore.md](docs/backup-restore.md).
8. **Someone is told when it breaks.** Set `ALERT_EMAIL`, then
   `sudo node scripts/watchdog.mjs --test-alert`, and point an outside uptime
   check at `WATCHDOG_PING_URL`.
9. **Legal documents.** The drafts in `docs/legal` say "Draft — not reviewed by
   a lawyer" and carry [bracketed placeholders]. Fill them in and have them
   reviewed; the portal will not publish one that still has a placeholder.
10. **Tax table.** It ships as unverified estimates and the screen says so.
    Check the rates for every state you sell into.
11. **Patches.** Follow the monthly routine in
    [docs/security-process.md](docs/security-process.md).
12. **Card payments** are not connected: there is no card processor yet, and
    invoices are paid by the means the billing screens describe.

What is already in place and needs nothing from you: SIP, voicemail and
trunk passwords are encrypted in the database with a key kept outside it;
sign-in and other public routes are rate limited; security headers are sent;
updates take a database copy first and can be rolled back. SQLite is fine for
a few hundred accounts; [docs/postgres-migration.md](docs/postgres-migration.md)
is the path beyond that.

## Layout

```
server/src/
  db/schema.sql      tables + the ps_endpoints/ps_auths/ps_aors realtime views
                     (built from devices -- one endpoint per registering thing)
  db/seed.js         demo data generator
  middleware/        auth (JWT + RBAC), scope (tenancy)
  services/          asterisk (AMI + simulator), rating, billing, e911,
                     porting, telnyx, recording (policy/consent/retention)
  routes/            one file per resource area
web/src/
  lib/               api client, auth + tenant context, formatters
  components/        UI kit, charts, layout
  pages/             one file per screen; Dashboard branches by role
scripts/doctor.py    Python 3 toolchain check (versions + native ABI)
scripts/diagnose.mjs what a deployment is actually running, and where
scripts/init-db.mjs  an empty production database (schema, no demo data)
scripts/create-admin.mjs   the first platform login on a fresh install
scripts/db-to-postgres.mjs SQLite -> PostgreSQL schema and data
scripts/sync-asterisk.mjs  push config into /etc/asterisk and reload
scripts/backup.mjs   the nightly backup: database, key (apart), media, offsite
scripts/restore.mjs  prove a backup restores (verify), and restore one
scripts/watchdog.mjs every five minutes: is it working, and tell a person if not
deploy/systemd/      units for the portal, the config sync timer, the backup
                     and the watchdog
docs/                Asterisk integration and deployment guides, screenshots
deploy/              Dockerfile (Node 24), compose, sample Asterisk config
.github/workflows/   CI: Node 24 + Python 3, doctor, tests, build
```
