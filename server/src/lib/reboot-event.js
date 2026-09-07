/**
 * What to put in the Event header to make a phone reboot and re-read.
 *
 * ---------------------------------------------------------------------------
 * A NOTIFY carries no configuration
 *
 * It tells a handset that something changed. The phone then fetches from
 * wherever it was already told to look, which is why this does nothing at all
 * for a device that has never provisioned -- that one does not know where to
 * look, and is not registered to be told.
 *
 * So "reboot the phone" is really two things happening in order: the phone
 * restarts, and on the way back up it asks the provisioning server for its
 * file. The restart is the part this decides.
 * ---------------------------------------------------------------------------
 *
 * `check-sync` on its own is what every vendor here implements, and whether it
 * reboots the handset is a *setting on the handset*. On Yealink that setting
 * (`sip.notify_reboot_enable`) defaults to reboot, so plain check-sync usually
 * restarts one; on Polycom and Grandstream the equivalent defaults to "re-read
 * without restarting" on most firmware. That difference is invisible from
 * here: every one of them answers the NOTIFY the same way whatever it then
 * does, so a button that sends plain check-sync and calls itself Reboot is
 * telling three quarters of a fleet something that is not true of them.
 *
 * `check-sync;reboot=true` is the parameter Yealink, Fanvil and Snom document
 * for "restart regardless of that setting". It is the difference between a
 * button that works and one that works on the phones whose defaults happen to
 * suit it.
 *
 * Vendors that do not document the parameter are sent plain `check-sync`
 * rather than a guess. A phone reaching an Event header it does not understand
 * does not report an error -- it answers 200 and does nothing, which from this
 * end is identical to success -- so an invented parameter would turn a button
 * that half works into one that appears to work and never does. What those
 * handsets do instead is their own setting's business, and `rebootIsCertain()`
 * below is what lets the portal say so rather than claim a restart it cannot
 * promise.
 */

/**
 * Lower-cased vendor names whose firmware documents the `reboot=true`
 * parameter on a check-sync NOTIFY.
 *
 * Snom is listed although this platform ships no Snom template: a reseller may
 * add one, `vendor` is free text on a model they write themselves, and the
 * cost of being right about a make nobody has added yet is a word in a set.
 */
const REBOOT_PARAMETER = new Set(['yealink', 'fanvil', 'snom']);

const key = (vendor) => String(vendor ?? '').trim().toLowerCase();

/** The Event header value to send to a phone of this make. */
export function rebootEvent(vendor) {
  return REBOOT_PARAMETER.has(key(vendor)) ? 'check-sync;reboot=true' : 'check-sync';
}

/**
 * Whether the handset will restart because it was told to, rather than because
 * of how it happens to be configured.
 *
 * The portal reports what it sent, never what the phone did with it -- a
 * handset with check-sync switched off answers 200 and ignores it, and there
 * is no way to tell that apart from a restart at this end. This is what makes
 * the difference sayable: certain for the makes that take the parameter, and
 * "if the phone is set to" for the rest.
 */
export function rebootIsCertain(vendor) {
  return REBOOT_PARAMETER.has(key(vendor));
}

/**
 * What to tell the person who pressed the button.
 *
 * Here rather than in the route because every sentence in it is a promise
 * about a handset, and the rules for which promise may be made are the ones
 * above. It is also the only way the `note` below is covered by a test: the
 * simulated switch never fails, so nothing reachable from a route test ever
 * produces one, and an unwritten note is invisible in exactly the way the
 * fault it describes is.
 */
export function tellPhoneMessage({ label, vendor, restart, result }) {
  let message = result.message;

  // What was sent, never what the phone did with it. A handset with check-sync
  // switched off answers 200 and ignores it, which looks identical from here.
  if (result.success && restart) {
    message = rebootIsCertain(vendor)
      ? `Told ${label} to restart and fetch its configuration. It will be gone for a minute `
        + 'or so, and any call on it has just been dropped.'
      : `Told ${label} to fetch its configuration. Whether it restarts is a setting on the `
        + `phone — ${vendor || 'this make'} does not take the instruction over SIP, so if it comes `
        + 'back holding the old settings it has to be restarted from its own web interface.';
  } else if (result.success) {
    message =
      `Told ${label} to check for a new configuration. Whether it reboots depends on `
      + 'the phone: check-sync has to be enabled on it, and most reboot only when something changed.';
  }

  // Appended rather than replacing the message. The phone was told, which is
  // what somebody pressed the button for; the switch separately needs one line
  // adding to a file, or this comes back at the next Asterisk restart.
  return result.note ? `${message} ${result.note}` : message;
}
