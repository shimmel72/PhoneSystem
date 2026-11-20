import fs from 'node:fs';
import path from 'node:path';
import { StripeDriver, ProcessorError, WEBHOOK_EVENTS, keyKind } from '../../server/src/services/payment-processor.js';
import { baseAddress, describeSetup, inspectSetup, webhookUrl } from '../../server/src/services/stripe-setup.js';

/**
 * Setting card payments up, as a thing that can be tested.
 *
 * The script beside this (scripts/stripe-setup.mjs) is the terminal: it
 * asks and prints. Everything it decides is here, given the answers as
 * functions, so the whole conversation -- including what must never appear
 * in it -- runs in the test suite against a stand-in for the processor.
 *
 * The rule the design follows: a key and a signing secret go from the
 * person or the processor into server/.env and nowhere else. Not into an
 * argument (those are in the shell's history and the process list), not
 * onto the screen, not into a log, not into an error message. What is
 * printed about one is its kind and whether it works.
 */

/**
 * Sets values in an environment file, leaving everything else as it was.
 *
 * A key that is already assigned is changed where it is -- the last
 * assignment, which is the one dotenv reads. One that is only there as a
 * commented placeholder (`#STRIPE_SECRET_KEY=`, as the template ships it)
 * takes the placeholder's place, so it lands under the comment that
 * explains it. Otherwise it is added at the end.
 *
 * Written beside the file and moved into place, so a crash halfway leaves
 * the old file rather than half of a new one. The file keeps its owner and
 * its mode -- the portal's service account has to go on being able to read
 * it -- and a new file is readable by its owner alone.
 */
