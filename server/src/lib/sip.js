import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Where Asterisk's configuration lives. Same variable the sync script uses. */
const ASTERISK_ETC = process.env.ASTERISK_ETC || '/etc/asterisk';

/**
 * How handsets reach this switch.
 *
 * One place, because two of them disagreeing means a handset provisioned with
 * settings the switch does not offer -- and the symptom of that is a phone
 * that will not register, with nothing in the log to say why, because the
 * packets never arrive on a port anybody is listening to.
 *
 * What a new phone is given is defaultTransport() below: TLS once the switch
 * has it, and UDP on 5060, which is what a stock Asterisk offers, until then. A
 * phone already issued keeps what it has. With every phone on TLS, 5060 can be
 * firewalled to the carrier so the continuous background scanning has nothing
 * to reach.
 */
const TRANSPORTS = ['transport-udp', 'transport-tcp', 'transport-tls', 'transport-wss', 'transport-udp-alt'];

/**
 * Plain UDP on a port other than 5060, for handsets behind a router whose SIP
 * ALG mangles SIP.
 *
 * A SIP ALG is a router feature that rewrites SIP passing through it, and it
 * finds SIP by port: 5060. Found on two Fanvils behind a business gateway
 * where the paged phone's answer was held back until the page was over, while
 * phones from a hosted provider on the same network paged fine -- hosted
 * providers run their handsets off 5060 for exactly this reason. Turning the
 * ALG off is the real fix and is not always possible (some gateways keep
 * inspecting 5060 with the setting off), so this is the one that does not
 * depend on the router. The trunk stays on transport-udp and 5060.
 */
export const ALT_UDP = 'transport-udp-alt';

/**
 * The protocol a transport speaks, as a provisioning template wants it:
 * udp, tcp, tls or wss. The alternate UDP port is still UDP -- a phone given
 * "udp-alt" would read it as no transport it knows, and the vendor numbering
 * (Yealink's 0/1/2, Fanvil's) keys off this.
 */
export const transportProtocol = (transport) =>
  transport === ALT_UDP ? 'udp' : String(transport || '').replace(/^transport-/, '');

/** True when this transport is SIP over a secure WebSocket -- i.e. a WebRTC client. */
export const isWebSocket = (transport) => transport === 'transport-wss';

/**
 * What a new device is issued when nobody has said.
 *
 * TLS, and not because encrypted-by-default is a nice principle: a handset on
 * UDP has no media encryption available to it *at all*. SDES carries its key
 * inside the SDP, so offering it over an unencrypted transport would send the
 * key in clear beside the audio it protects -- which is why sdesTransport()
 * refuses to, and why a UDP phone is a phone whose calls anybody on the path
 * can record. That is the default this used to ship.
 *
 * Conditional on the switch actually having a TLS transport, and that is not
 * caution -- it is the worse failure. A handset issued a transport nothing is
 * listening on cannot register at all, and reports nothing anybody can act on:
 * no error on the phone, nothing in the switch's log, a dead handset that was
 * configured correctly. Better an honest UDP line and a warning that says so.
 *
 * SIP_DEFAULT_TRANSPORT overrides both, for a deployment that has a reason.
 */
export function defaultTransport() {
  const wanted = String(process.env.SIP_DEFAULT_TRANSPORT || '').trim();
  if (TRANSPORTS.includes(wanted)) return wanted;

  // switchHasTls() answers null when it could not read the configuration at
  // all -- from a test, or a portal that is not on the same box as Asterisk.
  // Unknown is not a reason to issue a line that cannot register.
  return cachedHasTls() === true ? 'transport-tls' : 'transport-udp';
}

/*
 * switchHasTls() reads a directory of files, and this is now on the path of
 * anything that asks what port a device uses. Held briefly rather than for the
 * process: the answer changes when somebody deploys a TLS transport, and a
 * portal that had to be restarted to notice would be a worse bug than the
 * syscalls. Half a minute is longer than any burst and shorter than anybody's
 * patience after editing pjsip.conf.
 */
const TLS_CACHE_MS = 30_000;
let tlsAnswer = { at: 0, value: undefined };

