import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Greetings: what a caller hears before the beep.
 *
 * Two things make this area quietly wrong rather than loudly broken.
 *
 * The *format*. Asterisk's format_wav reads 16-bit mono PCM at 8000 Hz and
 * nothing else. Give it the 44.1 kHz stereo file a laptop produces and it
 * does not complain -- it plays it at the wrong speed, or plays nothing, and
 * the only evidence is a caller hearing a chipmunk. So the conversion happens
 * on the way in and is checked here.
 *
 * The *filename*. app_voicemail reads `unavail.wav` and `temp.wav` from the
 * mailbox directory. A greeting saved anywhere else saves cleanly, appears on
 * the screen, and is played to nobody -- and its opposite is worse: clearing
 * the database column while leaving temp.wav on disk means the holiday
 * greeting keeps playing while the portal says it is off.
 */

let db;
let audio;
let voicemail;
let dir;

/** A WAV of `seconds` at whatever shape, so the converter has something real. */
function makeWav({ seconds = 1, rate = 44100, channels = 2, bits = 16, codec = 1, hz = 440 } = {}) {
  const width = bits / 8;
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * channels * width);
  for (let f = 0; f < frames; f++) {
    const v = Math.sin((2 * Math.PI * hz * f) / rate) * 0.5;
    for (let c = 0; c < channels; c++) {
      const at = (f * channels + c) * width;
      if (codec === 3 && bits === 32) data.writeFloatLE(v, at);
      else if (bits === 8) data.writeUInt8(Math.round(v * 127 + 128), at);
      else if (bits === 16) data.writeInt16LE(Math.round(v * 32767), at);
      else if (bits === 24) data.writeIntLE(Math.round(v * 8388607), at, 3);
      else if (bits === 32) data.writeInt32LE(Math.round(v * 2147483647), at);
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(codec, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * width, 28);
  header.writeUInt16LE(channels * width, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('converting a recording for Asterisk', () => {
  before(async () => {
    audio = await import('../src/services/audio.js');
  });

  test('a 44.1 kHz stereo file becomes 8 kHz mono', () => {
    // The whole point. Stored as uploaded, this plays at five times speed.
    const out = audio.toAsteriskWav(makeWav({ seconds: 2 }), 'greeting.wav');
    const parsed = audio.parseWav(out);
    assert.deepEqual(
      { rate: parsed.rate, channels: parsed.channels, bits: parsed.bits, codec: parsed.codec },
      { rate: 8000, channels: 1, bits: 16, codec: 1 },
    );
    // And it still runs for two seconds, rather than being truncated or
    // stretched -- which is the way a resample usually goes wrong.
    assert.ok(Math.abs(audio.secondsOf(out) - 2) < 0.05, `got ${audio.secondsOf(out)}s`);
  });

  for (const shape of [
    { bits: 8, channels: 1, rate: 22050 },
    { bits: 24, channels: 2, rate: 48000 },
    { bits: 32, channels: 1, rate: 16000 },
    { bits: 32, codec: 3, channels: 2, rate: 96000 }, // IEEE float, what a DAW exports
    { bits: 16, channels: 1, rate: 8000 }, // already right
  ]) {
    test(`${shape.bits}-bit ${shape.codec === 3 ? 'float ' : ''}${shape.channels}ch at ${shape.rate} converts`, () => {
      const out = audio.toAsteriskWav(makeWav({ seconds: 1, ...shape }), 'g.wav');
      const parsed = audio.parseWav(out);
      assert.equal(parsed.rate, 8000);
      assert.equal(parsed.channels, 1);
      assert.equal(parsed.bits, 16);
      assert.ok(Math.abs(audio.secondsOf(out) - 1) < 0.05);
      // Audio, not silence. A converter that returns the right header and an
      // empty buffer passes every check above.
      assert.ok(parsed.data.some((b) => b !== 0), 'the converted file is silent');
    });
  }

  test('a WAV with chunks before the data is read correctly', () => {
    // Anything written by a real editor carries LIST/INFO chunks. Reading
    // from byte 44 on one of those returns metadata interpreted as audio --
    // half a second of noise where the greeting should be.
    const plain = makeWav({ seconds: 1, rate: 8000, channels: 1 });
    const info = Buffer.alloc(8 + 10);
    info.write('LIST', 0);
    info.writeUInt32LE(10, 4);
    info.write('INFOIART', 8);
    const withInfo = Buffer.concat([plain.subarray(0, 36), info, plain.subarray(36)]);
    withInfo.writeUInt32LE(withInfo.length - 8, 4);

    const parsed = audio.parseWav(withInfo);
    assert.equal(parsed.rate, 8000);
    assert.equal(parsed.data.length, plain.length - 44);
  });

  test('an odd-sized chunk does not throw the walk off by one', () => {
    const plain = makeWav({ seconds: 0.5, rate: 8000, channels: 1 });
    const odd = Buffer.alloc(8 + 4); // 3 bytes of body, 1 of padding
    odd.write('junk', 0);
    odd.writeUInt32LE(3, 4);
    const built = Buffer.concat([plain.subarray(0, 36), odd, plain.subarray(36)]);
    built.writeUInt32LE(built.length - 8, 4);
    assert.ok(audio.parseWav(built), 'the data chunk was lost after an odd-sized one');
  });

  test('a truncated file gives back what is there rather than reading off the end', () => {
    const full = makeWav({ seconds: 1, rate: 8000, channels: 1 });
    const cut = full.subarray(0, full.length - 2000); // header still claims the full length
    const parsed = audio.parseWav(cut);
    assert.equal(parsed.data.length, cut.length - 44);
  });

  test('an empty recording is refused rather than saved as silence', () => {
    // Both look like success otherwise: the greeting saves, and callers hear
    // nothing at all.
    assert.throws(() => audio.toAsteriskWav(Buffer.alloc(0)), /empty/);
    assert.throws(
      () => audio.toAsteriskWav(makeWav({ seconds: 0, rate: 8000, channels: 1 })),
      /no audio in it/,
    );
  });

  test('something that is not audio says so in a way somebody can act on', () => {
    // "Could not convert" on a screen is the same as no message at all. What
    // a person needs to know is whether to re-export or ask for something to
    // be installed.
    audio.forgetFfmpeg();
    const notAudio = Buffer.from('%PDF-1.4\nthis is a document');
    try {
      audio.toAsteriskWav(notAudio, 'greeting.mp3');
      assert.fail('a PDF was accepted as a greeting');
    } catch (err) {
      assert.ok(err instanceof audio.AudioError);
      assert.match(err.message, audio.hasFfmpeg() ? /could not be read as audio/ : /ffmpeg is not installed/);
      // The advice used to be "upload a WAV", which stopped being true when
      // the portal started converting uploads in the browser: an MP3 picked
      // in the page never reaches this path at all. What is left here is a
      // format neither side can open, or an API client posting the file
      // directly -- so the message names both ways out.
      if (!audio.hasFfmpeg()) {
        assert.match(err.message, /through the portal, which converts it in the browser/);
        assert.match(err.message, /install ffmpeg/);
      }
    }
  });

  test('resampling averages rather than picking every n-th sample', () => {
    // Decimation is one line shorter and aliases badly -- everything above
    // 4 kHz folds back down into speech, which sounds like a broken
    // microphone. Checked on a signal designed to catch it: alternating
    // +1/-1 at the input rate is pure Nyquist, and averaging annihilates it
    // while picking every n-th sample returns a constant.
    const nyquist = new Float32Array(160);
    for (let i = 0; i < nyquist.length; i++) nyquist[i] = i % 2 ? -1 : 1;
    const out = audio.resample(nyquist, 16000, 8000);
    assert.equal(out.length, 80);
    assert.ok(out.every((v) => Math.abs(v) < 0.01), `aliased through: ${out.slice(0, 4)}`);
  });
});

describe('a mailbox greeting', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmgreet-'));
    process.env.DB_PATH = path.join(dir, 'v.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    voicemail = await import('../src/services/voicemail.js');
    audio = await import('../src/services/audio.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (3,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin) VALUES (1,3,'1001','Dana','1234')`,
    ).run();
  });

  beforeEach(() => {
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });
    db.prepare("UPDATE voicemail_boxes SET greeting_path='', temp_greeting_path='', temp_greeting_until=NULL").run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const box = () => db.prepare('SELECT * FROM voicemail_boxes WHERE id = 1').get();
  const wav = () => audio.toAsteriskWav(makeWav({ seconds: 1, rate: 8000, channels: 1 }), 'g.wav');

  test('it is written where app_voicemail looks for it', () => {
    // Not a path the portal invents. app_voicemail reads `unavail.wav` from
    // the mailbox directory; anywhere else is a greeting nobody plays.
    voicemail.saveGreeting(box(), 'unavail', wav());
    const at = path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001', 'unavail.wav');
    assert.ok(fs.existsSync(at), `expected the greeting at ${at}`);
    assert.equal(box().greeting_path, 'tenant-3/1001/unavail.wav');
  });

  test('the temporary greeting is a separate file, so turning it off restores the other', () => {
    voicemail.saveGreeting(box(), 'unavail', wav());
    voicemail.saveGreeting(box(), 'temp', wav(), { until: '2026-09-01T00:00:00.000Z' });

    const dirOf = path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001');
    assert.ok(fs.existsSync(path.join(dirOf, 'temp.wav')));
    assert.ok(fs.existsSync(path.join(dirOf, 'unavail.wav')));

    voicemail.clearGreeting(box(), 'temp');
    assert.ok(!fs.existsSync(path.join(dirOf, 'temp.wav')));
    assert.ok(fs.existsSync(path.join(dirOf, 'unavail.wav')), 'clearing the holiday greeting lost the normal one');
    assert.equal(box().greeting_path, 'tenant-3/1001/unavail.wav');
  });

  test('clearing removes the file, not just the column', () => {
    // The expensive direction. app_voicemail reads the directory, so a
    // cleared column with temp.wav still on disk means the holiday greeting
    // plays to every caller while the portal shows it as off.
    voicemail.saveGreeting(box(), 'temp', wav());
    voicemail.clearGreeting(box(), 'temp');
    assert.ok(!fs.existsSync(path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001', 'temp.wav')));
    assert.equal(box().temp_greeting_path, '');
    assert.equal(box().temp_greeting_until, null);
  });

  test('what is reported is what is on disk', () => {
    // Both sides move independently: somebody records a greeting from the
    // handset, or a spool is restored from a backup that predates one.
    voicemail.saveGreeting(box(), 'unavail', wav());
    fs.unlinkSync(path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001', 'unavail.wav'));

    const shown = voicemail.greetingsFor(box());
    assert.equal(shown.find((g) => g.kind === 'unavail').present, false,
      'the row still claims a greeting the caller cannot hear');
    // ...and the reverse: a file recorded on a handset shows up without the
    // portal having written the column.
    fs.writeFileSync(path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001', 'temp.wav'), wav());
    assert.equal(voicemail.greetingsFor(box()).find((g) => g.kind === 'temp').present, true);
  });

  test('a temporary greeting comes down by itself when its date passes', () => {
    // The whole value of an end date is that nobody has to remember. A
    // holiday greeting still playing in February is what this prevents.
    voicemail.saveGreeting(box(), 'temp', wav(), { until: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(voicemail.expireTempGreetings({ now: '2026-06-01T00:00:00.000Z' }), { due: 1, removed: 1 });
    assert.ok(!fs.existsSync(path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001', 'temp.wav')));
  });

  test('one that has not reached its date is left alone', () => {
    voicemail.saveGreeting(box(), 'temp', wav(), { until: '2026-12-25T00:00:00.000Z' });
    assert.deepEqual(voicemail.expireTempGreetings({ now: '2026-06-01T00:00:00.000Z' }), { due: 0, removed: 0 });
    assert.ok(fs.existsSync(path.join(process.env.VOICEMAIL_DIR, 'tenant-3', '1001', 'temp.wav')));
  });

  test('one with no end date stays until somebody takes it down', () => {
    voicemail.saveGreeting(box(), 'temp', wav());
    assert.deepEqual(voicemail.expireTempGreetings({ now: '2099-01-01T00:00:00.000Z' }), { due: 0, removed: 0 });
  });

  test('a playback token for one greeting does not fetch the other', () => {
    const forTemp = voicemail.greetingToken(1, 'temp', 7);
    assert.ok(voicemail.verifyGreetingToken(forTemp, 1, 'temp'));
    assert.equal(voicemail.verifyGreetingToken(forTemp, 1, 'unavail'), null);
    assert.equal(voicemail.verifyGreetingToken(forTemp, 2, 'temp'), null);
    // And a message token is not a greeting token, in either direction.
    assert.equal(voicemail.verifyGreetingToken(voicemail.playbackToken(1, 7), 1, 'temp'), null);
  });
});

describe('the greeting kinds the server offers and the page renders', () => {
  test('every kind the API returns has a label on the Voicemail page', () => {
    // Not hypothetical. `name` was added to the server's GREETINGS map and the
    // page's label map was not, so `label.title` threw -- and because it threw
    // while rendering the list, the *whole* greetings panel went blank for
    // every mailbox, not just the one kind that was missing. The server and
    // the page have to agree, so the agreement is checked.
    const server = fs.readFileSync(
      path.join(import.meta.dirname, '..', 'src', 'services', 'voicemail.js'),
      'utf8',
    );
    const kinds = [...
      /export const GREETINGS = \{([^}]*)\}/.exec(server)[1].matchAll(/(\w+)\s*:/g)
    ].map((m) => m[1]);
    assert.ok(kinds.length >= 3, `only found ${kinds.length} kinds: ${kinds}`);

    // The labels moved with the greetings panel into a shared module when a
    // ring group's form started needing the same panel. Same agreement, new
    // address.
    const page = fs.readFileSync(
      path.join(import.meta.dirname, '..', '..', 'web', 'src', 'components', 'voicemail-parts.tsx'),
      'utf8',
    );
    const labels = /const GREETING_LABEL = \{([\s\S]*?)\n\} as const;/.exec(page)[1];
    for (const kind of kinds) {
      assert.match(labels, new RegExp(`^\\s{2}${kind}: \\{`, 'm'), `no label for the "${kind}" greeting`);
    }
  });
});

describe('levelling a greeting', () => {
  /** A stereo WAV with the voice on one channel only, and silence on the other. */
  function panned({ seconds = 1, rate = 8000, amplitude = 0.5, channel = 0 } = {}) {
    const frames = Math.round(seconds * rate);
    const data = Buffer.alloc(frames * 2 * 2);
    for (let f = 0; f < frames; f++) {
      const v = Math.sin((2 * Math.PI * 440 * f) / rate) * amplitude;
      data.writeInt16LE(Math.round((channel === 0 ? v : 0) * 32767), f * 4);
      data.writeInt16LE(Math.round((channel === 1 ? v : 0) * 32767), f * 4 + 2);
    }
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  }

  /** Loudest sample in a converted file, 0..1. */
  const peakOf = (wav) => {
    const { data } = audio.parseWav(wav);
    let peak = 0;
    for (let i = 0; i + 1 < data.length; i += 2) {
      const v = Math.abs(data.readInt16LE(i)) / 32768;
      if (v > peak) peak = v;
    }
    return peak;
  };

  test('a voice on one channel only does not come out at half volume', () => {
    // The bug this exists for. Mixing to mono by averaging is the safe way to
    // avoid clipping and it costs exactly 6 dB on a hard-panned source --
    // which is what a lot of USB microphones and phone apps produce. The
    // greeting arrives audible, quiet, and indistinguishable from somebody
    // having recorded it badly.
    for (const channel of [0, 1]) {
      const out = audio.toAsteriskWav(panned({ channel, amplitude: 0.5 }), 'g.wav');
      assert.ok(
        peakOf(out) > 0.6,
        `voice on channel ${channel} came out at ${peakOf(out).toFixed(2)} of full scale`,
      );
    }
  });

  test('a quiet recording is lifted, and a hot one brought down', () => {
    // A phone at arm's length against a proper microphone is twenty-odd dB,
    // and over a telephone codec at 8 kHz the quiet one is hard to make out.
    const quiet = audio.toAsteriskWav(panned({ amplitude: 0.05 }), 'g.wav');
    const hot = audio.toAsteriskWav(panned({ amplitude: 1.0 }), 'g.wav');
    assert.ok(peakOf(quiet) > 0.6, `quiet stayed at ${peakOf(quiet).toFixed(2)}`);
    assert.ok(peakOf(hot) <= 0.75, `hot stayed at ${peakOf(hot).toFixed(2)}`);
    // Both land on the same target, which is the point -- one greeting should
    // not be twice as loud as the next.
    assert.ok(Math.abs(peakOf(quiet) - peakOf(hot)) < 0.05);
  });

  test('a muted microphone is not amplified into a roar of hiss', () => {
    // Without a cap, near-silence gets multiplied until its noise floor
    // reaches the target. A caller hearing that is worse off than one hearing
    // nothing at all.
    const nearSilent = audio.normalise(new Float32Array(8000).fill(0.0005));
    assert.ok(Math.max(...nearSilent.map(Math.abs)) < 0.01);
  });

  test('DC offset is removed rather than counted as signal', () => {
    // Some capture chains carry one. The peak would otherwise be the offset
    // rather than the voice, so the levelling would read a loud file and
    // leave the actual speech quiet.
    const withOffset = new Float32Array(8000);
    for (let i = 0; i < withOffset.length; i++) {
      withOffset[i] = 0.6 + Math.sin((2 * Math.PI * 440 * i) / 8000) * 0.05;
    }
    const out = audio.normalise(withOffset);
    const mean = out.reduce((a, b) => a + b, 0) / out.length;
    assert.ok(Math.abs(mean) < 0.01, `offset survived: mean ${mean.toFixed(3)}`);
    assert.ok(Math.max(...out.map(Math.abs)) > 0.3, 'the speech was left quiet');
  });

  test('silence stays silent rather than becoming something', () => {
    const silent = audio.normalise(new Float32Array(8000));
    assert.ok(silent.every((v) => v === 0));
  });
});
