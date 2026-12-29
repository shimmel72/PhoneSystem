import http from 'node:http';
import https from 'node:https';
import { privateAddress, publicLookup } from '../../lib/public-address.js';

/** Off a production server only, so the tests' receiver on this machine can be reached. */
export const testing = () => Boolean(process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS) && process.env.NODE_ENV !== 'production';

const DEADLINE_MS = 10_000;

/**
 * The tests' stand-in for a service, on this machine: never on a production
 * server. The addresses stay the service's own and are checked as such; only
 * where the request goes changes.
 */
export const reach = (url) => {
  const standIn = process.env.NODE_ENV === 'production' ? '' : process.env.CONNECTOR_BASE_FOR_TESTS;
  if (!standIn) return url;
  const { hostname, pathname, search } = new URL(url);
  return `${standIn}/${hostname}${pathname}${search}`;
};

/**
 * One request, a POST unless it says otherwise. Resolves to { status, headers, text } or rejects with a short reason.
 *
 * Nothing the receiver says is read beyond its status and headers, unless
 * `read` says how many bytes of it are wanted.
 *
 * The deadline is for the whole request: node's own timeout is only for
 * silence, and a receiver that sends one byte every few seconds would
 * otherwise hold a delivery open for hours. The address connected to is
 * checked again once connected, which covers an address typed as a number
 * (no lookup happens for those). No redirect is followed.
 */
export function post(url, body, headers = {}, { read = 0, method = 'POST', within = DEADLINE_MS } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const req = lib.request(
      u,
      {
        method,
        headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } : headers,
        ...(testing() ? {} : { lookup: publicLookup }),
      },
      (res) => {
        const answer = (text) => {
          done(resolve, { status: res.statusCode, headers: res.headers, text });
          req.destroy();
        };
        res.on('error', () => done(reject, new Error('The answer broke off')));
        if (!read) {
          res.resume();
          return answer('');
        }
        const parts = [];
        let size = 0;
        res.on('data', (part) => {
          size += part.length;
          if (size > read) {
            done(reject, new Error('The answer is too long'));
            return req.destroy();
          }
          parts.push(part);
        });
        res.on('end', () => answer(Buffer.concat(parts).toString('utf8')));
        res.on('aborted', () => done(reject, new Error('The answer broke off')));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(reject, new Error(`No answer within ${Math.round(within / 1000)} seconds`));
    }, within);
    req.on('socket', (socket) => {
      const look = () => {
        if (!testing() && privateAddress(socket.remoteAddress)) {
          req.destroy();
          done(reject, new Error('The address is not on the public internet'));
        }
      };
      // One kept open from the request before does not connect again.
      if (socket.connecting) socket.once('connect', look);
      else look();
    });
    req.on('error', (err) => done(reject, new Error(err.code === 'EPRIVATEADDRESS' ? 'The address is not on the public internet' : err.code || err.message)));
    req.end(body);
  });
}

/**
 * Something that was asked of a service and did not come about, in the words
 * the queue understands: later | wait (`seconds`, because it said so) |
 * refused (this one thing) | signed_out (it does not know us any more).
 * `reason` is for the page, and is one of our own words.
 */
export class Trouble extends Error {
  constructor(meaning, { seconds = 0, reason = '', said = '' } = {}) {
    super(said || meaning);
    Object.assign(this, { meaning, seconds, reason });
  }
}
