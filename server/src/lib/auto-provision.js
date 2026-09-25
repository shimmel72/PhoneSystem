/**
 * Telling a phone where to fetch from *next* time.
 *
 * ---------------------------------------------------------------------------
 * Why a config file has to carry its own provisioning server
 *
 * A vendor's cloud redirects a handset once. That is what RPS and FDPS are
 * for: the phone boots, asks the cloud, is told an address, and stores it.
 * From then on it uses what it stored, and most firmware never asks the cloud
 * again unless the phone is factory reset.
 *
 * So a config file that does not write the server down produces a handset that
 * provisions perfectly on the day it is installed and then never checks again.
 * An extension change, a new key layout, a rotated SIP password: none of it
 * reaches the fleet. Nothing reports a failure, because nothing failed. The
 * only symptom is a "last fetched" date on the row that stops moving, which
 * looks exactly like a phone sitting quietly doing its job.
 *
 * It is also the only way a phone set up by hand, or pointed here by DHCP
 * option 66, ever obtains a credential. Those arrive knowing a URL and nothing
 * else -- and the moment any handset on the account is registered with a
 * vendor, the provisioning endpoint starts asking every device on that account
 * for HTTP authentication. Without this block those phones are answered 401
 * for ever, having worked perfectly the day before.
 * ---------------------------------------------------------------------------
 *
 * Each of these renders to the empty string when there is nothing to say,
 * exactly as the park and codec blocks do, and that is the important property
 * rather than a convenience. A template cannot say "only if". If these
 * substituted a blank value instead of nothing, a phone would store an empty
 * server address, ask nothing on every later boot, and have already spent its
 * one redirection at the vendor -- unreachable from here, at whatever site it
 * was posted to. An omitted parameter leaves the handset on what it already
 * had; a blank one takes it away.
 *
 * Parameter names, not numbers. Both vendors below ignore a parameter they do
 * not recognise, so a name that turns out to be wrong for some firmware costs
 * nothing and leaves the phone exactly where it is today. That is why these
 * are written at all while Grandstream's are not: Grandstream configures by
 * numbered P-value, and a wrong number is not ignored -- it is stored against
 * whatever setting that number happens to be.
 */

/**
 * The address is the part that matters; the credential is not always needed.
 *
 * This required all three and that was wrong, in the direction that produces
 * exactly the symptom the whole block exists to prevent. An account served
 * through a window, or with "let phones fetch at any time" switched on, has no
 * provisioning credential at all -- and on those the phone needs the *URL* and
 * nothing else. Demanding a password too meant the block rendered empty, the
 * file told the handset nothing about where to fetch from, and a phone that
 * had provisioned once never came back. Which is indistinguishable, from every
 * screen here, from a phone that is simply idle.
 *
 * So the URL is written whenever there is one, and the credential lines are
 * added when there is a credential to write. A missing username line leaves
 * the phone's own alone; a missing *address* leaves it with nowhere to go, and
 * that is the one that is never written blank.
 */
const hasAddress = (url) => Boolean(url);
const hasCredential = (user, password) => Boolean(user && password);

/**
 * Yealink's provisioning server, as `static.` parameters.
 *
 * `static.` is Yealink's own prefix for settings that belong to the device
 * rather than to a line, and it is what their auto-provisioning guide uses for
 * this family.
 *
 * The repeat pair is what actually makes a fleet stay current: without it a
 * phone re-reads only on boot, so a change reaches a desk phone whenever
 * somebody next power-cycles it, which for a desk phone can be never. A day is
 * a deliberate compromise -- often enough that an edit lands without anybody
 * chasing it, rare enough that a thousand handsets are not a load.
 */
export function repeatMinutes() {
  // A day by default: often enough that an edit lands without anybody chasing
  // it, rare enough that a thousand handsets are not a load. Configurable
  // because "the phone is not picking up my change" is answered by this number
  // and by nothing else -- a handset that fetched an hour ago is not broken,
  // it is waiting, and an operator who wants a shorter leash should not need a
  // release to get one.
  const set = Number(process.env.PROVISIONING_REPEAT_MINUTES);
  return Number.isFinite(set) && set > 0 ? Math.floor(set) : 1440;
}

