/**
 * Whether a DNS record that resolves is the record that was asked for.
 *
 * `telnyx-email.mjs --domain` used to report presence only: a TXT under the
 * right name counted as live whatever it said. That is the right call for
 * "is it published yet", and the wrong one for "why does Telnyx still say
 * failed" -- because the two ways a published record fails verification
 * both look like presence:
 *
 *   - a DKIM key is longer than one TXT string may be, and a DNS provider
 *     that truncates at 255 characters, or that was given the key in one
 *     piece, publishes a prefix of it. It resolves. It is wrong.
 *   - a domain created twice on the carrier's side gets a new verification
 *     token, and the TXT still carries the old one. It resolves. It is wrong.
 *
 * So each record is compared, after the normalisation that makes comparing
 * TXT safe: a resolver hands a long TXT back as several strings, quoted or
 * not, and joined differently from how it was pasted. Whitespace and quotes
 * are not part of the value; everything else is.
 *
 * Pure functions over resolver output, so they can be tested without DNS.
 */

/** A TXT value with everything that is not the value removed. */
export function normalizeTxt(value) {
  return String(value ?? '')
    .replace(/"\s*"/g, '')
    .replace(/^"|"$/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

const tagOf = (normalized) => /^(v=[a-z0-9]+)/.exec(normalized)?.[1] ?? null;

/**
 * `chunks` is what node's dns.resolveTxt returns: one array of strings per
 * TXT record, each string one quoted piece of it.
 */
export function compareTxt(expected, chunks) {
  const want = normalizeTxt(expected);
  const found = (chunks ?? []).map((c) => (Array.isArray(c) ? c.join('') : String(c)));
  if (!found.length) return { state: 'missing', found: [] };
  if (found.some((f) => normalizeTxt(f) === want)) return { state: 'live', found };

  // Not there as asked. Is something *like* it there -- the same kind of
  // record with a different value? That is the finding worth reporting: a
  // stale token, a truncated key, an SPF that does not include the sender.
  const tag = tagOf(want);
  const kin = tag
    ? found.filter((f) => tagOf(normalizeTxt(f)) === tag)
    : found.filter((f) => normalizeTxt(f).slice(0, 12) === want.slice(0, 12));
  if (!kin.length) return { state: 'missing', found };
  const truncated = kin.some((f) => {
    const have = normalizeTxt(f);
    return have.length < want.length && want.startsWith(have);
  });
  return { state: 'differs', found: kin, truncated };
}

/** `answers` is what dns.resolveMx returns: { exchange, priority }. */
export function compareMx(expectedHost, answers) {
  const want = String(expectedHost ?? '').replace(/\.$/, '').toLowerCase();
  const hosts = (answers ?? []).map((a) => String(a?.exchange ?? a).replace(/\.$/, '').toLowerCase());
  if (!hosts.length) return { state: 'missing', found: [] };
  return { state: hosts.includes(want) ? 'live' : 'differs', found: hosts };
}

/** `answers` is what dns.resolveCname returns: hostnames. */
export function compareCname(expectedHost, answers) {
  const want = String(expectedHost ?? '').replace(/\.$/, '').toLowerCase();
  const hosts = (answers ?? []).map((a) => String(a).replace(/\.$/, '').toLowerCase());
  if (!hosts.length) return { state: 'missing', found: [] };
  return { state: hosts.includes(want) ? 'live' : 'differs', found: hosts };
}

/**
 * Whether the carrier's word for the domain means it will send as it.
 * Their vocabulary is not documented, so this reads the obvious words and
 * treats anything else as "not yet".
 */
export function domainVerified(status) {
  const s = String(status ?? '').toLowerCase();
  if (!s) return false;
  if (/fail|pend|unverif|not|error|reject/.test(s)) return false;
  return /verif|active|ok|success|ready|enabled/.test(s);
}
