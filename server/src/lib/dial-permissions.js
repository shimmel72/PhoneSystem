import { internationalHeld } from '../services/trust.js';
import { SERVICE_NUMBERS } from './service-numbers.js';

/**
 * Where an account is allowed to dial.
 *
 * "Block international" sounds like one rule and is three, because the North
 * American Numbering Plan does not line up with what anybody means by
 * "domestic". A call to Jamaica is dialled `1 876 …` -- eleven digits, no
 * `011`, indistinguishable from a call to Denver at the keypad -- and it is
 * international, expensive, and the single most common destination for toll
 * fraud on a compromised PBX. Blocking `011` alone and calling it done leaves
 * the door that gets used.
 *
 * So three gates:
 *
 *   1. `011…` and `+<not 1>` -- ordinary international dialling.
 *   2. `+1` into a NANP country that is not the United States -- Canada, the
 *      Caribbean, and the territories. Same cost exposure, no `011` to catch.
 *   3. Premium and pay-per-call ranges. Not international at all, and blocked
 *      separately for that reason: turning international on later must not
 *      quietly turn 1-900 numbers on with it.
 *
 * What counts as "not international" here is decided by the rate deck, not by
 * geography or sentiment. The United States deck covers the 48 states, Alaska,
 * Hawaii, toll-free and the US Virgin Islands. **Canada and Puerto Rico are
 * not in it.** However domestic they feel, there is no priced rate for them,
 * and selling unlimited calling to a destination whose cost you do not know is
 * the mistake this whole area exists to prevent. Add the area codes to
 * NANP_ALLOWED once you hold a deck that prices them.
 */

/**
 * US toll-free codes, dialled +1 8XX: free to the caller, domestic by any
 * reading. Another country's freephone numbers are not these and stay behind
 * the international gate, off by default. 800, 833,
 * 844, 855, 866, 877 and 888 are the ones in service; 822, 880-887 and 889
 * are reserved for toll-free and not yet opened, so they stay out until they
 * are -- the same allow-list rule as everything below.
 */
export const TOLL_FREE_AREA_CODES = ['800', '833', '844', '855', '866', '877', '888'];

/**
 * NANP area codes this platform treats as domestic.
 *
 * Deliberately an allow-list rather than a block-list. New area codes are
 * assigned every year, and a block-list silently admits each one as domestic
 * the day it is created -- which is the wrong direction for a rule whose
 * failure mode is an unpriced call. An allow-list refuses the unknown, which
 * is a support call rather than a bill.
 *
 * US 50 states + DC, plus the US Virgin Islands, which the deck prices at
 * 4.5c/min. Every other NANP code -- Canada, Puerto Rico, Guam, the Caribbean
 * -- is treated as international until a deck prices it.
 *
 * Checked against the numbering plan administrator's own report,
 * https://reports.nanpa.com/public/npa_report.csv, file date 25 December 2026:
 * every geographic code it lists as assigned to a state or DC is here,
 * overlays included, and so are the three it lists as assigned and not yet in
 * service (451 North Carolina, 565 Georgia, 761 Kentucky) so that the day one
 * opens is not the day a customer cannot ring it. Sixteen were missing, 771 in
 * Washington DC and 861 in Illinois among them. An area code left out is a
 * customer who cannot make an ordinary call, so read that report again when
 * this list is touched; test/dial-permissions.test.js holds a copy of it.
 */
