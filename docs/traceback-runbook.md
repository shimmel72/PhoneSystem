# Traceback runbook: answering within 24 hours

A traceback request asks which of your customers placed a particular call.
They arrive by email from the Industry Traceback Group (ITG), from Telnyx, or
from another carrier. The FCC expects an answer within **24 hours**. This is
the procedure. It needs a platform administrator login.

## 1. Note what the request gives you (5 minutes)

Write down, from the request:

- the **calling number** (the caller ID that was shown),
- the **called number**,
- the **date and time**, and the time zone the request uses,
- the request's reference number.

## 2. Find the call (10 minutes)

1. Sign in to the portal as a platform administrator.
2. Open **Traceback & trust** in the Platform section of the menu.
3. Type the calling number and, if given, the called number. Any format works
   (`+1 212 555 0100`, `2125550100`).
4. Set **From** and **To** to an hour either side of the time in the request,
   **converted to UTC**. (Eastern Standard Time is UTC−5, Eastern Daylight Time
   UTC−4.) If nothing is found, widen it to the whole day.
5. Press **Search**.

Each result shows the account, its reseller, the business name on file and
whether it is verified, and the phone that placed the call (its name, SIP
name, MAC address and line). "Matched by: the line presents this number
(today's settings)" means the call was found through the account's current
caller-ID settings rather than the call record itself — check that nobody
changed them since the call.

If nothing matches, the call did not come from this platform, or the caller ID
was spoofed onto a call from elsewhere. Say so in the reply (step 4).

## 3. Keep the evidence (5 minutes)

Press **Export evidence (CSV)**. Save the file with the request's reference
number in its name. The search and the export are both written to the
activity log with your login, the numbers and the time window.

## 4. Reply (within the 24 hours)

Reply to the request through the channel it came by (the ITG portal, or email)
with:

- whether the call originated on your platform,
- if it did: the customer's business name and contact from the result, and
  whether their identity was verified,
- what you have done about it (step 5).

Do not send the customer's identifier (EIN) unless the request is from a law
enforcement body with legal process ([legal-requests.md](legal-requests.md)); the business name and contact are what a
traceback asks for. **Confirm with a lawyer** what you may disclose.

## 5. Act on it

- **The customer did not make the call** (their phone or password was
  compromised): reset the device's SIP password (Devices → the device →
  rotate credential), check Security for banned addresses, and look at the
  account's other calls in the same hour.
- **The customer is placing illegal robocalls**: suspend the account
  (Accounts → Edit → Status: Suspended), which stops its calls at the next
  configuration push.
- **The number was spoofed**: add it to the do-not-originate list (Traceback &
  trust → Do-not-originate list) with the request reference as the reason.

## 6. Keep a record

Keep the request, the CSV and your reply together for at least four years.
The activity log keeps the search itself.

## Before anybody asks: unusual calling

**Traceback & trust → Unusual calling** looks once a day at the day before (in
UTC) and compares each account with its own last 30 days. An account is listed
when it did any of these far beyond what is usual for it:

- called many more different numbers than on its busiest day,
- had few of its calls answered,
- had many answered calls end within 10 seconds.

Small numbers of calls are never listed, and an account that has always worked
that way is not unusual. The alert address (`ALERT_EMAIL`) gets one email a
day at most, and not again for an account listed the day before; the switch on
the page turns the email off and leaves the list.

**Nothing is stopped by it.** Look at the account's call history, ask the
customer, and write what you found under **Mark looked at**. Only the
operator's own activity log has it: neither the account nor its reseller is
told that anybody looked. If it was not
them, or it was and it is unlawful, go to step 5. What does stop calls is the
outbound limit and the toll limit on the account.
