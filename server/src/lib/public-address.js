import dns from 'node:dns';
import net from 'node:net';

/**
 * Whether an address is somewhere the portal must never be made to fetch:
 * this machine, a private network, the cloud provider's metadata service,
 * multicast. Used wherever an account types in an address that the server
 * then contacts (an identity provider, a webhook), because otherwise the
 * portal could be pointed at its own internal services and made to read them.
 */
export function privateAddress(ip) {
  const text = String(ip ?? '').replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(text)) return privateV4(text);
  if (!net.isIPv6(text)) return true; // not an address at all: refuse rather than guess
  const g = expandV6(text);
  const embedded = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible) and ::ffff:0:a.b.c.d
  // (translated) all reach the IPv4 address inside them, however written.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    if (g[5] === 0 && g[6] === 0 && g[7] <= 1) return true; // :: and ::1
    return privateV4(embedded());
  }
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return privateV4(embedded());
  // Ways of reaching IPv4 through a translator or a tunnel, which could be
  // anywhere: refused whole rather than unpicked.
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64
  if (g[0] === 0x2002) return true; // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // link and site local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

function privateV4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0) || a >= 224;
}

/** Eight 16-bit numbers from any IPv6 spelling, dotted tail included. */
function expandV6(text) {
  let t = text.toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(t);
  if (dotted) {
    const [a, b, c, d] = dotted[1].split('.').map(Number);
    t = t.slice(0, -dotted[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = t.split('::');
  const h = head ? head.split(':') : [];
  const tl = tail !== undefined && tail ? tail.split(':') : [];
  const fill = t.includes('::') ? Array(8 - h.length - tl.length).fill('0') : [];
  return [...h, ...fill, ...tl].map((x) => parseInt(x || '0', 16));
}

/**
 * A DNS lookup for node's http/https `lookup` option that refuses a private
 * answer. Checking the name once and then connecting separately leaves a gap
 * (the name can answer differently the second time); checking the address
 * actually connected to does not.
 */
export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options?.family ?? 4 }];
    if (!list.length || list.some((a) => privateAddress(a.address))) {
      const refused = new Error('That address is not on the public internet.');
      refused.code = 'EPRIVATEADDRESS';
      return callback(refused);
    }
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}
