import { StripeDriver, ProcessorError, WEBHOOK_EVENTS, WEBHOOK_PATH, keyKind } from './payment-processor.js';

/**
 * Whether card payments are really set up -- asked of the processor, not
 * read off the settings.
 *
 * A key in server/.env proves that somebody pasted something. It does not
 * prove the processor accepts it, that the account behind it may take
 * payments, or that the processor has anywhere to send its notices. Each of
 * those is a way for cards to look on and not work, and each is one request
 * to find out.
 *
 * No database and no Express here, on purpose: the setup script runs this
 * from a fresh checkout, and the portal runs it behind a button. It reads
 * the environment it is handed and returns what it found. It never returns,
 * logs or throws a key or a signing secret -- only what kind each is and
 * whether it works.
 */

const trim = (v) => String(v ?? '').trim();

/** The portal's public address, and what is wrong with it for this purpose. */
export function baseAddress(env = process.env) {
  const value = trim(env.PUBLIC_BASE_URL).replace(/\/+$/, '');
  if (!value) return { value: '', ok: false, local: false, problem: 'PUBLIC_BASE_URL is not set, so the payment page has nowhere to send a customer back to.' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { value, ok: false, local: false, problem: `PUBLIC_BASE_URL is "${value}", which is not an address.` };
  }
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname) || url.hostname.endsWith('.local');
  if (url.pathname !== '/' && url.pathname !== '') {
    return { value, ok: false, local, problem: `PUBLIC_BASE_URL is "${value}". It should be the address alone, with nothing after the host.` };
  }
  if (url.protocol !== 'https:' && !local) {
    return { value, ok: false, local, problem: `PUBLIC_BASE_URL is "${value}". It has to be https: the processor will not send payment notices to a plain http address, and a customer should not be sent back to one.` };
  }
  return { value, ok: true, local, problem: '' };
}

export const webhookUrl = (base) => `${base}${WEBHOOK_PATH}`;

/** A processor's refusal, in terms of what to do about it. */
function explain(err, what) {
  if (!(err instanceof ProcessorError)) return `${what}: ${err.message}`;
  if (err.status === 401) return 'The processor does not recognise that key. It may have been rolled, or copied with a character missing.';
  if (err.status === 403) return `The key is not allowed to ${what}. A restricted key needs that permission added in the processor's dashboard.`;
  if (err.retryable) return `The processor could not be reached to ${what}. Check that this server can reach api.stripe.com.`;
  return `Could not ${what}: ${err.message}`;
}

/**
 * Looks at everything, and reports. `driver` is passed in by the tests;
 * otherwise one is made from the key in `env`.
 */
