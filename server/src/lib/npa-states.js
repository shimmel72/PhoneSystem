/**
 * Where a North American number is, as far as its area code says: which US
 * state or territory, a country outside the United States, or nowhere in
 * particular (toll-free).
 *
 * For one purpose: telling an interstate call from an intrastate one, and
 * both from an international one, for the revenue report the FCC's Form
 * 499-A asks for (services/form-499.js). Nothing here decides what a phone
 * may dial -- that is lib/dial-permissions.js, whose allow-list is a
 * question about price rather than place, and is deliberately left alone.
 *
 * An area code is not a location. A mobile number keeps its area code when
 * its owner moves, and a number ported from another state keeps its own, so
 * a figure built on this is what the numbers say, not where the people were.
 * The report says so. An area code this does not know -- a new one, a
 * non-geographic one -- answers null, and the call is reported as "could not
 * be placed" rather than guessed.
 */

const US = {
  AL: ['205', '251', '256', '334', '483', '659', '938'],
  AK: ['907'],
  AZ: ['480', '520', '602', '623', '928'],
  AR: ['327', '479', '501', '870'],
  CA: ['209', '213', '279', '310', '323', '341', '350', '357', '369', '408', '415', '424', '442', '510', '530', '559',
    '562', '619', '626', '628', '650', '657', '661', '669', '707', '714', '738', '747', '760', '805', '818', '820',
    '831', '837', '840', '858', '909', '916', '925', '949', '951'],
  CO: ['303', '719', '720', '748', '970', '983'],
  CT: ['203', '475', '860', '959'],
  DE: ['302'],
  DC: ['202', '771'],
  FL: ['239', '305', '321', '324', '352', '386', '407', '448', '561', '645', '656', '689', '727', '728', '754', '772',
    '786', '813', '850', '863', '904', '941', '954'],
  GA: ['229', '404', '470', '478', '565', '678', '706', '762', '770', '912', '943'],
  HI: ['808'],
  ID: ['208', '986'],
  IL: ['217', '224', '309', '312', '331', '447', '464', '618', '630', '708', '730', '773', '779', '815', '847', '861',
    '872'],
  IN: ['219', '260', '317', '463', '574', '765', '812', '930'],
  IA: ['319', '515', '563', '641', '712'],
  KS: ['316', '620', '785', '913'],
  KY: ['270', '364', '502', '606', '761', '859'],
  LA: ['225', '318', '337', '457', '504', '985'],
  ME: ['207'],
  MD: ['227', '240', '301', '410', '443', '667'],
  MA: ['339', '351', '413', '508', '617', '774', '781', '857', '978'],
  MI: ['231', '248', '269', '313', '517', '586', '616', '679', '734', '810', '906', '947', '989'],
  MN: ['218', '320', '507', '612', '651', '763', '924', '952'],
  MS: ['228', '471', '601', '662', '769'],
  MO: ['235', '314', '417', '557', '573', '636', '660', '816', '975'],
  MT: ['406'],
  NE: ['308', '402', '531'],
  NV: ['702', '725', '775'],
  NH: ['603'],
  NJ: ['201', '551', '609', '640', '732', '848', '856', '862', '908', '973'],
  NM: ['505', '575'],
  NY: ['212', '315', '329', '332', '347', '363', '465', '516', '518', '585', '607', '624', '631', '646', '680', '716',
    '718', '838', '845', '914', '917', '929', '934'],
  NC: ['252', '336', '451', '472', '704', '743', '828', '910', '919', '980', '984'],
  ND: ['701'],
  OH: ['216', '220', '234', '283', '326', '330', '380', '419', '436', '440', '513', '567', '614', '740', '937'],
  OK: ['405', '539', '572', '580', '918'],
  OR: ['458', '503', '541', '971'],
  PA: ['215', '223', '267', '272', '412', '445', '484', '570', '582', '610', '717', '724', '814', '835', '878'],
  RI: ['401'],
  SC: ['803', '821', '839', '843', '854', '864'],
  SD: ['605'],
  TN: ['423', '615', '629', '729', '731', '865', '901', '931'],
  TX: ['210', '214', '254', '281', '325', '346', '361', '409', '430', '432', '469', '512', '621', '682', '713', '726',
    '737', '806', '817', '830', '832', '903', '915', '936', '940', '945', '956', '972', '979'],
  UT: ['385', '435', '801'],
  VT: ['802'],
  VA: ['276', '434', '540', '571', '686', '703', '757', '804', '826', '948'],
  WA: ['206', '253', '360', '425', '509', '564'],
  WV: ['304', '681'],
  WI: ['262', '274', '353', '414', '534', '608', '715', '920'],
  WY: ['307'],
  // The territories. A call between a state and one of these is interstate
  // for the FCC, as a call between two states is.
  PR: ['787', '939'],
  VI: ['340'],
  GU: ['671'],
  MP: ['670'],
  AS: ['684'],
};

