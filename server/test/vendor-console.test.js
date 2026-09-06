import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseVendorDevice } from '../src/services/redirect-provider.js';

/**
 * The platform console: what a vendor's cloud holds, against what this portal
 * believes.
 *
 * Every other screen reports the portal's own record. `redirect_status` says
 * registered because a call to the vendor once returned success, which is a
 * fact about something that happened and not about now -- and the two drift in
 * both directions. Neither drift is visible from one side alone, which is the
 * only reason this exists:
 *
 *   a MAC the vendor still points here that no device here has, which
 *   accumulates in silence and is found when somebody plugs the phone in;
 *
 *   a row saying registered about a handset the vendor never had, which every
 *   screen in the portal reports as fine and which will come up blank.
 *
 * The join is on the MAC, so most of what can go wrong here is a spelling: one
 * cloud answers colons, another answers bare hex, and a mismatch turns every
 * single phone into an orphan. That is asserted first.
 */

// Imported lazily: services/device-redirect.js opens the database on import,
// and this file has nothing to do with one.
const { reconcileVendorDevices } = await import('../src/services/device-redirect.js');

/** A portal device row, in the shape the console's query returns. */
const portal = (over = {}) => ({
  id: 1,
  label: 'Dana desk',
  mac_address: '001565aabbcc',
  serial_number: 'SN-1',
  device_vendor: 'Yealink',
  model_vendor: 'Yealink',
  model_name: 'T54W',
  tenant_name: 'Acme',
  reseller_name: 'Northwind',
  status: 'active',
  redirect_status: 'registered',
  redirect_error: '',
  redirect_at: '2026-01-01 00:00:00',
  provisioned_at: null,
  provisioned_ip: '',
  provisioned_agent: '',
  refused_at: null,
  refused_reason: '',
  ...over,
});

/** A normalised vendor row, as the console builds them. */
const held = (over = {}) => ({
  mac: '001565aabbcc',
  model: 'T54W',
  ip: '10.0.0.5',
  points_at: 'skyway-abc',
  owner: 'reseller-1',
  serial: '',
  created: '2026-01-01',
  account: 'the platform',
  ...over,
});

const byMac = (rows) => Object.fromEntries(rows.map((r) => [r.mac, r]));

describe('reading three clouds that name the same facts differently', () => {
  test('a MAC is bare and lower case whichever way the cloud spelled it', () => {
    // The join is on this. Fanvil answers colons and upper case, the Yealink
    // clouds answer bare hex -- and a console that compared them as sent would
    // report every phone on one vendor as an orphan and every phone on the
    // other as missing, simultaneously, with nothing actually wrong.
    for (const spelling of ['00:15:65:AA:BB:CC', '001565aabbcc', '00-15-65-aa-bb-cc', '0015.65aa.bbcc']) {
      assert.equal(normaliseVendorDevice({ mac: spelling }).mac, '001565aabbcc');
    }
  });

  test('each vendor’s own field names are read', () => {
    // Fanvil's DeviceVO.
    const fanvil = normaliseVendorDevice({
      mac: '00:11:22:33:44:55', model: 'X4U', ip: '10.1.1.1',
      groupName: 'skyway-aaa', userName: 'agent-1', createTime: '2026-02-02',
    });
    assert.equal(fanvil.points_at, 'skyway-aaa');
    assert.equal(fanvil.owner, 'agent-1');
    assert.equal(fanvil.created, '2026-02-02');

    // A Yealink server entry, which calls the same thing something else.
    const yealink = normaliseVendorDevice({
      mac: '001565aabbcc', device_model: 'T54W', serverName: 'Skyway portal', machineId: 'SN-9',
    });
    assert.equal(yealink.model, 'T54W');
    assert.equal(yealink.points_at, 'Skyway portal');
    assert.equal(yealink.serial, 'SN-9');
  });

  test('a fact the cloud did not send comes back empty rather than invented', () => {
    // FDPS carries no serial at all. The console fills that column from the
    // portal's own row, and it can only do that if this says nothing.
    const row = normaliseVendorDevice({ mac: '001565aabbcc' });
    assert.equal(row.serial, '');
    assert.equal(row.ip, '');
    assert.equal(row.points_at, '');
  });
});

