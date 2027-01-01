# Connected services: Slack, HubSpot, Zoho CRM, Salesforce and Zendesk

Five services a customer can connect to their account:

- **[Slack](#slack)**: a channel is told when somebody rang and nobody was
  there, left a voicemail, sent a text or sent a fax.
- **[HubSpot](#hubspot)**: each call is written down there, beside the contact
  it was with.
- **[Zoho CRM](#zoho-crm)**: the same, beside the contact or the lead.
- **[Salesforce](#salesforce)**: the same, as a completed task beside the contact
  or the lead.
- **[Zendesk](#zendesk)**: a missed call or a voicemail is a ticket there, for the
  customer it was from.
- **[Calendars](#calendars)**: "In a meeting" beside somebody's name while their
  own Google or Outlook calendar says they are busy. Each person connects their own.
- **[Who is calling](#who-is-calling)**: a notice on the open portal while a phone
  rings, with the contact in HubSpot, Zoho CRM, Salesforce or Zendesk if there is one. This one
  needs no setting up. With the [browser extension](browser-extension.md) it is there
  while the portal is closed, too.

**Nobody sees any of them until you set it up**, each on its own. Without it no
customer page mentions the service, and nothing has to be set on the server.

The keys of all are kept encrypted, never shown again and never logged.
Neither is there for an account that holds health information, a self-service
sign-up nobody has checked, or an account that is suspended or closed.

**Whoever presses Connect has to approve it themselves**, in the same window and
signed in to the portal. If somebody else opens the address of the way there and
approves it at the service, nothing is connected in their browser, nor when the
person who pressed Connect opens an address they send back in another window.

**And they have to say yes to what the service named.** Back in the portal,
nothing is connected yet: the page asks *Connect HubSpot acme.com (Account 1234)
to Acme Dental?*, with the account, company, channel or Zendesk address the
service says it was approved for, and connects it only on **Connect**. That is
the one case the portal cannot tell apart by itself: a stranger who approved
their own company and sent the address they came back with to the window that
pressed Connect. Press **Do not connect** for anything that is not your own, and
what the service gave is given back to it.

Connect it from the portal's own address (`PUBLIC_BASE_URL`) or a reseller's own
domain: under any other name, such as a bare IP address, the page says which one
to open instead.

# Slack

A customer can have a Slack channel told when somebody rang and nobody was
there, left a voicemail, sent a text or sent a fax:

```
Missed call from Dana Reeves, (310) 555-0100
To (216) 555-0100, Main line. Rang 1001 Reception, 1002 Sales
Tue, Oct 20, 2:32 PM EDT
Open in the portal
```

It goes one way. Nothing can be done from Slack, and nothing of Slack is read.

## 1. Setting it up, once (you)

You need a Slack workspace of your own and ten minutes.

1. Go to <https://api.slack.com/apps>, **Create New App**, **From scratch**.
   The name and picture you choose are what customers see when they approve it
   and beside each notice.
2. **Incoming Webhooks**: switch it on. That is the one permission it needs,
   and it can only post into the channel the customer picks.
3. **OAuth & Permissions**, **Redirect URLs**: add the address the portal
   shows you in step 5. It is `https://YOUR-PORTAL/api/connectors/callback`.
4. **Manage Distribution**: switch on public distribution. Without it only
   your own workspace can approve the app. Being listed in Slack's directory
   is not needed.
5. In the portal, **Settings → System → Services customers can connect**:
   paste the client ID and client secret from Slack's **Basic Information**
   and press **Save and switch on**. The secret is kept encrypted and never
   shown again.

The portal has to know its own address (`PUBLIC_BASE_URL` in `server/.env`,
which emails need as well). Without it customers can still paste an address,
as below.

Then connect your own account and press **Send a test** before you tell
customers.

**Switch off for everybody** stops every notice at once and takes Slack off
customers' pages. What was connected is kept, and goes on when you switch it on
again; what waited longer than three days by then is not sent.

If the secret has been seen by somebody, make a new one in Slack and paste it.
Channels that are connected go on working.

## 2. Connecting a channel (your customer)

**Settings → Integrations → Connected services**, for the account's own
administrators:

- **Connect Slack** opens Slack, where they choose the channel and press Allow,
  and brings them back, where they press **Connect** once more beside the name of
  the channel and the workspace. For a private channel, they pick it there as well.
- **or paste an incoming webhook address**, for a company whose Slack
  administrator makes these by hand. Anybody who has such an address can post
  in the channel, so it is not shown again.

Then **What it is told**: missed calls, voicemail and faxes at first, texts if
they tick them, and for every number and line or only some. An account can have
five channels, each with its own choice: the shop's calls in one, the office's
in another.

Your staff see an account's channels and whether they work, and can disconnect
one. They cannot connect one or change what it is told: that decides who learns
who rang the customer.

## 3. What is told, and what never is

| Notice | What is in it |
|---|---|
| Missed call | The caller's number and name, the number they rang, the lines that rang, when |
| Voicemail | The caller, the number, the mailbox, how long it is |
| Text | The sender's number, the number it came to, whether there is a picture |
| Fax | The sender's number, the number it came to, how many pages |

- **Never the words**: no text, no transcript, no recording, no fax. The link
  opens the portal, and whoever follows it has to sign in.
- **Never 911, 933, 988 or 711**, in either direction, nor a call from an
  outside number to a line in the hour after it rang 911, which may be the
  dispatcher, nor the voicemail such a call leaves, in whichever mailbox. If it is
  not certain which number a voicemail of that hour was for, it is not told.
- **Not for an account that holds health information** ([hipaa.md](hipaa.md)).
  It cannot connect one, and one that begins to hold it later is told no more
  from that moment, what was waiting included.
- **Not for a self-service sign-up nobody has checked**, nor for a suspended or
  closed account.

A call that rang several phones is one notice, and one somebody answered is
none. It comes between one and a half and two minutes after the caller hung up,
because the portal waits to see whether they left a voicemail; then the
voicemail is told of instead.

Who rang whom is private by law (CPNI, [cpni.md](cpni.md)). The customer
chooses to have their own told to Slack, under their own agreement with Slack,
and the page says so where they connect it. What has been sent cannot be taken
back from here.

## 4. When something is wrong

The page says how each channel is, and **Recently sent** shows the last ones
with a **Try again** for one that was not sent.

| What it says | What happened | What to do |
|---|---|---|
| **Not answering** | Slack does not answer. Everything waits, tried again after 1, 5 and 30 minutes, then 2, 6 and 12 hours, and is dropped after three days | Nothing. See <https://slack-status.com> |
| **Stopped** | Slack said the channel is gone, or that the app may not post there any more. The account's administrators got one email | Connect the channel again. Or mend it in Slack and press **Send a test**: when it arrives, notices go on from then |
| **Off** | You switched it off | Switch it on under System |
| *n* not kept | More than 5,000 were waiting | Nothing: the calls are in the portal |

- **Approving fails with a Slack page about the redirect address**: step 3 is
  missing or has another address in it.
- **"Slack did not complete it"** back in the portal: the client secret is
  wrong. The server's log says what Slack answered, for example
  `bad_client_secret`.
- **A notice twice**: Slack took it and the answer was lost, so it was sent
  again. It is rare, and better than one that never comes. If every notice comes
  twice, the channel is connected twice, once by approval and once by a pasted
  address: disconnect one.
- **Disconnecting** stops everything from here and forgets the address. The app
  stays in the customer's list of apps in Slack until they remove it there.

Results are kept for 14 days. The names and numbers in a notice are kept,
encrypted, only until it is sent. If the portal runs on more than one server,
only the leader sends.

## 5. Resellers and white label

The app in Slack is yours, one for the whole platform, so a white-label
reseller's customers see its name when they approve it: choose one that suits
all of them. They are brought back to the address they came from. The link in a
notice opens your portal's own address, not the reseller's.

A customer who wants their own name on it can make an app in their own Slack
and paste its address.

## 6. Copies for testing

`scripts/staging.mjs prepare` disconnects every channel and clears the client
secret in a restored copy ([staging.md](staging.md)), so that a copy tells
nobody anything.

# HubSpot

Each call with somebody outside is written into the customer's HubSpot once it
is over, beside the contact who has that number:

```
Call from (310) 555-0100                                  1 min 5 s, Dana Reeves
To (216) 555-0100, Main line.
Answered by 1002 Sales.
Ref PS-12-1798489.114
```

It goes one way. Contacts are looked for by telephone number when a call needs
one, remembered for ten minutes in the portal's memory, and not copied into it.

## 1. Setting it up, once (you)

You need a HubSpot developer account, which is free, and HubSpot's own command
line tool on your own computer (not on the server). HubSpot describes it at
<https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-an-app>.

1. Install the tool, sign it in (`hs account auth`), and make a project with
   `hs project create`. Choose **App**, OAuth, and no features.
2. Change the app's `app-hsmeta.json`. What matters is under `auth`:

   ```json
   "distribution": "private",
   "auth": {
     "type": "oauth",
     "redirectUrls": ["https://YOUR-PORTAL/api/connectors/callback"],
     "requiredScopes": [
       "oauth",
       "crm.objects.contacts.read",
       "crm.objects.contacts.write",
       "crm.objects.owners.read"
     ],
     "optionalScopes": [],
     "conditionallyRequiredScopes": []
   }
   ```

   The redirect address is the one the portal shows you in step 4. The scopes
   have to be exactly these. HubSpot has no smaller right to write a call than
   the one to write contacts.
3. `hs project upload`. A `private` app can be connected by up to **ten**
   customers, whose HubSpot accounts you name on its **Distribution** page. With
   `"distribution": "marketplace"` it is **25** before HubSpot has checked and
   listed it, and any number after.
4. In the portal, **Settings → System → Services customers can connect**: paste
   the client ID and client secret from the app's **Auth** page and press **Save
   and switch on**.

The portal has to know its own address (`PUBLIC_BASE_URL` in `server/.env`), and
it has to be an `https` one with a name.

Then connect a HubSpot account of your own (they have free test accounts), ring
yourself, and look at the contact before you tell customers.

**Switch off for everybody** works as for Slack. If you make a new client
secret, paste it here at once: until then calls wait, for three days.

## 2. Connecting it (your customer)

**Settings → Integrations → Connected services → Connect HubSpot**, for the
account's own administrators. HubSpot asks them to choose the account and to
approve, for which they have to be a Super Admin there or have its App
Marketplace permission. Calls are written from that moment, and nothing from
before.

- **What is written**: calls you answered, calls you made, missed calls and
  voicemail at first; texts if they tick them. For every number and line or only
  some: a call belongs to a line that rang, answered or made it.
- **When nobody in HubSpot has the number**: write nothing (at first), write the
  call beside nobody, or make a contact of the number. That one gets the name the
  telephone network sent, or the number where there was none.
- **Add a link to the recording** and **Include the words of texts**: both off at
  first. Only a call somebody answered gets the link.
- **Who is who**: a call belongs in HubSpot to the person who answered or made
  it, or to the one person whose line rang. That is whoever has the same email
  address there, unless they choose somebody else.
- **Send a test** asks HubSpot for one of its people and writes nothing.

One HubSpot account at a time. Your staff see that it is connected and whether
it works, and can disconnect it, nothing more.

## 3. What is copied out, and what never is

| | What HubSpot gets |
|---|---|
| Every call that is ticked | Both numbers, in or out, when, how long they talked, the lines that rang, who answered or made it (extension and name), whether a voicemail was left, and a reference |
| A number nobody there has | Also the caller's name as the telephone network sent it, if the customer chose to write such calls |
| A text, if ticked | That it came or went, when, both numbers, whether it had a picture. The words only if that is ticked as well |

- **Never** the recording, the voicemail, a transcript or a fax. The link to a
  recording opens the page in the portal, which asks for a sign-in and plays it
  only to somebody who may hear it.
- **Never 911, 933, 988 or 711**, in either direction, nor a call from an
  outside number in the hour after somebody called 911, which may be the
  dispatcher. Such a number is not looked up in HubSpot either. A call that came in
  in the seconds before the 911 call, or during it, is left out as well, so a missed
  call can be in the portal's call history and not in HubSpot.
- **Never** a call between colleagues.

Everybody who can see the contact in HubSpot can read what is written there. It
is the customer's own record under their own agreement with HubSpot
([cpni.md](cpni.md)), and cannot be deleted from here.

HubSpot also lets the portal read their contacts and the names and email
addresses of their people. It asks only for contacts with the number of a call,
and for the list of people for **Who is who**.

## 4. When something is wrong

| What it says | What happened | What to do |
|---|---|---|
| **Not answering** | As for Slack: everything waits, up to three days | Nothing. See <https://status.hubspot.com> |
| **Connect again** | HubSpot no longer lets the portal in: somebody removed the app there, or withdrew the approval. The administrators got one email | Press **Connect again** within three days and what waited is written. After that it says **Stopped**, and the calls in between are not written |
| **Stopped**, not given a permission | HubSpot turned down twenty in a row for want of a permission | Check the scopes of step 2, then connect again |
| A call says *nobody in HubSpot has that number* | No contact has it as phone or mobile phone | Add it there, or change what happens to unknown numbers |

- **Which numbers are found**: a US or Canadian number however it is written
  there. Any other only where the contact has it in full, as `+49301234567`.
- **A call is written once.** Where HubSpot did not answer, the portal looks for
  its reference there before it writes it again.
- **One minute's delay is normal.** A missed call takes up to two, because the
  portal waits for a voicemail. HubSpot shows new things a moment later still.
- **"HubSpot did not complete it"** back in the portal: usually the client
  secret. The server's log says what HubSpot answered.
- **HubSpot's daily limit** is shared by all of the customer's apps. When it is
  reached, calls wait and are written the next day.
- **Disconnecting** gives the approval back and forgets the keys. The app stays
  in the customer's list of connected apps in HubSpot until they remove it there.

## 5. How the keys are kept

HubSpot gives a key for half an hour and a second one to fetch the next with.
Both are one encrypted value on the connection. Only one part of the portal
fetches at a time, by a lease on that row, and what is new is written before it
is used. If the portal stops half way, the lease runs out and the old key still
works. If HubSpot does not answer, or says that it is *our* app it does not know,
nothing of the customer's is given up. A refusal is believed only when HubSpot
repeats it at least three minutes later.

A restored copy for testing has no connection and no client secret
(`scripts/staging.mjs prepare`). Never start a copy that was not prepared: it
would write the same calls into customers' HubSpot.

# Zoho CRM

Each call with somebody outside is written into the customer's Zoho CRM once it
is over, as one of its calls, beside the contact or the lead who has that number:

```
Call from (310) 555-0100      Inbound      01:05      Contact: Dana Reeves
  Talked for 1 min 5 s.
  To (216) 555-0100, Main line.
  Answered by 1002 Sales.
  Ref PS-12-1798489.114
```

It goes one way, and nothing of Zoho's is copied into the portal, as with HubSpot.

## 1. Setting it up, once (you)

It takes ten minutes, and Zoho has nothing to approve.

1. Sign in at <https://api-console.zoho.com/> with a Zoho login of your company,
   **Add Client**, **Server-based Applications**. Fill in:

   | Field | What |
   |---|---|
   | Client name | What customers see when they approve it |
   | Homepage URL | Your company's web page |
   | Authorized redirect URIs | `https://YOUR-PORTAL/api/connectors/callback`, as the portal shows it in step 3 |

2. On the client's **Settings** page switch on **every data center** your
   customers may be in, and **Use the same OAuth credentials for all data
   centers**. Without the first only customers in your own can connect, and
   without the second each other one would have a secret of its own, which the
   portal does not know.
3. In the portal, **Settings → System → Services customers can connect**: paste
   the client ID and client secret from the **Client Secret** page and press
   **Save and switch on**.
4. Connect your own Zoho CRM (there is a free edition), ring yourself, and look
   at the call and its length there before you tell customers.

The portal has to know its own address (`PUBLIC_BASE_URL` in `server/.env`), and
it has to be an `https` one.

The data centers it knows are the United States, Europe, India, Australia, Japan,
Saudi Arabia, Canada, the United Kingdom, the United Arab Emirates and Singapore.
Zoho describes the way there only for the first four, so let the first customer in
another one try before you promise it.
Zoho's in China is a separate one that this way does not reach.

**Switch off for everybody** works as for Slack.

## 2. Connecting it (your customer)

**Settings → Integrations → Connected services → Connect Zoho CRM**, for the
account's own administrators. Zoho asks which organization, if they have more
than one, and whether they approve.

**Let an administrator of their Zoho connect it.** The portal can only find and
write what that person is allowed to. Somebody who sees only their own contacts would have everybody
else's calls taken for calls with strangers.

- **What is written**: calls you answered, calls you made, missed calls and
  voicemail at first; texts, as notes, if they tick them.
- **When nobody in Zoho CRM has the number**: write nothing (at first), write the
  call beside nobody, or make a contact of the number. A text is written only
  beside somebody, because Zoho has no note that stands alone.
- **Who is who**: a call belongs there to the person who answered or made it, or to
  the one person whose line rang, by email address or as they choose. In
  Zoho everything belongs to somebody: a call that is nobody's here belongs to
  whoever connected it.
- **Their own rules** in Zoho for new calls, notes and contacts run for these as for
  any other. A rule that writes to a contact after a missed call will do so.
- The link to the recording, the words of texts and **Send a test** are as for
  HubSpot.

One Zoho CRM at a time. HubSpot or Zendesk can be connected beside it, each with
its own choice.

## 3. What is copied out, and what never is

As for HubSpot: both numbers, when, how long they talked, which lines rang, who
answered or made it, whether a voicemail was left and a reference; and for a
number nobody has, the caller's name as the telephone network sent it. **Never**
the recording, the voicemail, a transcript or a fax, **never 911, 933, 988 or
711** or a call that may be the dispatcher ringing back, and never a call between
colleagues.

It is the customer's own record under their own agreement with Zoho
([cpni.md](cpni.md)), and cannot be deleted from here. What the portal is allowed
there: read and add contacts, calls and notes, read leads, the list of people and
the name of the organization. Not to change or delete anything.

## 4. When something is wrong

| What it says | What happened | What to do |
|---|---|---|
| Zoho shows an error in place of the page to approve | The redirect address is not on the client, or the customer's data center is not switched on for it | Steps 1 and 2 above |
| **"Zoho CRM did not complete it"** back in the portal | The client secret is wrong or is not the same in all data centers, or whoever approved it has no Zoho CRM | The server's log says what Zoho answered |
| **Connect again** | Somebody took the approval away in Zoho, or whoever gave it has left | Press **Connect again** within three days and what waited is written |
| **Not answering** | Zoho does not answer, or the customer's requests for the day are used up | Everything waits, up to three days |
| A call *Zoho CRM would not take* | Usually a field that the customer made mandatory for calls, or for contacts where one is made | They make it optional in Zoho, and press **Try again** under **Recently sent** |
| A call says *nobody in Zoho CRM has that number* | No contact or lead has it, or whoever connected it may not see them | Add it there, connect it again as an administrator, or change what happens to unknown numbers |

- **Which numbers are found**: any field of a contact or lead that is for a phone or
  mobile phone, but not an assistant's or a fax. A US or Canadian number in its
  usual forms, any other in full.
- **A contact and a lead, or several, with one number**: Zoho has one of them on a
  call. It is the first contact, or the first lead where there is no contact, and
  the call names the others.
- **The length** is sent as minutes and seconds. Zoho takes no call of no length, so
  one you made that nobody answered says one second there; its title says *no
  answer*. The description always has the time it really was.
- **Requests**: the customer's plan has so many a day for all their apps together. A
  call takes three to six.
- **The keys** are kept as HubSpot's are. Zoho's works an hour, and the one that
  fetches the next until somebody takes the approval away.
- **Where the portal connects to**: Zoho says on the way back which data center the
  customer is in. The portal takes only its short name, and has the addresses
  itself, so nothing that is written there can send it anywhere but to Zoho.
- **Disconnecting** gives the approval back, and Zoho forgets it.

# Salesforce

Each call with somebody outside is written into the customer's Salesforce once
it is over, as a completed task of the kind *Call*, beside the contact or the
lead who has that number:

```
Call from (310) 555-0100     Call · Inbound · 65 s · Answered     Name: Dana Reeves
  Tue, Dec 29, 3:05 PM EST, 1 min 5 s.
  To (216) 555-0100, Main line.
  Answered by 1002 Sales.
  Ref PS-12-1798489.114
```

It goes one way, and nothing of Salesforce's is copied into the portal, as with
HubSpot. **Not tried against Salesforce itself yet**: everything was built from
Salesforce's own documentation and tried against a stand-in on the test machine
that behaves as it describes. Connect your own organization first (step 4).

## 1. Setting it up, once (you)

Salesforce no longer lets new *connected apps* be made: what you make is an
**external client app**.

1. In a Salesforce organization of your own (a free Developer Edition will do),
   **Setup → External Client App Manager → New External Client App**. Give it the
   name customers see when they approve it and a contact email. Under **API
   (Enable OAuth Settings)**:

   | Setting | What |
   |---|---|
   | Callback URL | `https://YOUR-PORTAL/api/connectors/callback`, as the portal shows it in step 3 |
   | OAuth scopes | **Manage user data via APIs (api)** and **Perform requests at any time (refresh_token, offline_access)**. Nothing else |
   | Flow enablement | the authorization code (web server) flow |
   | Security | **Require secret for Web Server Flow** and **Require Proof Key for Code Exchange (PKCE)** on |

2. **For your customers' organizations** the app has to be *packaged*: a local
   external client app works only in the organization it was made in. Salesforce
   describes packaging and distributing it under External Client Apps in its
   help pages; do that before you offer it to anybody. Until then only your own
   organization can be connected, which is what step 4 needs.
3. In the portal, **Settings → System → Services customers can connect**: paste
   the app's **consumer key** as the client ID and its **consumer secret**, and
   press **Save and switch on**.
4. Connect your own organization, ring yourself, and look at the task, its
   status and its length there before you tell customers.

The portal has to know its own address (`PUBLIC_BASE_URL` in `server/.env`), and
it has to be an `https` one.

**Switch off for everybody** works as for Slack.

## 2. Connecting it (your customer)

**Settings → Integrations → Connected services → Connect Salesforce**, for the
account's own administrators. They choose where they sign in: **Production**
(also a Developer Edition), **Sandbox**, or their company's **My Domain**, as
`yourcompany.my.salesforce.com` or the address of any page they have open there.
An organization that does not let its people sign in at login.salesforce.com
needs the last one.

The portal then asks *Connect Salesforce Acme Manufacturing (Organization
00D…) to Acme Dental?*, with what Salesforce says the organization is.

**Let an administrator there connect it**, or somebody who sees every contact
and lead: the portal can only find and write what that person is allowed to,
and a call that is nobody's here belongs to whoever connected it.

- **What is written**: calls you answered, calls you made, missed calls and
  voicemail at first; texts, as tasks, if they tick them.
- **When nobody in Salesforce has the number**: write nothing (at first), write
  the call beside nobody, or make a contact of the number (its last name is the
  caller's name, or the number). A text is written only beside somebody.
- **Who is who**: a task belongs to the person who answered or made the call, or
  to the one person whose line rang, by email address or as they choose; only
  active, full Salesforce users are offered.
- The link to the recording, the words of texts and **Send a test** are as for
  HubSpot. **Send a test** asks Salesforce for one of its users and writes nothing.
- **Their own rules** in Salesforce for new tasks and contacts (flows, validation
  rules, required fields) run for these as for any other.

One Salesforce organization at a time. HubSpot, Zoho CRM or Zendesk can be
connected beside it.

## 3. What is copied out, and what never is

As for HubSpot: both numbers, when, how long they talked, which lines rang, who
answered or made it, whether a voicemail was left and a reference; and for a
number nobody has, the caller's name as the telephone network sent it. **Never**
the recording, the voicemail, a transcript or a fax, **never 911, 933, 988 or
711** or a call that may be the dispatcher ringing back, and never a call between
colleagues.

| Task field | What is in it |
|---|---|
| Subject | *Call from (310) 555-0100*, *Missed call from…*, *Call to…, no answer*, *Text from…* |
| Type (subtype) | *Call*, or *Task* for a text |
| Status | the first status the organization counts as closed (*Completed* unless they renamed it) |
| Due date | the day of the call, where the account is |
| Call type, duration, result | Inbound or Outbound, the seconds they talked, *Answered*, *Missed*, *Voicemail left* or *No answer* |
| Call object identifier | the reference, `PS-<account>-<call>`, by which the portal finds a task it wrote before |
| Comments | the time, the lines, who answered, and the reference again |
| Name, Assigned to | the contact or lead, and the person |

Salesforce describes the call object identifier as the name of a call center.
Nothing else on a task can be searched by a value of ours, so the reference is
written there; say so to a customer who uses Salesforce's own call center.

It is the customer's own record under their own agreement with Salesforce
([cpni.md](cpni.md)), and cannot be deleted from here. What the portal is allowed
there: what the person who approved it may do through the API. It reads contacts
and leads by number, the users, the task statuses and the organization's name,
and makes tasks and, if chosen, contacts. It changes and deletes nothing.

## 4. When something is wrong

| What it says | What happened | What to do |
|---|---|---|
| Salesforce shows an error in place of the page to approve | The callback URL is not on the app, the app is not packaged for their organization, or they chose the wrong place to sign in | Steps 1 and 2 above; for a sandbox choose **Sandbox** or its My Domain |
| **"Salesforce did not complete it"** back in the portal | The consumer secret is wrong, the app does not give a refresh token, or Salesforce named an address for the organization that is not one of its own | The server's log says what Salesforce answered |
| **Connect again** | Somebody took the approval away in Salesforce, its refresh token ran out by the organization's own rule, or whoever gave it was switched off there | Press **Connect again** within three days and what waited is written |
| **Not answering** | Salesforce does not answer, or the organization's requests for the last 24 hours are used up | Everything waits, up to three days; a used-up allowance is asked again each hour |
| **Stopped**, not given a permission | The person who approved it may not use the API, or may not make tasks | Connect it again as somebody who may |
| A call *Salesforce would not take* | Usually a field the customer made required on tasks or contacts, or a validation rule | They change it there, and press **Try again** under **Recently sent** |

- **Which numbers are found**: the phone, mobile, home and other phone of a
  contact, and the phone and mobile of a lead that has not been converted. Not an
  assistant's or a fax. A US or Canadian number in any of its usual forms, any
  other in full.
- **A contact and a lead, or several, with one number**: a task has one of them.
  It is the first contact, or the first lead where there is no contact, and the
  task names the others.
- **An organization without Salesforce's call center fields**: the task is
  written without them, and its comments have it all. A call that went out without
  an answer may then be written twice.
- **The keys**: Salesforce does not say how long one works (it is the
  organization's own setting), so the portal takes a new one each half hour, or at
  once when Salesforce turns one down. An organization that hands out a new
  refresh token each time is followed. A connection with no calls is renewed every
  few days, so that a rule that ends unused approvals does not end it.
- **Where the portal connects to**: only login.salesforce.com, test.salesforce.com
  and `*.my.salesforce.com` for signing in, and the organization's own address that
  Salesforce names on the way back, which must be `https://` and a
  `*.my.salesforce.com` name (or one of the old `na12.salesforce.com` kind) and
  nothing else. Anything else and the connection is not made, and the approval is
  given back at once. Government Cloud and Salesforce in China are not among them.
- **Disconnecting** gives the approval back, and Salesforce forgets it. The app
  stays installed in their organization until they remove it there.

# Zendesk

A missed call or a voicemail from a customer makes a ticket in your customer's own
Zendesk, so that somebody has it to do:

```
Missed call from (310) 555-0100              Requester: Dana Reeves
  (internal note)
  Tue, Oct 20, 2:32 PM EDT.
  To (216) 555-0100, Main line.
  Rang 1001 Reception, 1002 Sales.
  Ref PS-12-1798489.114
```

It goes one way, and the person who rang is **not** written to: the note is
internal, and Zendesk sends no email about one.

A call becomes a ticket and not one of Zendesk's own "calls". Those need an app
that every customer uploads to their Zendesk and Zendesk's Talk Partner Edition,
which costs extra, and without a ticket nobody sees them.

## 1. Setting it up, once (you)

You register the portal at Zendesk as an *OAuth client*. There are two kinds:

- **A client of your own Zendesk** takes five minutes and works for that one
  Zendesk only. Begin with it, to try everything out.
- **A global client** works for every customer's. Zendesk makes yours global when
  you ask. That is what your customers need.

1. For customers, ask Zendesk for a sponsored developer account first
   (its address begins with `d3v-`), because a global client can only come from
   one. How is at
   <https://developer.zendesk.com/documentation/marketplace/building-a-marketplace-app/set-up-a-global-oauth-client/>.
2. There: **Admin Center → Apps and integrations → APIs → OAuth clients → Add
   OAuth client**. Fill in every field:

   | Field | What |
   |---|---|
   | Name, company, description, logo | What customers see when they approve it |
   | Identifier | Begins with `zdg-`, for example `zdg-yourcompany-phone`. It cannot be changed later |
   | Client kind | Confidential |
   | Redirect URLs | `https://YOUR-PORTAL/api/connectors/callback`, as the portal shows it in step 3 |

   Save it, and copy the secret at once: Zendesk shows it once.
3. In the portal, **Settings → System → Services customers can connect**: paste the
   identifier as the client ID, and the secret, and press **Save and switch on**.
4. Connect your own Zendesk, ring yourself, and look at the ticket.
5. In Zendesk's Marketplace portal choose **Global OAuth**, **Request new OAuth**.
   Ask for exactly these scopes: `users:read users:write tickets:read
   tickets:write`. Zendesk answers by email. Until it is granted your customers
   see an error at Zendesk when they connect, so tell them after that.

The portal has to know its own address (`PUBLIC_BASE_URL` in `server/.env`), and
it has to be an `https` one.

Zendesk's older way, API tokens, is not used: Zendesk gives no new ones and turns
the rest off on 30 April 2027.

**Switch off for everybody** works as for Slack.

## 2. Connecting it (your customer)

**Settings → Integrations → Connected services**, for the account's own
administrators. They type the name in front of `.zendesk.com` (or paste the
address of any page there), press **Connect Zendesk**, sign in there and approve.
Whoever does that has to be an agent or administrator in Zendesk, and the tickets
are made in their name.

- **What is written**: missed calls and voicemail at first. Calls that were
  answered or made and texts can be ticked too, but **each makes a ticket of its
  own**, which is a lot for most.
- **When nobody in Zendesk has the number**: write nothing (at first), make the
  ticket anyway in the name of whoever connected it, or make a customer of the
  number and the ticket for them.
- **Who is who**: a ticket is assigned to whoever answered or made the call, or to
  the one person whose line rang. That is the agent with the same email address,
  unless they choose somebody else. A missed call of a group is assigned to
  nobody. Light agents are not in the list, because Zendesk gives them no tickets.
- **Tags**: every ticket has `phone`, and one of `missed_call`, `voicemail`,
  `answered_call`, `outgoing_call` or `text_message`, for their own views and
  rules.
- The link to the recording, the words of texts and **Send a test** are as for
  HubSpot.

One Zendesk at a time. HubSpot or Zoho CRM can be connected beside it, each with
its own choice.

## 3. What is copied out, and what never is

As for HubSpot: both numbers, when, how long they talked, which lines rang, who
answered or made it, whether a voicemail was left and a reference; and for a
number nobody has, the caller's name as the telephone network sent it. **Never**
the recording, the voicemail, a transcript or a fax, **never 911, 933, 988 or
711** or a call that may be the dispatcher ringing back, and never a call between
colleagues.

Everybody who can see their tickets can read it. It is the customer's own record
under their own agreement with Zendesk ([cpni.md](cpni.md)), and cannot be deleted
from here. Zendesk also lets the portal read their customers and tickets. It asks
only for customers with the number of a call, for its own reference, and for the
list of agents.

## 4. When something is wrong

| What it says | What happened | What to do |
|---|---|---|
| Zendesk shows an error in place of the page to approve | The client is not global yet, or the redirect address or a scope is not on it | Steps 2 and 5 above. A global client can only be changed by Zendesk's support |
| **"Zendesk did not complete it"** back in the portal | The client secret is wrong, or whoever approved it is no agent there | The server's log says which |
| **Connect again** | Somebody took the approval away in Zendesk, or whoever gave it has left. Or, rarely, Zendesk sent new keys and they were lost on the way: it does not take the old ones a second time | Press **Connect again** within three days and what waited is written. The settings stay as they were |
| **Not answering** | Zendesk does not answer, or their Zendesk has another name now | See <https://status.zendesk.com>. For a new name: disconnect, and connect the new one |
| A call says *nobody in Zendesk has that number* | No customer has it, as first or further number | Add it there, or change what happens to unknown numbers |

- **Which numbers are found**: a US or Canadian number however it is written
  there, any other only in full. Zendesk takes some minutes before a customer who
  was just added can be found.
- **Several customers with one number**: the ticket is for the first, and the note
  names the others.
- **The keys** are kept as HubSpot's are. Zendesk's works two days, and the one that
  fetches the next works once and is forgotten after ninety days without use. So the
  portal uses it at least once a week, also for an account that nobody rings.
- **Where the portal connects to** is made from the name alone and is always
  `<name>.zendesk.com`. Nothing somebody types can send it anywhere else.
- **Disconnecting** gives the approval back, and Zendesk forgets it.

# Calendars

"In a meeting" beside somebody's name, in the Directory, in Chat and on the
browser phone, while their own calendar says they are busy. Google Calendar and
the Outlook calendar of Microsoft 365. It is part of [who is available](presence.md),
and only for an account that shows that.

**Not tried against Google or Microsoft themselves yet**: built from their own
pages (Google's *Freebusy: query* and its OAuth guide for web server apps;
Microsoft's *calendar: getSchedule* and its authorization code flow) and tried
against a stand-in on the test machine.

What has to hold, and does:

- **It changes what colleagues see, and nothing else.** A phone rings in a meeting
  as it rings out of one. Nothing of it reaches the switch, so 911, 988 and a
  dispatcher calling back are as they were. Do not disturb, and being on a call,
  show before it; *Away* after it.
- **Each person connects their own**, and nobody else can, see it, or take it
  away: not an administrator, not you.
- **Only when they are busy**, for the next 24 hours, as start and end. Not what a
  meeting is called, where, or who else is in it. Tentative, free, out-of-office and
  working-elsewhere entries are left out, and so is anything of a whole day or more.

## 1. Setting it up, once (you)

**Settings → System → Services customers can connect**, as for the others. Each is
off until you save it.

**Google Calendar.** In Google Cloud, in a project with the Google Calendar API
switched on, make an OAuth client of type *Web application*, with the portal's
redirect address (`https://YOUR-PORTAL/api/connectors/callback`) as an authorized
redirect URI. Its consent screen asks for one scope:
`https://www.googleapis.com/auth/calendar.freebusy`. That scope cannot read what a
meeting is called. Paste the client ID and secret.

An app of type *External* that Google has not checked warns everybody who connects
it, stops at **100 people** for good, and while it is in *Testing* lets go of each
of them every **seven days** (they see **Connect again**). Ask Google to verify it
before you offer it widely: that takes weeks. Meanwhile an account on Google
Workspace can use its own app (step 2).

**Outlook calendar (Microsoft 365).** The registration in Microsoft Entra that Teams
uses will do, or a new one for accounts in any organizational directory, with the
same redirect URI under *Web*. Under *API permissions* add the Microsoft Graph
**delegated** permissions `Calendars.ReadBasic`, `User.Read` and `offline_access`.
`User.Read` is there because Microsoft's free and busy has to be asked for the
person's own address, and nothing smaller reads it. Paste the Application (client)
ID and a client secret. Work and school accounts only: Microsoft does not give free
and busy for a personal one.

## 2. An account's own Google app (your customer)

**Settings → Integrations → Your own Google app for calendars**, for the account's
own administrators. In their Google Workspace they make a project whose consent
screen is *Internal*, with the same API, scope and redirect URI, and paste the
client ID and secret here. Their people then connect Google Calendar with it,
instead of yours, without Google's warning or its limits. Switching it off, or
changing it, means each of them connects again.

## 3. Connecting one's own (each person)

**Settings → You → Your calendar**, or **Password and sign-in** on the page of
somebody who only has a phone. **Connect Google Calendar** or **Connect Outlook
calendar**, sign in there and allow it, and they are back where they began. It
is read at once, then every ten minutes. **Disconnect** forgets it here and, for
Google, gives the key back there too. Microsoft has no way to give one back: they
remove the app under their Microsoft account's apps if they want.

## 4. What is kept

| | |
|---|---|
| The keys | One encrypted value per calendar. Never shown, never logged |
| When they are busy | Start and end of each, for the next 24 hours, replaced whole at each look and gone once it ends. Not the name, the place, the people or the calendar's own words |
| That it is connected | Until they disconnect it, their login is deleted, or their account is deleted or purged. Each of those gives Google's key back as well: Google is asked once, and if it does not answer within eight seconds the key is forgotten here all the same and nothing waits for it |

A calendar that does not answer keeps what it said last, which runs out by itself.
One whose key was taken away there shows nothing and says **Connect again** on the
person's own page. Somebody whose login is switched off shows nothing, and keeps it
for when they are back. An account that stops showing who is available reads nothing.
Only the leading server reads, every ten minutes.

## 5. When something is wrong

| What it says | What happened | What to do |
|---|---|---|
| **Connect again** | The person took it away there, Google let go of it (an app still in *Testing* does after seven days), or the account changed its own app | Press **Connect again** |
| *"Google did not complete it"* | Usually the client secret, or the scope was not ticked on Google's page | The server's log says what Google answered |
| Microsoft says an administrator has to approve it | Their organization does not let people allow apps themselves | An administrator there allows it, once, in Microsoft Entra |
| Not shown at all | Nothing is busy now, the entry is tentative or a whole day, or the account does not show who is available | |

# Who is calling

A small notice in the corner of the open portal while a phone on your line rings:
the number, the name, and through which ring group or queue it came. It works
without HubSpot, Zoho CRM or Zendesk. With one of them connected it also shows the
contact who has that number, with a link that opens them there; with more than one,
from each.

**Each person switches it on for themselves**, and it is off until they do:
**Settings → You → Who is calling**. Somebody who only has a phone and a web page
of their own finds it under **Password and sign-in**. Without a line there is
nothing to switch on.

- **A notice, nothing more.** You answer on your phone. Closing the notice leaves
  the call ringing, and the call rings the same whether anybody has this on or not.
- **Only calls that ring your own line**, a call to your ring group or queue among
  them. An administrator is not shown a colleague's. It shows in every browser you
  are signed in to, so mind a screen that others can see.
- **The name** is the one in the account's Directory, or else what the telephone
  network sent. The contact comes a moment after the number, usually within
  a second. After two and a half seconds the portal stops waiting. More than one
  contact with the same number are all listed, up to five.
- **Nothing of 911, 933, 988 or 711.** For an hour after somebody on the account
  called 911, nothing is shown or looked up for a call that may be the dispatcher
  ringing back, and nothing at all to somebody who is on the phone. While the
  browser phone is on a 911 call, or 911 may ring it back, there is no notice, and
  none on the page with the dial pad.
- **Hidden numbers, colleagues and your own numbers** are never looked up
  there, nor is anything for an account that holds health information. A number is
  asked for only when somebody with the notice on has the portal open. What was
  found is remembered for ten minutes, in the server's memory only.
- **Everybody with the notice on sees the contact's name and company** for
  calls that ring them, whether or not they have a login at the service. The
  link asks them to sign in there.

| What you see | Why |
|---|---|
| No notice at all | It is switched off for that person, the phone that rings is on somebody else's line, or the live connection cannot be had ([live-connection.md](live-connection.md)) |
| The number and no contact | Nobody in the connected service has it, the service was too slow, or its limit is used up |
| A notice that is still there after you answered | It is asked about again every five seconds and goes then |

On the server there is nothing to set up. It hears of a ringing call from the same
place as the app's missed-call notices, after the switch has gone on with the call,
and sends the switch nothing.
