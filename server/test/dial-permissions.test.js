import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Where an account may dial.
 *
 * "Block international" reads as one rule and is three, and the one that gets
 * missed is the one that gets used. A call to Jamaica is dialled `1 876 …`:
 * eleven digits, no `011`, and identical at the keypad to a call to Denver.
 * A platform that blocks `011` and stops there has blocked the front door and
 * left the side one open -- and NANP Caribbean numbers are the classic toll
 * fraud destination precisely because of it.
 *
 * The second thing being defended is the shape of the list. It is an
 * allow-list, so an area code assigned next year is refused until somebody
 * prices it. A block-list would admit each new one as domestic on the day it
 * came into service, which is the wrong direction for a rule whose failure is
 * an unpriced call.
 *
 * And the third: premium ranges are their own gate. They are US numbers, so
 * enabling international later must not quietly enable 1-900 along with it.
 */

let db;
let asterisk;
let dir;

/** The lines of one account's outbound context. */
function contextFor(conf, id) {
  const start = conf.indexOf(`[outbound-tenant-${id}]`);
  const next = conf.indexOf('\n[', start + 1);
  return conf.slice(start, next === -1 ? undefined : next);
}

/** One extension of a context: its line and the ones that follow on. */
function entry(ctx, name) {
  const lines = ctx.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`exten => ${name},1,`));
  assert.ok(at >= 0, `no entry for ${name}`);
  let end = at + 1;
  while (end < lines.length && lines[end].startsWith(' same')) end++;
  return lines.slice(at, end).join('\n');
}

