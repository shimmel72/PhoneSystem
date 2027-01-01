# Keeping, handing over and erasing data

> **Not legal advice.** This describes what the software does and a procedure
> that matches it. Have your attorney confirm the retention periods below for
> your states and your customers (tax, telecom, health) before you rely on
> them, and before you promise a customer anything about deletion.

This page is for the platform's owner. It answers three questions a customer,
a customer's employee or a regulator will ask: *what do you keep, for how
long*, *can I have a copy*, and *will you delete it*.

---

## 1. What is kept, and for how long

| What | Kept for | Where it is set |
|---|---|---|
| **Activity log** (who changed what, from where; who played or downloaded a recording or voicemail; data exports) | **7 years**, never less than 6 (HIPAA's documentation period). Also limited in size; if the size limit ever removes entries younger than the retention, the log and the server log say so — raise the limit | `AUDIT_LOG_RETENTION_YEARS`, `AUDIT_LOG_MAX_MB` in `server/.env` |
| **Call records** (who called whom, when, how long, cost) | As long as the account's records (below). Never deleted by age unless you set a number of years, and never sooner than the account record retention | `CDR_RETENTION_YEARS` |
| **Invoices, payments, credits** | As long as the account's records: tax records | — |
| **A cancelled account's records** | **7 years** after the latest of: the cancellation, its last invoice, payment or call. Then the platform's super administrator *may* purge it. Nothing is purged on its own | `ACCOUNT_RECORD_RETENTION_YEARS` |
| **Call recordings** | The account's recording retention (set per account / per line); a recording on legal hold is kept until the hold is lifted | Account's recording settings |
| **Voicemail** | 90 days after it is listened to, by default; unheard messages are never swept | Per mailbox / account |
| **Faxes** | Kept until the account sets a fax retention | Account's fax settings |
| **Text messages (SMS)** | 180 days | `SMS_RETENTION_DAYS` |
| **[Team chat](team-chat.md) messages and files**, where an account has it | Until somebody deletes them or the account is purged, or for the days an administrator of the account chose; what a legal hold covers stays. Encrypted, and you cannot open them | Settings → Calls → Team chat, by the account |
| **[Who is available](presence.md)**: what somebody chose to show about themselves | Until the time they gave, until they change it, or until their login is deleted. Who was available when is not kept | — |
| **A person's own calendar**, where they connected one for "In a meeting" | The key, until they disconnect it, their login is deleted or their account is deleted or purged (Google is then told to forget it too). When they are busy, as start and end only, for the next 24 hours, gone once each ends. What a meeting is called, where, or who is in it is never kept | — |
| **Notices to a connected Slack channel** | The names and numbers until it is sent, encrypted, and up to 14 days for one that could not be, so that it can be tried again; that it was sent, 14 days. What is in Slack is the customer's own, and is not reached by erasing anything here. A chat message is never sent there | — |
| **Calls written into a connected HubSpot, Zoho CRM, Salesforce or Zendesk** | The same: the numbers and the caller's name until it is written, and up to 14 days for one that could not be; that it was, 14 days. A contact's name looked up there is kept ten minutes, in memory only. The words of a text are read when it is written and not kept with what waits. What is in one of them is the customer's own. A chat message is never written there | — |
| **Sign-in codes sent by text** | 30 days | `MFA_CODE_RETENTION_DAYS` |
| **911 calls, 933 tests, acceptances of the 911 notice and terms** | Never deleted, even by a purge: evidence the rules ask the provider to keep | — |
| **Backups** | The newest of each of the last 14 days (then weekly copies where a second place is set up) | [backup-restore.md](backup-restore.md) |
| **The switch's local copy of call records** | Two weeks, rotated | `/etc/logrotate.d/phonesystem-cdr` |

**Things that must be kept even when someone asks for deletion**, and why:

- Invoices, payments and the call records they were billed from: tax and
  accounting records (commonly 7 years). Also needed to answer a billing
  dispute.
- 911 call records, 933 tests and acceptances of the 911 notice: proof the
  required notices were given and the service handled emergency calls.
- The activity log: a HIPAA security record (6 years) and the record a CPNI
  investigation is answered from ([cpni.md](cpni.md)). It is append-only — an
  entry cannot be edited — and keeps the email address of whoever acted.
- CPNI breach records: at least 2 years ([cpni.md](cpni.md) §5).
- Anything under a legal hold or a subpoena: do not delete it while the hold
  stands.

## 2. Handing over a copy

**An account's administrator can download it themselves**: **Data
protection → Download account data**. It is a zip of plain files — the
account, its people, lines, devices, numbers, sites, toll-free verification
forms, call records, invoices, invoice lines, payments and activity log, as spreadsheets (CSV) and one JSON file —
with a README saying what each file is. It never contains passwords,
sign-in secrets, phone or provisioning credentials, voicemail PINs, card
details or the account's wholesale cost. Recordings, voicemail and faxes are
downloaded from their own pages, one at a time, each download recorded.

**You (or the reseller that looks after the account) can do the same for any
account**: open the account, then **Data protection → Download account
data**. A reseller's technician needs the pricing permission for this,
because the file has the invoices in it.

The **Activity log** page has **Export CSV** for the log on its own, and the
**Call history** page has **Export CSV** for calls with whatever filters are
on.

Every download is recorded in the activity log (`account.exported`,
`cdrs.exported`), with who did it.

## 3. When somebody asks for their data to be erased

Work out first **who is asking and about what**: a whole customer account
leaving, or one person at a customer (an employee who left) asking about
themselves. Under the reseller agreements your customer is usually the one
who decides about its own employees' data; confirm the request comes from, or
is approved by, an administrator of that account.

### One person at a customer

Do these from the portal, inside the customer's account:

1. **Download their data first if they asked for a copy** (section 2 — the
   account's export includes their login, lines and calls).
2. **Remove their login**: **Users → the person → Delete**. They can no longer
   sign in anywhere. Their lines are released (the confirmation lists what
   goes with them).
3. **Their voicemail**: **Voicemail → their mailbox → delete the messages**,
   and record a new greeting or delete the mailbox with the line.
4. **Recordings of their calls**: **Call recordings → filter by their
   extension → delete**, unless the account must keep them (a regulated
   business, a legal hold). Deletion is recorded.
   **Team chat**, where the account has it: **Settings → Calls → Team chat →
   Erase what one person wrote**. It empties their messages, deletes their files
   and takes their name off, also after their login is removed. What others wrote about
   them stays, and so does what a legal hold covers; it says how much. If they asked for
   a copy first, an administrator of the account makes one there under **Copies**: you cannot.
5. **Their devices**: **Devices → revoke** any phone or app that was theirs.

What stays, and what to tell them: the **call records** of calls on the line
they used (the account's business and tax records), and the **activity log**
entries showing what they did and when (a security record that cannot be
edited). Both age out on the schedule in section 1.

### A whole account leaving

1. If they want a copy, **Download account data** for them (section 2), and
   their recordings, voicemail and faxes from those pages.
2. **Cancel** the account (**Accounts → the account → Cancel account**).
   Service stops at once, sign-in stops, and the records listed in section 1
   are kept. The cancel screen lists the numbers still on the account and the
   911 registrations still at the carrier: release or port the numbers, and
   remove the registrations, as the customer asks.
3. Delete their **recordings, voicemail and faxes** now if they ask and
   nothing requires you to keep them — these are content, not business
   records.
4. **After the retention period** (the account's record carries the first
   day it may be purged, `purge_after`), the platform's super administrator can purge the account:
   **Accounts → the account → Delete**, typing its name to confirm. That
   deletes its invoices, payments and call records, and its team chat with the files. 911 records and notice
   acceptances stay. An account with a recording or team chat under legal hold is
   refused until the hold is released. Before the account goes, Google is asked
   to forget the key to each of its people's own calendars, as when a login is
   deleted; a request Google does not answer within eight seconds is only
   logged, and the purge goes on. Microsoft has no way to be asked: the key is
   forgotten here. The account's own connections (Slack, HubSpot, Zoho CRM,
   Salesforce, Zendesk, Microsoft Teams) are deleted here with it and the
   services are not told: the approval stays there until an administrator of
   the customer's removes the app in that service.
5. **Backups** still hold what was in them until they age out (two weeks
   locally, longer at a second place if you set one up). Say so in your reply.

Write down, for each request: who asked, when, what you deleted, what you
kept and why, and the date the rest will age out. Keep that note with your
other compliance records.

## 4. What to type on the server

Nothing is required: every period above has a safe default. To change one,
add the line to `/opt/phonesystem/app/server/.env` and restart the portal:

```bash
sudo nano /opt/phonesystem/app/server/.env
#   AUDIT_LOG_RETENTION_YEARS=7     (never below 6)
#   CDR_RETENTION_YEARS=            (blank: as long as the account's records)
#   ACCOUNT_RECORD_RETENTION_YEARS=7
sudo systemctl restart phonesystem
```
