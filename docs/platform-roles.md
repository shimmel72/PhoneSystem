# Narrower jobs for the platform's own staff

Everybody who works for the platform used to be a full administrator, who can
do anything to every customer. There are now three narrower jobs beside it.
Nobody has one until a full administrator gives it, and nothing changes for
anybody who does not.

| | For somebody who | Cannot |
|---|---|---|
| **Support** | runs customers' phone systems: people, phones, sites, call routing, opening hours, 911 addresses, number transfers, support requests | change money, hear a recording or a voicemail, read a fax, a text or a team chat message, see a password or a PIN, delete an account, a person, a line, a phone or a number |
| **Billing** | does invoices, payments, refunds, credits, charges, quotes, payouts to resellers and tax reports | change phone settings, prices or tax rates |
| **Read-only** | needs to look: settings, system health and money | change anything, or see a customer's calls or contacts |

Only a full administrator can open **Staff logins**, give a role, change one or
take it away. None of the three can give themselves or anybody else more.

## Giving one

1. **Staff logins**, then **New staff login**, or **Edit** beside somebody.
2. Choose the **Access**. The line under it says what the role is for.
3. Save. If the login existed, it is signed out everywhere and has the new role
   the next time it signs in.

Keep two full administrators, so that one can help the other back in. The last
one that is switched on cannot be limited, switched off or removed. With more
than two, the page says so.

Somebody who does two jobs needs two logins with two email addresses. A login
has one role, and roles do not add up.

## What they see

The menu shows only the pages a role can use. A page they share with a full
administrator is drawn without the buttons and fields that are not theirs. If
they reach something else anyway, by an old link or another program, the
server answers *"Your role cannot do this. Ask a full administrator."* and
nothing happens. The pages are a courtesy; the server is what refuses.

Secrets are taken out of every answer they are sent, whatever page it is for:
passwords, PINs, keys, bank and tax numbers, and the address a phone fetches its
settings from. That goes for the activity log and its download too, where the
address of a customer's webhook is left out as it is on the page.

What the platform holds at a phone maker is a full administrator's alone: the
API account and its sign-in at Yealink, Fanvil, Poly or Grandstream, and what a
customer's profile is called in the Poly console. So is the form for a toll-free
number, which has the customer's tax number in it.

### Support, in more detail

- Can add a person. They are emailed a link to choose a password, and Support is
  never shown one. Can switch somebody off and on, and cannot change the email
  address they sign in with.
- Can add a phone. It comes back without its password, so the phone is set up by
  itself (provisioning), or by a full administrator.
- Can set a mailbox's name and length and unlock it. Cannot see its messages, its
  PIN, or change where messages are sent.
- Can run a customer's sites: who and which phones are at each, the number its
  calls show, and whether a phone is at its address for 911. Cannot remove one.
- Can press **Register** for a phone at its maker, and see which of a maker's
  phones the portal knows. A customer's first Poly phone needs a full
  administrator, who makes the profile it needs.
- Can point a number at something else on the same customer. Cannot move it to
  another customer, buy one or give one back.
- Can write what an AI receptionist says and where it sends callers, and not the
  settings that let it talk to other systems.
- Can look at call history and trace a carrier's complaint. Each look is written
  in the activity log (`private.viewed`) with the page.
- Whether calls are recorded is the customer's to say. Support can see it.
- Can see which services are connected (Slack, HubSpot, Zoho CRM, Salesforce, Zendesk) and
  which browsers may place calls from web pages, and can **disconnect** one of
  them: for a customer who asks, a laptop that was lost, or a service that
  should not be told any more. Each is in the activity log. Cannot connect one,
  make the code a browser is connected with, change what a service is told or
  who is who in it, or switch calling from web pages on or off for an account.
  Those are the customer's to choose, and switching it off would end everybody's
  browser at once. Nobody limited sees what opens a connection, or a browser's key.
- Can download a customer's app for Microsoft Teams, to send it to them. It has
  the portal's name and address in it and connects nothing by itself
  ([teams.md](teams.md)).

### Billing, in more detail

- Can restrict an account's outgoing calls for non-payment, and lift it. 911
  still works, as it does for anybody restricted that way.
- Can put somebody on a plan or take them off one. Taking them off takes their
  line out of service, and the page says so first.
- Can see where a reseller is paid, never the whole account number, and cannot
  change it.

### Read-only, in more detail

- Sees the switch's state, trunks, prices, invoices, payouts and each customer's
  set-up, with its sites and which phones nobody has yet said are at theirs,
  and which services and browsers are connected, and can download its Teams app.
  Does not see call history,
  contacts, the 911 call list, support requests or the activity log.

## What to know before giving somebody Support

- **They can change where a customer's calls go.** That is the job, and it means
  they could send a customer's calls to a phone of their own. Every change is in
  the activity log with their name and role. Give it to people you would trust
  with a customer's phones, and look at the log.
- **Adding people and lines costs the customer money**, as it does when anybody
  adds one. Giving a new person a line can take a number that nobody holds from
  stock and put it on the customer, who then pays for it. Support cannot undo
  that; a full administrator can.

## If the server is put back to an older version

An older version does not know these roles. It refuses their sign-in and their
open sessions with *"This account is disabled"*, and shows their status as
`limited` on Staff logins. Leave them as they are, and they work again when the
server is updated. **Do not press Enable there**, and do not change their
access: on that version it could give them more than they should have.

## For whoever adds a page or a route

- `server/src/lib/platform-policy.js` names every signed-in route and who may use
  it. One that is not in the table is refused to all three, and
  `server/test/platform-roles.test.js` fails until it is added. `F`, a full
  administrator only, is always a safe answer.
- On a page, put `needs="POST /api/..."` on the button, or
  `needs="PATCH /api/...#field"` on the field, and it is left out for a role that
  may not. `may()` in `web/src/lib/may.ts` answers the same question for a query
  or a whole card. A form that sends every field it shows sends them through
  `onlyWhatMay()`. For everybody else all three do nothing.
- The same test reads the names written in the pages and fails on one that is not
  in the table.