export async function inspectSetup({ env = process.env, driver } = {}) {
  const key = trim(env.STRIPE_SECRET_KEY);
  const secret = trim(env.STRIPE_WEBHOOK_SECRET);
  const kind = keyKind(key);
  const base = baseAddress(env);
  const report = {
    off: /^(none|off|false|0)$/i.test(trim(env.PAYMENT_PROVIDER)),
    key: { present: Boolean(key), kind: kind.kind, mode: kind.mode, accepted: null },
    account: null,
    base: { value: base.value, ok: base.ok, local: base.local },
    webhook: { url: base.value ? webhookUrl(base.value) : '', secret_present: Boolean(secret), secret_shape: !secret || /^whsec_/.test(secret), endpoint: null, missing_events: [], others: 0, checked: false },
    problems: [],
    warnings: [],
  };

  if (report.off) {
    report.warnings.push('PAYMENT_PROVIDER is "none", so card payments are switched off whatever else is set.');
  }
  if (!key) {
    report.problems.push('STRIPE_SECRET_KEY is not set. Card payments are off.');
    return report;
  }
  if (!kind.usable) {
    report.problems.push(
      kind.kind === 'publishable'
        ? 'STRIPE_SECRET_KEY holds a publishable key (pk_…). That one is for web pages and cannot take a payment; the secret key (sk_…) is the one beside it.'
        : 'STRIPE_SECRET_KEY does not look like a Stripe key (sk_test_…, sk_live_…, or a restricted rk_… key).',
    );
    return report;
  }
  if (!base.ok) report.problems.push(base.problem);
  if (secret && !report.webhook.secret_shape) {
    report.problems.push('STRIPE_WEBHOOK_SECRET does not look like a signing secret (whsec_…). It is shown once per webhook, on the webhook\'s own page in the dashboard.');
  }

  const d = driver ?? new StripeDriver({ secretKey: key, ...(trim(env.STRIPE_API_URL) ? { apiUrl: trim(env.STRIPE_API_URL) } : {}) });

  try {
    const { livemode } = await d.checkKey();
    report.key.accepted = true;
    // The key's own word for its mode is the prefix; the processor's is this.
    report.key.mode = livemode ? 'live' : 'test';
  } catch (err) {
    report.key.accepted = false;
    report.problems.push(explain(err, 'read the account balance'));
    return report;
  }

  try {
    report.account = await d.account();
    if (!report.account.charges_enabled && report.key.mode === 'live') {
      report.problems.push('The processor has not enabled charges on this account yet. Finish activating the account in its dashboard; until then every live payment is refused.');
    }
  } catch (err) {
    // A restricted key often cannot read the account. Not a fault: the
    // payments it is for do not need to.
    if (!(err instanceof ProcessorError && (err.status === 403 || err.status === 404))) {
      report.warnings.push(explain(err, 'read the account'));
    }
  }

  if (!base.ok) return report;
  if (base.local) {
    report.warnings.push(`${base.value} is a private address, which the processor cannot send notices to. Payments are still recorded when the customer comes back to the portal.`);
    return report;
  }

  try {
    const all = await d.listWebhooks();
    report.webhook.checked = true;
    const wanted = report.webhook.url.replace(/\/+$/, '');
    const mine = all.filter((e) => e.url.replace(/\/+$/, '') === wanted);
    report.webhook.others = mine.length > 1 ? mine.length - 1 : 0;
    const endpoint = mine.find((e) => e.status === 'enabled') ?? mine[0] ?? null;
    report.webhook.endpoint = endpoint;
    if (!endpoint) {
      report.problems.push(`The processor has no webhook for ${report.webhook.url}, so it has nowhere to send notices of payments, refunds and disputes.`);
    } else {
      if (endpoint.status !== 'enabled') report.problems.push('The webhook for this portal is disabled at the processor.');
      const every = endpoint.events.includes('*');
      report.webhook.missing_events = every ? [] : WEBHOOK_EVENTS.filter((e) => !endpoint.events.includes(e));
      if (report.webhook.missing_events.length) {
        report.problems.push(`The webhook is not sent ${report.webhook.missing_events.join(', ')}, so the portal never hears of ${report.webhook.missing_events.length === 1 ? 'it' : 'them'}.`);
      }
      if (report.webhook.others) {
        report.warnings.push(`There are ${mine.length} webhooks at the processor for this same address. Each signs with its own secret, and only one of them matches the one saved here: delete the others.`);
      }
    }
  } catch (err) {
    if (err instanceof ProcessorError && err.status === 403) {
      report.warnings.push('The key may not read webhooks, so whether one exists could not be checked. That is usual for a restricted key.');
    } else {
      report.warnings.push(explain(err, 'list the webhooks'));
    }
  }

  if (!secret) {
    report.problems.push('STRIPE_WEBHOOK_SECRET is not set, so the processor\'s notices cannot be believed and are refused.');
  }
  return report;
}

/** One line per finding, for a terminal or a log. No secret is ever in these. */
export function describeSetup(report) {
  const lines = [];
  const k = report.key;
  if (!k.present) lines.push('key       not set');
  else lines.push(`key       ${k.kind}${k.mode ? `, ${k.mode === 'live' ? 'LIVE mode' : 'test mode (sandbox)'}` : ''}${k.accepted === true ? ', accepted by the processor' : k.accepted === false ? ', REFUSED by the processor' : ''}`);
  if (report.account) {
    lines.push(`account   ${report.account.name || report.account.id || 'found'}${report.account.charges_enabled ? ', charges enabled' : ', charges NOT enabled yet'}`);
  }
  lines.push(`address   ${report.base.value || 'not set'}${report.base.value && !report.base.ok ? '  (not usable)' : ''}`);
  const w = report.webhook;
  if (w.url) {
    lines.push(
      `webhook   ${w.url}\n          ` +
        (!w.checked
          ? 'not checked at the processor'
          : w.endpoint
            ? `${w.endpoint.status} at the processor${w.endpoint.api_version ? `, API ${w.endpoint.api_version}` : ''}${w.missing_events.length ? `, missing ${w.missing_events.length} event(s)` : ', all events'}`
            : 'none at the processor') +
        `; signing secret ${w.secret_present ? 'saved' : 'NOT saved'}`,
    );
  }
  return lines;
}
