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
      return typeof reply === 'function' ? reply(fields, driver.client.sent) : reply;
    },
  };
  return driver;
};

/** The refusal a switch without the module gives. */
const NO_MODULE = {
  Response: 'Error',
  Message: 'Invalid/unknown command: PJSIPNotify. Use Action: ListCommands to show available commands.',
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
    // The switch has the action missing *and* cannot be made to load it. The
    // load attempt is answered the way a real switch answers, rather than
    // echoing the PJSIPNotify refusal at every action -- a fixture that
    // replies the same thing to everything tests the fixture.
    const d = withAmi((fields) =>
      fields.Action === 'PJSIPNotify'
        ? {
            Response: 'Error',
            Message: 'Invalid/unknown command: PJSIPNotify. Use Action: ListCommands to show available commands.',
          }
        : { Response: 'Error', Message: 'Module not found' });
    const res = await d.notifyEndpoint('acme-0001');

    assert.equal(res.success, false);
    // The name of the thing that is missing. Asterisk's own sentence -- which
    // names PJSIPNotify and sends somebody hunting for a typo in a portal --
    // contains neither the module nor what to do about it.
    assert.match(res.message, /res_pjsip_notify\.so/);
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

  test('the message promises a restart only where one can be promised', async () => {
    const { tellPhoneMessage } = await import('../src/lib/reboot-event.js');
    const sent = { success: true, message: 'NOTIFY sent' };

    const yealink = tellPhoneMessage({ label: 'Desk one', vendor: 'Yealink', restart: true, result: sent });
    assert.match(yealink, /restart/i);
    // Somebody pressing this should be told it drops the call in progress.
    assert.match(yealink, /call/i);

    const polycom = tellPhoneMessage({ label: 'Reception', vendor: 'Polycom', restart: true, result: sent });
    assert.match(polycom, /setting on the phone/i);
    assert.match(polycom, /Polycom/);

    // And the gentler button does not start claiming a restart.
    const reread = tellPhoneMessage({ label: 'Desk one', vendor: 'Yealink', restart: false, result: sent });
    assert.match(reread, /check for a new configuration/);
  });

  test('a note about the switch is added to the message rather than replacing it', async () => {
    // The phone was told -- which is what somebody pressed the button for --
    // and the switch separately needs a line in a file. Reporting only one of
    // those loses the half the reader has to act on.
    const { tellPhoneMessage } = await import('../src/lib/reboot-event.js');
    const out = tellPhoneMessage({
      label: 'Desk one',
      vendor: 'Yealink',
      restart: true,
      result: { success: true, message: 'NOTIFY sent', note: 'Add "load => res_pjsip_notify.so" to modules.conf.' },
    });
    assert.match(out, /restart/i, 'the note replaced what the phone was told');
    assert.match(out, /modules\.conf/, 'the note never reached the message');
  });

  test('a refusal is passed through as itself, not dressed up as a success', async () => {
    const { tellPhoneMessage } = await import('../src/lib/reboot-event.js');
    const out = tellPhoneMessage({
      label: 'Desk one',
      vendor: 'Yealink',
      restart: true,
      result: { success: false, message: 'Unable to find endpoint acme-0002' },
    });
    assert.match(out, /Unable to find endpoint/);
    assert.doesNotMatch(out, /will be gone for a minute/);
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

describe('a missing module the portal can load instead of describing', () => {
  /**
   * Reported from a live deployment, as a red toast full of instructions:
   *
   *   Keys saved, but This Asterisk cannot send a check-sync NOTIFY: the
   *   PJSIPNotify action is not available, which means res_pjsip_notify.so is
   *   not loaded. At the Asterisk CLI run "module load res_pjsip_notify.so"...
   *
   * A correct diagnosis, and it still leaves somebody to go and type that on a
   * machine they may not be sitting at. The command is one this portal already
   * has -- it issues `module reload` on the same connection every time it
   * syncs configuration -- so the fix is to run it rather than to recite it.
   */
  /**
   * The privilege this got wrong the first time.
   *
   * The manager.conf this platform ships grants `write = system,call,originate`
   * -- no `command`. So the first version of this, which ran the same
   * `module load` line the error message tells a human to type, was refused on
   * every standard install for a reason nothing reported: the button went on
   * saying the module was not available, which was true, while the portal's
   * attempt to fix it failed silently one layer down.
   *
   * ModuleLoad needs `system`, which *is* granted. Command needs `command`,
   * which is not. Order matters, and this is the assertion that keeps it.
   */
  test('ModuleLoad is tried first, because it needs the privilege the platform grants', async () => {
    const d = withAmi((fields, sent) => {
      if (fields.Action === 'ModuleLoad') return { Response: 'Success', Message: 'Module loaded and configured' };
      return sent.some((s) => s.Action === 'ModuleLoad')
        ? { Response: 'Success', Message: 'NOTIFY sent' }
        : NO_MODULE;
    });
    const res = await d.notifyEndpoint('acme-0001');

    assert.equal(res.success, true, 'the phone was not told after the module was loaded');
    assert.deepEqual(d.client.sent.map((s) => s.Action), ['PJSIPNotify', 'ModuleLoad', 'PJSIPNotify']);
    // The fields Asterisk actually reads. A LoadType of anything else, or a
    // module name without .so, is refused -- and refused is what this whole
    // path exists to stop being silent about.
    const load = d.client.sent.find((s) => s.Action === 'ModuleLoad');
    assert.equal(load.Module, 'res_pjsip_notify.so');
    assert.equal(load.LoadType, 'load');
    // Command is never reached when ModuleLoad works, so a switch that grants
    // only `system` is not also asked for a permission it does not have.
    assert.equal(d.client.sent.some((s) => s.Action === 'Command'), false);

    // A live load is gone at the next Asterisk restart, and this is the only
    // moment anybody is looking.
    assert.match(res.note, /modules\.conf/);
    assert.match(res.note, /load => res_pjsip_notify\.so/);
  });

  test('and Command is the fallback, for a switch that grants the other one', async () => {
    const d = withAmi((fields, sent) => {
      if (fields.Action === 'ModuleLoad') return { Response: 'Error', Message: 'Permission denied' };
      if (fields.Action === 'Command') return { Response: 'Success', Output: 'Loaded res_pjsip_notify.so' };
      return sent.some((s) => s.Action === 'Command')
        ? { Response: 'Success', Message: 'NOTIFY sent' }
        : NO_MODULE;
    });
    const res = await d.notifyEndpoint('acme-0001');
    assert.equal(res.success, true);
    assert.deepEqual(
      d.client.sent.map((s) => s.Action),
      ['PJSIPNotify', 'ModuleLoad', 'Command', 'PJSIPNotify'],
    );
    assert.match(res.note, /modules\.conf/);
  });

  test('when both are refused the message says what the switch actually said', async () => {
    // The whole of why the first version went unnoticed: "the module is not
    // available" is identical whether the load was refused for permission, the
    // module is not installed, or the code never ran. One of those is fixed by
    // a line in manager.conf and the other two are not.
    const d = withAmi((fields) => {
      if (fields.Action === 'ModuleLoad') return { Response: 'Error', Message: 'Permission denied' };
      if (fields.Action === 'Command') return { Response: 'Error', Message: 'Permission denied' };
      return NO_MODULE;
    });
    const res = await d.notifyEndpoint('acme-0001');

    assert.equal(res.success, false);
    assert.equal(res.note, undefined, 'claimed to have loaded a module it did not load');
    // The remedy for *this* refusal, which is a permission and not a package.
    assert.match(res.message, /"system" to the write= line/);
    assert.match(res.message, /manager reload/);
    // The switch's own words, so the diagnosis can be checked, naming both the
    // action and the permission it wanted.
    assert.match(res.message, /Permission denied/);
    assert.match(res.message, /ModuleLoad.*system/);
    assert.match(res.message, /Command.*command/);
    // And *not* the generic instructions, which tell the reader to run the
    // command that has just been tried on their behalf and refused. Advice
    // already proved not to work sends somebody to a terminal to watch the
    // same failure.
    assert.doesNotMatch(res.message, /At the Asterisk CLI run/);
    // Asked once each, and not retried: a switch that has just refused to load
    // the module has not grown the action in the meantime.
    assert.deepEqual(d.client.sent.map((s) => s.Action), ['PJSIPNotify', 'ModuleLoad', 'Command']);
  });

  test('a module that is not installed reads differently from one that is not loaded', async () => {
    // Different problems, different remedies: one is a package to install, the
    // other a permission to grant.
    const d = withAmi((fields) => {
      if (fields.Action === 'ModuleLoad') return { Response: 'Error', Message: 'Module not found' };
      if (fields.Action === 'Command') {
        return { Response: 'Success', Output: 'Unable to load module res_pjsip_notify.so' };
      }
      return NO_MODULE;
    });
    const res = await d.notifyEndpoint('acme-0001');
    assert.equal(res.success, false);
    assert.equal(res.note, undefined);
    assert.match(res.message, /Module not found/);
    assert.match(res.message, /Unable to load module/);
    // Not a permission to grant -- saying "add system to manager.conf" here
    // sends somebody to edit a file that is already correct.
    assert.doesNotMatch(res.message, /write= line/);
    // The config file leads, because it is the cause that survives exactly the
    // fix somebody would otherwise try. Both remedies are given, in that
    // order, because Asterisk words the two causes identically over AMI.
    assert.match(res.message, /pjsip_notify\.conf/);
    assert.match(res.message, /DECLINES TO LOAD/);
    assert.match(res.message, /menuselect/);
    assert.match(res.message, /ls \/usr\/lib\*\/asterisk\/modules/);
    assert.ok(
      res.message.indexOf('pjsip_notify.conf') < res.message.indexOf('menuselect'),
      'the rebuild is offered before the file that makes a rebuild pointless',
    );
    // A Command that answers Success and reports its failure in the output is
    // Asterisk's habit for a CLI verb that ran and did not work. Reading only
    // the Response there would have called this a successful load.
    assert.deepEqual(d.client.sent.map((s) => s.Action), ['PJSIPNotify', 'ModuleLoad', 'Command']);
  });

  test('the remedy is chosen from what the switch said, and not guessed', async () => {
    const { loadRemedy } = await import('../src/services/asterisk.js');
    // Three different jobs. Telling somebody to rebuild Asterisk when the real
    // fault is a line in manager.conf costs them an afternoon.
    assert.match(loadRemedy('Unable to load module res_pjsip_notify.so'), /menuselect/);
    assert.match(loadRemedy('Module not found'), /asterisk-modules/);
    assert.match(loadRemedy('Permission denied'), /manager\.conf/);
    assert.match(loadRemedy('AMI is not connected'), /asterisk-doctor/);

    /**
     * The cause that survives a rebuild.
     *
     * res_pjsip_notify.so reads pjsip_notify.conf when it loads and declines
     * to load at all if the file is absent -- see res/res_pjsip_notify.c,
     * where a failed aco_process_config returns AST_MODULE_LOAD_DECLINE, and
     * main/config_options.c, where a missing file is that failure.
     *
     * Reported from a live deployment, after being told to rebuild: the module
     * built and switched on in menuselect, Asterisk restarted, and the same
     * "action is not available" coming back -- because the module was never
     * the thing that was missing, and this platform ships no such file.
     *
     * Asterisk words both causes identically over AMI, so every wording that
     * means "installed but will not start" has to reach the file first.
     */
    for (const said of [
      'Unable to load module res_pjsip_notify.so',
      'Module res_pjsip_notify.so declined to load',
      'Module could not be loaded',
    ]) {
      const remedy = loadRemedy(said);
      assert.match(remedy, /pjsip_notify\.conf/, `no config-file remedy for: ${said}`);
      assert.ok(
        remedy.indexOf('pjsip_notify.conf') < remedy.indexOf('menuselect'),
        `the rebuild is offered before the file that makes a rebuild pointless, for: ${said}`,
      );
    }
    // And a refusal this project has not seen before gets no invented advice.
    // The switch's own words are still reported; a wrong instruction is not.
    assert.equal(loadRemedy('Everything is on fire'), '');
    assert.equal(loadRemedy(''), '');
  });

  test('an AMI that throws is a refusal to handle, not an exception to escape', async () => {
    // A dead socket rejects rather than answering. That must not take the
    // endpoint down with a 500 -- the button should report the instructions.
    const d = withAmi((fields) => {
      if (fields.Action !== 'PJSIPNotify') throw new Error('AMI is not connected');
      return NO_MODULE;
    });
    const res = await d.notifyEndpoint('acme-0001');
    assert.equal(res.success, false);
    assert.equal(res.note, undefined);
    assert.match(res.message, /res_pjsip_notify\.so/);
    assert.match(res.message, /AMI is not connected/);
  });

  test('every other failure is left alone', async () => {
    // A phone that is not registered has nothing to do with a module, and
    // loading one would be a change to the switch made for no reason.
    const d = withAmi({ Response: 'Error', Message: 'Unable to find endpoint acme-0002' });
    const res = await d.notifyEndpoint('acme-0002');
    assert.equal(res.success, false);
    assert.deepEqual(d.client.sent.map((s) => s.Action), ['PJSIPNotify']);
  });

  test('and a switch that already has it is not touched', async () => {
    const d = withAmi({ Response: 'Success', Message: 'NOTIFY sent' });
    const res = await d.notifyEndpoint('acme-0001');
    assert.equal(res.success, true);
    assert.equal(res.note, undefined);
    assert.deepEqual(d.client.sent.map((s) => s.Action), ['PJSIPNotify']);
  });
});

describe('the config file the module refuses to start without', () => {
  /**
   * `res_pjsip_notify.so` reads `pjsip_notify.conf` when it loads and declines
   * to load at all if the file is absent -- see res/res_pjsip_notify.c, where
   * a failed `aco_process_config` returns `AST_MODULE_LOAD_DECLINE`, and
   * main/config_options.c, where a missing file is that failure.
   *
   * This platform shipped no such file, so a switch built exactly as its own
   * deploy guide says had the module installed and declining, and reported the
   * action as unavailable -- which reads as a module that was never built.
   * Reported live after a rebuild changed nothing, because the module was
   * never the thing that was missing.
   *
   * The portal uses nothing in the file. It only has to exist and parse.
   */
  const CONF = path.join(import.meta.dirname, '..', '..', 'deploy', 'asterisk', 'pjsip_notify.conf');

  /** The file as Asterisk reads it: `;` starts a comment unless escaped. */
  const parse = (text) => {
    const out = {};
    let section = null;
    for (const raw of text.split('\n')) {
      let line = '';
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] === ';' && raw[i - 1] !== '\\') break;
        line += raw[i];
      }
      line = line.replace(/\\;/g, ';').trim();
      if (!line) continue;
      const sec = /^\[(.+)\]$/.exec(line);
      if (sec) {
        section = sec[1];
        out[section] = {};
        continue;
      }
      const kv = /^([^=]+)=>?(.*)$/.exec(line);
      if (kv && section) out[section][kv[1].trim()] = kv[2].trim();
    }
    return out;
  };

  test('it is shipped, because without it the module will not start', () => {
    assert.ok(fs.existsSync(CONF), 'deploy/asterisk/pjsip_notify.conf is missing');
  });

  test('and the reboot preset keeps its parameter through the comment parser', () => {
    // The backslash is load-bearing. A semicolon starts a comment in an
    // Asterisk config file, so an unescaped `Event=>check-sync;reboot=true` is
    // read as plain `check-sync` -- a preset that sends the gentler
    // instruction, works perfectly, and never restarts anything.
    const conf = parse(fs.readFileSync(CONF, 'utf8'));
    assert.equal(conf['check-sync']?.Event, 'check-sync');
    assert.equal(
      conf.reboot?.Event,
      'check-sync;reboot=true',
      'the reboot preset lost its parameter to an unescaped semicolon',
    );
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
