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

/**
 * Whether the switch offers SDES media encryption to a device on this
 * transport, and whether it insists.
 *
 * Two generators have to agree about this: pjsip.conf decides what the switch
 * offers, and a provisioning template decides what the handset is configured
 * to answer with. Both used to work it out for themselves, which is a
 * disagreement waiting to happen -- and the disagreement is silent in the
 * direction that matters. A phone provisioned for plain RTP, answering an
 * optimistic SDES offer, gets a call that connects and is not encrypted;
 * nothing logs it and nothing on the handset says so.
 *
 * SDES only on TLS, deliberately: the media key travels inside the SDP, so on
 * an unencrypted transport it would be sent in clear beside the audio it is
 * meant to protect.
 */
export const sdesTransport = (transport) => String(transport ?? '').includes('tls');

/** SRTP compulsory rather than optimistic. Set once the fleet is known good. */
export const srtpRequired = () => String(process.env.SRTP_REQUIRED || '').toLowerCase() === 'true';

/**
 * The address a handset registers to, reduced to something a phone can parse.
 *
 * A SIP client wants a *host* in this field, and it builds the URI itself. Give
 * it anything else -- `sip:pbx.example.com`, `pbx.example.com:5060`,
 * `https://pbx.example.com/`, a trailing slash, a stray quote -- and it fails
 * at the URI it constructs rather than at the field you typed, which is why
 * the error reads
 *
 *   Unable to create proxy address
 *
 * and names nothing you can search for. The credentials panel was printing
 * SIP_REGISTRAR_HOST exactly as configured, so a value in any of those shapes
 * became instructions that cannot work -- with correct credentials, and
 * nothing in the switch's log, because the handset never got far enough to
 * send a packet.
 *
 * So it is normalised once, here, and the parts that were thrown away are
 * reported rather than silently dropped: an operator who wrote a port meant
 * something by it and should be told where ports actually come from.
 */
const HOSTNAME = /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

export function parseRegistrarHost(raw) {
  const dropped = [];
  let value = String(raw ?? '').trim();
  if (!value) return { host: '', port: null, dropped, problem: null };

  // Quotes survive some ways of setting an environment variable, and a quote
  // in a hostname is a URI that will not parse.
  const unquoted = value.replace(/^["']|["']$/g, '').trim();
  if (unquoted !== value) dropped.push('surrounding quotes');
  value = unquoted;

  const scheme = /^(sips?|https?|wss?):(\/\/)?/i.exec(value);
  if (scheme) {
    dropped.push(`the "${scheme[0]}" scheme -- a handset builds the URI itself`);
    value = value.slice(scheme[0].length);
  }

  // Anything after a path separator, a URI parameter or a header. None of
  // them belong in a host field and all of them break the parse.
  const tail = value.search(/[/;?]/);
  if (tail >= 0) {
    dropped.push(`everything from "${value[tail]}" onwards`);
    value = value.slice(0, tail);
  }

  const at = value.lastIndexOf('@');
  if (at >= 0) {
    dropped.push('a user part before "@" -- the SIP username is its own field');
    value = value.slice(at + 1);
  }

  // A port, which is deliberately not honoured: ports differ per transport
  // (5060 plain, 5061 TLS) and SIP_PORT_UDP / SIP_PORT_TLS are what the rest
  // of the portal reads. Taking one from here would give a TLS handset the
  // plain port and look like a working configuration.
  let port = null;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  if (bracketed) {
    value = `[${bracketed[1]}]`;
    port = bracketed[2] ? Number(bracketed[2]) : null;
  } else if ((value.match(/:/g) || []).length === 1) {
    const [h, p] = value.split(':');
    if (/^\d+$/.test(p)) {
      value = h;
      port = Number(p);
    }
  } else if (value.includes(':')) {
    // A bare IPv6 literal. Valid as a host, but a phone needs the brackets.
    dropped.push('missing brackets around an IPv6 literal');
    value = `[${value}]`;
  }
  if (port !== null) {
    dropped.push(`the port :${port} -- set SIP_PORT_UDP or SIP_PORT_TLS instead, since they differ per transport`);
  }

  const bare = value.replace(/^\[|\]$/g, '');
  // All-numeric labels are an address, not a name -- nobody registers to a
  // host called "203.0.113.999". So a dotted-quad shape has to be a valid
  // one, even though the hostname grammar would accept it and let a phone
  // fail later at DNS instead.
  const numericOnly = /^[\d.]+$/.test(value);
  const validIPv4 = IPV4.test(value) && value.split('.').every((o) => Number(o) <= 255);
  const looksLikeHost = numericOnly
    ? validIPv4
    : HOSTNAME.test(value) || (value.startsWith('[') && /^[0-9a-fA-F:.]+$/.test(bare));

  if (!looksLikeHost) {
    return {
      host: '',
      port,
      dropped,
      problem: `"${String(raw).trim()}" is not a hostname or IP address`,
    };
  }

  return {
    host: value,
    port,
    dropped,
    problem: dropped.length
      ? `SIP_REGISTRAR_HOST is "${String(raw).trim()}"; handsets are being given "${value}" after removing ${dropped.join(', ')}`
      : null,
  };
}

/** The configured registrar, normalised. Empty host when it is not set. */
export const registrarHost = () => parseRegistrarHost(process.env.SIP_REGISTRAR_HOST);
