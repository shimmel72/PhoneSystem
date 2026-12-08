/**
 * Asterisk's HTTP server, as http.conf configures it.
 *
 * The server exists for one thing, the WebSocket the mobile app speaks SIP
 * over (deploy/asterisk/http.conf), and the doctor reads its settings to know
 * which certificate it serves and where.
 *
 * Kept apart from asterisk-doctor.mjs so it can be tested: nothing here reads
 * a file or runs a command.
 */

/**
 * The [general] settings of an http.conf, keys in lower case, a later line
 * winning, with `;` comments taken off.
 */
export function httpSettings(text) {
  const settings = {};
  let section = '';
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/(^|[^\\]);.*$/, '$1').trim();
    if (!line) continue;
    const head = /^\[([^\]]+)\]/.exec(line);
    if (head) {
      section = head[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'general') continue;
    const m = /^([A-Za-z_]+)\s*=>?\s*(.*)$/.exec(line);
    if (m) settings[m[1].toLowerCase()] = m[2].trim();
  }
  return settings;
}

/**
 * Where the TLS side listens, as { host, port }, from tlsbindaddr (8089 when
 * it names no port). An address of all zeros is asked on loopback.
 */
export function tlsEndpoint(settings) {
  const raw = String(settings?.tlsbindaddr ?? '').trim() || '0.0.0.0:8089';
  let host = raw;
  let port = 8089;
  const v6 = /^\[([^\]]*)\](?::(\d+))?$/.exec(raw);
  if (v6) {
    host = v6[1];
    if (v6[2]) port = Number(v6[2]);
  } else if (/^[^:]*:\d+$/.test(raw)) {
    const at = raw.lastIndexOf(':');
    host = raw.slice(0, at);
    port = Number(raw.slice(at + 1));
  }
  if (!host || host === '0.0.0.0') host = '127.0.0.1';
  if (host === '::') host = '::1';
  return { host, port };
}

/** Whether a setting reads as yes, the way Asterisk's ast_true() reads one. */
export const isTrue = (v) => /^(yes|true|y|t|1|on)$/i.test(String(v ?? '').trim());
