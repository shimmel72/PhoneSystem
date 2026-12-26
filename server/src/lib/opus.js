/**
 * Whether the switch can do anything with Opus beyond passing it through.
 *
 * This is a check with a trap in it, and the trap is that every obvious way of
 * looking says yes.
 *
 * Opus is a *built-in* codec entry in Asterisk -- registered by the core in
 * main/codec_builtin.c, not by any codec module -- so on a switch with no Opus
 * support whatsoever:
 *
 *   `allow=opus` parses and is accepted, with no warning in the log;
 *   `core show codecs` lists opus, exactly as it does on a switch that has it;
 *   the SDP offers opus, and a phone that answers in opus gets a working call.
 *
 * All of that is passthrough: two legs that agreed on opus talking to each
 * other. The moment anything has to *convert* it -- a call out to the carrier,
 * which this platform gives ulaw and alaw; a recording; a voicemail; a prompt
 * read from disk -- a converter has to exist, and in every Asterisk released
 * to date it is an external module. codecs/codecs.xml in the Asterisk source
 * marks codec_opus with support_level "external" and points at a download; the
 * distributions that ship one instead build it from libopus and call it
 * codec_opus_open_source.so. Neither is in the tarball.
 *
 * So there is exactly one question that answers itself, and it is the
 * translation matrix: `core show translation` prints a row and a column per
 * format, and on a switch that cannot transcode opus every cell in both is a
 * dash. That is the same table, from the same command, on the same machine
 * whose `core show codecs` proudly lists opus.
 *
 * Nothing here talks to a switch. It reads what a switch said, so the parsing
 * can be tested against real output from both states rather than against an
 * idea of what the output looks like.
 */

/**
 * The two names the converter goes by.
 *
 * codec_opus.so is Digium's prebuilt binary, fetched by menuselect. The
 * open_source one is built against libopus and is what Debian, Ubuntu and the
 * various platform distributions ship. They do the same job and only one of
 * them is ever loaded, so the name is worth reporting -- somebody looking for
 * the wrong one concludes it is missing.
 */
export const TRANSCODERS = ['codec_opus.so', 'codec_opus_open_source.so'];

/**
 * Not a converter. It negotiates the fmtp line -- sample rate, FEC, the
 * bitrate ceiling -- and it is in the tarball, so it is nearly always loaded
 * and is nearly always what somebody has found when they say "opus is
 * installed".
 */
export const ATTRIBUTE_MODULE = 'res_format_attr_opus.so';

/** The switch was not asked, or answered with something that is not an answer. */
const noAnswer = (text) =>
  !text || !text.trim() || /No such command|Unable to connect|command not found/i.test(text);

/**
 * `module show like opus`, as rows.
 *
 *   codec_opus_open_source.so      Opus Coder/Decoder      0    Running    unknown
 *
 * Note "Not Running" contains "Running", which is the kind of detail that
 * turns this check into one that always passes.
 */
export function parseModules(text) {
  if (noAnswer(text)) return null;
  const rows = [];
  for (const line of text.split('\n')) {
    const name = /^(\S+\.so)\s+\S/.exec(line)?.[1];
    if (!name) continue;
    rows.push({ name, running: /\bRunning\b/.test(line) && !/\bNot Running\b/.test(line) });
  }
  return rows;
}

/**
 * `core show translation`, as a lookup.
 *
 * The table is a header of destination formats and then one row per source
 * format, each cell either a cost in microseconds or a dash for "there is no
 * path". Rows whose width does not match the header are dropped rather than
 * guessed at: a misread cell here is a confident answer about the wrong pair
 * of codecs.
 */
export function parseTranslation(text) {
  if (noAnswer(text)) return null;

  const lines = text.split('\n');
  const marker = lines.findIndex((l) => /Destination Format/i.test(l));
  let header = -1;
  if (marker >= 0) {
    header = lines.findIndex((l, i) => i > marker && l.trim());
  } else {
    // No preamble -- an older wording, or output that has been trimmed. The
    // header is the one line made entirely of format names.
    header = lines.findIndex(
      (l) => /\bulaw\b/.test(l) && l.trim().split(/\s+/).every((t) => /^[a-z][a-z0-9]*$/i.test(t)),
    );
  }
  if (header < 0) return null;

  const formats = lines[header].trim().split(/\s+/);
  const table = new Map();
  for (const line of lines.slice(header + 1)) {
    const cells = line.trim().split(/\s+/);
    if (cells.length !== formats.length + 1) continue;
    const [from, ...rest] = cells;
    table.set(from, new Map(formats.map((to, i) => [to, rest[i]])));
  }
  if (!table.size) return null;

  return {
    formats,
    /** The cost of converting one to the other, or null where there is no path. */
    cost(from, to) {
      const cell = table.get(from)?.get(to);
      return cell === undefined || cell === '-' ? null : cell;
    },
    has(from, to) {
      return this.cost(from, to) !== null;
    },
    /** Whether this format appears in the matrix at all. */
    knows(format) {
      return table.has(format) || formats.includes(format);
    },
  };
}

