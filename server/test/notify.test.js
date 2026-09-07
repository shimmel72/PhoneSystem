import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Telling a phone to go and re-read its configuration.
 *
 * The nearest thing to pushing a config that exists, and it is still a fetch:
 * the NOTIFY carries no settings, it tells a registered handset that something
 * changed and the phone then requests its file from wherever it was already
 * told to look.
 *
 * What is tested here is the *failure*, because that is what went wrong on a
 * live switch. Asterisk answered:
 *
 *   Invalid/unknown command: PJSIPNotify. Use Action: ListCommands to show
 *   available commands.
 *
 * and the portal put that sentence on the screen beside a green tick. Two
 * faults in one press: the message sends somebody hunting for a typo when the
 * action is spelled correctly and simply does not exist on that switch, and
 * reporting a refusal as a success is the one thing these screens exist not to
 * do.
 *
 * `res_pjsip_notify.so` is the only module this platform needs for exactly one
 * feature and nothing else, so a switch can be entirely healthy -- registering
 * phones, carrying calls, answering every other AMI action here -- and still
 * not have it loaded, with nothing anywhere complaining.
 */

let AmiDriver;
let notifyFailure;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.SECRET_KEY = 'k'.repeat(48);
  const dbmod = await import('../src/db/index.js');
  dbmod.migrate();
  ({ AmiDriver, notifyFailure } = await import('../src/services/asterisk.js'));
});

/** An AMI that answers whatever the test wants, and records what it was asked. */
const withAmi = (reply) => {
  const driver = new AmiDriver({});
  driver.client = {
    sent: [],
    async action(fields) {
      driver.client.sent.push(fields);
      return reply;
    },
  };
  return driver;
};

describe('what goes on the wire', () => {
  test('the endpoint is named and the event is check-sync', async () => {
    // check-sync is what Yealink, Polycom, Grandstream, Snom and Fanvil all
    // implement, under various names for the setting that enables it.
    const d = withAmi({ Response: 'Success', Message: 'NOTIFY sent' });
    await d.notifyEndpoint('acme-0001');
    assert.deepEqual(d.client.sent, [
      { Action: 'PJSIPNotify', Endpoint: 'acme-0001', Variable: 'Event=check-sync' },
    ]);
  });
});

describe('when the switch refuses', () => {
  test('a missing module is named, not passed through as a typo', async () => {
    const d = withAmi({
      Response: 'Error',
      Message: 'Invalid/unknown command: PJSIPNotify. Use Action: ListCommands to show available commands.',
    });
    const res = await d.notifyEndpoint('acme-0001');

    assert.equal(res.success, false);
    // The name of the thing to load, and the command that loads it. Asterisk's
    // own sentence contains neither.
    assert.match(res.message, /res_pjsip_notify\.so/);
    assert.match(res.message, /module load res_pjsip_notify\.so/);
    assert.match(res.message, /modules\.conf/);
    // And that this breaks one button rather than provisioning, so nobody
    // goes looking for a bigger problem than they have.
    assert.match(res.message, /phones still fetch/i);
  });

  test('an endpoint the switch does not know is a different answer', async () => {
    // The commonest ordinary failure, and not a broken switch at all: a phone
    // has to be registered to be told anything, and one that has never
    // provisioned is not.
    const d = withAmi({ Response: 'Error', Message: 'Unable to find endpoint acme-0002' });
    const res = await d.notifyEndpoint('acme-0002');
    assert.equal(res.success, false);
    assert.match(res.message, /registered to be told/);
    assert.doesNotMatch(res.message, /res_pjsip_notify/);
  });

  test('a refusal with nothing to say still says something', async () => {
    const d = withAmi({ Response: 'Error' });
    const res = await d.notifyEndpoint('acme-0001');
    assert.equal(res.success, false);
    assert.match(res.message, /without saying why/);
  });

  test('a success is reported as itself and not rewritten', async () => {
    const d = withAmi({ Response: 'Success', Message: 'NOTIFY sent to acme-0001' });
    const res = await d.notifyEndpoint('acme-0001');
    assert.equal(res.success, true);
    assert.equal(res.message, 'NOTIFY sent to acme-0001');
  });
});

describe('telling a phone to restart, rather than just to re-read', () => {
  /**
   * A NOTIFY carries no configuration -- it tells a handset something changed
   * and the phone then fetches. So "restart the phone" is two things in order,
   * and only the first is decided here.
   *
   * Plain `check-sync` leaves whether the phone restarts to a *setting on the
   * phone*. Yealink's defaults to restart; Polycom's and Grandstream's default
   * to re-read in place. That difference is invisible from this end -- all of
   * them answer the NOTIFY identically whatever they then do -- so a button
   * that sends plain check-sync and calls itself Restart is wrong about most
   * of a mixed fleet and cannot be caught being wrong.
   */
  let rebootEvent;
  let rebootIsCertain;

  before(async () => {
    ({ rebootEvent, rebootIsCertain } = await import('../src/lib/reboot-event.js'));
  });

  test('the makes that document the parameter are sent it', () => {
    // Yealink, Fanvil and Snom all document reboot=true as "restart regardless
    // of that setting", which is the only thing that makes the button honest
    // on a phone whose default has been changed.
    for (const vendor of ['Yealink', 'Fanvil', 'Snom', 'yealink', ' FANVIL ']) {
      assert.equal(rebootEvent(vendor), 'check-sync;reboot=true', `${vendor} was not sent the parameter`);
      assert.equal(rebootIsCertain(vendor), true);
    }
  });

  test('the makes that do not are sent plain check-sync rather than a guess', () => {
    // A phone reaching an Event header it does not understand does not report
    // an error: it answers 200 and does nothing, which from here is identical
    // to success. So an invented parameter would turn a button that half works
    // into one that appears to work and never does.
    for (const vendor of ['Polycom', 'Grandstream', 'Cisco', '', null, undefined]) {
      assert.equal(rebootEvent(vendor), 'check-sync', `${vendor} was sent an invented parameter`);
      assert.equal(rebootIsCertain(vendor), false);
    }
  });

  test('and the event goes on the wire as one Variable', async () => {
    // The parameter belongs inside the Event header value, not beside it: a
    // second Variable would be a header of its own and the phone would see a
    // bare check-sync.
    const d = withAmi({ Response: 'Success', Message: 'NOTIFY sent' });
    await d.notifyEndpoint('acme-0001', rebootEvent('Yealink'));
    assert.deepEqual(d.client.sent, [
      { Action: 'PJSIPNotify', Endpoint: 'acme-0001', Variable: 'Event=check-sync;reboot=true' },
    ]);
  });
});

describe('the translation on its own', () => {
  test('both spellings Asterisk uses for an action it does not have', () => {
    for (const said of [
      'Invalid/unknown command: PJSIPNotify. Use Action: ListCommands to show available commands.',
      'Unknown Action: PJSIPNotify',
    ]) {
      assert.match(notifyFailure(said), /res_pjsip_notify\.so/);
    }
  });

  test('anything else is carried through rather than swallowed', () => {
    // A refusal this project has not seen before is still Asterisk's own
    // words, which is more use than a sentence invented here.
    assert.match(notifyFailure('Permission denied'), /Permission denied/);
  });
});