export function updateEnvFile(file, values) {
  const exists = fs.existsSync(file);
  const text = exists ? fs.readFileSync(file, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const changed = [];

  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue;
    if (/[\r\n]/.test(value)) throw new Error(`${key} has a line break in it`);
    // Quoted only when it has to be: a value with a # or a space in it is
    // cut short by dotenv otherwise.
    const written = /[\s#"']/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value;
    const line = `${key}=${written}`;
    const active = new RegExp(`^\\s*${key}\\s*=`);
    const placeholder = new RegExp(`^\\s*#\\s*${key}\\s*=`);
    let at = lines.findLastIndex((l) => active.test(l));
    if (at === -1) at = lines.findLastIndex((l) => placeholder.test(l));
    if (at !== -1 && lines[at] === line) continue;
    if (at === -1) lines.push(line);
    else lines[at] = line;
    changed.push(key);
  }
  if (!changed.length) return { changed, file };

  const stat = exists ? fs.statSync(file) : null;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, lines.join(eol) + eol, { mode: stat ? stat.mode & 0o777 : 0o600 });
  try {
    if (stat) {
      fs.chmodSync(tmp, stat.mode & 0o777);
      try {
        fs.chownSync(tmp, stat.uid, stat.gid);
      } catch {
        // Not root, and not the owner: the file would change hands. Better
        // to stop than leave the portal unable to read its own settings.
        if (fs.statSync(tmp).uid !== stat.uid) throw new Error(`${file} belongs to another user. Run this with sudo.`);
      }
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { changed, file };
}

/** Whether anybody on the machine can read the file the keys are in. */
export function envFileExposure(file) {
  if (!fs.existsSync(file)) return '';
  const mode = fs.statSync(file).mode & 0o777;
  return mode & 0o004 ? `${file} is readable by every user on this machine (mode ${mode.toString(8)}). It holds the keys: run  sudo chmod o-r ${file}` : '';
}

const driverFor = (key, env) => new StripeDriver({ secretKey: key, ...(env.STRIPE_API_URL ? { apiUrl: env.STRIPE_API_URL } : {}) });

/**
 * The setup itself.
 *
 *   fileEnv   what server/.env holds now
 *   env       the process environment, for a value supplied that way
 *   io        { say, askSecret, ask, confirm } -- the terminal
 *   save      (values) => { changed }  -- writes the environment file
 *
 * Returns { ok, saved, report }. Nothing it says contains a key or secret.
 */
export async function runSetup({ fileEnv = {}, env = process.env, io, save, rotate = false, makeDriver = driverFor }) {
  const { say } = io;
  const toSave = {};
  const from = (name) => String(fileEnv[name] ?? '').trim() || String(env[name] ?? '').trim();
  const apiEnv = { STRIPE_API_URL: from('STRIPE_API_URL') };

  // ---- 1. the portal's own address -------------------------------------
  let base = baseAddress({ PUBLIC_BASE_URL: from('PUBLIC_BASE_URL') });
  while (!base.ok) {
    say(base.problem);
    const typed = (await io.ask('The portal\'s public address (https://portal.example.com): ')).trim();
    if (!typed) return { ok: false, saved: [], reason: 'No address given. Nothing was changed.' };
    base = baseAddress({ PUBLIC_BASE_URL: typed });
    if (base.ok) toSave.PUBLIC_BASE_URL = base.value;
  }
  say(`Address:  ${base.value}`);

  // ---- 2. the key ------------------------------------------------------
  let key = rotate ? '' : from('STRIPE_SECRET_KEY');
  let driver;
  for (let tries = 0; ; tries++) {
    if (!key) {
      key = (await io.askSecret('Stripe secret key (sk_… or a restricted rk_… key). Typing is hidden: ')).trim();
      if (!key) return { ok: false, saved: [], reason: 'No key given. Nothing was changed.' };
    }
    const kind = keyKind(key);
    let problem = '';
    if (kind.kind === 'publishable') problem = 'That is the publishable key (pk_…). It cannot take a payment. The secret key is the one beside it, under "Secret key".';
    else if (!kind.usable) problem = 'That does not look like a Stripe key. It starts sk_test_, sk_live_, rk_test_ or rk_live_.';
    else {
      driver = makeDriver(key, apiEnv);
      try {
        const { livemode } = await driver.checkKey();
        say(`Key:      ${kind.kind} key, accepted by Stripe — ${livemode ? 'LIVE mode: real cards, real money' : 'test mode (sandbox): no real money moves'}`);
        break;
      } catch (err) {
        if (err instanceof ProcessorError && err.status === 401) problem = 'Stripe does not recognise that key. It may have been rolled, or copied with a character missing.';
        else if (err instanceof ProcessorError && err.retryable) return { ok: false, saved: [], reason: 'Stripe could not be reached from this server (api.stripe.com). Nothing was changed.' };
        else problem = `Stripe refused the key: ${err.message}`;
      }
    }
    say(problem);
    if (tries >= 2 || !io.interactive) return { ok: false, saved: [], reason: 'No working key. Nothing was changed.' };
    key = '';
  }
  if (key !== String(fileEnv.STRIPE_SECRET_KEY ?? '').trim()) toSave.STRIPE_SECRET_KEY = key;

  try {
    const account = await driver.account();
    say(`Account:  ${account.name || account.id}${account.charges_enabled ? ', charges enabled' : ''}`);
    if (!account.charges_enabled && keyKind(key).mode === 'live') {
      say('          Stripe has not enabled charges on this account yet. Finish activating it in the dashboard; until then live payments are refused.');
    }
  } catch {
    // A restricted key usually cannot read the account. Nothing depends on it.
  }

  // ---- 3. the webhook --------------------------------------------------
  let secret = rotate ? '' : from('STRIPE_WEBHOOK_SECRET');
  const url = webhookUrl(base.value);
  if (base.local) {
    say(`Webhook:  skipped — ${base.value} is a private address Stripe cannot reach. Payments are still recorded when the customer comes back to the portal.`);
  } else {
    let endpoints = null;
    try {
      endpoints = (await driver.listWebhooks()).filter((e) => e.url.replace(/\/+$/, '') === url);
    } catch (err) {
      if (!(err instanceof ProcessorError && err.status === 403)) throw err;
    }

    if (endpoints === null) {
      // A restricted key that may not manage webhooks. The one made by hand
      // in the dashboard is used, and its secret has to be pasted.
      say('Webhook:  this key may not manage webhooks, so the one in the Stripe dashboard is used.');
      say(`          It must point at ${url}`);
      if (!secret) secret = (await io.askSecret('Its signing secret (whsec_…). Typing is hidden: ')).trim();
    } else if (!endpoints.length) {
      const made = await driver.createWebhook({ url });
      secret = made.secret;
      say(`Webhook:  created at Stripe for ${url}`);
    } else {
      const endpoint = endpoints.find((e) => e.status === 'enabled') ?? endpoints[0];
      const missing = endpoint.events.includes('*') ? [] : WEBHOOK_EVENTS.filter((e) => !endpoint.events.includes(e));
      say(`Webhook:  Stripe already has one for ${url}${endpoint.status === 'enabled' ? '' : ' (disabled)'}`);
      // A secret is shown once, when its webhook is made. With none saved
      // here there are two ways to have one: paste the one from the
      // dashboard, or make a fresh webhook and keep what it comes with.
      const replace =
        !secret || endpoint.status !== 'enabled'
          ? await io.confirm(
              secret
                ? '          It is disabled. Replace it with a new one?'
                : '          Its signing secret is not saved here, and Stripe shows a secret only once. Replace it with a new webhook? (No, to paste the existing secret instead.)',
              true,
            )
          : false;
      if (replace) {
        const made = await driver.createWebhook({ url });
        for (const old of endpoints) await driver.deleteWebhook(old.id);
        secret = made.secret;
        say('          Replaced: a new webhook was made and the old one removed.');
      } else {
        if (!secret) secret = (await io.askSecret('Its signing secret (whsec_…). Typing is hidden: ')).trim();
        if (missing.length) {
          say(`          It is not sent: ${missing.join(', ')}`);
          if (await io.confirm('          Add those events to it?', true)) {
            await driver.updateWebhook(endpoint.id, { events: [...new Set([...endpoint.events, ...missing])] });
            say('          Added.');
          }
        }
        if (endpoints.length > 1) say(`          There are ${endpoints.length} webhooks for this address. Only one can match the saved secret: delete the others in the dashboard.`);
      }
    }

    if (secret && !/^whsec_/.test(secret)) {
      say('          That is not a signing secret (it starts whsec_). Nothing was saved for it.');
      secret = '';
    }
    if (secret && secret !== String(fileEnv.STRIPE_WEBHOOK_SECRET ?? '').trim()) toSave.STRIPE_WEBHOOK_SECRET = secret;
    if (!secret) say('          No signing secret is saved. Payments are recorded when a customer returns to the portal, but not for one who closes the tab, nor refunds or disputes made at Stripe.');
  }

  // Left "none" from an earlier decision, it would keep cards off with
  // everything else in place.
  if (/^(none|off|false|0)$/i.test(from('PAYMENT_PROVIDER'))) {
    if (await io.confirm('PAYMENT_PROVIDER is "none", which keeps card payments off. Turn them on?', true)) toSave.PAYMENT_PROVIDER = 'stripe';
  }

  // ---- 4. write, and look again ---------------------------------------
  const { changed } = save(toSave);
  say('');
  say(changed.length ? `Saved to the environment file: ${changed.join(', ')}` : 'Nothing needed saving: the environment file already had it.');

  const report = await inspectSetup({ env: { ...fileEnv, ...toSave, ...apiEnv }, driver });
  return { ok: !report.problems.length, saved: changed, report };
}

export { describeSetup, inspectSetup };
