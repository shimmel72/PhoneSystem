import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/**
 * Getting somebody's recording into the shape Asterisk will play.
 *
 * Asterisk's format_wav reads a narrow thing: 16-bit signed PCM, mono, at
 * 8000 Hz. Hand it a 44.1 kHz stereo file from a laptop and it does not
 * complain -- it plays it at the wrong speed, or plays nothing, and the only
 * evidence is a caller hearing a chipmunk read out a greeting. So conversion
 * happens on the way in, once, rather than being hoped for.
 *
 * Two paths, and which one runs depends on what arrived:
 *
 *   A PCM WAV of any rate, depth or channel count is converted here, in
 *   JavaScript. It is a re-wrap and a resample, both well defined, and doing
 *   it in process means the common case -- somebody uploads a .wav -- needs
 *   nothing installed on the host.
 *
 *   Anything else (mp3, m4a, opus, a compressed WAV) is a real decode, and
 *   hand-rolling one of those would be a worse bug than the dependency. That
 *   goes to ffmpeg, and if ffmpeg is not there the upload is refused with the
 *   reason and the fix rather than being accepted and silently unplayable.
 *
 * The portal's own recorder produces a conforming WAV in the browser, so the
 * record-in-the-page path never needs ffmpeg at all.
 */

/** What Asterisk plays. Not configurable: it is the application's format. */
export const RATE = 8000;
export const BITS = 16;
export const CHANNELS = 1;

// ------------------------------------------------------------------ RIFF ---

/**
 * Reads a WAV far enough to convert it.
 *
 * Chunks are walked rather than assumed at fixed offsets. A 44-byte header is
 * the common shape and not the required one -- anything written by a real
 * editor carries LIST/INFO chunks before the data, and reading from byte 44
 * on one of those returns metadata interpreted as audio: a half-second of
 * noise where the greeting should be.
 */
export function parseWav(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let format = null;
  let data = null;
  let at = 12;
  while (at + 8 <= buffer.length) {
    const id = buffer.toString('ascii', at, at + 4);
    const size = buffer.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      format = {
        codec: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        rate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      // A size field that runs past the end of the file is a truncated
      // recording -- an upload that was cut off, or a browser that stopped
      // mid-write. Take what is there rather than reading off the end.
      data = buffer.subarray(body, Math.min(buffer.length, body + size));
    }
    // Chunks are word-aligned: an odd size is followed by a pad byte, and
    // ignoring it walks into the middle of the next chunk id.
    at = body + size + (size % 2);
  }
  return format && data ? { ...format, data } : null;
}

/** Wraps 16-bit mono PCM at `rate` in the header Asterisk expects. */
export function wavHeader(samples, rate = RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * CHANNELS * (BITS / 8), 28);
  header.writeUInt16LE(CHANNELS * (BITS / 8), 32);
  header.writeUInt16LE(BITS, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return header;
}

/** One sample, as a float in -1..1, whatever width the file uses. */
function sampleAt(data, at, codec, bits) {
  if (codec === 3 && bits === 32) return data.readFloatLE(at);
  if (bits === 8) return (data.readUInt8(at) - 128) / 128; // 8-bit WAV is unsigned
  if (bits === 16) return data.readInt16LE(at) / 32768;
  if (bits === 24) return data.readIntLE(at, 3) / 8388608;
  if (bits === 32) return data.readInt32LE(at) / 2147483648;
  return 0;
}

/**
 * Every supported sample width, as floats in -1..1, mixed down to mono.
 *
 * Divided by the channels that actually carry signal rather than by the
 * channel count. Dividing by the count is the textbook mixdown and it is
 * wrong here in a specific, common way: a voice recorded onto one channel
 * only -- which is what a great many USB microphones and phone apps produce
 * -- is averaged with a channel of silence and comes out at exactly half
 * amplitude. That is a greeting the caller can hear and has to strain at, and
 * it looks like somebody recorded it badly rather than like a stereo file.
 *
 * Counting the live channels handles all of it: a genuine stereo recording
 * still averages, so it cannot clip; a hard-panned one keeps its level; and a
 * channel carrying only faint bleed does not drag the other one down.
 */
