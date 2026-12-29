# Team chat

The people on an account can write to each other in the portal: one to one, in
groups, and in channels. It is **off for every account**, and an update changes
that for nobody.

> **It cannot reach 911.** A message is read when somebody looks. In an
> emergency, call 911 from a phone. The page says so under the place to type,
> at all times.

## Turning it on

Two switches, and both start off.

1. **The platform** makes it available to an account. Until then the account is
   not offered it and nothing in the account mentions it. **Edit** beside the
   account on the Accounts page, at the end of the form; or, with the account
   open, **Settings → Calls → Team chat**.
2. **An administrator of that account** turns it on: **Chat** in their menu, which
   appears for them when it is available, or **Settings → Calls → Team chat**.
   Everybody else sees **Chat** the next time they open the portal or load the
   page again.

Turning either off closes it at once for everybody on the account. What was
written is kept, and is there again when it is turned back on.

The administrator also sets how long a message can be changed after it is sent
(a day to begin with, 0 for never), whether people may delete their own, and
whether anybody may start a channel or only administrators.

It adds nothing to a bill.

## Who can use it

Everybody on the account who can sign in to the portal: administrators, and
people who have been given a web page of their own
([personal-web-page.md](personal-web-page.md)). Somebody who has the phone app
and nothing else is listed as "Uses the phone app only" and cannot be written
to, because the app has no chat and they would not see it.

## Using it

- **New message** with one person begins a conversation between two, with several a
  group. **New channel** makes a channel, and **Open channels to join** lists the
  ones anybody may join.
- Enter sends, and Shift and Enter begins a new line. On a phone or tablet Enter
  begins a line and **Send** sends.
- `@` offers the people in the conversation. Whoever is named is told, in a channel
  as well. `@everyone` tells all of them.
- The three dots on a message: react, reply, copy it or a link to it, and change or
  delete one's own. They show when the mouse or the Tab key is on the message, and
  always on a touch screen.
- A message that could not be sent stays where it is with **Try again** beside it.
  Pressing that never sends it twice. What is typed and not sent yet is kept
  while the page is open, and gone when the page is closed or the person signs out.
- **Details** in a conversation: who is in it, what to be told of, leaving it, and
  for whoever runs it the name, the topic and the people.
- A number in a message can be pressed to call it, as everywhere in the portal; 911
  never can.

**Being told.** The menu and the browser tab carry the number of unread messages. A
new message between two people or in a group, and in a channel one that names you,
is announced in the corner of whatever page is open, except on the browser phone's
page and during a call there. **Notify me on this computer** adds a notice from the
computer while the portal is behind another window. It says who wrote, and what they
wrote only if *Show message text* is ticked as well. **All of it works only while the
portal is open in a tab.** Nothing is sent to a phone or by email, so chat is not the
place for something somebody must see at once.

## Conversations

| | Who is in it | What somebody added later sees |
|---|---|---|
| **Between two** | those two, always | nobody can be added |
| **Group** | whoever it was started with, and whoever is added | what is written from then on |
| **Private channel** | whoever is added | all of it |
| **Open channel** | anybody on the account who joins | all of it |

Whoever starts a group or a channel runs it: adds and removes people, changes
its name and topic, and deletes messages in it. So does an administrator of the
account **who is in it**. If everybody who ran it has left, it is whoever has
been there longest.

A channel can be archived. It can then be read and not written to, until it is
opened again.

## Who can read what

**The people in a conversation, and nobody else.**

- An administrator of the account does not read a conversation they are not in,
  and is not told that it exists. A private channel is not hinted at either.
- A reseller, and the platform's own staff of every kind, a full administrator
  included, are refused: *"Chat belongs to the people in this account. Support
  cannot open it."* They see whether it is on, how it is set, and how many bytes
  are kept.
- The phone apps' sign-ins and API keys are refused.
- No word of a message is in the activity log, the server's log, a webhook, a
  Slack notice, an email or an error. The activity log says that chat was
  turned on or off or set differently, that a channel was made, changed or
  archived, who was put in one or taken out, and that a message was deleted: by
  number, without a name or a word. Starting a conversation between two people
  or a group is not in it at all, since that would say who talks to whom.

What was written is encrypted in the database with the portal's own key
([encryption.md](encryption.md)). **It is not end-to-end encryption.** The server
can open it, and somebody who holds both the server and its key could. Not
encrypted: who wrote, when and in which conversation, and the **name and topic of
a channel**. The page says that where a channel is made.

