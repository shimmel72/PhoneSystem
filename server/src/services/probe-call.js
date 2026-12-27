import { SipPhone } from './sip-phone.js';

/**
 * One test call: connect, ring, and hear our own sound come back.
 *
 * "Asterisk is running" and "the phones are registered" were both true on days
 * when calls had no sound. So this is a phone that makes a call: it plays two
 * notes and listens for the second of them, which nothing but an echo of what
 * it sent would send it. Sound of any other kind is not a pass. A menu that
 * answered, or the carrier's "your call cannot be completed", is sound too.
 *
 * Used by the watchdog, and by scripts/outside-probe.mjs on another machine.
 * Nothing here opens the database or needs a package installed.
 */

// Half a second of the note, in 20 ms packets.
const ENOUGH = 25;

/**
 * @param to      { host, port, transport, media }: where the switch is reached, and where its sound is when not where it says
 * @param server  the name the phone gives as its server, and the one a certificate has to be good for
 * @param ringMs  how long it may take to be answered
 * @param hearMs  how long it may take after that for the sound to come back
 * @returns { ok, why, tookMs, answered }: `why` is a sentence without a full stop
 */
export async function probeCall({ user, password, to, server = to.host, number = '1', ringMs = 8000, hearMs = 5000, ca = null }) {
  const began = Date.now();
  const said = [];
  const phone = new SipPhone({
    account: { user, auth_user: user, password, display_name: 'Test call', server, port: to.port, transport: to.transport, srtp: 'off', codecs: ['ulaw', 'alaw'], expires: 60 },
    target: { host: to.host, port: to.port, media: to.media ?? null },
    agent: 'Skyway test call',
    register: false,
    ca,
  });
  phone.on('log', (l) => { if (l.result === 'problem' || l.result === 'warning') said.push(l); });
  const call = () => phone.snapshot().calls[0];
  const done = (ok, why) => ({ ok, why, tookMs: Date.now() - began, answered: call()?.state === 'answered' });
  let hangUp = null;
  try {
    if (!(await phone.start())) return done(false, said[0]?.text.replace(/\.$/, '') ?? 'it could not connect to the switch');
    hangUp = setTimeout(() => {
      const c = call();
      if (c && c.state !== 'ended') phone.hangup(c.id).catch(() => {});
    }, ringMs);
    // Given up on by itself as well: a switch that takes the call and then
    // says nothing, not even to the hanging up, must not hold the watchdog.
    await Promise.race([phone.dial(number), new Promise((resolve) => setTimeout(resolve, ringMs + 3000).unref())]);
    clearTimeout(hangUp);
    if (call()?.state !== 'answered') {
      const refused = said.at(-1);
      return done(false, refused ? `the call was not answered (${refused.sip ?? refused.text.replace(/\.$/, '')})` : `the call was not answered in ${Math.round(ringMs / 1000)} seconds`);
    }
    const until = Date.now() + hearMs;
    while (Date.now() < until && call().state === 'answered' && call().own_tone < ENOUGH) await new Promise((r) => setTimeout(r, 40));
    const c = call();
    if (c.own_tone >= ENOUGH) return done(true, 'the call was answered and its sound came back');
    return done(false, {
      nothing: 'the call was answered, and no sound came back',
      silence: 'the call was answered, and what came back was silence',
      sound: 'the call was answered, and the sound that came back was not the sound it sent',
    }[c.heard] ?? 'the call was answered, and the sound that came back could not be read');
  } catch (err) {
    return done(false, err.message.replace(/\.$/, ''));
  } finally {
    clearTimeout(hangUp);
    await Promise.race([phone.stop(), new Promise((resolve) => setTimeout(resolve, 3000))]).catch(() => {});
  }
}
