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

/** True when this transport is SIP over a secure WebSocket -- i.e. a WebRTC client. */
export const isWebSocket = (transport) => transport === 'transport-wss';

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
  // A WebSocket is not served by a pjsip bind at all -- it is an HTTP upgrade
  // on Asterisk's own HTTP server, which listens on 8089 (http.conf's
  // tlsbindaddr). Handing a softphone 5061 here points it at the TLS transport
  // instead, where nothing speaks WebSocket, and the app gets a connection that
  // opens and then closes with nothing in the switch's log.
  if (isWebSocket(transport)) return Number(process.env.SIP_PORT_WSS || 8089);
  return transport === 'transport-tls' ? tls : plain;
}

/**
 * The URI a WebRTC softphone opens, e.g. wss://sip.example.com:8089/ws.
 *
 * `/ws` is res_http_websocket's fixed path -- it is not configurable, and a
 * client pointed anywhere else gets a 404 from the HTTP server rather than a
 * SIP error. Empty when no registrar is configured, so a caller can tell the
 * difference between "not set up" and a wrong address.
 */
export function websocketUri() {
  const { host } = registrarHost();
  if (!host) return '';
  return `wss://${host}:${sipPort('transport-wss')}/ws`;
}

/** True when handsets are being given an encrypted transport. */
export const isEncrypted = (transport) =>
  transport === 'transport-tls' || transport === 'transport-wss';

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
