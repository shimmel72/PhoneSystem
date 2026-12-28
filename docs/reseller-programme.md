# Reseller programme records

What already existed: the three reseller agreements (docs/legal), the
earning models on each reseller (revenue share, Co-Op, wholesale/markup),
Co-Op payouts with monthly statements, and resellers' own customers.
What was manual or missing, and is now on the **Payouts** page:

- **Agreements signed.** The platform administrator records which agreement a
  reseller signed: the agreement, its version, the date, who signed it for
  them and their title. Each record is kept (a newer version is another
  line), and the reseller sees its own list. Open a reseller, then Payouts.
- **Payout statements as PDF or CSV.** Each Co-Op statement has PDF and CSV
  buttons, for the reseller's own records or an accountant.
- **Wholesale statement.** For a reseller on wholesale (markup) terms, who
  bills its own customers: pick a month and download what is owed to the
  platform, the wholesale cost of everything on its customers' invoices
  issued that month, as PDF or CSV. It is worked out from the invoices as
  they stand and changes no amount; send it, and record payment however you
  take it today.

## Where a reseller is paid, and their tax form

Open a reseller, then **Payouts**. The reseller's own administrators see the
same two cards on their Payouts page. Their technicians do not, even with
pricing access.

**Where payouts are sent**: bank transfer (ACH), wire, or cheque by post, and
the email address that hears about payouts. The portal still sends no money:
this is where you look up where to send it.

- **A change waits three days.** Changed bank details are the usual way this
  money is stolen: somebody gets into the reseller's email or sign-in and puts
  in their own account. So the details from before stay in use for three days,
  the new account number is shown to nobody until then, and a statement is not
  marked paid in that time unless you say it was paid another way. The first
  details you type yourself, for a reseller with none, are used at once.
- **Everybody who knew is told at once**: the payout email address from before
  the change, the reseller's administrators, and your alert address
  (`ALERT_EMAIL`). This email cannot be turned off. If one could not be
  delivered the card says so; ring the reseller. Ring anyway, on a number you
  already have.
- **Cancel the change** on the card puts it back, for you or the reseller.
- **The account number is encrypted** and shown as its last four digits.
  *Show the account number* is for platform administrators and asks for your
  password again. The activity log records each time, and each wrong password.
  Once details are replaced, the old number is erased and its last four kept.
  Left empty in *Change*, it stays the one **in use**: never one that is on hold.

**Tax form**: the signed W-9 (or a W-8 from outside the United States), the
name on it and the tax number. The file is encrypted on the server's disk and
the number in the database. Only a platform administrator can open it, with
their password again. A new form does not remove the one before: payments
made while that one was on file relied on it.

**Email each statement when it is issued** is a switch on the first card, for
the platform to set. It is off for every reseller you already had, and on for
ones you add from now. The email has the amount and a link to the Payouts
page, and nothing attached. It starts with the next statement, never old ones.

**Download payout records** gives a zip of spreadsheets: statements, earnings,
payout details, tax forms on file and agreements. Account and tax numbers are
their last four digits, and the tax form files are not in it. Do this before
deleting a reseller, which deletes all of it.

The tax form files are in `reseller-forms`, beside the database. They are
copied with the recordings when `BACKUP_MEDIA_DIR` is set, and
`scripts/rotate-key.mjs` moves them and the encrypted numbers to a new key.

## What each reseller was paid in a year

**Tax tool**, *Paid to resellers*: the statements marked paid in the year, by
the day they were marked paid, with the name and last four digits from the tax
form, on the page and as CSV. It is what your accountant needs for the 1099s.
The portal does not file or print them. A reseller paid with no form on file
is marked.

This is not the same as *Resellers* on that page, which is what each one's
customers were billed and what was earned on it.

## Your own direct sales

Customers you sold yourself have to belong to some reseller. **Resellers →
Edit → Mark as our own direct sales** says which one is really you. It then:

- earns nothing, and is left out of payouts, statements and *Paid to
  resellers*;
- is treated as yours: its customers see your platform's name on invoices and
  emails, and only the platform bills them.

One reseller can be marked at a time, and none is until you do it, whatever
its name. If it has earnings that were never paid you are told how much
first. They stay in the ledger, and come back if you undo it. Undone on a
later day, a Co-Op reseller earns again on invoices issued from that day.
