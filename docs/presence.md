# Who is available

A sign beside each colleague's name: whether they are available, away, on a call, or
do not want to be disturbed. It is seen before you call somebody or write to them.

> **It never changes a call.** Nothing here is written to the phone system. A phone
> rings, or does not, exactly as it did, and 911 above all: somebody on do not disturb
> can call 911 and 988, and a dispatcher who calls back reaches them as before.

## Turning it on

It comes on with [team chat](team-chat.md) and goes off with it. An administrator of
the account can have it otherwise: **Settings → Calls → Who is available**. Once
pressed, that switch stays as it was left, whatever happens to chat, so an account can
have it without chat, or chat without it.

An account that has neither sees nothing of it. It adds nothing to a bill.

## What it shows

| | |
|---|---|
| **Available** | has the portal open and is using it. A browser with the [calling extension](browser-extension.md) connected is not the portal open: it is connected all day, whoever is at the desk |
| **Away** | has it open and touched nothing for ten minutes, or chose *Away* |
| **On a call** | on the telephone, on any phone of theirs |
| **In a meeting** | their own calendar says they are busy now, where they connected one ([calendars](integrations.md#calendars)). Only that: not what the meeting is |
| **Do not disturb** | chose it here, or every line of theirs is on do not disturb |
| **Phone on** | no page open, but a phone of theirs is connected |
| **Offline** | neither. For somebody who had a page open in the last week, about when, to the hour |

It is beside the names in the Directory and on the Users page, in Chat, and on the
browser phone, where typing a colleague's extension to call or to transfer to says who
it is and how they are. A change shows within a second or two; where the page has no
[live connection](live-connection.md), within a minute.

## What you show yourself

Press your own sign, at the top of every page:

- **As it is**, **Away** or **Do not disturb**. *Away* still says when you are on a call.
- **A few words**, up to 80 characters: "At lunch, back at 1". Everybody on the account reads them.
- **Until** a time, after which it is as it is again.

**Do not disturb here is about chat.** Team chat makes no sound and shows no notice,
on the computer or on the phone app; the messages are there afterwards. Your phone still
rings. Whether it does is a setting of the line, on **My phone** or by a code on the
phone, and that one has always been there. A line on do not disturb shows
here as well.

## Who sees it

The people on the account who can open the portal. Not the platform's staff, not a
reseller, not a phone app and not an API key; no webhook and no connected service
is told.

- **A call is "On a call" and no more**: not with whom, in which direction or since
  when. A call to 911 looks like any other, so nobody learns from this page that a
  colleague called 911. The notice an account sets up for its own 911 calls (**Emergency**)
  is separate, and goes to whom it says.
- **There is no history.** Who was available when is written nowhere and cannot be asked
  for, by an administrator either. What somebody chose to show is kept until its time is over
  or they change it, and is not in the activity log. That an administrator turned the
  whole thing on or off is.
- It is not a time clock. "Away" says that nothing was pressed on a web page, which is
  true of somebody at work with a customer.

## When it is not right

- **Nobody is ever on a call.** The portal has no connection to the phone system at the
  moment, and the Directory says so. Calls go on without it.
- **Right after the portal is started again** everybody comes back within some
  seconds, as their pages find it.
- A call that is ringing is not "On a call"; one that was answered is.

## How it is built

- `server/src/services/presence.js` works it out from what the portal knows already: who
  is on a call (`call-watch.js`, which counts a hot desk phone as whoever is signed in to
  it), which phones are connected, which pages of the portal have a live connection (not
  the calling extension's, `lib/live-stream.js`), and `extensions.dnd`. All of it is in memory. One table, `presence_status`,
  has what a person chose, one row for each at most, and its row goes when its time is over.
- `tenants.presence_enabled`: 1, 0, or NULL while nobody has said, which follows team chat.
- An open page tells the server at most every 45 seconds that a key or the mouse was
  used, and only then (`POST /api/presence/active`). That does not put off the automatic sign-out by itself.
- The page is sent the whole account once and then, over the live connection, whoever changed.
- With more than one server ([multi-node.md](multi-node.md)), each knows the pages open on itself.

```
GET  /api/presence            enabled, me, calls_known, people: user_id, state, says, text, until, last_active
PUT  /api/presence/me         { manual: ''|away|dnd, text, until }
POST /api/presence/active     somebody is at the page
GET  /api/presence/settings   { enabled, chosen }: chosen when an administrator has said
PUT  /api/presence/settings   { enabled }        (account administrator)
```

`server/test/presence.test.js` asks as each kind of person, with another account and a
member of staff who has the same number as a customer. `presence-switch.test.js` has a
real switch say who is on a call, calls 911 and 988 from a person on do not disturb, has the
dispatcher call back, and compares the files the switch reads.
