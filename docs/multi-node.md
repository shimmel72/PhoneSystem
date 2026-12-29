# Running more than one node

What is in place, what is not, and what can never be.

---

## Read this first

**Two nodes cannot serve at the same time. One can serve while another stands
by, and that is failover.**

That distinction is the shape of everything below:

| | Needs | Gets you |
|---|---|---|
| **Active/passive** | what is in this repo now | the next call answered after a failure |
| **Active/active** | the Postgres application port | throughput, and a shared load |

The portal talks to SQLite through `better-sqlite3` — synchronous and
SQLite-specific. A SQLite file is a single-machine thing, so two nodes cannot
*both* hold it open. But exactly one node holding it open is fine, and that is
what active/passive is: the standby has no database until it is promoted, and
[Litestream](https://litestream.io) keeps its copy current to the second.

So **failover needs no port**. The parts for it are in this repo, and one of
them has never met a second machine: see [What has actually been
run](#what-has-actually-been-run). Active/active is what waits on the port —
and at ten to a hundred seats it is a throughput answer to an availability
question.

What was built first is the part that would otherwise **corrupt data silently**
on the first morning a second node came up, under either topology — and it is
worth having before that morning precisely because the failure gives no
warning.

---

## The problem a second node creates before it helps anything

Seven periodic sweeps run inside the API process — retention, CNAM, fax,
voicemail, number sync, billing, device redirect — plus one AMI event stream.
Every one of them is **singleton work**:

| Two nodes both running… | What you get |
|---|---|
| the billing sweep | two invoices drafted for the same month |
| the retention sweep | the same recording deleted twice |
| the device-redirect sweep | duplicate YMCS registrations |
| the number sweep | duplicate carrier reconciliation |
| the AMI stream | every ceiling refusal counted twice, two fraud alerts |

None of that raises an error. It just happens, and you find out from an
invoice or a customer.

## The fix: one lease in the database

```sql
cluster_leases(name, owner, acquired_at, renewed_at, expires_at)
```

One node holds `singleton-work`. Only the holder sweeps. If it dies the lease
expires and another takes it. That is the whole mechanism — no consensus
protocol, no extra daemon — and it is one conditional `UPDATE`, so it ports to
Postgres unchanged.

```
CLUSTER_ENABLED=true            off by default; set it on *every* node
CLUSTER_NODE_ID=portal-a        optional; generated collision-proof if unset
CLUSTER_LEASE_SECONDS=30        renewed every 10
```

Three decisions in there are worth knowing about, because each prevents a
specific way this goes wrong.

**Leadership is read from the database every time, never cached.** A cached
boolean survives the thing it tracks: a process paused past its lease — long
GC, stalled disk, suspended VM — comes back believing it still leads while
another node has taken over, and both sweep. Re-reading costs microseconds and
removes the whole class of bug. There is a test that expires the lease
underneath a "leader" and requires it to notice.

**A duplicate node id is refused at boot.** Two processes answering to one name
both hold the lease, because the lease is keyed by name — the one failure the
mechanism cannot catch itself. So `registerNode()` throws if another *live*
node already answers to that id. Ids are generated collision-proof
(`host-pid-random`) unless you set one; setting the same `CLUSTER_NODE_ID` on
both hosts by copying an env file is exactly how this happens.

**Work that is not a timer runs on promotion, not at boot.** The AMI
connection is opened once. A node that starts as a follower and is later
promoted would otherwise hold the lease and never connect — every sweep
running, every call event missed, and the cluster believing it has a leader.
`startLeadership({ onAcquire })` fires on the transition.

The lease is **handed back** on SIGTERM rather than left to time out, so a
planned restart fails over immediately instead of after 30 seconds.

## Seeing it

`GET /api/health` carries it, unauthenticated, so a load balancer's own probe
answers the first question of every multi-node incident:

```json
{ "cluster": { "enabled": true, "node": "portal-a", "leader": true,
               "lease_owner": "portal-a", "nodes": [ … ] } }
```

---

## What can never be made highly available

**A call in progress lives in one Asterisk process's memory.** When that host
dies, the call drops. No clustering changes this — it is not a gap in the
design, it is what a media path is.

Failover gets the *next* call answered. That is the honest promise to make to
a customer, and it is worth writing into the SLA in those words rather than
implying calls survive.

---

## The five gaps, and where each one stands

| | Gap | State |
|---|---|---|
| 1 | The database | **Active/passive works now.** Active/active needs the Postgres port |
| 2 | Shared media | **Checked at boot** — it is a mount, not a driver (below) |
| 3 | Asterisk failover | **Installed by** `deploy/ha/install-ha.sh`; not yet run on two real machines |
| 4 | Per-process rate limiter | **Done** — shared in the database when clustered |
| 5 | Session affinity | **Already fine** — sessions are rows, so round-robin works |

Run `node scripts/ha-check.mjs` to see where your own deployment stands. It
answers what it can from one node and says plainly what it cannot.

---

### 1. The database — and the reframe that matters

The Postgres port is **706 query sites across 83 files**, every one of them
synchronous. Converting `better-sqlite3` to `pg` means `await` at each site,
`async` on every function containing one, and that cascades transitively —
including `renderOutbound()` and the other dialplan generators, which are
called synchronously and return strings today. It is weeks of work with a
large blast radius, and a half-converted async codebase fails in the worst
way available: a missed `await` yields a Promise where a row was expected,
which reads as `undefined` rather than as an error.

**But you almost certainly do not need it**, and this is the important part:

> The Postgres port is required for **active/active**, not for **failover**.

Active/passive — one node serving, one warm standby — needs no port at all.
SQLite is fine when exactly one process has the database open, which is what
active/passive *is*. [Litestream](https://litestream.io) streams the WAL to
object storage continuously; the standby restores from it on promotion.
`deploy/ha/litestream.yml` is the config, with `sync-interval: 1s`, so a
failover loses about a second of writes.

The lease above does not decide this. It is a row in the database, and the
standby has no database until it takes over. Who is active is decided by a
claim in the shared directory: see [Only one server
serves](#only-one-server-serves).

At ten to a hundred seats, active/passive is the right architecture anyway.
Load balancing two nodes is a throughput answer, and throughput is not your
problem — a single node serves this workload with room to spare. Revisit the
port when concurrency, not availability, is what is hurting.

### 2. Shared media — a mount, not a driver

Recordings, voicemail and fax images are files, and when they are not shared
the failure is **per file and invisible**: node A writes a recording, the
balancer sends the play request to node B, node B looks on its own disk and
reports it missing. Half the library works depending on who answered.

The tempting fix is an S3 backend. It is the wrong fix, and the reason is not
obvious until you look at who writes the files: **Asterisk writes most of
them.** MixMonitor writes recordings, app_voicemail writes messages and
greetings. Those are C applications writing to a POSIX path in
`asterisk.conf`; they cannot be pointed at an object store. A driver in this
portal would cover the portal's own writes, leave everything Asterisk produced
exactly as unshared as before, and look like the problem had been solved.

So the requirement is a filesystem every node **and the switch** can see —
NFS, a clustered filesystem, or replicated block storage — and what belongs in
the code is the thing that catches it being got wrong. `lib/shared-storage.js`
runs in preflight: with `CLUSTER_ENABLED` on and `MEDIA_SHARED` unset, boot
says so loudly.

`MEDIA_SHARED=true` is an **acknowledgement, not a measurement**. There is no
portable way to ask "is this really a network filesystem" from Node, and a
check that pretended to detect it would be trusted more than it deserved. You
know whether you mounted NFS; this process does not.

### 3. Asterisk failover

Phones register to an address and Telnyx delivers to an address, and neither
re-resolves DNS quickly enough to be a failover mechanism. So **the address
moves**, not the name. `deploy/ha/keepalived.conf` holds a floating IP on the
healthy node.

The health check is what makes it work rather than decorate.
`deploy/ha/ha-check.sh` tests two things and nothing else (on the standby only
the second, because it has no portal until it takes over):

- the portal answers `/api/health` — not "the port is open", because a Node
  process wedged on a stalled disk holds its listener and answers nothing;
- Asterisk answers `core show version` — not `systemctl is-active`, which
  reports a process that is running, not one that is working.

Without a `track_script` the VIP moves only when the host *dies*, which is the
rarest failure. The common one is a host that is up with Asterisk dead, and it
keeps the address and answers nothing.

On the Telnyx side, put **both node addresses on the connection's FQDN list**
so inbound has somewhere to go either way, and set the outbound authentication
to accept both.

### 4. The rate limiter — done

Counted in a shared table when `CLUSTER_ENABLED` is on, in memory otherwise.
One `INSERT … ON CONFLICT … RETURNING`, so two nodes racing the same key
cannot both read the pre-increment count. A single node keeps the map — a
database write per throttled request buys nothing when there is one counter.

A storage failure falls back to the local counter rather than letting the
request through. A limiter that opens when its storage hiccups is not one.

### 5. Session affinity — already fine

Sessions and remembered devices are rows, and tokens are validated against
them, so any node can serve any request. Use round-robin. Do **not** health
check on `cluster.leader` — that drops the followers out of rotation and
defeats the point.

---

## Only one server serves

The standby's database is a copy, restored when it takes over. If both
servers served at once there would be two databases, each taking changes the
other never sees, and no way to put them back together. That is worse than the
portal being down, so everything here errs the same way: **when it is not
certain that the other server has stopped, nothing starts.**

Both servers mount one shared directory. In `phonesystem-ha/` under it is a
claim saying which of them is active, which that server renews every five
seconds. `phonesystem-ha.service` runs on both (`scripts/ha.mjs guard`):

- The active one **stops its own portal** if it finds the claim is the other's,
  or if it has not been able to renew it for twenty seconds. For as long as
  something there will not stop, it goes on renewing, and is not taken over
  from.
- The standby takes over when the active one says it has stopped, or when it has
  not been heard from for thirty seconds. After taking the claim it waits
  forty-five more, for a server that was only slow to notice.
- systemd asks before every start of the portal, the copier, the sync, the
  backup and the watchdog whether this server is the active one. A repaired
  server that boots with its old database does not serve it.

Taking over restores the replicated database to a file beside the old one, and
refuses it if SQLite finds it damaged, if this server's encryption key does not
open it, or if it lacks changes the other server is known to have made. What
was there before is moved aside, not deleted.

| What happens | What follows | Roughly |
|---|---|---|
| The active server dies | the address moves, the standby waits, restores, serves | 90 s for the portal, plus the restore |
| Asterisk or the portal fails on it, and the server is up | it loses the address, stops, sends its last changes, and hands over | 30 s, plus the restore |
| The two cannot see each other, and both can see the shared directory | the standby is refused, lets the address go, and tries again in a minute | nothing changes |
| The active server loses the shared directory | its portal stops. Asterisk goes on | until it is back |
| The portal will not stop on a server that is up | nobody takes over. Its log says "did not stop. Trying again" | until it stops, or you switch that server off and promote with `--other-server-is-off` |

**On a single server none of this exists.** Without `/etc/phonesystem/ha.json`
every command here says so and does nothing.

### On the day

```bash
node scripts/ha.mjs status                  # who is active, and what this server is

sudo node scripts/ha.mjs release            # a planned move: on the active server,
sudo node scripts/ha.mjs promote            #   and then this on the other

sudo node scripts/ha.mjs pause              # before updating the active server
sudo node scripts/ha.mjs resume             #   and after
```

A planned move moves the portal. The address follows when keepalived is
restarted on the server that has it (`sudo systemctl restart keepalived`).

If `promote` refuses, it says why. Two options go past a refusal, and each is a
statement that you are making:

- `--other-server-is-off`: you have seen that the other server is switched off,
  or have switched it off. It is taken over from at once.
- `--accept-older-copy`: the changes that are missing from the copy are lost.
  Before you say so, try to start the other server: it has them.

When a failed server is repaired it comes back as the standby and stays that,
until the other fails or you move it back.

---

## Getting there from one server

`deploy/ha/install-ha.sh` does the installing. Run it **on the machine that
runs Asterisk** — it refuses in a container, because VRRP needs a real
interface and replicating a throwaway database achieves nothing.

```bash
sudo ./deploy/ha/install-ha.sh --check        # look, change nothing
```

**Never put the database on the shared directory.** SQLite is damaged by
network filesystems. It stays on each server's own disk (`node scripts/ha.mjs
db-path` says where), and Litestream copies it. Earlier versions of this page
said to mount shared storage over `server/data/`; do not.

1. Mount shared storage on both servers at the same place, from something that
   is **neither of them**: if it lives on the active server, it dies with it.
   Put the recordings, the voicemail and the faxes on it, and set
   `MEDIA_SHARED=true`.
2. On the server that is serving: `--litestream`, edit `/etc/litestream.yml` for
   your bucket, put the credentials in `/etc/default/litestream` (mode 0600),
   never in the config, and run it again. It says that the bucket holds a copy,
   or why not.
3. On the other server: install the phone system, copy `server/.env` from the
   first, and `secret.key` from beside its database if there is one. Keep the
   portal there stopped. `sudo systemctl stop phonesystem`, then
   `--litestream --standby` with the same bucket and credentials.
4. Set `CLUSTER_ENABLED=true` on both.
5. Make them a pair, the serving one first:

   ```bash
   sudo ./deploy/ha/install-ha.sh --failover --active  --shared /mnt/shared
   sudo ./deploy/ha/install-ha.sh --failover --standby --shared /mnt/shared
   ```

   The second is refused unless it can see the first one renewing its claim,
   which proves the directory really is shared.
6. `--keepalived` on both, then set a real `auth_pass` and your address. The
   `notify` line is what brings the portal along when the address moves.
7. Add both server addresses to the Telnyx connection.
8. `node scripts/ha-check.mjs` on each until it is clean.
9. In a maintenance window, start keepalived on both, and test the failover by
   killing the active server, not by assuming.

**The script installs keepalived and does not start it**, deliberately.
Starting it claims a virtual IP on your network — a network change on a live
phone system — and it achieves nothing until phones and Telnyx point at that
VIP, which is a migration with a maintenance window rather than a side effect
of running a setup script. It prints the one command that commits.

An already installed `/etc/keepalived/keepalived.conf` is never changed. If
yours is older than the notify line, compare it with
`deploy/ha/keepalived.conf`.

**Updating a pair.** `pause` on the active server, update it, `resume`. On the
standby the update reports that the portal did not start; on a standby that is
right.

**Back to one server.** Switch the other off, and on the one that stays:
`sudo node scripts/ha.mjs leave --other-server-is-off`.

### What has actually been run

Run, on one machine:

- Litestream v0.3.13 copying a database while it was written to, and
  `scripts/ha.mjs promote` restoring that copy.
- Both servers as two sets of processes sharing a directory
  (`server/test/ha-failover.test.js`): a handover, a death, a server that freezes
  and wakes, a server that comes back with its old database, a portal that will
  not stop, a stale copy, a wrong key, a lost shared directory. At no moment
  did two portals run.
- The installer against stand-ins for systemd and the bucket
  (`server/test/ha-install.test.js`).

**Not run, because there is one server:** keepalived moving a real address,
phones and Telnyx following it, Asterisk on the standby being given its
configuration, a network mount that hangs rather than fails, systemd's own
handling of the units, and a copy in real object storage. Do not promise
failover to a customer until you have pulled the plug on a real one.

What is covered only by timing is a server that is running and cannot say so.
One that is *suspended* whole, a virtual machine paused by its host, stops
itself within seconds of waking. One that has lost the shared directory stops
its portal after twenty seconds, but if its portal will not stop, or if
`phonesystem-ha.service` itself hangs, the other server hears only silence and
takes over. Until the first one stops, its portal can answer whoever still
reaches it, and what they change there is lost.

The same is true when only the guard hangs (`phonesystem-ha.service`: stopped
in its tracks, starved of the processor, or caught in the kernel by a disk
that does not answer) and the rest of the server does not. The guard is what
stops the portal, so the portal goes on. The claim is no longer renewed, and
after its wait the standby takes over and starts its own. The first portal
stops within seconds of the guard waking. **This is the one known way that both
portals answer at the same time without anybody having overridden a refusal.**
Phones and people follow the address, which is with one of them only, so
what is at risk is a change made in a browser that was still connected to the
other. If `ha.mjs status` on the active server says it has not been heard from
while its portal still answers, stop that portal by hand
(`sudo systemctl stop phonesystem`) before you let the standby go on.

## Added since: which new work is leader-only

- **Webhooks** (Settings → Integrations) are sent by the leader only. Each
  delivery is claimed before it is sent, so a test sent from another node
  and the leader's own run never send the same message twice.
- **The status page's uptime record** is written every five minutes by the
  leader only, from the leader's own watchdog result. Install the watchdog
  on every node that can become leader, or the page records "unknown" while
  such a node leads. (Viewing the page also records a sample on the node
  that answered; duplicates are ignored.)
- **Test calls** (docs/deploy-centos10.md, "Being told when it breaks") are made
  by the watchdog, so by the active server of a pair and not by the standby. A
  test call from another machine (docs/outside-probe.md) should be given the
  shared address, like a phone: then it also says whether a failover worked.
- **[Team chat](team-chat.md)**: a message arrives at one node and may be wanted
  by a page open on another, so with `CLUSTER_ENABLED` every node looks once a
  second for what is new and tells its own pages. That somebody is typing is told
  only to pages on the same node. Files sent in it are in `CHAT_MEDIA_DIR` (a `chat` folder
  beside the database), which has to be on the shared storage with the recordings.
- **[Who is available](presence.md)**: which pages are open is known only to the node
  they are open on, so somebody using a page on one node is "Phone on" or "Offline" to people on
  another, and may get a chat notice on their phone while they read the message. What
  somebody chose to show is in the database and the same everywhere.
- **API keys, single sign-on, the directory and conference rooms** keep all
  their state in the database and work on any node. Conference rooms live on
  the switch: everybody in one room has to reach the same Asterisk.

To measure what one node carries before adding another, see
docs/load-testing.md.
