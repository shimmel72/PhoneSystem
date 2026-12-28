import { SOURCES } from './phone-parameters.js';
import { grandstreamKeyCount } from './grandstream-keys.js';

/**
 * The phones that can be pretended to be.
 *
 * One entry a model, each tied to the shipped template that claims it, with
 * the things about it that decide whether a file works: how many keys it has,
 * which codecs, and what it asks a server for when it boots.
 *
 * A fact nobody could be found to have published is `null` here, and a check
 * that needed it says "not known". Several models people really own have a
 * null, and that is the right answer: a guessed key count would tell somebody
 * their eleventh key works on a phone that has ten.
 *
 *   id          what the command line and the API call it
 *   starter     "<vendor> <model>" of the shipped template that covers it
 *   dialect     which reader reads its file (lib/phone-file-readers.js)
 *   lines       lines (accounts, identities, registrations) it can have. A file
 *               may write more, and the phone ignores them
 *   line_keys   keys a file can set, without an expansion module
 *   codecs      this project's names (lib/codecs.js)
 *   agent       the User-Agent it fetches with; `agent_documented` says whether
 *               the maker publishes that form or it is a plausible one
 *   boot        which boot sequence it follows (services/virtual-phone.js) and
 *               the names of its own that go into it
 *   in_guide    whether the parameter guide the names were checked against
 *               covers this model
 *   p_values    Grandstream's published template for its family
 */

const T4X = 'Yealink T4x / T5x series';
const T58 = 'Yealink T58W / T58W Pro';
const DECT = 'Yealink DECT bases — W60B / W70B / W80B / W90B';
const CP = 'Yealink Conference phones — CP920 / CP925 / CP935W / CP960 / CP965';
const VVX = 'Polycom VVX series';
const EDGE = 'Poly Edge E series';
const T8X = 'Yealink T8x series';
const GS = 'Grandstream GRP26xx / GXP21xx';
const FANVIL = 'Fanvil X / XU series';
const FANVIL_OLD = 'Fanvil X-S / X-G series (older firmware)';
const SNOM = 'Snom D7xx / D8xx series';
const CISCO = 'Cisco IP Phone 6800 / 7800 / 8800 (multiplatform firmware)';

