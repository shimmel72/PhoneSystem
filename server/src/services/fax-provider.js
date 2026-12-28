import fs from 'node:fs';
import zlib from 'node:zlib';
import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { readMedia } from '../lib/media-vault.js';

/**
 * Sending a fax.
 *
 * Sending is not the mirror image of receiving. A received fax arrives on the
 * switch, which is ours; a sent one is handed to a carrier that dials, waits
 * for the far machine to answer, negotiates, and comes back minutes later
 * with a verdict. So this interface is asynchronous throughout: submit()
 * returns an id and a `queued`, and the truth arrives from check() or a
 * webhook.
 *
 * That asynchrony is the whole reason the message log exists. "Did it go" is
 * the only question anybody asks about a fax, and it cannot be answered at
 * the moment somebody presses send.
 */

/**
 * Telnyx Programmable Fax.
 *
 * Docs: developers.telnyx.com/docs/programmable-fax
 *
 * One constraint shapes the whole integration and is easy to miss: Telnyx
 * fetches the document itself, from a URL it can reach over the public
 * internet. (It now also takes an upload on the send call, up to 20 MB, which
 * this does not use.) So a portal on a private network has to expose the file
 * somehow, and PUBLIC_BASE_URL is what says where -- without it there is
 * nothing to hand over, and the failure is reported here rather than as a
 * confusing 422 from Telnyx.
 */
class TelnyxFax {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey, connectionId } = {}) {
    this.apiKey = apiKey;
    this.connectionId = connectionId;
  }

  #call(method, path, body) {
    return telnyxRequest({ apiKey: this.apiKey, method, path, body, what: 'Fax sending' });
  }

  async submit({ from, to, mediaUrl, header }) {
    if (!mediaUrl) {
      throw new HttpError(
        503,
        'Telnyx fetches the document over the public internet, so PUBLIC_BASE_URL must point at somewhere it can reach this portal',
      );
    }
    if (!this.connectionId) {
      throw new HttpError(503, 'Faxes cannot be sent: this platform has no fax application configured at the carrier (TELNYX_FAX_CONNECTION_ID)');
    }

    const data = await this.#call('POST', '/faxes', {
      connection_id: this.connectionId,
      media_url: mediaUrl,
      to,
      from,
      // Resolution only, and what Telnyx does anyway. The line's header text
      // is not sent: Telnyx has no field for one, so nothing prints it on the
      // page. (from_display_name is the caller's name on the far phone's
      // display, not a line on the page.) The rules on identifying the sender
      // (47 CFR 68.318(d)) are met by the document itself, which has to carry
      // the name, number and date.
      ...(header ? { t38_enabled: true, quality: 'high' } : {}),
      // Keeps the image at Telnyx so a failed send can be retried without
      // asking somebody to find the original again.
      store_media: true,
    });

    return { provider_id: data?.id ?? '', status: normalizeStatus(data?.status) };
  }

  async check({ providerId }) {
    const data = await this.#call('GET', `/faxes/${providerId}`);
    return {
      status: normalizeStatus(data?.status),
      // Telnyx does not say how many pages went. The count made from the
      // document when it was queued is the one that is kept.
      pages: 0,
      error: data?.failure_reason ?? '',
    };
  }
}

/**
 * Telnyx's vocabulary is longer than ours and most of it is the same thing to
 * anybody waiting on a fax. What matters is: still going, arrived, or gave up.
 */
function normalizeStatus(raw) {
  switch (String(raw ?? '').toLowerCase()) {
    case 'delivered':
      return 'delivered';
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'failed';
    case 'sending':
    case 'originated':
    case 'media.processed':
      return 'sending';
    default:
      return 'queued';
  }
}

/**
 * Stand-in, so the screens work with no carrier account.
 *
 * It models the part that a synchronous fake would hide: a fax does not
 * succeed or fail at the moment you send it. Submitting yields `queued`, and
 * only after FAX_SIMULATED_SECONDS does it settle -- and it does not always
 * settle well. Roughly one in six fails, because a portal whose failure path
 * has never run is one that will mishandle its first busy signal, and fax
 * genuinely does fail this often against old machines.
 */
const SETTLE_MS = Number(process.env.FAX_SIMULATED_SECONDS || 20) * 1000;

const FAILURES = [
  'The receiving machine did not answer',
  'The line was busy on every attempt',
  'Negotiation failed -- the far end may not be a fax machine',
  'The call dropped part-way through page 2',
];

class SimulatedFax {
  get name() {
    return 'simulated';
  }

  async submit({ to }) {
    if (!/^\+?\d{7,15}$/.test(String(to ?? '').replace(/[^\d+]/g, ''))) {
      throw new HttpError(422, `${to} is not a number a fax can be sent to`);
    }
    return { provider_id: `sim-fax-${Date.now().toString(36)}`, status: 'queued' };
  }

