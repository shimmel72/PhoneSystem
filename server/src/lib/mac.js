import { HttpError } from './http.js';

/**
 * A MAC address the provisioning server will recognise, or nothing.
 *
 * Handsets are labelled in every style there is -- colons, hyphens, dots,
 * lower case, upper -- and the same box is typed in from the sticker by one
 * person and pasted from a spreadsheet by another. A config file is fetched by
 * the exact string the phone puts in the URL, so two spellings of one MAC
 * makes two devices, and neither provisions.
 *
 * Stored bare and lower case, once, for that reason.
 *
 * The length is checked rather than assumed, which is the part that used to be
 * missing: eleven digits was accepted, written down, and then never matched a
 * request from any phone. Zero-touch provisioning simply did not happen for
 * that handset, with nothing anywhere saying why -- the portal showed the MAC
 * it had been given, and the phone asked for a file under a different name.
 *
 * Empty is allowed throughout: plenty of devices are configured by hand and
 * have no MAC recorded at all.
 */
export function normalizeMac(value) {
  const hex = String(value ?? '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  if (!hex) return '';
  if (hex.length !== 12) {
    throw new HttpError(422, `A MAC address is 12 hex digits; "${value}" has ${hex.length}.`);
  }
  return hex;
}

/**
 * What a made-up phone's MAC address starts with (services/test-phones.js).
 *
 * The 2 in the first byte is the bit set aside for addresses nobody was
 * issued, so no phone in a box carries one. That makes it safe to act on the
 * address alone in the one place that has nothing else left to go by: telling
 * a maker's cloud to forget a phone after its row has gone.
 */
export const MADE_UP_MAC = '02005e';
export const isMadeUpMac = (mac) => String(mac ?? '').toLowerCase().startsWith(MADE_UP_MAC);
