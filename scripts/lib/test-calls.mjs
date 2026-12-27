import fs from 'node:fs';
import path from 'node:path';
import { LOOPBACK } from '../../server/src/lib/own-addresses.js';
import { probeCall } from '../../server/src/services/probe-call.js';

/**
 * The watchdog's test calls (scripts/lib/watchdog.mjs).
 *
 * What to call, and with which password, is read from the files the switch
 * itself was given (server/src/services/test-calls.js writes them), not from
 * the database, which the watchdog does not open. Which of the switch's ports
 * to call is asked of the switch.
 *
 * A check here can only say that something is wrong once the same call has
 * worked on this server. Until it has, "it does not get through" says as much
 * about how this server is set up as about the service, and somebody would be
 * woken by the update that brought it.
 *
 * The one outside is stopped by a failure, until a person asks for it again.
 * It is known for a test when it comes back by its caller ID, and a carrier
 * that changes that delivers it to the business whose number it is: a test
 * that went on trying would ring somebody's customer several times a day,
 * with nobody there. So the first one after the number was picked has to come
 * back, and so does any that was answered; only one that nobody answered, on a
 * server where it has worked, is tried a second time.
 */

const MINUTE = 60_000;
const INSIDE = 'portal-probe';
/** A little under a quarter of an hour, so that every third five-minute run makes one. */
const EVERY_MS = 14 * MINUTE;
const OUTSIDE_CAP = 4;
const NAMES = { 'test-call': 'A test call on the switch', 'outside-call': 'A test call out and back' };

