import { db } from '../db/index.js';
import { sipPort } from './sip.js';

/**
 * A phone on its way from a plain connection to an encrypted one: what its
 * settings file says and what the switch takes from it, at each step.
 *
 * A phone that cannot make the encrypted connection is silent, 911 included,
 * and there are ordinary reasons for it: a shop's firewall that blocks port
 * 5061, a certificate the phone's firmware does not know. Two things keep it
 * from ever being silent, and both have to be there before it is told:
 *
 *   the switch takes calls from it either way, over the old connection or the
 *   new one, encrypted or not. As the endpoint stands, a phone on TLS insisting
 *   on encryption is refused every call by a UDP endpoint, and a phone still on
 *   UDP is refused every call by a TLS one: 488, and that is 911 too;
 *
 *   its file keeps the old connection as a second server, which the phone goes
 *   to by itself when the first does not answer. Yealink documents this as
 *   "fallback" with a connection of its own for each server. The other makes
 *   either have no such setting or do not say which connection it would use,
 *   which is why their phones are moved by hand or not at all.
 *
 * Both stay for good on a phone that has been moved. A phone given the
 * encrypted connection and nothing else is silent the day that connection is
 * closed to it: a new firewall, a phone carried to another office. The portal
 * cannot rule that out by looking first, because a phone that was switched off
 * reads its file before it signs in anywhere.
 *
 * Read by the two things that write files, services/asterisk.js and
 * services/provisioning.js. A phone with no row here gets what it always got,
 * to the letter. Who is moved and when is in services/transport-move.js.
 */

/** From the moment it is told, and for as long as it is on the new connection. */
const HAS_BOTH = ['sent', 'checking', 'moved'];

const ROW = 'SELECT * FROM transport_moves';

/**
 * The phones the switch takes calls from either way, by device id, each with
 * the transport they are reached on: the one they were last seen on. Not a
 * handset that has since been put in one's place.
 */
export function openEndpoints(tenantId) {
  let rows;
  try {
    rows = db
      .prepare(
        `SELECT m.* FROM transport_moves m JOIN devices d ON d.id = m.device_id
          WHERE m.tenant_id = ? AND m.open = 1 AND d.mac_address = m.mac_address`,
      )
      .all(tenantId);
  } catch (err) {
    // The switch's files can be written by a new version in the minute before
    // the portal has started and made the table. Nobody is being moved then.
    if (!/no such table/.test(err.message)) throw err;
    rows = [];
  }
  return new Map(rows.map((r) => [r.device_id, { transport: r.on_tls ? 'transport-tls' : r.from_transport }]));
}

export const moveOf = (deviceId) => db.prepare(`${ROW} WHERE device_id = ?`).get(Number(deviceId)) ?? null;

/**
 * A phone swapped for another is not the one that was moved. One that was only
 * given another template is: it has both connections in it, and may be on either.
 */
export const sameHandset = (row, device) => Boolean(row) && row.mac_address === device.mac_address;

/**
 * The connection the file with one in it is for: the phone's old one, also
 * while the phone is still counted as being on the new one. That is so for the
 * moment between a template losing its room for two and the phone being put
 * back for it.
 */
export function oneConnection(device) {
  const row = moveOf(device.id);
  return row && HAS_BOTH.includes(row.status) ? row.from_transport : device.transport;
}

/**
 * Which file a phone gets: 'both' connections, or the 'one' the device is on
 * with the second server put back to match it, or null for the ordinary file.
 *
 * 'one' is for a phone that has been put back. It stays for good, because a
 * Yealink keeps a setting its file no longer mentions, so leaving the second
 * server out would leave the encrypted one in the phone's reach.
 */
function stageOf(row) {
  if (!row) return null;
  if (HAS_BOTH.includes(row.status)) return 'both';
  return row.fetched_at ? 'one' : null;
}

/** What makes a phone be left alone for now. Set by services/transport-move.js, which can ask the switch. */
let leaveAlone = () => false;
export const askBeforeChanging = (fn) => { leaveAlone = fn; };

