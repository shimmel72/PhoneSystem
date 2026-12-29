# Connected services: Slack and HubSpot

Two services a customer can connect to their account:

- **[Slack](#slack)**: a channel is told when somebody rang and nobody was
  there, left a voicemail, sent a text or sent a fax.
- **[HubSpot](#hubspot)**: each call is written down there, beside the contact
  it was with.
- **[Who is calling](#who-is-calling)**: a notice on the open portal while a phone
  rings, with the HubSpot contact if there is one. This one needs no setting up.

**Nobody sees Slack or HubSpot until you set it up**, each on its own. Without it no
customer page mentions the service, and nothing has to be set on the server.

The keys of both are kept encrypted, never shown again and never logged.
Neither is there for an account that holds health information, a self-service
sign-up nobody has checked, or an account that is suspended or closed.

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
  and brings them back. For a private channel, they pick it there as well.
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
  first.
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
  dispatcher. Such a number is not looked up in HubSpot either.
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

# Who is calling

A small notice in the corner of the open portal while a phone on your line rings:
the number, the name, and through which ring group or queue it came. It works
without HubSpot. With HubSpot connected it also shows the contact who has that
number, with a link that opens them there.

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
  network sent. The HubSpot contact comes a moment after the number, usually within
  a second. After two and a half seconds the portal stops waiting. More than one
  contact with the same number are all listed, up to five.
- **Nothing of 911, 933, 988 or 711.** For an hour after somebody on the account
  called 911, nothing is shown or looked up for a call that may be the dispatcher
  ringing back, and nothing at all to somebody who is on the phone. While the
  browser phone is on a 911 call, or 911 may ring it back, there is no notice, and
  none on the page with the dial pad.
- **Hidden numbers, colleagues and your own numbers** are never looked up in
  HubSpot, nor is anything for an account that holds health information. A number is
  asked for only when somebody with the notice on has the portal open. What was
  found is remembered for ten minutes, in the server's memory only.
- **Everybody with the notice on sees the HubSpot contact's name and company** for
  calls that ring them, whether or not they have a login at HubSpot. The link asks
  them to sign in there.

| What you see | Why |
|---|---|
| No notice at all | It is switched off for that person, the phone that rings is on somebody else's line, or the live connection cannot be had ([live-connection.md](live-connection.md)) |
| The number and no contact | Nobody in HubSpot has it as phone or mobile phone, HubSpot was too slow, or its daily limit is used up |
| A notice that is still there after you answered | It is asked about again every five seconds and goes then |

On the server there is nothing to set up. It hears of a ringing call from the same
place as the app's missed-call notices, after the switch has gone on with the call,
and sends the switch nothing.
