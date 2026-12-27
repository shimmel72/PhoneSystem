# Hot desking

A **hot desk** is a shared desk phone that anybody on the account can sign in
to. Signed in, the phone rings for that person and calls out as them, with
their caller ID and their voicemail light, until they sign out. Their own
phone, if they have one, goes on ringing too.

It is **off for every account** until an account administrator turns it on
under **Hot desks** in the menu. An account that has not turned it on, or has
no hot desk phones, gets exactly the switch configuration it had before.

## Signing in and out

| On a hot desk phone | What happens |
| --- | --- |
| Dial **`*60`**, then your extension and **#**, then your voicemail PIN | You are signed in. You hear "logged in". |
| Dial **`*61`** | Whoever is signed in is signed out. You hear "logged off", or an error tone and "I'm sorry, please try again" if the portal did not do it. |
| Sign in at another hot desk | You are signed out of the first one. One desk per person. |

The switch itself checks the PIN (three tries per call). The PIN must be the
one for the extension's **own** voicemail box: a shared mailbox that happens to
have the same number (a "Sales" box, say) cannot sign anybody in. You hear
"logged in" only once the portal has actually signed you in; if it refuses
(locked, your own desk's line, no mailbox of your own) or does not answer
within a few seconds, you hear an error tone and "goodbye" instead. The phone's screen
shows the person's name once it fetches its settings again, which the portal
asks it to do straight away; calls follow the person within a few seconds
either way.

An administrator can also sign a phone out from **Hot desks**, and can set a
time (in the account's time zone) when **everybody is signed out
automatically**, for example 18:00. People are also signed out (within a
minute) when their line is removed or switched off, when the phone stops
being a hot desk, is switched off, or loses its own line or its registered
911 address, and when hot desking is turned off.

### Wrong PINs

After **5 sign-in calls in a row** for one extension without the right PIN,
that extension cannot sign in to any hot desk for **30 minutes**. The phone
then hears an error tone and "goodbye" before any PIN is asked for. The lock
is listed under **Hot desks → Locked extensions** with an **Unlock now**
button, and it is in the activity log (`hotdesk.locked`). A right PIN clears
the count.

Things to know about the lock:

- The portal decides, not just the switch: a locked extension's call ends
  before any PIN is asked for, and if the portal cannot be reached nobody can
  sign in at all (rather than guess PINs freely).
- Anybody at a hot desk can lock any extension for 30 minutes by dialling
  wrong PINs for it. An administrator can unlock it at once.
- The voicemail PIN is now also a hot desk password. It can also be tried by
  calling into the mailbox (`*98`), which has a count and a lock of its own
  (docs/outbound-ceiling.md, *Voicemail PIN guessing*), so make
  sure people on an account with hot desking use PINs that are not easy to
  guess (not 1234, not their extension).

## 911

**911 stays with the phone, not the person.** A hot desk keeps its own line,
its own registered 911 address, the name the carrier was given and its own
callback number, whoever is signed in:

- A phone **cannot be signed in to at all** until it has its own registered
  911 address (Emergency (E911) in the menu). The Hot desks page says so in
  red on that phone, and `*60` on it says the code is not available.
- A 911 call from a signed-in hot desk sends the phone's address and the
  phone's callback number, exactly as when nobody is signed in. Nothing on the
  911 screens changes and nothing asks for the phone to be registered again.
- The phone's **own line keeps ringing the phone while somebody is signed
  in**. That is where the 911 callback number rings, so a dispatcher calling
  back after a dropped call reaches the desk the call came from.

Because of that last point, give each hot desk a line of its own (for example
"Hot desk 1", extension 190, with nobody's name on it) rather than making
somebody's personal phone a hot desk: their calls would ring at the desk
while somebody else sits there.

The Hot desks page shows, for every hot desk, its 911 address and the number
a dispatcher would call back.

## Login keys on the phone

| Phone brand (template) | Sign-in key | How to sign in |
| --- | --- | --- |
| Yealink | Yes | Key or `*60` |
| Fanvil | Yes | Key or `*60` |
| Polycom | No (its key list only carries keys with a lamp) | `*60` |
| Grandstream | Yes, once the phone's model is known | Key or `*60` |
| Snom | No (the template writes no programmable keys) | `*60` |
| Cisco | No (the template writes no programmable keys) | `*60` |

On Yealink, Fanvil and Grandstream, add the keys under **Devices → (the phone) → Keys**:
**Hot desk: sign in** and **Hot desk: sign out**. They dial `*60` and `*61`.
The phones' own built-in "hot desking" menus are not used: they replace the
SIP account on the handset, and this platform keeps one account per phone.

## What follows the person, and what stays with the phone

| Follows the person signed in | Stays with the phone |
| --- | --- |
| Caller ID on outbound calls | 911 address, name and callback number |
| Calls to their extension ring it | Its own line also rings it |
| Their voicemail light | Its programmable keys |
| Their call recording setting and pickup groups | Its SIP login and provisioning file |
| `*72`/`*78` and the other phone codes change their line | |

## Activity log

`hotdesk.settings_changed`, `hotdesk.phone_added` / `phone_removed`,
`hotdesk.signed_in` (with the person as the actor), `hotdesk.signed_out` (with
why: the code, an administrator, the automatic time, a line removed),
`hotdesk.sign_in_refused`, `hotdesk.locked`, `hotdesk.unlocked`.

## How it is built

- Columns: `tenants.hotdesk_enabled` (0), `tenants.hotdesk_signout_time` ('');
  `devices.hotdesk` (0), `devices.hotdesk_extension_id` (the signed-in line,
  cleared if that line is deleted), `devices.hotdesk_signed_in_at`. Table
  `hotdesk_attempts` for the lockout.
- `devices.extension_id` is **never changed** by signing in: the phone's 911
  identity is read from it (`server/src/services/e911.js`).
- The switch renders the phone's endpoint with the signed-in line (caller ID,
  mailbox), and both lines ring it (`lib/ring-set.js`, `services/asterisk.js`).
- `*60` / `*61` are rendered only for an account with hot desking on and a hot
  desk phone. The dialplan raises a `HotDesk` manager event; the portal does
  the sign-in (`server/src/services/hotdesk.js`) and writes its answer to
  Asterisk's database (`hotdesk/<account>/result-<phone>`), which the call
  waits for before asking for the PIN and before saying "logged in". The lock is written to
  Asterisk's own database (`hotdesk/<account>/lock-<extension>`), so it works
  at once, without waiting for a configuration reload.
- A sweep every minute does the automatic sign-outs.
