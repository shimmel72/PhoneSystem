# Sites, departments and the company directory

**Directory** (in the Phone system menu) lists everybody on an account with a
login or a line: name, job title, department, site, extension, direct number
and email. Everyone on the account can read it, search it, filter it by site
or department, and download it as a spreadsheet. The contacts the account
shares are on the same page, and both can be put on the desk phones.

Account administrators (and your staff, inside the account) can also:

- add, rename and remove **sites** (offices) and **departments** (teams), at
  the bottom of the Directory page;
- press **Edit** beside a person to set their job title, site and department.

A phone can be placed on a site too, for now through the API only
(`PUT /api/organisation/devices/:id` with `{ "site_id": 3 }`); the site's
phone count and the device list's `site_id` show it. A site picker on the
Devices page is not done yet.

These are labels for finding people. They do not change how calls are
routed. **A site's address is not a 911 address**: 911 is set on each phone,
under Emergency (E911), and nowhere else. Removing a site or department
leaves the people and phones on it on none.

A site or department can follow an opening-hours schedule of its own; see
`docs/opening-hours.md`. Hot desking (signing in to a shared desk phone as
yourself) is in `docs/hot-desking.md`.

## Shared contacts

Under the people on the Directory page is a list of **shared contacts**: names
and numbers everybody on the account may want and that belong to nobody on it.
A supplier, the other branch, the front desk. Everybody who can open the page
reads it, which for ordinary staff means the account has their
[own web page](personal-web-page.md) on; administrators add, change and remove.

- **Add a contact** takes a name and a number, typed as you would dial it. A
  number written with a `+` is kept the way a phone dials it: `+44 20 7946 0958`
  becomes `011442079460958`.
- **Paste a list** takes many at once, one to a line: a name, a comma, a
  number. Two columns copied from a spreadsheet work as they are. If a line is
  wrong nothing is added, and you are told which line. Pasting the same list
  again adds only what is new.

An account can have 500. 911, 933, 988 and 711 are not accepted: they are dialled by
hand, on any phone, so that nobody rings one by picking the wrong name.

These are not the contacts under billing or support, which are who we write to
about the account. They are not in the directory's downloaded spreadsheet; they
are in the download of everything the account holds, as `shared-contacts.csv`.

## The directory on desk phones

**Phone provisioning → Company directory on the phones** puts the list on the
account's desk phones, under the phone's own Directory or Contacts key: every
person with a line in service, and the shared contacts, with a name and a
number each. Emails, job titles and direct numbers are not sent.

It is **off** for every account until an administrator turns it on, and until
then no phone's settings file changes.

**Turning it on restarts nothing.** A phone finds out when it next reads its
settings: at its next restart, or when you press **Re-read** beside it on the
same page. The card then shows which phones have read the list, and when. The
account needs its provisioning URL turned on, because that is where the list is.

| Make | Where it shows, and how often the phone looks again |
| --- | --- |
| Yealink | Directory → Company directory. Each time it is opened, and every six hours |
| Grandstream | In the phone's local phone book. Every four hours |
| Snom | In the phone's directory. Every six hours. Firmware 10.1.178 or later; an older one ignores it. Snom says to restart the phone once after it has the setting |
| Cisco (multiplatform) | Directory → Company directory. Each time it is opened. More than 32 names are shown as a list of ranges first |
| Fanvil (`X / XU series` template) | Contacts → Cloud contacts. When it is opened |
| Polycom | In the phone's contacts, at each restart. See below |
| Fanvil, older firmware | Not available |

**Polycom is asked about by itself.** A Polycom has no second list: what it is
given at a restart *replaces* the contacts saved on the phone, including any
somebody saved by hand. So it has a switch of its own, shown once the first is
on and there is a Polycom on the account.

**A phone that already has a list of its own.** On Yealink, Fanvil and Snom the
last of the phone's places is used, so one set in an earlier place stays. A
Grandstream or a Cisco has one place, and what is typed there by hand is
replaced. A phone template that sets the phone's list itself always wins; the
card says so beside the phone.

**Turning it off** takes the setting back out of each phone the next time it
reads its settings; until then a phone that asks is given an empty list.
Polycom keeps the names it has until somebody deletes them on the phone, and so
may a Grandstream or a Snom. A Snom also keeps somebody who has left the
company, for the same reason: the only way to tell it to drop a name would drop
the names people saved themselves.

**A phone kept for emergency calls only**, because the person's login or its line
was switched off, is given an empty list the next time it asks, and the names
come back when the login or the line does. What is said above about names a
phone keeps holds here too: to be sure of a phone somebody has taken home,
switch the phone itself off under Devices.

**Who can read it.** The address a phone is given holds the account's
provisioning token, the phone's own MAC address and a key made for that one
phone, and works only over https. Another account's phone, or another phone on
this account, gets "not found". Give a phone a new provisioning password, or
clear the one it has, and its old address stops working until it has read its
settings again. The names each make uses for the settings come from the maker's
own documents; Fanvil publishes none, so its are the ones a phone writes when
its configuration is exported. None of this has been tried on every model, so
turn it on, press Re-read on one phone of each make, and look at that phone
before you rely on it.