export function autoProvisionYealink({ url, user, password, minutes = repeatMinutes() } = {}) {
  if (!hasAddress(url)) return '';
  const lines = [
    '## Where this phone fetches from next time. Without this it provisions',
    '## once -- when the vendor cloud sends it here -- and then never checks',
    '## again, silently.',
    `static.auto_provision.server.url = ${url}`,
  ];
  if (hasCredential(user, password)) {
    lines.push(
      '## And what it presents when it asks.',
      `static.auto_provision.server.username = ${user}`,
      `static.auto_provision.server.password = ${password}`,
    );
  }
  lines.push(
    '## Re-read on a schedule as well as at boot, because a desk phone may not',
    '## be power-cycled for a year.',
    'static.auto_provision.repeat.enable = 1',
    `static.auto_provision.repeat.minutes = ${minutes}`,
  );
  return lines.join('\n');
}

/**
 * The same for Polycom, as `device.prov.*` attributes.
 *
 * Every one needs its `.set="1"` companion. That is not decoration: a `device.`
 * parameter without it is parsed and then ignored, so a file carrying only the
 * values reads as correct, applies nothing, and leaves the phone where it was.
 *
 * Written as attributes because that is what the VVX template is -- a single
 * `<ALL … />` element -- so these land inside it beside the registration and
 * codec attributes.
 */
export function autoProvisionPolycom({ url, user, password } = {}) {
  if (!hasAddress(url)) return '';
  const attr = (name, value) =>
    `    ${name}="${String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`;
  const lines = [attr('device.prov.serverName', url), attr('device.prov.serverName.set', '1')];
  if (hasCredential(user, password)) {
    lines.push(
      attr('device.prov.user', user),
      attr('device.prov.user.set', '1'),
      attr('device.prov.password', password),
      attr('device.prov.password.set', '1'),
    );
  }
  return lines.join('\n');
}

/**
 * The same for a Fanvil, in the <sysConf> dialect: the `<ap>` section.
 *
 * Left out of the Fanvil template until an X303W stopped fetching. The
 * reasoning had been that FDPS writes the provisioning server into the phone
 * when it redirects it -- which it does, once. Nothing in our file ever said
 * it again, so a phone was left holding whatever server it last had, and a
 * restart sent from the portal made it ask somewhere that was not the portal.
 * The maintained open-source Fanvil templates write this section in every
 * file, with these element names.
 *
 *   FlashServerIP   the directory the phone fetches {mac}.cfg from
 *   FlashProtocol   5, HTTPS -- the portal refuses a plaintext fetch anyway
 *   FlashMode       1, check at every restart, which is what a restart sent
 *                   from the portal relies on
 *   SaveProvisionInfo 1, keep this server rather than asking DHCP or FDPS
 *
 * Escaped for XML: a password with & or < in it would otherwise make the
 * whole file unparseable, and a phone that cannot parse its file keeps its
 * old settings and says nothing.
 */
const xml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function autoProvisionFanvil({ url, user, password } = {}) {
  if (!hasAddress(url)) return '';
  const lines = [
    '  <!-- Where this phone fetches its file from next time, and what it presents',
    '       when it asks. Written in every file, because FDPS says it only once. -->',
    '  <ap>',
  ];
  if (hasCredential(user, password)) {
    lines.push(
      `    <DefaultUsername>${xml(user)}</DefaultUsername>`,
      `    <DefaultPassword>${xml(password)}</DefaultPassword>`,
    );
  }
  lines.push(
    '    <SaveProvisionInfo>1</SaveProvisionInfo>',
    `    <FlashServerIP>${xml(url)}</FlashServerIP>`,
    '    <FlashProtocol>5</FlashProtocol>',
    '    <FlashMode>1</FlashMode>',
    '    <FlashInterval>1</FlashInterval>',
    '  </ap>',
  );
  return lines.join('\n');
}

/** The same in the older <VOIP_CONFIG_FILE> dialect, as that dialect spells it. */
export function autoProvisionFanvilLegacy({ url, user, password } = {}) {
  if (!hasAddress(url)) return '';
  const lines = [
    '  <!-- Where this phone fetches its file from next time, and what it presents',
    '       when it asks. Written in every file, because FDPS says it only once. -->',
    '  <AUTOUPDATE_CONFIG_MODULE>',
  ];
  if (hasCredential(user, password)) {
    lines.push(
      `    <Download_Username>${xml(user)}</Download_Username>`,
      `    <Download_Password>${xml(password)}</Download_Password>`,
    );
  }
  lines.push(
    '    <Save_Provision_Info>1</Save_Provision_Info>',
    `    <Download_Server_IP>${xml(url)}</Download_Server_IP>`,
    '    <Download_Protocol>5</Download_Protocol>',
    '    <Download_Mode>1</Download_Mode>',
    '    <Download_Interval>1</Download_Interval>',
    '  </AUTOUPDATE_CONFIG_MODULE>',
  );
  return lines.join('\n');
}