const ok = (id, detail) => ({ id, name: NAMES[id], level: 'ok', detail });
const skip = (id, detail) => ({ id, name: NAMES[id], level: 'skip', detail });
const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/** What the switch's files say about the test calls, or null when they say nothing. */
export function plannedCalls(etc) {
  const dialplan = read(path.join(etc, 'extensions.d', 'portal-probe.conf'));
  const pjsip = read(path.join(etc, 'pjsip.d', 'portal-probe.conf'));
  const auth = pjsip.split(/^(?=\[)/m).find((s) => s.startsWith(`[${INSIDE}]`) && /^type=auth$/m.test(s));
  const password = /^password=([0-9a-f]+)$/m.exec(auth ?? '')?.[1];
  if (!password) return null;
  const outside = /^; outside: ([1-9]) a day to (\+1\d{10})$/m.exec(dialplan);
  const asked = /^; outside asked: (\d+)$/m.exec(dialplan)?.[1] ?? '';
  return {
    password,
    inside: /^; inside: on$/m.test(dialplan),
    outside: outside ? { perDay: Number(outside[1]), number: outside[2], asked } : null,
  };
}

/** Where the switch can be called from this machine, from `pjsip show transports`. UDP before TCP before TLS. */
export function switchDoors(text, registrar = '') {
  const doors = [];
  for (const [, protocol, bind] of String(text ?? '').matchAll(/^\s*Transport:\s+\S+\s+(udp|tcp|tls)\s+\d+\s+\d+\s+(\S+)\s*$/gim)) {
    const at = bind.lastIndexOf(':');
    const port = Number(bind.slice(at + 1));
    const host = bind.slice(0, at).replace(/^\[|\]$/g, '');
    if (!port) continue;
    const transport = protocol.toLowerCase();
    // A certificate is good for a name, so that has to be known.
    if (transport === 'tls' && !registrar) continue;
    doors.push({ transport, port, host: host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host });
  }
  const order = ['udp', 'tcp', 'tls'];
  return doors.sort((a, b) => order.indexOf(a.transport) - order.indexOf(b.transport) || Number(LOOPBACK.test(b.host)) - Number(LOOPBACK.test(a.host)));
}

const day = (now) => now.toISOString().slice(0, 10);
const past = (stamp, now) => (Number.isNaN(Date.parse(stamp ?? '')) ? Infinity : now.getTime() - Date.parse(stamp));
const seconds = (ms) => `${(ms / 1000).toFixed(1)} seconds`;

/**
 * The checks. Returns { results, memory }.
 *
 * `busy` is why nothing should go out by the carrier now -- something else is
 * wrong already, or this run has been long -- and `looking` is a look by hand,
 * which makes the call inside and leaves the one that costs money to the timer.
 * `when` writes a time for a person.
 */
export async function checkTestCalls({ run, asterisk = 'ok', etc, registrar = '', memory = {}, now = new Date(), busy = '', looking = false, when = String, place = probeCall }) {
  const plan = plannedCalls(etc);
  const was = memory && typeof memory === 'object' ? memory : {};
  const next = { inside: { ...was.inside }, outside: { ...was.outside } };
  // Switched off on the Security page, or the switch has not been given them
  // yet. Nothing to say about either.
  if (!plan) return { results: [], memory: next };
  if (asterisk !== 'ok') return { results: [skip('test-call', 'not made: Asterisk is not answering or could not be asked, which is reported above')], memory: next };

  const results = [];
  let door = null;
  const call = async (number, more) => {
    if (!/^\s*Endpoint:\s+portal-probe\b/m.test(run('asterisk', ['-rx', `pjsip show endpoint ${INSIDE}`]).stdout)) {
      return { unmade: true, why: 'the switch has not read the test calls’ file yet' };
    }
    door ??= switchDoors(run('asterisk', ['-rx', 'pjsip show transports']).stdout, registrar)[0];
    if (!door) return { unmade: true, why: 'the switch is not listening on a port this can call' };
    // Its sound comes from the same machine, whatever address it gives
    // phones outside.
    return place({ user: INSIDE, password: plan.password, to: { ...door, media: door.host }, server: door.transport === 'tls' ? registrar : door.host, number, ...more });
  };

  if (plan.inside) {
    const mine = next.inside;
    if (looking || mine.failing || past(mine.at, now) >= EVERY_MS) {
      const made = await call('1', { ringMs: 6000, hearMs: 5000 });
      Object.assign(mine, { at: now.toISOString(), failing: made.ok ? '' : made.why, tookMs: made.tookMs });
      if (made.ok) mine.okAt = now.toISOString();
    }
    if (!mine.failing) results.push(ok('test-call', `the last one, ${mine.at === now.toISOString() ? 'just now' : `at ${when(mine.at)}`}, was answered and its own sound came back, in ${seconds(mine.tookMs ?? 0)}`));
    else if (!mine.okAt) results.push(skip('test-call', `it has not worked on this server yet, so nobody is told: ${mine.failing}`));
    else {
      results.push({
        id: 'test-call', name: NAMES['test-call'], level: 'fail', title: 'A test call on the switch does not work',
        detail: `a phone on this machine called the switch’s echo, and ${mine.failing}. It last worked at ${when(mine.okAt)}`,
        impact: 'Calls may not connect, or may connect with no sound, between your own phones as well as outside.',
        fix: `sudo node ${path.join(import.meta.dirname, '..', 'asterisk-doctor.mjs')}`,
      });
    }
  }

  if (plan.outside) {
    const mine = next.outside;
    if (mine.number !== plan.outside.number) next.outside = { number: plan.outside.number, day: mine.day, made: mine.made };
    const its = next.outside;
    // Picked, saved or asked for again on the Security page: once more from the start.
    if ((its.asked ?? '') !== plan.outside.asked) Object.assign(its, { asked: plan.outside.asked, at: undefined, failing: '', twice: false, answered: false });
    if (its.day !== day(now)) Object.assign(its, { day: day(now), made: 0 });
    const stopped = () => Boolean(its.failing && (its.twice || its.answered || !its.okAt));
    const again = its.failing && !stopped();
    const due = again || (!its.failing && past(its.at, now) >= (24 * 60 * MINUTE) / plan.outside.perDay - MINUTE);
    let waiting = '';
    if (due && its.made < OUTSIDE_CAP) {
      const inUse = run('asterisk', ['-rx', 'core show channels concise']).stdout;
      if (looking) waiting = 'due, and left to the timer: a look by hand does not make a call that costs money';
      else if (busy) waiting = `due, and put off: ${busy}`;
      else if (/![+1]*(?:911|933|988|711)!|emergency|e911/i.test(inUse)) waiting = 'due, and put off: an emergency call is in progress';
      else {
        const made = await call('2', { ringMs: 22_000, hearMs: 5000 });
        if (made.unmade) waiting = `not made: ${made.why}`;
        else Object.assign(its, { at: now.toISOString(), made: its.made + 1, twice: !made.ok && Boolean(again), answered: !made.ok && Boolean(made.answered), failing: made.ok ? '' : made.why, tookMs: made.tookMs });
        if (made.ok) its.okAt = now.toISOString();
      }
    }
    const to = `to ${plan.outside.number}`;
    // Whoever's number it is may have been rung, and only the operator can ask.
    const rung = `It may have rung the phones of the business whose number it is: a carrier that changes the caller ID delivers it there. No more are made until you press Try again on the Security page, under Test calls`;
    if (waiting) results.push(skip('outside-call', waiting));
    else if (!its.failing) results.push(its.at ? ok('outside-call', `the last one, ${to} at ${when(its.at)}, went out by the carrier, came back in, and its own sound was heard, in ${seconds(its.tookMs ?? 0)}`) : skip('outside-call', `${to}: today’s ${OUTSIDE_CAP} have been made already`));
    else if (!stopped()) results.push(skip('outside-call', `${to}: ${its.failing}. It is tried once more before anybody is told`));
    else if (!its.okAt) {
      results.push({
        id: 'outside-call', name: NAMES['outside-call'], level: 'warn', stopped: true, title: 'The test call out and back did not come back, and has been stopped',
        detail: `the first one ${to} did not work: ${its.failing}. ${rung}`,
        impact: 'None, unless somebody was rung by it. The test cannot be used until it comes back.',
        fix: `ring ${plan.outside.number} from a mobile phone, and ask your carrier whether it passes on the caller ID of a call from your own number`,
      });
    } else {
      results.push({
        id: 'outside-call', name: NAMES['outside-call'], level: 'fail', stopped: true, title: 'A call out by the carrier and back does not work',
        detail: `${its.twice ? 'two calls in a row' : 'a call'} ${to} did not work: ${its.failing}. It last worked at ${when(its.okAt)}. ${rung}`,
        impact: 'Calls to outside numbers may fail, calls from outside may not arrive, or either may have no sound. Calls between your own extensions are not affected by this.',
        fix: `sudo asterisk -rx "pjsip show registrations"   (then ring ${plan.outside.number} from a mobile phone, and ring out from a desk phone)`,
      });
    }
  }
  return { results, memory: next };
}
