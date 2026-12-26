# Setting up new accounts

## The setup checklist

An account's administrators (and staff inside the account) see **Getting set
up** at the top of the home page: the account's connection to the telephone
network (its carrier trunk), phone numbers, people and their lines, phones, a
911 address on every phone, who is told when somebody dials 911, voicemail,
where calls go, opening hours, and a 933 test call. An account that is moving
numbers from another carrier also sees whether each transfer has a date. Each item ticks itself off when it is done, wherever it was done,
and the card disappears once all are. **Hide** puts it away in that browser.

## Importing people and phones from a spreadsheet

**Users → Import from a spreadsheet**, inside the account:

1. **Download the template.** One row per person: name, email, role (`user`
   or `admin`), extension, the spare number to give them, the plan (blank
   means the account's default), and optionally their desk phone (a name,
   the kind, its MAC address, its make and model as the Devices page
   lists them, and its serial number). The serial number is needed for makes
   whose phones cannot be registered without it, such as Yealink, where it is
   on the sticker under the phone and shown in the phone's menu as the Machine
   ID; leave it blank for the rest. Make that column text in the spreadsheet
   program, or it will round a long serial number.
2. **Choose the file and press Check the file.** Nothing changes yet. Every
   row is listed with what will happen to it, or with every problem found
   (a number the account does not have, an extension already used, a MAC on
   another account, a phone with no serial number that needs one, more people
   than the account has subscriptions left, a line repeated in the file...).
3. **Import.** It runs on the server and the dialog shows how far it has
   got; closing the dialog does not stop it, and a second import on the same
   account waits until the first has finished. Only the rows that passed are carried out, through the same
   rules as the Users and Devices pages. Each new person is sent the welcome
   email to set their password. Each row is all or nothing: if the person,
   the line or the phone is refused, what the row had made is taken away
   again and the row says why. Running the same file again changes nothing:
   people, lines and phones already there are left as they are, and a person
   whose line or phone is missing gets it.

The numbers must already be on the account (Phone numbers) before the import
hands them out.

## Emails when a port changes stage

**Settings → System → Customer notices** (platform administrator): turn on
"Email an account's administrators each time a number transfer changes
stage". Off until you turn it on.

## Self-service sign-up

Off until you turn it on, in the same card:

1. Choose the reseller new sign-ups belong to.
2. Turn on "Let businesses open an account themselves". The sign-in page then
   shows **Open an account**.

Sign-up needs `PUBLIC_BASE_URL` set and email working: the business is
emailed a link to confirm its address, and its login works only once that is
followed. A sign-up not confirmed within a day is removed, so nobody can hold
an address that is not theirs.

A business that signs up gets a **trial** account with one administrator
login and room for three people, and until you have checked it: it **cannot
call outside numbers** (911, 933, 988 and 711 are never blocked), cannot add
logins or use the spreadsheet import (each new login sends an email), and
cannot take numbers from its reseller's stock. Waiting sign-ups are listed at the top of
**Traceback & trust**. To approve one: Accounts → find it → Edit → Know your
customer → add the business identifier → **Mark verified**. That lifts the
sign-up restriction (and only that one: a restriction for an unpaid bill
stays).

The account gets its own carrier trunk when its address is confirmed, like any
other new account, and approving one that has none makes it. Until it is
approved the trunk carries 911, 933, 988 and 711 and nothing else. An account
opened from an accepted quote gets its trunk as it is opened.
