/**
 * Which codecs a device may use, and how to say so to a handset.
 *
 * ---------------------------------------------------------------------------
 * Why this is a list in one file
 *
 * The codec set is written into four places that have nothing in common: the
 * `allow=` line on a PJSIP endpoint, a Yealink provisioning table indexed by
 * priority, a Polycom preference where the number *is* the priority and zero
 * means off, and a Grandstream P-value carrying a numeric vocoder id. Four
 * spellings of one decision, and every one of them fails silently when it is
 * wrong: Asterisk drops an unknown name from allow= with a line in a log
 * nobody reads, and a phone stores an unrecognised parameter and registers
 * anyway, offering whatever it was already set to.
 *
 * So the mapping lives here once, and a codec this platform cannot spell for a
 * vendor is *omitted from that vendor's file* rather than guessed at. A gap a
 * template comment names is recoverable. A wrong value is a phone that works
 * until the one call where it does not.
 *
 * Order is the whole point and is preserved everywhere. `allow=opus,ulaw` and
 * `allow=ulaw,opus` are different phones: Asterisk answers with the first
 * entry both ends share, so a list with G.711 in front never reaches Opus even
 * where both sides offer it.
 * ---------------------------------------------------------------------------
 */

/**
 * @typedef {object} Codec
 * @property {string} name    Asterisk's own name -- what goes in allow=.
 * @property {string} label   What an administrator is shown.
 * @property {string} hint    Why somebody would pick it.
 * @property {boolean} wideband
 * @property {string} [yealink]      Yealink's spelling of the payload name -- the key into
 *                                   YEALINK_CODEC_TABLE below, which carries the slot and number
 * @property {string} [polycom]      the voice.codecPref.* suffix
 * @property {number} [grandstream]  the numeric vocoder id
 * @property {string} [fanvil]       its name in a VoiceCodecMap list
 */

/** @type {Codec[]} */
export const CODECS = [
  {
    name: 'opus',
    label: 'Opus',
    hint: 'Wideband, and the one that survives a mobile network. Needs codec_opus on the switch — check with "module show like opus" before relying on it.',
    wideband: true,
    yealink: 'opus',
    fanvil: 'opus',
    polycom: 'Opus',
    grandstream: 123,
    snom: 'opus',
    cisco: 'OPUS',
  },
  {
    name: 'g722',
    label: 'G.722',
    hint: 'HD voice between desk phones on the same network. Every vendor here supports it.',
    wideband: true,
    yealink: 'G722',
    fanvil: 'G722',
    polycom: 'G722',
    grandstream: 9,
    snom: 'g722',
    cisco: 'G722',
  },
  {
    name: 'ulaw',
    label: 'G.711 u-law',
    hint: 'What North American carriers speak. Keep it on any line that reaches the PSTN.',
    wideband: false,
    yealink: 'PCMU',
    fanvil: 'PCMU',
    polycom: 'G711_Mu',
    grandstream: 0,
    snom: 'pcmu',
    cisco: 'G711u',
  },
  {
    name: 'alaw',
    label: 'G.711 A-law',
    hint: 'The same thing outside North America.',
    wideband: false,
    yealink: 'PCMA',
    fanvil: 'PCMA',
    polycom: 'G711_A',
    grandstream: 8,
    snom: 'pcma',
    cisco: 'G711a',
  },
  {
    name: 'g729',
    label: 'G.729',
    hint: 'An eighth of the bandwidth and it sounds like it. For sites on a thin link.',
    wideband: false,
    yealink: 'G729',
    fanvil: 'G729',
    polycom: 'G729_AB',
    grandstream: 18,
    snom: 'g729',
    cisco: 'G729a',
  },
  {
    name: 'g726',
    label: 'G.726 (32k)',
    hint: 'Half of G.711 without a licence. Older handsets and some ATAs.',
    wideband: false,
    yealink: 'G726-32',
    fanvil: 'G726-32',
    grandstream: 2,
    // Polycom spells this per-rate and per-firmware, so it is left out rather
    // than guessed. See the note at the top of this file.
    snom: 'g726-32',
  },
  {
    name: 'ilbc',
    label: 'iLBC',
    hint: 'Tolerates packet loss better than G.729. Rare on desk phones.',
    wideband: false,
    // No Yealink entry: Yealink spells iLBC per bit-rate (iLBC_13_3, iLBC_15_2)
    // and picking the wrong one is silent, so it is left out and said so.
    fanvil: 'iLBC',
    grandstream: 98,
    cisco: 'iLBC',
  },
];

const BY_NAME = new Map(CODECS.map((c) => [c.name, c]));