/** Toll-free and US pay-per-call: in the United States, in no state. Reported as interstate. */
const NON_GEOGRAPHIC = new Set(['800', '833', '844', '855', '866', '877', '888', '900']);

const CANADA = [
  '204', '226', '236', '249', '250', '257', '263', '273', '289', '306', '343', '354', '365', '367', '368', '382',
  '387', '403', '416', '418', '428', '431', '437', '438', '450', '460', '468', '474', '506', '514', '519', '548',
  '568', '579', '581', '584', '587', '600', '604', '613', '639', '647', '672', '683', '705', '709', '742', '753',
  '778', '780', '782', '807', '819', '825', '851', '867', '873', '879', '902', '905', '942',
];
const CARIBBEAN = [
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658', '664', '721', '758', '767', '784', '809', '829',
  '849', '868', '869', '876',
];

/** NANP area codes outside the United States: Canada, Bermuda and the Caribbean. */
const ABROAD = new Set([...CANADA, ...CARIBBEAN]);

const STATE_OF = new Map(Object.entries(US).flatMap(([state, codes]) => codes.map((c) => [c, state])));

/** The state or territory an area code belongs to, or null. */
export const stateOfAreaCode = (npa) => STATE_OF.get(String(npa)) ?? null;

const TERRITORY = { PR: 'Puerto Rico', GU: 'Guam', MP: 'the Northern Mariana Islands', AS: 'American Samoa', VI: 'the US Virgin Islands' };

/** An area code outside the 50 states, named for a person: "Canada", or '' for one this does not know. */
export const placeOfAreaCode = (npa) => {
  const code = String(npa);
  if (CANADA.includes(code)) return 'Canada';
  if (CARIBBEAN.includes(code)) return 'Bermuda or the Caribbean';
  return TERRITORY[stateOfAreaCode(code)] ?? '';
};

/**
 * Where a dialled or calling number is: { where: 'us', state } for a number
 * in a US state or territory, { where: 'us', state: '' } for toll-free,
 * { where: 'abroad' } for anywhere outside the United States, or null when
 * it cannot be said -- an extension, a short code, an area code this does
 * not know.
 */
export function placeOfNumber(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const plus = text.startsWith('+');
  const digits = text.replace(/\D/g, '');
  let national;
  if (plus) {
    if (!digits.startsWith('1')) return digits.length >= 7 ? { where: 'abroad' } : null;
    national = digits.slice(1);
  } else if (digits.startsWith('011')) {
    return digits.length > 7 ? { where: 'abroad' } : null;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    national = digits.slice(1);
  } else {
    national = digits;
  }
  if (national.length !== 10) return null;
  const npa = national.slice(0, 3);
  if (ABROAD.has(npa)) return { where: 'abroad' };
  if (NON_GEOGRAPHIC.has(npa)) return { where: 'us', state: '' };
  const state = stateOfAreaCode(npa);
  return state ? { where: 'us', state } : null;
}

/**
 * One call's jurisdiction, from the state the account's service is in and
 * the number at the far end: 'intrastate', 'interstate', 'international',
 * or null when either end cannot be placed.
 */
export function jurisdictionOf(originState, farNumber) {
  const place = placeOfNumber(farNumber);
  if (!place) return null;
  if (place.where === 'abroad') return 'international';
  if (!place.state) return 'interstate';
  const origin = String(originState ?? '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(origin)) return null;
  return place.state === origin ? 'intrastate' : 'interstate';
}
