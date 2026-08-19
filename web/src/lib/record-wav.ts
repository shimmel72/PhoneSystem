/**
 * Recording a greeting in the browser, as a file Asterisk can play.
 *
 * MediaRecorder is the obvious API and it is the wrong one here: it produces
 * whatever the browser feels like — webm/opus in Chrome, mp4/aac in Safari —
 * and neither is anything Asterisk reads. Uploading one means the server has
 * to decode it, which means ffmpeg has to be installed on the switch for a
 * button in a web page to work.
 *
 * Web Audio gives us the samples directly instead. An AudioContext fixed at
 * 8000 Hz resamples the microphone on the way in, and the result is written
 * as the 16-bit mono PCM WAV that format_wav expects. Nothing to install,
 * nothing to convert, and the file that arrives is byte-for-byte the file
 * that gets played to callers.
 */

export const RATE = 8000;

export type Recorder = {
  /** Stops, releases the microphone, and returns the WAV. */
  stop: () => Promise<Blob>;
  /** Stops and releases without producing anything. */
  cancel: () => void;
  /** 0..1, for a level meter — silence looks identical to a broken mic without one. */
  level: () => number;
};

/**
 * A worklet is the supported way to see samples; ScriptProcessor is
 * deprecated and still the only thing some browsers have. Both are here
 * because "recording did nothing" is a bad outcome for a feature whose whole
 * point is that somebody hears the result.
 */
const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch && ch.length) this.port.postMessage(new Float32Array(ch));
    return true;
  }
}
registerProcessor('tap', Tap);
`;

export async function record(): Promise<Recorder> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      // A greeting is speech down a telephone. The browser's own processing
      // is tuned for exactly that and is better than anything we would do to
      // the samples afterwards.
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  // Asking the context for 8000 Hz makes the browser resample the microphone
  // for us, correctly, with a real filter. Not every browser honours it — the
  // actual rate is read back below and the samples are resampled if it did
  // not.
  const ctx = new AudioContext({ sampleRate: RATE });
  const source = ctx.createMediaStreamSource(stream);
  const chunks: Float32Array[] = [];
  let peak = 0;

  const take = (samples: Float32Array) => {
    chunks.push(samples);
    for (let i = 0; i < samples.length; i++) {
      const v = Math.abs(samples[i]);
      if (v > peak) peak = v;
    }
  };

  let disconnect: () => void;
  if (ctx.audioWorklet) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, 'tap');
    node.port.onmessage = (e) => take(e.data as Float32Array);
    source.connect(node);
    // Connected to the destination with no gain: some browsers do not pull
    // samples through a node that goes nowhere, so the recording is silent.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);
    disconnect = () => { node.port.onmessage = null; node.disconnect(); source.disconnect(); };
  } else {
    const node = (ctx as any).createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e: any) => take(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(node);
    node.connect(ctx.destination);
    disconnect = () => { node.onaudioprocess = null; node.disconnect(); source.disconnect(); };
  }

  const release = () => {
    disconnect();
    for (const track of stream.getTracks()) track.stop();
    ctx.close().catch(() => {});
  };

  return {
    level: () => {
      const v = peak;
      peak = 0;
      return v;
    },
    cancel: release,
    stop: async () => {
      const rate = ctx.sampleRate;
      release();
      let all = flatten(chunks);
      if (rate !== RATE) all = resample(all, rate, RATE);
      return new Blob([toWav(all)], { type: 'audio/wav' });
    },
  };
}

/**
 * Turns an uploaded MP3, M4A, MP4 or anything else the browser can play into
 * the WAV Asterisk reads.
 *
 * Decoding happens here rather than on the switch, and that is the whole
 * point. A compressed file is a real decode — hand-rolling one would be a
 * worse bug than the dependency — so the server's only option is to shell out
 * to ffmpeg, which then has to be installed on the phone system for a button
 * in a web page to work. The browser already ships decoders for every format
 * it can play. Using them means an MP3 greeting works on a switch with nothing
 * installed on it, and the file that arrives is the file that gets played.
 *
 * Returns null when the browser cannot decode it — a format it does not
 * support, or an MP4 whose audio track it will not open. The caller falls back
 * to uploading the original, so a server that *does* have ffmpeg still gets
 * its chance rather than the upload being refused twice over.
 */
export async function decodeToWav(file: Blob): Promise<Blob | null> {
  let ctx: AudioContext | undefined;
  try {
    const bytes = await file.arrayBuffer();
    // Not fixed at 8000 like the recorder's: decodeAudioData resamples to the
    // context rate, and some browsers refuse to decode at all into a context
    // whose rate is far outside what they consider sane. Decode at whatever
    // the file is, then resample with the same box filter used everywhere
    // else.
    ctx = new AudioContext();
    const decoded = await ctx.decodeAudioData(bytes);

    // Mixed down rather than taking channel 0. A stereo recording with the
    // voice panned — or one where the speaker is only on the right — would
    // otherwise come out quiet or silent, which reads as a broken upload.
    const frames = decoded.length;
    const mono = new Float32Array(frames);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const data = decoded.getChannelData(c);
      for (let i = 0; i < frames; i++) mono[i] += data[i] / decoded.numberOfChannels;
    }

    const at8k = decoded.sampleRate === RATE ? mono : resample(mono, decoded.sampleRate, RATE);
    if (at8k.length < RATE / 4) return null; // under a quarter second: not a greeting
    return new Blob([toWav(at8k)], { type: 'audio/wav' });
  } catch {
    return null;
  } finally {
    ctx?.close().catch(() => {});
  }
}

function flatten(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Averaged across the window rather than picked from it — the same reason as
 * on the server. Taking every n-th sample aliases everything above 4 kHz back
 * down into speech, which sounds like a broken microphone rather than like a
 * downsample.
 */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  const ratio = from / to;
  const frames = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / (end - start);
  }
  return out;
}

/** 16-bit mono PCM, which is the only thing Asterisk's format_wav reads. */
export function toWav(samples: Float32Array, rate = RATE): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return buffer;
}

/** For the upload, which carries the recording base64 in a JSON body. */
export const toBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('That recording could not be read'));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(blob);
  });