/**
 * What the switch's two answers add up to.
 *
 * The matrix decides where it can be read, because it is the only one of the
 * two that is about capability rather than about a file being present. The
 * module list is the fallback and, either way, the thing to report: "opus does
 * not transcode" sends somebody nowhere, and "codec_opus_open_source.so is not
 * loaded" sends them somewhere.
 */
export function opusSupport({ modules = '', translation = '' } = {}) {
  const mods = parseModules(modules);
  const matrix = parseTranslation(translation);

  const found = mods?.find((m) => TRANSCODERS.includes(m.name)) ?? null;
  const attribute = mods?.some((m) => m.name === ATTRIBUTE_MODULE && m.running) ?? null;

  // Both directions, because they are separate answers and a half-loaded
  // converter is a call that can be heard in one direction only.
  const decodes = matrix ? matrix.formats.some((f) => f !== 'opus' && matrix.has('opus', f)) : null;
  const encodes = matrix ? matrix.formats.some((f) => f !== 'opus' && matrix.has(f, 'opus')) : null;

  const transcodes =
    matrix && matrix.knows('opus')
      ? Boolean(decodes && encodes)
      : found
        ? found.running
        : mods
          ? false
          : null;

  return {
    /** False when the CLI could not be reached -- which is not the same as "no". */
    asked: Boolean(mods || matrix),
    /** The converter module, whichever of the two names it goes by. */
    transcoder: found?.name ?? null,
    transcoderLoaded: found ? found.running : mods ? false : null,
    attribute,
    decodes,
    encodes,
    transcodes,
    /** Whether the matrix was readable, i.e. whether the above was measured. */
    measured: Boolean(matrix && matrix.knows('opus')),
  };
}

/**
 * What a reply to `core show translation` says, or null when it is no answer:
 * the switch was not running, was still starting, or could not be asked.
 */
export function readConversions(translation) {
  const matrix = parseTranslation(translation);
  // Every Asterisk that has finished starting converts G.711 to the plain
  // audio it mixes in ("slin8" in this table). One that does not say so is not
  // a table to go by.
  if (!matrix?.has('ulaw', 'slin8')) return null;
  const both = (codec) => matrix.has(codec, 'ulaw') && matrix.has('ulaw', codec);
  return { opus: both('opus'), g722: both('g722') };
}

/** A stored codec list -- "ulaw,alaw,opus" -- as names. */
export const codecList = (raw) =>
  String(raw ?? '')
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);

export const offersOpus = (raw) => codecList(raw).includes('opus');

/**
 * Offers opus and nothing else.
 *
 * The distinction the whole check turns on. An endpoint offering opus *and*
 * G.711 on a switch that cannot convert simply never uses opus -- the calls
 * work and the setting quietly does nothing. An endpoint offering only opus on
 * the same switch cannot be given a prompt, cannot be recorded, cannot leave a
 * voicemail and cannot reach the carrier, and every one of those fails as
 * silence rather than as an error anybody sees.
 */
export const opusOnly = (raw) => {
  const list = codecList(raw);
  return list.length > 0 && list.every((c) => c === 'opus');
};

/**
 * How to get the converter, for a switch built from the Asterisk tarball --
 * which is what docs/deploy-centos10.md builds.
 *
 * Deliberately the menuselect route rather than a URL to paste: the binary is
 * matched to the Asterisk version and the architecture, so a link is right
 * until the next upgrade, and menuselect fetches the one that fits.
 */
export const INSTALL_STEPS = [
  'cd /usr/src/asterisk-22*   # wherever the source tree is',
  'sudo ./configure',
  'sudo make menuselect       # Codec Translators -> codec_opus (marked "external"), Save & Exit',
  'sudo make && sudo make install',
  'sudo asterisk -rx "module load codec_opus.so"',
];
