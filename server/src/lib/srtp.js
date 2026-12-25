import { createCipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Encrypted audio the way a desk phone does it: SRTP with the key carried in
 * the call setup (SDES, RFC 3711 and RFC 4568).
 *
 * For the virtual phone, which has to prove that a call to a phone whose file
 * says "encrypt" really is encrypted and really is understood at both ends.
 * Checked against the published key-derivation vectors in the tests, and
 * against a real switch.
 */

/** The two every phone here offers. The number is the tag's length in bytes. */
export const SUITES = { AES_CM_128_HMAC_SHA1_80: 10, AES_CM_128_HMAC_SHA1_32: 4 };

/** A fresh key and salt, as they are written in the call setup. */
export const newKey = () => randomBytes(30).toString('base64');

const aesCm = (key, iv, data) => {
  const cipher = createCipheriv('aes-128-ctr', key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
};

/** RFC 3711 4.3: the salt, with the label put in its place, run through AES. */
export function deriveKeys(master, salt) {
  const derive = (label, length) => {
    const iv = Buffer.alloc(16);
    salt.copy(iv, 0, 0, 14);
    iv[7] ^= label;
    return aesCm(master, iv, Buffer.alloc(length));
  };
  return { cipher: derive(0, 16), auth: derive(1, 20), salt: derive(2, 14) };
}

/** Where the audio starts: after the header, its sources and any extension. */
export function payloadStart(packet) {
  let at = 12 + (packet[0] & 0x0f) * 4;
  if (packet[0] & 0x10) at += 4 + packet.readUInt16BE(at + 2) * 4;
  return at;
}

/**
 * One direction of one call. `protect` for what is sent, `unprotect` for what
 * arrives, which answers null when the packet was not made with this key.
 */
export class SrtpStream {
  constructor({ suite, key }) {
    const tag = SUITES[suite];
    const raw = Buffer.from(String(key), 'base64');
    if (!tag || raw.length !== 30) throw new Error(`The switch offered encryption this phone does not have (${suite}).`);
    this.tag = tag;
    this.keys = deriveKeys(raw.subarray(0, 16), raw.subarray(16));
    this.roc = 0;
    this.last = null;
  }

  #crypt(packet, roc) {
    const at = payloadStart(packet);
    const iv = Buffer.alloc(16);
    this.keys.salt.copy(iv, 0, 0, 14);
    const ssrc = packet.readUInt32BE(8);
    const mix = Buffer.alloc(16);
    mix.writeUInt32BE(ssrc, 4);
    mix.writeUInt32BE(roc >>> 0, 8);
    mix.writeUInt16BE(packet.readUInt16BE(2), 12);
    for (let i = 0; i < 16; i++) iv[i] ^= mix[i];
    return Buffer.concat([packet.subarray(0, at), aesCm(this.keys.cipher, iv, packet.subarray(at))]);
  }

  #sign(packet, roc) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(roc >>> 0);
    return createHmac('sha1', this.keys.auth).update(packet).update(counter).digest().subarray(0, this.tag);
  }

  protect(packet) {
    const seq = packet.readUInt16BE(2);
    if (this.last !== null && seq < this.last && this.last - seq > 0x8000) this.roc += 1;
    this.last = seq;
    const sealed = this.#crypt(packet, this.roc);
    return Buffer.concat([sealed, this.#sign(sealed, this.roc)]);
  }

  unprotect(packet) {
    if (packet.length < 12 + this.tag) return null;
    const body = packet.subarray(0, packet.length - this.tag);
    const tag = packet.subarray(packet.length - this.tag);
    const seq = body.readUInt16BE(2);
    // The counter that is not sent: guessed from the last number seen, which
    // is what makes a late packet from before a wrap read correctly too.
    let roc = this.roc;
    if (this.last !== null) {
      if (this.last < 0x8000 && seq - this.last > 0x8000) roc = Math.max(0, roc - 1);
      else if (this.last >= 0x8000 && this.last - seq > 0x8000) roc += 1;
    }
    if (payloadStart(body) > body.length || !timingSafeEqual(this.#sign(body, roc), tag)) return null;
    if (roc > this.roc || this.last === null || (roc === this.roc && seq > this.last)) {
      this.roc = roc;
      this.last = seq;
    }
    return this.#crypt(body, roc);
  }
}