function cachedHasTls() {
  const now = Date.now();
  if (tlsAnswer.value !== undefined && now - tlsAnswer.at < TLS_CACHE_MS) return tlsAnswer.value;
  tlsAnswer = { at: now, value: switchHasTls() };
  return tlsAnswer.value;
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
  // Must match the bind in [transport-udp-alt]; see ALT_UDP.
  if (transport === ALT_UDP) return Number(process.env.SIP_PORT_UDP_ALT || 5080);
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

/**
 * How the switch carries a keypress, for every endpoint on the platform.
 *
 * `auto_info` and not the PJSIP default of `rfc4733`, and the difference is
 * only visible when something goes wrong: RFC 4733 puts the tone in the RTP
 * stream, and a client that cannot do that -- react-native-webrtc has no
 * insertDTMF at all -- has no way to send a digit. Under `auto_info` the
 * switch uses RFC 4733 with anything that negotiated telephone-event in the
 * SDP, which is every desk phone, and SIP INFO with anything that did not.
 *
 * It never sends both, which matters more than it sounds. Incoming SIP INFO
 * is handled by res_pjsip_dtmf_info whatever this says -- the module checks
 * the content type and nothing else -- so a handset configured to send RFC
 * 2833 *and* INFO has both accepted, and every digit arrives twice. A PIN of
 * 4260 becomes 44226600 and is refused, which reads exactly like a wrong PIN.
 * That is why the provisioning templates set the phones to RFC 2833 alone.
 *
 * Settable because a fleet behind an SBC that strips telephone-event may need
 * `info`, and a deployment with an unusual middlebox may need `auto`. Anything
 * else is refused rather than written: Asterisk rejects an endpoint whose
 * dtmf_mode it does not recognise, so a typo here would silently take every
 * handset on the platform out of service at the next reload.
 */
const DTMF_MODES = ['rfc4733', 'inband', 'info', 'auto', 'auto_info'];

export function dtmfMode() {
  const wanted = String(process.env.DTMF_MODE || '').trim().toLowerCase();
  if (!wanted) return 'auto_info';
  if (DTMF_MODES.includes(wanted)) return wanted;
  console.warn(
    `[sip] DTMF_MODE=${wanted} is not one Asterisk accepts (${DTMF_MODES.join(', ')}) -- using auto_info`,
  );
  return 'auto_info';
}

/**
 * Which codecs an endpoint offers, and in what order.
 *
 * Order is the whole setting. PJSIP reads `allow=` as a preference list and
 * answers with the first entry both ends have, so `ulaw,alaw,opus` means "opus
 * only if the other end has nothing else" -- which is never, because every
 * phone has G.711. Opus was on every endpoint here for a year and was never
 * once used.
 *
 * Opus first, on the handset leg and on the carrier leg, because the carrier
 * takes it. What that buys is not audiophile polish: it is a codec with
 * forward error correction and a variable bitrate, on the leg that runs over
 * somebody's mobile data. G.711 loses a packet and you hear the gap.
 *
 * G.711 stays in every list, last, and that is not decoration -- it is what
 * makes this safe to turn on. A list with one codec in it can fail to
 * negotiate; a list ending in ulaw cannot.
 *
 * Deliberately *not* everywhere. Fax is a modem signal and a compressing codec
 * destroys it; a paging adapter drives an amplifier, so the artefacts come out
 * of the ceiling at volume; the AI receptionist's provider transcodes at its
 * end anyway and the extra conversion is latency in a conversation. Those
 * three are G.711 by name where they are built, not by this default.
 */
const AUDIO_CODECS = [
  'opus', 'ulaw', 'alaw', 'g722', 'g729', 'gsm', 'g726', 'g726aal2', 'ilbc', 'speex', 'slin',
  'slin16', 'slin48', 'amr', 'amrwb', 'codec2',
];

function codecPolicy(variable, fallback) {
  const wanted = String(process.env[variable] || '').trim().toLowerCase();
  if (!wanted) return fallback;

  const asked = wanted.split(',').map((c) => c.trim()).filter(Boolean);
  const unknown = asked.filter((c) => !AUDIO_CODECS.includes(c));
  if (unknown.length || !asked.length) {
    // Asterisk drops a codec it does not recognise and carries on, so a typo
    // here does not announce itself -- it quietly shortens the list, and a
    // list that ends up empty is an endpoint that negotiates no media at all
    // and fails every call after the ringing stops.
    console.warn(
      `[sip] ${variable}=${wanted} names ${unknown.length ? `codec(s) Asterisk has no name for (${unknown.join(', ')})` : 'nothing'} -- using ${fallback}`,
    );
    return fallback;
  }
  return asked.join(',');
}

/**
 * What every device created from here on offers. The column holds the real
 * value per device; this is only the default written into it.
 */
export const DEFAULT_DEVICE_CODECS = 'opus,ulaw,alaw';

/**
 * Every value this project has ever shipped as *the* device default.
 *
 * The same idea as `supersedes` on the phone templates: a row still holding a
 * default nobody chose is moved to the current one, and a row holding anything
 * else was somebody's decision and is left alone. `ulaw,alaw` is not in this
 * list and must never be -- that is the fax adapters and the paging
 * amplifiers, and putting opus on either breaks it.
 */
export const SHIPPED_DEVICE_CODECS = ['ulaw,alaw,opus', 'opus,ulaw,alaw'];

export const deviceCodecs = () => codecPolicy('DEVICE_CODECS', DEFAULT_DEVICE_CODECS);

/** What the carrier trunk offers. Telnyx takes opus; not every carrier does. */
export const trunkCodecs = () => codecPolicy('TRUNK_CODECS', 'opus,ulaw,alaw');

/**
 * What a mobile app install is given.
 *
 * Falls back to the shipped constant rather than to deviceCodecs(), so an
 * operator who puts G.711 first on their desk phones for some local reason
 * does not silently drag the app back with it. The app is the leg that runs
 * over a mobile network, which is where opus earns its keep.
 */
export const mobileCodecs = () => codecPolicy('MOBILE_CODECS', DEFAULT_DEVICE_CODECS);

/**
 * Whether the trunk accepts a T.38 re-INVITE, which decides whether fax works.
 *
 * A fax is a modem carrying data over an audio channel. Opus is a speech codec
 * that models a voice and resynthesises it, so it does to a fax what it is
 * designed to do to anything that is not speech: the tones arrive, they are
 * not the tones that were sent, and the two machines give up. There is no
 * setting that makes fax survive opus.
 *
 * T.38 is the way out: the fax stops being audio and becomes its own protocol
 * over UDPTL, negotiated by a re-INVITE, and what the audio codec was stops
 * mattering. Asterisk *rejects* that re-INVITE unless the endpoint says
 * t38_udptl=yes -- so before this, the fax ATAs configured for T.38 were
 * silently running G.711 passthrough instead, which worked only because the
 * trunk was G.711 too.
 *
 * On by default when the trunk prefers opus, because at that point it is not
 * optional. It needs the UDPTL port range open on the firewall (4000-4999 by
 * default in udptl.conf); TRUNK_T38=no is for a deployment that cannot open it
 * and would rather keep the trunk on G.711 -- see docs.
 */
export function trunkT38() {
  const wanted = String(process.env.TRUNK_T38 || '').trim().toLowerCase();
  if (wanted === 'no' || wanted === 'false') return false;
  if (wanted === 'yes' || wanted === 'true') return true;
  return trunkCodecs().split(',').includes('opus');
}

/** SRTP compulsory rather than optimistic. Set once the fleet is known good. */
/**
 * Whether a TLS handset must encrypt the audio, or is merely invited to.
 *
 * Required by default now, and the word for what it replaced is downgrade.
 * `media_encryption_optimistic=yes` means the switch offers SRTP and accepts
 * plain RTP when the phone answers with it -- so a handset provisioned for
 * clear audio gets a call that connects, sounds normal, and is not encrypted.
 * Nothing logs it. Nothing on the handset says so. The portal reported the
 * device as being on TLS the whole time, which is true and is about the
 * signalling.
 *
 * The cost of the other default is the one this used to be set to avoid: a
 * handset that genuinely cannot do SRTP now fails to negotiate media rather
 * than quietly running without it. That is the right way round -- a phone with
 * no audio is a fault somebody reports in a minute, and a call in the clear is
 * one nobody ever reports -- but it is a real cost on an estate already in
 * service, so `SRTP_REQUIRED=false` puts it back and asterisk-doctor names
 * every device the change would affect before it is made.
 *
 * Only TLS endpoints are touched. A WebRTC softphone already requires
 * DTLS-SRTP and cannot be downgraded; a UDP handset is offered no SDES at all.
 */
/**
 * How often the switch checks that a contact is still there.
 *
 * ---------------------------------------------------------------------------
 * Why an app is asked less often than a desk phone
 *
 * Qualify is an OPTIONS request and a reply, and on a desk phone that costs
 * nothing: it is plugged into a wall and a switch port. On a handset it is a
 * packet that arrives over a cellular radio, and a cellular radio does not
 * answer a packet cheaply -- it leaves idle, runs at power for several seconds
 * after the exchange is over, and only then goes back. Once a minute, all
 * night, that is a radio spending hours a day awake to say "still here" about
 * a phone that is asleep in a pocket.
 *
 * Five minutes rather than one, for apps only. What it costs is the window in
 * which the switch still believes a vanished app is reachable -- and for the
 * app that window is covered from the other side anyway: it watches for
 * exactly this traffic and rebuilds its connection when it stops, which is
 * why appQualifySeconds() is *sent to the app* in its configuration rather
 * than only written into pjsip.conf. Two halves of one number, and the app's
 * watchdog is derived from this rather than guessing at it.
 *
 * Desk phones and trunks are left at 60: nothing about them is on a battery.
 */
export function appQualifySeconds() {
  // Trimmed and length-checked before Number(), because Number('') is 0 and 0
  // is finite: `MOBILE_QUALIFY_SECONDS=` in a .env file is how people write
  // "unset", and it would otherwise clamp to the floor rather than fall back.
  const raw = String(process.env.MOBILE_QUALIFY_SECONDS ?? '').trim();
  if (!raw) return 300;

  const wanted = Number(raw);
  if (!Number.isFinite(wanted)) return 300;

  // A floor, because below about a minute this stops being a liveness check
  // and starts being the thing it is meant to avoid; and a ceiling, because a
  // switch that has not checked in ten minutes is not checking.
  return Math.min(600, Math.max(60, Math.round(wanted)));
}

/**
 * How long an app's registration is good for before it must be renewed.
 *
 * ---------------------------------------------------------------------------
 * Why this got longer once push worked
 *
 * A REGISTER is not free on a handset. JsSIP renews at about half the expiry,
 * and each renewal is a digest challenge and a second request over a cellular
 * radio -- which leaves idle, runs at power for several seconds, and only then
 * goes back. At the old ten minutes that is a wake-up every five, all night,
 * about a phone that has not moved.
 *
 * It was ten minutes because the registration was the only way the switch
 * could reach the app: let it lapse and a call had nowhere to go. That is no
 * longer true. The switch wakes the app with a push before it dials, so a
 * binding that has gone stale is recovered rather than fatal -- see
 * renderMobileWake in services/asterisk.js and services/push-provider.js.
 *
 * Half an hour, so a renewal every fifteen minutes rather than every five.
 * What it costs is nothing on WebSocket transport, which is what apps use: a
 * contact there is bound to the socket, so a handset that goes away takes its
 * contact with it when the socket closes rather than lingering until the
 * expiry. The expiry only matters for a socket that survives while the app
 * behind it does not, and qualify covers that in five minutes.
 *
 * Desk phones are untouched. Nothing about them is on a battery, and their
 * expiry is theirs to negotiate.
 */
export function appRegisterSeconds() {
  // Trimmed and length-checked before Number(), for the same reason
  // appQualifySeconds() does it: Number('') is 0 and 0 is finite, so
  // `MOBILE_REGISTER_SECONDS=` in a .env file -- which is how people write
  // "unset" -- would clamp to the floor instead of falling back.
  const raw = String(process.env.MOBILE_REGISTER_SECONDS ?? '').trim();
  if (!raw) return 1800;

  const wanted = Number(raw);
  if (!Number.isFinite(wanted)) return 1800;

  // A floor of a minute, below which renewal costs more than the binding is
  // worth; a ceiling of an hour, because a contact nothing has confirmed for
  // longer than that is being kept on trust alone.
  return Math.min(3600, Math.max(60, Math.round(wanted)));
}

export const srtpRequired = () =>
  String(process.env.SRTP_REQUIRED || 'true').toLowerCase() !== 'false';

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

/**
 * Whether this switch appears to have a TLS transport configured.
 *
 * Read from the files on disk rather than asked of Asterisk, because the
 * question is asked at boot and by a portal that may not have an AMI
 * connection yet -- and because the answer is wanted precisely on the
 * deployments where nothing is working.
 *
 * The check exists because of one specific silent failure. Apps are issued
 * TLS, a switch listens only on the transports it has been configured with,
 * and a client handed a transport nothing is listening on does not get an
 * error: it retries into a void. Nothing appears in Asterisk's log, because
 * the packets never reach a port anybody is bound to.
 *
 * Three outcomes, not two. `null` means the files could not be read at all --
 * a split deployment, a container, a developer's laptop -- and that is *not*
 * the same as "no TLS transport". Reporting a missing transport on a machine
 * that simply is not the switch would be a warning that cries wolf on every
 * boot, and a warning nobody believes is worse than none.
 */
export function switchHasTls() {
  const dirs = [
    path.join(ASTERISK_ETC, 'pjsip.d'),
    ASTERISK_ETC,
  ];
  let sawAnything = false;
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.conf'));
    } catch {
      continue;
    }
    sawAnything = true;
    for (const name of names) {
      let text;
      try {
        text = fs.readFileSync(path.join(dir, name), 'utf8');
      } catch {
        continue;
      }
      // A transport section whose protocol is tls, ignoring commented lines --
      // the shipped file has both a live [transport-tls] and a commented
      // [transport-tcp], and a naive search would find either.
      const live = text
        .split('\n')
        .filter((l) => !/^\s*[;#]/.test(l))
        .join('\n');
      if (/^\s*protocol\s*=\s*tls\s*$/im.test(live)) return true;
    }
  }
  return sawAnything ? false : null;
}

/**
 * Whether the switch is set up to take a browser phone, with the same three
 * answers as switchHasTls(): true, false, or null when the files cannot be
 * read from here (a portal on another machine from Asterisk).
 *
 * A browser phone needs two things the switch is not given by the portal:
 * Asterisk's own HTTP server listening with TLS (http.conf: tlsenable = yes
 * and a tlsbindaddr), and a pjsip transport with protocol = wss. Both are the
 * files in deploy/asterisk that the mobile app already needs. Either missing
 * is a browser that cannot connect and a switch log with nothing in it, so
 * the Settings page asks this and says which is missing rather than leaving
 * somebody to find out by pressing Connect.
 *
 * `missing` names what is absent, in words, for the page to show.
 */
export function switchWebSocketReady() {
  const live = (text) => text.split('\n').filter((l) => !/^\s*[;#]/.test(l)).join('\n');
  let http = null;
  try {
    http = live(fs.readFileSync(path.join(ASTERISK_ETC, 'http.conf'), 'utf8'));
  } catch {
    // Unreadable or absent: decided below together with the transport.
  }
  const transport = switchHasTransport('transport-wss');
  let sawEtc = true;
  try {
    fs.readdirSync(ASTERISK_ETC);
  } catch {
    sawEtc = false;
  }
  if (!sawEtc) return { ready: null, missing: [] };
  const missing = [];
  const httpTls =
    http !== null &&
    /^\s*enabled\s*=\s*yes\s*$/im.test(http) &&
    /^\s*tlsenable\s*=\s*yes\s*$/im.test(http) &&
    /^\s*tlsbindaddr\s*=\s*\S+/im.test(http);
  if (!httpTls) missing.push('Asterisk\u2019s HTTP server is not listening with TLS (/etc/asterisk/http.conf)');
  if (transport === false) missing.push('there is no [transport-wss] in the pjsip configuration');
  return { ready: missing.length === 0, missing };
}

/**
 * Whether the switch's configuration defines a transport by this name, with
 * the same three answers as switchHasTls(): true, false, or null when the
 * files cannot be read from here. An endpoint naming a transport that does
 * not exist fails to load, and its phone cannot register -- so the portal
 * refuses to assign one the switch is known not to have.
 */
export function switchHasTransport(name) {
  const dirs = [path.join(ASTERISK_ETC, 'pjsip.d'), ASTERISK_ETC];
  const header = new RegExp(`^\\s*\\[${name.replace(/[-]/g, '\\-')}\\]`, 'm');
  let sawAnything = false;
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.conf'));
    } catch {
      continue;
    }
    sawAnything = true;
    for (const file of names) {
      let text;
      try {
        text = fs.readFileSync(path.join(dir, file), 'utf8');
      } catch {
        continue;
      }
      const live = text.split('\n').filter((l) => !/^\s*[;#]/.test(l)).join('\n');
      if (header.test(live)) return true;
    }
  }
  return sawAnything ? false : null;
}

/**
 * Whether the switch has been told about this SIP account yet.
 *
 * ---------------------------------------------------------------------------
 * The gap this closes
 *
 * Nothing in the portal pushes to Asterisk. Endpoints and credentials reach
 * the switch only when scripts/sync-asterisk.mjs writes them, from cron or by
 * hand -- see docs/deploy-centos10.md 7.5, which says it in as many words.
 *
 * For a desk phone that is a step somebody takes while setting the phone up.
 * For the app it is a trap, because the app provisions itself: signing in
 * mints a device row with a brand new sip_username and password, and hands
 * them straight to a handset that immediately tries to register with them.
 * Until the sync runs, that account exists in the portal's database and
 * nowhere else.
 *
 * Worse on reinstall. The install id lives in the keychain, so deleting the
 * app loses it, and the next sign-in is a *new* install -- new username, new
 * password, unknown to the switch again. Which makes "delete the app, install
 * the new build, test" -- exactly what somebody does when they are chasing a
 * bug -- a loop that cannot succeed.
 *
 * None of it is visible from the handset: registration fails, or flaps, or
 * calls fail the moment they are placed, and every screen in the portal says
 * the line is fine.
 *
 * Returns null when the answer is unknowable rather than guessing at it: a
 * portal on a different host from the switch cannot read these files, and a
 * warning that fires on every sign-in of a correctly split deployment would
 * be worse than none.
 * ---------------------------------------------------------------------------
 */
export function switchKnowsEndpoint(sipUsername) {
  if (!sipUsername) return null;

  let names;
  try {
    names = fs.readdirSync(path.join(ASTERISK_ETC, 'pjsip.d')).filter((n) => n.endsWith('.conf'));
  } catch {
    // No generated directory to read: either not this host, or the sync has
    // never run at all. The second is worth saying, but this cannot tell them
    // apart, and only the caller knows whether it is looking at its own switch.
    return null;
  }
  if (names.length === 0) return null;

  // The section header, not a bare mention: `[acme-app-x1]` is the endpoint,
  // while the same text appears in `auth=` and `aors=` lines that a substring
  // search would find in a file that had only half been written.
  const header = new RegExp(`^\\s*\\[${escapeRegExp(sipUsername)}\\]\\s*$`, 'm');
  for (const name of names) {
    try {
      if (header.test(fs.readFileSync(path.join(ASTERISK_ETC, 'pjsip.d', name), 'utf8'))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * ICE servers for a WebRTC client.
 *
 * STUN alone is not enough, and the omission is worth being loud about: mobile
 * networks sit behind carrier-grade NAT, so without a TURN relay a meaningful
 * share of calls connect and then carry no audio in one or both directions.
 * That reads as a codec or firewall fault and is neither.
 *
 * TURN_URL says where the relay is, and may name several (one that answers on
 * port 443 as well, say), separated by commas. With TURN_SECRET each phone is
 * given a password of its own that runs out, which is what
 * deploy/turn/install-turn.sh sets a relay up for; TURN_USERNAME and
 * TURN_PASSWORD are one fixed pair for everybody, for a relay that works that
 * way.
 *
 * Here rather than in a route because two endpoints now hand a softphone its
 * settings -- /api/app/sip-credentials and /api/mobile/config -- and two copies
 * of "where do you relay media" is one of them silently pointing half a fleet
 * at a relay that does not exist.
 */
export function iceServers({ who = 'phone', days = 1 } = {}) {
  const { host } = registrarHost();
  const servers = [];

  const stun = process.env.STUN_URL || (host ? `stun:${host}:3478` : '');
  if (stun) servers.push({ urls: stun });

  // One entry an address, each with a single string: that is the shape the
  // apps already read.
  const relays = turnUrls();
  if (relays.length) {
    const pass = process.env.TURN_SECRET
      ? turnPassword(process.env.TURN_SECRET, { who, days })
      : { username: process.env.TURN_USERNAME || '', credential: process.env.TURN_PASSWORD || '' };
    for (const urls of relays) servers.push({ urls, ...pass });
  }
  return servers;
}

/**
 * How long a phone app's relay password lasts, in days. The app asks for its
 * settings when it is opened, and one that is never closed must not lose its
 * sound; the browser phone asks every hour and gets a day.
 */
export const APP_RELAY_DAYS = 30;

/** The relay's addresses, as TURN_URL lists them. */
export const turnUrls = (value = process.env.TURN_URL) => String(value || '').split(/[\s,]+/).filter(Boolean);

/**
 * A name and password the relay can check without being told about them: the
 * name says when they end, and the password is that name signed with the
 * secret both sides hold (coturn's `use-auth-secret`).
 *
 * A call that is up when they end goes on: the relay looks at the time when a
 * phone asks for an address, not while it uses one.
 */
export function turnPassword(secret, { who = 'phone', days = 1, now = Date.now() } = {}) {
  const username = `${Math.floor(now / 1000) + Math.round(days * 86400)}:${who}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}
