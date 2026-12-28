import http from 'node:http';
import https from 'node:https';
import { privateAddress, publicLookup } from '../../lib/public-address.js';

/** Off a production server only, so the tests' receiver on this machine can be reached. */
export const testing = () => Boolean(process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS) && process.env.NODE_ENV !== 'production';

const DEADLINE_MS = 10_000;

/**
 * One POST. Resolves to { status, headers, text } or rejects with a short reason.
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
export function post(url, body, headers = {}, { read = 0 } = {}) {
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
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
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
      done(reject, new Error('No answer within 10 seconds'));
    }, DEADLINE_MS);
    req.on('socket', (socket) => {
      socket.once('connect', () => {
        if (!testing() && privateAddress(socket.remoteAddress)) {
          req.destroy();
          done(reject, new Error('The address is not on the public internet'));
        }
      });
    });
    req.on('error', (err) => done(reject, new Error(err.code === 'EPRIVATEADDRESS' ? 'The address is not on the public internet' : err.code || err.message)));
    req.end(body);
  });
}
