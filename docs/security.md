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
  links, the carrier webhook (signed), the app's wake receipt and phone
  provisioning. `test/api-security.test.js` lists the open routes from the
  routers themselves and fails if one appears that is not on the reviewed
  list.
- **Tokens.** Signed HS256, and verified as HS256 only: a token naming any
  other algorithm, or none, is refused. Every token names a server-side
  session, re-checked on every request, so signing out, disabling an account,
  changing a password or revoking a device ends it at once.
- **Limits.** Sign-in is limited per address (`AUTH_RATE_LIMIT`) and per
  account; every other API request has a per-address ceiling
  (`API_RATE_LIMIT`, 1,200 a minute), not applied from the server itself or a
  private network. Phone provisioning and quote links have their own.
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
