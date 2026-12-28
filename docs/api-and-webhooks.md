# API keys and webhooks

Each customer account can connect its own systems to the phone system:

- **API keys** let the account's own scripts read and change its phone
  set-up (lines, numbers, routing, queues, phones, contacts, call blocks) and
  read its call history and people.
- **Webhooks** tell the account's own system when a call ends or a voicemail
  arrives.

Nothing changes for an account that does not use them. Nothing needs to be
set on the server.

## Where

**Settings → Integrations**, for the account's administrators. Your staff
(super admin, reseller staff) can see an account's keys and webhooks and
revoke or remove them, but cannot make keys: a key acts as the person who
made it.

Not available on an account that holds health information (PHI mode), or on
a self-service sign-up that has not been checked yet.

## API keys

1. Choose a name, **Read only** or **Read and change**, and when it should
   stop working. Press **Make key**.
2. Copy the key straight away. It is shown once and only a fingerprint of it
   is kept, so nobody (including you) can read it back. Lost it? Revoke it and
   make another.
3. The account's system sends it with each request:

   ```
   curl -H "Authorization: Bearer psk_xxxxxxxx_..." https://YOUR-PORTAL/api/extensions
   ```

What a key can and cannot do:

- It acts as the administrator who made it. If they are disabled, removed or
  stop being an administrator, the key stops at once.
- It reaches only: `/api/extensions`, `/api/dids`, `/api/routing`,
  `/api/queues`, `/api/contacts`, `/api/call-blocks`, `/api/devices`, and,
  read-only even for a "Read and change" key, `/api/cdrs` (call history) and
  `/api/users` (people).
- It never reaches: signing in or passwords, sessions, billing, single
  sign-on, these Integrations settings, a phone's SIP password (reading it or
  making a new one), buying or claiming numbers, or placing a call.
- A "Read and change" key can change anything an administrator can in those
  areas. That includes where calls forward (an outside number costs the
  account per minute), voicemail PINs, queues and call monitoring. Give a
  script a read-only key unless it really has to change things.
- It stops working if the account starts holding health information.
- Every change made with a key is in the activity log under the person's
  name, with the key's first characters (`psk_xxxxxxxx`) beside it.
- An account can have 20 working keys at once (expired ones do not count).

## Placing a call from the portal

`POST /api/system/originate` rings a person's own phone and, when they pick it
up, calls the number from it. It needs a signed-in person, not an API key. The
numbers in the portal do this when they are pressed.

```json
{ "from": "1001", "to": "(216) 555-0143", "device_id": 12 }
```

`device_id` is optional; without it the first phone on the line that is
connected right now is rung. `GET /api/my/phones` lists the person's own. What it will and will not do:

- An ordinary user can only use their own lines. An administrator can use any
  line on the account.
- 911, 933, 988, 711, 112 and 999 are refused in every form, for everybody.
  The phone that rings might not be the one the person is at, and it would
  send its own address.
- A phone that is not connected is refused (409) instead of being reported as
  called. So is a second call while the line is still being rung for the first.
- A person can place 10 calls a minute and 200 a day.

The answer comes back while the phone is still ringing: `state` is `ringing`
and `call_id` names the call. `GET /api/system/originate/<call_id>` then says
how it went, for ten minutes and only to whoever placed it: `ringing`,
`answered`, `busy`, `no_answer` (25 seconds without being picked up),
`not_connected` or `unknown`. `answered` means the person picked up their own
phone; what the other side did is in Call history.

## Webhooks

1. Enter the address of the account's system (must be `https://` and on the
   public internet) and pick the events. Press **Add webhook**.
2. Copy the **signing secret**. It is shown once. **New secret** makes a
   replacement (the old one stops signing straight away).
3. **Send a test** sends a `test` event and says whether it arrived.

Events:

| Event | When | What is in `data` |
|---|---|---|
| `call.completed` | A call ended, answered or not | `call_id`, `started_at`, `direction`, `from`, `to`, `caller_id`, `result`, `duration_seconds`, `talk_seconds` |
| `voicemail.received` | A new voicemail was left (sent about half a minute after) | `mailbox_id`, `from`, `from_name`, `called_number`, `duration_seconds`, `received_at` |

No recordings, transcripts or audio are sent. Each message looks like:

```json
{ "id": "evt_call_123", "event": "call.completed", "created_at": "...", "account_id": 1, "data": { ... } }
```

`id` stays the same if a message is sent again, so the receiver can ignore
repeats.

### Checking the signature

Every message has a header `X-Webhook-Signature: t=<seconds>,v1=<hex>`.
`v1` is HMAC-SHA256 of `<t>.<the raw body>` using the signing secret. In
Node.js:

```js
const [t, v1] = header.split(',').map((p) => p.split('=')[1]);
const ok = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex') === v1;
// Also refuse a t more than 5 minutes old.
```

### When the receiver is down

The receiver must answer with a 2xx status within 10 seconds. Otherwise the
message is tried again after 1, 5, 30, 120, 360 and 720 minutes (about 20
hours), then given up. Redirects are not followed. If nothing at all has been
delivered for a day (and at least 50 tries have failed), the webhook switches
itself off and says why on the Integrations tab; switch it back on once the
receiver is fixed. Switching a webhook off drops whatever was waiting to be
sent to it. One slow receiver does not hold up any other account's. **Recent deliveries** shows the last 50
attempts. Delivery records are kept for 14 days.

Only events that happen after the webhook is added are sent. If the portal
runs on more than one server, only the leader sends.
