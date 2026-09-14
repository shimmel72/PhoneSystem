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
 * @property {string} [yealink]      account.N.codec.X.payload_type, Yealink's spelling
 * @property {number} [yealinkRtpmap] account.N.codec.X.rtpmap, the payload number it advertises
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
    yealinkRtpmap: 107,
    fanvil: 'opus',
    polycom: 'Opus',
    grandstream: 123,
  },
  {
    name: 'g722',
    label: 'G.722',
    hint: 'HD voice between desk phones on the same network. Every vendor here supports it.',
    wideband: true,
    yealink: 'G722',
    yealinkRtpmap: 9,
    fanvil: 'G722',
    polycom: 'G722',
    grandstream: 9,
  },
  {
    name: 'ulaw',
    label: 'G.711 u-law',
    hint: 'What North American carriers speak. Keep it on any line that reaches the PSTN.',
    wideband: false,
    yealink: 'PCMU',
    yealinkRtpmap: 0,
    fanvil: 'PCMU',
    polycom: 'G711_Mu',
    grandstream: 0,
  },
  {
    name: 'alaw',
    label: 'G.711 A-law',
    hint: 'The same thing outside North America.',
    wideband: false,
    yealink: 'PCMA',
    yealinkRtpmap: 8,
    fanvil: 'PCMA',
    polycom: 'G711_A',
    grandstream: 8,
  },
  {
    name: 'g729',
    label: 'G.729',
    hint: 'An eighth of the bandwidth and it sounds like it. For sites on a thin link.',
    wideband: false,
    yealink: 'G729',
    yealinkRtpmap: 18,
    fanvil: 'G729',
    polycom: 'G729_AB',
    grandstream: 18,
  },
  {
    name: 'g726',
    label: 'G.726 (32k)',
    hint: 'Half of G.711 without a licence. Older handsets and some ATAs.',
    wideband: false,
    yealink: 'G726-32',
    yealinkRtpmap: 2,
    fanvil: 'G726-32',
    grandstream: 2,
    // Polycom spells this per-rate and per-firmware, so it is left out rather
    // than guessed. See the note at the top of this file.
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
 * How many codec slots a Yealink table has. Twelve covers every desk phone
 * and base station this platform ships a template for; a slot number the
 * firmware does not have is ignored, so being one too many costs nothing and
 * being one too few leaves a codec the file never turned off.
 */
export const YEALINK_CODEC_SLOTS = 12;

/**
 * Yealink's codec table: numbered slots, each carrying one codec.
 *
 * This has been wrong twice, in opposite directions, and both times the
 * phone said nothing -- a Yealink discards a parameter name it does not
 * recognise without a word, so every wrong form provisioned cleanly and left
 * the handset on the codecs it shipped with. What Yealink documents, and
 * what every template in the wild writes, is a slot with four lines:
 *
 *     account.1.codec.1.enable = 1
 *     account.1.codec.1.payload_type = opus
 *     account.1.codec.1.priority = 1
 *     account.1.codec.1.rtpmap = 107
 *
 * The first version here wrote the slot without its rtpmap. A slot keeps
 * the payload number it already had, so opus written into a slot that had
 * held PCMU went out advertised as payload 0, which is PCMU, and no call was
 * ever negotiated on it. The second version concluded from that failure that
 * the numbered form itself was wrong, and wrote the table indexed by codec
 * name -- account.1.codec.opus.enable -- which is not a form Yealink has, so
 * the whole block was ignored instead of one line of it. This is the third,
 * and it is the documented one with nothing left out.
 *
 * The payload names are Yealink's spellings and the numbers are the ones
 * its own defaults use, recorded on each codec above rather than derived.
 *
 * The zeroes are not padding. The table belongs to the phone: a slot left
 * unwritten keeps whatever the handset shipped with, so a phone told to
 * prefer Opus still offers G.729 further down its list until it is told
 * not to. Turning off every slot past the chosen ones is what makes this a
 * list rather than a prefix.
 */
export function codecsYealink(names, { account = 1 } = {}) {
  const chosen = renderable(names, 'yealink');
  if (!chosen.length) return '';

  const lines = [];
  const skipped = omitted(names, 'yealink');
  if (skipped.length) lines.push(`## Not set here, no Yealink parameter for it: ${skipped.join(', ')}`);

  chosen.forEach((codec, i) => {
    const slot = i + 1;
    lines.push(
      `account.${account}.codec.${slot}.enable = 1`,
      `account.${account}.codec.${slot}.payload_type = ${codec.yealink}`,
      `account.${account}.codec.${slot}.priority = ${slot}`,
      `account.${account}.codec.${slot}.rtpmap = ${codec.yealinkRtpmap}`,
    );
  });

  for (let slot = chosen.length + 1; slot <= YEALINK_CODEC_SLOTS; slot++) {
    lines.push(`account.${account}.codec.${slot}.enable = 0`);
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

export function codecsGrandstream(names, { first = 57, slots = 8 } = {}) {
  const chosen = renderable(names, 'grandstream').slice(0, slots);
  if (!chosen.length) return '';

  const lines = [];
  const skipped = omitted(names, 'grandstream');
  // No double hyphen anywhere in here: it cannot appear inside an XML comment,
  // and a file that will not parse is one the phone silently keeps its old
  // settings from.
  if (skipped.length) lines.push(`    <!-- No Grandstream vocoder id for: ${skipped.join(', ')} -->`);

  chosen.forEach((codec, i) => {
    const p = first + i;
    lines.push(`    <P${p}>${codec.grandstream}</P${p}>`);
  });
  return lines.join('\n');
}
