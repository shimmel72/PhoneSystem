# Agreements

Three agreements, one for each relationship the platform has:

| Document | Who signs | Who is the customer's provider |
|---|---|---|
| [Customer Service Agreement](customer-service-agreement.md) | The provider and the end customer | Whoever is the provider under it: the Operator directly, or a wholesale reseller under its own name |
| [Reseller Agreement, revenue share](reseller-agreement-revenue-share.md) | The Operator and a reseller | **The Operator.** The reseller sells; the Operator contracts with, bills, supports and is the regulated provider to every customer, and pays the reseller a share |
| [Reseller Agreement, wholesale](reseller-agreement-wholesale.md) | The Operator and a reseller | **The reseller.** The reseller contracts with, bills, supports and is the regulated provider to its customers, buys the service from the Operator at wholesale, and carries the FCC and state compliance obligations that come with being the provider |

**The line that matters is who is the provider of record.** Every regulatory
obligation on a voice service follows that line: the FCC Form 499 registration
and the Universal Service, TRS and numbering contributions that go with it, CPNI
rules and the annual certification, the Robocall Mitigation Database filing and
STIR/SHAKEN, Kari's Law and RAY BAUM's Act on 911, the 911 notices customers
must acknowledge, state 911 surcharges and telecom taxes, state registrations,
outage reporting and lawful-intercept capability. Under the revenue-share
agreement all of that is the Operator's. Under the wholesale agreement it is the
reseller's, and the agreement says so in a table on its first page and again in
its own article, because a reseller who did not understand that they had become
a carrier is the failure both documents exist to prevent.

## How the documents line up with the portal

- **Reseller plans.** The portal's `revshare` and `fixed_margin` plan models are
  the revenue-share agreement's Schedule 1: the Operator collects, and pays the
  reseller a percentage of what was collected, or a flat amount per subscribed
  user. The `markup` and `discount` models are the wholesale agreement's
  Schedule 1: the reseller sets its own retail and pays the Operator wholesale,
  or pays list less a percentage.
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
  Customer Service Agreement; the agreement says so, and the quote page's
  wording already treats typing a name as signing.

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