  async check({ providerId, submittedAt, pages = 1 }) {
    const since = submittedAt ? Date.now() - new Date(submittedAt).getTime() : Infinity;
    if (Number.isFinite(since) && since < SETTLE_MS) {
      return { status: since < SETTLE_MS / 2 ? 'queued' : 'sending', pages: 0, error: '' };
    }
    // Deterministic from the id, so a fax that failed stays failed rather
    // than changing its mind on the next poll.
    const seed = [...String(providerId)].reduce((a, c) => a + c.charCodeAt(0), 0);
    if (seed % 6 === 0) {
      return { status: 'failed', pages: 0, error: FAILURES[seed % FAILURES.length] };
    }
    return { status: 'delivered', pages, error: '' };
  }
}

let driver;
export function faxProvider() {
  if (!driver) {
    const kind = (process.env.FAX_PROVIDER || 'simulated').toLowerCase();
    driver =
      kind === 'telnyx'
        ? new TelnyxFax({
            apiKey: process.env.TELNYX_API_KEY,
            connectionId: process.env.TELNYX_FAX_CONNECTION_ID,
          })
        : new SimulatedFax();
  }
  return driver;
}

/** Test seam: forget the cached driver so the environment can change. */
export function resetFaxProvider() {
  driver = undefined;
}

/**
 * How much of a PDF is looked at. The file came from outside and is counted
 * while every other request waits, so one built to unpack without end, or
 * from millions of scraps, is given up on. A real 500-page document stays far
 * inside all of these.
 *
 * `read` is what is gone through to find where each stream ends and to unpack
 * it. A real file's streams follow one another, so together they are no longer
 * than the file; thousands that all run on to one far end are the same twelve
 * megabytes over and over, and held everything up for half a minute.
 */
const PDF_LIMITS = { streams: 5000, unreadable: 20, read: 64 * 1024 * 1024, perStream: 8 * 1024 * 1024, unpacked: 16 * 1024 * 1024, marks: 500_000 };

/**
 * How many pages a PDF says it has.
 *
 * Most PDFs written since 2003 keep the objects that say so inside compressed
 * streams, so looking for them in the file as it lies found none and every
 * such fax was logged as one page. The streams are opened first; what is
 * looked for is the page tree's own total, and failing that the pages in it.
 */
export function pdfPages(buf) {
  const raw = buf.toString('latin1');
  const opened = [];
  let room = PDF_LIMITS.unpacked;
  let streams = 0;
  let unreadable = 0;
  let read = 0;
  for (const m of raw.matchAll(/\/Type\s*\/ObjStm\b/g)) {
    if (++streams > PDF_LIMITS.streams || unreadable >= PDF_LIMITS.unreadable || room <= 0) break;
    const head = m.index + m[0].length;
    const start = /stream\r?\n/.exec(raw.slice(head, head + 410));
    if (!start) continue;
    const from = head + start.index + start[0].length;
    const to = raw.indexOf('endstream', from);
    if (to < 0) break;
    read += to - from;
    if (read > PDF_LIMITS.read) break;
    try {
      const inside = zlib.inflateSync(buf.subarray(from, to), { maxOutputLength: Math.min(PDF_LIMITS.perStream, room) });
      room -= inside.length;
      opened.push(inside.toString('latin1'));
    } catch {
      // Encrypted, packed another way, or too large. The rest of the file is
      // still counted.
      unreadable++;
    }
  }
  const text = [raw, ...opened].join('\n');

  // Each dictionary, from its << to its >>, and whether it is a page tree
  // with a total. Read mark by mark rather than matched whole: a pattern for
  // a whole dictionary runs out of stack on a long enough one.
  let total = 0;
  let marks = 0;
  const within = [];
  for (const [mark, count] of text.matchAll(/<<|>>|\/Type\s*\/Pages\b|\/Count\s+(\d+)/g)) {
    if (++marks > PDF_LIMITS.marks) break;
    const dict = within.at(-1);
    if (mark === '<<') within.push({ tree: false, count: 0 });
    else if (mark === '>>') {
      if (dict?.tree) total = Math.max(total, dict.count);
      within.pop();
    } else if (!dict) continue;
    else if (count === undefined) dict.tree = true;
    else dict.count = Number(count);
  }
  return total || (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length || 1;
}

/** The page count of a document about to be sent. The carrier never says one, so this is what the log keeps. */
export function guessPages(absolutePath) {
  try {
    // readMedia, so a sealed fax is counted from its pages rather than from
    // the ciphertext -- which has no IFD chain and would count as zero pages,
    // on a screen where zero pages reads as a fax that failed.
    const buf = readMedia(absolutePath);
    // TIFF: count the image file directories by walking the IFD chain.
    if (buf.length > 8 && (buf.readUInt16LE(0) === 0x4949 || buf.readUInt16BE(0) === 0x4d4d)) {
      const le = buf.readUInt16LE(0) === 0x4949;
      let offset = le ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
      let pages = 0;
      while (offset > 0 && offset + 2 < buf.length && pages < 500) {
        const entries = le ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
        const next = offset + 2 + entries * 12;
        if (next + 4 > buf.length) break;
        pages++;
        offset = le ? buf.readUInt32LE(next) : buf.readUInt32BE(next);
      }
      return pages || 1;
    }
    return pdfPages(buf);
  } catch {
    return 1;
  }
}