describe('dial permissions', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dial-perms-'));
    process.env.DB_PATH = path.join(dir, 'p.db');
    process.env.FAX_DIR = path.join(dir, 'fax');
    for (const name of ['FAX_PROVIDER', 'TELNYX_API_KEY']) delete process.env[name];
    delete process.env.OUTBOUND_DIAL_FORMAT;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,international_enabled,premium_enabled)
       VALUES (?,1,?,?,?,?,?)`,
    );
    const trunk = db.prepare(
      `INSERT INTO trunks (owner_type,owner_id,name,provider,host,port,username,password,
                           transport,max_channels,registration,status)
       VALUES ('tenant',?,?,'telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
    );
    tenant.run(1, 'Blocked', 'blocked', 'b.x', 0, 0);
    trunk.run(1, 'Blocked');
    tenant.run(2, 'Worldwide', 'worldwide', 'w.x', 1, 0);
    trunk.run(2, 'Worldwide');
    tenant.run(3, 'Everything', 'everything', 'e.x', 1, 1);
    trunk.run(3, 'Everything');
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------ the gates ---

  test('a blocked account has all three gates', () => {
    const c = contextFor(asterisk.renderOutbound(), 1);
    // Anything that is not +1: 011 dialling and +<country>.
    assert.match(c, /GotoIf\(\$\["\$\{DIALNUM:0:2\}" != "\+1"\]\?intl,1\)/);
    // +1 into a NANP country that is not on the allow-list.
    assert.match(c, /GotoIf\(\$\[\$\{REGEX\("\^\[\+\]1\(201\|[^"]*" \$\{DIALNUM\}\)\} = 0\]\?intl,1\)/);
    assert.match(c, /GotoIf\(\$\[\$\{REGEX\("\^\[\+\]1\(900\|976\)" \$\{DIALNUM\}\)\} = 1\]\?premium,1\)/);
    assert.match(c, /exten => intl,1/);
    assert.match(c, /exten => premium,1/);
  });

  test('enabling international removes that gate and leaves premium', () => {
    const c = contextFor(asterisk.renderOutbound(), 2);
    assert.ok(!/\?intl,1\)/.test(c), 'the international gate survived being enabled');
    assert.ok(!/exten => intl,1/.test(c));
    // The point of the separation: 1-900 is not international and must not
    // ride along with it.
    assert.match(c, /\?premium,1\)/);
    assert.match(c, /exten => premium,1/);
  });

  test('an account allowed everywhere carries no gate at all', () => {
    const c = contextFor(asterisk.renderOutbound(), 3);
    assert.ok(!/\?intl,1\)/.test(c));
    assert.ok(!/\?premium,1\)/.test(c));
  });

  // ------------------------------------------- what the rule actually is ---

  test('the NANP list is checked, not just the 011 prefix', async () => {
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());

    // Domestic, and priced in the United States deck.
    for (const n of ['+12125550123', '+19075550123', '+18085550123', '+13405550123']) {
      assert.ok(allowed.test(n), `${n} should be domestic`);
    }
    // NANP, dialled with no 011, and not in that deck. Jamaica is the one
    // toll fraud reaches for; the rest cost the same kind of money.
    for (const n of ['+18765550123', '+18095550123', '+12425550123', '+18685550123']) {
      assert.ok(!allowed.test(n), `${n} should not be treated as domestic`);
    }
  });

  test('toll-free numbers are domestic, with international off as it is by default', async () => {
    // They were missing from the list, so every 800 and 888 number was
    // refused as international -- and some businesses can only be reached on
    // one. The codes reserved for toll-free but not yet opened stay out.
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());
    for (const code of ['800', '833', '844', '855', '866', '877', '888']) {
      assert.ok(allowed.test(`+1${code}5550123`), `${code} should be dialable`);
    }
    assert.ok(!allowed.test('+18225550123'), '822 is reserved, not in service');
  });

  test('international toll-free stays off by default, like any international call', async () => {
    // Only North American toll-free, dialled as +1 8XX, is let through.
    // Another country's freephone, or the global +800 range, does not start
    // +1 and meets the international gate until international is switched on.
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());
    for (const n of ['+448001234567', '+80012345678', '+61180012345', '+498001234567']) {
      assert.ok(!allowed.test(n), `${n} should not be allowed by default`);
    }
  });

  test('Canada and Puerto Rico are not domestic, because the deck does not price them', async () => {
    // The uncomfortable one, and the honest one. Both feel domestic to a US
    // business, and neither appears in the United States rate deck -- so
    // there is no priced rate, and selling unlimited calling to a destination
    // whose cost is unknown is the mistake the pricing model exists to avoid.
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());
    assert.ok(!allowed.test('+14165550123'), 'Toronto');
    assert.ok(!allowed.test('+16045550123'), 'Vancouver');
    assert.ok(!allowed.test('+17875550123'), 'Puerto Rico');
    assert.ok(!allowed.test('+16715550123'), 'Guam');
  });

  test('the list is an allow-list, so an unknown area code is refused', async () => {
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    // 999 is unassigned. A block-list would let it through as domestic the
    // day it came into service.
    assert.ok(!new RegExp(nanpAllowedRegex()).test('+19995550123'));
  });

  test('a refusal is rejection, not congestion', () => {
    const c = contextFor(asterisk.renderOutbound(), 1);
    const intl = c.slice(c.indexOf('exten => intl,1'));
    // 21 is "call rejected" -- a deliberate refusal by policy, which is what
    // this is. 34 (congestion) says try again later and invites a retry loop
    // against a number that will never be allowed.
    assert.match(intl, /Hangup\(21\)/);
    assert.ok(!/Hangup\(34\)/.test(intl.slice(0, intl.indexOf('Hangup(21)'))));
  });

  test('the refusal is logged with the number, so fraud is visible', () => {
    const c = contextFor(asterisk.renderOutbound(), 1);
    assert.match(c, /Verbose\(0,Skyway: tenant-1 \(Blocked\) tried \$\{FILTER\([^)]*,\$\{DIALNUM\}\)\} - refused:/);
    assert.match(c, /UserEvent\(DialRefused,Tenant: 1,Reason: intl,Dialled: /);
    // Heard, and never an answer: an answered refusal is a billed one.
    assert.match(c, /Progress\(\)\n same => n,Playback\(cannot-complete-as-dialed,noanswer\)\n same => n,Hangup\(21\)/);
  });

  // --------------------------------------------------------- the raw case ---

  test('raw dial format checks a number worked out beside the one it sends', () => {
    process.env.OUTBOUND_DIAL_FORMAT = 'raw';
    try {
      const c = entry(contextFor(asterisk.renderOutbound(), 1), '_X.');
      assert.match(c, /Set\(WHERENUM=\$\{FILTER\(0-9\+,\$\{CUT\(EXTEN,\\;,1\)\}\)\}\)/);
      assert.match(c, /WHERENUM:0:2\}" != "\+1"\]\?intl,1\)/);
      assert.match(c, /\?premium,1\)/);
      // What is sent is what was dialled, and is set once.
      assert.deepEqual(c.match(/Set\(DIALNUM=[^\n]*/g), ['Set(DIALNUM=${EXTEN})']);
      assert.match(c, /Dial\(PJSIP\/\$\{DIALNUM\}@trunk-1,/);
      // Nothing to check, so nothing is worked out.
      assert.doesNotMatch(contextFor(asterisk.renderOutbound(), 3), /WHERENUM/);
    } finally {
      delete process.env.OUTBOUND_DIAL_FORMAT;
    }
  });

  // --------------------------------------- what let every call through ---

  test('no jump on the way to the Dial goes past the checks', () => {
    // The normalising ended "it has a plus now, go and dial it", and the
    // checks were between it and the Dial.
    for (const format of ['e164', 'raw']) {
      process.env.OUTBOUND_DIAL_FORMAT = format;
      try {
        for (const [id, checks] of [[1, 3], [2, 1]]) {
          for (const pattern of ['_X.', '_+X.']) {
            const lines = entry(contextFor(asterisk.renderOutbound(), id), pattern).split('\n');
            const at = lines.flatMap((l, i) => (/\?(intl|premium),1\)/.test(l) ? [i] : []));
            assert.equal(at.length, checks, `${format} account ${id} ${pattern}`);
            assert.match(lines[at[0]], /n\(where\)/, 'the jumps land on the first check');
            for (const l of lines.slice(0, at[0])) assert.doesNotMatch(l, /\?dial\)|Goto\(dial\)|Dial\(/, `skips the checks: ${l}`);
            // One short-number pass, for a carrier that is sent what was dialled.
            for (const l of lines.slice(at[0], at.at(-1))) {
              if (/\?dial\)/.test(l)) assert.ok(format === 'raw' && l.includes('^[0-9]{1,7}$'), `skips the checks: ${l}`);
            }
          }
        }
      } finally {
        delete process.env.OUTBOUND_DIAL_FORMAT;
      }
    }
  });

  test('no expression the switch is given has a backslash in it', () => {
    // The dialplan takes it out, and what REGEX() was then handed was not an
    // expression: it said so in the log and answered "no match".
    for (const id of [1, 2, 3]) {
      const text = `${asterisk.renderDialplan(id)}\n${asterisk.renderOutbound()}`;
      const all = [...text.matchAll(/REGEX\("([^"]*)"/g)].map((m) => m[1]);
      assert.ok(all.length);
      for (const r of all) assert.doesNotMatch(r, /\\/, r);
    }
  });

  test('911, 933, 988 and 711 have entries of their own that check nothing', () => {
    for (const id of [1, 2, 3]) {
      const c = contextFor(asterisk.renderOutbound(), id);
      for (const n of ['911', '933', '988', '711'].flatMap((x) => [x, `+${x}`, `+1${x}`])) {
        const e = entry(c, n);
        assert.match(e, /Dial\(PJSIP\//, n);
        assert.doesNotMatch(e, /REGEX|intl|premium|GROUP|GotoIf|Playback/, n);
      }
    }
  });

  test('only what a number is made of is dialled', () => {
    for (const p of ['_X.', '_+X.']) {
      assert.match(entry(contextFor(asterisk.renderOutbound(), 3), p), /^exten => \S+,1,Set\(DIALNUM=\$\{FILTER\(0-9\+\*#,\$\{CUT\(EXTEN,\\;,1\)\}\)\}\)$/m);
    }
  });

  test('a phone’s redirect to anything but a number is taken back, on every leg rung', () => {
    const plan = asterisk.renderDialplan(1);
    const ctx = (name) => plan.split(/^(?=\[)/m).find((s) => s.startsWith(`[${name}]`)) ?? '';
    assert.match(ctx('redirpre-1'), /hangup_handler_push\)=redirected-1,s,1/);
    assert.match(ctx('redirected-1'), /REGEX\("\[@&\/,\|\]" \$\{REDIRECTING\(to-num\)\}\)/);
    assert.match(ctx('redirected-1'), /ChannelRedirect\(\$\{LEGS_FOR\},redirected-1,refused,1\)/);
    assert.match(ctx('declpre-1'), /Gosub\(redirpre-1,s,1\)[\s\S]*DECLINE_CALLER/);
  });

  // ---------------------------------------------------- the area codes ---

  test('every area code the numbering plan gives a state or DC is on the list, and no other', async () => {
    // https://reports.nanpa.com/public/npa_report.csv, file date 25 December
    // 2026: assigned, geographic, United States, less Puerto Rico, Guam,
    // American Samoa and the Northern Marianas. Read it again before changing
    // this: a code missing from the list is a city a customer cannot ring.
    const report = `
  201 202 203 205 206 207 208 209 210 212 213 214 215 216 217 218 219 220 223 224 225 227 228 229 231 234 235
  239 240 248 251 252 253 254 256 260 262 267 269 270 272 274 276 279 281 283 301 302 303 304 305 307 308 309
  310 312 313 314 315 316 317 318 319 320 321 323 324 325 326 327 329 330 331 332 334 336 337 339 340 341 346
  347 350 351 352 353 357 360 361 363 364 369 380 385 386 401 402 404 405 406 407 408 409 410 412 413 414 415
  417 419 423 424 425 430 432 434 435 436 440 442 443 445 447 448 451 457 458 463 464 465 469 470 471 472 475
  478 479 480 483 484 501 502 503 504 505 507 508 509 510 512 513 515 516 517 518 520 530 531 534 539 540 541
  551 557 559 561 562 563 564 565 567 570 571 572 573 574 575 580 582 585 586 601 602 603 605 606 607 608 609
  610 612 614 615 616 617 618 619 620 621 623 624 626 628 629 630 631 636 640 641 645 646 650 651 656 657 659
  660 661 662 667 669 678 679 680 681 682 686 689 701 702 703 704 706 707 708 712 713 714 715 716 717 718 719
  720 724 725 726 727 728 729 730 731 732 734 737 738 740 743 747 748 754 757 760 761 762 763 765 769 770 771
  772 773 774 775 779 781 785 786 801 802 803 804 805 806 808 810 812 813 814 815 816 817 818 820 821 826 828
  830 831 832 835 837 838 839 840 843 845 847 848 850 854 856 857 858 859 860 861 862 863 864 865 870 872 878
  901 903 904 906 907 908 909 910 912 913 914 915 916 917 918 919 920 924 925 928 929 930 931 934 936 937 938
  940 941 943 945 947 948 949 951 952 954 956 959 970 971 972 973 975 978 979 980 983 984 985 986 989
    `.trim().split(/\s+/);
    const { NANP_ALLOWED, TOLL_FREE_AREA_CODES } = await import('../src/lib/dial-permissions.js');
    const more = [...TOLL_FREE_AREA_CODES, '710'];
    assert.deepEqual([...new Set(NANP_ALLOWED)].sort(), [...new Set([...report, ...more])].sort());
    assert.equal(NANP_ALLOWED.length, new Set(NANP_ALLOWED).size, 'a code is listed twice');
  });

  // ------------------------------------------------- faxes, and records ---

  test('a fax is refused where a call would be, in words, and nothing is handed to the carrier', async () => {
    const { queueOutbound, resolveFax } = await import('../src/services/fax-store.js');
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,calling_restricted) VALUES (4,1,'Held','held','h.x',1)").run();
    let n = 0;
    const page = () => {
      const file = `tenant-1/outbound/${n++}.pdf`;
      fs.mkdirSync(path.dirname(resolveFax(file)), { recursive: true });
      fs.writeFileSync(resolveFax(file), '%PDF-1.4');
      return file;
    };
    for (const t of [1, 3, 4]) {
      db.prepare('INSERT INTO dids (id, reseller_id, tenant_id, e164) VALUES (?, 1, ?, ?)').run(t, t, `+1212555010${t}`);
      db.prepare("INSERT INTO fax_lines (id, tenant_id, did_id, name) VALUES (?, ?, ?, 'Fax')").run(t, t, t);
    }
    const send = (t, to) => queueOutbound({ tenantId: t, faxLineId: t, to, relativePath: page(), sentBy: 'a@b.example' });
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM fax_messages').get().n;
    for (const to of ['8765551212', '+18765551212', '011442071234567', '+442071234567', '19005551212']) {
      await assert.rejects(send(1, to), (e) => e.status === 403 && /This fax was not sent\. (International|Premium-rate) calling is not switched on/.test(e.message), to);
    }
    await assert.rejects(send(4, '2125550123'), /on hold/);
    assert.equal(count(), 0);
    for (const to of ['2125550123', '+17715550123', '18005550123']) await send(1, to);
    for (const to of ['+442071234567', '19005551212']) await send(3, to);
    assert.equal(count(), 5);
  });

  test('a refused call is in the activity log, once, however often it is tried', async () => {
    const { recordDialRefusal } = await import('../src/services/dial-refusals.js');
    db.prepare("DELETE FROM audit_log WHERE action = 'call.refused'").run();
    const rows = () => db.prepare("SELECT * FROM audit_log WHERE action = 'call.refused' ORDER BY id").all();
    const e = { Tenant: '2', Reason: 'premium', Dialled: '+19005551212', CallerID: '1001', Endpoint: 'a2-d1' };
    const now = Date.now();
    for (let i = 0; i < 50; i++) recordDialRefusal(e, now + i * 1000);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].tenant_id, 2);
    assert.equal(rows()[0].reseller_id, 1);
    assert.deepEqual(JSON.parse(rows()[0].detail), { dialled: '+19005551212', why: 'Premium-rate calling is not switched on for this account.', phone: 'a2-d1', caller_id: '1001' });
    recordDialRefusal(e, now + 11 * 60_000);
    assert.equal(rows().length, 2);
    // A stolen password going through a list does not fill the log.
    for (let i = 0; i < 300; i++) recordDialRefusal({ ...e, Dialled: `+1900555${1000 + i}` }, now + 12 * 60_000);
    assert.ok(rows().length <= 62, String(rows().length));
    // And it gets there from the switch's own event.
    const driver = new asterisk.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
    driver.client.emit('event', { Event: 'UserEvent', UserEvent: 'DialRefused', Tenant: '1', Reason: 'intl', Dialled: '+18765551212', Endpoint: 'a1-d1' });
    assert.equal(rows().filter((x) => x.tenant_id === 1 && JSON.parse(x.detail).dialled === '+18765551212').length, 1);
    // Nothing the switch can send makes it throw, or write for nobody.
    for (const odd of [{}, { Tenant: '999', Reason: 'intl' }, { Tenant: '1', Reason: 'constructor' }, { Tenant: 'x' }]) {
      assert.equal(recordDialRefusal(odd).recorded, false);
    }
  });
});