export const NANP_ALLOWED = [
  // Alabama through Wyoming, the 50 states and DC.
  '205', '251', '256', '334', '483', '659', '938', // AL
  '907', // AK
  '480', '520', '602', '623', '928', // AZ
  '327', '479', '501', '870', // AR
  '209', '213', '279', '310', '323', '341', '350', '357', '369', '408', '415', '424', '442',
  '510', '530', '559', '562', '619', '626', '628', '650', '657', '661', '669', '707', '714',
  '738', '747', '760', '805', '818', '820', '831', '837', '840', '858', '909', '916', '925',
  '949', '951', // CA
  '303', '719', '720', '748', '970', '983', // CO
  '203', '475', '860', '959', // CT
  '302', // DE
  '202', '771', // DC
  '239', '305', '321', '324', '352', '386', '407', '448', '561', '645', '656', '689', '727',
  '728', '754', '772', '786', '813', '850', '863', '904', '941', '954', // FL
  '229', '404', '470', '478', '565', '678', '706', '762', '770', '912', '943', // GA
  '808', // HI
  '208', '986', // ID
  '217', '224', '309', '312', '331', '447', '464', '618', '630', '708', '730', '773', '779',
  '815', '847', '861', '872', // IL
  '219', '260', '317', '463', '574', '765', '812', '930', // IN
  '319', '515', '563', '641', '712', // IA
  '316', '620', '785', '913', // KS
  '270', '364', '502', '606', '761', '859', // KY
  '225', '318', '337', '457', '504', '985', // LA
  '207', // ME
  '227', '240', '301', '410', '443', '667', // MD
  '339', '351', '413', '508', '617', '774', '781', '857', '978', // MA
  '231', '248', '269', '313', '517', '586', '616', '679', '734', '810', '906', '947', '989', // MI
  '218', '320', '507', '612', '651', '763', '924', '952', // MN
  '228', '471', '601', '662', '769', // MS
  '235', '314', '417', '557', '573', '636', '660', '816', '975', // MO
  '406', // MT
  '308', '402', '531', // NE
  '702', '725', '775', // NV
  '603', // NH
  '201', '551', '609', '640', '732', '848', '856', '862', '908', '973', // NJ
  '505', '575', // NM
  '212', '315', '329', '332', '347', '363', '465', '516', '518', '585', '607', '624', '631',
  '646', '680', '716', '718', '838', '845', '914', '917', '929', '934', // NY
  '252', '336', '451', '472', '704', '743', '828', '910', '919', '980', '984', // NC
  '701', // ND
  '216', '220', '234', '283', '326', '330', '380', '419', '436', '440', '513', '567', '614',
  '740', '937', // OH
  '405', '539', '572', '580', '918', // OK
  '458', '503', '541', '971', // OR
  '215', '223', '267', '272', '412', '445', '484', '570', '582', '610', '717', '724', '814',
  '835', '878', // PA
  '401', // RI
  '803', '821', '839', '843', '854', '864', // SC
  '605', // SD
  '423', '615', '629', '729', '731', '865', '901', '931', // TN
  '210', '214', '254', '281', '325', '346', '361', '409', '430', '432', '469', '512', '621',
  '682', '713', '726', '737', '806', '817', '830', '832', '903', '915', '936', '940', '945',
  '956', '972', '979', // TX
  '385', '435', '801', // UT
  '802', // VT
  '276', '434', '540', '571', '686', '703', '757', '804', '826', '948', // VA
  '206', '253', '360', '425', '509', '564', // WA
  '304', '681', // WV
  '262', '274', '353', '414', '534', '608', '715', '920', // WI
  '307', // WY
  // Priced in the United States deck at 4.5c/min.
  '340', // US Virgin Islands
  // Toll-free, which the United States deck prices (see the top of this
  // file) and which was missing from this list -- so with international
  // dialling off, the default, every 800 and 888 number was refused as if it
  // were abroad. Plenty of businesses are reachable only by one.
  ...TOLL_FREE_AREA_CODES,
  // United States Government: in practice one number, 710-627-4387, which is
  // how the emergency-priority calling cards given to hospitals, utilities
  // and public safety are used. It costs the caller nothing.
  '710',
];

/**
 * Ranges that are never dialled without somebody deciding to.
 *
 * Premium rate and pay-per-call. Not international -- these are US numbers --
 * so they are blocked on their own gate, because enabling international later
 * must not quietly enable these along with it. There is no ordinary business
 * reason for a desk phone to reach one, and there is an obvious fraudulent
 * one: the fraudster owns the premium number and is paid by the minute for
 * every call your customer's compromised extension makes to it.
 */
export const PREMIUM_AREA_CODES = ['900', '976'];

/**
 * Whether this account may dial outside the allow-list.
 *
 * Switched on per account, and then held back while the operator requires
 * new accounts to be verified before they dial abroad and this one is not
 * yet -- see internationalHeld() in services/trust.js. Accounts that existed
 * before that hold was turned on are never held.
 */
export const internationalAllowed = (tenant) =>
  Boolean(tenant?.international_enabled) && !internationalHeld(tenant) && !tollBlocked(tenant);

/**
 * Whether this account may dial premium ranges. Separate, and off by default.
 * Held back, like international, while the account is blocked for passing
 * its daily limit.
 */
export const premiumAllowed = (tenant) => Boolean(tenant?.premium_enabled) && !tollBlocked(tenant);

