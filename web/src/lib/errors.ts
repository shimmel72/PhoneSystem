/**
 * Turning a rejected form into something a person can act on.
 *
 * The server already knows exactly what was wrong and says so, field by
 * field. Until now none of it reached the screen: both the toast and the
 * inline note rendered `error.message`, which for any validation failure is
 * the literal string "Validation failed". Somebody who mistyped one address
 * in a form of fifteen fields was told that something, somewhere, was not
 * accepted, and left to find it.
 *
 * Two jobs here. Name the field in the words on its own label rather than the
 * column it maps to, and say the problem the way a person would rather than
 * the way a validator does.
 */

/** Field names that do not survive being mechanically un-snake_cased. */
const LABELS: Record<string, string> = {
  e164: 'Phone number',
  did: 'Phone number',
  cid: 'Caller ID',
  default_outbound_cid: 'Outbound caller ID',
  sip_domain: 'SIP domain',
  sip_username: 'SIP username',
  sip_password: 'SIP password',
  pin: 'PIN',
  url: 'URL',
  dnd: 'Do not disturb',
  ivr_id: 'IVR',
  vm_to_email: 'Voicemail to email',
  e911_address: 'Emergency address',
  wholesale_discount_pct: 'Wholesale discount',
  discount_pct: 'Discount',
  tax_pct: 'Tax rate',
  e911_cents: '911 fee',
  margin_cents: 'Margin per user',
  max_extensions: 'Extension limit',
  max_channels: 'Channel limit',
  monthly_price_cents: 'Monthly price',
  wholesale_price_cents: 'Wholesale price',
  admin_email: 'Administrator email',
  admin_name: 'Administrator name',
  admin_password: 'Administrator password',
  max_subscriptions: 'Subscription limit',
};

/** `support_email` -> `Support email`, and `_cents` / `_pct` off the end. */
export function fieldLabel(key: string): string {
  const leaf = key.split('.').pop() ?? key;
  if (LABELS[leaf]) return LABELS[leaf];
  const words = leaf
    .replace(/_(cents|pct|id)$/, '')
    .split('_')
    .filter(Boolean);
  if (!words.length) return leaf;
  return words[0].charAt(0).toUpperCase() + words[0].slice(1) + (words.length > 1 ? ' ' + words.slice(1).join(' ') : '');
}

/**
 * Validator phrasing, rewritten as something worth reading.
 *
 * These are zod's defaults, which are precise and were written for whoever
 * wrote the schema. "Number must be less than or equal to 90" is not wrong;
 * it is just not what you say to somebody who typed 150 into a box.
 */
const REWRITES: [RegExp, string | ((m: RegExpMatchArray) => string)][] = [
  [/^Required$/i, 'is required'],
  [/^Invalid email$/i, 'must be a valid email address, like name@company.com'],
  [/^Invalid url$/i, 'must be a full web address, starting with https://'],
  [/^Invalid$/i, 'is not in a format this field accepts'],
  [/^Expected number, received nan$/i, 'must be a number'],
  [/^Expected (\w+), received (\w+)$/i, (m) => `must be a ${m[1]}, not ${m[2]}`],
  [/^Number must be less than or equal to (.+)$/i, (m) => `must be ${m[1]} or less`],
  [/^Number must be greater than or equal to (.+)$/i, (m) => `must be ${m[1]} or more`],
  [/^Number must be less than (.+)$/i, (m) => `must be below ${m[1]}`],
  [/^Number must be greater than (.+)$/i, (m) => `must be above ${m[1]}`],
  [
    /^String must contain at least (\d+) character\(s\)$/i,
    (m) => `must be at least ${m[1]} character${m[1] === '1' ? '' : 's'} long`,
  ],
  [
    /^String must contain at most (\d+) character\(s\)$/i,
    (m) => `must be ${m[1]} character${m[1] === '1' ? '' : 's'} or fewer`,
  ],
  [/^Invalid enum value.*expected (.+?),? received.*$/i, (m) => `must be one of: ${m[1].replace(/'/g, '')}`],
  [/^Invalid input$/i, 'is not something this field accepts'],
];

function plainMessage(raw: string): string {
  for (const [pattern, replacement] of REWRITES) {
    const match = raw.match(pattern);
    if (match) return typeof replacement === 'function' ? replacement(match) : replacement;
  }
  return raw;
}

export type Problem = { field: string; text: string };

/**
 * The server's own words about one field, for the note under that field.
 *
 * A mutation's error is `unknown` -- react-query cannot know what the fetch
 * client throws -- so the fields a form wants to mark cannot be read off it
 * directly. This reads them the way problemsIn does: structurally, from
 * whatever arrived carrying per-field detail, with no dependence on the
 * fetch client's class.
 */
export function fieldError(error: unknown, field: string): string | undefined {
  const details = (error as { details?: Record<string, string> } | null)?.details;
  if (!details || typeof details !== 'object') return undefined;
  const raw = details[field];
  return raw === undefined || raw === null ? undefined : String(raw);
}

/**
 * One readable line per rejected field.
 *
 * Where the schema already wrote a sentence, it is used as-is. Those are the
 * useful ones -- somebody chose the words -- and prefixing a label onto them
 * gives "Name Company name is required", because the label comes from the
 * column and the sentence names the box on the screen.
 *
 * Sentence or fragment is decided by case, which works because it is a
 * property of both sources rather than a guess: every rewrite above returns a
 * fragment starting lower-case ("must be a number"), and every hand-written
 * message in the schemas is a sentence starting upper-case ("Name is
 * required"). A fragment gets the label in front of it; a sentence stands.
 */
export function problemsIn(error: unknown): Problem[] {
  // Structural rather than `instanceof ApiError`, which would tie this module
  // to the fetch client and make it unloadable outside a bundler. What
  // matters is that something arrived carrying per-field detail.
  const details = (error as { details?: Record<string, string> } | null)?.details;
  if (!details || typeof details !== 'object') return [];
  return Object.entries(details).map(([field, raw]) => {
    const message = plainMessage(String(raw));
    const isSentence = /^[A-Z0-9]/.test(message);
    return { field, text: isSentence ? message : `${fieldLabel(field)} ${message}` };
  });
}

/**
 * The sentence above the list.
 *
 * "Validation failed" describes what the server did, not what the person now
 * has to do, so it is replaced whenever there are specifics to introduce.
 */
export function headlineFor(error: unknown, count: number): string {
  const message = error instanceof Error ? error.message : String(error ?? 'Something went wrong');
  if (!count) return message;
  if (/^validation failed$/i.test(message)) {
    return count === 1 ? 'One field needs attention:' : `${count} fields need attention:`;
  }
  return message;
}

/** A toast holds one line, so the fields are named inline rather than listed. */
export function toastMessage(error: unknown): string {
  const problems = problemsIn(error);
  if (!problems.length) return error instanceof Error ? error.message : 'Something went wrong';
  if (problems.length === 1) return problems[0].text;
  // Naming them beats a count: "3 fields need attention" still leaves you
  // hunting, and the list is short enough to read at a glance.
  const names = problems.map((p) => fieldLabel(p.field));
  const last = names.pop();
  return `Check ${names.join(', ')} and ${last}`;
}
