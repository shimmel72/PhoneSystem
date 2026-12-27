import fs from 'node:fs';
import { HttpError } from '../lib/http.js';

/**
 * Turning a voicemail into text.
 *
 * The value is not the novelty. A transcript in the notification email is
 * what lets somebody in a meeting decide whether to step out, and it is what
 * makes a mailbox searchable -- "who was that supplier who rang about the
 * invoice" is a question an audio inbox cannot answer at all.
 *
 * *Every* provider worth using speaks the same shape: a multipart POST of the
 * audio to an `/audio/transcriptions` endpoint, returning `{ text }`. Telnyx,
 * OpenAI, Groq and a local whisper.cpp server are all that, differing only by
 * URL, model and credential. So there is one driver for the lot rather than a
 * class per vendor, and pointing the portal at a different one -- including at
 * something running on the same host, which is the answer for anybody who does
 * not want customer voicemail leaving the building -- is three settings.
 *
 * The simulated driver is not a stub that returns a constant. It produces
 * something with the shape of a real transcript, because the paths this feeds
 * -- an email body that has one, a search that matches it, a message where it
 * failed -- are the ones that break, and a demo where the transcript is always
 * the same sentence exercises none of them.
 */

/** How the well-known providers are reached, so a deployment names one word. */
const PRESETS = {
  telnyx: {
    url: 'https://api.telnyx.com/v2/ai/audio/transcriptions',
    model: 'distil-whisper/distil-large-v2',
    key: () => process.env.TELNYX_API_KEY,
  },
  openai: {
    url: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'whisper-1',
    key: () => process.env.OPENAI_API_KEY,
  },
  groq: {
    url: 'https://api.groq.com/openai/v1/audio/transcriptions',
    model: 'whisper-large-v3-turbo',
    key: () => process.env.GROQ_API_KEY,
  },
};

/**
 * A transcription that will not get better by being retried.
 *
 * The distinction matters because the alternative is a message that is
 * attempted five times over four hours and then reported as a transport
 * problem, when the answer was "there is nothing here to transcribe" the first
 * time. Modelled on MailError for the same reason.
 */
export class TranscriptionError extends Error {
  constructor(message, { permanent = false } = {}) {
    super(message);
    this.name = 'TranscriptionError';
    this.permanent = permanent;
  }
}

class SimulatedTranscription {
  get name() {
    return 'simulated';
  }
  get configured() {
    return true;
  }
  get describe() {
    return 'invented text, for the demo';
  }

  async transcribe({ path, seconds = 0, callerName = '' }) {
    if (!fs.existsSync(path)) {
      throw new TranscriptionError('The recording is not on disk', { permanent: true });
    }
    // Roughly two and a half words a second, which is close enough to speech
    // that a transcript for a 12-second message does not read like one for a
    // two-minute one.
    const lines = [
      `Hi, it's ${callerName || 'me'}`,
      'sorry to miss you',
      'I was calling about the order that went out last week',
      'the second box never arrived',
      'could you give me a ring back when you get a moment',
      'my number is on the account',
      'no great rush but before Friday would be ideal',
      'thanks very much',
    ];
    const words = Math.max(4, Math.round(seconds * 2.5));
    const out = [];
    let used = 0;
    for (const line of lines) {
      if (used >= words) break;
      out.push(line);
      used += line.split(' ').length;
    }
    return { text: `${out.join(', ')}.`, provider: 'simulated' };
  }
}

/**
 * Anything speaking the OpenAI audio-transcriptions shape.
 *
 * Multipart rather than JSON because that is what these endpoints take, and
 * because base64ing a WAV into a JSON body would inflate it by a third for no
 * reason. Node's own FormData and Blob do the encoding; there is no dependency
 * here and there does not need to be one.
 */
class HttpTranscription {
  constructor({ kind, url, model, apiKey }) {
    this.kind = kind;
    this.url = url;
    this.model = model;
    this.apiKey = apiKey;
  }

