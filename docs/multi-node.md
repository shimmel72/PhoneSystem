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

So **failover is available now**. Active/active is what waits on the port —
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
| 3 | Asterisk failover | **Configs shipped** in `deploy/ha/` |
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
failover loses at most a second of writes.

The lease already built supports this exactly: the standby boots, finds the
lease held, stays a follower, and takes over when the primary stops renewing.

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
`deploy/ha/ha-check.sh` tests two things and nothing else:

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

## Getting there from one server

`deploy/ha/install-ha.sh` does the installing. Run it **on the machine that
runs Asterisk** — it refuses in a container, because VRRP needs a real
interface and replicating a throwaway database achieves nothing.

```bash
sudo ./deploy/ha/install-ha.sh --check        # look, change nothing
sudo ./deploy/ha/install-ha.sh --all          # install and validate
```

1. Mount shared storage for `server/data/`; set `MEDIA_SHARED=true`.
2. `--litestream`, then edit `/etc/litestream.yml` for your bucket. Put the
   credentials in `/etc/default/litestream` (mode 0600), never in the config.
3. Set `CLUSTER_ENABLED=true` — on **both** nodes, before the second boots.
4. `--keepalived`, then set a real `auth_pass` and your VIP.
5. Add both node addresses to the Telnyx connection.
6. `node scripts/ha-check.mjs` on each node until it is clean.
7. Test the failover by killing the primary, not by assuming.

**The script installs keepalived and does not start it**, deliberately.
Starting it claims a virtual IP on your network — a network change on a live
phone system — and it achieves nothing until phones and Telnyx point at that
VIP, which is a migration with a maintenance window rather than a side effect
of running a setup script. It prints the one command that commits.

### What has actually been run

The Litestream config shape was tested end to end against litestream v0.3.13:
a database built by the portal, a row written **while replication was
running**, and a restore into a separate file. Both rows came back, including
the mid-stream one. `journal_mode` was confirmed `wal`, which Litestream
requires and without which it replicates nothing.

The keepalived side has **not** been run against a real pair — there is one
server. The config and the health check are written and syntax-checked; the
failover itself is untested until you have two machines and pull the plug on
one.

## Added since: which new work is leader-only

- **Webhooks** (Settings → Integrations) are sent by the leader only. Each
  delivery is claimed before it is sent, so a test sent from another node
  and the leader's own run never send the same message twice.
- **The status page's uptime record** is written every five minutes by the
  leader only, from the leader's own watchdog result. Install the watchdog
  on every node that can become leader, or the page records "unknown" while
  such a node leads. (Viewing the page also records a sample on the node
  that answered; duplicates are ignored.)
- **API keys, single sign-on, the directory and conference rooms** keep all
  their state in the database and work on any node. Conference rooms live on
  the switch: everybody in one room has to reach the same Asterisk.

To measure what one node carries before adding another, see
docs/load-testing.md.
