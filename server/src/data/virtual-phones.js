import { SOURCES } from './phone-parameters.js';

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
const GS = 'Grandstream GRP26xx / GXP21xx';
const FANVIL = 'Fanvil X / XU series';
const FANVIL_OLD = 'Fanvil X-S / X-G series (older firmware)';
const SNOM = 'Snom D7xx / D8xx series';
const CISCO = 'Cisco IP Phone 6800 / 7800 / 8800 (multiplatform firmware)';

const id = (vendor, name) => `${vendor}-${name}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');

/* Yealink: key counts and codecs from the tables in its administrator's guide,
   where the model is in it. `common` is the number in y0000000000NN.cfg. */
const YEALINK_NARROW = ['g722', 'ulaw', 'alaw', 'g729', 'g726'];
const yealink = (starter, name, { keys = null, common = null, opus, firmware, guide = true }) => ({
  id: id('yealink', name),
  vendor: 'Yealink',
  name,
  starter,
  dialect: 'yealink',
  line_keys: keys,
  codecs: guide ? (opus ? ['opus', ...YEALINK_NARROW] : YEALINK_NARROW) : null,
  agent: `Yealink ${/^[TV]/.test(name) ? 'SIP-' : ''}${name} ${firmware ?? '84.86.0.20'}`,
  agent_documented: guide,
  in_guide: guide,
  boot: { kind: 'yealink', common: common === null ? null : `y${String(common).padStart(12, '0')}.cfg` },
  source: guide ? SOURCES.yealink : SOURCES.yealink_compare,
});

/* Grandstream: line keys as its own guides count them, and P-values from the
   template it publishes for each family. */
const grandstream = (name, keys, family) => ({
  id: id('grandstream', name),
  vendor: 'Grandstream',
  name,
  starter: GS,
  dialect: 'grandstream',
  line_keys: keys,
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
const polycom = (name, codecs, guide = true) => ({
  id: id('polycom', name),
  vendor: 'Polycom',
  name,
  starter: VVX,
  dialect: 'polycom',
  line_keys: null,
  watched_keys: 50,
  codecs,
  agent: `FileTransport Polycom${name.replace(' ', '-')}-${name.replace(' ', '_')}-UA/5.9.6.2327 Type/Application`,
  agent_documented: false,
  in_guide: guide,
  boot: { kind: 'polycom' },
  source: SOURCES.polycom,
});

const fanvil = (name, starter, dialect) => ({
  id: id('fanvil', name),
  vendor: 'Fanvil',
  name,
  starter,
  dialect,
  line_keys: null,
  codecs: null,
  agent: `Fanvil ${name} 2.12.1`,
  agent_documented: false,
  in_guide: false,
  boot: { kind: 'fanvil' },
  source: SOURCES.fanvil,
});

/* Snom: key ranges from its two "function key index range" pages, codecs from
   its codec page for firmware 10.1.226, which does not list every model. */
const SNOM_CODECS = ['opus', 'g722', 'ulaw', 'alaw', 'g729', 'g726', 'ilbc'];
const snom = (name, keys, codecs = SNOM_CODECS) => ({
  id: id('snom', name),
  vendor: 'Snom',
  name,
  starter: SNOM,
  dialect: 'snom',
  line_keys: keys,
  codecs,
  agent: `Mozilla/4.0 (compatible; snom${name}-SIP 10.1.226.13)`,
  agent_documented: false,
  in_guide: true,
  boot: { kind: 'snom', type: `snom${name}` },
  source: SOURCES.snom,
});

/* Cisco: codecs from the sample profile, which is the 7800s'. */
const cisco = (name, keys = null, guide = false) => ({
  id: id('cisco', name),
  vendor: 'Cisco',
  name,
  starter: CISCO,
  dialect: 'cisco',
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
  yealink(T4X, 'T40G', { keys: 3, common: 76, firmware: '76.84.0.20' }),
  yealink(T4X, 'T41S', { keys: 15, common: 68, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T42S', { keys: 15, common: 67, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T43U', { keys: 21, common: 107, opus: true, firmware: '108.84.0.20' }),
  yealink(T4X, 'T44W', { guide: false, firmware: '108.86.0.20' }),
  yealink(T4X, 'T46G', { keys: 27, common: 28, firmware: '28.82.0.20' }),
  yealink(T4X, 'T46S', { keys: 27, common: 66, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T46U', { keys: 27, common: 108, opus: true, firmware: '108.84.0.20' }),
  yealink(T4X, 'T48S', { keys: 29, common: 65, opus: true, firmware: '66.84.0.20' }),
  yealink(T4X, 'T48U', { keys: 29, common: 109, opus: true, firmware: '108.84.0.20' }),
  yealink(T4X, 'T53W', { keys: 21, common: 95, opus: true, firmware: '96.84.0.20' }),
  yealink(T4X, 'T54W', { keys: 27, common: 96, opus: true, firmware: '96.84.0.20' }),
  yealink(T4X, 'T57W', { keys: 29, common: 97, opus: true, firmware: '96.84.0.20' }),
  yealink(T58, 'T58W', { keys: 27, guide: false, firmware: '150.86.0.20' }),
  yealink(DECT, 'W60B', { keys: 0, guide: false, firmware: '77.85.0.20' }),
  yealink(DECT, 'W70B', { keys: 0, guide: false, firmware: '146.85.0.20' }),
  yealink(DECT, 'W80B', { keys: 0, guide: false, firmware: '103.83.0.20' }),
  yealink(DECT, 'W90B', { keys: 0, guide: false, firmware: '130.85.0.20' }),
  yealink(CP, 'CP920', { keys: 0, common: 78, opus: true, firmware: '78.84.0.20' }),
  yealink(CP, 'CP925', { keys: 0, guide: false, firmware: '148.86.0.20' }),
  yealink(CP, 'CP965', { keys: 0, guide: false, firmware: '143.86.0.20' }),

  grandstream('GRP2602', null, 'grp260x'),
  grandstream('GRP2604', null, 'grp260x'),
  grandstream('GRP2612', 4, 'grp261x'),
  grandstream('GRP2613', 6, 'grp261x'),
  grandstream('GRP2614', 4, 'grp261x'),
  grandstream('GRP2615', 10, 'grp261x'),
  grandstream('GRP2616', 6, 'grp261x'),
  grandstream('GRP2624', 8, 'grp261x'),
  grandstream('GRP2634', 8, 'grp261x'),
  grandstream('GRP2650', 14, 'grp261x'),
  grandstream('GXP2130', 3, 'gxp213x'),
  grandstream('GXP2135', 8, 'gxp213x'),
  grandstream('GXP2140', 4, 'gxp213x'),
  grandstream('GXP2160', 6, 'gxp213x'),
  grandstream('GXP2170', 12, 'gxp213x'),

  polycom('VVX 201', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc']),
  polycom('VVX 301', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc']),
  polycom('VVX 401', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc']),
  polycom('VVX 411', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc']),
  polycom('VVX 501', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc', 'opus']),
  polycom('VVX 601', ['g722', 'ulaw', 'alaw', 'g729', 'ilbc', 'opus']),
  // Newer than the guide at hand.
  polycom('VVX 250', null, false),
  polycom('VVX 350', null, false),
  polycom('VVX 450', null, false),

  fanvil('X303', FANVIL, 'fanvil'),
  fanvil('X3U', FANVIL, 'fanvil'),
  fanvil('X4U', FANVIL, 'fanvil'),
  fanvil('X5U', FANVIL, 'fanvil'),
  fanvil('X6U', FANVIL, 'fanvil'),
  fanvil('X7', FANVIL, 'fanvil'),
  fanvil('V64', FANVIL, 'fanvil'),
  fanvil('X3S', FANVIL_OLD, 'fanvil-legacy'),
  fanvil('X4G', FANVIL_OLD, 'fanvil-legacy'),
  fanvil('X5S', FANVIL_OLD, 'fanvil-legacy'),

  snom('D715', 5, null),
  snom('D717', 3),
  snom('D725', 18, null),
  snom('D735', 32),
  snom('D745', 32, null),
  snom('D765', 16, null),
  snom('D785', 24),
  snom('D862', 36),
  snom('D865', 40),

  cisco('6821'),
  cisco('6841'),
  cisco('6851'),
  cisco('7811', 1, true),
  cisco('7821', null, true),
  cisco('7841', null, true),
  cisco('7861', 16, true),
  cisco('8811'),
  cisco('8841'),
  cisco('8851'),
  cisco('8861'),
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
