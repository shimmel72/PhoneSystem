# Calling from web pages: the browser extension

A person who works in a browser all day, in a CRM, a supplier's site or a web
mail, can call a number on the page they are looking at. They press it, their own
phone rings, they pick it up, and the number is called. The same extension can
show who is calling while their phone rings, also when the portal is not open.

It is for **Chrome, Edge and other browsers made from Chromium**, version 120 or
newer. There is none for Firefox or Safari.

Where a company works in Microsoft Teams, its tab in Teams connects with the same
code and calls the same way, in any browser and in the Teams app itself
([teams.md](teams.md)).

It is off for every account until one of its administrators switches it on, and
nothing has to be set on the server.

## 1. Switching it on (an administrator of the account)

**Settings → Calls → Calling from web pages.** The same card lists every
connected browser with whose it is, and ends any of them. Switching it off ends
all of them at once, and switching it on again brings none back.

A full administrator of the platform can do the same for an account. Staff with
the Support role see the card and can disconnect one browser, for a laptop that
was lost; they cannot switch it on or off, or make a code
([platform-roles.md](platform-roles.md)). The same goes for a reseller's
administrators and technicians on their customers' accounts: the switch is the
customer's.

It is not offered to an account that holds health information: who rings a clinic
would show on whatever screen the browser is on. Nor to a self-service sign-up
nobody has checked yet.

## 2. Connecting a browser (each person)

Under **Settings → You**, or **Password and sign-in** on the page of somebody who
only has a phone: **Connect a browser**.

1. **Install the extension.** *Download it* there gives a zip file with your
   portal's name and address in it. Unpack it into a folder that stays where it is,
   open `chrome://extensions` (`edge://extensions`), switch on **Developer mode**,
   press **Load unpacked** and choose the folder. The extension opens a page of its
   own.
2. **Type in the code.** *Make a code* shows eight characters that work once, for
   ten minutes. The browser asks whether the extension may talk to your portal:
   **Allow**.

For somebody who has no page of their own in the portal, an administrator of the
account makes the code on the card above and gives it to them. Staff of yours or
a reseller's cannot: whoever uses the code can place that person's calls.

## 3. Calling

- **Anywhere:** mark a number, press the right mouse button, **Call**. This needs
  no permission for the page.
- **On a site used often:** press the extension's button beside the address bar and
  tick **Always on this site**. The browser asks once, for that site. From then on
  its numbers are underlined with dots: press one, then **Call**. Links that the
  site made for telephone numbers call with one press. **Show them now** does the
  same once, for the page in front.
- **By hand:** the extension's button has a field to type a number in, and the last
  five numbers called from there.

Their own phone rings first. The call is an ordinary call of their line: its
limits, its caller ID, its recording, its price, and the same record in Call
history. Somebody with several phones can choose one in the extension.

A number outside the United States and Canada, one in the Caribbean behind +1, or
one that callers pay extra for, is asked about first, in a window of the
extension's own.

**911 is never dialled from here**, nor 933, 988, 711 or any other short number,
in whatever way it is written. The phone that would ring may not be the one in
front of the person. The extension does not offer it, and the portal refuses it.

What is taken for a number: one written the way people write them, with spaces,
dots, hyphens or brackets, or with a + in front. Ten digits in one piece are left
alone, because an order or an invoice number looks the same; mark it and use the
right mouse button. Dates and card numbers are left alone too, and so is whatever
is in a field, a button or another link.

## 4. Who is calling

