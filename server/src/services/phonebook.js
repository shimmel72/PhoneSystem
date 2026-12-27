import { createHmac } from 'node:crypto';
import { db } from '../db/index.js';
import { directory } from '../lib/directory.js';
import { dialectOf } from '../lib/phone-dialect.js';
import { decrypt, secretKey } from '../lib/secrets.js';
import { EMERGENCY_ONLY } from '../lib/emergency-only.js';
import { emergencyNumberIn } from '../lib/service-numbers.js';

/**
 * The company directory, on the desk phones.
 *
 * One list per account: its people with a line, and the contacts everybody
 * shares (`shared_contacts`, kept on the Directory page). A name and a number
 * each, and nothing else: no email, no job title, nobody's private number.
 *
 * A phone reads the list from an address its own settings file gives it, in
 * the XML its maker wants. So there are two halves here:
 *
 *   withPhonebook(...)   the few settings that go into a phone's file
 *   bookFor(...)         the list, written for the make that is asking
 *
 * OFF UNTIL SOMEBODY TURNS IT ON, for one account, and until then the file is
 * the file it always was, to the byte. The settings are put in after the
 * template has been rendered rather than named in the templates, for that
 * reason and for a second: a reseller's own copy of a template gets them too.
 *
 *   tenants.phonebook   0  never turned on: nothing is written, nothing answers
 *                       1  on
 *                       2  turned off again: the file takes the settings back
 *                          out, and a phone that has not read it yet is given
 *                          an empty list. A phone keeps what it was told until
 *                          it is told otherwise, so "say nothing" would leave
 *                          it asking for ever.
 *
 *   tenants.phonebook_poly  the same list for Polycom phones, which is a
 *                       question of its own: see polycomBook below.
 *
 * THE PROOF. The address carries the account's token, the phone's MAC and a
 * key made for that one phone, which it can only have read in its own settings
 * file. A password would do as well where the maker has somewhere to put one,
 * and not all of them do -- the GXP21xx has none -- so the key is in the
 * address for every make, and no phone's stored password is touched. A key is
 * worked out, not stored, and changes with the phone's provisioning password.
 *
 * Where each make's names and format come from:
 *
 *   Yealink      SIP-T2/T4/T5 and CP920 Administrator's Guide (V84), Remote Phone Book
 *   Grandstream  XML Phonebook Guide, and the comments in its GRP26xx and GXP21xx
 *                configuration templates for P330 to P333
 *   Snom         service.snom.com: Remote XML Directory, extdir_url and extdir_interval
 *                (firmware 10.1.178 and later; an older one ignores them)
 *   Cisco        multiplatform administration guide, XML Directory Service, and the
 *                IP Phone Services Application Development Notes for the two objects
 *   Polycom      UC Software administrator guide, <MAC>-directory.xml
 *   Fanvil       no published list. The names are the ones the phone writes when
 *                its configuration is exported, as open-source template sets carry
 *                them, which is where the rest of the Fanvil template came from too.
 */

export const BOOK_NAME = 'Company directory';
/** Shared contacts an account may keep. With the people it stays under the 1,000 entries a Snom takes. */
export const MOST_CONTACTS = 500;
const MOST_ENTRIES = 1000;

/* ----------------------------------------------------------- the list -- */

