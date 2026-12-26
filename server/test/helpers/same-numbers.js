/**
 * Several accounts that hold the same of everything: the same extensions,
 * names, menus, queues, rooms, parking slots, mailboxes, uploads, with every
 * feature that writes something into the switch's files switched on.
 *
 * What two accounts have in common is where one can be handed another's
 * calls, and on real data that depends on who happens to have chosen 1001.
 *
 * The ids run into each other as text (1, 11, 111), so a name made by putting
 * an account and a number side by side meets one from another account.
 */
export const SAME_ACCOUNTS = [1, 11, 111];

/** The accounts' own names, the one thing the platform makes them differ in. */
export const slugOf = (t) => `same-${t}`;

export function sameNumbers(db, { accounts = SAME_ACCOUNTS, secret = 'scratch-Secret-1', trunkHost = () => 'carrier.invalid', trunkPort = () => 5060 } = {}) {
  const put = (table, row) => {
    const names = Object.keys(row);
    return Number(db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
  };
  if (!db.prepare('SELECT 1 FROM resellers WHERE id = 1').get()) put('resellers', { id: 1, name: 'R', slug: 'r' });
  const made = {};
  for (const t of accounts) {
    const slug = slugOf(t);
    put('tenants', {
      id: t, reseller_id: 1, name: 'Same Name Ltd', slug, sip_domain: `${slug}.example.com`, max_channels: 200,
      star_codes_enabled: 1, monitoring_enabled: 1, hotdesk_enabled: 1, emergency_notify: '1002',
      international_enabled: 1, premium_enabled: 1, softphone_enabled: 1,
    });
    const ids = { line: {} };
    const user = (name, role = 'customer_user', more = {}) =>
      put('users', { email: `${name}@${slug}.example.com`, name: `${name} Same`, password_hash: 'x', role, reseller_id: 1, tenant_id: t, ...more });
    const line = (n, more = {}) => (ids.line[n] = put('extensions', { tenant_id: t, number: String(n), display_name: `Line ${n}`, ...more }));
    const device = (label, n, more = {}) =>
      put('devices', {
        tenant_id: t, extension_id: ids.line[n], label, kind: 'desk_phone', sip_username: `${slug}-${label}`, sip_password: secret,
        transport: 'transport-udp', status: 'active', ...more,
      });
    const box = (mailbox, more = {}) => put('voicemail_boxes', { tenant_id: t, mailbox: String(mailbox), name: `Box ${mailbox}`, pin: '4827', status: 'active', ...more });

    const boss = user('boss', 'customer_admin');
    line(1001, { user_id: boss });
    for (const n of [1002, 1003, 1005]) line(n, { user_id: user(`person${n}`) });
    line(1004); // the desk phone's own line
    line(1006, { dnd: 1 });
    line(1007, { dnd: 1 }); // and with no mailbox to go to
    line(1008, { call_forward: '+12125550100' });
    line(1009, { forward_busy: '1002', forward_noanswer: '+12125550101', followme_to: '+12125550102', simring_to: '1003', forward_unavailable: '1002' });
    line(1010, { kind: 'fax' });
    line(1011, { kind: 'paging' });
    line(1012, { kind: 'virtual' });
    line(1013, { status: 'disabled' });
    for (const n of [1001, 1002, 1003, 1005, 1006, 1008, 1009, 1012]) box(n, { extension_id: ids.line[n] });
    ids.phone = {};
    for (const n of [1001, 1002, 1003, 1006, 1007, 1008, 1009, 1010, 1011]) ids.phone[n] = device(`p${n}`, n);
    ids.phone.app = device('app', 1001, { kind: 'mobile', install_id: `install-${t}` });
    ids.phone.alone = device('alone', 1005, { kind: 'mobile', install_id: `install-b-${t}` });
    ids.phone.test = device('test', 1003, { kind: 'test_phone' });
    ids.phone.web = device('web', 1002, { kind: 'softphone', transport: 'transport-wss' });
    ids.phone.desk = device('desk', 1004, { hotdesk: 1 });
    put('e911_locations', {
      tenant_id: t, device_id: ids.phone.desk, caller_name: 'Front Desk', company_name: 'Same Name Ltd', street: `${t} Main St`, unit: 'Floor 2',
      city: 'New York', state: 'NY', postal_code: '10001', status: 'verified', callback_number: `+1212555${String(1000 + t)}`,
      registered_callback: `+1212555${String(1000 + t)}`, sip_from_id: `from-${t}`, sip_geolocation_id: `geo-${t}`, provider: 'telnyx', provider_endpoint_id: `ep-${t}`,
    });

    put('trunks', { owner_type: 'tenant', owner_id: t, name: 'Main', provider: 'custom', host: trunkHost(t), port: trunkPort(t), transport: 'transport-udp', registration: 0, status: 'registered' });
    put('dids', { reseller_id: 1, tenant_id: t, e164: `+1212555${String(1000 + t)}`, destination_type: 'extension', destination_id: ids.line[1001] });
    db.prepare('UPDATE tenants SET default_outbound_cid = ? WHERE id = ?').run(`+1212555${String(1000 + t)}`, t);

    const schedule = put('schedules', { tenant_id: t, name: 'Same hours', closed_type: 'extension', closed_id: ids.line[1002] });
    put('schedule_hours', { schedule_id: schedule, weekday: 1 });
    put('schedule_holidays', { schedule_id: schedule, name: 'New Year', on_date: '2027-01-01' });
    put('business_hours', { tenant_id: t, weekday: 1 });
    put('holidays', { tenant_id: t, name: 'New Year', on_date: '2027-01-01' });
    db.prepare("UPDATE tenants SET after_hours_type = 'extension', after_hours_id = ?, operator_type = 'extension', operator_id = ? WHERE id = ?").run(ids.line[1002], ids.line[1002], t);
    const pickup = JSON.stringify(['1001', '1002']);
    ids.group = put('ring_groups', { tenant_id: t, name: 'Sales', number: '600', members: pickup, max_waiting: 2, wrap_up_seconds: 10, options: JSON.stringify([{ digit: '1', label: 'Boss', dest_type: 'extension', dest_id: ids.line[1001] }]) });
    box(600);
    ids.queue = put('queues', { tenant_id: t, name: 'Support', number: '710', schedule_id: schedule, record_calls: 1 });
    put('queue_members', { queue_id: ids.queue, extension_id: ids.line[1001] });
    put('queue_members', { queue_id: ids.queue, extension_id: ids.line[1002] });
    put('conference_rooms', { tenant_id: t, number: '720', name: 'Room', pin: '1111', host_pin: '2222', wait_for_host: 1 });
    put('paging_groups', { tenant_id: t, name: 'All', number: '730', members: pickup });
    put('pickup_groups', { tenant_id: t, name: 'Desk', members: pickup, number: '1' });
    put('park_groups', { tenant_id: t, name: 'Lot', park_ext: '70', start_slot: 71, slots: 3 });
    put('call_blocks', { tenant_id: t, kind: 'number', value: '+12125559999' });
    put('call_blocks', { tenant_id: t, kind: 'anonymous' });
    put('spam_settings', { tenant_id: t, enabled: 1 });
    put('spam_numbers', { tenant_id: t, e164: '+12125558888', level: 'fraud' });
    put('recording_settings', { tenant_id: t, mode: 'all' });
    ids.ivr = put('ivrs', { tenant_id: t, name: 'Main menu', number: '700', schedule_id: schedule, timeout_dest: JSON.stringify({ dest_type: 'voicemail', dest_id: 1 }), options: JSON.stringify([
      { digit: '2', label: 'Sales', dest_type: 'ring_group', dest_id: ids.group },
      { digit: '3', label: 'Support', dest_type: 'queue', dest_id: ids.queue },
      { digit: '8', label: 'Out', dest_type: 'external', dest_value: '+12125550103' },
      { digit: '9', label: 'Names', dest_type: 'directory' },
    ]) });
    put('ai_receptionists', { tenant_id: t, name: 'Robot', number: '740', assistant_id: `assistant-${t}`, options: JSON.stringify([{ intent: 'sales', digit: '1', label: 'Sales', dest_type: 'ring_group', dest_id: ids.group }]) });
    made[t] = { ...ids, slug };
  }
  return made;
}
