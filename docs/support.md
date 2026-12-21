# Support, help articles and the status page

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

## The public status page

Off until you turn it on (**Settings → System → Customer notices → Public
status page**). Then `https://<your portal>/status` shows, to anyone, whether
the portal, calling and phones are working, from the watchdog's checks every
five minutes, with uptime over the last day, week, 30 and 90 days. Nothing
about how the server is built is shown: disks, certificates and backups stay
on the Security page. If the watchdog has not reported for 20 minutes the page
says the status is not known rather than that everything is fine.