**Show who is calling while my phone rings**, in the extension's button. Off until
the person ticks it. A notice of the computer's own shows the number, the name from
the account's Directory, and the contact in HubSpot, Zoho CRM, Salesforce or Zendesk if the
company connected one, with a button to open it. It goes when the ringing stops. It
answers nothing. The rules are those of
[Who is calling](integrations.md#who-is-calling) in the portal: only the person's
own lines, and nothing of a call with 911 or a dispatcher ringing back.

It appears over other windows, and on some computers on the locked screen. That is
a setting of the computer's.

While it is ticked, the browser holds one live connection open all day. At most two
thirds of the server's connections go to these browsers, so that pages of the
portal always find one: 200 of 300 as installed. If more people use it, raise the
number as [live-connection.md](live-connection.md#how-many) says. Whoever finds none
free can still call; only the notice is missing.

## What a connected browser can do, and what it cannot

It holds a key of its own, not a login. The key does four things: say whose it is
and which phones they have, ring one of those phones to call a number, say how that
call went, and tell of calls ringing that person. Every other address of the portal
turns it away. It reads no call history, no voicemail, no recording, no directory
and no setting, and it cannot name another person's phone.

Whoever sits at that browser can place calls from that person's phone, but has to
pick that phone up to speak. **Do not connect a browser several people share.**

The key is shown to no one. The server keeps a fingerprint of it, and the browser
keeps the key where web pages cannot read it. It ends when:

- the person or an administrator of the account disconnects the browser,
- the person's password changes, whoever changes it,
- the person presses *Sign out everywhere else*, or their login is switched off or
  deleted,
- the account switches the feature off,
- the browser has not been used for 90 days.

A suspended account's browsers are refused until the account is back. One person
can have eight browsers. The limits of calling from the portal, 10 a minute and 200
a day, are per person, whether from the portal or from any of their browsers.

Codes made, browsers connected and disconnected, and each call, with the browser it
was asked from, are in the activity log.

## What it reads and what it sends

It asks for no web site when it is installed. It runs on the sites somebody ticks
and on no other. The browser words that question as *Read and change your data on
that site*; it has no milder one. On such a site it looks for telephone numbers in
the text. What it reads stays in the browser: the only thing that is ever sent is
the number a person pressed, and only to their own portal. Not the page, its
address, its title or the other numbers on it. It loads nothing from anywhere, and
measures nothing.

A web page cannot press a number by itself: only a person's own click counts. A page
on a ticked site could still write one number and mean another in a link. It would
ring the person's own phone, and they see the number there and in the extension.

## Handing it out to a whole company

Loading a folder is for trying it, or for a handful of people. The browser reminds
them now and then that it is in developer mode, and a new version means downloading
and unpacking it again into the same folder. For more people:

- **A store.** Publishing in the Chrome Web Store or Edge Add-ons is up to you and
  has not been done. It needs an account of yours there, a one-time fee at Google,
  a privacy statement, and their review. The section above answers what they ask.
  Make the file with the name you want and without an address, so that it fits every
  portal:

  ```
  npm run build:extension -- --name "Your company"
  ```

- **Your customers' own IT** can give an extension from a store to every computer
  they manage.

The file is made from the folder `extension/` as it stands. Nothing is compiled, so
what is in there is what runs.

## If something is wrong

| What they see | Why |
| --- | --- |
| "An administrator of your account has not switched this on" | Step 1. |
| "That code is not right, or it has run out" | Codes work once and for ten minutes. Making a new one ends the one before. |
| "Too many wrong codes from this address" | Twenty wrong ones within an hour, from one office. Wait an hour. |
| "Nothing answered at that address" | The portal's address is mistyped, or not reachable from that computer. It has to start with `https://`. |
| "This browser is not connected any more", and a ! on the button | It was ended: see the list above. A new code connects it again. |
| "Reload this page to call from it" | The extension was updated or taken away while the page was open. |
| No numbers are underlined | The site is not ticked, the number is in one piece, or it is in a link or a field. Use the right mouse button. |
| No notice when the phone rings | It is not ticked, or the computer hides notices of the browser (Do not disturb, Focus). |

## For whoever works on it

The key: `server/src/lib/calling-browsers.js`. What it opens, and the portal's side:
`server/src/routes/click.js`. The extension: `extension/`, plain files. The tests:
`server/test/click-tokens.test.js`, which among other things tries the key on every
route the server has.