  get name() {
    return this.kind;
  }
  get configured() {
    // A local server needs no key; a hosted one does. Both are legitimate, so
    // "configured" is about having somewhere to send it.
    return Boolean(this.url);
  }
  get describe() {
    return `${this.model} at ${this.url}`;
  }

  async transcribe({ path, mime = 'audio/wav' }) {
    if (!fs.existsSync(path)) {
      throw new TranscriptionError('The recording is not on disk', { permanent: true });
    }
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(path)], { type: mime }), 'voicemail.wav');
    form.append('model', this.model);
    // Plain text out. The verbose JSON forms carry per-word timings that
    // nothing here shows, and asking for them is a bigger response to parse
    // for no gain.
    form.append('response_format', 'json');

    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      // Network, DNS, timeout. All worth retrying, none worth giving up on.
      throw new TranscriptionError(`Could not reach ${this.kind}: ${err.message}`);
    }

    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text);
        detail =
          parsed.error?.message ??
          parsed.errors?.map((e) => e.detail || e.title).filter(Boolean).join('; ') ??
          detail;
      } catch {
        // Not JSON. The raw body is more use than a message about parsing.
      }
      // 429 is a rate limit and 5xx is theirs, so both retry. Every other 4xx
      // is an answer about this recording, and repeating it repeats the
      // answer -- a bad key, an unknown model, audio the service will not
      // accept.
      throw new TranscriptionError(`${this.kind} refused it (${res.status}): ${detail}`, {
        permanent: res.status !== 429 && res.status >= 400 && res.status < 500,
      });
    }

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      // Some servers honour response_format=text whatever was asked for.
      body = { text };
    }
    const out = String(body.text ?? '').trim();
    if (!out) {
      // Silence, or a message that is entirely hold music. Not a failure to
      // be retried -- the audio will not change.
      throw new TranscriptionError('Nothing could be made out in the recording', { permanent: true });
    }
    return { text: out, provider: this.kind };
  }
}

const notConfigured = () => ({
  name: 'none',
  configured: false,
  describe: 'not configured',
  async transcribe() {
    throw new TranscriptionError('No transcription provider is configured', { permanent: true });
  },
});

let driver;

export function transcriptionProvider() {
  if (driver) return driver;
  const kind = (process.env.TRANSCRIPTION_PROVIDER || 'simulated').toLowerCase();

  if (kind === 'simulated') return (driver = new SimulatedTranscription());
  if (kind === 'off' || kind === 'none') return (driver = notConfigured());

  const preset = PRESETS[kind];
  const url = process.env.TRANSCRIPTION_URL || preset?.url;
  if (!url) {
    // A custom provider named with no URL is somebody part-way through, and
    // the failure otherwise arrives as every message failing to transcribe
    // with no clue which setting is missing.
    return (driver = notConfigured());
  }
  return (driver = new HttpTranscription({
    kind,
    url,
    model: process.env.TRANSCRIPTION_MODEL || preset?.model || 'whisper-1',
    apiKey: process.env.TRANSCRIPTION_API_KEY || preset?.key?.() || '',
  }));
}

/** Test seam: forget the cached driver so the environment can be changed. */
export function resetTranscriptionProvider() {
  driver = undefined;
}

/** Whether this deployment can transcribe at all, for the UI and preflight. */
export const transcriptionAvailable = () => transcriptionProvider().configured;

/**
 * Models that write everything down as English, whatever was spoken. A
 * message left in Spanish comes back as fluent English that was never said,
 * and nothing in the text shows it, so wherever transcripts are offered it
 * says so.
 */
const ENGLISH_ONLY = /distil-whisper|distil-(large|medium|small)|\.en$|nova-[23]-medical|omi-med/i;

export const speechLanguageNote = () => {
  const { model } = transcriptionProvider();
  return model && ENGLISH_ONLY.test(model)
    ? 'The transcription service in use understands English only: speech in another language comes out as English words that were never said.'
    : '';
};

/** Guard for a route that offers it. */
export function assertTranscriptionConfigured() {
  if (!transcriptionAvailable()) {
    throw new HttpError(
      503,
      'No transcription provider is configured on this platform, so messages cannot be transcribed',
    );
  }
}
