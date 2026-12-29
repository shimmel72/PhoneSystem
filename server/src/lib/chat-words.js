import { decrypt, encrypt } from './secrets.js';

/**
 * How what people write in chat is kept: a message, the name of a file.
 *
 * Always wrapped before it is encrypted. encrypt() hands back anything that
 * already begins as an encrypted value does, so somebody who typed that would
 * have their words kept in the clear, and unreadable.
 */
export const sealWords = (text) => encrypt(JSON.stringify({ t: text }));

export function openWords(sealed, otherwise = 'This message could not be opened.') {
  if (!sealed) return '';
  try {
    return String(JSON.parse(decrypt(sealed)).t ?? '');
  } catch {
    // A key that is not the one it was written with. The rest of the
    // conversation is still worth showing.
    return otherwise;
  }
}
