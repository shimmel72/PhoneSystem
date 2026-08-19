import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

/** Every supported sample width, as floats in -1..1, mixed down to mono. */
function toMonoFloats({ codec, channels, bits, data }) {
  const width = bits / 8;
  const frames = Math.floor(data.length / (width * channels));
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const at = (f * channels + c) * width;
      if (codec === 3 && bits === 32) sum += data.readFloatLE(at);
      else if (bits === 8) sum += (data.readUInt8(at) - 128) / 128; // 8-bit WAV is unsigned
      else if (bits === 16) sum += data.readInt16LE(at) / 32768;
      else if (bits === 24) sum += (data.readIntLE(at, 3)) / 8388608;
      else if (bits === 32) sum += data.readInt32LE(at) / 2147483648;
    }
    out[f] = sum / channels;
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

/** Converts a PCM WAV of any shape. Returns null if this is not one we can read. */
export function convertWav(buffer) {
  const wav = parseWav(buffer);
  // codec 1 is PCM, 3 is IEEE float. Anything else in a .wav container is
  // compressed -- ADPCM, GSM, mu-law -- and belongs to ffmpeg.
  if (!wav || (wav.codec !== 1 && wav.codec !== 3)) return null;
  if (![8, 16, 24, 32].includes(wav.bits) || !wav.channels) return null;

  const mono = resample(toMonoFloats(wav), wav.rate, RATE);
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

function viaFfmpeg(buffer, extension) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-audio-'));
  const from = path.join(dir, `in${extension || '.bin'}`);
  const to = path.join(dir, 'out.wav');
  try {
    fs.writeFileSync(from, buffer);
    execFileSync(
      'ffmpeg',
      ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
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
  try {
    const out = viaFfmpeg(buffer, ext);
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

/** How long a converted greeting runs, for showing beside it. */
export const secondsOf = (wav) => {
  const parsed = parseWav(wav);
  return parsed ? parsed.data.length / (parsed.rate * parsed.channels * (parsed.bits / 8)) : 0;
};
