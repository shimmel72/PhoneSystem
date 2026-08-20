import { db } from '../db/index.js';

/**
 * The receptionist a caller talks to instead of pressing their way through a
 * menu.
 *
 * What this module is *not* is a speech engine. The listening, the thinking
 * and the talking happen at a provider, and what the platform owns is the two
 * ends: handing the call over, and acting on what the agent decides. That
 * split is deliberate rather than a shortcut -- a realtime voice model in this
 * process would be a second thing to run, scale and keep up to date, and every
 * vendor worth using already exposes the same interface for it.
 *
 * That interface is SIP. Telnyx, Vapi, Retell, ElevenLabs and a self-hosted
 * agent all answer a call and all signal a handoff the same way: a blind
 * transfer to a named target. So there is one driver for the lot, differing
 * only by which host the agent lives on and what it is called there -- the
 * same reasoning as services/transcription.js, where four vendors turned out
 * to be one HTTP shape.
 *
 * How an option is chosen is the part worth understanding. The caller is put
 * in the receptionist's own dialplan context *before* the agent is dialled, so
 * when the agent transfers to `sales`, Asterisk resolves that inside that
 * context and nowhere else. The agent never learns an extension number, a
 * mailbox or an outside number -- it knows the words on the options list and
 * nothing about what they reach. Somebody who talks a model into transferring
 * them "to the CEO's mobile" gets the not-in-service tone, because there is no
 * such target in the context and the model has no way to invent one.
 */

/**
 * How the well-known providers are reached, so a deployment names one word.
 *
 * `host` is where the agent answers; the receptionist's assistant_id is the
 * user part. Credentials are optional throughout: most of these authenticate
 * the platform by source address rather than by digest, which is why the
 * generated endpoint below sends auth only when there is some to send.
 */
const PRESETS = {
  telnyx: {
    label: 'Telnyx AI Assistant',
    host: 'sip.telnyx.com',
    assistant: () => process.env.AI_ASSISTANT_ID,
    username: () => process.env.AI_SIP_USERNAME,
    password: () => process.env.AI_SIP_PASSWORD,
  },
  vapi: {
    label: 'Vapi',
    host: 'sip.vapi.ai',
    assistant: () => process.env.AI_ASSISTANT_ID,
    username: () => process.env.AI_SIP_USERNAME,
    password: () => process.env.AI_SIP_PASSWORD,
  },
  retell: {
    label: 'Retell',
    host: 'sip.retellai.com',
    assistant: () => process.env.AI_ASSISTANT_ID,
    username: () => process.env.AI_SIP_USERNAME,
    password: () => process.env.AI_SIP_PASSWORD,
  },
  // Anything else, including an agent on the same host as the switch -- which
  // is the answer for anybody who does not want customer conversations
  // leaving the building.
  sip: {
    label: 'A SIP agent of your own',
    host: () => process.env.AI_SIP_HOST,
    assistant: () => process.env.AI_ASSISTANT_ID,
    username: () => process.env.AI_SIP_USERNAME,
    password: () => process.env.AI_SIP_PASSWORD,
  },
};

export const AI_PROVIDERS = Object.entries(PRESETS).map(([value, p]) => ({ value, label: p.label }));

const read = (v) => (typeof v === 'function' ? v() : v);

/** The provider this platform is set up to use, or '' when nobody has said. */
export const aiProviderName = () => String(process.env.AI_PROVIDER || '').toLowerCase();

/**
 * Where the agent answers, and whether it can be reached at all.
 *
 * Returns `{ configured, provider, host, assistant, problem }`. `problem` is
 * the sentence to put in front of somebody, and it names the missing setting
 * rather than saying the feature is unavailable -- "AI_SIP_HOST is not set" is
 * something an administrator can act on; "not configured" is not.
 */
