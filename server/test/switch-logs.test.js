import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  asteriskJails, currentlyBanned, failedBans, failedBansSinceStart, repeatJail, rotationCovers, size, unbannableSettings,
} from '../../scripts/lib/switch-logs.mjs';

/**
 * A ban that never reaches the firewall, and a log that nothing trims.
 *
 * Both were live on a server at once. The jail this repo shipped asked for
 * two protocols in one firewall rule; the firewall refused every such rule
 * and fail2ban counted the bans anyway, so 83 million registration guesses
 * were answered and logged. Nothing rotated the logs, they reached 48 GB,
 * the disk filled, and the portal and every phone went down together.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
/** A config file with its comments taken out: what the program reads. */
const settings = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

// fail2ban's log from that server, with the addresses changed.
const REFUSED = `2026-12-01 11:56:31,298 fail2ban.utils          [1545]: ERROR   7fe219596bc0 -- exec: ports="5060,5061"; for p in $(echo $ports | tr ":, " "- "); do firewall-cmd --add-rich-rule="rule family='ipv4' source address='192.0.2.42' port port='$p' protocol='udp,tcp' reject type='icmp-port-unreachable'"; done
2026-12-01 11:56:31,299 fail2ban.utils          [1545]: ERROR   7fe219596bc0 -- stderr: 'Error: INVALID_PROTOCOL: udp,tcp'
2026-12-01 11:56:31,299 fail2ban.utils          [1545]: ERROR   7fe219596bc0 -- stderr: 'Error: INVALID_PROTOCOL: udp,tcp'
2026-12-01 11:56:31,299 fail2ban.utils          [1545]: ERROR   7fe219596bc0 -- returned 103
2026-12-01 11:56:31,299 fail2ban.actions        [1545]: ERROR   Failed to execute ban jail 'phonesystem-asterisk' action 'firewallcmd-rich-rules' info 'ActionInfo({'ip': '192.0.2.42', 'family': 'inet4'})': Error banning 192.0.2.42
2026-12-01 11:56:40,101 fail2ban.actions        [1545]: WARNING [phonesystem-asterisk] 192.0.2.7 already banned
2026-12-01 11:57:02,640 fail2ban.utils          [1545]: ERROR   7fe219596bc0 -- stderr: 'Error: INVALID_PROTOCOL: udp,tcp'
2026-12-01 11:57:02,641 fail2ban.actions        [1545]: ERROR   Failed to execute ban jail 'phonesystem-asterisk' action 'firewallcmd-rich-rules' info 'ActionInfo({'ip': '192.0.2.43', 'family': 'inet4'})': Error banning 192.0.2.43
`;

describe('a ban the firewall refused', () => {
  test('is read from fail2ban\'s log, with the firewall\'s own reason', () => {
    assert.deepEqual(failedBans(REFUSED), [
      { jail: 'phonesystem-asterisk', action: 'firewallcmd-rich-rules', reason: 'INVALID_PROTOCOL: udp,tcp', count: 2, last: '2026-12-01 11:57:02' },
    ]);
  });

  test('a log with warnings and bans that worked has none', () => {
    const fine = `2026-12-01 12:10:00,000 fail2ban.actions        [2001]: NOTICE  [phonesystem-asterisk] Ban 192.0.2.9
2026-12-01 12:10:01,000 fail2ban.actions        [2001]: WARNING [phonesystem-asterisk] 192.0.2.9 already banned
2026-12-01 12:10:02,000 fail2ban.filter         [2001]: ERROR   Failed to open /var/log/other.log
`;
    assert.deepEqual(failedBans(fine), []);
    assert.deepEqual(failedBans(''), []);
    assert.deepEqual(failedBans(undefined), []);
  });

  test('each jail and action is counted on its own', () => {
    const two = `${REFUSED}2026-12-01 12:00:00,000 fail2ban.utils [1]: ERROR 7f -- stderr: 'iptables: No chain/target/match by that name.'
2026-12-01 12:00:00,001 fail2ban.actions [1]: ERROR   Failed to execute ban jail 'sshd' action 'iptables-multiport' info 'x': Error banning 192.0.2.50
`;
    const found = failedBans(two);
    assert.equal(found.length, 2);
    assert.equal(found[1].jail, 'sshd');
    assert.equal(found[1].reason, 'iptables: No chain/target/match by that name.');
  });

  test('what failed before the last restart is not what is failing now', () => {
    // The fix is a setting and a restart; the old errors stay in the log.
    const after = `${REFUSED}2026-12-01 12:20:00,000 fail2ban.server         [2001]: INFO    Starting Fail2ban v1.0.2
2026-12-01 12:20:05,000 fail2ban.actions        [2001]: NOTICE  [phonesystem-asterisk] Restore Ban 192.0.2.42
`;
    assert.equal(failedBans(after).length, 1);
    assert.deepEqual(failedBansSinceStart(after), []);
    // And with no restart in what was read, all of it counts.
    assert.equal(failedBansSinceStart(REFUSED)[0].count, 2);
  });
});

