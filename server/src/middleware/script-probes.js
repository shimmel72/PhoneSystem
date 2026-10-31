/**
 * Requests for server-side scripts this portal does not have.
 *
 * Nothing here is PHP, CGI, ASP or JSP, and nothing ever will be. But the
 * scanners that reach any public address ask for /wp-login.php,
 * /vendor/phpunit/.../eval-stdin.php, /cgi-bin/luci and the rest all day,
 * and until now they were answered with the single-page app's index.html and
 * a 200 -- which reads, to a scanner, as "something is here, keep going",
 * and puts every probe into the same pile as real page loads.
 *
 * So they are refused first, before any route, static file or fallback sees
 * them: a bare 404 that says nothing about what is running. And because the
 * one place such a file could become dangerous is a PHP-capable web server
 * put in front of this host later -- php-fpm installed for something else,
 * with a `location ~ \.php$` that matches every server block -- the nginx
 * block in docs/deploy-centos10.md refuses them too, at the edge.
 *
 * Logged once per address per window rather than per request: a scan is
 * hundreds of requests a minute, and a journal full of them hides the lines
 * somebody needs.
 */

/** A path segment ending in a server-side script extension, anywhere in the path. */
export const SCRIPT_PATH = /\.(?:php\d?|phtml|phar|pht|phps|cgi|pl|asp|aspx|ashx|jsp|jspx|cfm|shtml)(?:\/|$)/i;

const LOG_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED = 5_000;
const lastLogged = new Map();

export function scriptProbes(req, res, next) {
  // The decoded path, so /index%2Ephp is caught as well as /index.php.
  let pathname = req.path;
  try {
    pathname = decodeURIComponent(req.path);
  } catch {
    // Malformed escapes: check the raw path, which is what was asked for.
  }
  if (!SCRIPT_PATH.test(pathname) && !/\/cgi-bin(?:\/|$)/i.test(pathname)) return next();

  const now = Date.now();
  const who = req.ip || 'unknown';
  if ((lastLogged.get(who) ?? 0) < now - LOG_WINDOW_MS) {
    if (lastLogged.size >= MAX_TRACKED) lastLogged.clear();
    lastLogged.set(who, now);
    console.warn(`[probe] refused ${req.method} ${pathname.slice(0, 120)} from ${who}`);
  }
  res.status(404).type('text/plain').send('Not found');
}
