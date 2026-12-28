# API keys and webhooks

Each customer account can connect its own systems to the phone system:

- **API keys** let the account's own scripts read and change its phone
  set-up (lines, numbers, routing, queues, phones, contacts, call blocks) and
  read its call history and people.
- **Webhooks** tell the account's own system when a call ends or a voicemail
  arrives.

Nothing changes for an account that does not use them. Nothing needs to be
set on the server.

No system of their own, only a Slack channel to tell? That needs neither:
[integrations.md](integrations.md).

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
| `call.ended` | A call with somebody outside is over: once per call | `call_id`, `direction`, `from`, `to`, `result`, `line`, `answered_by`, `started_at`, `talk_seconds`, `recording_id` |
| `call.ringing` | A line starts to ring: at once, and once for each line | `call_id`, `line`, `person`, `direction`, `from`, `from_name`, `to`, `at` |
| `call.answered` | A line answers: at once | the same as `call.ringing` |
| `text.received`, `text.sent` | A text arrived on, or went from, a texting number | `id`, `number`, `peer`, `at`, `has_media`, and `body` if the words are included |
| `fax.received` | A fax arrived | `id`, `from`, `to`, `pages`, `at` |
| `recording.ready` | A call's recording can be listened to | `id`, `call_id`, `duration_seconds`, `at`, `link` |

`called_number` is the number a caller from outside rang. It is empty if the call
records do not say, for example because the same caller had two calls at once.

A new webhook has the first two ticked. A webhook that was there before the
others existed goes on getting exactly what it got; **Change events** adds to it.

No recordings, transcripts or audio are sent. `link` opens the recording in the
portal, where whoever follows it signs in and must be allowed to hear it (it is
empty if the server has no `PUBLIC_BASE_URL`). Each message looks like:

```json
{ "id": "evt_call_123", "event": "call.completed", "created_at": "...", "account_id": 1, "data": { ... } }
```

`id` stays the same if a message is sent again, so the receiver can ignore
repeats.

### `call.completed` or `call.ended`

`call.completed` is one message for each record the switch writes: a group of
four phones is five of them, and the last says `ANSWERED` whether or not anybody
picked up. `call.ended` is the whole call, once, about half a minute after it is
over (up to a minute and a half if nobody answered, because a voicemail has to
be looked for first). Calls between two extensions are not sent.

- `result` is `answered` (a person picked up), `voicemail` or `missed` for a call
  in. `missed` includes a caller who only heard a menu, a robot receptionist or
  an empty conference room. For a call out it is `answered` or `not_answered`.
- `answered_by` is the extension that picked up a call in; of several, the one
  that talked longest. It is empty if it was taken on a mobile the call was
  forwarded to. `line` is the extension that made a call out.
- `talk_seconds` is how long somebody was talking to the caller.
- `call_id` is the same in every message about one call.

### Ringing and answered

These are for opening a customer's record while the phone rings, so they are
sent at once, and only while they are news: one second try after five seconds,
and nothing later than 30 seconds. A failure of one of these does not count
towards switching the webhook off. Do not count calls with them. A call picked
up from another phone with a pickup code sends no `call.answered`; `call.ended`
is right about it. Calls between extensions are sent too, with `direction`
`internal`.

### 911, 988 and 711

None of the events after the first two are sent for a call or text to or from
911, 933, 988 or 711. For an hour after somebody calls 911, calls in to that
line and its numbers are left out as well, because one of them may be the
dispatcher ringing back. That goes for a voicemail (`voicemail.received`) too,
in whichever mailbox it was left; if the call records do not say which number was
rung, or the caller sent no number, no voicemail of that hour is sent. A colleague
passing such a message on later does not send it either. A call
that was already up when its line called 911 can have `call.ringing` and
`call.answered` and no `call.ended`, so do not wait for one.
`call.completed` is sent for all of them, as before.

### The words of a text

**Include the words of texts** adds `body` to the two text events. It is off
unless ticked, and only the account's own administrators can tick it: staff never
read an account's texts. For the same reason staff cannot change the address or
the events of a webhook that has it ticked, or make it a new secret. They can
switch it off, remove it, or take the words out. Unticking it drops the messages
still waiting with words in them.

Think first about who can read the system that receives them; nothing here can
delete them there. While such a message waits to be sent it is stored encrypted,
and its words are removed once it has been sent or given up.

### Zapier and Make

Both can start from a webhook, with nothing to install:

1. Zapier: make a Zap with the trigger **Webhooks by Zapier**, **Catch Hook**.
   Make: add the module **Webhooks**, **Custom webhook**. Copy the address
   it gives.
2. Here, paste it as the address of a new webhook, untick the two that are
   ticked and tick **A whole call ended**. Press **Add webhook**, then **Send a
   test**. The test only shows that the address works: call a number of yours
   from outside to give the other side a real message to pick fields from.
3. Treat the address as a password: whoever has it can send to it. Catch Hook
   does not show the signature; **Catch Raw Hook** does, if you want to check it.
4. If the Zap is off or deleted the messages may be refused. After a day of
   nothing but refusals the webhook switches itself off, as below.

To have a Zap change something here, use its webhook action with a **Read and
change** API key in the header `Authorization: Bearer psk_...`.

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

If you go back to a version from before `call.ended`, first empty what waits
with words in it, which the older version would send in its encrypted form:
`DELETE FROM webhook_deliveries WHERE sealed = 1 AND status IN ('pending', 'sending')`.
