# Agreements

Five agreements: one for each relationship the platform has, and a master
agreement for customers who need a signed contract above their orders.

| Document | Who signs | Who is the customer's provider |
|---|---|---|
| [Master Service Agreement](master-service-agreement.md) | The provider and a customer that wants a negotiated master contract: multi-site, professional services, or purchasing rules that need one | Whoever is the provider under it. Orders, Statements of Work and a Service Level Agreement sit under it; the Customer Service Agreement applies through it as the hosted phone system's Service Schedule |
| [Customer Service Agreement](customer-service-agreement.md) | The provider and the end customer, on its own for a click-through or quote-accepted account, or as Schedule 1 of the MSA | Whoever is the provider under it: the Operator directly, or a wholesale reseller under its own name |
| [Reseller Agreement, Co-Op](reseller-agreement-co-op.md) | The Operator and a reseller | **The Operator.** The reseller sells at a price it sets, at or above its buy price; the Operator contracts with, bills, supports and is the regulated provider to every customer, and pays the reseller the difference on what is collected. **This is the agreement every reseller is on by default** |
| [Reseller Agreement, revenue share](reseller-agreement-revenue-share.md) | The Operator and a reseller | **The Operator.** The reseller sells; the Operator contracts with, bills, supports and is the regulated provider to every customer, and pays the reseller a share |
| [Reseller Agreement, wholesale](reseller-agreement-wholesale.md) | The Operator and a reseller | **The reseller.** The reseller contracts with, bills, supports and is the regulated provider to its customers, buys the service from the Operator at wholesale, and carries the FCC and state compliance obligations that come with being the provider |

**The line that matters is who is the provider of record.** Every regulatory
obligation on a voice service follows that line: the FCC Form 499 registration
and the Universal Service, TRS and numbering contributions that go with it, CPNI
rules and the annual certification, the Robocall Mitigation Database filing and
STIR/SHAKEN, Kari's Law and RAY BAUM's Act on 911, the 911 notices customers
must acknowledge, state 911 surcharges and telecom taxes, state registrations,
outage reporting and lawful-intercept capability. Under the Co-Op and
revenue-share agreements all of that is the Operator's. Under the wholesale agreement it is the
reseller's, and the agreement says so in a table on its first page and again in
its own article, because a reseller who did not understand that they had become
a carrier is the failure both documents exist to prevent.

## How the documents line up with the portal

- **Reseller plans.** The portal offers three reseller plan models, and each
  agreement is one of them. `coop` is the Co-Op agreement's Schedule 1: the
  Operator bills the customer at the reseller's price and collects, and pays
  the reseller that price less the buy price, on the last day of a month in
  which at least the payout minimum is owed (see `docs/co-op.md`). `revshare` is the revenue-share agreement's
  Schedule 1: the Operator collects, and pays the reseller a percentage of
  what was collected, at the rate on the plan. `markup` is the wholesale
  agreement's Schedule 1: the reseller sets its own retail and pays the
  Operator the wholesale price on each plan. A reseller is put on the plan
  that matches the agreement it signed, and the portal's earnings figures
  follow from that.
- **Invoices, tax and the 911 fee.** Invoices are per subscribed user per
  month, all-inclusive for domestic calling, plus each phone number and any
  extras, plus state tax and a per-line 911 fee at the rates in the portal's
  tax table. The Customer Service Agreement describes fees the same way. Under
  wholesale, the reseller's invoice to its customer is its own; the portal's
  wholesale invoice to the reseller carries no customer tax, because the
  reseller is the one collecting and remitting it.
- **Subscriptions.** Adding a subscription to a person puts them in service;
  removing it takes them out. The Customer Service Agreement's seat changes
  follow that.
- **911.** The portal registers each device's dispatchable location with the
  carrier and sends it on a 911 call. The Customer Service Agreement makes the
  customer responsible for entering and keeping that location current, and
  carries the 911 limitations notice and acknowledgement the FCC's rules
  require an interconnected VoIP provider to obtain. Under wholesale, the
  reseller must obtain it from its own customers.
