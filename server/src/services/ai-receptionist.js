import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { isLibraryId, libraryTemplate, libraryTemplates } from './receptionist-templates.js';
import { storedJson } from '../lib/config-safe.js';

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
  // Telnyx is the one the portal drives end to end: it writes the agent
  // itself, gives it a SIP address of its own, and dials that address over
  // the same connection the carrier trunk already uses. AI_SIP_USERNAME /
  // AI_SIP_PASSWORD are only a fallback here, for a platform whose trunk is
  // authenticated by address and has no credentials to borrow -- see
  // renderAiEndpoint in asterisk.js.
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

/**
 * A SIP address the dialplan may carry verbatim: user@host, nothing else.
 *
 * It ends up inside a Dial() in a generated file, so it is held to the
 * characters a SIP user and hostname are made of rather than passed through
 * the general sanitizer, which would quietly eat the '@'.
 */
export const SIP_ADDRESS = /^[A-Za-z0-9_.+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/**
 * What the dialplan dials to reach this receptionist's agent, or why it cannot.
 *
 * Two shapes, because the providers differ in one respect only. Vapi, Retell
 * and a SIP agent of your own answer at a fixed host and pick the agent from
 * the user part, so the endpoint's contact carries the host and the dial
 * string carries the user. Telnyx gives each assistant a SIP address of its
 * own -- a subdomain under sip.telnyx.com that the portal arranges when it
 * pushes the agent (see syncAssistant) -- so the whole address is dialled
 * through the endpoint, and an assistant that has none yet is a receptionist
 * the switch cannot reach, said in the file rather than dialled at nothing.
 */
export function agentDialTarget(bot, ai = aiProvider()) {
  if (!ai.configured) return { dial: null, problem: ai.problem };
  if (ai.provider === 'telnyx') {
    const uri = String(bot.agent_sip_uri || '').trim();
    if (!uri) {
      return {
        dial: null,
        problem:
          'this receptionist has no SIP address at Telnyx yet -- save it again or press Push agent, ' +
          'and read what the push says',
      };
    }
    if (!SIP_ADDRESS.test(uri)) {
      return { dial: null, problem: `the stored SIP address "${uri}" is not user@host` };
    }
    return { dial: `PJSIP/${AI_ENDPOINT}/sip:${uri}`, problem: null };
  }
  const who = String(bot.assistant_id || bot.managed_assistant_id || ai.assistant || 'assistant')
    .replace(/[^A-Za-z0-9_.+-]/g, '');
  return { dial: `PJSIP/${who}@${AI_ENDPOINT}`, problem: null };
}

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
    agent_settings: safeJson(row.agent_settings, null),
  };
}

// ------------------------------------------------------- agent settings ---
//
// Everything Telnyx's own assistant editor can set that a receptionist may
// set too, in Telnyx's shape so it is pushed as it is stored.
//
// "May" is the operative word, and the list is an allowlist for a reason:
// the platform owns the Telnyx account, so every field here is spent on the
// platform's account by whoever edits a receptionist. Left out on purpose:
//
//   - `transfer` and `invite` tools, and telephony_settings.fallback_destination.
//     Each has Telnyx place a call of its own to any number -- out of the
//     receptionist's context, which is the whole of its safety (see the
//     comment on renderAiReceptionists), and onto the platform's bill. The
//     receptionist hands calls back with `refer`, built from its options.
//   - API key references (llm_api_key_ref, voice and transcription
//     api_key_ref), external_llm, MCP servers, integrations, shared tool ids,
//     knowledge-base retrieval: each names something that belongs to the
//     platform's Telnyx account, so an account could borrow another's key,
//     bucket or server by guessing its name.
//   - telephony_settings.default_texml_app_id, the application the switch
//     dials, which the sync owns (sipAddressFor).
//
// Anything else unknown is refused rather than ignored (.strict()), so a
// client sending a field it believes does something is told it does not.

/** The speech-to-text models Telnyx assistants accept, as Telnyx's API lists them. */
export const TRANSCRIPTION_MODELS = [
  'deepgram/flux', 'deepgram/nova-3', 'deepgram/nova-2', 'speechmatics/standard', 'speechmatics/linden-1',
  'azure/fast', 'assemblyai/universal-3-6-pro', 'assemblyai/universal-3-5-pro', 'assemblyai/universal-streaming',
  'xai/grok-stt', 'soniox/stt-rt-v4', 'soniox/stt-rt-v5', 'nvidia/parakeet-v3', 'omi-health/omi-med-stt-v1',
  'humain/realtime', 'reson8/turns', 'cohere/ar-stt', 'telnyx/basira', 'distil-whisper/distil-large-v2',
  'openai/whisper-large-v3-turbo',
];

/** Telnyx's word for "the assistant writes its own opening line". */
export const GENERATED_GREETING = '<assistant-speaks-first-with-model-generated-message>';

const httpsUrl = z.string().trim().max(1000).regex(/^https:\/\/\S+$/i, 'Use an https:// address');

/** A JSON Schema object describing a webhook's parameters, kept to a sane size. */
const parameterSchema = z
  .object({ type: z.literal('object') })
  .passthrough()
  .refine((v) => JSON.stringify(v).length <= 8000, 'That parameter schema is too large');

const webhookTool = z
  .object({
    type: z.literal('webhook'),
    timeout_ms: z.number().int().min(500).max(30000).optional(),
    webhook: z
      .object({
        name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'A tool name is letters, digits, _ and -, up to 64'),
        description: z.string().trim().min(1, 'Say what the tool does -- the agent decides when to use it from this').max(1000),
        url: httpsUrl,
        method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).optional(),
        async: z.boolean().optional(),
        headers: z
          .array(z.object({ name: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'A header name is letters, digits and -'), value: z.string().max(1000) }).strict())
          .max(20)
          .optional(),
        body_parameters: parameterSchema.optional(),
        path_parameters: parameterSchema.optional(),
        query_parameters: parameterSchema.optional(),
      })
      .strict(),
  })
  .strict();

// --------------------------------------------------- conversation workflows ---
//
// Telnyx's other way to write an agent: instead of one prompt, a graph of
// steps (nodes) joined by transitions (edges), each step with instructions
// of its own, each transition taken when the model decides the caller's
// intent matches, when a variable comparison holds, or -- after a scripted
// step -- otherwise. Stored in Telnyx's own shape (conversation_flow) and
// pushed as it is.
//
// Allowed, as with the rest of the settings, is what cannot reach past the
// receptionist: prompt steps and scripted steps, and transitions between
// them. Left out: tool steps and per-step tool lists (they run shared tools
// on the platform's Telnyx account, by id), per-step LLM keys and external
// LLMs, and transitions that hand the call to another assistant -- any
// assistant id on the platform's account, including another customer's.
// Calls are still handed on by the receptionist's own options, whose refer
// tool and briefing every prompt step keeps (flowForPush).

const stepId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'A step id is letters, digits, _ and -, up to 64');
const modelName = z.string().trim().max(120).regex(/^[A-Za-z0-9._:/-]*$/, 'Not a model name');
const canvasPosition = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();
const variableName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// z.union rather than discriminatedUnion: "and"/"or"/"not" carry a refinement,
// and a refined object cannot be a discriminated member.
const flowExpression = z.lazy(() =>
  z.union([
    z.object({ type: z.literal('variable'), name: z.string().regex(variableName, 'A variable name is letters, digits and _') }).strict(),
    z.object({ type: z.literal('string_literal'), value: z.string().max(500) }).strict(),
    z.object({ type: z.literal('number_literal'), value: z.number().finite() }).strict(),
    z.object({ type: z.literal('bool_literal'), value: z.boolean() }).strict(),
    z
      .object({
        type: z.literal('comparison'),
        op: z.enum(['==', '!=', '<', '<=', '>', '>=', 'contains', 'not_contains']),
        left: flowExpression,
        right: flowExpression,
      })
      .strict(),
    z
      .object({ type: z.literal('bool_op'), op: z.enum(['and', 'or', 'not']), operands: z.array(flowExpression).min(1).max(10) })
      .strict()
      .refine((e) => (e.op === 'not' ? e.operands.length === 1 : e.operands.length >= 2), '"not" takes one condition; "and" and "or" take two or more'),
    z.object({ type: z.literal('arithmetic'), op: z.enum(['+', '-', '*', '/', '%']), left: flowExpression, right: flowExpression }).strict(),
  ]),
);