function toMonoFloats({ codec, channels, bits, data }) {
  const width = bits / 8;
  const frames = Math.floor(data.length / (width * channels));

  // What each channel actually contains, measured before anything is mixed.
  const peaks = new Array(channels).fill(0);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.abs(sampleAt(data, (f * channels + c) * width, codec, bits));
      if (v > peaks[c]) peaks[c] = v;
    }
  }
  const loudest = Math.max(...peaks, 0);
  // 5% of the loudest -- about -26 dB down. Below that a channel is bleed or
  // noise rather than a second copy of the voice, and counting it would halve
  // the result for nothing.
  const live = Math.max(1, peaks.filter((p) => p > loudest * 0.05).length);

  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += sampleAt(data, (f * channels + c) * width, codec, bits);
    out[f] = sum / live;
  }
  return out;
}

/**
 * Resamples to 8 kHz.
 *
 * Averaged across the input window rather than picked from it. Taking every
 * n-th sample is one line shorter and aliases badly: everything above 4 kHz
 * folds back down into speech, which sounds like the recording was made
 * through a broken microphone. A box average is a crude low-pass and it is
 * enough, because the destination is a telephone.
 */
export function resample(floats, from, to = RATE) {
  if (from === to) return floats;
  const ratio = from / to;
  const frames = Math.max(1, Math.floor(floats.length / ratio));
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(floats.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += floats[j];
    out[i] = sum / (end - start);
  }
  return out;
}

const clamp16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));

/** What a greeting is levelled to. -3 dBFS: loud, with headroom before clipping. */
const TARGET_PEAK = 0.7;

/**
 * How far a quiet recording is allowed to be lifted.
 *
 * Without a cap, a file of near-silence gets multiplied until its noise floor
 * reaches the target -- so a greeting somebody recorded with the microphone
 * muted comes back as a caller hearing a roar of hiss, which is worse than
 * hearing nothing. Roughly +24 dB, which covers somebody recording on a laptop
 * across the room and stops short of turning a room tone into a roar.
 */
const MAX_GAIN = 16;

/** Below this a file has nothing in it worth lifting -- see MAX_GAIN. */
const NOISE_FLOOR = 0.002;

/**
 * Brings a recording to a consistent, audible level.
 *
 * Two problems, one answer.
 *
 * The first is stereo. Mixing to mono by averaging is the safe way to avoid
 * clipping, and it costs exactly 6 dB on a hard-panned source -- a voice
 * recorded onto one channel only, which is what a lot of USB microphones and
 * phone apps produce. Averaging turns that into a greeting at half volume:
 * audible, quiet, and indistinguishable from a bad recording. Normalising
 * afterwards puts it back.
 *
 * The second is that greetings arrive at wildly different levels anyway --
 * a phone at arm's length against a proper microphone is twenty-odd dB, and
 * over a telephone codec at 8 kHz the quiet one is genuinely hard to make out.
 * Every phone system normalises its prompts for this reason.
 *
 * DC offset is removed first because some cheap capture chains carry one, and
 * an offset recording has less headroom than its waveform suggests -- the peak
 * measured below would be the offset rather than the voice.
 */
export function normalise(samples) {
  if (!samples.length) return samples;

  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i];
  const dc = sum / samples.length;

  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i] - dc);
    if (v > peak) peak = v;
  }
  // Nothing to work with. Returned unchanged rather than amplified: see
  // MAX_GAIN.
  if (peak < NOISE_FLOOR) return samples;

  // Quieter *and* louder. A recording already hot enough to clip through the
  // resampler is brought down, which is the same fix in the other direction.
  const gain = Math.min(TARGET_PEAK / peak, MAX_GAIN);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = (samples[i] - dc) * gain;
  return out;
}

/** Converts a PCM WAV of any shape. Returns null if this is not one we can read. */
export function convertWav(buffer) {
  const wav = parseWav(buffer);
  // codec 1 is PCM, 3 is IEEE float. Anything else in a .wav container is
  // compressed -- ADPCM, GSM, mu-law -- and belongs to ffmpeg.
  if (!wav || (wav.codec !== 1 && wav.codec !== 3)) return null;
  if (![8, 16, 24, 32].includes(wav.bits) || !wav.channels) return null;
  // The header's word for the rate is not trusted. A file claiming one
  // sample a second turns a few hundred kilobytes into billions of samples
  // once resampled, and the allocation takes the whole portal down with it;
  // a rate of zero divides by it. Real recordings are 4 kHz to 384 kHz with
  // a handful of channels.
  if (!(wav.rate >= 4000 && wav.rate <= 384000) || wav.channels > 8) {
    throw new AudioError('That WAV file says it is recorded at a rate no recorder uses. Export it again as an ordinary WAV or MP3.');
  }

  // Normalised after resampling, not before: the box filter in resample()
  // only ever lowers a peak, so levelling first would leave the output a
  // little under target for no reason.
  const mono = normalise(resample(toMonoFloats(wav), wav.rate, RATE));
  const samples = Buffer.alloc(mono.length * 2);
  for (let i = 0; i < mono.length; i++) samples.writeInt16LE(clamp16(mono[i]), i * 2);
  return Buffer.concat([wavHeader(samples), samples]);
}