## How long it is kept

Until somebody deletes it, or the account is closed and its records are removed.
There is no automatic deletion, no legal hold and no export yet. If you have
been told to keep an account's messages for a legal matter, turn off *People may
delete their own messages*, set the time for changing one to 0, and tell whoever
runs the channels not to delete. Do not make chat available to an account that
must delete messages after a set time.

A deleted message is emptied where it is kept, and leaves "This message was
deleted" in its place. Backups made before that still hold it, encrypted, until
they age out.

When a login is deleted, that person's messages stay for those they wrote to,
with their name.

## Limits

8,000 characters to a message; 500 people in a conversation; 200 channels on an
account; 30 messages in ten seconds from one person; 20 people called by name in
one message; `@everyone` in a channel of more than 50 only by whoever runs it.

## How it is built

- Off is off: with it off a portal page asks once whether it is on
  (`/api/chat/me`), and there is no timer, no connection and nothing on the page.
  Nothing about it is written to the switch configuration, and a message does
  not make the portal set the switch up again.
- `chat_conversations`, `chat_members`, `chat_messages`, `chat_mentions`,
  `chat_reactions`, and `chat_events`, which says by number what happened and is
  kept a week. New columns: `tenants.chat_allowed` (0), `chat_enabled` (0),
  `chat_edit_minutes` (1440), `chat_user_delete` (1), `chat_who_creates`
  (`everyone`).
- An open page is told of something over the live connection
  ([live-connection.md](live-connection.md)), by number only, and asks for the
  message itself. A page that was away asks `/api/chat/sync` what it missed.
  Every page asks that once a minute in any case, and every 15 seconds where there
  is no live connection, so chat works without one, more slowly.
- What people wrote is on the page and nowhere else in the browser: not in its
  storage, and gone when somebody else signs in on the same computer.
- With more than one server, each looks in `chat_events` once a second while it
  has a page open, and tells its own pages. On a single server nothing looks.
- Code: `server/src/services/chat.js` (the rules), `server/src/routes/chat.js`,
  `web/src/pages/Chat.tsx`, `web/src/components/chat/`, `web/src/lib/chat.ts`.
  Every route that answers with somebody's words goes through
  `conversationFor()` or `messageFor()`, which begin with being in the
  conversation. A new one must too.

```
GET    /api/chat/me                                  whether it is on, limits, how much is unread
GET    /api/chat/people                              everybody on the account, and who can be written to
GET    /api/chat/sync?after=                         what happened since; reset: begin again
GET    /api/chat/channels                            open channels
GET    /api/chat/conversations
POST   /api/chat/conversations                       { kind: dm|group|channel, user_ids, name?, topic?, is_private? }
GET    /api/chat/conversations/:id
PATCH  /api/chat/conversations/:id                   { name?, topic?, archived? }        (whoever runs it)
PATCH  /api/chat/conversations/:id/me                { notify?: all|mentions|none, hidden? }
POST   /api/chat/conversations/:id/(join|leave)
GET    /api/chat/conversations/:id/members
POST   /api/chat/conversations/:id/members           { user_ids }                        (whoever runs it)
DELETE /api/chat/conversations/:id/members/:userId                                       (whoever runs it)
GET    /api/chat/conversations/:id/messages          ?before= | ?after= | ?around=, ?limit= up to 100
POST   /api/chat/conversations/:id/messages          { text, client_key?, reply_to?, mentions?, everyone? }
POST   /api/chat/conversations/:id/read              { message_id }
POST   /api/chat/conversations/:id/typing
GET    /api/chat/messages/:id
PATCH  /api/chat/messages/:id                        { text, mentions?, everyone? }
DELETE /api/chat/messages/:id
PUT    /api/chat/messages/:id/reactions/:reaction    thumbs_up heart laugh tada eyes check thanks sad
DELETE /api/chat/messages/:id/reactions/:reaction
GET    /api/chat/settings
PUT    /api/chat/settings                            { enabled?, edit_minutes?, user_delete?, who_creates? }  (account administrator)
PUT    /api/chat/platform                            { allowed }                         (platform)
```

`client_key` is the page's own name for a message: the same one sent again
answers with the message there is, so a lost answer never makes two.

`server/test/chat-access.test.js` tries every route as an administrator who is
not in the conversation, a reseller, a member of staff with the same number as a
customer, and another account. `chat-privacy.test.js` looks for a random phrase
in every file the portal keeps and everything it prints.