/*
 * The defaults are not here. lib/sip.js owns them -- DEFAULT_DEVICE_CODECS,
 * deviceCodecs(), trunkCodecs(), mobileCodecs() -- along with the environment
 * overrides and the check that a name is one Asterisk knows at all. That file
 * answers "what does this platform put on an endpoint nobody has configured".
 *
 * This one answers a narrower question: which of those an administrator may
 * pick from a list, what to call them on the screen, and how to say each one
 * to a Yealink, a Polycom or a Grandstream. Every name below has to be one
 * lib/sip.js would accept; codecs.test.js fails if one stops being.
 */

/** Every name this platform will accept, for a message that has to list them. */
export const CODEC_NAMES = CODECS.map((c) => c.name);

/** Spellings that mean one of ours. */
const ALIASES = {
  g711u: 'ulaw',
  g711a: 'alaw',
  pcmu: 'ulaw',
  pcma: 'alaw',
  'g711-ulaw': 'ulaw',
  'g711-alaw': 'alaw',
  'g726-32': 'g726',
  g729a: 'g729',
  g729ab: 'g729',
};

/**
 * The stored form: a comma-separated list, in preference order.
 *
 * Accepts what an administrator or an older row might hold -- spaces, mixed
 * case, `g711u` for ulaw -- and answers with names Asterisk knows. Unknown
 * entries are dropped rather than passed through: `allow=` takes the whole
 * line and a name it cannot parse costs the entries after it too.
 */
