/**
 * The sound a virtual phone makes and how it tells whether it heard any.
 *
 * G.711 only. It is on every endpoint the portal writes, at the end of the
 * list, so there is always a call to be had in it; the others need encoders
 * this project does not carry.
 */

export const SPEAKS = ['ulaw', 'alaw'];
/** One packet: a fiftieth of a second at 8000 samples a second. */
export const FRAME = 160;

function toUlaw(sample) {
  const sign = sample < 0 ? 0x80 : 0;
  const s = Math.min(32635, Math.abs(sample)) + 132;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && !(s & mask); mask >>= 1) exponent--;
  return ~(sign | (exponent << 4) | ((s >> (exponent + 3)) & 0x0f)) & 0xff;
}

function fromUlaw(byte) {
  const b = ~byte & 0xff;
  const value = ((((b & 0x0f) << 3) + 132) << ((b >> 4) & 7)) - 132;
  return b & 0x80 ? -value : value;
}

function toAlaw(sample) {
  const sign = sample >= 0 ? 0x80 : 0;
  let s = Math.min(32767, sample >= 0 ? sample : -sample - 1) >> 3;
  let out;
  if (s < 32) out = s >> 1;
  else {
    let exponent = 1;
    while (s > 63 && exponent < 7) {
      s >>= 1;
      exponent++;
    }
    out = (exponent << 4) | ((s >> 1) & 0x0f);
  }
  return (out | sign) ^ 0x55;
}

function fromAlaw(byte) {
  const b = byte ^ 0x55;
  const exponent = (b >> 4) & 7;
  let value = ((b & 0x0f) << 4) + 8;
  if (exponent) value = (value + 0x100) << (exponent - 1);
  return b & 0x80 ? value : -value;
}

const LAWS = {
  ulaw: { from: Int16Array.from({ length: 256 }, (_, i) => fromUlaw(i)), to: toUlaw },
  alaw: { from: Int16Array.from({ length: 256 }, (_, i) => fromAlaw(i)), to: toAlaw },
};

export const encode = (codec, samples) => Buffer.from(Array.from(samples, LAWS[codec].to));
export const decode = (codec, payload) => Int16Array.from(payload, (b) => LAWS[codec].from[b]);

/**
 * The tone: two soft notes, then a gap, so whoever answers knows it for a test
 * and not a fault. `n` counts frames from the start of the call.
 */
export function toneFrame(n) {
  const out = new Int16Array(FRAME);
  const at = n % 75;
  if (at >= 40) return out;
  const hz = at < 20 ? 440 : 554;
  for (let i = 0; i < FRAME; i++) out[i] = Math.round(6000 * Math.sin((2 * Math.PI * hz * (n * FRAME + i)) / 8000));
  return out;
}

/** How loud, as a share of the loudest a phone can carry, 0 to 1. */
export const loudness = (samples) => {
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  return peak / 32768;
};

/** Below this it is a line with nobody speaking on it. */
export const SILENCE = 0.01;

/**
 * Whether this is the second of the two notes, come back: most of what is in
 * the packet is at its pitch. The second, because the first is also half of
 * what an American telephone plays while the other end rings. Nothing a
 * network, a menu or a person says sits on one pitch like this. Nor a faint
 * one, which is how an ordinary telephone line sends a caller's voice back.
 */
export function isOwnTone(samples) {
  let energy = 0;
  let before = 0;
  let last = 0;
  const step = 2 * Math.cos((2 * Math.PI * 554) / 8000);
  for (const s of samples) {
    energy += s * s;
    [before, last] = [last, s + step * last - before];
  }
  if (loudness(samples) <= 4 * SILENCE) return false;
  const atPitch = (last * last + before * before - step * last * before) / (samples.length / 2);
  return atPitch > 0.6 * energy;
}
