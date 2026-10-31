/**
 * The last check before a generated file reaches the switch: nothing in it
 * may run a program, except in the two shapes the generator itself writes.
 *
 * Every Asterisk file this platform writes is assembled from strings, many of
 * them typed by customers -- names, labels, addresses, greetings. The
 * generator sanitizes each one where it is used, and the one place that was
 * not shell-safe (the 911 alert; see shellArg in services/asterisk.js) shows
 * what a single miss costs: a dialplan, voicemail or features file can run
 * commands as the Asterisk user in a dozen ways -- System() and SHELL() in
 * the dialplan, an AGI pointed at somebody else's server, a MixMonitor
 * post-process, `mailcmd` and `externnotify` in voicemail.conf, `#exec` in
 * any file at all. A line break slipped past a sanitizer is enough to add
 * any of them.
 *
 * So the output is checked as a whole, independently of how it was built.
 * The generator emits exactly two things that run a program -- the 911
 * alert script and `mkdir -p` for a recording or fax directory -- and both
 * are matched here in full. Anything else that can run one is a file that
 * is not written, said loudly, and the switch keeps the copy it already has.
 *
 * Deliberately narrow in what it allows and broad in what it refuses: a new
 * feature that needs a program run has to be added here on purpose, and the
 * test that renders every account's configuration through this check says
 * so the day it is written rather than the day it is deployed.
 */

/** Letters, digits and `. # / @ + _ -` -- the FILTER() the 911 alert passes every call-time value through. */
const FILTERED = (variable) => `"\\$\\{FILTER\\(A-Za-z0-9 \\.#/@\\+_-,\\$\\{${variable}\\}\\)\\}"`;

/** A directory the generator creates: a path, with the month folded in for recordings. */
const DIR = String.raw`(?:[A-Za-z0-9/_.-]|\$\{STRFTIME\(\$\{EPOCH\},UTC,%Y/%m\)\})+`;

const ALLOWED_SYSTEM_LINES = [
  // The Kari's Law alert. The target is an email address or an extension
  // (notifyTarget); every call-time value goes through FILTER().
  new RegExp(
    String.raw`^ same => n,System\(\$\{ASTDATADIR\}/scripts/notify-911\.sh ` +
      String.raw`"(?:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+|\d{2,10})" ` +
      `${FILTERED('CALLERID\\(num\\)')} ${FILTERED('E911_NAME')} ${FILTERED('E911_ADDRESS')}\\)$`,
  ),
  // A recording or fax directory, made the first time a month needs one.
  new RegExp(
    String.raw`^ same => n,ExecIf\(\$\["\$\{STAT\(d,(` + DIR + String.raw`)\)\}" = "0"\]\?System\(mkdir -p \1\)\)$`,
  ),
];

/** The MixMonitor calls the generator writes: a file variable and letter options, never a third argument. */
const ALLOWED_MIXMONITOR = /^MixMonitor\(\$\{[A-Z_]+\},[A-Za-z]*(?:\(\d+\))?[A-Za-z]*\)/;

/**
 * What can run a program, and is refused wherever it is not one of the shapes
 * above. Application and function names are case-insensitive in Asterisk, so
 * these are too.
 */
const REFUSED = [
  [/^\s*#\s*(?:try)?exec\b/im, '#exec runs a program when the file is loaded'],
  [/\b(?:Try)?System\s*\(/i, 'System() runs a shell command'],
  [/\bSHELL\s*\(/i, 'SHELL() runs a shell command'],
  [/\bFILE\s*\(/i, 'FILE() reads and writes files on the switch'],
  [/\b(?:E|Dead|Fast)?AGI\s*\(/i, 'AGI hands the call to a program, or to another server'],
  [/\bExternalIVR\s*\(/i, 'ExternalIVR runs a program'],
  [/\bExec\s*\(/i, 'Exec() runs whatever application it is handed'],
  [/MONITOR_EXEC/i, 'MONITOR_EXEC runs a program after a recording'],
  [/^\s*mailcmd\s*=(?!\s*\/bin\/true\s*$)/im, 'mailcmd is the program voicemail mails through'],
  [/^\s*extern(?:notify|pass|passnotify|passcheck)\s*=/im, 'voicemail runs this program'],
  [/^\s*\[applicationmap\]/im, 'an applicationmap feature can run any application'],
  [/^\s*application\s*=/im, 'music on hold runs this program'],
];

/**
 * Problems with one generated file, as sentences naming the line. Empty means
 * it may be written.
 */
export function shellEscapes(text) {
  const problems = [];
  const lines = String(text ?? '').split('\n');
  lines.forEach((line, i) => {
    if (line.trimStart().startsWith(';')) return; // a comment runs nothing
    const allowedSystem = ALLOWED_SYSTEM_LINES.some((re) => re.test(line));
    for (const [re, why] of REFUSED) {
      if (allowedSystem && /System/.test(re.source)) continue;
      if (re.test(line)) problems.push(`line ${i + 1}: ${why}: ${line.trim().slice(0, 160)}`);
    }
    for (const m of line.matchAll(/MixMonitor\(/gi)) {
      if (!ALLOWED_MIXMONITOR.test(line.slice(m.index))) {
        problems.push(`line ${i + 1}: MixMonitor with anything but a file and options can run a program: ${line.trim().slice(0, 160)}`);
      }
    }
  });
  return problems;
}

/**
 * Whether Asterisk would run `#exec` lines at all -- `execincludes` in
 * asterisk.conf. Off by default and it should stay off: with it on, one
 * injected line in any file the switch reads is a program run at load.
 */
export function execIncludesOn(asteriskConf) {
  return /^\s*execincludes\s*=\s*(?:yes|true|on|1)\b/im.test(String(asteriskConf ?? ''));
}