// Characters XML 1.0 cannot carry at all, however they are written.
// eslint-disable-next-line no-control-regex
const NOT_IN_XML = /[\u0000-\u001F\u007F-\u009F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const nameOf = (name) => String(name ?? '').replace(NOT_IN_XML, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);

/** Two parts of a person's name, for the makes that ask for both. A business has one. */
function split({ name, person }) {
  const at = person ? name.lastIndexOf(' ') : -1;
  return at > 0 ? { first: name.slice(0, at), last: name.slice(at + 1) } : { first: '', last: name };
}

/** Everybody the phones show, by name: `{ name, number, person }`. */
export function entriesFor(tenantId) {
  const people = directory(tenantId).flatMap((p) =>
    p.extensions.map((number, i) => ({ name: nameOf(i ? `${p.name} (${number})` : p.name), number, person: i === 0 })),
  );
  const contacts = db
    .prepare('SELECT name, number FROM shared_contacts WHERE tenant_id = ?')
    .all(tenantId)
    .map((c) => ({ name: nameOf(c.name), number: c.number, person: false }));
  return [...people, ...contacts]
    .map((e) => ({ ...e, number: String(e.number).replace(/[^0-9*#]/g, '') }))
    // 911 is dialled by hand. A name for it in a list is a call made by a
    // thumb that slipped, and the list may be on forty phones.
    .filter((e) => e.name && e.number && !emergencyNumberIn(e.number))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.number.localeCompare(b.number))
    .slice(0, MOST_ENTRIES);
}

/* ----------------------------------------------------- one make at a time -- */

const xml = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const document = (...lines) => `${[HEAD, ...lines.flat(3)].join('\n')}\n`;
const nameAndTelephone = (e) => [
  '  <DirectoryEntry>', `    <Name>${xml(e.name)}</Name>`, `    <Telephone>${xml(e.number)}</Telephone>`, '  </DirectoryEntry>',
];

const yealink = (entries) =>
  document('<YealinkIPPhoneDirectory>', entries.map(nameAndTelephone), '</YealinkIPPhoneDirectory>');

const fanvil = (entries) =>
  document('<FanvilIPPhoneDirectory>', entries.map(nameAndTelephone), '</FanvilIPPhoneDirectory>');

const grandstream = (entries) =>
  document(
    '<AddressBook>', '  <version>1</version>',
    entries.map((e) => {
      const { first, last } = split(e);
      return [
        '  <Contact>',
        ...(first ? [`    <FirstName>${xml(first)}</FirstName>`] : []),
        `    <LastName>${xml(last)}</LastName>`,
        '    <Phone type="Work">', `      <phonenumber>${xml(e.number)}</phonenumber>`, '      <accountindex>0</accountindex>', '    </Phone>',
        '  </Contact>',
      ];
    }),
    '</AddressBook>',
  );

// No `complete="true"`, which would be the way to have a colleague who left
// disappear: on most models this goes into the phone's own list, and it would
// take what somebody saved there by hand with it.
const snom = (entries) =>
  document(
    '<tbook e="2" version="2.0">',
    entries.map((e) => {
      const { first, last } = split(e);
      return [
        '  <contact fav="false" vip="false" blocked="false">',
        `    <first_name>${xml(first)}</first_name>`, `    <last_name>${xml(last)}</last_name>`,
        '    <numbers>',
        `      <number no="${xml(e.number)}" type="${e.person ? 'extension' : 'business'}" outgoing_id="0"/>`,
        '    </numbers>', '  </contact>',
      ];
    }),
    '</tbook>',
  );

/** A Cisco takes 32 names in one answer and 100 lines in a menu. */
const CISCO_PAGE = 32;

/**
 * Cisco asks every time somebody opens the directory, and puts `?n=<number>`
 * on the end when it wants the name for one number instead. It puts it there
 * whether or not the address has a "?" already, so a page number in front of
 * it is read up to the first character that is not a digit.
 */
function cisco(entries, { url, query = {} }) {
  const list = (some) =>
    document(
      '<CiscoIPPhoneDirectory>', `  <Title>${xml(BOOK_NAME)}</Title>`, '  <Prompt>Choose a name</Prompt>',
      some.slice(0, CISCO_PAGE).map(nameAndTelephone), '</CiscoIPPhoneDirectory>',
    );
  const wanted = String(query.n ?? '').replace(/\D/g, '');
  if (wanted) {
    // Ten digits of a full number are the number, with or without its 1.
    const tail = (v) => (v.length >= 10 ? v.slice(-10) : v);
    return list(entries.filter((e) => tail(e.number.replace(/\D/g, '')) === tail(wanted)));
  }
  if (entries.length <= CISCO_PAGE) return list(entries);
  const page = Number.parseInt(String(query.page ?? ''), 10);
  if (page > 0) return list(entries.slice((page - 1) * CISCO_PAGE, page * CISCO_PAGE));
  const items = [];
  for (let from = 0; from < entries.length; from += CISCO_PAGE) {
    const some = entries.slice(from, from + CISCO_PAGE);
    items.push([
      '  <MenuItem>',
      `    <Name>${xml(`${some[0].name.slice(0, 20)} - ${some.at(-1).name.slice(0, 20)}`)}</Name>`,
      `    <URL>${xml(`${url}?page=${from / CISCO_PAGE + 1}`)}</URL>`,
      '  </MenuItem>',
    ]);
  }
  return document('<CiscoIPPhoneMenu>', `  <Title>${xml(BOOK_NAME)}</Title>`, '  <Prompt>Choose a range of names</Prompt>', items, '</CiscoIPPhoneMenu>');
}

/**
 * A Polycom's own contact list.
 *
 * It has nowhere to be told an address: at every start it asks the server for
 * <MAC>-directory.xml, and what it is given replaces the contacts on the phone.
 * That includes the ones somebody saved there by hand, which is why this make
 * has a switch of its own. No <sd>: that is a speed-dial position, and would
 * put the first names of the company on the phone's keys.
 */
const polycomBook = (entries) =>
  document(
    '<directory>', '  <item_list>',
    entries.map((e) => {
      const { first, last } = split(e);
      return ['    <item>', `      <ln>${xml(last)}</ln>`, `      <fn>${xml(first)}</fn>`, `      <ct>${xml(e.number)}</ct>`, '    </item>'];
    }),
    '  </item_list>', '</directory>',
  );

const BOOKS = { yealink, fanvil, grandstream, snom, cisco };

/** Whether a phone of this dialect can be told where the list is. */
export const canBeTold = (dialect) => Object.hasOwn(BOOKS, dialect ?? '');

/**
 * What this phone may show. A phone kept for emergency calls only is most
 * often a leaver's: it can ring nobody on the list, and whoever has it is not
 * to go on being told who works here. Empty rather than refused, because a
 * phone that is refused keeps the list it has.
 */
const shownOn = (tenant, device) => (tenant.phonebook === 1 && device?.status !== EMERGENCY_ONLY ? entriesFor(tenant.id) : []);

/** The list for one phone, or null when its make has no form of it here. */
export function bookFor({ tenant, device, dialect, url = '', query = {} }) {
  if (!canBeTold(dialect) || !tenant.phonebook) return null;
  return BOOKS[dialect](shownOn(tenant, device), { url, query });
}

/** The answer to a Polycom's <MAC>-directory.xml, or null where that is not on. */
export const polycomBookFor = (tenant, device) =>
  (tenant.phonebook === 1 && tenant.phonebook_poly === 1 ? polycomBook(shownOn(tenant, device)) : null);

/* -------------------------------------------------- where a phone reads it -- */

/** The key in one phone's address: worked out from what only this server has. */
export function phonebookKey(tenant, device) {
  // Read, not required: a password this key cannot open must not stop the
  // phone's whole file, and one that cannot be read was never told to it.
  let password = '';
  try {
    password = device.provisioning_user ? decrypt(device.provisioning_password) ?? '' : '';
  } catch { /* the file says the same thing in its own way */ }
  return createHmac('sha256', secretKey())
    .update(['phone-book', tenant.provisioning_token, device.id, device.mac_address, password].join('\n'))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Where one phone reads the list, or nothing if there is nowhere.
 *
 * Every make is given a name ending phonebook.xml because one of them insists:
 * a Grandstream is told the folder, and adds that name itself.
 */
export function phonebookUrl(tenant, device) {
  const base = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base || !tenant.provisioning_token || !device.mac_address) return '';
  return `${base}/prov/${tenant.provisioning_token}/${device.mac_address.toLowerCase()}/${phonebookKey(tenant, device)}/phonebook.xml`;
}

/* ------------------------------------------- the settings in a phone's file -- */

/*
 * The last of the places each make has for one, not the first, so a phone
 * somebody has already pointed at a list of their own keeps it. Grandstream
 * and Cisco have one place only.
 */
const SETTINGS = {
  yealink: {
    own: /^\s*(\[[^\]]*\])?\s*remote_phonebook\.data\.5\./m,
    on: (url) => [
      '',
      `## The account's directory, under Directory on the phone. It reads the list again when that is opened.`,
      `remote_phonebook.data.5.url = ${url}`,
      `remote_phonebook.data.5.name = ${BOOK_NAME}`,
      'features.remote_phonebook.enable = 1',
      'features.remote_phonebook.enter_update_enable = 1',
      'directory_setting.remote_phone_book.enable = 1',
      'search_in_dialing.remote_phone_book.enable = 1',
    ],
    off: () => ['', "## The account's directory is no longer sent to phones.", 'remote_phonebook.data.5.url =', 'remote_phonebook.data.5.name ='],
    // After everything else; the file has no end to find.
    put: (body, lines) => `${body.replace(/\n*$/, '\n')}${lines.join('\n')}\n`,
  },
  grandstream: {
    own: /<P33[01]>/,
    on: (url) => {
      const { protocol, host, pathname } = new URL(url);
      return [
        "    <!-- The account's directory, read again every four hours. P330: 1 over http, 3 over https. -->",
        `    <P330>${protocol === 'https:' ? 3 : 1}</P330>`,
        `    <P331>${xml(host + pathname.replace(/\/phonebook\.xml$/, ''))}</P331>`,
        '    <P332>240</P332>',
        '    <!-- Contacts somebody saved on the phone stay on it. -->',
        '    <P333>0</P333>',
      ];
    },
    off: () => ['    <P330>0</P330>', '    <P331></P331>'],
    put: before('</config>'),
  },
  snom: {
    own: /<extdir_url\s[^>]*idx="3"/,
    on: (url) => [
      `    <extdir_name idx="3" perm="">${xml(BOOK_NAME)}</extdir_name>`,
      `    <extdir_url idx="3" perm="">${xml(url)}</extdir_url>`,
      '    <extdir_interval idx="3" perm="">21600</extdir_interval>',
    ],
    // An empty interval is what Snom documents as "never fetched".
    off: () => ['    <extdir_url idx="3" perm=""></extdir_url>', '    <extdir_interval idx="3" perm=""></extdir_interval>'],
    put: before('</phone-settings>'),
  },
  cisco: {
    own: /<XML_Directory_Service_URL[\s>/]/,
    on: (url) => [
      `  <XML_Directory_Service_Name>${xml(BOOK_NAME)}</XML_Directory_Service_Name>`,
      `  <XML_Directory_Service_URL>${xml(url)}</XML_Directory_Service_URL>`,
    ],
    off: () => ['  <XML_Directory_Service_Name></XML_Directory_Service_Name>', '  <XML_Directory_Service_URL></XML_Directory_Service_URL>'],
    put: before('</flat-profile>'),
  },
  fanvil: {
    own: /<xmlContact\s[^>]*index="5"/,
    on: (url) => fanvilContact(url, BOOK_NAME),
    off: () => fanvilContact('', ''),
    // Into the <phone> section the clock is in, because a second section of
    // the same name is something no Fanvil export has ever shown.
    put: (body, lines) =>
      (body.includes('</phone>')
        ? before('</phone>')(body, lines)
        : before('</sysConf>')(body, ['  <phone>', ...lines, '  </phone>'])),
  },
};

function fanvilContact(url, name) {
  return [
    '    <xmlContact index="5">',
    `      <Name>${xml(name)}</Name>`,
    `      <Addr>${xml(url)}</Addr>`,
    '      <UserName></UserName>', '      <PassWd></PassWd>', '      <Sipline>-1</Sipline>', '      <BindLine>-1</BindLine>',
    '    </xmlContact>',
  ];
}

/** Puts lines on their own just before the last `tag`, leaving the rest as it was. */
function before(tag) {
  return (body, lines) => {
    const at = body.lastIndexOf(tag);
    if (at < 0) return body;
    const start = body.lastIndexOf('\n', at) + 1;
    // A tag with something in front of it on its line is split from it there.
    const cut = body.slice(start, at).trim() ? at : start;
    return `${body.slice(0, cut)}${cut === at ? '\n' : ''}${lines.join('\n')}\n${body.slice(cut)}`;
  };
}

const withoutComments = (body, dialect) =>
  (dialect === 'yealink' ? body.replace(/^\s*#.*$/gm, '') : body.replace(/<!--[\s\S]*?-->/g, ''));

/** Whether a template sets the phone's list to somewhere of its own. It keeps it. */
export function hasOwnBook(body) {
  const dialect = dialectOf(body);
  return canBeTold(dialect) && SETTINGS[dialect].own.test(withoutComments(String(body), dialect));
}

/**
 * A rendered file with the account's directory in it, or the same file.
 *
 * The same string comes back, untouched, for an account that never turned
 * this on -- which is every account an update finds.
 */
export function withPhonebook(body, { tenant, device }) {
  if (!tenant?.phonebook) return body;
  const dialect = dialectOf(body);
  if (!canBeTold(dialect) || hasOwnBook(body)) return body;
  const url = phonebookUrl(tenant, device);
  if (!url) return body;
  const { on, off, put } = SETTINGS[dialect];
  return put(body, tenant.phonebook === 1 ? on(url) : off());
}

/* --------------------------------------------------------- for the screen -- */

/** What the setting is, what is in the list, and which phones get it. */
export function phonebookStatus(tenant) {
  const phones = db
    .prepare(
      `SELECT d.id, d.label, d.phonebook_at, m.vendor, m.template
         FROM devices d LEFT JOIN phone_models m ON m.id = d.phone_model_id AND m.status = 'active'
        WHERE d.tenant_id = ? AND d.status IN ('active', 'emergency_only') AND d.kind IN ('desk_phone', 'conference') ORDER BY d.label COLLATE NOCASE`,
    )
    .all(tenant.id)
    .map((d) => {
      const dialect = dialectOf(d.template);
      const how =
        !d.template?.trim() ? 'no_template'
          : dialect === 'polycom' ? 'polycom'
            : !canBeTold(dialect) ? 'not_supported'
              : hasOwnBook(d.template) ? 'own'
                : 'yes';
      return { id: d.id, label: d.label, vendor: d.vendor ?? '', how, read_at: d.phonebook_at };
    });
  const entries = entriesFor(tenant.id);
  return {
    on: tenant.phonebook === 1,
    polycom: tenant.phonebook_poly === 1,
    entries: entries.length,
    // Nothing can be told an address the portal does not have.
    problem: !(process.env.PUBLIC_BASE_URL || '').trim()
      ? 'PUBLIC_BASE_URL is not set in server/.env, so phones cannot be told where the directory is.'
      : !tenant.provisioning_token
        ? 'Turn the provisioning URL on first. It is where the phones read the directory from.'
        : null,
    phones,
  };
}
