import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  opusSupport, parseModules, parseTranslation, codecList, offersOpus, opusOnly, TRANSCODERS,
} from '../src/lib/opus.js';

/**
 * Whether the switch can convert Opus, which is not the question anybody
 * thinks they are asking.
 *
 * The portal puts opus on every endpoint and first on a mobile app install;
 * the carrier trunk is ulaw and alaw. So every call that leaves an account is
 * a conversion -- and the converter is not in the Asterisk tarball. It is an
 * external module in every release to date, and on a switch that does not have
 * it every check somebody would think of still says yes: `allow=opus` is
 * accepted silently, `core show codecs` lists opus, `module show like opus`
 * finds res_format_attr_opus.so loaded, and the SDP offers it. What actually
 * happens is that the call falls back to G.711 for ever and nothing says so.
 *
 * The fixtures below are real output from a real Asterisk, captured twice:
 * once with the converter loaded and once with it unloaded and nothing else
 * changed. That is what makes them worth having -- the difference between them
 * is the whole check, and it is one row and one column of dashes.
 */

/** `module show like opus`, converter loaded. */
const MODULES_WITH = `Module                         Description                              Use Count  Status      Support Level
codec_opus_open_source.so      Opus Coder/Decoder                       0          Running           unknown
format_ogg_opus_open_source.so OGG/Opus audio                           0          Running              core
res_format_attr_opus.so        Opus Format Attribute Module             1          Running              core
3 modules loaded`;

/** The same switch a second later, converter unloaded. */
const MODULES_WITHOUT = `Module                         Description                              Use Count  Status      Support Level
format_ogg_opus_open_source.so OGG/Opus audio                           0          Running              core
res_format_attr_opus.so        Opus Format Attribute Module             1          Running              core
2 modules loaded`;

/**
 * `core show translation`, cut to five formats and otherwise untouched -- the
 * costs are the ones the switch printed.
 */
const matrix = (opusRow, opusColumn) => `         Translation times between formats (in microseconds) for one second of data
          Source Format (Rows) Destination Format (Columns)

             ulaw  alaw slin8  g722  opus
     ulaw       - 9150  9000 17250 ${opusColumn[0]}
     alaw    9150     -  9000 17250 ${opusColumn[1]}
    slin8    6000  6000     -  8250 ${opusColumn[2]}
     g722   15600 15600  9600     - ${opusColumn[3]}
     opus ${opusRow}`;

const TRANSLATION_WITH = matrix('  15000 15000  9000 14999     -', ['15000', '15000', ' 6000', '14999']);
const TRANSLATION_WITHOUT = matrix('      -     -     -     -     -', ['    -', '    -', '    -', '    -']);

describe('reading what the switch said about opus', () => {
  test('a module list is read down to which ones are actually running', () => {
    const mods = parseModules(MODULES_WITH);
    assert.equal(mods.length, 3);
    assert.deepEqual(mods.find((m) => m.name === 'codec_opus_open_source.so'), {
      name: 'codec_opus_open_source.so',
      running: true,
    });
  });

  test('"Not Running" is not "Running"', () => {
    // It contains the word, so the obvious test passes on a module that is
    // installed and doing nothing -- which is one of the two ways this fails.
    const mods = parseModules(
      MODULES_WITH.replace('0          Running           unknown', '0          Not Running       unknown'),
    );
    assert.equal(mods.find((m) => m.name === 'codec_opus_open_source.so').running, false);
  });

  test('the matrix is read as costs, and a dash means there is no path', () => {
    const m = parseTranslation(TRANSLATION_WITH);
    assert.deepEqual(m.formats, ['ulaw', 'alaw', 'slin8', 'g722', 'opus']);
    assert.equal(m.cost('opus', 'ulaw'), '15000');
    assert.equal(m.cost('ulaw', 'ulaw'), null);
    assert.ok(m.knows('opus'));
  });

  test('output that could not be parsed is not read as an empty matrix', () => {
    // An empty matrix and a matrix full of dashes look the same to a careless
    // reader, and one of them means "I could not tell".
    assert.equal(parseTranslation(''), null);
    assert.equal(parseTranslation('Unable to connect to remote asterisk'), null);
    assert.equal(parseModules('No such command "module show like opus"'), null);
  });
});