describe('which jail is asked', () => {
  // A server had fail2ban's own `asterisk` jail on beside this repository's.
  // The stock one reads the journal and bans nobody; it came first in the
  // list, was the one asked, and the report said "nobody is banned right
  // now" about a server with 144 bans in the other.
  const status = (list) => `Status\n|- Number of jail:\t4\n\`- Jail list:\t${list}\n`;

  test('this repository\'s jail, when it is there, before any other', () => {
    assert.deepEqual(asteriskJails(status('asterisk, phonesystem-asterisk, recidive, sshd')), ['phonesystem-asterisk', 'asterisk']);
    assert.deepEqual(asteriskJails(status('phonesystem-asterisk, asterisk-tcp, sshd')), ['phonesystem-asterisk', 'asterisk-tcp']);
  });

  test('whatever Asterisk jail there is, when ours is not', () => {
    assert.deepEqual(asteriskJails(status('asterisk, sshd')), ['asterisk']);
    assert.deepEqual(asteriskJails(status('sshd, recidive')), []);
    assert.deepEqual(asteriskJails(''), []);
    assert.deepEqual(asteriskJails(undefined), []);
  });

  test('the doctor asks through it, in every place it picks a jail', () => {
    const doctor = read('scripts', 'asterisk-doctor.mjs');
    assert.doesNotMatch(doctor, /match\(\/\[\\w\.-\]\*asterisk/);
    assert.ok(doctor.split('asteriskJails(').length - 1 >= 3);
  });
});

describe('settings under which no ban can be made', () => {
  test('two protocols in one rule, with an action that writes one rule', () => {
    assert.deepEqual(unbannableSettings('port = 5060,5061\nprotocol = udp,tcp\n'), { protocol: 'udp,tcp', banaction: '' });
    assert.deepEqual(
      unbannableSettings('banaction = firewallcmd-rich-rules[actiontype=<multiport>]\nprotocol = udp, tcp'),
      { protocol: 'udp, tcp', banaction: 'firewallcmd-rich-rules[actiontype=<multiport>]' },
    );
    assert.ok(unbannableSettings('protocol = udp,tcp\nbanaction = iptables-multiport'));
  });

  test('one protocol, or the action that makes a rule for each, is fine', () => {
    assert.equal(unbannableSettings('protocol = tcp\nbanaction = firewallcmd-rich-rules'), null);
    assert.equal(unbannableSettings('protocol = udp,tcp\nbanaction = nftables-multiport'), null);
    assert.equal(unbannableSettings('protocol = udp,tcp\nbanaction = nftables-allports'), null);
    assert.equal(unbannableSettings(''), null);
  });

  test('the last setting read is the one that counts', () => {
    // The system's default first, then the jail's own file, then a later one.
    const read = 'banaction = firewallcmd-rich-rules\nprotocol = tcp\nprotocol = udp,tcp\nbanaction = nftables-multiport\n';
    assert.equal(unbannableSettings(read), null);
    assert.ok(unbannableSettings(`${read}banaction = firewallcmd-rich-rules\n`));
  });

  test('the jail this repo ships is not one of them', () => {
    const jail = settings(read('deploy', 'fail2ban', 'jail.d', 'phonesystem-asterisk.conf'));
    assert.match(jail, /^protocol\s*=\s*udp,tcp$/m);
    // On every port: the switch answers SIP on more than the two listed
    // (UDP 5080, the WebSocket port), and a ban on a list of ports left
    // banned addresses being answered on the others.
    assert.match(jail, /^banaction\s*=\s*nftables-allports$/m);
    assert.equal(unbannableSettings(jail), null);
    const transports = read('deploy', 'asterisk', 'pjsip-transports.conf');
    const listening = [...transports.matchAll(/^bind\s*=\s*[\d.]+:(\d+)/gm)].map((m) => m[1]).filter((p) => p !== '0');
    const listed = /^port\s*=\s*(.*)$/m.exec(jail)[1].split(',').map((p) => p.trim());
    assert.ok(listening.some((p) => !listed.includes(p)), 'every SIP port is in the list, so the reason for all-ports is gone');
    // With the system default a RHEL-family install supplies, and without
    // the line, it is -- which is how it shipped.
    const asShipped = `banaction = firewallcmd-rich-rules[actiontype=<multiport>]\n${jail.replace(/^banaction.*$/m, '')}`;
    assert.ok(unbannableSettings(asShipped));
  });
});

describe('whether anything trims a log', () => {
  const ours = read('deploy', 'logrotate.d', 'phonesystem-asterisk');

  test('the rotation this repo ships covers the logs that grow', () => {
    for (const file of ['messages', 'security', 'full', 'queue_log']) {
      assert.equal(rotationCovers([ours], '/var/log/asterisk', file), true, file);
    }
    assert.equal(rotationCovers([ours], '/var/log/asterisk', 'something-else'), false);
    assert.equal(rotationCovers([ours], '/var/log/other', 'messages'), false);
  });

  test('a file that rotates one log does not cover another', () => {
    // What the deployment guide used to give: the security log alone.
    const old = '/var/log/asterisk/security {\n  daily\n  rotate 14\n}\n';
    assert.equal(rotationCovers([old], '/var/log/asterisk', 'security'), true);
    assert.equal(rotationCovers([old], '/var/log/asterisk/', 'messages'), false);
  });

  test('globs and several stanzas are read', () => {
    const conf = '/var/log/nginx/*.log {\n weekly\n}\n\n/var/log/asterisk/* /var/log/extra/one {\n daily\n}\n';
    assert.equal(rotationCovers([conf], '/var/log/asterisk', 'messages'), true);
    assert.equal(rotationCovers([conf], '/var/log/nginx', 'access.log'), true);
    assert.equal(rotationCovers([conf], '/var/log/nginx', 'access.txt'), false);
    assert.equal(rotationCovers(['', conf], '/var/log/extra', 'one'), true);
    assert.equal(rotationCovers([], '/var/log/asterisk', 'messages'), false);
    assert.equal(rotationCovers(null, '/var/log/asterisk', 'messages'), false);
  });

  test('it keeps a bounded amount, and needs nothing from Asterisk to do it', () => {
    const conf = settings(ours);
    assert.match(conf, /^\s*daily$/m);
    assert.match(conf, /^\s*rotate\s+\d+$/m);
    assert.match(conf, /^\s*compress$/m);
    assert.match(conf, /^\s*maxsize\s+\d+M$/m);
    assert.match(conf, /^\s*missingok$/m);
    // Moving the file and asking Asterisk to reopen it fails silently when
    // the asking does not get through, and the moved file then grows for ever.
    assert.match(conf, /^\s*copytruncate$/m);
    assert.doesNotMatch(conf, /postrotate|logger (reload|rotate)/);
  });

  test('the update puts it in place, as whoever owns the logs', () => {
    const update = read('scripts', 'update.sh');
    assert.match(update, /deploy\/logrotate\.d\/phonesystem-asterisk/);
    assert.match(update, /\/etc\/logrotate\.d\/phonesystem-asterisk/);
    // The line it fills in has to be the line that is in the file.
    assert.match(ours, /^ {4}# su OWNER GROUP$/m);
    assert.match(update, /# su OWNER GROUP/);
    // And it leaves alone a server where somebody already set rotation up.
    assert.match(update, /grep -rlqs "\$LOG_DIR" \/etc\/logrotate\.d/);
  });

  test('the jail that makes a third ban permanent is found by its own name', () => {
    const status = 'Status\n|- Number of jail:\t4\n`- Jail list:\tphonesystem-asterisk, phonesystem-repeat, recidive, sshd\n';
    assert.equal(repeatJail(status), 'phonesystem-repeat');
    // The stock one is the same idea with a week's ban, and is not it.
    assert.equal(repeatJail('`- Jail list:\tphonesystem-asterisk, recidive, sshd\n'), '');
    assert.equal(repeatJail(''), '');
    assert.equal(repeatJail(null), '');
    // It is not one of the SIP jails, whose settings and matches are checked.
    assert.deepEqual(asteriskJails(status), ['phonesystem-asterisk']);
    assert.equal(currentlyBanned('   |- Currently banned:\t17\n   |- Total banned:\t40\n'), 17);
    assert.equal(currentlyBanned(''), null);
    // And its settings can be carried out: two protocols, through nftables.
    assert.equal(unbannableSettings(read('deploy', 'fail2ban', 'jail.d', 'phonesystem-repeat.conf')), null);
  });

  test('sizes read the way a person says them', () => {
    assert.equal(size(48 * 1024 ** 3), '48.0 GB');
    assert.equal(size(350 * 1024 ** 2), '350 MB');
  });
});

describe('the call trace turns its logging off however it ends', () => {
  // It switches on a line per SIP message and per packet of audio. Left on,
  // that is gigabytes a day.
  const script = read('scripts', 'call-trace.mjs');

  test('a dropped session and a kill are handled, not only Ctrl-C', () => {
    for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM', 'SIGQUIT']) {
      assert.match(script, new RegExp(`\\['${signal}', \\d+\\]`), signal);
    }
    assert.match(script, /process\.on\(signal, \(\) => \{\s*stop\(\);/);
    assert.match(script, /'uncaughtException', 'unhandledRejection'/);
  });

  test('and what it turns off is everything it turned on', () => {
    const stop = /const stop = \(\) => \{([\s\S]*?)\n\};/.exec(script)[1];
    for (const command of ['pjsip set logger off', 'rtp set debug off', 'logger remove channel']) {
      assert.ok(stop.includes(command), command);
    }
    for (const on of ['pjsip set logger on', 'rtp set debug on', 'logger add channel']) {
      assert.ok(script.includes(on), on);
    }
  });
});
