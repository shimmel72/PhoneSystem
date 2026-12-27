import net from 'node:net';
import os from 'node:os';

/** An address that means "this machine". */
export const LOOPBACK = /^(localhost|127\.|::1$|\[::1\]$)/i;

/** This machine's own addresses. Link-local ones are left out: nothing is reached by one without saying which card. */
export const ownAddresses = () =>
  [...new Set(Object.values(os.networkInterfaces()).flat().map((i) => i.address).filter((a) => net.isIP(a) && !/^(fe80:|169\.254\.)/i.test(a)))].sort();
