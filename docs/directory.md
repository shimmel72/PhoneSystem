# Sites, departments and the company directory

**Directory** (in the Phone system menu) lists everybody on an account with a
login or a line: name, job title, department, site, extension, direct number
and email. Everyone on the account can read it, search it, filter it by site
or department, and download it as a spreadsheet. The contacts the account
shares are on the same page, and both can be put on the desk phones.

Account administrators (and your staff, inside the account) can also:

- add, change and remove **sites** (offices), and add and remove
  **departments** (teams), at the bottom of the Directory page;
- press **Edit** beside a person to set their job title, site and department.

Departments are labels for finding people. A site does two things more: it can
have a number its calls show, and an address that is offered for the phones
put there. Neither changes where a call goes. Removing a site or department
leaves the people and phones on it on none.

A site or department can follow an opening-hours schedule of its own; see
`docs/opening-hours.md`. Hot desking (signing in to a shared desk phone as
yourself) is in `docs/hot-desking.md`.

## Sites

**Directory → Sites** lists the account's offices. **Add a site** and **Edit**
open the same form: a name, a main number for people to read, the number its
calls show, an address and notes. Nothing about calls changes for an account
that has no sites, or whose sites have neither a number nor an address.

### Who and what is on a site

**People and phones** beside a site shows everybody and every phone with a tick
beside those that are there. Tick as many as you like, or everything a search
finds, and save. **Tick the desk phones of the people here** is there because
those are usually exactly the phones at that office. Somebody ticked who is on
another site is moved from it, and the list says which.

One person at a time is under **Edit** beside them, and one phone at a time is
**Site** in the form on the Devices page, which also has a Site column and
finds phones by the name of their site. Moving a person does not move their
phones, or the other way about.

### The number a site's calls show

A call out shows the first of these there is:

1. the number chosen for the line itself;
2. the number of the site the line is on;
3. the account's number.

So a site without one changes nothing, and a line that was given a number of
its own keeps it. It has to be a number of this account; one that later leaves
the account stops being shown and the next in the list is used.

A line is on the site of **the person who holds it**. A line nobody holds (a
lobby, a meeting room), or whose person is on no site, is on the site its phone
is on. If such a line rings
phones at two sites the portal does not guess: the account's number is shown,
and the Sites card says which line it is.

What stays as it was:

- **911 and 933** always send the number and address of the phone they are
  dialled from. A site's number is never used for them.
- **988 and 711** show the site's number, as any other call does.
- `*67` in front of a number hides whatever would have been shown.
- At a [hot desk](hot-desking.md) the number goes with whoever is signed in, so
  their site's, not the desk's.
- A call a line forwards to an outside number shows what that line shows. A
  menu that sends a caller to an outside number shows the account's: a menu is
  on no site. So does a call that somebody passes straight on to an outside
  number; one they talk to first and then join shows their site's.
- Texts are sent from the number somebody was given to text from.

A person's page (**Users**, then the person) says under Caller ID which number
their calls show now, and where it comes from. The caller name (CNAM) belongs
to the number, so a site's calls show the name published for the site's number,
and no company name if none has been published for it (**Phone numbers**).

### A site's address, and 911

**A 911 address belongs to one phone, and a site never sets one.** What a site
has is an address that can be offered. When you put a phone on a site you are
asked, for that phone:

> Is this phone at 50 S Main St, Akron, OH, 44308?

- **Yes, register it there** puts that address on the phone and registers it
  with the carrier, exactly as the 911 address form does. What was typed for the
  phone before (its callback number, the name sent, notes) stays.
- **Keep the address it has** is for a phone that is on the site and somewhere
  else, or on another floor. It is not asked about again unless the phone is
  moved or the site's address changes. It is offered only where that address
  is registered: one that is only saved is not where responders would go.
- **Type another address** opens the phone's own form, which has a button to
  fill in the site's.

There is a question for each phone and no button for all of them, because each
answer is what a dispatcher is told about one phone.

**Until somebody answers, nothing about 911 has changed on that phone.** One
moved from Cleveland to Akron still sends responders to Cleveland, and that is
said in red on the Devices page and listed under **Phones on a site** on the
Emergency (E911) page until it is answered. Correcting a site's address asks
again about the phones there and changes none of them. Taking the phone off its
site, or removing the site, drops the question unanswered: the phone keeps the
address it had.

If the carrier does not accept the site's address, a phone that was registered
keeps its registration and you are told what is wrong. A phone that had none
is left with the address saved and not registered, and says so.

You are not asked about apps, softphones and browser phones, which go about
with the person who has them (their form offers the site's address all the
same), nor about phones that are switched off. A phone whose address is already
the site's is not asked about either, whatever its floor or suite, unless the
site has one of its own.

A site saved before addresses were kept in parts shows the line that was typed.
Fill in the boxes to have it offered.

### In the account's own copy

The download of everything the account holds has the sites in `sites.csv`, with
the number each one's calls show. `users.csv` and `devices.csv` say which site a
person and a phone are on.

### Through the API

| | |
| --- | --- |
| `GET/POST /api/organisation/sites`, `PUT/DELETE …/:id` | `caller_id`, `street`, `unit`, `city`, `state`, `postal_code` and `country` beside `name`, `address`, `main_number` and `notes`. One left out of a `PUT` stays as it is. |
| `PUT /api/organisation/devices` | `{ "device_ids": [3, 4], "site_id": 2 }`, up to 500; `null` takes them off. If one of them is not this account's, none is moved. The answer's `site_checks` are the phones to answer about. |
| `PUT /api/organisation/people` | The same with `user_ids`. |
| `PUT /api/organisation/devices/:id` | `{ "site_id": 2 }`, one phone. |
| `POST /api/e911/:deviceId/site-address` | `{ "answer": "here", "address": "50 S Main St, Akron, OH, 44308" }`, with the address as it was offered, or `{ "answer": "keep" }`. Refused if the site's address has changed since. |
| `GET /api/e911/coverage` | `site_checks`: every phone still to be answered about. |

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
