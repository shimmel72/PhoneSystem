# Sites, departments and the company directory

**Directory** (in the Phone system menu) lists everybody on an account with a
login or a line: name, job title, department, site, extension, direct number
and email. Everyone on the account can read it, search it, filter it by site
or department, and download it as a spreadsheet.

Account administrators (and your staff, inside the account) can also:

- add, rename and remove **sites** (offices) and **departments** (teams), at
  the bottom of the Directory page;
- press **Edit** beside a person to set their job title, site and department.

A phone can be placed on a site too (API: `PUT /api/organisation/devices/:id`
with `{ "site_id": 3 }`), so phones can be found by office.

These are labels for finding people. They do not change how calls are
routed. **A site's address is not a 911 address**: 911 is set on each phone,
under Emergency (E911), and nowhere else. Removing a site or department
leaves the people and phones on it on none.

Not done yet: separate opening-hours schedules per site or department (the
account still has one schedule, under Settings → Calls), and hot desking
(signing in to a shared desk phone as yourself).
