# Connected services: Slack

A customer can have a Slack channel told when somebody rang and nobody was
there, left a voicemail, sent a text or sent a fax:

```
Missed call from Dana Reeves, (310) 555-0100
To (216) 555-0100, Main line. Rang 1001 Reception, 1002 Sales
Tue, Oct 20, 2:32 PM EDT
Open in the portal
```

It goes one way. Nothing can be done from Slack, and nothing of Slack is read.

**Nobody sees any of this until you set it up.** Without it no customer page
mentions Slack, and nothing has to be set on the server.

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
