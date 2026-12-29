# Accessibility statement

How well the portal can be used with a keyboard, a screen reader, or weak
sight, what does not work yet, and how to report a problem. **It is our own
statement and not a certificate**: nobody outside has checked it.

Give it to a customer who asks. Before you do, fill in the contact at the end,
and check it still describes what you run: it was last measured in **December
2026**.

## What we aim for

The Web Content Accessibility Guidelines (WCAG) 2.2, level AA. **The portal
meets it in part.** What is known to fall short is listed below.

## What was checked, and how

- Every page in the menu, as a platform administrator, a reseller administrator
  and an account administrator, and the sign-in, sign-up and status pages: light
  and dark, at 1300 and at 390 pixels wide.
- 46 dialogs behind their buttons, opened, used and closed with the keyboard
  alone.
- The contrast of every piece of text on those pages and in those dialogs,
  measured from the colours the browser draws.
- Names, roles, headings and landmarks, with an automatic checker (axe-core
  4.10). It finds about half of what can be wrong. What it does not find was
  looked for by hand in the places above and nowhere else.

**Not done:** nobody who uses a screen reader every day has tried it, and it was
not run with one (NVDA, JAWS, VoiceOver). It was checked in Chromium only.

## What works

- Everything in the menu can be reached and used with the keyboard. **Skip to
  the page**, the first stop on every page, goes past the menu.
- A dialog takes the keyboard when it opens, keeps it until it closes, closes
  with Escape, and gives it back to the button that opened it.
- Every page has a title and a main heading of its own. Fields and buttons have
  names that are read out. Messages, errors and incoming calls on the browser
  phone are read out as they come.
- Text has a contrast of at least 4.5 to 1 in light and dark. The exception is
  the orange half of the Skyway name, which is a logo.
- A status is always a word as well as a colour. Where there is room for a sign
  alone (who is available, in the list of conversations in Team chat and at the top
  of a page on a phone), each state has a shape of its own, and the words are read
  out and shown on pointing at it.
- **Team chat.** The messages are a log that a screen reader reads out as they
  come, each with who wrote it. Every message has one button for what can be done
  with it, reached with the Tab key and used with the arrow keys. A conversation
  open on a phone, where the page's heading is not shown, has one that is read out.
- Pages fit a screen 320 pixels wide, which is also what a page magnified four
  times on a 1280 pixel screen has. Three administrator pages do not quite.
- 711 reaches the relay service from every phone, and voicemail and
  recordings can be written out where the account has that switched on.

## What does not

| What | Who it is in the way of | WCAG |
|---|---|---|
| The figures on a chart appear under the mouse only. The chart has a name, and no table of its figures | Keyboard, screen reader | 1.1.1, 2.1.1 |
| In lists, buttons such as **Edit** are called the same in every row. The row has to be read to know whose it is | Screen reader | 2.4.4 |
| A field with a mistake says so in words, and is not marked as wrong in the way a screen reader looks for | Screen reader | 3.3.1 |
| On a phone, the menu opens before the button in the reading order, so it is reached by going back | Keyboard, screen reader | 2.4.3 |
| Plans, Security and the activity log scroll sideways a little on a 320 pixel screen | Magnification | 1.4.10 |
| Short messages at the bottom of the page leave after four seconds | Slow readers | 2.2.1 |
| Invoices, statements and faxes as PDF have no tags | Screen reader | 1.3.1 |
| Recordings have no captions while they play. A transcript is made on request, where it is switched on | Deaf | 1.2.1 |
| Escape inside a sound player belongs to the player. **Close** and the Tab key work | Keyboard | none |
| Real-time text (RTT) and TTY tones are not supported on calls. Use 711, or texting | Deaf, speech | none |
| Team chat on a screen 320 by 600 pixels: the block about notices leaves room for about one conversation in the list, which scrolls | Magnification | 1.4.10 |
| During a browser phone call on a wide screen, the call in the corner covers the Details button of a conversation. It is there again when the call ends | Keyboard, mouse | none |

Desk phones are made by others. Yealink, Poly and the rest publish their own
statements: ask for the one for the model.

## If something is in your way

Tell us what you were trying to do, on which page, and what you use (which
browser, screen reader or magnifier). We answer within ____ working days, and we
do the thing for you by phone or email in the meantime.

- Name or department: ____
- Telephone: ____ (711 relay calls welcome)
- Email: ____
- Post: ____

---

## For the operator

**A report in the usual form.** A customer who buys for a government or a school
asks for a "VPAT". That is a blank form from the
[ITI](https://www.itic.org/policy/accessibility/vpat) (version 2.5Rev, April
2025); filled in it is called an Accessibility Conformance Report. The table
above says what goes under "Partially Supports", with the numbers the form uses.
What was not checked is "Not Evaluated" where the form allows it, and otherwise
has to be checked first. Nobody approves or certifies these reports, so do not
say that anybody has.

**The FCC certificate due April 1.** The law wants a provider's records of its
efforts on accessibility kept, and an officer to certify each year that they
are: [47 CFR 14.31](https://www.law.cornell.edu/cfr/text/47/14.31). The records
are what you did to ask people with disabilities, what the accessibility
features are, and what works with their equipment. This page is the second of
the three. The first is yours to do: ask two or three people and write down what
they said. The date is on the **Filings** page. Ask your counsel whether it
applies to you.

**Keep it true.** Do the check again when pages are added, and change the date
at the top.
