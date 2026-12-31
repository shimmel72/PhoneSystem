import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

/**
 * Start the API for a test, and answer once it is genuinely answering.
 *
 * The port is the whole of the problem here. Asking the kernel for a spare one
 * means listening on port 0, reading the number back and closing the listener
 * -- and the number stops being true the moment it is closed. Under
 * `node --test` a dozen suites do that at once. Measured on this machine, 30
 * processes drawing 20 ports each came back with 34 duplicates: two suites are
 * handed the same port about six times in a hundred, and whichever binds
 * second dies of EADDRINUSE.
 *
 * Dying was invisible. The child was spawned with its output ignored and the
 * wait for /health was a loop that ran out of attempts without saying
 * anything, so a suite whose server had never started went on to run its tests
 * regardless. What came out the far end was `TypeError: fetch failed` in
 * whichever test happened to be the first to touch that server -- in the
 * webhook suite, one test more than a hundred tests later, reading exactly
 * like a bug in the thing it was testing.
 *
 * Hence both halves of this. A collision is transient, so it is retried on a
 * freshly drawn port; and a server that will not start throws, carrying what
 * the process actually said, rather than leaving a stranger to work back from
 * a failed fetch.
 */

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Voicemail, recordings and faxes beside the suite's own database, unless the
 * suite names them. Left to the portal's defaults every suite's server shared
 * server/data: one suite's planted or seeded voicemail turned up in another's
 * spool and was filed there as new messages, so a list could change under a
 * suite that had not touched it. A suite with no DB_PATH of its own keeps the
 * defaults.
 */
function ownMedia(env) {
  if (!env.DB_PATH || env.DB_PATH === ':memory:') return {};
  const dir = path.dirname(path.resolve(env.DB_PATH));
  return {
    VOICEMAIL_DIR: path.join(dir, 'voicemail'),
    RECORDINGS_DIR: path.join(dir, 'recordings'),
    FAX_DIR: path.join(dir, 'fax'),
  };
}

/**
 * A port nothing is listening on *at this instant*. Deliberately not exported:
 * on its own it is the race described above, and the retry above is what makes
 * it safe to use.
 */
const drawPort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/**
 * @param {object} options
 * @param {string} options.cwd        the server package root
 * @param {object} [options.env]      environment for the child; PORT is set here
 * @param {string} [options.script]   entry point, for the odd suite that runs another
 * @param {number} [options.attempts] fresh ports to try before giving up
 * @param {number} [options.timeoutMs] how long one attempt may take to answer
 * @param {(chunk: string) => void} [options.onOutput] every chunk the server
 *   writes, from the first one -- for the suites that assert on what it logged.
 *   Attached before the process starts, because a listener added afterwards
 *   misses everything said during startup.
 * @returns {Promise<{port:number, base:string, origin:string, proc:import('node:child_process').ChildProcess, output:string[], stop:()=>void}>}
 */
export async function startServer({
  cwd,
  env = {},
  script = 'src/index.js',
  attempts = 4,
  timeoutMs = 20_000,
  onOutput,
} = {}) {
  const failures = [];

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const port = await drawPort();
    const output = [];
    let exit = null;

    const proc = spawn(process.execPath, [script], {
      cwd,
      // The portal writes its phones' addresses for the SIP jail every
      // minute, by default to /run/phonesystem -- which on a switch is the
      // list the jail is reading, and a suite's test addresses do not belong
      // there. A path under a file cannot be created, so nothing is written
      // anywhere; a suite that wants the file names its own.
      env: { KNOWN_ADDRESSES_FILE: '/dev/null/known-addresses', ...ownMedia(env), ...env, PORT: String(port) },
      // Piped rather than ignored: the reason a server refused to start is the
      // one thing worth having when it does.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (d) => {
      output.push(String(d));
      onOutput?.(String(d));
    };
    proc.stdout.on('data', collect);
    proc.stderr.on('data', collect);
    proc.on('exit', (code, signal) => {
      exit = { code, signal };
    });
    // A child that dies before anything reads its pipes must not take the test
    // process down with an unhandled error.
    proc.on('error', (err) => output.push(`spawn failed: ${err.message}\n`));

    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + timeoutMs;
    let up = false;
    while (Date.now() < deadline && exit === null) {
      try {
        await fetch(`${origin}/api/health`);
        // Something answers there. It is ours only once ours says that it has
        // the port: with another suite's server on it, ours is about to die of
        // EADDRINUSE, and every request would go to the other one.
        if (script !== 'src/index.js' || output.join('').includes(`listening on http://localhost:${port}`)) {
          up = true;
          break;
        }
        await wait(20);
      } catch {
        await wait(100);
      }
    }

    if (up) {
      // Deliberately still referenced by the event loop. Unreferencing it
      // would stop a forgotten server from holding the test process open --
      // but it also lets the loop drain while a suite is awaiting this child's
      // exit, which node:test reports as *cancelled* tests and a `# fail 0`
      // summary. A hang names the suite that leaked; a green run that skipped
      // four tests names nothing.
      return {
        port,
        origin,
        base: `${origin}/api`,
        proc,
        output,
        stop: () => proc.kill(),
      };
    }

    proc.kill();
    failures.push(
      [
        `attempt ${attempt} on port ${port}: ` +
          (exit
            ? `the process exited (code ${exit.code}, signal ${exit.signal}) before it answered`
            : `nothing answered within ${timeoutMs}ms`),
        output.join('').trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  throw new Error(
    `the server did not start on any of ${attempts} ports:\n\n${failures.join('\n\n')}`,
  );
}