// ---------------------------------------------------------------- ffmpeg ---

/** Whether a real decoder is available, asked once. */
let ffmpegSeen;
export function hasFfmpeg() {
  if (ffmpegSeen === undefined) {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 });
      ffmpegSeen = true;
    } catch {
      ffmpegSeen = false;
    }
  }
  return ffmpegSeen;
}

/** Test seam: the check is cached, and a test that installs nothing needs to clear it. */
export const forgetFfmpeg = () => { ffmpegSeen = undefined; };

/**
 * Which ffmpeg demuxer may read these bytes, from what they start with -- or
 * null, and the upload is refused.
 *
 * ffmpeg left to itself picks a demuxer from the file name and a probe of the
 * contents, and several of the ones it can pick are not audio at all: an HLS
 * playlist (`.m3u8`), a concat list or a subtitle file names *other* files and
 * URLs, which ffmpeg then opens. An upload called greeting.m3u8 could have it
 * read anything the portal's account can -- the database, the encryption key
 * beside it -- and send it to an address of the uploader's choosing in a URL.
 * So the demuxer is chosen here from the magic bytes and forced with -f, the
 * upload's own name is never used, and anything that is not one of these
 * containers is not handed to ffmpeg at all.
 */
export function audioContainer(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const ascii = (start, end) => buffer.subarray(start, end).toString('latin1');
  if ((ascii(0, 4) === 'RIFF' || ascii(0, 4) === 'RF64') && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (ascii(4, 8) === 'ftyp') return 'mov'; // mp4, m4a, 3gp, mov -- one demuxer
  if (buffer.readUInt32BE(0) === 0x1a45dfa3) return 'matroska'; // webm and mkv
  if (ascii(0, 4) === 'FORM' && /^AIF[FC]$/.test(ascii(8, 12))) return 'aiff';
  if (ascii(0, 5) === '#!AMR') return 'amr';
  if (ascii(0, 4) === 'caff') return 'caf';
  if (ascii(0, 3) === 'ID3') return 'mp3';
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    // A frame sync: AAC in ADTS when the layer bits are 00, MPEG audio otherwise.
    return (buffer[1] & 0x06) === 0 ? 'aac' : 'mp3';
  }
  return null;
}

function viaFfmpeg(buffer, format) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-audio-'));
  // A fixed name: the upload's own extension is one of the things ffmpeg
  // reads to decide what a file is, and that decision is made above.
  const from = path.join(dir, 'in.bin');
  const to = path.join(dir, 'out.wav');
  try {
    fs.writeFileSync(from, buffer);
    execFileSync(
      'ffmpeg',
      ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        // Local files only, should a container try to name another: no
        // http, no tcp, nothing that reaches off the host.
        '-protocol_whitelist', 'file',
        '-f', format,
        '-i', from,
        '-ac', String(CHANNELS), '-ar', String(RATE), '-acodec', 'pcm_s16le',
        to],
      { stdio: 'pipe', timeout: 60_000 },
    );
    return fs.readFileSync(to);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------- API ---

export class AudioError extends Error {}

/**
 * One recording, in the only format Asterisk will play.
 *
 * Throws AudioError with something a person can act on. "Could not convert"
 * on a screen is the same as no message at all -- what somebody needs to know
 * is whether to re-export the file or ask their administrator to install
 * something.
 */