/**
 * What a voice may be: what Telnyx's voices are written with, and no more --
 * `Provider.Model.Voice`, with accented names (Inworld.Mini.Étienne), Azure's
 * `:` variants (Azure.hu-HU-Réka:MAI-Voice-2), and spaces and brackets
 * (Minimax.speech-2.8-turbo.Chinese (Mandarin)_News_Anchor, Resemble.Turbo.Carl
 * Bishop (Angry)_en-US, and a full-width bracket in one of MiniMax's). The
 * longest Telnyx lists is 66 characters. It only ever travels as a JSON string
 * to Telnyx.
 */
export const VOICE_NAME = /^[\p{L}\p{M}\p{N}._:()（） -]{3,120}$/u;

/** A step's own voice: Telnyx's multilingual workflow speaks each language in its own. */
const stepVoice = z
  .object({
    voice: z.string().trim().regex(VOICE_NAME, 'Not one of Telnyx’s voices'),
    voice_speed: z.number().min(0.6).max(1.5).optional(),
    expressive_mode: z.boolean().optional(),
  })
  .strict();

/** And its own language to listen in. */
const stepTranscription = z
  .object({
    model: z.enum(TRANSCRIPTION_MODELS).optional(),
    language: z.string().trim().max(24).regex(/^[A-Za-z0-9_-]*$/, 'Not a language code').optional(),
    settings: z
      .object({
        eot_threshold: z.number().min(0).max(1).optional(),
        eot_timeout_ms: z.number().int().min(100).max(10000).optional(),
        eager_eot_threshold: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const promptStep = z
  .object({
    id: stepId,
    type: z.literal('prompt'),
    name: z.string().max(80).optional(),
    // May be empty: a step that appends nothing runs on the main
    // instructions alone, which is how a blank one starts.
    instructions: z.string().max(32000),
    // replace (Telnyx's default): the step's instructions are used alone.
    // append: they follow the main instructions.
    instructions_mode: z.enum(['replace', 'append']).optional(),
    model: modelName.optional(),
    voice_settings: stepVoice.optional(),
    transcription: stepTranscription.optional(),
    position: canvasPosition.optional(),
  })
  .strict();

const speakStep = z
  .object({
    id: stepId,
    type: z.literal('speak'),
    name: z.string().max(80).optional(),
    message: z.string().trim().min(1, 'A scripted step needs its message').max(2000),
    position: canvasPosition.optional(),
  })
  .strict();

const flowEdge = z
  .object({
    id: stepId,
    start_node_id: stepId,
    condition: z.discriminatedUnion('type', [
      z.object({ type: z.literal('llm'), prompt: z.string().trim().min(1, 'Say when this transition is taken').max(1000) }).strict(),
      z.object({ type: z.literal('expression'), expression: flowExpression }).strict(),
      z.object({ type: z.literal('default') }).strict(),
    ]),
    target: z.object({ type: z.literal('node'), node_id: stepId }).strict(),
  })
  .strict();

export const CONVERSATION_FLOW = z
  .object({
    start_node_id: stepId,
    nodes: z
      .array(z.preprocess((n) => (n && typeof n === 'object' && !n.type ? { ...n, type: 'prompt' } : n), z.discriminatedUnion('type', [promptStep, speakStep])))
      .min(1, 'A workflow needs at least one step')
      .max(30, 'Up to 30 steps'),
    edges: z.array(flowEdge).max(100, 'Up to 100 transitions').optional(),
  })
  .strict()
  .superRefine((flow, ctx) => {
    const fail = (message, path = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
    const byId = new Map();
    flow.nodes.forEach((n, i) => {
      if (byId.has(n.id)) fail(`Two steps are both called "${n.id}"`, ['nodes', i, 'id']);
      byId.set(n.id, n);
    });
    if (!byId.has(flow.start_node_id)) fail('The workflow starts at a step that does not exist', ['start_node_id']);
    const edges = flow.edges ?? [];
    const edgeIds = new Set();
    edges.forEach((e, i) => {
      if (edgeIds.has(e.id)) fail(`Two transitions are both called "${e.id}"`, ['edges', i, 'id']);
      edgeIds.add(e.id);
      const from = byId.get(e.start_node_id);
      if (!from) fail('A transition leaves a step that does not exist', ['edges', i, 'start_node_id']);
      if (!byId.has(e.target.node_id)) fail('A transition goes to a step that does not exist', ['edges', i, 'target']);
      if (e.condition.type === 'expression' && JSON.stringify(e.condition.expression).length > 4000) {
        fail('That condition is too large', ['edges', i, 'condition']);
      }
      if (e.condition.type === 'default' && from && from.type !== 'speak') {
        fail('"Otherwise" only follows a scripted step; a prompt step moves on when its condition is met', ['edges', i, 'condition']);
      }
    });
    // Telnyx's rule: a scripted step moves on by itself, so if it goes
    // anywhere it needs exactly one "otherwise" to always have somewhere to go.
    for (const n of flow.nodes.filter((x) => x.type === 'speak')) {
      const out = edges.filter((e) => e.start_node_id === n.id);
      const defaults = out.filter((e) => e.condition.type === 'default').length;
      if (out.length && defaults !== 1) {
        fail(`The scripted step "${n.name || n.id}" needs exactly one "otherwise" transition`, ['nodes']);
      }
    }
  });

export const AGENT_SETTINGS = z
  .object({
    // Which of Telnyx's two ways of writing an agent this one uses: one
    // prompt, or a conversation workflow. Ours, not pushed: it decides
    // whether conversation_flow is.
    mode: z.enum(['single', 'workflow']).optional(),
    conversation_flow: CONVERSATION_FLOW.optional(),
    model: z.string().trim().max(120).regex(/^[A-Za-z0-9._:/-]*$/, 'Not a model name').optional(),
    description: z.string().max(1000).optional(),
    // speaks: says the greeting; waits: says nothing until the caller does;
    // generated: writes its own opening line from the instructions.
    greeting_mode: z.enum(['speaks', 'waits', 'generated']).optional(),
    dynamic_variables: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'A variable name is letters, digits and _'), z.string().max(500))
      .refine((o) => Object.keys(o).length <= 30, 'Up to 30 variables')
      .optional(),
    dynamic_variables_webhook_url: httpsUrl.or(z.literal('')).optional(),
    dynamic_variables_webhook_timeout_ms: z.number().int().min(1).max(10000).optional(),
    voice_settings: z
      .object({
        voice_speed: z.number().min(0.6).max(1.5).optional(),
        expressive_mode: z.boolean().optional(),
        background_audio: z
          .discriminatedUnion('type', [
            z.object({ type: z.literal('predefined_media'), value: z.enum(['silence', 'office']), volume: z.number().min(0.1).max(1).optional() }).strict(),
            z.object({ type: z.literal('media_url'), value: httpsUrl }).strict(),
          ])
          .nullable()
          .optional(),
        tool_call_audio: z
          .object({ type: z.literal('predefined_media'), value: z.literal('typing'), volume: z.number().min(0).max(1).optional() })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()
      .optional(),
    transcription: z
      .object({
        model: z.enum(TRANSCRIPTION_MODELS).optional(),
        settings: z
          .object({
            eot_threshold: z.number().min(0).max(1).optional(),
            eot_timeout_ms: z.number().int().min(100).max(10000).optional(),
            eager_eot_threshold: z.number().min(0).max(1).optional(),
            smart_format: z.boolean().optional(),
            numerals: z.boolean().optional(),
            keyterm: z.string().max(500).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    interruption_settings: z
      .object({
        enable: z.boolean().optional(),
        disable_greeting_interruption: z.boolean().optional(),
        // How readily it predicts the caller is about to interrupt; null or 0 off.
        interrupt_prediction_threshold: z.number().min(0).max(1).nullable().optional(),
        // How soon it starts speaking once the caller stops.
        start_speaking_plan: z
          .object({
            wait_seconds: z.number().min(0).max(5).optional(),
            transcription_endpointing_plan: z
              .object({
                on_punctuation_seconds: z.number().min(0).max(5).optional(),
                on_no_punctuation_seconds: z.number().min(0).max(5).optional(),
                on_number_seconds: z.number().min(0).max(5).optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    telephony_settings: z
      .object({
        noise_suppression: z.enum(['aicoustics', 'krisp', 'deepfilternet', 'disabled']).optional(),
        user_idle_reply_secs: z.number().int().min(1).max(600).optional(),
        user_idle_timeout_secs: z.number().int().min(10).max(3600).optional(),
      })
      .strict()
      .optional(),
    insight_settings: z
      .object({ insight_group_id: z.string().max(64).regex(/^[A-Za-z0-9-]*$/, 'Not an insight group id').optional() })
      .strict()
      .optional(),
    privacy_settings: z.object({ data_retention: z.boolean().optional() }).strict().optional(),
    tools: z
      .array(
        z.discriminatedUnion('type', [
          webhookTool,
          z.object({ type: z.literal('send_dtmf'), send_dtmf: z.object({}).strict().optional() }).strict(),
          z.object({ type: z.literal('skip_turn'), skip_turn: z.object({ description: z.string().max(500).optional() }).strict().optional() }).strict(),
        ]),
      )
      .max(20)
      .optional(),
  })
  .strict();

/**
 * A row's settings, checked again at the point of use. A row saved before a
 * rule existed contributes the sections that still pass and nothing else --
 * never a field that would not be accepted today.
 */
export function agentSettings(row) {
  const raw = typeof row?.agent_settings === 'string' ? safeJson(row.agent_settings, {}) : row?.agent_settings;
  if (!raw || typeof raw !== 'object') return {};
  const whole = AGENT_SETTINGS.safeParse(raw);
  if (whole.success) return whole.data;
  const out = {};
  for (const [key, shape] of Object.entries(AGENT_SETTINGS.shape)) {
    if (raw[key] === undefined) continue;
    const one = shape.safeParse(raw[key]);
    if (one.success && one.data !== undefined) out[key] = one.data;
  }
  return out;
}

const filled = (o) => o && typeof o === 'object' && Object.keys(o).length > 0;

const safeJson = (text, fallback) => {
  try {
    const parsed = storedJson(text || 'null');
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
  return [r.instructions?.trim(), '', optionsBriefing(r)].join('\n').trim();
}

/**
 * Said to a workflow agent, because the rule about transfers could otherwise
 * stop it moving between steps. On calls Telnyx offers each transition to the
 * model as a tool, and instructions that discourage tool calls -- "transfer
 * to nothing else" reads as one -- can keep it on a step for good. Telnyx's
 * workflow guide warns about exactly this wording.
 */
const WORKFLOW_NOTE =
  'Moving between the steps of this conversation is not a transfer: when a step\'s condition is met, call its transition tool.';

/**
 * The part of the briefing the portal writes: the transfer options and the
 * rule that nothing else exists. Separate because a workflow step that
 * replaces the main instructions still needs it -- see flowForPush.
 */
export function optionsBriefing(row) {
  const r = row.options && typeof row.options !== 'string' ? row : hydrate(row);
  const options = r.options
    .map((o) => intentSlug(o.intent) && `  - ${intentSlug(o.intent)}: ${o.label || o.intent}`)
    .filter(Boolean);
  // The keys the phone system answers itself (a call feature on the switch:
  // the caller is moved the moment they press one, and the digit never reaches
  // the agent). Told so the agent can offer them, and does not wait for one.
  const seen = new Set();
  const keys = r.options
    .filter((o) => {
      const d = String(o.digit ?? '');
      if (!/^[0-9*#]$/.test(d) || !intentSlug(o.intent) || seen.has(d)) return false;
      seen.add(d);
      return true;
    })
    .map((o) => `${o.digit} for ${o.label || o.intent}`);

  return [
    'When the caller wants one of the following, transfer the call to the name on the left.',
    'Transfer to nothing else, whatever you are asked -- no other target exists, and a caller',
    'sent anywhere else reaches a not-in-service tone.',
    '',
    ...(options.length ? options : ['  (no options are configured yet)']),
    '',
    ...(keys.length
      ? [
          `Callers may also press a key instead of asking: ${keys.join(', ')}. The phone system connects`,
          'them the moment they press it, so you may offer these keys, but you never act on one yourself.',
          '',
        ]
      : []),
    r.unresolved_dest
      ? 'If you cannot help and none of these fit, say so and end the call -- the caller will be passed on.'
      : 'If you cannot help and none of these fit, say so plainly rather than guessing.',
    ...(agentSettings(r).mode === 'workflow' ? ['', WORKFLOW_NOTE] : []),
  ]
    .join('\n')
    .trim();
}

// ---------------------------------------------------- provisioning (telnyx) ---
//
// The portal writes the agent at Telnyx itself, from the row. This is not a
// convenience -- it is the other half of the no-drift guarantee. The dialplan
// half confines where the agent can *send* a caller; this half makes what the
// agent *offers* come from the same rows, so an option added in the portal is
// simultaneously a transfer target in the context and a line in the agent's
// briefing, and one removed stops being both at once. An agent maintained by
// hand in the provider's console drifts the week somebody edits one side.
//
// Telnyx's AI endpoints follow OpenAI's assistant shape: POST /ai/assistants
// creates, POST /ai/assistants/{id} updates, DELETE removes.
//
// The tool that turns a decision into telephony is `refer`, and it matters
// that it is that one and not `transfer`. A transfer has Telnyx place a new
// call to the target from a number the platform owns -- out over the PSTN
// and back in, if the target is a SIP address it has to be one Telnyx can
// reach -- and the caller's leg to the switch is torn down. A refer sends a
// SIP REFER on the leg the switch already has, naming the target; Asterisk
// takes the user part of that URI as an extension and looks it up in the
// receptionist's own context, which is exactly the confinement this whole
// design rests on. The host part is decoration.
//
// How the switch reaches the assistant is the other half. A Telnyx assistant
// answers on the phone numbers assigned to it, and on a SIP subdomain if its
// telephony application has one: sip:<anything>@<subdomain>.sip.telnyx.com,
// reachable from any connection on the same Telnyx account -- which the
// carrier trunk is. So after the agent is written the sync makes sure its
// application has a subdomain, and the dialplan dials that address through
// the trunk's own credentials. No number to buy per receptionist, nothing to
// click in their console, and the audio never crosses the PSTN.

/**
 * The model the platform's agents run on. One knob, because taste varies.
 *
 * The default is the one Telnyx documents as the balance of intelligence and
 * cost among the models it runs itself, which need no key of their own.
 * `anthropic/claude-haiku-4-5` is the other native choice; an OpenAI model
 * needs an API key stored as a Telnyx integration secret first.
 */
const aiModel = () => process.env.AI_MODEL || 'moonshotai/Kimi-K2.5';

/** The user part of the address the switch dials. Any word does; this one reads. */
const SIP_USER = 'ai';

/**
 * What the agent at Telnyx should look like, given the row.
 *
 * Pure, and exported for its tests: the property that matters -- transfer
 * targets are exactly the slugged intents and nothing a caller or a model
 * typed -- should be provable without a network.
 */
export function assistantPayload(row, tenant) {
  const r = row.options && typeof row.options !== 'string' ? row : hydrate(row);

  // The REFER's user part is the whole address as far as Asterisk is
  // concerned; the host only has to be well-formed. The tenant's own SIP
  // domain keeps it legible in a packet capture.
  const host = tenant?.sip_domain || 'pbx.invalid';
  const targets = r.options
    .map((o) => {
      const slug = intentSlug(o.intent);
      return slug ? { name: o.label || slug, sip_address: `sip:${slug}@${host}` } : null;
    })
    .filter(Boolean);

  // The rest of what Telnyx's editor can set, from the row's own settings --
  // each section only when it has something in it, so a receptionist that
  // sets none of them pushes exactly what it always did. The fields that
  // keep the receptionist safe and in sync with the dialplan -- the name,
  // the briefing with its options list, the refer targets, hangup and the
  // time limit -- are written after them and always win.
  const s = agentSettings(r);
  const greeting =
    s.greeting_mode === 'waits' ? '' : s.greeting_mode === 'generated' ? GENERATED_GREETING : r.greeting || '';
  const transcription = {
    ...(s.transcription ?? {}),
    ...(r.language && r.language !== 'en' ? { language: r.language } : {}),
  };

  return {
    name: `${tenant?.name ?? 'Skyway'} — ${r.name}`,
    model: s.model || aiModel(),
    instructions: agentBriefing(r),
    greeting,
    ...(s.description ? { description: s.description } : {}),
    // Telnyx needs a voice to apply any of the other voice settings to.
    ...(r.voice ? { voice_settings: { ...(s.voice_settings ?? {}), voice: r.voice } } : {}),
    ...(filled(transcription) ? { transcription } : {}),
    ...(filled(s.interruption_settings) ? { interruption_settings: s.interruption_settings } : {}),
    ...(filled(s.dynamic_variables) ? { dynamic_variables: s.dynamic_variables } : {}),
    ...(s.dynamic_variables_webhook_url ? { dynamic_variables_webhook_url: s.dynamic_variables_webhook_url } : {}),
    ...(s.dynamic_variables_webhook_url && s.dynamic_variables_webhook_timeout_ms
      ? { dynamic_variables_webhook_timeout_ms: s.dynamic_variables_webhook_timeout_ms }
      : {}),
    ...(s.insight_settings?.insight_group_id ? { insight_settings: s.insight_settings } : {}),
    ...(filled(s.privacy_settings) ? { privacy_settings: s.privacy_settings } : {}),
    ...(s.mode === 'workflow' && s.conversation_flow ? { conversation_flow: flowForPush(s.conversation_flow, r) } : {}),
    // The same ceiling the dialplan puts on the leg, told to the agent as
    // well: an assistant that stops on its own ends cleanly, where one cut
    // off by Dial's timeout is a conversation that just goes dead.
    telephony_settings: {
      ...(s.telephony_settings ?? {}),
      time_limit_secs: Math.max(30, Number(r.max_seconds) || 300),
      // Telnyx records its assistants' calls unless told not to, and refuses
      // to keep no history while it keeps a recording ("Cannot enable
      // recording when data retention is disabled"). "Keep nothing at Telnyx"
      // means the recording too. The switch's own recording is untouched.
      ...(s.privacy_settings?.data_retention === false ? { recording_settings: { enabled: false } } : {}),
    },
    tools: [
      ...(s.tools ?? []),
      ...(targets.length ? [{ type: 'refer', refer: { targets } }] : []),
      // Ending the call is a tool too, or the agent talks until the dialplan's
      // ceiling cuts it off. A hangup lands back in the context as a normal
      // ANSWER-then-ended leg, which is the unresolved path -- exactly right.
      {
        type: 'hangup',
        hangup: { description: 'End the call once the caller has been helped or clearly wants to go.' },
      },
    ],
  };
}

/**
 * A workflow as it is pushed: every prompt step keeps the transfer options.
 *
 * A step that *replaces* the main instructions -- Telnyx's default -- would
 * otherwise lose the briefing the portal appends to them, and the agent at
 * that step would not know which transfers exist or that nothing else does.
 * The refer tool and hangup stay available at every step regardless: the
 * steps carry no tool lists of their own, so the assistant's tools apply.
 */
export function flowForPush(flow, row) {
  const briefing = optionsBriefing(row);
  return {
    ...flow,
    nodes: flow.nodes.map((n) =>
      n.type === 'prompt' && n.instructions_mode !== 'append'
        ? { ...n, instructions: `${n.instructions.trim()}\n\n${briefing}` }
        : n,
    ),
  };
}

/**
 * Pushes one receptionist's agent to Telnyx, and records what happened.
 *
 * Never throws, and never fails the save that triggered it: the row also
 * drives the dialplan, and being unable to reach Telnyx is no reason somebody
 * cannot edit their routing. The outcome lands in agent_sync on the row --
 * the same pattern as the welcome email, for the same reason: a courtesy that
 * fails silently is indistinguishable from one that worked.
 */
export async function syncAssistant(id) {
  const row = db.prepare('SELECT * FROM ai_receptionists WHERE id = ?').get(Number(id));
  if (!row) return { status: 'failed', error: 'The receptionist no longer exists.' };

  const telnyx = aiProviderName() === 'telnyx';
  const apiKey = process.env.TELNYX_API_KEY;

  // The customer named their own agent, so theirs answers and the portal
  // keeps its hands off it -- it may be shared, and rewriting it here would
  // rewrite an agent that answers for somebody else. On Telnyx the switch
  // still needs an address to dial, so that is looked up -- read, never
  // written -- and an agent with none is said so, because "yours" next to a
  // receptionist nobody can reach is the worst of both.
  if (row.assistant_id) {
    if (!telnyx || !apiKey) return settleSync(row.id, { status: 'external', error: '' });
    const own = String(row.assistant_id).trim();
    if (SIP_ADDRESS.test(own)) {
      db.prepare('UPDATE ai_receptionists SET agent_sip_uri = ? WHERE id = ?').run(own, row.id);
      return settleSync(row.id, { status: 'external', error: '' });
    }
    try {
      const assistant = await telnyxRequest({
        apiKey,
        method: 'GET',
        path: `/ai/assistants/${encodeURIComponent(own)}`,
        what: 'the AI receptionist',
      });
      const address = await sipAddressFor(apiKey, assistant, null);
      if (!address) {
        return settleSync(row.id, {
          status: 'failed',
          error:
            'That assistant has no SIP subdomain on its telephony application at Telnyx, so the ' +
            'switch has no address to dial. Give it one in the Telnyx portal (the TeXML application ' +
            'the assistant uses, "SIP subdomain"), or put the address itself -- user@subdomain.sip.telnyx.com ' +
            '-- in the Agent id field.',
        });
      }
      db.prepare('UPDATE ai_receptionists SET agent_sip_uri = ? WHERE id = ?').run(address, row.id);
      return settleSync(row.id, { status: 'external', error: '' });
    } catch (err) {
      return settleSync(row.id, {
        status: 'failed',
        error: String(err.message ?? err).slice(0, 300),
      });
    }
  }

  if (!telnyx) {
    return settleSync(row.id, {
      status: 'skipped',
      error: 'The receptionist could not be pushed: this platform is not set up with an AI provider (AI_PROVIDER).',
    });
  }
  if (!apiKey) {
    return settleSync(row.id, {
      status: 'skipped',
      error: 'The receptionist could not be pushed: this platform has no carrier API key configured (TELNYX_API_KEY).',
    });
  }

  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(row.tenant_id);
  const body = assistantPayload(row, tenant);

  try {
    let assistant;
    if (row.managed_assistant_id) {
      try {
        assistant = await telnyxRequest({
          apiKey,
          method: 'POST',
          path: `/ai/assistants/${encodeURIComponent(row.managed_assistant_id)}`,
          body,
          what: 'the AI receptionist',
        });
      } catch (err) {
        // Deleted in their console. Ours is gone, so a fresh one is the
        // answer -- anything else here is a real failure worth reporting.
        if (err.providerStatus !== 404) throw err;
        assistant = null;
      }
    }
    if (!assistant) {
      assistant = await telnyxRequest({
        apiKey,
        method: 'POST',
        path: '/ai/assistants',
        body,
        what: 'the AI receptionist',
      });
    }

    const assistantId = assistant?.id || row.managed_assistant_id;
    if (!assistantId) {
      return settleSync(row.id, {
        status: 'failed',
        error: 'Telnyx accepted the agent but returned no id for it.',
      });
    }
    db.prepare('UPDATE ai_receptionists SET managed_assistant_id = ? WHERE id = ?').run(
      String(assistantId),
      row.id,
    );

    // Switched from a workflow back to a single prompt. An update leaves out
    // conversation_flow, and Telnyx keeps a field an update leaves out -- so
    // the old workflow would go on answering. Telnyx's guide to workflows says
    // null clears it (its API document does not mention null). Done
    // explicitly, looked at in the answer, and said plainly if the workflow is
    // still there, because an agent running steps nobody can see in this
    // portal is worse than a failed push.
    if (!body.conversation_flow && assistant?.conversation_flow?.nodes?.length) {
      try {
        const cleared = await telnyxRequest({
          apiKey,
          method: 'POST',
          path: `/ai/assistants/${encodeURIComponent(assistantId)}`,
          body: { conversation_flow: null },
          what: 'the AI receptionist',
        });
        if (cleared?.conversation_flow?.nodes?.length) throw new Error('Telnyx said yes, and its answer still has the workflow in it.');
      } catch (err) {
        return settleSync(row.id, {
          status: 'failed',
          error:
            'Saved as a single prompt, but Telnyx kept the workflow this agent had before, so it still answers with those ' +
            `steps. Remove the workflow from the assistant in the Telnyx portal, then press Push agent. (${String(err.message ?? err).slice(0, 160)})`,
        });
      }
    }

    // The address the switch dials. Arranged now rather than at call time,
    // and recorded on the row, so the dialplan is a plain string and a
    // receptionist whose address could not be arranged fails *here*, in
    // words, instead of as a call that goes nowhere.
    const wanted = subdomainFor(tenant, row);
    const address = await sipAddressFor(apiKey, { ...assistant, id: assistantId }, wanted);
    if (!address) {
      return settleSync(row.id, {
        status: 'failed',
        error:
          'The agent was written, but Telnyx returned no telephony application for it, so there is ' +
          'no SIP address for the switch to dial. Open the assistant in the Telnyx portal, note the ' +
          'TeXML application it uses, give that a SIP subdomain, and press Push agent again.',
      });
    }
    db.prepare('UPDATE ai_receptionists SET agent_sip_uri = ? WHERE id = ?').run(address, row.id);
    return settleSync(row.id, { status: 'synced', error: '' });
  } catch (err) {
    return settleSync(row.id, {
      status: 'failed',
      error: String(err.message ?? err).slice(0, 300),
    });
  }
}

/**
 * The subdomain this receptionist's assistant is asked to answer on.
 *
 * Global across Telnyx, not just this account, so it carries the account's
 * slug and the row id rather than a pretty name -- two customers called
 * "Front desk" must not collide, and neither must two platforms.
 */
export function subdomainFor(tenant, row) {
  const slug = String(tenant?.slug || 'pbx').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return `${slug || 'pbx'}-ai-${row.id}`.slice(0, 60);
}

/**
 * The SIP address an assistant answers on, arranging one when asked to.
 *
 * An assistant has a telephony application -- Telnyx creates one with it --
 * and the application may carry a SIP subdomain, which is what makes
 * sip:ai@<subdomain>.sip.telnyx.com ring the assistant from any connection on
 * the account. Reads it; sets it when the application has none and `wanted`
 * names one, retrying once with a suffix if the name is taken. Restricted to
 * the account's own connections, because a subdomain open to the internet is
 * a number anybody can call for free and the platform pays the minutes.
 *
 * Returns '' when there is nothing to be done: no application on the
 * assistant, or none we may write and none set. Never throws for a missing
 * application -- that is a state, and the caller has the sentence for it.
 */
export async function sipAddressFor(apiKey, assistant, wanted) {
  let appId = assistant?.telephony_settings?.default_texml_app_id;
  if (!appId && assistant?.id) {
    // A create response is not guaranteed to carry the settings; a read is.
    const full = await telnyxRequest({
      apiKey,
      method: 'GET',
      path: `/ai/assistants/${encodeURIComponent(assistant.id)}`,
      what: 'the AI receptionist',
    });
    appId = full?.telephony_settings?.default_texml_app_id;
  }
  if (!appId) return '';

  const app = await telnyxRequest({
    apiKey,
    method: 'GET',
    path: `/texml_applications/${encodeURIComponent(appId)}`,
    what: 'the AI receptionist',
  });
  const address = (sub) => (sub ? `${SIP_USER}@${sub}.sip.telnyx.com` : '');
  const have = String(app?.inbound?.sip_subdomain || '').trim();
  if (have) {
    // Somebody else's subdomain is left alone, and so is its reach setting.
    if (!wanted || app?.inbound?.sip_subdomain_receive_settings) return address(have);
  }
  if (!wanted) return '';

  // The suffix is not a secret, but nothing under src/ draws from Math.random
  // -- the rule is easier to keep than to argue exceptions to.
  for (const name of [wanted, `${wanted}-${randomBytes(3).toString('hex').slice(0, 4)}`]) {
    try {
      const updated = await telnyxRequest({
        apiKey,
        method: 'PATCH',
        path: `/texml_applications/${encodeURIComponent(appId)}`,
        body: {
          // Telnyx publishes both as required on every change, so they are
          // sent back as they were just read.
          ...(app?.friendly_name ? { friendly_name: app.friendly_name } : {}),
          ...(app?.voice_url ? { voice_url: app.voice_url } : {}),
          inbound: { sip_subdomain: have || name, sip_subdomain_receive_settings: 'only_my_connections' },
        },
        what: 'the AI receptionist',
      });
      return address(updated?.inbound?.sip_subdomain || have || name);
    } catch (err) {
      // Taken, presumably -- 422 is the only refusal worth a second try.
      if (err.providerStatus !== 422 || have) throw err;
    }
  }
  return '';
}

/**
 * Deletes the agent the portal created, when the row goes.
 *
 * Only ever the managed one -- assistant_id is the customer's and outlives
 * anything that happens here. Best-effort on purpose: a Telnyx outage must
 * not stop somebody deleting their own routing, and an orphaned agent at the
 * provider costs a listing, not calls.
 */
export async function retireAssistant(row) {
  if (!row?.managed_assistant_id) return;
  const apiKey = process.env.TELNYX_API_KEY;
  if (!apiKey || aiProviderName() !== 'telnyx') return;
  try {
    await telnyxRequest({
      apiKey,
      method: 'DELETE',
      path: `/ai/assistants/${encodeURIComponent(row.managed_assistant_id)}`,
      what: 'the AI receptionist',
    });
  } catch {
    // Gone already, or unreachable. Either way the row is going.
  }
}

// ----------------------------------------------------------- templates ---
//
// The templates of our own come first (services/receptionist-templates.js).
// After them, assistants from the platform's Telnyx account.
//
// Telnyx's API has no endpoint for the starter templates its own portal
// offers -- those exist only in its UI. What the API does have is every
// assistant on the account, and an assistant made in Telnyx's portal from one
// of its templates is exactly a template with the account's own edits. So
// "start from Telnyx" means: pick an assistant on the platform's Telnyx
// account and copy its configuration into this receptionist.
//
// Which ones may be picked matters, because the account is the platform's
// and holds every customer's agent:
//
//   - never an assistant that already answers for a receptionist -- the
//     managed ones the portal wrote, and any a customer named as their own.
//     Their instructions are another account's business.
//   - the platform operator sees every other assistant on the account;
//   - everybody else sees only those tagged `template` in Telnyx, which is
//     how the operator decides what customers and resellers may start from.

const TEMPLATE_TAG = 'template';

function telnyxReady() {
  const apiKey = process.env.TELNYX_API_KEY;
  if (aiProviderName() !== 'telnyx') {
    return { apiKey: null, problem: 'This platform is not set up with Telnyx as its AI provider (AI_PROVIDER=telnyx).' };
  }
  if (!apiKey) return { apiKey: null, problem: 'This platform has no Telnyx API key configured (TELNYX_API_KEY).' };
  return { apiKey, problem: null };
}

/** Assistant ids that answer for a receptionist somewhere on the platform. */
function attachedAssistants() {
  const ids = new Set();
  for (const r of db.prepare('SELECT managed_assistant_id, assistant_id FROM ai_receptionists').all()) {
    if (r.managed_assistant_id) ids.add(String(r.managed_assistant_id));
    if (r.assistant_id) ids.add(String(r.assistant_id).trim());
  }
  return ids;
}

const isTemplateTagged = (a) => (a?.tags ?? []).some((t) => String(t).toLowerCase() === TEMPLATE_TAG);

function mayStartFrom(a, { operator }) {
  if (!a?.id || attachedAssistants().has(String(a.id))) return false;
  return operator || isTemplateTagged(a);
}

/** The assistants this caller may start a receptionist from. */
export async function listTemplates({ operator }) {
  // Our own first: for everybody, and there whether or not the account can
  // be asked.
  const library = libraryTemplates().map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description || '',
    category: t.category || '',
    model: t.assistant?.model || '',
    voice: t.assistant?.voice_settings?.voice || '',
    tags: [],
    shared: true,
    source: 'library',
    mode: t.mode,
    categories: t.categories,
    tools: toolSummary(t.assistant?.tools),
  }));
  const { apiKey, problem } = telnyxReady();
  if (!apiKey) return { available: library.length > 0, problem, templates: library };
  const list = await telnyxRequest({ apiKey, method: 'GET', path: '/ai/assistants', what: 'the assistant list' });
  const all = Array.isArray(list) ? list : list?.data ?? [];
  const account = all
    .filter((a) => mayStartFrom(a, { operator }))
    .map((a) => ({
      id: String(a.id),
      name: a.name || 'Untitled assistant',
      description: a.description || '',
      model: a.model || '',
      voice: a.voice_settings?.voice || '',
      tags: a.tags ?? [],
      shared: isTemplateTagged(a),
      // Which of the two ways it is written, so the list can follow the
      // choice made before it: one prompt, or a conversation workflow.
      mode: assistantMode(a),
      source: 'account',
      category: 'account',
      categories: ['account'],
      tools: toolSummary(a.tools),
    }))
    .sort((x, y) => x.name.localeCompare(y.name));
  return {
    available: true,
    problem: null,
    templates: [...library, ...account],
    // Said to the operator only: how to put Telnyx's own templates here.
    ...(operator
      ? {
          note:
            `Every assistant on the platform's Telnyx account that is not already a receptionist. Tag one "${TEMPLATE_TAG}" ` +
            'in Telnyx to offer it to resellers and customers too. To use one of Telnyx\'s own starter templates, ' +
            'create an assistant from it in the Telnyx portal; it appears here.',
        }
      : {}),
  };
}

/**
 * One assistant, as the receptionist form's fields -- and a list of what in
 * it does not carry over, so nobody believes a transfer tool came across.
 */
export async function templateAsForm(assistantId, { operator }) {
  const fromLibrary = libraryTemplate(assistantId);
  if (fromLibrary) {
    return {
      ...assistantToForm({ ...fromLibrary.assistant, id: fromLibrary.id, name: fromLibrary.name }),
      variables: fromLibrary.variables,
      setup: fromLibrary.setup,
    };
  }
  if (isLibraryId(assistantId)) throw new HttpError(404, 'That template is no longer offered. Choose another.');
  const { apiKey, problem } = telnyxReady();
  if (!apiKey) throw new HttpError(503, problem);
  const a = await telnyxRequest({
    apiKey,
    method: 'GET',
    path: `/ai/assistants/${encodeURIComponent(assistantId)}`,
    what: 'the assistant',
  });
  // Checked on the assistant itself, not on what the list said: the id came
  // from the browser.
  if (!mayStartFrom(a, { operator })) throw new HttpError(404, 'That assistant is not one you can start from');
  return assistantToForm(a);
}

/**
 * The tools a template ships with, for its card -- each with whether it comes
 * across, so the list can say which ones the receptionist replaces with its
 * own (transfers) or leaves behind, before anybody picks it.
 */
export function toolSummary(tools) {
  const out = [];
  for (const t of tools ?? []) {
    const type = String(t?.type ?? '');
    if (!type || out.some((x) => x.type === type && x.carried === carries(t))) continue;
    out.push({ type, carried: carries(t) });
  }
  return out;
}
const carries = (t) => t?.type === 'hangup' || (!t?.shared && ['webhook', 'send_dtmf', 'skip_turn'].includes(t?.type));

/** A Telnyx assistant is a workflow when it has steps; otherwise one prompt. */
export const assistantMode = (a) => (a?.conversation_flow?.nodes?.length ? 'workflow' : 'single');

/**
 * A Telnyx workflow, reduced to what a receptionist may carry: prompt and
 * scripted steps, and transitions between them. Tool steps, per-step tool
 * lists and LLM keys, and hand-offs to other assistants are dropped -- each
 * one named in `skipped` -- along with any transition that touched a dropped
 * step. Returns null when what is left is not a workflow (its start step
 * was a tool step, say), which the caller says too.
 */
function flowFromTelnyx(flow, skipped) {
  const pick = (obj, keys) =>
    Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined && obj[k] !== null).map((k) => [k, obj[k]]));
  const kept = [];
  let tools = 0;
  let trimmed = 0;
  for (const n of flow?.nodes ?? []) {
    const type = n?.type || 'prompt';
    if (type === 'prompt') {
      if (n.shared_tool_ids?.length || n.llm_api_key_ref || n.external_llm) trimmed += 1;
      const voice = n.voice_settings?.voice ? pick(n.voice_settings, ['voice', 'voice_speed', 'expressive_mode']) : null;
      const heard = n.transcription
        ? {
            ...pick(n.transcription, ['model', 'language']),
            ...(n.transcription.settings ? { settings: pick(n.transcription.settings, ['eot_threshold', 'eot_timeout_ms', 'eager_eot_threshold']) } : {}),
          }
        : null;
      kept.push({
        type: 'prompt',
        ...pick(n, ['id', 'name', 'instructions_mode', 'model', 'position']),
        instructions: String(n.instructions ?? ''),
        ...(voice ? { voice_settings: voice } : {}),
        ...(heard && Object.keys(heard).length ? { transcription: heard } : {}),
      });
    } else if (type === 'speak') {
      kept.push({ type: 'speak', ...pick(n, ['id', 'name', 'message', 'position']) });
    } else {
      tools += 1;
    }
  }
  const ids = new Set(kept.map((n) => n.id));
  let handoffs = 0;
  let dangling = 0;
  const edges = [];
  for (const e of flow?.edges ?? []) {
    if (e?.target?.type !== 'node') {
      handoffs += 1;
      continue;
    }
    if (!ids.has(e.start_node_id) || !ids.has(e.target.node_id)) {
      dangling += 1;
      continue;
    }
    edges.push({ id: e.id, start_node_id: e.start_node_id, condition: e.condition, target: { type: 'node', node_id: e.target.node_id } });
  }
  if (tools) skipped.push(`${tools} tool step(s): these run shared tools on the platform's Telnyx account`);
  if (trimmed) skipped.push(`${trimmed} step(s) had their own tool list or LLM key, which were left out`);
  if (handoffs) skipped.push(`${handoffs} hand-off(s) to another assistant: a receptionist hands calls on with its own options`);
  if (dangling) skipped.push(`${dangling} transition(s) to or from a step that did not come across`);
  const candidate = { start_node_id: flow?.start_node_id, nodes: kept, edges };
  const ok = CONVERSATION_FLOW.safeParse(candidate);
  if (ok.success) return ok.data;
  skipped.push(`the workflow itself: ${ok.error.issues[0]?.message ?? 'not in a form a receptionist accepts'}`);
  return null;
}

/** Pure, for its tests: Telnyx's assistant object to this form's fields. */
export function assistantToForm(a) {
  const skipped = [];
  const pick = (obj, keys) =>
    Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined && obj[k] !== null).map((k) => [k, obj[k]]));
  const greetingMode = a.greeting === GENERATED_GREETING ? 'generated' : a.greeting ? 'speaks' : 'waits';

  const candidate = {
    model: a.model,
    description: a.description,
    greeting_mode: greetingMode,
    dynamic_variables: a.dynamic_variables
      ? Object.fromEntries(
          Object.entries(a.dynamic_variables)
            .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k))
            .slice(0, 30)
            .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 500) : JSON.stringify(v).slice(0, 500)]),
        )
      : undefined,
    dynamic_variables_webhook_url: a.dynamic_variables_webhook_url,
    dynamic_variables_webhook_timeout_ms: a.dynamic_variables_webhook_timeout_ms,
    voice_settings: pick(a.voice_settings, ['voice_speed', 'expressive_mode', 'background_audio', 'tool_call_audio']),
    transcription: {
      ...pick(a.transcription, ['model']),
      ...(a.transcription?.settings
        ? { settings: pick(a.transcription.settings, ['eot_threshold', 'eot_timeout_ms', 'eager_eot_threshold', 'smart_format', 'numerals', 'keyterm']) }
        : {}),
    },
    interruption_settings: pick(a.interruption_settings, ['enable', 'disable_greeting_interruption', 'interrupt_prediction_threshold', 'start_speaking_plan']),
    telephony_settings: pick(a.telephony_settings, ['noise_suppression', 'user_idle_reply_secs', 'user_idle_timeout_secs']),
    insight_settings: pick(a.insight_settings, ['insight_group_id']),
    privacy_settings: pick(a.privacy_settings, ['data_retention']),
    tools: [],
  };
  if (assistantMode(a) === 'workflow') {
    const flow = flowFromTelnyx(a.conversation_flow, skipped);
    candidate.mode = flow ? 'workflow' : 'single';
    if (flow) candidate.conversation_flow = flow;
  } else {
    candidate.mode = 'single';
  }

  // Tools one at a time, so one that will not pass costs only itself.
  const toolShape = AGENT_SETTINGS.shape.tools.unwrap().element;
  const notCarried = {};
  let shared = 0;
  for (const t of a.tools ?? []) {
    // From Telnyx's shared Tools Library: attached by id, on the account
    // that made them -- not something a receptionist carries.
    if (t?.shared) {
      if (t.type !== 'hangup') shared += 1;
      continue;
    }
    const bare =
      t?.type === 'webhook'
        ? { type: 'webhook', ...(t.timeout_ms ? { timeout_ms: t.timeout_ms } : {}), webhook: pick(t.webhook, ['name', 'description', 'url', 'method', 'async', 'headers', 'body_parameters', 'path_parameters', 'query_parameters']) }
        : t?.type === 'send_dtmf'
          ? { type: 'send_dtmf', send_dtmf: {} }
          : t?.type === 'skip_turn'
            ? { type: 'skip_turn', skip_turn: pick(t.skip_turn, ['description']) }
            : null;
    const ok = bare && toolShape.safeParse(bare);
    if (ok?.success) candidate.tools.push(ok.data);
    else if (t?.type !== 'hangup') notCarried[t?.type || 'unknown'] = (notCarried[t?.type || 'unknown'] ?? 0) + 1;
  }
  for (const [type, n] of Object.entries(notCarried)) {
    skipped.push(
      ['transfer', 'refer', 'invite', 'handoff'].includes(type)
        ? `${n} ${type} tool(s): a receptionist hands calls on with its own options under Tools`
        : type === 'send_message'
          ? `${n} text-message tool(s): it would text callers from the platform's numbers`
          : `${n} ${type} tool(s): not something a receptionist can carry`,
    );
  }
  if (shared) skipped.push(`${shared} tool(s) from Telnyx's shared Tools Library: these belong to the account that made them`);
  if (a.mcp_servers?.length) skipped.push('MCP servers: these belong to the platform\'s Telnyx account');
  if (a.integrations?.length) skipped.push('Integrations: these belong to the platform\'s Telnyx account');
  if (a.llm_api_key_ref || a.external_llm) skipped.push('Its own LLM key or endpoint: the receptionist uses a model Telnyx runs');
  if (a.voice_settings?.api_key_ref) skipped.push('Its voice API key: pick a voice Telnyx hosts');

  // Section by section, through the same rules a save goes through.
  const agent_settings = {};
  for (const [key, shape] of Object.entries(AGENT_SETTINGS.shape)) {
    const value = candidate[key];
    if (value === undefined || value === '' || (typeof value === 'object' && !Array.isArray(value) && !filled(value))) continue;
    if (Array.isArray(value) && !value.length) continue;
    const one = shape.safeParse(value);
    if (one.success) agent_settings[key] = one.data;
    else skipped.push(`${key.replace(/_/g, ' ')}: not in a form a receptionist accepts`);
  }

  const limit = Number(a.telephony_settings?.time_limit_secs);
  return {
    form: {
      greeting: greetingMode === 'speaks' ? String(a.greeting).slice(0, 500) : '',
      instructions: String(a.instructions ?? '').slice(0, 32000),
      voice: String(a.voice_settings?.voice ?? '').slice(0, 120),
      language: a.transcription?.language ? String(a.transcription.language).slice(0, 12) : 'en',
      ...(Number.isFinite(limit) && limit > 0 ? { max_seconds: Math.min(1800, Math.max(30, Math.round(limit))) } : {}),
      agent_settings,
    },
    source: { id: String(a.id), name: a.name || '' },
    skipped,
  };
}

// ------------------------------------------------------------- catalog ---

let catalogCache = null;
const CATALOG_TTL_MS = 10 * 60_000;

/**
 * The choices Telnyx's editor offers, from Telnyx: the models its assistants
 * run and the insight groups on the account. Cached for ten minutes -- the
 * lists change rarely and every form open would otherwise be calls to the
 * carrier. Each list fails on its own, so one outage leaves the other picker
 * working. The voices are a list of their own (telnyxVoices): thousands of
 * them, wanted only by the voice pickers.
 */
export async function telnyxCatalog() {
  if (catalogCache && catalogCache.at > Date.now() - CATALOG_TTL_MS) return catalogCache.value;
  const { apiKey, problem } = telnyxReady();
  const base = {
    transcription_models: TRANSCRIPTION_MODELS,
    noise_suppression: ['aicoustics', 'krisp', 'deepfilternet', 'disabled'],
    default_model: aiModel(),
  };
  if (!apiKey) return { ...base, available: false, problem, models: [aiModel()], insight_groups: [] };

  const get = (path) => telnyxRequest({ apiKey, method: 'GET', path, what: 'the Telnyx catalog' });
  const [models, groups] = await Promise.allSettled([get('/ai/openai/models'), get('/ai/conversations/insight-groups')]);
  const list = (r) => (r.status === 'fulfilled' ? (Array.isArray(r.value) ? r.value : r.value?.data ?? []) : []);
  const value = {
    ...base,
    available: true,
    problem: null,
    models: [...new Set([aiModel(), ...list(models).map((m) => m?.id).filter(Boolean)])].sort(),
    insight_groups: list(groups).filter((g) => g?.id).map((g) => ({ id: String(g.id), name: g.name || g.id })),
    failed: [models.status === 'rejected' ? 'models' : '', groups.status === 'rejected' ? 'insight groups' : ''].filter(Boolean),
  };
  catalogCache = { at: Date.now(), value };
  return value;
}

// -------------------------------------------------------------- voices ---

/**
 * Providers whose voices are not offered. ElevenLabs needs the customer's own
 * ElevenLabs key referenced on the assistant, which the allowlist keeps off
 * (and Telnyx lists none without one). The others are speech-to-speech
 * models' own voices: they speak only with that model as the "LLM", never
 * with the model a receptionist runs. Telnyx's docs leave PersonaPlex out too.
 */
const VOICES_NOT_OFFERED = new Set(['elevenlabs', 'openailive', 'personaplex', 'nemotronvoicechat']);

/**
 * How each provider is written at the front of a voice -- for a voice Telnyx
 * lists by its bare id. Telnyx's list gives the whole `Provider.Model.Voice`
 * today; this is only the fallback, and a provider not here is skipped rather
 * than guessed at.
 */
const VOICE_PREFIX = {
  telnyx: 'Telnyx', aws: 'AWS', azure: 'Azure', minimax: 'Minimax', resemble: 'Resemble', inworld: 'Inworld',
  fishaudio: 'FishAudio', soniox: 'Soniox', assemblyai: 'AssemblyAI', xai: 'xAI', humain: 'Humain', google: 'Google',
};

/**
 * Which model a provider opens on, as in Telnyx's own editor (its defaults:
 * Telnyx Ultra, MiniMax's newest, Inworld Mini...); the rest follow by name.
 */
const MODEL_ORDER = {
  telnyx: ['Ultra', 'KokoroTTS'],
  minimax: ['speech-2.8-turbo', 'speech-2.6-turbo', 'speech-02-turbo'],
  inworld: ['Mini', 'Max'],
  fishaudio: ['s2.1-pro', 's2-pro', 's1'],
  resemble: ['Turbo', 'Pro'],
  google: ['gemini-2.5-flash-tts', 'gemini-2.5-pro-tts'],
};

/** Providers whose voices are `Provider.Voice`, with no model between. */
const MODELLESS_PROVIDERS = new Set(['azure', 'humain', 'xai']);

/** How each provider is named in the picker. */
const PROVIDER_NAME = {
  telnyx: 'Telnyx', aws: 'Amazon Polly', azure: 'Microsoft Azure', minimax: 'MiniMax', resemble: 'Resemble AI',
  inworld: 'Inworld', fishaudio: 'Fish Audio', soniox: 'Soniox', assemblyai: 'AssemblyAI', xai: 'xAI', humain: 'Humain',
  google: 'Google',
};

/**
 * Telnyx's voice list, as the picker offers it: provider, then model, then
 * each voice as [voice, name, language] -- `voice` exactly what goes in the
 * assistant's voice_settings.voice. Grouped so the page can show names alone:
 * the same name recurs across models and languages (MiniMax has its "Calm
 * Woman" in six languages and three models), and it is the provider, model
 * and language pickers above the name that tell them apart.
 */
export function voiceGroups(list) {
  const providers = new Map();
  const seen = new Set();
  for (const v of Array.isArray(list) ? list : []) {
    const provider = String(v?.provider ?? '').trim().toLowerCase();
    if (!/^[a-z0-9]{1,30}$/.test(provider) || VOICES_NOT_OFFERED.has(provider)) continue;
    const listedModel = String(v.model_id ?? v.model ?? '').trim();
    let voice = [v.id, v.voice_id].map((s) => (typeof s === 'string' ? s.trim() : '')).find((s) => s.includes('.'));
    if (!voice) {
      const bare = String(v.voice_id ?? v.id ?? '').trim();
      const model = listedModel || (provider === 'aws' ? 'Polly' : '');
      // A Telnyx voice is nothing without its model (KokoroTTS, Ultra...).
      if (!bare || !VOICE_PREFIX[provider] || (provider === 'telnyx' && !model)) continue;
      voice = [VOICE_PREFIX[provider], model, bare].filter(Boolean).join('.');
    }
    if (!VOICE_NAME.test(voice) || seen.has(voice)) continue;
    seen.add(voice);
    // The model: as listed; else none for the providers that have none
    // (whose voices have dots of their own: Azure.en-US-Grant:MAI-Voice-2.1-Flash);
    // else what sits between the provider and the voice (AWS.Polly.<voice>).
    const model = (
      listedModel || (MODELLESS_PROVIDERS.has(provider) ? '' : voice.split('.').slice(1, -1).join('.'))
    ).slice(0, 60);
    const name = String(v.name || voice.split('.').pop()).trim().slice(0, 80);
    const language = /^[A-Za-z0-9_-]{1,16}$/.test(String(v.language ?? '')) ? String(v.language) : '';

    if (!providers.has(provider)) providers.set(provider, new Map());
    const models = providers.get(provider);
    if (!models.has(model)) models.set(model, []);
    models.get(model).push([voice, name, language]);
  }
  const byName = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true });
  const rank = (provider, model) => {
    const i = (MODEL_ORDER[provider] ?? []).indexOf(model);
    return i === -1 ? Infinity : i;
  };
  return [...providers]
    .map(([id, models]) => ({
      id,
      name: PROVIDER_NAME[id] ?? id,
      models: [...models]
        .map(([model, voices]) => ({ id: model, voices: voices.sort((a, b) => byName(a[1], b[1]) || byName(a[0], b[0])) }))
        .sort((a, b) => rank(id, a.id) - rank(id, b.id) || byName(a.id, b.id)),
    }))
    .sort((a, b) => (a.id === 'telnyx' ? -1 : b.id === 'telnyx' ? 1 : byName(a.name, b.name)));
}

let voicesCache = null;

/**
 * Every voice Telnyx offers an assistant, from Telnyx's own list
 * (GET /text-to-speech/voices, all providers). Cached like the catalog; a
 * failure is said, not cached, so the next open asks again.
 */
export async function telnyxVoices() {
  if (voicesCache && voicesCache.at > Date.now() - CATALOG_TTL_MS) return voicesCache.value;
  const { apiKey, problem } = telnyxReady();
  if (!apiKey) return { available: false, problem, providers: [] };
  try {
    const out = await telnyxRequest({ apiKey, method: 'GET', path: '/text-to-speech/voices', what: "Telnyx's voices" });
    const value = { available: true, problem: null, providers: voiceGroups(Array.isArray(out) ? out : out?.voices ?? []) };
    voicesCache = { at: Date.now(), value };
    return value;
  } catch (err) {
    return { available: false, problem: `Telnyx did not return its voices just now (${err.message}).`, providers: [] };
  }
}

/** Test seam: the catalog and voices are cached per process. */
export const forgetCatalog = () => {
  catalogCache = null;
  voicesCache = null;
};

// ---------------------------------------------------------------- test ---

/**
 * One message to the receptionist's agent, through Telnyx's chat endpoint --
 * Telnyx's "test your assistant", typed rather than spoken. It talks to the
 * agent as it was last pushed, which is the saved receptionist; unsaved edits
 * are not in it, and the page says so.
 */
export async function chatWithReceptionist(row, { content, conversationId }) {
  const { apiKey, problem } = telnyxReady();
  if (!apiKey) throw new HttpError(503, problem);
  const own = String(row.assistant_id || '').trim();
  const id = row.managed_assistant_id || (own && !SIP_ADDRESS.test(own) ? own : '');
  if (!id) {
    throw new HttpError(409, 'This receptionist has no assistant at Telnyx yet -- save it, and check the Agent column says synced.');
  }
  const res = await telnyxRequest({
    apiKey,
    method: 'POST',
    path: `/ai/assistants/${encodeURIComponent(id)}/chat`,
    body: { content, conversation_id: conversationId },
    what: 'the test conversation',
  });
  return { content: String(res?.content ?? '') };
}

function settleSync(id, { status, error }) {
  db.prepare(
    `UPDATE ai_receptionists
        SET agent_sync = ?, agent_sync_error = ?, agent_synced_at = datetime('now')
      WHERE id = ?`,
  ).run(status, error, id);
  return { status, error };
}
