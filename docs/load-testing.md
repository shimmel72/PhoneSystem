# Load testing

Two kinds of load matter: the **portal** (people and scripts using the web
pages and the API) and the **switch** (phone calls). Test both on a test
server, or on the live one out of hours, never in the middle of a working day.

## The portal

```
LOAD_TEST_PASSWORD='…' node scripts/load-test.mjs \
  --url http://127.0.0.1:4000 --email loadtest@your-test-account.example \
  --seconds 60 --concurrency 20
```

- Use a **test login** on a **test account** with no second factor. Every
  request is made as that person; the script only reads.
- The password comes from `LOAD_TEST_PASSWORD` or is typed when asked. Never
  put it on the command line.
- Against anything but the machine you run it on, it also wants
  `--i-own-this-server`.
- `--paths` picks what to read (default: lines, call history, numbers).
  Leave out `/api/auth/...` paths: they share the sign-in limit (20 a minute
  per address), and loading them locks that address out of signing in for a
  minute.

It prints requests a second, how many were answered, how many were turned
away by the portal's own rate limit (429, which is the limit working), how
many failed, and the median / 95th / 99th percentile answer times.

What good looks like on a 2-CPU server: median under 50 ms and 99% under
500 ms at 20 at a time, with nothing failed. If you see many 429s, the rate
limit (`API_RATE_LIMIT` per address, per minute) is what you are measuring:
it is not applied to requests from the server itself or a private network,
so run the script on the server (or inside its network) to measure the
server, and from outside to see what a busy customer would get.

## The switch (calls)

```
node scripts/sip-load-test.mjs --quick     # a few calls, half a minute: does it work here
node scripts/sip-load-test.mjs             # the whole of it, about twenty minutes
```

It needs Asterisk and SIPp on the machine (`dnf install epel-release` then
`dnf install sipp`; on Debian and Ubuntu the package is `sip-tester`).

It does not touch the real switch. It starts an Asterisk of its own from the
one that is installed, with this version's own dial plan, invented phones and a
pretend carrier, all on this machine's `127.` addresses and in a folder that is
deleted afterwards. The portal's database and `server/.env` settings are not
used. Nothing reaches a carrier, so nothing is billed.

It finds three things, each by going up until something gives:

- **Phones signing in** a second, each asked for its password. This is how
  fast phones come back after a restart: with 400 phones and 100 a second, the
  last is back four seconds after the first.
- **Calls started** a second, phone to phone.
- **Calls held at once**, with sound both ways: phone to phone, out through the
  pretend carrier, and in from it. `--record` records every one of them.

A round counts as carried when no more than 1 call in 100 failed, 19 in 20
were answered within a second, all were up together, at least 97% of the sound
there should have been reached the switch, and it missed no more than 1% of what
was sent. The first round that does not is where it stops, and it says which of
those it was.

`--max-calls`, `--step`, `--calls-a-second`, `--hold` and `--kinds` change how
far and how it goes; `--json FILE` keeps the figures; `--help` lists them.

### Where it will not run

- **Not beside customers.** It asks every Asterisk on the machine first. If a
  phone is signed in to one, or a call is up, it does not start, and it asks
  again before every round. A switch that will not answer it counts as in use:
  run it as root. There is no option that turns this off. Use a server like the
  real one that nobody's phones are on.
- **Not against another address**, unless told twice (below).
- **It never rings 911, 933, 988, 711** or any number that could be
  somebody's. Outside calls are to the 555-01xx numbers kept for fiction, and
  only the pretend carrier hears them.

### Measured

On 27 and 28 December 2026, on a shared 4-core virtual machine (Intel Xeon at
2.10 GHz, 16 GB), with Asterisk 22.8.2 and SIPp 3.7.2. **These are not your
server's figures.** The pretend phones and carrier ran on that same machine and
took their share of it, and it was busy with other work at the time, so a
server doing nothing but calls may do better. Run it on a server like yours
before relying on a number.

| | Carried | Switch CPU at that point (400% is all four cores) | What came next |
|---|---|---|---|
| Phones signing in, a second | 1600 | 115% | nothing higher was tried |
| Calls started, a second | 160 | 193% | nothing higher was tried |
| Held at once, phone to phone | 700 | 174% | at 800, 91% of the sound arrived |
| Held at once, out to the carrier | 700 | 171% | at 800, 70% of the sound arrived |
| Held at once, in from the carrier | 800 | 190% | nothing higher was tried |
| Held at once, phone to phone, all recorded | 400 | 237% | at 500, 95% of the sound arrived |

No call failed in any of these rounds. 19 in 20 were answered within a tenth of
a second. Where it stopped, the sound that did arrive had none missing: the
machine had run out of time to play it all, and the pretend phones may well
have run out before the switch did. An earlier run the same evening carried 800
phone to phone, so take each figure as give or take a hundred.

Two things carry over to other machines. Recording every call costs the switch
about twice as much for each call (237% against 126%, at 400 calls). And the
switch's own work is about a quarter to a half of one core for each 100 calls
that are not recorded.

### Against a switch that is already running

To measure a server you are about to put into use, from another machine, make
an even number of test devices on a test account (Devices → Add device, kind
"desk phone", transport UDP), each on an extension of its own with no voicemail
and no forwarding. Put them in a file, `username;password;extension` on each
line, readable only by you:

```
node scripts/sip-load-test.mjs --server pbx.example.com --devices phones.txt \
     --max-calls 20 --step 5 --i-own-this-server --nobody-is-using-it
```

The first half of the file rings the second half, one pair to a call. With more
calls than pairs, a phone has several at once. Only calls inside the account are
made, because an outside one would go to the real carrier.

`--i-own-this-server` and `--nobody-is-using-it` are both needed for an address
that is not this machine. The second is there because from here nothing can see
whether customers' phones are signed in. Fail2ban and the switch's own guards
will see many sign-ins from one address: put the machine you test from in their
allow list, and take it out again. The test phones stay signed in for an hour.
Delete the test devices afterwards.

The scenarios are in `deploy/sipp/`: `register.xml` (a phone signs in),
`call.xml` (a phone rings somebody), `call-in.xml` (a call from the carrier) and
`answer.xml` (whoever is rung). They can be used with SIPp directly.

If calls start failing or sound breaks up before the numbers you need, see
"Running more than one node" (docs/multi-node.md).

## What is not covered

- Signing in under load (it is deliberately slow and rate-limited: password
  hashing is meant to be expensive).
- Writes. A write load test changes real data; do it on a copy.
- The carrier's own limits (calls per second on the trunk), which are in the
  carrier's portal, not here.
- Encrypted signalling and sound, Opus turned into G.711, conference rooms and
  queues with music, all of which cost the switch more than a plain call. The
  test phones speak G.711 over UDP.
- The portal taking down each call as it happens: it is not connected to the
  test switch.
- What people hear. Lost and late packets are counted on their way into the
  switch; nobody listens.