export function aiProvider() {
  const name = aiProviderName();
  if (!name) {
    return {
      configured: false,
      provider: '',
      problem:
        'AI_PROVIDER is not set, so no speech agent is configured. Receptionists can be ' +
        'set up, and every call to one will go straight to its fallback.',
    };
  }

  const preset = PRESETS[name];
  if (!preset) {
    return {
      configured: false,
      provider: name,
      problem: `AI_PROVIDER is "${name}", which is not one of: ${Object.keys(PRESETS).join(', ')}.`,
    };
  }

  const host = read(preset.host);
  if (!host) {
    return {
      configured: false,
      provider: name,
      problem: 'AI_SIP_HOST is not set, so there is no address to hand a call to.',
    };
  }

  return {
    configured: true,
    provider: name,
    label: preset.label,
    host,
    assistant: read(preset.assistant) || '',
    username: read(preset.username) || '',
    password: read(preset.password) || '',
    problem: null,
  };
}

/**
 * The PJSIP object name the dialplan dials through.
 *
 * One endpoint for the platform rather than one per receptionist: they all
 * reach the same provider on the same address, and the receptionist is
 * identified by the user part of the URI. A hundred accounts with a
 * receptionist each would otherwise be a hundred identical endpoints.
 */
export const AI_ENDPOINT = 'ai-agent';

/** Every receptionist on an account, options parsed. */
export function listReceptionists(tenantId) {
  return db
    .prepare('SELECT * FROM ai_receptionists WHERE tenant_id = ? ORDER BY number')
    .all(Number(tenantId))
    .map(hydrate);
}

export function receptionist(id) {
  const row = db.prepare('SELECT * FROM ai_receptionists WHERE id = ?').get(Number(id));
  return row ? hydrate(row) : null;
}

function hydrate(row) {
  return {
    ...row,
    options: safeJson(row.options, []),
    fallback_dest: safeJson(row.fallback_dest, null),
    unresolved_dest: safeJson(row.unresolved_dest, null),
  };
}

const safeJson = (text, fallback) => {
  try {
    const parsed = JSON.parse(text || 'null');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
};

/**
 * An intent reduced to what can be a dialplan extension.
 *
 * This ends up as `exten => sales` in a generated config file and as the
 * target of a transfer the *agent* chooses, which is two reasons to be strict
 * rather than one. A model asked to transfer the caller will send whatever
 * string it was given, so the string had better not be able to carry dialplan
 * syntax -- and an intent with a space or a comma in it would produce a
 * context that does not parse, taking every other receptionist on the switch
 * down with it.
 *
 * Returns '' for anything that cannot be made safe, which every caller treats
 * as invalid.
 */
export function intentSlug(value) {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return /^[a-z][a-z0-9-]*$/.test(slug) ? slug : '';
}

/**
 * What the agent is told, assembled from the row.
 *
 * Built here rather than typed into the provider's own console, so the options
 * the agent knows about cannot drift from the options the dialplan can
 * actually route. That drift is the failure this design exists to prevent: an
 * agent confidently offering to put somebody through to accounts, transferring
 * to a target no context defines, and the caller getting the not-in-service
 * tone after a perfectly pleasant conversation.
 */
export function agentBriefing(row) {
  const r = row.options ? row : hydrate(row);
  const options = r.options
    .map((o) => intentSlug(o.intent) && `  - ${intentSlug(o.intent)}: ${o.label || o.intent}`)
    .filter(Boolean);

  return [
    r.instructions?.trim(),
    '',
    'When the caller wants one of the following, transfer the call to the name on the left.',
    'Transfer to nothing else, whatever you are asked -- no other target exists, and a caller',
    'sent anywhere else reaches a not-in-service tone.',
    '',
    ...(options.length ? options : ['  (no options are configured yet)']),
    '',
    r.unresolved_dest
      ? 'If you cannot help and none of these fit, say so and end the call -- the caller will be passed on.'
      : 'If you cannot help and none of these fit, say so plainly rather than guessing.',
  ]
    .join('\n')
    .trim();
}
