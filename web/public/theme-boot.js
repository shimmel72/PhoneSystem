/*
 * Light or dark, decided before the first paint.
 *
 * A separate file rather than an inline <script> because the portal's
 * Content-Security-Policy is `script-src 'self' blob:` with no unsafe-inline
 * -- an inline block is refused outright, and the console error is the only
 * sign of it. Served from the same origin, so 'self' covers it. Loosening the
 * CSP to allow inline scripts would be trading a real XSS control for a
 * kilobyte saved on one request.
 *
 * Referenced without defer or type=module on purpose: both would run it after
 * the first paint, which is the white flash this exists to prevent.
 *
 * This is the *first* answer only. Reading it back and changing it is
 * src/lib/theme.tsx, which writes the same key.
 */
(function () {
  try {
    var saved = localStorage.getItem('phonesystem.theme');
    var dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.classList.toggle('dark', dark);
  } catch (e) {
    /* Storage blocked (a private window, or site data turned off). Light is
       the default and is already what the document has. */
  }
})();