describe('what the vendor holds against what the portal believes', () => {
  test('both sides have it: linked', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [held()],
      portalDevices: [portal()],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'linked');
    assert.equal(rows[0].label, 'Dana desk');
    assert.equal(rows[0].vendor_points_at, 'skyway-abc');
  });

  test('the vendor has it and this portal does not: an orphan', () => {
    // The cloud goes on redirecting that handset here for ever, and until this
    // screen existed nothing anywhere listed it.
    const rows = reconcileVendorDevices({
      vendorDevices: [held({ mac: '001565ffffff' })],
      portalDevices: [],
    });
    assert.equal(rows[0].state, 'vendor_only');
    assert.equal(rows[0].device_id, null);
    assert.equal(rows[0].label, '');
  });

  test('the portal says registered and the vendor never heard of it', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [],
      portalDevices: [portal({ redirect_status: 'registered' })],
    });
    assert.equal(rows[0].state, 'portal_only');
    // The row that is lying, named, with whose phone it is.
    assert.equal(rows[0].label, 'Dana desk');
    assert.equal(rows[0].tenant_name, 'Acme');
  });

  test('a phone that never claimed to be registered is not a disagreement', () => {
    // This is the asymmetry that makes the console usable. A handset with no
    // registration, or one whose registration failed and says so on its row,
    // is already being reported honestly -- listing it here as a fault would
    // bury the rows that are actually wrong under every phone in the estate.
    const rows = reconcileVendorDevices({
      vendorDevices: [],
      portalDevices: [
        portal({ id: 2, mac_address: '001565000002', redirect_status: '' }),
        portal({ id: 3, mac_address: '001565000003', redirect_status: 'failed', redirect_error: 'no such MAC' }),
        portal({ id: 4, mac_address: '001565000004', redirect_status: 'blocked' }),
      ],
    });
    assert.deepEqual(rows, []);
  });

  test('the serial always comes from the portal, and a vendor that disagrees is shown', () => {
    // FDPS returns no serial, so a console that took it from the vendor would
    // show the column empty for every Fanvil phone on the platform.
    const rows = reconcileVendorDevices({
      vendorDevices: [held({ serial: 'SN-DIFFERENT' })],
      portalDevices: [portal({ serial_number: 'SN-1' })],
    });
    assert.equal(rows[0].serial_number, 'SN-1');
    assert.equal(rows[0].vendor_serial, 'SN-DIFFERENT');
  });

  test('a MAC held by two resellers keeps both, rather than one quietly winning', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [
        held({ account: 'the platform' }),
        held({ account: 'Northwind' }),
      ],
      portalDevices: [portal()],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].vendor_account, 'the platform');
    assert.deepEqual(rows[0].also_in, ['Northwind']);
  });

  test('the same account listing a MAC twice is not reported as a conflict', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [held({ account: 'the platform' }), held({ account: 'the platform' })],
      portalDevices: [portal()],
    });
    assert.deepEqual(rows[0].also_in, []);
  });

  test('a vendor row with no MAC is dropped rather than matched against everything', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [held({ mac: '' }), held()],
      portalDevices: [portal()],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].mac, '001565aabbcc');
  });
});

describe('what may be claimed from an incomplete answer', () => {
  /**
   * "Missing at the vendor" is a claim about absence, and absence can only be
   * claimed from a complete answer. One reseller's expired key -- or no
   * account set up at all -- means a MAC we did not find might simply be
   * sitting in the account we could not ask.
   *
   * Found by opening the finished screen on demo data: no Yealink account was
   * configured, nothing was asked of anybody, and the console confidently
   * reported 36 phones missing at the vendor. Every one of them was fine. A
   * console that cries wolf on its first use is one nobody opens again.
   */
  test('nothing is reported missing when no account could be read', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [],
      portalDevices: [
        portal({ id: 1, mac_address: '001565000001', redirect_status: 'registered' }),
        portal({ id: 2, mac_address: '001565000002', redirect_status: 'registered' }),
      ],
      complete: false,
    });
    assert.deepEqual(rows, []);
  });

  test('but what was actually seen still stands', () => {
    // These are claims about presence, not absence. A MAC the vendor handed us
    // is a MAC the vendor has, whatever else could not be read.
    const rows = reconcileVendorDevices({
      vendorDevices: [held({ mac: '001565000001' }), held({ mac: '00156500ffff' })],
      portalDevices: [portal({ id: 1, mac_address: '001565000001' })],
      complete: false,
    });
    assert.deepEqual(
      rows.map((r) => [r.mac, r.state]),
      [['00156500ffff', 'vendor_only'], ['001565000001', 'linked']],
    );
  });

  test('a complete answer is the default, so nothing quietly stops reporting', () => {
    // The flag has to fail safe in the direction of saying more, not less: a
    // caller that forgot to pass it must not silently lose the one finding
    // this console exists for.
    const rows = reconcileVendorDevices({
      vendorDevices: [],
      portalDevices: [portal({ redirect_status: 'registered' })],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'portal_only');
  });
});

describe('the order they are shown in', () => {
  test('disagreements first, and the worse one at the top', () => {
    // Somebody opens this to find a problem. Making them page past four
    // hundred healthy phones to reach it would be the same as not showing it.
    const rows = reconcileVendorDevices({
      vendorDevices: [
        held({ mac: '001565000001' }),                       // linked
        held({ mac: '00156500000f' }),                       // orphan
      ],
      portalDevices: [
        portal({ id: 1, mac_address: '001565000001' }),      // linked
        portal({ id: 9, mac_address: '0015650000aa' }),      // claims registered
      ],
    });
    assert.deepEqual(rows.map((r) => r.state), ['portal_only', 'vendor_only', 'linked']);
  });

  test('within a state they are in MAC order, so the list does not shuffle', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [
        held({ mac: '001565000003' }),
        held({ mac: '001565000001' }),
        held({ mac: '001565000002' }),
      ],
      portalDevices: [],
    });
    assert.deepEqual(rows.map((r) => r.mac), ['001565000001', '001565000002', '001565000003']);
  });
});

describe('the whole picture, on data that has all three in it', () => {
  test('every phone lands in exactly one state', () => {
    const rows = reconcileVendorDevices({
      vendorDevices: [
        held({ mac: '001565000001', account: 'the platform' }),
        held({ mac: '001565000002', account: 'Northwind' }),
        held({ mac: '00156500dead', account: 'Northwind' }),
      ],
      portalDevices: [
        portal({ id: 1, mac_address: '001565000001', label: 'One' }),
        portal({ id: 2, mac_address: '001565000002', label: 'Two' }),
        portal({ id: 3, mac_address: '001565000003', label: 'Three', redirect_status: 'registered' }),
        portal({ id: 4, mac_address: '001565000004', label: 'Four', redirect_status: '' }),
      ],
    });

    const seen = byMac(rows);
    assert.equal(seen['001565000001'].state, 'linked');
    assert.equal(seen['001565000002'].state, 'linked');
    assert.equal(seen['00156500dead'].state, 'vendor_only');
    assert.equal(seen['001565000003'].state, 'portal_only');
    // Never registered, so not a disagreement and not listed at all.
    assert.equal(seen['001565000004'], undefined);
    assert.equal(rows.length, 4);
  });
});
