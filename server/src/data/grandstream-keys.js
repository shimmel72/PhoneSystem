/**
 * Which keys each Grandstream has, and the number of every setting on them.
 *
 * A Grandstream setting is a number, a P-value, and one that is wrong is not
 * ignored: the phone stores it against whatever that number is. So nothing
 * here is worked out from a pattern somebody noticed. Every count and every
 * number was read from the configuration templates Grandstream publishes, one
 * section per model:
 *
 *   https://documentation.grandstream.com/knowledge-base/configuration-templates/
 *     GXP2130/2140/2160/2170/2135, firmware 1.0.11.106
 *     GRP2612 to GRP2670, firmware 1.0.13.127 and 1.0.15.8
 *     GRP2602 to GRP2604, firmware 1.0.7.66 and 1.0.7.71
 *
 * and the numbers of a given key are the same in all five. What each kind of
 * key does is from the administration guides beside them:
 *
 *   https://documentation.grandstream.com/knowledge-base/grp261x-grp262x-grp263x-series-administration-guide/
 *   https://documentation.grandstream.com/knowledge-base/gxp21xx-series-administration-guide/
 *
 * NOT TRIED ON A REAL PHONE. No Grandstream has been in front of this project,
 * and the pages say so until one has.
 *
 * Two kinds of key. A VPK (virtual multi-purpose key) is one of the keys
 * beside the screen, over as many pages as the model has; the first few are
 * fixed and the rest are added to the phone one after another. An MPK is one of
 * the separate paper-labelled keys the GXP2130, GXP2160, GRP2604, GRP2614,
 * GRP2616, GRP2634 and GRP2636 have as well.
 */

/** VPKs that are always there, how many VPKs in all, keys on the first page, and MPKs. */
const model = (fixed, vpk, page, mpk = 0) => ({ fixed, vpk, page, mpk });
export const GRANDSTREAM_KEY_MODELS = {
  GXP2130: model(3, 12, 3, 8),
  GXP2135: model(8, 32, 8),
  GXP2140: model(4, 16, 4),
  GXP2160: model(6, 24, 6, 24),
  GXP2170: model(12, 48, 12),
  GRP2602: model(4, 8, 4),
  GRP2603: model(6, 12, 6),
  GRP2604: model(6, 12, 6, 10),
  GRP2610: model(2, 8, 2),
  GRP2611: model(3, 12, 3),
  GRP2612: model(4, 16, 4),
  GRP2613: model(6, 24, 6),
  GRP2614: model(4, 16, 4, 24),
  GRP2615: model(5, 40, 10),
  GRP2616: model(6, 24, 6, 24),
  GRP2624: model(4, 32, 8),
  GRP2634: model(4, 32, 8, 10),
  GRP2636: model(12, 48, 12, 24),
  GRP2650: model(12, 56, 14),
  GRP2670: model(12, 48, 12),
};

/** Mode, account, label and value of VPK n. */
function vpkNumbers(n) {
  if (n <= 6) return [1361 + 2 * n, 1362 + 2 * n, 1463 + 2 * n, 1464 + 2 * n];
  const first = n <= 48 ? 23800 + 4 * (n - 7) : 33800 + 4 * (n - 49);
  return [first, first + 1, first + 2, first + 3];
}

/** The same for MPK n. The first seven keep their modes apart from the rest. */
function mpkNumbers(n) {
  if (n <= 7) return [322 + n, 298 + 3 * n, 299 + 3 * n, 300 + 3 * n];
  const first = n <= 18 ? 353 + 4 * (n - 8) : 1440 + 4 * (n - 19);
  return [first, first + 1, first + 2, first + 3];
}

/*
 * What a key is set to. The fixed VPKs of a GXP count differently from every
 * other key Grandstream makes, its own added VPKs and MPKs included: 1 is
 * Busy Lamp Field everywhere else and a shared line there. Written with the
 * wrong set, a colleague's lamp becomes somebody's line.
 */
export const KEY_MODES = { none: -1, speed_dial: 0, blf: 1, dial_dtmf: 5, call_park: 9 };
export const GXP_FIXED_MODES = { none: -1, speed_dial: 10, blf: 11, dial_dtmf: 15, call_park: 19 };

/** Label and value lengths the templates give for a VPK. */
export const MAX_LABEL = 32;
export const MAX_VALUE = 64;

/** What is dialled in front of a flashing key's number to answer it (account 1's BLF Call-pickup Prefix). */
export const PICKUP_PREFIX_P = 1347;

/**
 * The model in whatever says it: what somebody typed ("GRP2614", "gxp 2170",
 * "GRP2612W") or the name a phone gives when it fetches. Null when it names no
 * model in the table, which is the answer for a Grandstream with no published
 * keys as well as for another make altogether. The first exact model named is
 * the answer: a phone that says it is a GRP2601 is not given the numbers of the
 * GRP2612 somebody recorded it as.
 */
export function grandstreamModel(...said) {
  for (const text of said) {
    const m = /\bG([RX])P[\s-]*(\d{4})/i.exec(String(text ?? ''));
    const name = m && `G${m[1].toUpperCase()}P${m[2]}`;
    if (name) return Object.hasOwn(GRANDSTREAM_KEY_MODELS, name) ? name : null;
  }
  return null;
}

/** How many keys can be set on a model, or null when that is not published here. */
export function grandstreamKeyCount(name) {
  const m = GRANDSTREAM_KEY_MODELS[name];
  return m ? m.vpk + m.mpk : null;
}

/**
 * Every key of a model in the order somebody would count them on the desk:
 * the keys beside the screen, then the separate ones, then the pages behind
 * the first. Position 1 is the first of them, which is the phone's own line.
 *
 *   { position, key: 'VPK 5', added, modes, p: { mode, account, label, value } }
 *
 * `added` is a VPK that exists only once it has been written; see
 * keysGrandstream in lib/phone-keys.js for what that asks of a file.
 */
export function grandstreamSlots(name) {
  const m = GRANDSTREAM_KEY_MODELS[name];
  if (!m) return [];
  const vpk = (n) => ({
    key: `VPK ${n}`,
    vpk: n,
    added: n > m.fixed,
    modes: name.startsWith('GXP') && n <= m.fixed ? GXP_FIXED_MODES : KEY_MODES,
    numbers: vpkNumbers(n),
  });
  const mpk = (n) => ({ key: `MPK ${n}`, vpk: null, added: false, modes: KEY_MODES, numbers: mpkNumbers(n) });
  const from = (count, first = 1) => Array.from({ length: Math.max(0, count) }, (_, i) => first + i);
  return [
    ...from(m.page).map(vpk),
    ...from(m.mpk).map(mpk),
    ...from(m.vpk - m.page, m.page + 1).map(vpk),
  ].map(({ numbers: [mode, account, label, value], ...slot }, i) => ({
    position: i + 1,
    ...slot,
    p: { mode, account, label, value },
  }));
}
