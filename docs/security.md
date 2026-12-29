# API security and the audit log

What protects the portal's API, and what records what happens through it.
Settings are in `server/.env` (see `server/.env.example`).

## The audit log

Every change made in the portal is recorded: who made it, their role, the
account, what was changed, and the address it came from.

- **Complete.** Routes record what they did in their own words
  (`port.updated`, `recording.played` — reads of recordings and voicemail are
  logged too). `middleware/audit-all.js` records every other successful
  `POST`/`PUT`/`PATCH`/`DELETE` by a signed-in person that its route did not,
  as `<area>.<verb>` (`routing.ai-receptionists.updated`), with the method,
  path and what was sent. Refused requests, reads, and traffic with no
  signed-in person (carrier webhooks, phones fetching their files) are not
  changes and are not recorded.
- **No secrets.** In what the catch-all keeps, any field named like a
  password, PIN, key, token, code, card or carrier account number is written
  as `[redacted]`, and long values are cut short.
- **Append-only.** A database trigger refuses any change to an entry once
  written (`audit_log_append_only`).
- **Two copies.** The `audit_log` table, which the *Activity log* page reads,
  and `audit.log` beside the database (`AUDIT_LOG_FILE`; `off` for none), one
  JSON object per line, readable by its owner only — `tail -f` it on the
  server, or ship it to a log system.
- **A third copy, on your own log system.** Off until a platform administrator
  sets it under **Activity log → Copy to your log system**: syslog over TLS
  (RFC 5425, facility 13), or batches of JSON over HTTPS. A copy somewhere else
  is the only one that survives somebody who has this server's root password.
  - It is sent every ten seconds from the table, never while a change is being
    made, so a log system that is slow or down slows nothing.
  - What was accepted last is remembered. While the other side is down the
    entries wait, and are sent in order when it answers. The only way to lose
    one is for it to be trimmed here first (the next point).
  - After a connection that broke in the middle, a batch is sent again. Each
    entry has an `id`; the same one twice is the same entry.
  - Over HTTPS an entry counts as sent when the answer is a 2xx. Syslog has no
    answer: it counts when the other side has closed the connection normally.
  - An entry too long for syslog (about 8 KB) is cut short there and says so.
  - The certificate is always checked; a private one is pasted into the form.
    The key is stored encrypted, is never shown again, and has to be typed
    again for another address. Redirects are not followed.
  - After an hour of nothing getting through, `ALERT_EMAIL` is told once.
- **Size-capped.** Each copy is trimmed from the oldest end when it passes
  `AUDIT_LOG_MAX_MB` (100 by default), down to 90% of it. Checked as entries
  are written and hourly. A trim is itself an entry (`audit.trimmed`, with how
  much went and the oldest entry kept).
- **Who reads it.** Administrators: the platform operator sees everything, a
  reseller their customers, a customer administrator their own account. A
  plain user does not — it is every colleague's changes and addresses. The
  page filters by text, action, person and date, and exports what the filters
  match as CSV (cells a spreadsheet would run as formulas are written as
  text). The operator also sees the log's size against its limit.

## The API

- **A session for everything but a reviewed few.** Every `/api` path needs a
  signed-in session (and the second factor, where required) except a short
  list: sign-in, the welcome link, short-lived media links, public quote
  links, the carrier webhook (signed), the app's wake receipt, the way to and
  from a service somebody is connecting (a one-use code, tied to their
  browser) and phone provisioning. `test/api-security.test.js` lists the open routes from the
  routers themselves and fails if one appears that is not on the reviewed
  list.
- **Tokens.** Signed HS256, and verified as HS256 only: a token naming any
  other algorithm, or none, is refused. Every token names a server-side
  session, re-checked on every request, so signing out, disabling an account,
  changing a password or revoking a device ends it at once.
- **Limits.** Sign-in is limited per address (`AUTH_RATE_LIMIT`) and per
  account; every other API request has a per-address ceiling
  (`API_RATE_LIMIT`, 1,200 a minute), not applied from the server itself or a
  private network. Team chat and who is available are counted per signed-in
  person instead, with the same number, so that a busy office behind one
  address cannot use up what signing in and the browser phone need there. The
  other side of that: one address holding many sign-ins can make that many
  requests a minute to chat for each of them, bounded by how many sign-ins the
  per-address sign-in limit lets it collect and by each chat route's own limit
  per person. Phone provisioning and quote links have their own.
- **Addresses that cannot be forged.** Only proxies in front of the portal
  are believed about the visitor's address (`TRUST_PROXY`; unset means nginx
  or cloudflared on the same machine, or a private network). A request
  reaching port 4000 directly is its own address, whatever `X-Forwarded-For`
  it sends — so it cannot dodge the limits or put another address in the
  audit log.
- **Headers.** A content security policy, no framing, no MIME sniffing, no
  referrer, HSTS over HTTPS, and `Cache-Control: no-store` on every API
  answer, so nothing between the server and the browser keeps a copy.
- **Health.** `/api/health` tells the server itself and private networks
  everything (providers, configuration problems, the build); from the
  internet it says only that the portal is up.
