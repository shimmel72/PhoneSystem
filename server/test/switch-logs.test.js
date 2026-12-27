import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  asteriskJails, classifyRefusals, currentlyBanned, exemptionProblems, failedBans, failedBansSinceStart, ourBannedAddresses,
  repeatJail, rotationCovers, size, unbanCommands, unbannableSettings,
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
    // Not counting the call-record copy's own rotation (phonesystem-cdr),
    // which is ours and covers one file of its own.
    assert.match(update, /grep -rlqs --exclude=phonesystem-cdr "\$LOG_DIR" \/etc\/logrotate\.d/);
  });

  test('the local copy of call records is rotated too, by a file of its own', () => {
    const update = read('scripts', 'update.sh');
    const cdr = read('deploy', 'logrotate.d', 'phonesystem-cdr');
    assert.match(update, /\/etc\/logrotate\.d\/phonesystem-cdr/);
    assert.match(settings(cdr), /^\/var\/log\/asterisk\/cdr-custom\/phonesystem\.csv$/m);
    assert.match(settings(cdr), /^\s*maxsize 100M$/m);
    assert.match(settings(cdr), /^\s*rotate 14$/m);
    assert.match(settings(cdr), /^\s*copytruncate$/m);
    assert.match(cdr, /^ {4}# su OWNER GROUP$/m);
    // And it does not rotate anything the main file rotates.
    assert.doesNotMatch(settings(cdr), /messages|security|full|queue_log/);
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
    const stop = /function turnOff\(trace\) \{([\s\S]*?)\n\}/.exec(script)[1];
    assert.match(/function stop\(\) \{([\s\S]*?)\n\}/.exec(script)[1], /turnOff\(trace\)/);
    for (const command of ['pjsip set logger off', 'rtp set debug off', 'logger remove channel']) {
      assert.ok(stop.includes(command), command);
    }
    for (const on of ['pjsip set logger on', 'rtp set debug on', 'logger add channel']) {
      assert.ok(script.includes(on), on);
    }
  });
});

describe('our own phones, refused and banned', () => {
  // A phone whose credentials the switch does not have is refused exactly
  // like a scanner: ChallengeResponseFailed, AccountID="<unknown>". The
  // doctor told them apart by the name asked for, so it called one of our
  // apps being turned away "ordinary scanning, and the jail is the answer";
  // and it knew an office only by where desk phones had fetched their
  // configuration, so an office banned for an app was just another ban.
  const known = new Map([['203.0.113.7', ['registered', 'app']], ['2001:db8::1', ['provisioned']]]);
  const ourAccounts = new Set(['acme-1001', 'acme-app-3f9a2b']);
  const attempt = (event, account, ip) => ({ event, account, ip });

  test('<unknown> refused from an address our phones are on is our phone, not scanning', () => {
    const r = classifyRefusals([
      attempt('ChallengeResponseFailed', '<unknown>', '203.0.113.7'),
      attempt('ChallengeResponseFailed', '<unknown>', '203.0.113.7'),
      attempt('InvalidPassword', 'acme-1001', '203.0.113.7'),
      attempt('ChallengeResponseFailed', '<unknown>', '2001:db8::1'),
    ], { ourAccounts, known });
    assert.equal(r.scanning, false);
    assert.deepEqual(r.fromOurAddresses, [
      { ip: '203.0.113.7', reasons: ['registered', 'app'], count: 3, accounts: ['<unknown>', 'acme-1001'],
        events: ['ChallengeResponseFailed', 'InvalidPassword'] },
      { ip: '2001:db8::1', reasons: ['provisioned'], count: 1, accounts: ['<unknown>'], events: ['ChallengeResponseFailed'] },
    ]);
    // Said once, as our own phone, not again as a password attack.
    assert.deepEqual(r.badPwMine, []);
  });

  test('the same from an address no phone of ours is on is still scanning', () => {
    const r = classifyRefusals([
      attempt('ChallengeResponseFailed', '<unknown>', '192.0.2.99'),
      attempt('InvalidAccountID', '1001', '192.0.2.99'),
      // Not a refusal of credentials: not ours to explain, from anywhere.
      attempt('FailedACL', '<unknown>', '203.0.113.7'),
    ], { ourAccounts, known });
    assert.equal(r.scanning, true);
    assert.deepEqual(r.fromOurAddresses, []);
    assert.deepEqual(r.names, ['<unknown>', '1001']);
  });

  test('our account named from elsewhere is sorted as before', () => {
    const r = classifyRefusals([
      attempt('InvalidAccountID', 'acme-1001', '192.0.2.50'),
      attempt('ChallengeResponseFailed', 'acme-app-3f9a2b', '192.0.2.51'),
    ], { ourAccounts, known });
    assert.equal(r.scanning, false);
    assert.equal(r.unknownMine.length, 1);
    assert.equal(r.badPwMine.length, 1);
    assert.deepEqual(r.fromOurAddresses, []);
  });

  test('a banned app address is ours, with why, its devices, and every jail it is in', () => {
    const bannedByJail = new Map([
      ['phonesystem-asterisk', ['192.0.2.99', '198.51.100.10']],
      ['phonesystem-repeat', ['198.51.100.10']],
    ]);
    const ours = new Map([['198.51.100.10', { reasons: ['app'], devices: ['acme-app-3f9a2b (Dana\'s phone, Acme)'] }]]);
    const found = ourBannedAddresses(bannedByJail, ours);
    assert.deepEqual(found, [{
      ip: '198.51.100.10',
      jails: ['phonesystem-asterisk', 'phonesystem-repeat'],
      reasons: ['app'],
      devices: ['acme-app-3f9a2b (Dana\'s phone, Acme)'],
    }]);
    // One unban per jail: lifted in the SIP jail alone, the repeat jail's
    // ban stays for good.
    assert.equal(unbanCommands(found),
      'sudo fail2ban-client set phonesystem-asterisk unbanip 198.51.100.10 && ' +
      'sudo fail2ban-client set phonesystem-repeat unbanip 198.51.100.10');
    assert.deepEqual(ourBannedAddresses(new Map([['phonesystem-asterisk', ['192.0.2.99']]]), ours), []);
  });

  test('the doctor decides both by where our phones have been seen', () => {
    const doctor = read('scripts', 'asterisk-doctor.mjs');
    assert.match(doctor, /for \(const \{ ip, reasons \} of knownAddresses\(\)\) known\.set\(ip, reasons\)/);
    // The phones behind an address from the same place, which names only
    // switched-on ones (known-addresses.test.js): an address where only a
    // switched-off device was seen is not ours, and its ban is not lifted.
    assert.match(doctor, /byIp = devicesByAddress\(\)/);
    assert.doesNotMatch(doctor, /FROM devices d JOIN tenants t ON t\.id = d\.tenant_id/);
    assert.match(doctor, /classifyRefusals\(failed, \{ ourAccounts: ours, known: ourAddresses\.known \}\)/);
    assert.match(doctor, /const officeBanned = ourBannedAddresses\(bannedByJail, ours\)/);
    assert.match(doctor, /\$\{unbanCommands\(officeBanned\)\}/);
    // The old comparison with desk phones' provisioning addresses alone.
    assert.doesNotMatch(doctor, /banned\.filter\(\(ip\) => provisioned\.includes\(ip\)\)/);
    // Addresses from the log spelled as the list spells them.
    assert.match(doctor, /ip: addressLiteral\(m\[3\]\) \|\| m\[3\]/);
  });
});