/**
 * Blocked for passing its daily international and premium limit
 * (services/toll-guard.js) until somebody unblocks it. It switches these two
 * gates off and nothing else; an account that is not blocked answers exactly
 * as before, so its configuration renders unchanged.
 */
export const tollBlocked = (tenant) => Boolean(tenant?.toll_blocked_at);

/**
 * Stopped from calling outside numbers for passing its daily limit on all of
 * them (services/spend-guard.js), until somebody lets it go on. It stops
 * ordinary outside calls and faxes: not 911, 933, 988 or 711, which are
 * looked at by nothing, and not a toll-free number, which costs nothing.
 */
export const spendBlocked = (tenant) => Boolean(tenant?.spend_blocked_at);

/** A REGEX() body matching a US toll-free number. See nanpAllowedRegex for how it has to be written. */
export const tollFreeRegex = () => `^[+]1(${TOLL_FREE_AREA_CODES.join('|')})[0-9]{7}$`;

/** Whether a stopped account may not ring this +E.164 number. */
export const stoppedFrom = (tenant, e164) => spendBlocked(tenant) && !new RegExp(tollFreeRegex()).test(String(e164));

/**
 * The public services a stopped account still reaches, as [outbound] has them:
 * 911, 933, 988 and 711 with the + or the +1 a number may carry, and the free
 * community lines as dialled.
 */
const NEVER_STOPPED = new Set(
  SERVICE_NUMBERS.flatMap(({ number: n, handling }) =>
    handling === 'through' ? [n] : handling === 'first' && n.length === 3 ? [n, `+${n}`, `+1${n}`] : [],
  ),
);

/**
 * Whether calls sent on to this number have been stopped for the whole
 * account: held for an unpaid bill, or past its daily limit. Not what a number
 * is refused for by itself, which somebody chose and which does not come and go.
 */
export const sendingOnStopped = (tenant, e164) =>
  !NEVER_STOPPED.has(String(e164)) && (Boolean(Number(tenant?.calling_restricted)) || stoppedFrom(tenant, e164));

/**
 * An Asterisk REGEX() body matching a +1 number in an area code that *is*
 * allowed. The dialplan refuses what does not match, so a newly assigned area
 * code is refused until somebody adds it.
 *
 * The plus is written `[+]`, never `\+`. The dialplan takes the backslash out
 * before REGEX() sees the expression, and what is left -- `^+1` -- is not one:
 * the switch logs "Malformed input REGEX(): Invalid preceding regular
 * expression", answers "no match", and carries on. Both of these were written
 * that way from the start, so neither had ever matched a call. No backslash of
 * any kind belongs in an expression here.
 */
export const nanpAllowedRegex = (allowed = NANP_ALLOWED) =>
  `^[+]1(${[...new Set(allowed)].sort().join('|')})[0-9]{7}$`;

/**
 * The same for the premium ranges, which are matched positively -- and by how
 * they start, however many digits follow: the telephone network ignores
 * digits past the last one it needs, so 1-900-555-0123 with a 4 on the end is
 * still the same call.
 */
export const premiumRegex = (codes = PREMIUM_AREA_CODES) => `^[+]1(${codes.join('|')})`;

/** A number of ten digits or more in +E.164, as the switch puts it before it dials. */
export function outsideE164(dialled) {
  // What follows a semicolon is not part of the number.
  const text = String(dialled ?? '').split(';')[0].trim();
  const digits = text.replace(/\D/g, '');
  if (digits.startsWith('011')) return `+${digits.slice(3)}`;
  return !text.startsWith('+') && digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

/**
 * The same rules, for a number that never reaches the dialplan.
 *
 * A fax is handed to the carrier over its API, so none of the checks the
 * switch makes apply to it, and one sent to Jamaica cost the same as a call
 * there. Answers why the account may not reach `dialled`, or null.
 *
 * What is too short to be a national number is left to the carrier, which
 * refuses it: there is no saying where it would have gone.
 */
export function dialRefusal(tenant, dialled) {
  if (Number(tenant?.calling_restricted)) return 'restricted';
  if (String(dialled ?? '').split(';')[0].replace(/\D/g, '').length < 10) return null;
  const number = outsideE164(dialled);
  if (stoppedFrom(tenant, number)) return 'spend';
  if (!premiumAllowed(tenant) && new RegExp(premiumRegex()).test(number)) return 'premium';
  if (!internationalAllowed(tenant) && !new RegExp(nanpAllowedRegex()).test(number)) return 'intl';
  return null;
}
