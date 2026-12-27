import net from 'node:net';
import { EventEmitter } from 'node:events';

/**
 * Minimal Asterisk Manager Interface client -- enough to log in, fire
 * actions and receive events, without pulling in a dependency. AMI is a
 * line protocol: "Key: value" lines, blank line terminates a message.
 */
export class AmiClient extends EventEmitter {
  constructor({ host, port = 5038, username, password, reconnect = true }) {
    super();
    Object.assign(this, { host, port, username, password, reconnect });
    this.connected = false;
    this.buffer = '';
    this.actionId = 0;
    this.pending = new Map();
    this.originates = new Map();
    this.attempts = 0;
    this.closed = false;
    // An EventEmitter with no 'error' listener *throws* on emit, and an
    // unhandled 'error' event takes the process down. A switch that is not
    // answering on 5038 is an ordinary thing -- Asterisk restarting, manager
    // not enabled yet, a firewall -- and none of it is a reason for the
    // portal to die. Whoever wants to know still can; this only guarantees
    // somebody is always listening.
    this.on('error', () => {});
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('AMI client is shut down'));
      // Nothing from the previous attempt is left listening: without this,
      // each reconnect adds another set of handlers to a dead socket and the
      // old ones keep firing 'close', so the retries multiply.
      this.#dropSocket();

      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setEncoding('utf8');
      // A connect that hangs -- a host that drops packets rather than
      // refusing -- would otherwise sit here until the OS gives up, minutes
      // later. Cleared the moment login succeeds, because this is an *idle*
      // timeout: leaving it armed tears down a perfectly good connection
      // after ten seconds of quiet, and a switch with no calls on it is quiet
      // almost all the time. Which is exactly what it did.
      socket.setTimeout(10_000, () => socket.destroy(new Error('AMI connect timed out')));