/**
 * The stage for a file being built now. While the phone is on a call, or 911
 * was just called from the account, it is given what it was given last: new
 * settings can make a phone restart, and that is not the moment for it. Either
 * file works at every stage, because the switch takes the phone both ways until
 * it has been seen to have the right one.
 */
export function stageFor(device) {
  const row = moveOf(device.id);
  if (!row || !sameHandset(row, device)) return null;
  const stage = stageOf(row);
  const last = row.fetched_stage || null;
  return stage !== last && leaveAlone(device) ? last : stage;
}

/** Written down as the file goes out: that this phone has read it, and which one. */
export function noteFetched(deviceId, stage) {
  if (!stage) return;
  db.prepare("UPDATE transport_moves SET fetched_at = datetime('now'), fetched_stage = ? WHERE device_id = ?").run(stage, Number(deviceId));
}

/** How often a phone in the middle of this reads its file. The rest of the time it is the usual day. */
export const REREAD_MINUTES = 15;

const line = (name) => new RegExp(`^${name.replaceAll('.', '\\.')}\\s*=\\s*(.*?)\\s*$`, 'gm');
/** What a file says for a name that is in it exactly once, or null. */
const said = (body, name) => {
  const all = [...body.matchAll(line(name))];
  return all.length === 1 ? all[0][1] : null;
};

const SERVER = 'account.1.sip_server';
const EXPIRES = `${SERVER}.1.expires`;
const REPEAT = 'static.auto_provision.repeat.minutes';

/**
 * A Yealink's file with a second server in it, or null when the file is not one
 * this can be done to: a template of somebody's own that has a second server
 * already, sends calls through another address, has a second line, or does not
 * say what these lines are changed from.
 */
export function withStandby(body, { stage, from, server }) {
  const text = String(body);
  const uncommented = text.replace(/^\s*#.*$/gm, '');
  if (/^account\.(?:1\.(?:sip_server\.2\.|fallback\.|outbound_)|(?:[2-9]|1\d)\.enable\s*=\s*1)/m.test(uncommented)) return null;
  if ([`${SERVER}.1.address`, `${SERVER}.1.port`, `${SERVER}.1.transport_type`, EXPIRES, 'account.1.srtp_encryption', REPEAT].some((n) => said(uncommented, n) === null)) return null;
  if (said(uncommented, `${SERVER}.1.address`) !== server || said(uncommented, 'static.auto_provision.repeat.enable') !== '1') return null;

  const both = stage === 'both';
  let out = text;
  if (both) {
    // The phone turns to its second server when the first does not answer and
    // the time its sign-in was good for is up, so that time is short here.
    out = out.replace(line(EXPIRES), `${EXPIRES} = 120`).replace(line(REPEAT), `${REPEAT} = ${REREAD_MINUTES}`);
  }
  const second = both
    ? { port: sipPort(from), type: from === 'transport-tcp' ? 1 : 0, expires: 120 }
    : { port: said(uncommented, `${SERVER}.1.port`), type: said(uncommented, `${SERVER}.1.transport_type`), expires: said(uncommented, EXPIRES) };
  return `${out.replace(/\n*$/, '\n')}
## ---- the second server --------------------------------------------------
##
${both
    ? `## This phone has been given an encrypted connection. The second server is
## the connection it had: it goes there by itself if the new one does not work,
## and the portal then puts it back.`
    : `## The same as the first. It was another connection while this phone was being
## moved, and a phone keeps a setting its file no longer mentions.`}
##
## 1 is "successive": signed in to one of them at a time. Signed in to both, the
## switch would drop each for the other.
account.1.fallback.redundancy_type = 1
account.1.fallback.timeout = 120
${SERVER}.2.address = ${server}
${SERVER}.2.port = ${second.port}
${SERVER}.2.transport_type = ${second.type}
${SERVER}.2.expires = ${second.expires}
`;
}
