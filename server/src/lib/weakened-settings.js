/**
 * Lines in server/.env that make phones less private than the portal would by
 * itself, for the doctor to say out loud.
 *
 * server/.env.example used to ship two of them, switched on, and the setup
 * guide says to copy that file: so a server set up by the book gave every new
 * phone an unencrypted line, on a switch that could encrypt it, because of a
 * setting nobody had chosen. The example no longer does. A server already set
 * up keeps the lines it has, because some have a reason for them and phones in
 * service depend on them -- so they are pointed out and never overridden.
 *
 * `hasTls` is whether the switch has an encrypted way in: true, false, or null
 * when that cannot be read. `tlsPhones` is how many phones use it.
 */
export function weakenedSettings({ env = process.env, hasTls = null, tlsPhones = 0 } = {}) {
  const found = [];
  const transport = String(env.SIP_DEFAULT_TRANSPORT ?? '').trim();
  if (['transport-udp', 'transport-tcp', 'transport-udp-alt'].includes(transport)) {
    found.push({
      setting: 'SIP_DEFAULT_TRANSPORT',
      detail:
        `SIP_DEFAULT_TRANSPORT=${transport} is set, so every new phone is given an unencrypted line` +
        (hasTls === true
          ? ', though this switch can encrypt it -- older copies of server/.env.example set this for everybody'
          : ', and will be after the switch is set up to encrypt it (it is not yet, as far as can be read from here)'),
      fix:
        'Unless you chose it on purpose, take the line out of server/.env and restart the portal: new phones are then ' +
        'encrypted wherever the switch allows it. Phones already in service keep the line they were given.',
    });
  }
  if (String(env.SRTP_REQUIRED ?? '').trim().toLowerCase() === 'false') {
    found.push({
      setting: 'SRTP_REQUIRED',
      detail:
        'SRTP_REQUIRED=false is set, so a phone on an encrypted line may still send its audio in the clear, and nothing ' +
        `reports it when one does${tlsPhones ? ` (${tlsPhones} phone(s) on TLS now)` : ''}`,
      fix:
        'Take the line out of server/.env, restart the portal, and run the sync, to insist on encrypted audio. Try one ' +
        'phone first: any that then has no audio was never encrypting it.',
    });
  }
  return found;
}
