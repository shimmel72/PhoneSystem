/**
 * Asterisk's HTTP server: its settings, how many sessions it will hold, how
 * many it holds, and whether Asterisk may open enough files for them.
 *
 * The server exists for one thing, the WebSocket the mobile app speaks SIP
 * over (deploy/asterisk/http.conf), and each app's socket is one HTTP session
 * for as long as the app is connected. Asterisk counts every session against
 * one global sessionlimit -- not a limit per address, which is what the
 * shipped file used to say -- and turns away each connection over it after
 * the TLS handshake, before a word of HTTP. So with the old limit of 100 the
 * hundred-and-first app to connect could not open its socket or register,
 * however healthy everything else was, and nothing in pjsip's log says why.
 *
 * Each session is also a thread and a file descriptor in Asterisk, so the
 * limit is only as good as the number of files Asterisk may open. The doctor
 * also reads these settings to know which certificate is served, and where.
 *
 * Kept apart from asterisk-doctor.mjs so it can be tested: nothing here reads
 * a file or runs a command.
 */

/** Asterisk's own default when http.conf does not say (main/http.c). */
export const DEFAULT_SESSION_LIMIT = 100;
/** What deploy/asterisk/http.conf ships. */
export const SHIPPED_SESSION_LIMIT = 1000;
/**
 * Descriptors to leave for everything else: each call's RTP sockets, timer
 * and wake-up pipe, the SIP transports, the logs, AMI.
 */
export const FD_MARGIN = 512;
/** The open-files limit to suggest. */
export const SUGGESTED_NOFILE = 8192;
/** The share of the limit in use that is worth a warning. */
export const BUSY_SHARE = 0.8;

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
 * The session limit Asterisk runs with: sessionlimit, or its default of 100
 * when the line is absent or is not a whole number of at least 1 (Asterisk
 * falls back to the default for those too).
 */
export function sessionLimit(settings) {
  const raw = settings?.sessionlimit;
  return /^\d+$/.test(raw ?? '') && Number(raw) >= 1 ? Number(raw) : DEFAULT_SESSION_LIMIT;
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

/** The plain HTTP port, bindport (8088 when it does not say). */
export const plainPort = (settings) => Number(/^\d+$/.test(settings?.bindport ?? '') ? settings.bindport : 8088);

/** Whether a setting reads as yes, the way Asterisk's ast_true() reads one. */
export const isTrue = (v) => /^(yes|true|y|t|1|on)$/i.test(String(v ?? '').trim());

/**
 * How many established TCP connections have one of `ports` as their local
 * port, from the text of /proc/net/tcp and /proc/net/tcp6. Every one of them
 * holds a session in Asterisk's HTTP server, whether or not the app on the
 * other end has registered yet.
 */
export function establishedOn(procNetTcp, ports) {
  const want = new Set(ports.map(Number));
  let n = 0;
  for (const text of [].concat(procNetTcp ?? [])) {
    for (const line of String(text).split('\n')) {
      const f = line.trim().split(/\s+/);
      // sl local_address rem_address st ...; 01 is ESTABLISHED.
      if (f.length < 4 || !/^\d+:$/.test(f[0]) || f[3] !== '01') continue;
      const port = parseInt(f[1].split(':').pop(), 16);
      if (want.has(port)) n++;
    }
  }
  return n;
}

/**
 * How many contacts in `pjsip show contacts` are WebSocket ones: either an
 * AOR in `wsAors` (the app endpoints the portal generated), or a URI showing
 * transport=ws or wss. Both, because the CLI cuts a long URI short to fit its
 * column and the transport parameter is the last thing in it, while the AOR
 * before the slash is printed whole.
 */
export function websocketContacts(cliText, wsAors = new Set()) {
  let n = 0;
  for (const line of String(cliText ?? '').split('\n')) {
    const m = /^\s*Contact:\s+(\S+)/.exec(line);
    if (!m || m[1].startsWith('<')) continue;
    const slash = m[1].indexOf('/');
    const aor = slash === -1 ? m[1] : m[1].slice(0, slash);
    const uri = slash === -1 ? '' : m[1].slice(slash + 1);
    if (wsAors.has(aor) || /;transport=wss?(?![\w-])/i.test(uri)) n++;
  }
  return n;
}

/**
 * The open-files limit from the text of /proc/<pid>/limits, as
 * { soft, hard } (Infinity for unlimited), or null when it is not there.
 */
export function openFileLimit(limitsText) {
  const m = /^Max open files\s+(\S+)\s+(\S+)/m.exec(String(limitsText ?? ''));
  if (!m) return null;
  const n = (v) => (v === 'unlimited' ? Infinity : Number(v));
  return { soft: n(m[1]), hard: n(m[2]) };
}

/**
 * The sessions Asterisk's log says it turned away, from the text of its
 * messages log: main/http.c logs "HTTP session count exceeded <n> sessions."
 * for each. Returned as { count, limit, last }, limit being the one in force
 * the last time and last that line's timestamp; null when there are none.
 */
export function sessionsTurnedAway(logText) {
  let count = 0;
  let limit = null;
  let last = null;
  for (const m of String(logText ?? '').matchAll(/^(?:\[([^\]]+)\])?[^\n]*HTTP session count exceeded (\d+) sessions/gm)) {
    count++;
    limit = Number(m[2]);
    last = m[1] ?? last;
  }
  return count ? { count, limit, last } : null;
}