describe('whether this switch can convert opus', () => {
  test('loaded, and the matrix agrees: yes, both ways', () => {
    const state = opusSupport({ modules: MODULES_WITH, translation: TRANSLATION_WITH });
    assert.equal(state.transcodes, true);
    assert.equal(state.decodes, true);
    assert.equal(state.encodes, true);
    assert.equal(state.transcoder, 'codec_opus_open_source.so');
    assert.equal(state.measured, true);
  });

  test('the module people find is not the one that converts', () => {
    // res_format_attr_opus.so ships in the tarball, is loaded on essentially
    // every switch, and has "opus" in its name -- so `module show like opus`
    // comes back with something on a switch that cannot convert a frame. This
    // is the whole trap, and the difference is one row of dashes.
    const state = opusSupport({ modules: MODULES_WITHOUT, translation: TRANSLATION_WITHOUT });
    assert.equal(state.transcodes, false);
    assert.equal(state.decodes, false);
    assert.equal(state.encodes, false);
    assert.equal(state.transcoder, null);
    // And it is still worth saying that the attribute module is there, because
    // it is the thing that will be pointed at in the argument that follows.
    assert.equal(state.attribute, true);
  });

  test('the matrix outranks the module list', () => {
    // A converter that is loaded and translating nothing is a real state --
    // it initialised and failed, or it was built against a different Asterisk
    // -- and the file being present is not evidence against the switch's own
    // account of what it can do.
    const state = opusSupport({ modules: MODULES_WITH, translation: TRANSLATION_WITHOUT });
    assert.equal(state.transcodes, false);
    assert.equal(state.transcoder, 'codec_opus_open_source.so');
  });

  test('either name counts, since the two builds go by different ones', () => {
    // Digium's prebuilt binary is codec_opus.so; everything built from libopus
    // is codec_opus_open_source.so. Somebody looking for the wrong one
    // concludes it is missing.
    const digium = MODULES_WITH.replace(/codec_opus_open_source\.so\s{6}/, 'codec_opus.so                  ');
    assert.equal(opusSupport({ modules: digium, translation: TRANSLATION_WITH }).transcoder,
      'codec_opus.so');
    assert.deepEqual(TRANSCODERS, ['codec_opus.so', 'codec_opus_open_source.so']);
  });

  test('a switch that answers and has no opus module at all is a no', () => {
    const state = opusSupport({ modules: '0 modules loaded', translation: '' });
    assert.equal(state.asked, true);
    assert.equal(state.transcodes, false);
  });

  test('not being able to ask is a third answer, not a no', () => {
    // Run as anybody but root, `asterisk -rx` prints this. Reporting it as
    // "opus is missing" sends somebody to rebuild a switch that is fine.
    const state = opusSupport({
      modules: 'Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)',
      translation: 'Unable to connect to remote asterisk',
    });
    assert.equal(state.asked, false);
    assert.equal(state.transcodes, null);
    assert.equal(state.measured, false);
  });
});

describe('what an endpoint is offering', () => {
  test('a stored codec list is read the way Asterisk reads it', () => {
    assert.deepEqual(codecList(' ulaw, alaw ,OPUS '), ['ulaw', 'alaw', 'opus']);
    assert.deepEqual(codecList(''), []);
    assert.equal(offersOpus('ulaw,alaw,opus'), true);
    assert.equal(offersOpus('ulaw,alaw'), false);
  });

  test('offering opus as well as G.711 is degraded; offering only opus is broken', () => {
    // The pivot the whole report turns on. With G.711 in the list a switch
    // that cannot convert simply answers in G.711 -- the calls work and the
    // setting quietly does nothing. With nothing else in the list there is no
    // fallback: no prompt can be played to it, it cannot be recorded, it
    // cannot leave a voicemail and it cannot reach the carrier, and every one
    // of those is silence rather than an error anybody sees.
    assert.equal(opusOnly('opus'), true);
    assert.equal(opusOnly(' OPUS '), true);
    assert.equal(opusOnly('opus,ulaw'), false);
    assert.equal(opusOnly(''), false);
  });
});
