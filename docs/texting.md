# Business texting, and 10DLC registration

People on an account can text customers from the account's own numbers and
read the replies, in the portal (**Texting** in the menu) and through the
mobile API. Pictures (MMS) can be sent and received.

It is **off for every account** until the platform turns it on. Turning it on
does nothing visible to anyone else: no number texts until an account
administrator turns texting on for it, and a local number does not send until
its carrier registration is approved.

---

## Who does what

| Who | What |
|---|---|
| **The platform** (super admin, inside the account) | Turns texting on or off for the account; sets its daily limit (default 200 texts in 24 hours); submits the 10DLC brand and campaigns to Telnyx, or records them by hand; attaches numbers to campaigns at Telnyx; sends toll-free verification forms, or records and checks one done elsewhere. |
| **The account administrator** | Fills in the business details (the brand) and what they text about (campaigns); turns texting on per number and picks its campaign; fills in the verification form of a toll-free number; chooses who else may use each number; sets how long conversations are kept (30–3650 days, default 365); can add somebody to the opt-out list. |
| **People on the account** | Text from the numbers they may use: every number for administrators; for anybody else, numbers they were given, and a number that rings straight to their own line. |

Staff never see an account's conversations, only its set-up.

## Why a number may not send, and what it says

Every send is checked, in this order, and refused with the reason:

