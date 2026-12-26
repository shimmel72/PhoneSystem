import { db } from '../db/index.js';
import { codecList, offersOpus } from './opus.js';

/**
 * Which codecs a phone or a trunk is offered, given what the switch can
 * convert.
 *
 * Asterisk offers opus whether or not it can turn opus into anything else:
 * the converter is an add-on that is not in the Asterisk sources (lib/opus.js).
 * On a switch without it, a phone that settles on opus is connected to a
 * G.711 phone or to the carrier -- 911 included -- and the call is dropped the
 * moment it is answered, because there is no way to join the two. A trunk that
 * settles on opus fails a G.711 phone's call the same way. The phone shows an
 * ordinary answered call that ended, so nothing says why.
 *
 * So opus is offered only once the switch has said it can convert it, and to
 * nothing at all until then. All or nothing, because half of it is the same
 * fault: with opus on the trunk and not on the phones, a carrier that picks
 * opus cuts off every phone. Every phone here can speak G.711 and so can every
 * carrier, so leaving opus out costs sound quality and never a call.
 *
 * Decided as the switch's files are written and not in the devices table: the
 * codecs chosen for a device stay as they were chosen, the screens and the
 * mobile app are told what they always were, and opus comes back by itself a
 * minute after the converter is installed.
 */

const KEY = 'switch_codecs';

/** Keeps the switch's answer (readConversions, lib/opus.js) for whoever writes its files next. True when it changed. */
export function rememberConversions(answer) {
  const value = JSON.stringify({ opus: Boolean(answer.opus), g722: Boolean(answer.g722) });
  return db
    .prepare(
      `INSERT INTO platform_settings (key, value, updated_by) VALUES (?, ?, 'the phone system')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
          WHERE value != excluded.value`,
    )
    .run(KEY, value).changes > 0;
}

/** What the switch last said it can convert: true or false for each, null when it has not been asked. */
export function switchConverts() {
  try {
    const row = db.prepare('SELECT value FROM platform_settings WHERE key = ?').get(KEY);
    const said = JSON.parse(row?.value || '{}');
    return { opus: said.opus ?? null, g722: said.g722 ?? null };
  } catch {
    // A database from before the table, or a value nobody here wrote.
    return { opus: null, g722: null };
  }
}

/**
 * The `allow=` list for a phone or a trunk whose own list is `chosen`.
 *
 * `browser` is a browser phone. Every browser speaks G.722, so it gets that in
 * opus's place where the switch converts it: still wideband, and the converter
 * for it comes with Asterisk.
 */
export function offeredCodecs(chosen, { browser = false } = {}) {
  const converts = switchConverts();
  if (converts.opus === true || !offersOpus(chosen)) return chosen;
  const rest = codecList(chosen).filter((codec) => codec !== 'opus');
  // Opus and nothing else. G.711 is put in front of it and it is left there
  // last, so a device that truly has nothing else still reaches its like.
  if (!rest.length) return 'ulaw,alaw,opus';
  if (browser && converts.g722 === true && !rest.includes('g722')) rest.unshift('g722');
  return rest.join(',');
}

/** What a browser phone's owner should know about its sound, for the list of switch problems. */
export function switchCodecProblems() {
  if (switchConverts().opus !== false) return [];
  return [
    'The phone system does not have the opus converter, so browser phones and the mobile app use ordinary phone-quality ' +
      'audio (G.722 or G.711) instead of opus. Calls, 911 included, work. For better sound on poor connections the platform ' +
      'operator can install the converter: sudo node scripts/opus-check.mjs on the server lists the steps.',
  ];
}