const id = (vendor, name) => `${vendor}-${name}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');

/* Yealink: line and key counts and codecs from the tables in its administrator's guide,
   where the model is in it. `common` is the number in y0000000000NN.cfg. */
const YEALINK_NARROW = ['g722', 'ulaw', 'alaw', 'g729', 'g726'];
const yealink = (starter, name, { keys = null, lines = null, common = null, opus, firmware, guide = true }) => ({
  id: id('yealink', name),
  vendor: 'Yealink',
  name,
  starter,
  dialect: 'yealink',
  lines,
  line_keys: keys,
  codecs: guide ? (opus ? ['opus', ...YEALINK_NARROW] : YEALINK_NARROW) : null,
  agent: `Yealink ${/^[TV]/.test(name) ? 'SIP-' : ''}${name} ${firmware ?? '84.86.0.20'}`,
  agent_documented: guide,
  in_guide: guide,
  boot: { kind: 'yealink', common: common === null ? null : `y${String(common).padStart(12, '0')}.cfg` },
  source: guide ? SOURCES.yealink : SOURCES.yealink_compare,
});

/* Grandstream: accounts as its own guides count them, every key it has a setting for (the
   pages behind the first, and the separate ones), and P-values from the template it
   publishes for each family. */
const grandstream = (name, family, lines = null) => ({
  id: id('grandstream', name),
  vendor: 'Grandstream',
  name,
  starter: GS,
  dialect: 'grandstream',
  lines,
  line_keys: grandstreamKeyCount(name),
  codecs: ['opus', 'g722', 'ulaw', 'alaw', 'g729', 'g726', 'ilbc'],
  agent: `Grandstream Model HW ${name} SW 1.0.11.64 DevId 000b82000000`,
  agent_documented: false,
  in_guide: true,
  p_values: family,
  boot: { kind: 'grandstream', model: `cfg${name.toLowerCase()}.xml` },
  source: SOURCES.grandstream_models,
});

/* Polycom: codecs from its table of them. A VVX has no fixed number of keys to
   count -- it fills them from a list of up to 50 watched numbers. */
const polycom = (name, codecs, guide = true, lines = null) => ({
  id: id('polycom', name),
  vendor: 'Polycom',
  name,
  starter: VVX,
  dialect: 'polycom',
  lines,
  // "up to three VVX Expansion Modules to a single VVX 300 series, 400
  // series, 500 series, or 600 series phone to increase the total".
  lines_with_modules: lines > 2 ? 34 : null,
  line_keys: null,
  watched_keys: 50,
  codecs,
  agent: `FileTransport Polycom${name.replace(' ', '-')}-${name.replace(' ', '_')}-UA/5.9.6.2327 Type/Application`,
  agent_documented: false,
  in_guide: guide,
  boot: { kind: 'polycom' },
  source: SOURCES.polycom,
});

/* Poly Edge E: registrations from the administrator guide's table of them. "All systems"
   in its codec table. Its keys fill from the same list of up to 50 watched numbers. */
const edge = (name, lines) => ({
  id: id('poly', `Edge ${name}`),
  vendor: 'Poly',
  name: `Edge ${name}`,
  starter: EDGE,
  dialect: 'polycom',
  lines,
  line_keys: null,
  watched_keys: 50,
  codecs: ['g722', 'ulaw', 'alaw', 'g729', 'ilbc', 'opus'],
  agent: `FileTransport PolyEdge-Edge_${name}-UA/8.5.0.0000 Type/Application`,
  agent_documented: false,
  in_guide: true,
  guide: SOURCES.poly_edge,
  boot: { kind: 'polycom' },
  source: SOURCES.poly_edge_admin,
});

/* Fanvil: the V64's manual counts its lines. Nothing was found for the rest. */
const fanvil = (name, starter, dialect, lines = null) => ({
  id: id('fanvil', name),
  vendor: 'Fanvil',
  name,
  starter,
  dialect,
  lines,
  line_keys: null,
  codecs: null,
  agent: `Fanvil ${name} 2.12.1`,
  agent_documented: false,
  in_guide: false,
  boot: { kind: 'fanvil' },
  source: SOURCES.fanvil,
});

/* Snom: key ranges from its two "function key index range" pages, codecs from
   its codec page for firmware 10.1.226, which does not list every model, and
   identities from its comparison list and datasheets, which leave some out. */
const SNOM_CODECS = ['opus', 'g722', 'ulaw', 'alaw', 'g729', 'g726', 'ilbc'];
const snom = (name, keys, lines, codecs = SNOM_CODECS) => ({
  id: id('snom', name),
  vendor: 'Snom',
  name,
  starter: SNOM,
  dialect: 'snom',
  lines,
  lines_source: SOURCES.snom_compare,
  line_keys: keys,
  codecs,
  agent: `Mozilla/4.0 (compatible; snom${name}-SIP 10.1.226.13)`,
  agent_documented: false,
  in_guide: true,
  boot: { kind: 'snom', type: `snom${name}` },
  source: SOURCES.snom,
});

/* Cisco: codecs from the sample profile, which is the 7800s', and lines from
   each series' data sheet. */
const cisco = (name, lines, keys = null, guide = false) => ({
  id: id('cisco', name),
  vendor: 'Cisco',
  name,
  starter: CISCO,
  dialect: 'cisco',
  lines,
  lines_source: SOURCES[`cisco_${name[0]}800`],
  line_keys: keys,
  codecs: guide ? ['opus', 'g722', 'ulaw', 'alaw', 'g729', 'ilbc'] : null,
  agent: `Cisco-CP-${name}-3PCC/11.3.7 (00562b043615)`,
  agent_documented: true,
  in_guide: guide,
  boot: { kind: 'cisco' },
  source: SOURCES.cisco,
});

export const VIRTUAL_PHONES = [
  // The T3 series, T44W and T7 series are newer than the guide; their counts
  // are Yealink's own comparison pages', where those give one.
  yealink(T4X, 'T31G', { keys: 2, guide: false, firmware: '124.86.0.20' }),
  yealink(T4X, 'T31P', { guide: false, firmware: '124.86.0.20' }),
  yealink(T4X, 'T33G', { keys: 12, guide: false, firmware: '124.86.0.20' }),
  yealink(T4X, 'T40G', { keys: 3, lines: 3, common: 76, firmware: '76.84.0.20' }),
  yealink(T4X, 'T41S', { keys: 15, lines: 6, common: 68, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T42S', { keys: 15, lines: 12, common: 67, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T43U', { keys: 21, lines: 12, common: 107, opus: true, firmware: '108.84.0.20' }),
  yealink(T4X, 'T44W', { guide: false, firmware: '108.86.0.20' }),
  yealink(T4X, 'T46G', { keys: 27, lines: 16, common: 28, firmware: '28.82.0.20' }),
  yealink(T4X, 'T46S', { keys: 27, lines: 16, common: 66, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T46U', { keys: 27, lines: 16, common: 108, opus: true, firmware: '108.84.0.20' }),
  yealink(T4X, 'T48S', { keys: 29, lines: 16, common: 65, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T48U', { keys: 29, lines: 16, common: 109, opus: true, firmware: '108.84.0.20' }),
  yealink(T4X, 'T53W', { keys: 21, lines: 12, common: 95, opus: true, firmware: '96.84.0.20' }),
  yealink(T4X, 'T54W', { keys: 27, lines: 16, common: 96, opus: true, firmware: '96.84.0.20' }),
  yealink(T4X, 'T57W', { keys: 29, lines: 16, common: 97, opus: true, firmware: '96.84.0.20' }),
  // Accounts from the T85W's and T87W's datasheets, keys from Yealink's table of
  // them. Newer than the guide the setting names were checked against.
  yealink(T8X, 'T85W', { keys: 60, lines: 16, guide: false, firmware: '192.86.0.20' }),
  yealink(T8X, 'T87W', { keys: 84, lines: 16, guide: false, firmware: '192.86.0.20' }),
  yealink(T8X, 'T88W', { keys: 84, guide: false, firmware: '192.87.0.5' }),
  yealink(T8X, 'T88V', { keys: 84, guide: false, firmware: '192.87.0.5' }),
  yealink(T58, 'T58W', { keys: 27, guide: false, firmware: '150.86.0.20' }),
  yealink(DECT, 'W60B', { keys: 0, guide: false, firmware: '77.85.0.20' }),
  yealink(DECT, 'W70B', { keys: 0, guide: false, firmware: '146.85.0.20' }),
  yealink(DECT, 'W80B', { keys: 0, guide: false, firmware: '103.83.0.20' }),
  yealink(DECT, 'W90B', { keys: 0, guide: false, firmware: '130.85.0.20' }),
  yealink(CP, 'CP920', { keys: 0, lines: 1, common: 78, opus: true, firmware: '78.84.0.20' }),
  yealink(CP, 'CP925', { keys: 0, guide: false, firmware: '148.86.0.20' }),
  yealink(CP, 'CP965', { keys: 0, guide: false, firmware: '143.86.0.20' }),

  grandstream('GRP2602', 'grp260x'),
  grandstream('GRP2604', 'grp260x'),
  grandstream('GRP2612', 'grp261x', 4),
  grandstream('GRP2613', 'grp261x', 4),
  grandstream('GRP2614', 'grp261x', 12),
  grandstream('GRP2615', 'grp261x', 16),
  grandstream('GRP2616', 'grp261x', 16),
  grandstream('GRP2624', 'grp261x', 12),
  grandstream('GRP2634', 'grp261x', 12),
  grandstream('GRP2650', 'grp261x', 16),
  grandstream('GXP2130', 'gxp213x', 3),
  grandstream('GXP2135', 'gxp213x', 4),
  grandstream('GXP2140', 'gxp213x', 4),
  grandstream('GXP2160', 'gxp213x', 6),
  grandstream('GXP2170', 'gxp213x', 6),

  polycom('VVX 201', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc'], true, 2),
  polycom('VVX 301', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc'], true, 6),
  polycom('VVX 401', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc'], true, 8),
  polycom('VVX 411', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc'], true, 8),
  polycom('VVX 501', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc', 'opus'], true, 12),
  polycom('VVX 601', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc', 'opus'], true, 16),
  // Newer than the guide at hand.
  polycom('VVX 250', null, false),
  polycom('VVX 350', null, false),
  polycom('VVX 450', null, false),

  edge('E100', 8),
  edge('E220', 16),
  edge('E300', 32),
  edge('E320', 32),
  edge('E350', 32),
  edge('E400', 34),
  edge('E450', 34),
  edge('E500', 34),
  edge('E550', 34),

  fanvil('X303', FANVIL, 'fanvil'),
  fanvil('X3U', FANVIL, 'fanvil'),
  fanvil('X4U', FANVIL, 'fanvil'),
  fanvil('X5U', FANVIL, 'fanvil'),
  fanvil('X6U', FANVIL, 'fanvil'),
  fanvil('X7', FANVIL, 'fanvil'),
  fanvil('V64', FANVIL, 'fanvil', 20),
  fanvil('X3S', FANVIL_OLD, 'fanvil-legacy'),
  fanvil('X4G', FANVIL_OLD, 'fanvil-legacy'),
  fanvil('X5S', FANVIL_OLD, 'fanvil-legacy'),

  snom('D715', 5, null, null),
  snom('D717', 3, 6),
  snom('D725', 18, 12, null),
  snom('D735', 32, 12),
  snom('D745', 32, 12, null),
  snom('D765', 16, 12, null),
  snom('D785', 24, null),
  snom('D862', 36, 8),
  snom('D865', 40, 12),

  cisco('6821', 2),
  cisco('6841', 4),
  cisco('6851', 4),
  cisco('7811', 1, 1, true),
  cisco('7821', 2, null, true),
  cisco('7841', 4, null, true),
  cisco('7861', 16, 16, true),
  cisco('8811', 10),
  cisco('8841', 10),
  cisco('8851', 10),
  cisco('8861', 10),
];

/** One phone by id, or by name however somebody types it: "T46U", "vvx 411", "Snom D785". */
export function findVirtualPhone(wanted) {
  const squash = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^sip/, '');
  const w = squash(wanted);
  if (!w) return null;
  return VIRTUAL_PHONES.find((p) => squash(p.id) === w)
    ?? VIRTUAL_PHONES.find((p) => squash(p.name) === w || squash(`${p.vendor}${p.name}`) === w)
    ?? null;
}

/** Every phone a shipped template claims, by the template's vendor and model. */
export const phonesFor = (vendor, model) =>
  VIRTUAL_PHONES.filter((p) => p.starter === `${vendor} ${String(model).replace(/ \(copy(?: \d+)?\)$/, '')}`);
