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
(a day to begin with, 0 for never), whether people may delete their own, whether
anybody may start a channel or only administrators, whether people may send
files, whether the phone app says that there is a message, and [how long messages are kept](#how-long-it-is-kept).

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
- The paper clip adds files, as does dropping them on the conversation or pasting a
  picture. **Send** can be pressed when they have arrived.
- **Details** in a conversation: the files in it, who is in it, what to be told of, leaving it, and
  for whoever runs it the name, the topic and the people.
- A number in a message can be pressed to call it, as everywhere in the portal; 911
  never can.

**Being told.** The menu and the browser tab carry the number of unread messages. A
new message between two people or in a group, and in a channel one that names you,
is announced in the corner of whatever page is open, except on the browser phone's
page and during a call there. **Notify me on this computer** adds a notice from the
computer while the portal is behind another window. It says who wrote, and what they
wrote only if *Show message text* is ticked as well. **On a computer all of it works
only while the portal is open in a tab.**

**On the phone app.** Somebody who is not at the portal is told on their phone, if the
account has push set up and the app is recent enough to know of chat: "Ann Ames, New
message", or "#dispatch, Ann Ames mentioned you". **Never a word of the message**, since it goes through Apple
or Google and lies on a table. It comes a few seconds later and only if the
message was not read by then; once a minute at most for a conversation until it is read;
of a channel only when they were called by name; not from a conversation they
muted, and not while they are on do not disturb, [here](presence.md) or on every line of theirs. The app
itself has no chat: the message is read in the portal. An administrator turns
these off for the account with **The phone app says when there is a message**. An iPhone app that registered only for
calls is not told, because Apple allows nothing else on that registration.

Nothing is sent by email, and a notice can be late or not arrive, so chat is not the
place for something somebody must see at once.

**Who is about.** With chat comes a sign beside each name that says whether somebody
is available, away or on a call: [presence.md](presence.md).

## Files

A message can carry ten files of up to 25 MB each, with or without words. A JPEG,
PNG, GIF or WebP picture is shown in the conversation; everything else is a name
and a size, and pressing it saves it.

**Files are not checked for viruses.** There is no scanner on the server, and the
page says so. Programs are refused, by their name (`.exe`, `.msi`, `.bat`, `.ps1`,
`.lnk`, `.dmg`, `.apk` and the like) and by their first bytes. That stops an
ordinary mistake. A document with a macro in it, or a program inside a zip file,
is not stopped: the computer it is opened on needs its own protection.

Nothing in a file can run in the portal. Which picture something is comes from its
own bytes, not from its name; a web page or an SVG drawing is never shown, only
saved; and there is no address that opens a file without being signed in and in
the conversation.

Files are encrypted on the disk while they arrive and afterwards, on every account,
whatever `MEDIA_ENCRYPTION` says. Their names are encrypted too. Deleting a message
deletes its files from the disk at once. One that was uploaded and never sent is
deleted a day later.

**They cannot fill the server.**

| | |
|---|---|
| A file | 25 MB |
| A person | 500 MB in a day of what arrived, a file stopped part of the way included, and 20 files waiting to be sent |
| A person | 500 MB in a day, and 20 files waiting to be sent |
| An account | 5 GB. The platform changes it where it makes chat available: **Room for files** |
| The server | none are taken once the disk has less free than the line where the watchdog begins to warn (15 percent of it, at least 1 GB, at most 100 GB), or than `CHAT_MIN_FREE_MB` in `server/.env` |

Whoever runs into one is told which. Messages without a file go on working.

They are kept in a `chat` folder beside the database, or in `CHAT_MEDIA_DIR`. **The
nightly backup of the database does not have them**: they are copied with the
recordings, which needs `BACKUP_MEDIA_DIR`
([backup-restore.md](backup-restore.md)).

## Looking for something

Type in the box above the list. It finds conversations by name as you type;
**Search messages for ...**, or Enter, looks in what was written and in the names of
files, in the conversations you are in and nowhere else. Every word has to be there,
in any order; capitals and accents do not matter. Pressing a message goes to it.

What was written is encrypted, so the server opens the messages one after another,
newest first, for about a second. Then it shows what it found and how far back it
got, and **Keep looking** goes on from there. What was looked for is not recorded.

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

**The people in a conversation**, and an administrator of the account who asks for a
[copy](#copies), which leaves a record.

- Otherwise an administrator of the account does not read a conversation they are not in,
  and is not told that it exists. A private channel is not hinted at either, in the
  activity log neither.
- **Except by signing in as somebody.** Whoever may set a new password for a login (an
  administrator of the account, its reseller, the platform) or take its authenticator
  off could sign in as that person and read what they can. The person is told by email
  that their password was changed, they cannot sign in with their own any more, and the
  change is in the activity log.
  **Single sign-on is another way in.** Whoever can set it up for the account (its
  administrators, its reseller, the platform) can point it at an identity provider they
  run and sign in through it as anybody on the account who has no authenticator, or as
  anybody whose second step the account leaves to Microsoft or Google. No password
  changes and their own password goes on working. So when anybody sets it up, changes
  it or switches it off, **every other administrator of the account is emailed at
  once**: who it was, in which role, when, the host of the identity provider, whether
  the second step is left to it, and how to switch it off; the activity log says that
  they were. Every change is in the activity log with that host
  ([sso.md](sso.md#who-is-told)). The person signed in as is not told.
  Nothing in chat stops either.
- **Or by making an administrator's login.** A reseller and the platform can add a
  login to the account as its administrator, with a password they choose, or make an
  existing login one; from there they can set up single sign-on and ask for a
  [copy](#copies) like any administrator. So whenever a login becomes an administrator
  of the account (made as one, made one, or switched back on), whoever did it, every
  other administrator is emailed at once who it was and whose login it is; and each
  copy is emailed to the other administrators too.
- A reseller, and the platform's own staff of every kind, a full administrator
  included, are refused: *"Chat belongs to the people in this account. Support
  cannot open it."* They see whether it is on, how it is set, and how many bytes
  of messages and files are kept.
- The phone apps' sign-ins and API keys are refused.
- No word of a message is in the activity log, the server's log, a webhook, a
  Slack notice, an email or an error. The activity log says that chat was
  turned on or off or set differently, and of an **open** channel that it was made,
  changed or archived, who was put in it or taken out, and that a message in it was
  deleted: by number, without a name or a word. Nothing that happens in a conversation
  between two people, a group or a private channel is in it at all, since that would
  say who talks to whom and that the private channel exists. The reasons
  given for holds and copies are in it, as they were typed.

What was written is encrypted in the database with the portal's own key
([encryption.md](encryption.md)). **It is not end-to-end encryption.** The server
can open it, files included, and somebody who holds both the server and its key could. Not
encrypted: who wrote, when and in which conversation, how large a file is and
which kind of picture, and the **names and topics of groups and channels**. The page says that where a group or a channel is named.

## How long it is kept

**Until somebody deletes it**, unless an administrator of the account chooses a time:
**Settings → Calls → Team chat → Messages and files are kept**, from 30 days to
7 years (the API takes any number of days from 7). Older messages are then deleted for
good, for everybody, with their files, every hour. The conversations stay, and who is in them.
**Details** in every conversation says how long.

Nothing is deleted by accident of a click or a clock:

- Choosing fewer days first says how many messages and files would go, and asks.
- It begins a day after it was chosen. Until then a longer time can be chosen and
  nothing is lost.
- It waits until the server's clock has run for a day without a jump, and after the
  portal was off for three days or more. A message goes only if those written before
  it are as old, whatever date one of them has.
- It stops at a legal hold.

What went is in the activity log as numbers: `chat.expired`.

A message somebody deletes is emptied where it is kept, its files with it, and leaves
"This message was deleted" in its place. **Backups** made before still hold it,
encrypted, until they age out, and so they do what went by age.

When a login is deleted, that person's messages stay for those they wrote to,
with their name. When the account itself is deleted, all of it goes, files and copies too.

**Going back to an older version** of the portal for a while is safe for chat: what
was written, the files and who was in what are there again afterwards. While it is
back, **do not purge an account and do not change the encryption key.** The older
version does not know of chat: a purged account's files would stay in the `chat`
folder for good (under the number of the account, encrypted; delete that folder by
hand), and a key changed then would leave them unreadable.

## Legal holds

**Settings → Calls → Team chat → Legal holds → Place a hold**, by an administrator of
the account, with a reason. It covers everything on the account, one conversation, or
one person: what they wrote, and what was written where they could read it at the time.
A person can be held after their login is deleted. An administrator is offered the
open channels and the conversations they are in; for one they are not in, hold
somebody in it.

While it is there, what it covers

- is not deleted by age, nor by *Erase what one person wrote*;
- can still be changed and deleted by the people in it, who are not told. **What it
  said before is kept**, and so are its files. Nobody in the conversation is given
  them; they are in a copy (below).

It keeps from the moment it is placed. What was deleted before cannot be brought back.
Released, it goes on for a day, and then what was only there for it is deleted.

An account with a hold, or with a call recording on hold, **cannot be deleted or
purged**: the refusal says so.

The platform can place one too, with the account open: for an order it was served
itself, or for an account that is cancelled. The administrators of the account see that
their phone company placed it, not why, and cannot release it, as the platform cannot release
theirs. **If you were told not to tell the customer, do not place it here before you
have asked your lawyer** ([legal-requests.md](legal-requests.md)).

## Copies

**Settings → Calls → Team chat → Copies → Make a copy**: for a court, an audit, or
somebody who asks for what is kept about them. **This is the way an administrator
gets to read conversations they are not in** (signing in as somebody else is the other, [above](#who-can-read-what)), so

- it needs their password and a reason;
- every administrator of the account sees who asked, when, why and for what, and so does the activity log
  (`chat.exported`, `chat.export_downloaded`);
- every other administrator is **emailed at once** who asked and what it covers (everything, some
  people or some conversations), not why, whose or a word of it: that is on the Copies list;
- only whoever asked can download it, for a week. Then it is deleted;
- everybody in a conversation can read under **Details** that such copies can be made.

A reseller and the platform cannot make one in their own name. They can make an administrator's
login on the account and make one with that, as anybody who has an administrator's login can; the
other administrators are emailed when that login is made and again when the copy is asked for
([above](#who-can-read-what)).

It has what some people wrote or could read, some conversations, or everything,
between two days if wanted. It is made in the background, one at a time on an
account, as zip files of about 25 MB each: a spreadsheet of messages for each
conversation, the files sent in it, who was in it and when, what messages said before where
a hold kept that, a README with who asked and why, and the SHA-256 of every file. It
needs twice its size free on the disk while it is made.

**Download account data** on the Data protection page has none of this. It says how
many messages and files there are.

## Erasing what one person wrote

**Settings → Calls → Team chat → Erase what one person wrote**, by an administrator of
the account or by the platform, with their password and the person's name typed. It works
for somebody whose login is gone. Their messages are emptied, their files deleted, and
their name, their reactions, and lines such as "Ann added Pat" are taken away, under
every name they have had here (a login renamed after a marriage, say). Which conversations
they were in and when is kept, without the name.

It leaves what others wrote, also where it says the name; whatever a legal hold covers,
and says how many those are; copies made before, until their week is over (press
**Delete** beside one); and backups, until they age out. After restoring an old backup,
do it again.

## Limits

8,000 characters to a message; 500 people in a conversation; 200 channels on an
account; 30 messages in ten seconds from one person; 20 people called by name in
one message; `@everyone` in a channel of more than 50 only by whoever runs it.

What a page asks about chat and who is available is counted **per person**
(`API_RATE_LIMIT` a minute each, 1,200 unless set), not against the address the
request comes from. An office behind one address with a busy channel therefore
cannot use up what the same address needs to sign in, connect the browser phone or
reach the phone app.

**A channel with hundreds of people in it is heavy.** Every open page of everybody
in it asks after each message: about two requests a page that is looking at it, one
for the others. Three hundred people in one channel writing a message a second slow
the whole portal down, though not calls. Ten conversations of thirty are no burden.

## How it is built

- Off is off: with it off a portal page asks once whether it is on
  (`/api/chat/me`), and there is no timer, no connection and nothing on the page.
  Nothing about it is written to the switch configuration, and a message does
  not make the portal set the switch up again.
- `chat_conversations`, `chat_members`, `chat_messages`, `chat_mentions`,
  `chat_reactions`, `chat_files`, and `chat_events`, which says by number what happened and is
  kept a week. For what is kept: `chat_holds`, `chat_versions`, `chat_exports`, and `chat_periods`,
  who was in what and until when, which triggers in the database write. New columns: `tenants.chat_allowed` (0), `chat_enabled` (0),
  `chat_edit_minutes` (1440), `chat_user_delete` (1), `chat_who_creates`
  (`everyone`), `chat_send_files` (1), `chat_storage_mb` (5120), `chat_phone_notices` (1), `chat_retention_days`
  (0: for ever), `chat_retention_set_at`.
- An open page is told of something over the live connection
  ([live-connection.md](live-connection.md)), by number only, and asks for the
  message itself. A page that was away asks `/api/chat/sync` what it missed.
  Every page asks that once a minute in any case, and every 15 seconds where there
  is no live connection, so chat works without one, more slowly.
- What people wrote is on the page and nowhere else in the browser: not in its
  storage, and gone when somebody else signs in on the same computer.
- A file is sent in parts of 900 KB, so a web server in front that takes no more than
  1 MB is no obstacle, and a part that got lost is sent again by itself. It is handed
  out as `attachment`, under a policy that allows it nothing.
- With more than one server, each looks in `chat_events` once a second while it
  has a page open, and tells its own pages. On a single server nothing looks. The
  folder of files has to be shared like the recordings.
- A notice to a phone waits five seconds in the memory of the server the message came to.
  One that is stopped in that time sends none; the message is not affected.
- Code: `server/src/services/chat.js` (the rules), `chat-push.js` (the phone app), `chat-files.js`, `chat-search.js`,
  `chat-retention.js` (what may be deleted, and what a hold keeps), `chat-records.js`, `chat-export.js`, `server/src/routes/chat.js`,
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
GET    /api/chat/conversations/:id                   with unread_total, the count over all of them
PATCH  /api/chat/conversations/:id                   { name?, topic?, archived? }        (whoever runs it)
PATCH  /api/chat/conversations/:id/me                { notify?: all|mentions|none, hidden? }
POST   /api/chat/conversations/:id/(join|leave)
GET    /api/chat/conversations/:id/members
POST   /api/chat/conversations/:id/members           { user_ids }                        (whoever runs it)
DELETE /api/chat/conversations/:id/members/:userId                                       (whoever runs it)
GET    /api/chat/conversations/:id/messages          ?before= | ?after= | ?around=, ?limit= up to 100
POST   /api/chat/conversations/:id/messages          { text, client_key?, reply_to?, mentions?, everyone?, file_ids? }
POST   /api/chat/conversations/:id/read              { message_id }: last_read_id, unread_total, conversation
POST   /api/chat/conversations/:id/typing
GET    /api/chat/messages/:id
PATCH  /api/chat/messages/:id                        { text, mentions?, everyone? }
DELETE /api/chat/messages/:id
PUT    /api/chat/messages/:id/reactions/:reaction    thumbs_up heart laugh tada eyes check thanks sad
DELETE /api/chat/messages/:id/reactions/:reaction
GET    /api/chat/conversations/:id/files             ?before=
POST   /api/chat/conversations/:id/files             { name, bytes }: answers id, parts, part_bytes
PUT    /api/chat/files/:id/parts/:n                  the bytes, as application/octet-stream
POST   /api/chat/files/:id/done                      all of it is there
GET    /api/chat/files/:id                           the file
DELETE /api/chat/files/:id                           one's own, not sent yet
POST   /api/chat/search                              { q, conversation_id?, before? }: results, next, searched_back_to
GET    /api/chat/settings
PUT    /api/chat/settings                            { enabled?, edit_minutes?, user_delete?, who_creates?, files?, phone_notices?, retention_days?, delete_older? }
                                                     (account administrator; 409 with how much would go, without delete_older)
PUT    /api/chat/platform                            { allowed?, storage_mb? }           (platform)
GET    /api/chat/records                             holds, people, conversations, copies (account administrator, platform)
POST   /api/chat/holds                               { scope: account|person|conversation, ref_id?, reason }
POST   /api/chat/holds/:id/release
GET    /api/chat/records/people/:id                  how much they wrote, and how much is held
POST   /api/chat/records/people/:id/erase            { password, confirm: their name }
POST   /api/chat/exports                             { password, reason, scope: account|people|conversation, ref_ids?, from?, to? }  (account administrator)
GET    /api/chat/exports/:id/parts/:n                one zip file, for whoever asked
DELETE /api/chat/exports/:id
```

`client_key` is the page's own name for a message: the same one sent again
answers with the message there is, so a lost answer never makes two.

`server/test/chat-access.test.js` tries every route as an administrator who is
not in the conversation, a reseller, a member of staff with the same number as a
customer, and another account. `chat-privacy.test.js` looks for a random phrase
in every file the portal keeps and everything it prints. `chat-files.test.js` does
the same with files, and tries each limit. `chat-retention.test.js` deletes by age with
the clock moved, under each kind of hold, on a database from before, and checks that no
other table changed; and reads what is in a copy.
