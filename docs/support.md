# Support, help articles, notices, call traces and the status page

## Requests for help

Customers press **Get help** (top of every page, and in the menu). They say
what it is about; the account and the page they were on go with it. The
request is emailed to the addresses under **Settings → System → Customer
notices → Support requests go to** (or `ALERT_EMAIL` if that is empty), and
to a wholesale reseller's own support address for its customers.

Staff answer from **Support queue** (platform and reseller staff, for the
accounts they look after). A reply is emailed to the person who asked and
marks the request answered; **Close request** closes it. The customer can
add to it at any time, which reopens it.

## Help articles

The articles are the Markdown files in `docs/help/` in this repository. To
add or change one, edit the file; an update brings it to the server. The first
`#` heading is its title.

## A maintenance notice

**Settings → System → Maintenance notice**: up to 300 characters, from one
time until another. Between the two it is at the top of every page for
everybody who is signed in, and on the sign-in page. It takes itself down.

- The platform's super administrators write one for everybody, or for one
  reseller and its customers.
- A reseller administrator writes one for their own customers. It is on the
  sign-in page only at the reseller's own web address.
- It is plain text, and **anybody can read it**: the sign-in page is public.
- It has its own place in the page and covers nothing. On the browser phone it
  is under the keys, so that one that appears does not move them.
- It is a notice on the portal. It is not emailed, and people on desk phones
  do not see it.

## Tracing a call

For "I press 1 and nothing happens" and "it says it cannot be connected".
**Support queue → Trace a call**, for the platform's super administrators
only. Choose how long (3 minutes at most) and whose calls (a number or an
extension), press **Start**, wait for "Make the call now", make the call that
goes wrong, hang up, press **Stop**. A few seconds later there is a report: what the
dialplan did, every SIP message of the call with its answer, and what is
wrong with each leg.

- **Also record sound and key packets** is for no sound, or a key that does
  nothing. It is left out by itself while more than 40 channels are up, and
  on a switch with another log that takes verbose lines (`verbose` in
  `/etc/asterisk/logger.conf`): the packets of every call would go there too,
  PINs among them. The report says so.
- One at a time. It always turns itself off: at the time limit, when the
  portal is restarted, when its log passes 100 MB, and if its program is
  killed.
- Passwords and digest authentication are taken out on the server, before the
  portal has the report, and so is any run of more than three keys, which
  could be a PIN. **The numbers people called are in it.** Empty "Only calls
  with" records every customer's calls. Do not send a report to a customer.
- A report is encrypted in the database and deleted after 7 days. Starting,
  stopping, reading and deleting one are in the activity log.

`sudo scripts/update.sh` puts the two units it needs in place
(`phonesystem-trace.path` and `.service`). On a server without them the page
says so after 20 seconds, and the same trace is run by hand:
`sudo node scripts/call-trace.mjs`, with `--match` and `--seconds`.

## The public status page

Off until you turn it on (**Settings → System → Customer notices → Public
status page**). Then `https://<your portal>/status` shows, to anyone, whether
the portal, calling and phones are working, from the watchdog's checks every
five minutes, with uptime over the last day, week, 30 and 90 days. Nothing
about how the server is built is shown: disks, certificates and backups stay
on the Security page. If the watchdog has not reported for 20 minutes the page
says the status is not known rather than that everything is fine.
