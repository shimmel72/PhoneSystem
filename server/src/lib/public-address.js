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
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v6 = String(ip).toLowerCase();
  if (v6.startsWith('::ffff:')) return privateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80') || v6.startsWith('ff');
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
