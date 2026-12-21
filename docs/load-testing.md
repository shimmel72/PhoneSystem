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
- `--paths` picks what to read (default: who am I, lines, call history,
  numbers).

It prints requests a second, how many were answered, how many were turned
away by the portal's own rate limit (429, which is the limit working), how
many failed, and the median / 95th / 99th percentile answer times.

What good looks like on a 2-CPU server: median under 50 ms and 99% under
500 ms at 20 at a time, with nothing failed. If you see many 429s, the rate
limit (`API_RATE_LIMIT` per address, per minute) is what you are measuring;
raise it on the test server only.

## The switch (calls)

Use SIPp (`dnf install sipp` or your distribution's package) from another
machine. Calls are the real cost on a phone system, and the carrier bills
outside calls, so load-test with calls **inside** the account:

1. On a test account, make a test device (Devices → Add device, kind
   "softphone", transport UDP) and a conference room with no PIN (Phone
   system → Conference rooms), say on 8800.
2. Copy the device's SIP username and password from the Devices page.
3. From the test machine:

   ```
   sipp -sn uac -s 8800 -au <sip username> -ap '<sip password>' \
        -r 5 -l 50 -m 500 -d 30000 your-switch.example.com:5060
   ```

   That places 5 new calls a second, at most 50 at once, 500 in all, each
   lasting 30 seconds, into the conference room.
4. Watch **Live calls** and **System** in the portal, and `top` on the switch.
5. Delete the test device afterwards: its password was typed on a command
   line.

A single 2-CPU switch carries roughly 100 to 200 simultaneous calls without
transcoding; recording, conferencing and Opus to G.711 transcoding each cost
more. If calls start failing or audio breaks up before the numbers you need,
see "Running more than one node" (docs/multi-node.md).

## What is not covered

- Signing in under load (it is deliberately slow and rate-limited: password
  hashing is meant to be expensive).
- Writes. A write load test changes real data; do it on a copy.
- The carrier's own limits (calls per second on the trunk), which are in the
  carrier's portal, not here.
