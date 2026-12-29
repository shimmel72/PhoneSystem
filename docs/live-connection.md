# The live connection

An open page of the portal can be told something at once, instead of asking for
it every second or two. Four things use it. After you press a phone
number, the card that says "Pick up your phone" changes the moment the phone is
picked up, is busy or is left to ring. Whoever switched on [Who is
calling](integrations.md#who-is-calling) sees who it is while their phone rings. Where
an account has [team chat](team-chat.md), a message is there when it is sent, and
where it shows [who is available](presence.md), a colleague who picks up the phone is
on a call at once. The fourth is the ring notice in the [browser
extension](browser-extension.md), which has a connection of its own, at
`/api/click/stream`, and is told of ringing calls and of nothing else: never of chat or
of who is available.

There is nothing to switch on. After an update the portal does it by itself.

## What it is

One ordinary web request to `/api/live/stream` that is answered a few lines at a
time and stays open. Nothing is ever sent the other way, so it needs no port, no
second address and no setting in the web server in front.

It is never the only way. A page that listens goes on asking as well, less
often. Where the connection cannot be had, the page behaves as it did before
there was one, and says nothing about it.

- **Only while it is needed.** A page opens it when you press a number and lets
  it go half a minute after there is nothing left to wait for. For somebody with
  *Who is calling* switched on, on an account with team chat turned on, or on one
  that shows who is available, it stays open as long as the portal does. All the
  tabs of one browser share a single connection, which carries the ring notice,
  chat and who is available together: one connection for each browser that has
  the portal open, however many of these it is used for.
- **Not somebody using the portal.** Neither opening it nor holding it puts off
  the automatic sign-out.
- **Gone with the login.** Everything a request is checked for is checked again
  before each thing that is sent, after any change made in the portal (a chat
  message is not one: it changes nobody's rights), and every 20 seconds. Signing out, being signed out by an administrator, a switched-off
  login, a new password, a suspended or closed account: the connection ends
  within about a second, and the page asks why and goes to the sign-in page.
- **By number, for what people write.** For [team chat](team-chat.md) it says
  that there is a message and in which conversation, never what is in it. The
  page asks for that, and is answered only if it may read it.
- **Only what is yours.** What is sent names the people it is for and their
  account. An administrator is not told of a colleague's call, beyond that they are on one
  where the account shows who is available, and nothing goes
  to another account.
- **Only for people on an account, in the portal.** Staff logins, resellers'
  own logins, the phone apps and API keys are refused.

## How many

| | |
| --- | --- |
| One person | 8 browsers. A ninth takes the place of the one open longest. |
| One person's connected browser extensions | 8, counted apart. |
| One server | 300, set by `LIVE_STREAMS_MAX` in `server/.env`. `0` switches the live connection off. |

With *Who is calling* on, count one for every browser with the portal open, and
one for every browser extension that has it on. The extensions together never take
more than two thirds of the number. Where more than 300 are open at once, raise it
as described below.

One more than that is answered "not now", and that page goes on asking. For a
pressed number nobody sees a difference beyond the second or two; *Who is calling*
is not shown on that page.

Count the people on accounts with team chat, or that show who is available, who have the
portal open at the same time. Above the number the rest still have chat, up to 15 seconds later, and who is
available, up to a minute later.

The number is what a freshly installed nginx has room for. It is set to 1,024
connections for each worker (`worker_connections` in `/etc/nginx/nginx.conf`),
and every live connection takes two of them, one to the browser and one to the
portal. To allow more, raise `worker_connections` first: four times
`LIVE_STREAMS_MAX` leaves the rest of the portal its share. Then set
`LIVE_STREAMS_MAX` and restart the portal.

Measured on one server with 250 open: the portal answered as quickly as with
none, and holding them took about one hundredth of one processor core.

## Through nginx, Cloudflare and others

**nginx.** All three examples in these documents pass it on as they are
([deploy-centos10.md](deploy-centos10.md), [white-label.md](white-label.md),
[cloudflare-tunnel.md](cloudflare-tunnel.md)). The answer asks nginx not to hold
it back (`X-Accel-Buffering: no`), and the portal says something every 20
seconds, well inside the minute after which nginx hangs up on a silent answer.
If you have lowered `proxy_read_timeout` below 25 seconds, the page connects
again each time, which works and is a waste.

**Cloudflare**, with a tunnel or without, passes this kind of answer on as it
comes and hangs up only after 100 silent seconds. This follows Cloudflare's own
description; it has not been tried through a real tunnel. The temporary addresses under
`trycloudflare.com` do not carry it at all. There the page notices within ten
seconds that nothing comes, and does without for ten minutes at a time.

**Anything else** that holds answers back until they are finished is noticed the
same way.

## Updates and failover

When the portal stops, it says so to every open page and hangs up first, so an
update or a failover does not wait for them. The pages come back by themselves,
spread over a few seconds. What happened in between they find out by asking.

With two servers, a page is connected to the one it is served by, like
everything else in the portal ([multi-node.md](multi-node.md)).

## Is it working?

In the browser, open the developer tools, choose Network, and press a phone
number in the portal. `stream` appears and stays "pending". Its response shows
`event: hello`, and a line with only a colon every 20 seconds.

| What you see | What it means |
| --- | --- |
| 503 | `LIVE_STREAMS_MAX` are open already, or it is `0`. The page tries again in a few minutes. |
| 403 | This login is one of those that have none. |
| No `event: hello` for 10 seconds, then it is cancelled | Something in front of the portal is holding the answer back. |