export function toAsteriskWav(buffer, filename = '') {
  if (!buffer?.length) throw new AudioError('The recording is empty');

  const converted = convertWav(buffer);
  if (converted) {
    // A WAV of nothing is a file somebody uploaded by mistake, or a recorder
    // that captured a muted microphone. Both look like success otherwise:
    // the greeting saves, and callers hear silence.
    if (converted.length <= 44) throw new AudioError('That recording has no audio in it');
    return converted;
  }

  const ext = (path.extname(filename) || '').toLowerCase();
  if (!hasFfmpeg()) {
    // Reached only when the browser could not decode it either -- the portal
    // converts an upload before sending, using the decoders the browser
    // already ships, so an MP3 or M4A picked in the page never gets here.
    // What does get here is a format nothing on either side can open, or an
    // API client posting the file directly.
    throw new AudioError(
      `This server cannot read a ${ext ? ext.replace('.', '').toUpperCase() : 'compressed'} recording: ` +
        'ffmpeg is not installed, and it is not a format that can be converted without one. Upload a ' +
        'WAV, MP3 or M4A through the portal, which converts it in the browser -- or ask your ' +
        'administrator to install ffmpeg (dnf install ffmpeg-free).',
    );
  }
  const format = audioContainer(buffer);
  if (!format) {
    throw new AudioError(
      'That file could not be read as audio. A WAV, MP3 or M4A recording works; a video file or a ' +
        'renamed document does not.',
    );
  }
  try {
    const out = viaFfmpeg(buffer, format);
    if (!out?.length || out.length <= 44) throw new AudioError('That recording has no audio in it');
    return out;
  } catch (err) {
    if (err instanceof AudioError) throw err;
    throw new AudioError(
      'That file could not be read as audio. A WAV, MP3 or M4A recording works; a video file or a ' +
        'renamed document does not.',
    );
  }
}

/**
 * How long a PCM WAV says it runs, from its header alone -- asked before
 * converting, so a file far too long is refused without being converted.
 * Null for anything that is not a PCM WAV.
 */
export function declaredSeconds(buffer) {
  const wav = parseWav(buffer);
  if (!wav || !wav.rate || !wav.channels || !wav.bits) return null;
  return wav.data.length / (wav.rate * wav.channels * (wav.bits / 8));
}

/** ffmpeg runs at a time; more would leave the portal's own work waiting. */
let converting = 0;
const MAX_CONVERSIONS = 2;

/**
 * toAsteriskWav for an upload that may be long: the same rules, but ffmpeg
 * runs beside the portal rather than inside it -- a long MP3 took the whole
 * process (every account's requests, and the switch's events) with it for as
 * long as it decoded -- and it stops at `maxSeconds`, so a three-hour file is
 * not decoded in full only to be refused.
 */
export async function toAsteriskWavAsync(buffer, filename = '', { maxSeconds = 1200 } = {}) {
  if (!buffer?.length) throw new AudioError('The recording is empty');
  const declared = declaredSeconds(buffer);
  if (declared !== null && declared > maxSeconds + 1) {
    throw new AudioError(`That recording is ${Math.ceil(declared / 60)} minutes long; the most this can take is ${Math.round(maxSeconds / 60)}.`);
  }
  const converted = convertWav(buffer);
  if (converted) {
    if (converted.length <= 44) throw new AudioError('That recording has no audio in it');
    return converted;
  }
  if (!hasFfmpeg()) return toAsteriskWav(buffer, filename); // throws the "install ffmpeg" sentence
  const format = audioContainer(buffer);
  if (!format) return toAsteriskWav(buffer, filename); // throws "could not be read as audio"
  if (converting >= MAX_CONVERSIONS) {
    throw new AudioError('Other recordings are being converted right now. Try again in a minute.');
  }
  converting++;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-audio-'));
  const from = path.join(dir, 'in.bin');
  const to = path.join(dir, 'out.wav');
  try {
    fs.writeFileSync(from, buffer);
    await new Promise((resolve, reject) => {
      execFile(
        'ffmpeg',
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-f', format, '-i', from,
          // One second over the limit, so "too long" can still be said.
          '-t', String(Math.ceil(maxSeconds) + 1),
          '-ac', String(CHANNELS), '-ar', String(RATE), '-acodec', 'pcm_s16le', to],
        { timeout: 120_000 },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    const out = fs.readFileSync(to);
    if (!out?.length || out.length <= 44) throw new AudioError('That recording has no audio in it');
    return out;
  } catch (err) {
    if (err instanceof AudioError) throw err;
    throw new AudioError('That file could not be read as audio. A WAV, MP3 or M4A recording works; a video file or a renamed document does not.');
  } finally {
    converting--;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** How long a converted greeting runs, for showing beside it. */
export const secondsOf = (wav) => {
  const parsed = parseWav(wav);
  return parsed ? parsed.data.length / (parsed.rate * parsed.channels * (parsed.bits / 8)) : 0;
};
