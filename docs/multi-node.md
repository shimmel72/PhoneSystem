# Running more than one node

What is in place, what is not, and what can never be.

---

## Read this first

**You cannot run two portal nodes against this database today.**

The portal talks to SQLite through `better-sqlite3` — a synchronous,
SQLite-specific driver. A SQLite file is a single-machine thing, and SQLite's
own documentation names network filesystems as a way to corrupt one. Postgres
is the answer, [`postgres-migration.md`](postgres-migration.md) migrates the
**data**, and it is explicit that the **application port is not done**: every
query site is synchronous and SQLite-shaped, and moving to `pg` means making
them all async.

So this document describes groundwork, not high availability. What has been
built is the part that would otherwise **corrupt data silently** on the first
morning a second node came up — and it is worth having in place now precisely
because that failure gives no warning.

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

## What is still missing before a second node works

In rough order of how much stands between you and a working pair:

1. **The Postgres application port.** The blocker. Until it lands, node two
   has no database to share.
2. **Shared media storage.** Recordings, voicemail and fax images are on
   local disk. Two nodes need object storage or a shared mount, or half the
   recordings are unreadable depending on which node answers.
3. **Asterisk itself.** One SIP registration lives in one Asterisk instance.
   Two switches need either a SIP proxy in front (Kamailio/OpenSIPS) or
   active/passive with a floating IP. Telnyx also needs somewhere to deliver
   inbound: multiple FQDN records on the connection, or SRV.
4. **The rate limiter is per-process** (`middleware/throttle.js` says so in
   its own header). Two nodes allow twice what one does. Minor, and the
   header explains why it is acceptable — but it stops being acceptable if the
   limiter is ever load-bearing.
5. **Session affinity is not required** — sessions are rows in the database,
   not memory — so the load balancer can be round-robin. That one is already
   fine.

## Load balancing, when you get there

Nothing here needs sticky sessions. Point the balancer at `/api/health` and
require `ok: true`; do **not** health-check on `cluster.leader`, or you will
take the followers out of rotation and defeat the point — followers serve the
API perfectly well, they simply do not sweep.

The one thing to get right is that **both nodes must have `CLUSTER_ENABLED=true`**.
A node with it unset does not participate in the election and runs every sweep
alongside the leader, which is the exact doubling this was built to prevent.
