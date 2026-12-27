# Filings: dates, outages and lines by state

**Filings** is in the Platform section of the menu, for the platform
administrator. It reminds and it keeps records. **It files nothing**, and it
does not know which of these apply to your company: go through the list once
with your counsel.

## Dates

The list starts with the filings below. None of them sends a reminder until
you press **Confirm date**. After that the alert address (`ALERT_EMAIL`) is
emailed 30 days before, 7 days before, and once if the date passes. **Mark
filed** keeps the confirmation number and offers the next date. **Not ours**
sets one aside. **Add a date** is for a state's report or anything else.

Dates were read from these pages in December 2026. Open the **Source** link
before you rely on one: agencies move them.

| Filing | Date offered | Read from |
|---|---|---|
| FCC Form 499-A | April 1 | [USAC, when to file](https://www.usac.org/service-providers/contributing-to-the-usf/when-to-file/) |
| FCC Form 499-Q | February 1, May 1, August 1, November 1 | the same page |
| CPNI certification | March 1 | [47 CFR 64.2009(e)](https://www.law.cornell.edu/cfr/text/47/64.2009) |
| Robocall Mitigation Database | March 1 | [47 CFR 64.6305(h)](https://www.law.cornell.edu/cfr/text/47/64.6305) |
| Voice subscriptions (Form 477) | March 1 and September 1 | [47 CFR 1.7004](https://www.law.cornell.edu/cfr/text/47/1.7004) |
| Accessibility recordkeeping certificate | April 1 | [47 CFR 14.31(b)](https://www.law.cornell.edu/cfr/text/47/14.31) |
| FCC regulatory fees | Announced each year (September 24 in 2026) | [FCC DA 26-926](https://docs.fcc.gov/public/attachments/DA-26-926A1.txt) |

For the accessibility certificate, [the accessibility
statement](accessibility-statement.md) says which records it is about.

USAC and the FCC's subscription filing move a date that falls on a weekend or
holiday to the next working day, and the date offered does too. The others are
offered as written, so a weekend date is one to file early.

State public-utility reports, state 911 surcharge returns and state sales tax
returns are not on the list. They depend on where you sell. Add each one.

## Outages

Press **Log an outage** while it is going on, and fill in the rest after.
Lines and phone numbers start at everything in service; lower them if only
some were affected. The page works out the user-minutes: how long it lasted
times the phone numbers affected.

A summary of [47 CFR 4.9(g)](https://www.law.cornell.edu/cfr/text/47/4.9) for a
VoIP provider, **to check with counsel**:

- An outage of 30 minutes or more that may affect a 911 center or 988: the FCC
  within 240 minutes of finding out, and the center itself within 30 minutes,
  with more within two hours.
- Service lost completely for 30 minutes or more, at 900,000 user-minutes or
  more: the FCC within 24 hours of finding out.
- A final report within 30 days of finding out.

900,000 user-minutes is 1,000 phone numbers without service for 15 hours. The
log is worth keeping below that: it is what you answer a customer or a state
from. The portal tells nobody about an entry.

## Lines by state

How many lines each account has in each state. A line's state is the 911
address of its phone. A line with none takes the account's 911 address if all
its phones are in one state, then the address on the account, then the state it
is billed in. Lines with none of these are shown as **None**: fill in the
account's address.

Suspended accounts are counted, closed ones are not. A line without an active
phone is not a line.

The count is kept at the end of June 30 and December 31, the two days the FCC
asks about, from the first one after this update. Choose it under **As of**.
It cannot be worked out afterwards for a day before that.

**What the spreadsheet does not have, that the FCC's file asks for:**

- **The census tract.** The filing is by 2020 census tract. Finding one means
  sending each address to an outside look-up, which the portal does not do.
- **Consumer or business.** Not stored for an account.
- **The FCC's own count.** It counts how many calls a customer may have at once
  with the telephone network, not lines
  ([FCC help](https://help.bdc.fcc.gov/hc/en-us/articles/5297117600923)). The
  column **Calls at once, whole account** is the limit set on the account. It is
  for the account and not for each state.
- Customers of a reseller that is itself the provider are marked **Wholesale
  reseller**. The FCC has those reported apart.

## Tax rates nobody checked

The state rates that came with the portal are estimates until somebody marks
them verified (**Tax rates**). An account billed in a state that is not
verified says so on its edit screen, the **Invoices** page lists the ones whose
first invoice is still to come, and the alert address gets one email about each
such account once it is in service. Invoices are made all the same.
