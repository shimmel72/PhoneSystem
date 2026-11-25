/**
 * Where a link may send somebody inside the portal.
 *
 * In a file of its own, with nothing but the rule in it, so the rule can be
 * tested without a browser: server/test/hardening.test.js imports it.
 */

/**
 * Where an opened account lands, if the link said. Only a path on this
 * portal: a `to` that names another site is somebody else's link.
 */
export function landingPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/open/')) return '/';
  // A browser reads a backslash in a path as a slash, so "/\\evil.example"
  // is "//evil.example" by the time it is followed: another site. Control
  // characters are dropped by browsers before parsing, which hides the same
  // trick behind a tab or a line break.
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return '/';
  return raw;
}