/**
 * What to say, as { level, name, detail, fix } entries in the doctor's form.
 *
 * @param {object} p
 * @param {number} p.limit        sessionLimit() of http.conf, which is what
 *   Asterisk holds only once its HTTP server has been loaded or reloaded
 *   since the file last changed
 * @param {boolean} p.configured  whether http.conf sets it at all
 * @param {string} p.file         the http.conf read
 * @param {number|null} p.connections  establishedOn(), or null if unknown
 * @param {number|null} p.contacts     websocketContacts(), or null if unknown
 * @param {number} p.apps         app devices switched on in the portal
 * @param {object|null} p.nofile  openFileLimit() of the running Asterisk
 * @param {object|null} p.turnedAway  sessionsTurnedAway() of its log
 */
export function sessionChecks({ limit, configured, file, connections, contacts, apps = 0, nofile, turnedAway }) {
  const out = [];
  const say = (level, name, detail, fix) => out.push({ level, name, detail, fix });
  const raise =
    `set sessionlimit = ${Math.max(SHIPPED_SESSION_LIMIT, limit * 2)} in ${file}, then at a quiet time: ` +
    'sudo asterisk -rx \'module reload http\' -- apps reconnect on their own';
  const busy = Math.max(connections ?? 0, contacts ?? 0);
  const seen = [
    connections !== null && connections !== undefined ? `${connections} connected` : null,
    contacts !== null && contacts !== undefined ? `${contacts} app(s) registered over WebSocket` : null,
  ].filter(Boolean).join(', ');
  const limitSaid = `${limit}${configured ? '' : ' (Asterisk\'s default; http.conf does not set it)'}`;

  if (connections === null && contacts === null) {
    // Nothing to count with; the limit itself is still worth judging below.
  } else if (busy >= limit) {
    say('bad', 'HTTP sessions',
      `${busy} of the ${limitSaid} sessions Asterisk's HTTP server allows are in use (${seen}) -- the next app ` +
        'to connect is turned away before it can open its WebSocket, and cannot register', raise);
  } else if (busy >= BUSY_SHARE * limit) {
    say('warn', 'HTTP sessions',
      `${busy} of the ${limitSaid} sessions Asterisk's HTTP server allows are in use (${seen}); at ${limit} the ` +
        'next app to connect cannot open its WebSocket or register', raise);
  } else if (apps > limit) {
    say('warn', 'HTTP sessions',
      `${apps} apps are switched on and Asterisk's HTTP server holds ${limitSaid} sessions at once, one per ` +
        `connected app (${seen || 'none counted now'}) -- the rest cannot register while that many are connected`,
      raise);
  } else {
    say('ok', 'HTTP sessions', `${busy} of ${limitSaid} in use (${seen})`);
  }

  // What has already happened, which a count taken now can miss: a morning's
  // peak is over by the time somebody runs this.
  //
  // A lower limit in the log than in the file is not history, or not only:
  // it is what a change looks like before it is applied. Asterisk reads
  // sessionlimit when its HTTP server loads, and update.sh raises the line
  // and leaves the reload for a quiet time, so until somebody reloads, the
  // file -- and the count above, which goes by it -- says there is room while
  // Asterisk turns away every app past the old number. Nothing the doctor can
  // ask says which limit Asterisk holds, so the log's is said, with when.
  const at = turnedAway?.last ? `, the last at ${turnedAway.last}` : '';
  if (turnedAway && turnedAway.limit === limit) {
    say('warn', 'HTTP sessions',
      `Asterisk's log says it turned away ${turnedAway.count} connection(s) over its limit of ${limit}${at} -- ` +
        'each an app that could not register',
      raise);
  } else if (turnedAway && turnedAway.limit < limit) {
    say('warn', 'HTTP sessions',
      `Asterisk's log says it turned away ${turnedAway.count} connection(s) at a limit of ${turnedAway.limit}${at}, ` +
        `and ${file} says ${limit} -- unless its HTTP server was reloaded after that, Asterisk is still holding ` +
        `${turnedAway.limit}, and each app past it cannot register`,
      'at a quiet time: sudo asterisk -rx \'module reload http\' -- apps reconnect on their own');
  }

  // Every session is a thread and a descriptor, and so is a good deal else.
  if (nofile && nofile.soft < limit + FD_MARGIN) {
    say('warn', 'Asterisk open files',
      `Asterisk may open ${nofile.soft} files, and its HTTP server alone may hold ${limit} sessions, each a ` +
        'file descriptor and a thread, beside every call\'s sockets -- running out fails calls and ' +
        'registrations alike',
      `sudo mkdir -p /etc/systemd/system/asterisk.service.d && printf '[Service]\\nLimitNOFILE=${SUGGESTED_NOFILE}\\n' | ` +
        'sudo tee /etc/systemd/system/asterisk.service.d/limits.conf && sudo systemctl daemon-reload, then at a ' +
        'quiet moment: sudo systemctl restart asterisk');
  }
  return out;
}