describe('whether the exemption is installed', () => {
  const healthy = {
    helper: { path: '/usr/local/sbin/phonesystem-f2b-ignore', exists: true, executable: true },
    local: { path: '/etc/fail2ban/jail.d/phonesystem-exemptions.local', exists: true },
    list: { path: '/run/phonesystem/known-addresses', exists: true, ageMs: 40_000 },
    since: { path: '/var/lib/phonesystem/repeat-jail-since', exists: true },
    repeatConfigured: true,
    repo: '/opt/phonesystem/app',
  };
  const problems = (change) => exemptionProblems({ ...healthy, ...change });

  test('everything in place: nothing to say', () => {
    assert.deepEqual(problems({}), []);
  });

  test('the helper missing behind the .local is broken, with the install', () => {
    for (const helper of [{ ...healthy.helper, exists: false }, { ...healthy.helper, executable: false }]) {
      const [p, ...rest] = problems({ helper });
      assert.deepEqual(rest, []);
      assert.equal(p.level, 'bad');
      assert.match(p.what, /each question is an error in fail2ban's log, and the failure is counted anyway/);
      assert.equal(p.fix, 'sudo install -m 0755 -o root -g root /opt/phonesystem/app/deploy/bin/phonesystem-f2b-ignore ' +
        '/usr/local/sbin/phonesystem-f2b-ignore');
    }
  });

  test('no .local: one warning, whose commands put the helper and the date in first', () => {
    const [p, ...rest] = problems({ local: { ...healthy.local, exists: false }, helper: { ...healthy.helper, exists: false } });
    assert.deepEqual(rest, []);
    assert.equal(p.level, 'warn');
    assert.match(p.fix, /^sudo \/opt\/phonesystem\/app\/scripts\/update\.sh puts all of it in place; by hand: sudo install -m 0755 /);
    assert.ok(p.fix.indexOf('repeat-jail-since') < p.fix.indexOf('phonesystem-exemptions.local'));
    assert.match(p.fix, /reload phonesystem-asterisk && sudo fail2ban-client reload --restart phonesystem-repeat$/);
  });

  test('a list the portal has stopped writing, or never wrote, is exempting nobody', () => {
    const [stale] = problems({ list: { ...healthy.list, ageMs: 16 * 60_000 } });
    assert.equal(stale.level, 'warn');
    assert.match(stale.what, /last written 16 minutes ago, so the jail believes it for nobody/);
    assert.deepEqual(problems({ list: { ...healthy.list, ageMs: 14 * 60_000 } }), []);
    const [missing] = problems({ list: { ...healthy.list, exists: false } });
    assert.match(missing.what, /is missing: the portal writes it every minute/);
  });

  test('no date with the repeat jail configured: its count includes bans from before it', () => {
    const [p] = problems({ since: { ...healthy.since, exists: false } });
    assert.equal(p.level, 'warn');
    assert.match(p.fix, /date \+%s \| sudo tee \/var\/lib\/phonesystem\/repeat-jail-since/);
    assert.match(p.fix, /reload --restart phonesystem-repeat$/);
    assert.deepEqual(problems({ since: { ...healthy.since, exists: false }, repeatConfigured: false }), []);
  });
});
