import fs from 'node:fs';
import path from 'node:path';

/**
 * Telnyx's AI assistant templates -- the ones its "Create new assistant"
 * dialog offers, single prompt ("Classic") and conversation workflow.
 *
 * Telnyx's API has no endpoint that lists them: they are data inside Mission
 * Control's own front-end code. scripts/telnyx-templates.mjs reads them out
 * of that code (parsing it, never running it) into telnyx-library.json
 * beside this file, and this turns each into the assistant it describes, in
 * the API's field names, so it is applied exactly like an assistant picked
 * from the platform's Telnyx account (assistantToForm in
 * services/ai-receptionist.js) -- through the same allowlist, with the same
 * list of what did not carry over.
 *
 * The JSON keeps Telnyx's front-end shape on purpose, so a refresh is a
 * straight copy; the translation lives here, where it is tested:
 *
 *   __voice__ {provider, model, voice}   -> voice_settings.voice "Telnyx.Ultra.<id>"
 *   dynamic_variables [{name, default}]  -> dynamic_variables {name: default}
 *   template_type                        -> mode: 'workflow' | 'single'
 */

const FILE = path.join(path.dirname(new URL(import.meta.url).pathname), 'telnyx-library.json');

let loaded = null;

function load() {
  if (loaded) return loaded;
  let raw = { templates: [] };
  try {
    raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    // No copy yet, or an unreadable one: no library, not a crash.
  }
  const seen = new Set();
  const templates = (raw.templates ?? []).map((t) => toEntry(t, seen)).filter(Boolean);
  // Blank first, as Telnyx's dialog puts it -- for each way of writing an
  // agent -- and the rest in Telnyx's order. (The dialog adds its blank
  // separately, so the copy has it wherever the module declared it.)
  const blank = (t) => /^blank\b/i.test(t.name);
  templates.sort((a, b) => Number(blank(b)) - Number(blank(a)));
  loaded = { source: raw.source ?? '', fetched_at: raw.fetched_at ?? '', templates };
  return loaded;
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** Pure, for its tests: one template as Telnyx's front end holds it, to a library entry. */
export function toEntry(t, seen = new Set()) {
  const name = String(t?.template?.name ?? t?.name ?? '').trim();
  if (!name) return null;
  let id = `library-${slug(name) || 'template'}`;
  while (seen.has(id)) id = `${id}-2`;
  seen.add(id);

  const v = t.__voice__;
  const voice = v?.voice
    ? String(v.voice).includes('.')
      ? String(v.voice)
      : [v.provider, v.model, v.voice].filter(Boolean).join('.')
    : '';
  const variables = Array.isArray(t.dynamic_variables)
    ? t.dynamic_variables.filter((d) => d?.name)
    : Object.entries(t.dynamic_variables ?? {}).map(([k, d]) => ({ name: k, default: d }));

  return {
    id,
    name,
    description: String(t.template?.description ?? t.description ?? ''),
    category: String(t.category ?? ''),
    // Telnyx files some templates under a second use case as well.
    categories: [t.category, ...(t.secondary_categories ?? [])].filter(Boolean).map(String),
    mode: t.template_type === 'conversation_workflow' || t.conversation_flow?.nodes?.length ? 'workflow' : 'single',
    // What each variable is for, as Telnyx wrote it -- shown beside the
    // variables once a template is applied.
    variables: variables.map((d) => ({ name: String(d.name), description: String(d.description ?? '') })),
    assistant: {
      name,
      model: t.model,
      description: t.template?.description ?? t.description,
      instructions: String(t.instructions ?? ''),
      greeting: t.greeting ?? '',
      ...(voice
        ? {
            voice_settings: {
              voice,
              ...(v.voice_speed !== undefined ? { voice_speed: v.voice_speed } : {}),
              ...(v.expressive_mode !== undefined ? { expressive_mode: v.expressive_mode } : {}),
              ...(v.background_audio ? { background_audio: v.background_audio } : {}),
            },
          }
        : {}),
      transcription: t.transcription,
      interruption_settings: t.interruption_settings,
      dynamic_variables: Object.fromEntries(variables.map((d) => [String(d.name), d.default == null ? '' : String(d.default)])),
      tools: t.tools ?? [],
      ...(t.conversation_flow ? { conversation_flow: t.conversation_flow } : {}),
    },
  };
}

/** Every template, in the order Telnyx's dialog lists them. */
export function libraryTemplates() {
  return load().templates;
}

export const libraryTemplate = (id) => load().templates.find((t) => t.id === id) ?? null;

/** Where and when the copy was taken, for saying so. */
export const librarySource = () => ({ source: load().source, fetched_at: load().fetched_at });

/** Test seam: the library is read once per process. */
export const forgetLibrary = () => {
  loaded = null;
};