- **Recording, the AI receptionist and HIPAA.** The Customer Service Agreement
  puts recording consent on the customer, and says that protected health
  information is not to be carried without a business associate agreement,
  which is what `docs/hipaa.md` says the platform can and cannot support.
- **Quotes.** Accepting a quote in the portal is accepting an order under the
  Customer Service Agreement, or under the MSA where the customer has signed
  one; both say so, and the quote page's wording already treats typing a name
  as signing.
- **The MSA and the Customer Service Agreement.** They are not two sets of
  terms for the same thing. The MSA carries the commercial terms a negotiated
  contract needs (order of precedence, SOWs and acceptance, intellectual
  property, insurance, dispute escalation, an SLA with credits) and replaces
  the Customer Service Agreement's general sections; the Customer Service
  Agreement's service sections (fees, numbers, 911, acceptable use, recording,
  data) apply under it unchanged. A change to how the service works goes in
  the Customer Service Agreement once and reaches both.

## In the portal

The platform operator reads these under **Platform → Agreements** in the
portal, which serves them from the server's own checkout of this folder: an
edit pulled by `scripts/update.sh` is what is shown. Each opens on screen,
prints as a document, and downloads as the Markdown file. Nobody else sees
that page or the API behind it: a reseller reading the other reseller
agreement would learn the operator's terms of trade, and a customer reads
the customer agreement through its order, not here.

## The 911 notice and publishing the terms

[911-notice.md](911-notice.md) is not an agreement. It is the plain notice
of how 911 on this service differs from a landline, which every customer
must be given and acknowledge (47 CFR 9.11(b)(5)). The portal shows it to
each customer administrator at sign-in, and on every quote, and records who
accepted which version. Raise the `**Version N, dated D**` line when it
changes and everyone is asked again. It has no placeholders on purpose: a
copy with a `[bracketed placeholder]` in it is shown to nobody.

The Customer Service Agreement is a draft until the platform operator
publishes it from **Platform → Agreements**, and nobody is asked to accept
it until then. Publish it only after a lawyer has approved it. The portal
refuses while a placeholder is left or while the opening **Draft** note is
still there (remove it once the text is approved), and the published text is kept in the
database, so later edits here change nothing anyone has accepted until they
are published as a new version.

## CPNI

[../cpni.md](../cpni.md) is the matching operating policy and breach runbook
for the provider of record: what counts as CPNI here, who can see it, the
annual certification due 1 March, and reporting a breach through
https://www.cpnireporting.gov. It is a draft for the same lawyer to review,
and it is not served on the Agreements page.

## Before any of these is used

**These are drafts written to match how this platform works. They are not
legal advice, and no lawyer has reviewed them.** Telecommunications is a
regulated business, the rules differ by state, and some of what these
documents allocate (911 obligations, USF contributions, CPNI, robocall
mitigation) carries statutory penalties. Have a telecommunications attorney
review each one before it is signed by anyone, and have them confirm the
regulatory list in the wholesale agreement against the reseller's actual
registrations. Fill in every bracketed placeholder; the parties, governing
law, the notice addresses, the schedules and the term are all left open on
purpose.

## Policies and the BAA template

Three further drafts, each marked "Draft — not reviewed by a lawyer" and full
of [bracketed blanks] for the owner:

- [Privacy Policy](privacy-policy.md): what the platform holds about
  customers, their users and the people they call, why, who it is shared
  with, how long it is kept, and CPNI.
- [Acceptable Use Policy](acceptable-use-policy.md): part of the Customer
  Service Agreement; robocalls, spoofing, unregistered texting, fraud, false
  911 calls, and what happens on misuse.
- [Business Associate Agreement](business-associate-agreement.md): a template
  for customers that are HIPAA covered entities. Read `docs/hipaa.md` first.

The platform operator can read them on the Agreements page. The portal shows
no document to a customer while it has a bracketed blank in it.