- **Bodies.** 1 MB, except the two routes that carry a file.
- **Errors.** A server fault answers with a generic "something went wrong";
  the detail goes to the service log, not to the caller.

## The vulnerability review

A review of the whole portal — dependencies, every route, everything that
turns stored text into configuration, the public endpoints, uploads, the
browser side and the files installed on the host. What it found, most serious
first, and what now stops each. Every one has a test that fails on the code as
it was (`server/test/config-injection.test.js`, `server/test/hardening.test.js`).

| | What | Who could do it | Now |
|---|---|---|---|
| **High** | **Configuration injection into the switch.** A line break in a name (a ring group, a device, an extension, a park group — nineteen fields in all) became a line of Asterisk configuration, and a ring group's name was written where Asterisk evaluates `${…}` on every call. | A customer's own administrator, through any of those fields | Nothing read from the database while configuration is generated can carry a line break or an expression (`lib/config-safe.js`), wherever it is written — including what is only itself once decoded: a list kept as JSON (a ring group's members, a menu's keys) and a stored credential. A number that is written as the name of a dialplan line — an extension, a group, a menu key, a member — has to be a number: one that is not — in a row that arrived some other way than the portal's own validated forms — is written as a name nothing dials, never repaired into somebody else's number and never as a command; and a line break in a single-line field is refused when it is typed. A sign-in password is the exception to that last rule: it is only ever hashed, so it is taken as typed |
| **High** | **Root from the portal's account, through sudo.** The rule for lifting a fail2ban ban used `*`, which in sudoers also matches spaces — so it also allowed replacing the command fail2ban runs as root. | Anything able to run a command as the portal's service account, *where the sudoers file is installed* | The rule is an anchored pattern that matches one jail and one address. **Reinstall `deploy/sudoers.d/phonesystem-fail2ban` if you installed it** — after checking `sudo -V` says 1.9.10 or newer. An older sudo (Ubuntu 22.04, Debian 11, RHEL 9) accepts the file and matches nothing with it, so unbanning stops working; there, **remove the old file** (`sudo rm /etc/sudoers.d/phonesystem-fail2ban` — left in place, the old rule is still the way to root) and use the unban helper the file describes instead |
| **High** | **Seven dependencies with published vulnerabilities**, one of them in the code that decides which proxy is believed about a visitor's address. | Anyone on the internet, for the denial-of-service ones | All updated; `npm audit` reports none. The fixed versions are pinned by a test |
| **Medium** | **Server-side request forgery.** The address of a phone vendor's API was free text, and the portal fetched from it and showed the answer. | A reseller's administrator | The address has to be https on the vendor's own domain (`VENDOR_API_HOSTS` names any other, in the environment). One saved before the check is never fetched from: that account's phones show the reason on their rows, and every other account carries on. Taking a phone off such an account says it could not be done at the vendor, rather than reporting a removal that did not happen, and the MACs it leaves waiting to be removed no longer hold up other accounts', while part of every pass through that queue goes to whatever has waited longest, so one that failed is tried again however many newer ones arrive. A redirect in a vendor's answer is followed only to an address that would itself have been accepted; to anywhere else nothing is sent. A removal the vendor refuses counts as done only when the vendor then says outright that it does not hold the phone |
| Low | **Open redirect** through a backslash in the link that opens an account's tab. | Anyone who could get a signed-in person to follow a link | The path is refused; the router is updated |
| Low | **Media links checked against the wrong person.** A link to play a recording, voicemail or fax carried a numeric id only, and staff and customers are numbered separately. It could not grant more than its holder had — it mostly refused staff — but it was the wrong identity in a permission check. | — | The link says which kind of account it is for. (The same fix lets a carrier collect an outbound fax document, which it had never been able to) |
| Low | **Account discovery by timing.** Sign-in answered faster for an address with no account. | Anyone on the internet, slowly | The same work is done either way, at all three sign-in doors |
| Low | **Spreadsheet formulas in the exports.** An account named `=HYPERLINK(…)` was written as a formula in the tax export, and the activity-log export guarded against it with an older, weaker copy of the same check. | A reseller, aimed at whoever opens the export | Both exports write cells through one helper (`lib/csv.js`). Text that could run as a formula — including behind leading spaces or a line break — gets a tab and an apostrophe in front of it, inside quotes: Excel drops a lone apostrophe when the cell is edited and saved, and an import that trims whitespace drops a lone tab. Negative amounts stay numbers |

**What was looked at and found sound:** SQL (every statement is
parameterised, and the few interpolated fragments are fixed names); the
boundary between accounts on all 339 routes; sessions, tokens and second
factors; the public endpoints (provisioning, quote links, webhooks); uploads
and the paths files are served from; the commands sent to the switch's control
port; the security headers; and the error handler, which tells a caller
nothing.

**What it was not:** a penetration test against your live server. It was a
review of the code and its tests in a sandbox. It cannot see how the host is
configured — the firewall, who can reach port 4000 or the switch's ports
directly, the permissions on `server/.env`, whether backups are encrypted.
`sudo node scripts/asterisk-doctor.mjs` covers part of that from the server
itself.
