/**
 * How handsets reach this switch.
 *
 * One place, because two of them disagreeing means a handset provisioned with
 * settings the switch does not offer -- and the symptom of that is a phone
 * that will not register, with nothing in the log to say why, because the
 * packets never arrive on a port anybody is listening to.
 *
 * The default is deliberately UDP on 5060. That is what a stock Asterisk
 * offers and changing the default under an existing deployment would
 * un-register every phone on it. A new deployment should set
 * SIP_DEFAULT_TRANSPORT=transport-tls before issuing its first device: on TLS
 * the signalling is encrypted, and 5060 can then be firewalled to the carrier
 * so the continuous background scanning has nothing to reach.
 */
const TRANSPORTS = ['transport-udp', 'transport-tcp', 'transport-tls', 'transport-wss'];

export function defaultTransport() {
  const wanted = String(process.env.SIP_DEFAULT_TRANSPORT || 'transport-udp').trim();
  return TRANSPORTS.includes(wanted) ? wanted : 'transport-udp';
}

/**
 * The port a handset should be given for a transport.
 *
 * Configurable because moving handsets off 5060 is worth doing on its own --
 * essentially all SIP scanning is aimed at that one port, so a switch
 * listening elsewhere stops being found. It is not a security control by
 * itself and does not replace credentials or TLS; it removes the noise that
 * hides real events in the log.
 */
export function sipPort(transport = defaultTransport()) {
  const tls = Number(process.env.SIP_PORT_TLS || 5061);
  const plain = Number(process.env.SIP_PORT_UDP || 5060);
  return transport === 'transport-tls' || transport === 'transport-wss' ? tls : plain;
}

/** True when handsets are being given an encrypted transport. */
export const isEncrypted = (transport) =>
  transport === 'transport-tls' || transport === 'transport-wss';