      socket.once('error', reject);
      socket.on('data', (chunk) => this.#onData(chunk));
      socket.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        if (socket !== this.socket) return; // a superseded attempt
        this.emit('close', { wasConnected });
        this.#scheduleReconnect();
      });
      socket.on('error', (err) => this.emit('error', err));

      socket.once('data', async () => {
        try {
          const res = await this.action({
            Action: 'Login',
            Username: this.username,
            Secret: this.password,
            Events: 'on',
          });
          if (String(res.Response).toLowerCase() !== 'success') {
            // Emitted as well as rejected. Every caller of connect() swallows
            // the rejection -- deliberately, because a switch that is not
            // answering must not take the API down at boot -- so a rejection
            // on its own is a reason nobody ever sees. A refused *connection*
            // reaches the 'error' listener and gets reported; a refused
            // *login* did not, which made the one failure an operator can fix
            // in ten seconds the one the portal said nothing about.
            const err = new Error(
              `${res.Message || 'AMI login rejected'} -- AMI_USER and AMI_PASSWORD do not match ` +
                'manager.conf, or that user is not permitted from this address',
            );
            err.code = 'AMI_LOGIN_REJECTED';
            this.emit('error', err);
            return reject(err);
          }
          this.connected = true;
          this.attempts = 0;
          // Connected. From here on, silence is normal.
          socket.setTimeout(0);
          this.emit('connect');
          resolve(this);
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  /**
   * Retry, backing off.
   *
   * A fixed five seconds meant a switch that was down for the weekend
   * produced seventeen thousand connection attempts and seventeen thousand
   * log lines. Doubling to a minute keeps the reconnect quick when Asterisk
   * is merely restarting and quiet when it is not coming back.
   */
  #scheduleReconnect() {
    if (!this.reconnect || this.closed || this.timer) return;
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(this.attempts, 5));
    this.attempts++;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect().catch(() => {});
    }, delay);
    // Never the reason the process stays alive.
    this.timer.unref?.();
  }

  #dropSocket() {
    if (!this.socket) return;
    this.socket.removeAllListeners();
    this.socket.destroy();
    this.socket = null;
  }

  /**
   * Stop reconnecting and let go of the socket.
   *
   * All four of these matter. There used to be a second `close()` further
   * down the class -- a later definition silently replaces an earlier one in
   * JavaScript, so the one that ran set `reconnect = false` and ended the
   * socket, and nothing else. It left `closed` false, so a reconnect timer
   * already scheduled fired anyway and called `connect()`, which checks
   * `closed` and found nothing wrong: a client that had been shut down dialled
   * the switch again. It also left `connected` reading true afterwards.
   */
  close() {
    this.closed = true;
    this.reconnect = false;
    this.connected = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.#dropSocket();
  }

  #onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\r\n\r\n')) !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 4);
      this.#dispatch(parseMessage(raw));
    }
  }

  #dispatch(msg) {
    const id = msg.ActionID;
    // How a call this portal placed ended up. It carries the number of the
    // action that placed it, which was answered -- with "queued" -- long
    // before, so it belongs to nothing in `pending`.
    if (msg.Event === 'OriginateResponse') {
      this.originates.get(id)?.(msg);
      this.emit('event', msg);
      return;
    }
    if (id && this.pending.has(id)) {
      const entry = this.pending.get(id);
      // List responses stream rows until a "...Complete" event arrives.
      if (msg.Event && /Complete$/i.test(msg.Event)) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.resolve({ ...entry.head, rows: entry.rows });
      } else if (msg.Response) {
        entry.head = msg;
        if (!/success/i.test(msg.Response) || !msg.EventList) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      } else {
        entry.rows.push(msg);
      }
      return;
    }
    if (msg.Event) this.emit('event', msg);
  }

  /**
   * Places a call and says how it ended.
   *
   * The answer to an Originate is only that the switch has queued it, and is
   * "Success" for a phone that is busy, unplugged or rung out alike. What
   * became of it follows as an OriginateResponse event. Resolves to the
   * switch's first answer, with `outcome` a promise of that event, or of null
   * when none came within `waitMs`.
   */
  async originate(fields, { waitMs = 30_000 } = {}) {
    let settle;
    const outcome = new Promise((resolve) => { settle = resolve; });
    let id = null;
    const timer = setTimeout(() => settle(null), waitMs);
    timer.unref?.();
    outcome.then(() => {
      clearTimeout(timer);
      this.originates.delete(id);
    });
    try {
      // Listening before it is sent: a phone that refuses at once is reported
      // in the same breath as "queued".
      const res = await this.action(fields, { onSent: (sent) => { id = sent; this.originates.set(id, settle); } });
      if (!/success/i.test(res.Response || '')) settle(null);
      return { ...res, outcome };
    } catch (err) {
      settle(null);
      throw err;
    }
  }

  action(fields, { timeout = 10000, onSent } = {}) {
    // Fail now rather than in ten seconds.
    //
    // A write to a dead socket does not throw; it goes nowhere and the reply
    // never comes, so every action against a switch that is down sat for the
    // full timeout and then failed anyway. Callers that ask two questions --
    // the trunks list asks for registrations and contacts -- took twenty
    // seconds to render a page whose answer was known before the first one
    // was sent, and the operator watched a spinner during the exact outage
    // they were trying to diagnose.
    //
    // Login is the exception, and has to be: it is the action that makes the
    // connection connected.
    if (!this.connected && String(fields.Action ?? '').toLowerCase() !== 'login') {
      return Promise.reject(new Error(`AMI is not connected, so ${fields.Action} was not sent`));
    }

    // AMI is lines of `Key: value` ending at a blank line, so a value with a
    // line break in it is not a value: it is more headers, or a second action,
    // written into a connection that is logged in with the portal's rights.
    // Click-to-call put the number typed into the page here as Exten, and
    // `100\r\nApplication: System\r\nData: <anything>` turned "call 100" into
    // a shell command on the switch. Refused here, for every action, whoever
    // calls it -- the routes validate their own input as well, and this is
    // the line that holds when one of them forgets.
    const unsafe = Object.entries(fields).find(([k, v]) => /[\r\n]/.test(`${k}${v ?? ''}`));
    if (unsafe) {
      return Promise.reject(new Error(`AMI action ${fields.Action} refused: ${unsafe[0]} contains a line break`));
    }

    const id = String(++this.actionId);
    const lines = Object.entries({ ...fields, ActionID: id })
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`AMI action ${fields.Action} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, rows: [], head: {}, timer });
      onSent?.(id);
      this.socket.write(lines + '\r\n\r\n');
    });
  }

}

/**
 * One AMI message into an object.
 *
 * A repeated key accumulates rather than overwriting. AMI uses repetition for
 * multi-line values -- a `Command` response is `Response: Success` followed by
 * one `Output:` line per line of CLI output -- and keeping only the last
 * occurrence turned the entire output of `dialplan show` into whichever line
 * happened to come last. Anything asking the switch a question through the
 * CLI got a one-line answer and no indication that the rest had been thrown
 * away.
 *
 * Joined with a newline, which is what the sender split on.
 */
export function parseMessage(raw) {
  const msg = {};
  for (const line of raw.split('\r\n')) {
    const at = line.indexOf(':');
    if (at === -1) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    msg[key] = key in msg ? `${msg[key]}\n${value}` : value;
  }
  return msg;
}
