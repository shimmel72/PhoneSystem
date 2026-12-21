# Opening-hours schedules

An account has one set of opening hours, under **Settings → Calls** (the week,
holidays, the **Open now / Close now** button and where callers go while
closed). That stays the default for everything.

**Opening hours** in the menu adds **schedules**: named weeks for an office, a
team or a line that keeps different hours, such as "Boston office" in Chicago
time or "Support line" open 7am to 10pm every day. Nothing changes until a
schedule is given to something. An account with no schedules gets exactly the
switch configuration it had before.

## What a schedule has

- **A name**, and a **time zone**: empty means the account's (and follows it
  if that changes).
- **The week**: a day ticked is open between the two times, a day not ticked
  is closed. A new schedule starts as a copy of the account's week (weekdays
  9 to 5 if the account has none). Hours cannot run past midnight; close at
  23:59 and open at 00:00 the next day.
- **Holidays and special days**: a date (once, or every year) that is either
  closed all day or open different hours, optionally sending callers
  somewhere of its own. These beat the week.
- **Right now**: *Follow schedule*, *Open now* or *Close now*. This applies
  from the next call, without waiting for the switch to reload.
- **While closed**: a mailbox, menu, person, ring group, queue, AI
  receptionist or "say goodbye and hang up". Empty means the account's
  after-hours setting, including its after-hours announcement.

## Who gets which schedule

A schedule can be given to a **site** or **department** (Opening hours page),
or to a **number**, **menu** or **queue** (on the number's, menu's or queue's
own screen, which shows "Opening hours: …" and where it comes from). A call
to a number follows the **most specific** one:

1. the number's own schedule;
2. the schedule of the menu or queue the number rings;
3. a department's: the department whose main number this is, otherwise the
   department of the person the number rings;
4. a site's, found the same way;
5. the account's hours.

So a schedule set on purpose for one number is never overruled by a broader
one added later. Schedules apply to calls coming in on the account's numbers.
A call that reaches a menu or queue some other way (dialled internally,
transferred, from another menu) is not checked against the hours.

## In what order a schedule decides

The same order as the account's hours, with one extra step at the front:

1. this schedule's own **Open now / Close now**;
2. the account's **Open now / Close now** (so closing the whole account still
   closes everything);
3. a holiday or special day on today's date;
4. the week.

A holiday's date is matched on month and day; the switch cannot tell years
apart, so a dated one-off also applies on that date in later years until it
is removed (as account holidays always have).

A schedule that sends nobody anywhere while closed (no destination of its
own, none on the account, no holiday with one) changes nothing for its
numbers, exactly as the account's hours without an after-hours destination
change nothing.

## Who is open now

The top of the Opening hours page shows, for the account, every schedule and
every site and department, whether it is open now, in its own time zone, and
why ("Monday 08:00–16:00", "Christmas: closed all day", "Held closed with
this schedule's button"). Everyone on the account can see it; only account
administrators (and staff inside the account) can change schedules.

## Activity log

`schedule.created`, `schedule.changed`, `schedule.removed` (with how many
things followed it), `schedule.hours_set`, `schedule.holiday_added`,
`schedule.holiday_removed`, `schedule.override`, `schedule.assigned`.

## How it is built

- Tables `schedules`, `schedule_hours`, `schedule_holidays`; a `schedule_id`
  column on `sites`, `departments`, `dids`, `ivrs` and `queues` (cleared
  when the schedule is removed).
- `server/src/services/schedules.js` decides which schedule applies
  (`scheduleFor`) and whether it is open (`openAt`), mirroring the switch.
- The switch gets `[hours-<account>-s<id>]` and `[afterhours-<account>-s<id>]`
  per schedule; a number's dialplan calls those instead of
  `[hours-<account>]`. The buttons are Asterisk database keys
  `nightmode/schedule-<id>`, next to the account's `nightmode/tenant-<account>`.
- API: `/api/schedules` (list, create, change, remove; `/:id/hours`,
  `/:id/holidays`, `/:id/override`; `/assign`; `/now`; `/applies`).