1. Texting is off for the account → "Texting is not turned on for this account…"
2. The person may not use the number.
3. **The number may not send:**
   - texting is off for the number;
   - **local number:** the account's brand is not started / pending / rejected
     (with the registry's reason), the number has no campaign, or the campaign is
     not started / pending / rejected (with the reason), or the number is not
     attached to the campaign at the carrier yet (for a campaign registered
     through Telnyx from the portal: until Telnyx confirms the attachment; a
     campaign recorded by hand is taken as attached);
   - **toll-free number:** its verification is not started / pending / rejected
     (with the reason).
4. The person texted **STOP** → "…replied STOP on (date)… They can text START…"
5. The account has used its daily limit → "…sent its N texts for the last 24 hours…"

US carriers accept a send from an unregistered number and then quietly drop
it, so refusing here is the only way the person sending finds out.

The **voicemail text notifications** of an account that has ever had texting
turned on only use a number that passes these checks (this stays so if the
platform turns texting off again, because numbers turned on for texting are
not cleared to send). An account that never had texting is unchanged.

## STOP, START and HELP

Matched like the carriers match them: the whole text, any case, punctuation
ignored ("Stop by tomorrow" is a text, not an opt-out).

- **STOP**, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPT OUT → the person
  is on the account's opt-out list. Nobody on the account can text them.
- **START**, UNSTOP → taken off the list.
- **HELP**, INFO → answered with the campaign's HELP reply (or a plain one),
  at most once a day to the same person on the same number, so nobody can
  spend the account's texts by sending HELP over and over.

STOP and START count even when the number they were sent to, or the whole
account, has texting off: the person's word is recorded either way, though
the message itself is only kept where texting is on.

Telnyx itself answers STOP and START and blocks sends to an opted-out number;
the portal does not send a second answer to those. If Telnyx refuses a send
because of a STOP the portal never saw (error 40300, *Blocked due to STOP
message*), the person is added to the list then. Telnyx uses the same number
for a sending number that is on no messaging profile and for a destination it
cannot reach; those opt nobody out, and the sender is told what is wrong.

The opt-out list is per account. An administrator can add somebody who asked
another way; only the person can take themselves off, by texting START.

**A block recorded by mistake.** Before this was told apart, a number with no
messaging profile put everybody it texted on the list. The platform can take
such a person off: *Texting → Set-up → Keeping and opting out → Show the list →
Recorded by mistake*. It works only on an entry marked *blocked by the
carrier*. The portal first asks Telnyx, for each of the account's texting
numbers and the messaging profiles they are on, and changes nothing if Telnyx
holds a STOP from that person or cannot be asked. An entry the person texted,
or an administrator added because they asked, cannot be undone by anybody, even
if the conversation has since been deleted. And if one were removed in error,
Telnyx would still refuse the text.

## Messaging profile

A number sends, and its replies arrive, only while it is on a messaging
profile at Telnyx. The platform sees which one, and chooses it, under *Numbers →
Messaging profile*. The profile's webhook must be this portal's
(`/api/webhooks/telnyx`) for replies and STOP to arrive.

## Pictures

JPEG, PNG or GIF, up to 1 MB (carriers deliver under about 600 KB most
reliably). The file's own bytes are checked, not its name. Telnyx fetches an
outbound picture from the portal by a link signed for that one picture, good
for an hour, so **`PUBLIC_BASE_URL` must be set** for pictures (texts without
pictures do not need it). Inbound pictures are fetched and kept, under
`TEXTING_MEDIA_DIR` (default: a `texting` folder beside the recordings, or
beside the database where the portal may not write there),
encrypted at rest where the account's media is. A picture that could not be
fetched shows as "an attachment that could not be kept here". The portal only
fetches over https, follows no redirects, refuses private and local network
addresses, and stops reading at 5 MB.

Pictures are only shown while texting is on for the account.

## The simulated carrier

With no `TELNYX_API_KEY`, or with `SMS_PROVIDER=simulated`, nothing is sent:
texts are written to the server log. Every texting screen says so in a yellow
banner, the "sent" message says so, and the mobile API answers
`simulated: true`.

## Inbound texts and the webhook

Telnyx posts to `/api/webhooks/telnyx`, the same endpoint as delivery
receipts. A delivery is acted on only when:

- its Ed25519 signature is right (`TELNYX_PUBLIC_KEY`);
- its timestamp is within five minutes;
- its event id has not been seen before (a replay inside the five minutes is
  answered 200 and ignored), and the message id is not already stored;
- it is to an active number of an account with texting on, and texting is on
  for that number.

Anything else is not stored (STOP and START are still recorded: see above).

## A number that moves to another account

Its texting stays behind. Moving a number under *Phone numbers* turns texting
off on it (where texting had turned it on), clears its campaign, its
attachment and its toll-free verification, and removes who could text from
it. The new account sees none of the old conversations or pictures — they
stay the old account's, and are deleted by its retention — and registers the
number for itself.

## 10DLC registration

**Brand** — the business. Kind of organisation (private, public, non-profit,
government, sole proprietor), legal name and EIN exactly as the IRS has them
(a sole proprietor gives a name and a mobile number instead), industry,
contact and address.

**Campaign** — what the account texts about: use case, description, how
people agree to receive texts, two sample texts, the replies to HELP and STOP.
Each local number sends under one approved campaign.

**Statuses** are always one of *Not started*, *Pending*, *Approved*,
*Rejected* (with the reason), with Telnyx's own word shown beside it.

- Brand: Telnyx `REGISTRATION_PENDING` → pending; `OK` with identity
  `VERIFIED`, `VETTED_VERIFIED` or `SELF_DECLARED` → approved;
  `REGISTRATION_FAILED`, or identity `UNVERIFIED` → rejected. A sole
  proprietor is approved only once verified, and is pending until then: see
  below.
- Campaign: `MNO_PROVISIONED` → approved; `TCR_FAILED`, `TELNYX_FAILED`,
  `MNO_REJECTED`, `MNO_PROVISIONING_FAILED`, `TCR_SUSPENDED`, expired →
  rejected; everything else (`TCR_PENDING`, `TCR_ACCEPTED`, `MNO_PENDING`,
  `MNO_ACCEPTED`…) → pending.
- Toll-free: `Verified` → approved; `Rejected` → rejected with Telnyx's
  reason; anything else → pending. `Waiting For Customer` is pending with the
  question they asked shown, and the form can be corrected.

**Two ways to register:**

- **Through Telnyx from the portal.** The platform presses *Submit to Telnyx*
  (brand, then each campaign), then *Attach to campaign at Telnyx* per number
  (and again after moving a number to a different campaign). A rejected brand
  that has been corrected is updated at Telnyx, not registered a second time.
  The verdict is read back on *Check status now*, when Telnyx sends a
  `10dlc.*` notice to the webhook (the notice is only a prompt; the portal asks
  Telnyx for the real state), and by an hourly sweep that rechecks anything
  pending for more than six hours (number attachments still pending are
  rechecked every sweep). Submitting costs money at the registry.
- **By hand.** Register in the Telnyx portal and press *Record by hand*: type
  the id Telnyx shows and the status (and the reason, if rejected).

**A sole proprietor's code.** A sole proprietor has no EIN, so the registry
texts a code to their mobile number instead, after the brand is submitted. The
account's administrator (or the platform) presses *Send the code* on the brand
and types in what arrived; it works for 24 hours and can be sent again. No
campaign can be registered before that. If the mobile number was wrong, correct
it and submit the brand again: the registry takes a mobile number only with a
new registration, which it charges for.

A brand or campaign that is pending or approved cannot be edited in the
portal (only a campaign's name). A rejected one can be corrected and
submitted again.

## Toll-free verification

A toll-free number has no brand and no campaign. The carriers read one form
about the business and what it texts, and approve or refuse that number, which
usually takes one to two weeks. It can be started before texting is turned on
for the number.

1. **Fill in the form.** *Texting → Set-up → Numbers → Fill in the form*, by the
   account's administrator or the platform. Answers the account has already
   given are filled in: from the form of another of its toll-free numbers, the
   business registration, a campaign, the account itself. Each says where it is
   from. They are suggestions until somebody saves the form.
2. **Choose a messaging profile** (platform, on the same number). Telnyx takes
   no form for a number that is on none, and the portal checks this first.
3. **Send it.** The platform ticks *I have checked every field with the
   customer* and presses *Save and send to Telnyx*. What is sent is exactly what
   is on the screen; if somebody else changed the form after it was opened,
   nothing is sent. Telnyx's guide lists no charge for it.
4. **The answer** arrives by Telnyx's notice, by *Check status now*, or by the
   hourly sweep, which rechecks a pending one after six hours. As with 10DLC, a
   notice is only a prompt: the state is read back from Telnyx.
5. **Refused, or sent back with a question.** The reason is shown on the number
   and in the form, to the account as well. Correct what it names and press
   *Save and send the correction*. The same request is corrected, as Telnyx asks:
   it is never sent as a second one, and other numbers the request covers stay
   on it.

A form that is with the carriers, or approved, cannot be changed here.
Changing an approved one takes the number out of service for texting while it
is checked again, so that is done in the Telnyx portal.

Before the first form for a number is sent, Telnyx is asked whether it holds a
request for it already. If it does, nothing is sent, and *Look for it at Telnyx*
shows what it holds: *Use this one* follows and corrects that request from the
portal, and can fill in the form from it. This is also what to press if Telnyx
did not answer when a form was sent. *Delete at Telnyx* takes away a request
that was refused; the form is kept here.

What carriers refuse most often, and what the form points out before sending:
sample texts that do not say how to stop or do not name the business, a contact
email that is not at the website's own domain, and no privacy policy. The legal
name and EIN must match the public records exactly. The links that show how
people agree must open for anybody: a sign-up page, or a picture of the paper
form on the business's own website. The portal does not host such a picture.

A sole proprietor gives their own name as the legal name and needs no
registration number. Political texting needs a token from Campaign Verify,
typed in when sending; it is not kept.

One number has one form and one request. A number done in the Telnyx portal can
still be recorded by hand with *Record verification*. A number that moves to
another account leaves its form and its request behind.

None of this has been run against a live Telnyx account. It was built from
Telnyx's published schema and its toll-free guide. The guide and the schema
disagree on some names of the states; both are understood. Whether Telnyx signs
its toll-free notices like its others is not stated: if one is refused for its
signature, the sweep finds the answer within about seven hours.

## Limits, keeping and the audit trail

- Per-account daily limit (platform-set), below the platform's own
  `SMS_DAILY_CAP`. Inbound texts never count towards either.
- Conversations are kept for the account's chosen days, then deleted with
  their pictures by the hourly retention sweep. The platform's own
  `SMS_RETENTION_DAYS` (for notification texts) does not touch them.
- Every change is in the activity log: `texting.enabled` / `disabled` /
  `limit_changed`, `texting.sent` (from, to, parts, pictures — not the text),
  `texting.number_changed`, `texting.brand_edited` / `submitted` / `checked` /
  `recorded`, the same for campaigns, `texting.opted_out` / `opted_in`
  (STOP and START are recorded with the carrier as the actor, as is a STOP
  learnt from a refused send), `texting.help_answered`, status changes read
  back from Telnyx (`texting.brand_status`, `campaign_status`,
  `assignment_status`, `tollfree_status`, with the registry as the actor),
  `texting.retention_changed`, `texting.brand_code_sent` / `code_confirmed`,
  `texting.number_profile`, `texting.opt_out_undone`, `texting.tollfree_edited`
  (which fields, not the answers), `texting.number_tollfree_send` / `use` /
  `delete` / `refresh`.
- The daily limit counts texts that were sent or are on their way, not ones
  that failed.

## API

```
GET  /api/texting                                    numbers I may text from, limit, simulated
GET  /api/texting/numbers/:id/conversations          conversations on a number
GET  /api/texting/numbers/:id/conversations/:peer    one conversation (marks it read)
POST /api/texting/numbers/:id/messages               { to, text, media?: { data: base64 } }
GET  /api/texting/media/:id                          a picture

GET|PUT /api/texting/setup        PUT /api/texting/brand
POST /api/texting/campaigns       PUT|DELETE /api/texting/campaigns/:id
PUT  /api/texting/numbers/:id     { texting, campaign_id, people }
GET|POST /api/texting/opt-outs
POST /api/texting/brand/code      POST /api/texting/brand/code/confirm  { code }
GET|PUT /api/texting/numbers/:id/tollfree-form    { revision, values }

PUT  /api/texting/platform                         { enabled, daily_limit }       (platform)
POST /api/texting/platform/brand/(submit|refresh|manual)                          (platform)
POST /api/texting/platform/campaigns/:id/(submit|refresh|manual)                  (platform)
POST /api/texting/platform/numbers/:id/(assign|assignment|tollfree|tollfree-refresh|profile|profile-refresh) (platform)
POST /api/texting/platform/numbers/:id/tollfree-send  { revision, checked: true, verify_token? }   (platform)
POST /api/texting/platform/numbers/:id/tollfree-use   { request_id, copy }        (platform)
POST /api/texting/platform/numbers/:id/tollfree-delete                            (platform)
GET  /api/texting/platform/numbers/:id/tollfree-requests                          (platform)
GET  /api/texting/platform/messaging-profiles                                     (platform)
POST /api/texting/platform/opt-outs/undo           { number }                     (platform)

Mobile (new, additive):
GET  /api/mobile/texting
GET  /api/mobile/texting/:didId/conversations
GET  /api/mobile/texting/:didId/conversations/:peer
POST /api/mobile/texting/:didId/messages
GET  /api/mobile/texting/media/:id
```

Staff pass `?tenantId=` for the set-up and platform routes.

## How it is built

- Messages are rows in `sms_messages` (purpose `texting`), the same outbox as
  every other text, which gained `direction`, `did_id`, `user_id`,
  `peer_number`, `media_count` and `read_at`. Every existing row is `out`.
- New tables: `sms_brands`, `sms_campaigns`, `sms_opt_outs`,
  `sms_number_people`, `sms_media`, `webhook_seen`, `sms_tollfree_forms`.
- New columns: `tenants.texting_enabled` (0), `texting_daily_limit` (200),
  `texting_retention_days` (365), `texting_used` (0, set once texting is first turned on); `dids.sms_campaign_id`,
  `sms_assignment_status`, `tollfree_status`, `tollfree_reason`,
  `tollfree_request_id`, `tollfree_mode`, `tollfree_checked_at`, `tollfree_provider_status`,
  `messaging_profile_id`, `messaging_profile_checked_at`; `sms_brands.code_sent_at`.
- Code: `server/src/services/texting.js` (the rules), `services/tendlc.js`
  (registration), `services/tollfree-verification.js` (the toll-free form),
  `services/messaging-carrier.js` (messaging profiles, undoing a
  mistaken opt-out), `routes/texting.js`, the texting routes at the end of
  `routes/mobile.js`, and `message.received` / `10dlc.*` in
  `routes/webhooks.js`.
- Nothing about texting is written to the switch configuration.
