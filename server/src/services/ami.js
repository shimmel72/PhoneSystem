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
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection({ host: this.host, port: this.port });
      this.socket.setEncoding('utf8');

      this.socket.once('error', reject);
      this.socket.on('data', (chunk) => this.#onData(chunk));
      this.socket.on('close', () => {
        this.connected = false;
        this.emit('close');
        if (this.reconnect) setTimeout(() => this.connect().catch(() => {}), 5000);
      });
      this.socket.on('error', (err) => this.emit('error', err));

      this.socket.once('data', async () => {
        try {
          const res = await this.action({
            Action: 'Login',
            Username: this.username,
            Secret: this.password,
            Events: 'on',
          });
          if (String(res.Response).toLowerCase() !== 'success') {
            return reject(new Error(res.Message || 'AMI login rejected'));
          }
          this.connected = true;
          this.emit('connect');
          resolve(this);
        } catch (err) {
          reject(err);
        }
      });
    });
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

  action(fields, { timeout = 10000 } = {}) {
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
      this.socket.write(lines + '\r\n\r\n');
    });
  }

  close() {
    this.reconnect = false;
    this.socket?.end();
  }
}

export function parseMessage(raw) {
  const msg = {};
  for (const line of raw.split('\r\n')) {
    const at = line.indexOf(':');
    if (at === -1) continue;
    msg[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return msg;
}
