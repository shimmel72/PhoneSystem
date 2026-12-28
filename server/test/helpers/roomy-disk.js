import fs from 'node:fs';

/**
 * Loaded before the watchdog by watchdog-box.js: a disk with plenty of room.
 *
 * The box stands in for everything the watchdog asks except the disk it is on,
 * so on a machine that is itself nearly full, "a healthy server" had a warning
 * in it. What is said of a full disk is tested on checkDisk, with figures.
 */
const real = fs.statfsSync;
fs.statfsSync = (...args) => {
  const st = real(...args);
  return { ...st, bavail: st.blocks, bfree: st.blocks };
};