export function parseCodecs(value) {
  const seen = new Set();
  const out = [];
  const parts = Array.isArray(value) ? value : String(value ?? '').split(',');
  for (const raw of parts) {
    const key = String(raw).trim().toLowerCase();
    const name = ALIASES[key] ?? key;
    if (!BY_NAME.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** What goes after `allow=`. Takes a list or the stored string. */
export const formatCodecs = (value) => parseCodecs(value).join(',');

/**
 * Whether a list can be stored, and what to say if not.
 *
 * A device with no codecs is not a quiet device: PJSIP answers every INVITE
 * with 488 and the phone reports "incompatible destination", which reads as a
 * network fault. So an empty list is refused here rather than written.
 *
 * @returns {{ok: true, codecs: string} | {ok: false, message: string}}
 */
export function validateCodecs(value) {
  const parsed = parseCodecs(value);
  if (!parsed.length) {
    return {
      ok: false,
      message: `Choose at least one codec. This platform offers ${CODEC_NAMES.join(', ')}.`,
    };
  }
  return { ok: true, codecs: parsed.join(',') };
}

/* ------------------------------------------------------------- handsets -- */

/** The codecs of `names` a vendor can be told about, in order. */
function renderable(names, vendor) {
  return parseCodecs(names)
    .map((n) => BY_NAME.get(n))
    .filter((c) => c[vendor] !== undefined);
}

/** The ones that had to be left out, for the comment that admits it. */
function omitted(names, vendor) {
  return parseCodecs(names)
    .map((n) => BY_NAME.get(n))
    .filter((c) => c[vendor] === undefined)
    .map((c) => c.label);
}

/**
 * Yealink's codec table, as the phone itself numbers it.
 *
 * Two forms exist and which one a handset reads depends on its firmware:
 *
 *   before V81   `account.1.codec.Y.*`, thirteen numbered slots of four lines
 *                (enable, payload_type, priority, rtpmap). The numbering
 *                below is the phone's own -- 1 is PCMU, 6 is G722, 13 is opus
 *                -- and it is the numbering every template in the wild for
 *                these firmwares writes (FusionPBX's T4x, T5x and W52P
 *                templates, byte for byte).
 *
 *   V81 onward   `account.1.codec.<name>.enable` and `.priority`, indexed by
 *                codec name: pcmu, pcma, g722, g729, opus, g726_32 and so on.
 *                FusionPBX writes this form for the T46U, T54W and T58A/T58W,
 *                and 3CX for every T-series model but the T19 E2, under a
 *                comment reading "V81 NEW".
 *
 * This file has been wrong about that three times, and each time the phone
 * said nothing, because a Yealink drops a parameter it does not know without
 * a word. The first version wrote numbered slots without their rtpmap. The
 * second wrote the by-name form and was reverted as "not a form Yealink has".
 * The third wrote numbered slots again, filling them in *our* order -- opus in
 * slot 1 -- which on a T58W enabled the right codecs in the wrong order: that
 * firmware reads the numbered form as its own fixed table, so slot 1 is PCMU
 * whatever the payload_type line beside it says.
 *
 * So both forms are written, and the numbered one uses the phone's own slot
 * for each codec. That is correct under every reading: a firmware that lets a
 * slot hold any codec is told each slot holds what it already held; one that
 * treats the slot as fixed agrees with us; one that reads only names ignores
 * the slots. The by-name lines come second, so where a firmware reads both,
 * the ones it documents win.
 *
 * Priority 1 is offered first. Zero is off. Every row is written, chosen or
 * not: the table belongs to the phone, and a row the file never mentions keeps
 * whatever the handset shipped with -- a phone told to prefer Opus still
 * offers G.729 further down its list until it is told not to. Writing the
 * zeroes is what makes this a list rather than a prefix.
 *
 * `payload` is the spelling in the numbered form (the CODECS entry's
 * `yealink` field); `rtpmap` the payload number Yealink's own defaults use;
 * `keys` every spelling of the by-name key seen on shipping firmware, all
 * written, because an unknown one is ignored and a missing one is a codec
 * left on. GSM has no known by-name key and is off by default.
 */
export const YEALINK_CODEC_TABLE = [
  { slot: 1, payload: 'PCMU', rtpmap: 0, keys: ['pcmu'] },
  { slot: 2, payload: 'PCMA', rtpmap: 8, keys: ['pcma'] },
  { slot: 3, payload: 'G723_53', rtpmap: 4, keys: ['g723_53'] },
  { slot: 4, payload: 'G723_63', rtpmap: 4, keys: ['g723_63'] },
  { slot: 5, payload: 'G729', rtpmap: 18, keys: ['g729'] },
  { slot: 6, payload: 'G722', rtpmap: 9, keys: ['g722'] },
  { slot: 7, payload: 'iLBC', rtpmap: 106, keys: ['ilbc', 'ilbc_13_33kbps', 'ilbc_15_2kbps'] },
  { slot: 8, payload: 'G726-16', rtpmap: 103, keys: ['g726_16'] },
  { slot: 9, payload: 'G726-24', rtpmap: 104, keys: ['g726_24'] },
  { slot: 10, payload: 'G726-32', rtpmap: 102, keys: ['g726_32'] },
  { slot: 11, payload: 'G726-40', rtpmap: 105, keys: ['g726_40'] },
  { slot: 12, payload: 'GSM', rtpmap: 3, keys: [] },
  { slot: 13, payload: 'opus', rtpmap: 107, keys: ['opus'] },
];

/** How many slots the numbered form has; kept for callers that size a check by it. */
export const YEALINK_CODEC_SLOTS = YEALINK_CODEC_TABLE.length;

/** The chosen codecs as a Yealink file says them -- see YEALINK_CODEC_TABLE. */
export function codecsYealink(names, { account = 1 } = {}) {
  const chosen = renderable(names, 'yealink');
  if (!chosen.length) return '';

  const lines = [];
  const skipped = omitted(names, 'yealink');
  if (skipped.length) lines.push(`## Not set here, no Yealink parameter for it: ${skipped.join(', ')}`);

  // Rank by Yealink's payload spelling, which is what joins a CODECS entry to
  // its row in the table.
  const rank = new Map(chosen.map((c, i) => [c.yealink, i + 1]));
  const rankOf = (row) => rank.get(row.payload) ?? 0;

  lines.push('## Numbered slots, the phone\'s own numbering, for firmware before V81');
  for (const row of YEALINK_CODEC_TABLE) {
    const r = rankOf(row);
    lines.push(
      `account.${account}.codec.${row.slot}.enable = ${r ? 1 : 0}`,
      `account.${account}.codec.${row.slot}.payload_type = ${row.payload}`,
      `account.${account}.codec.${row.slot}.priority = ${r}`,
      `account.${account}.codec.${row.slot}.rtpmap = ${row.rtpmap}`,
    );
  }

  lines.push('## The same by name, which is what V81 and later firmware reads');
  for (const row of YEALINK_CODEC_TABLE) {
    const r = rankOf(row);
    for (const key of row.keys) {
      lines.push(
        `account.${account}.codec.${key}.enable = ${r ? 1 : 0}`,
        `account.${account}.codec.${key}.priority = ${r}`,
      );
    }
  }
  return lines.join('\n');
}

/**
 * Polycom's preference, where the number is the rank and zero is off.
 *
 * Every codec this platform knows is written, including the ones nobody
 * picked -- as 0. Same reason as the Yealink zeroes: anything left unwritten
 * keeps the value already on the phone.
 */
export function codecsPolycom(names) {
  const chosen = renderable(names, 'polycom');
  if (!chosen.length) return '';

  const rank = new Map(chosen.map((c, i) => [c.name, i + 1]));
  return CODECS.filter((c) => c.polycom !== undefined)
    .map((c) => `    voice.codecPref.${c.polycom}="${rank.get(c.name) ?? 0}"`)
    .join('\n');
}

/**
 * Grandstream's preferred-vocoder P-values, P57 onward.
 *
 * Only the slots that were chosen are written. Grandstream's spelling for "no
 * codec in this slot" is not the same across families and an invented one is
 * stored against whatever setting that number happens to be -- the reason the
 * VPK block does not exist either. The unwritten slots keep the phone's own
 * defaults, so a handset may still *offer* something nobody picked; what it
 * cannot do is use it, because the switch answers from allow= and that list is
 * this one exactly.
 */
/**
 * Fanvil's ordered list, which is one element holding comma-separated names.
 *
 * The simplest of the four, and the one where order does all the work: the
 * list *is* the preference, so nothing has to be ranked, numbered or zeroed.
 * It also means an unwritten codec is genuinely off rather than left at the
 * phone's default, which is what the Yealink zeroes and the Polycom zeroes
 * exist to achieve by hand.
 *
 * The names are the ones Fanvil's own factory default list uses -- PCMU and
 * PCMA rather than G711U and G711A. Both spellings appear in the wild, in
 * different open-source template sets; this is the pair the firmware writes
 * for itself, which is the better evidence of the one it reads.
 */
export function codecsFanvil(names, { indent = '        ' } = {}) {
  const chosen = renderable(names, 'fanvil');
  if (!chosen.length) return '';

  const lines = [];
  const skipped = omitted(names, 'fanvil');
  // No double hyphen in here, for the same reason as the Grandstream block
  // below: it cannot appear inside an XML comment, and a file that will not
  // parse is one the phone silently keeps its old settings from.
  if (skipped.length) lines.push(`${indent}<!-- No Fanvil codec name for: ${skipped.join(', ')} -->`);

  lines.push(`${indent}<VoiceCodecMap>${chosen.map((c) => c.fanvil).join(',')}</VoiceCodecMap>`);
  return lines.join('\n');
}

/**
 * The eight preferred-vocoder choices, by P-value, in order.
 *
 * Not a run: the seventh is P46 and the eighth P98, on every GRP and GXP
 * family Grandstream publishes a template for. P63 is the line's "Tel URI"
 * setting, and counting on from P57 wrote a codec's number into it for anybody
 * who had chosen all seven codecs.
 */
export const GRANDSTREAM_VOCODER_P = [57, 58, 59, 60, 61, 62, 46, 98];

export function codecsGrandstream(names, { slots = GRANDSTREAM_VOCODER_P.length } = {}) {
  const chosen = renderable(names, 'grandstream').slice(0, slots);
  if (!chosen.length) return '';

  const lines = [];
  const skipped = omitted(names, 'grandstream');
  // No double hyphen anywhere in here: it cannot appear inside an XML comment,
  // and a file that will not parse is one the phone silently keeps its old
  // settings from.
  if (skipped.length) lines.push(`    <!-- No Grandstream vocoder id for: ${skipped.join(', ')} -->`);

  chosen.forEach((codec, i) => {
    const p = GRANDSTREAM_VOCODER_P[i];
    lines.push(`    <P${p}>${codec.grandstream}</P${p}>`);
  });
  return lines.join('\n');
}

/**
 * Snom: one ordered list on the identity. No double hyphen in the comment, as
 * for Grandstream: it cannot appear inside an XML comment.
 */
export function codecsSnom(names, { indent = '    ' } = {}) {
  const chosen = renderable(names, 'snom');
  if (!chosen.length) return '';
  const lines = [];
  const skipped = omitted(names, 'snom');
  if (skipped.length) lines.push(`${indent}<!-- No Snom codec name for: ${skipped.join(', ')} -->`);
  lines.push(`${indent}<codec_priority_list idx="1" perm="">${chosen.map((c) => c.snom).join(',')}</codec_priority_list>`);
  return lines.join('\n');
}

/**
 * Cisco multiplatform firmware: each codec switched on or off for line 1,
 * and the first three in order as its preferences (a phone has slots for
 * three).
 */
export function codecsCisco(names, { indent = '  ' } = {}) {
  const chosen = renderable(names, 'cisco');
  if (!chosen.length) return '';
  const lines = [];
  const skipped = omitted(names, 'cisco');
  if (skipped.length) lines.push(`${indent}<!-- No Cisco codec name for: ${skipped.join(', ')} -->`);
  const slots = ['Preferred_Codec_1_', 'Second_Preferred_Codec_1_', 'Third_Preferred_Codec_1_'];
  slots.forEach((slot, i) => lines.push(`${indent}<${slot}>${chosen[i]?.cisco ?? 'Unspecified'}</${slot}>`));
  for (const c of CODECS.filter((x) => x.cisco)) {
    lines.push(`${indent}<${c.cisco}_Enable_1_>${chosen.includes(c) ? 'Yes' : 'No'}</${c.cisco}_Enable_1_>`);
  }
  return lines.join('\n');
}
