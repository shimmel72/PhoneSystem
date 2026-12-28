import { RECEPTIONIST_TEMPLATES } from '../data/receptionist-templates.js';

/**
 * The templates a new AI receptionist can start from, as the assistant each
 * describes.
 *
 * Handed on in the shape Telnyx gives an assistant, so that a template of
 * ours and an assistant picked from the platform's Telnyx account go through
 * the same door: assistantToForm in services/ai-receptionist.js, and the same
 * list of what a receptionist may be told to do.
 */

const entry = (t) => ({
  id: t.id,
  name: t.name,
  description: t.description,
  category: t.category,
  categories: [t.category],
  mode: t.mode,
  // What each variable is for, shown beside it once the template is chosen.
  variables: t.variables.map(({ name, description }) => ({ name, description })),
  setup: t.setup,
  assistant: {
    name: t.name,
    instructions: t.instructions,
    greeting: t.greeting,
    dynamic_variables: Object.fromEntries(t.variables.map((v) => [v.name, v.default])),
    ...(t.language ? { transcription: { language: t.language } } : {}),
    ...(t.flow ? { conversation_flow: t.flow } : {}),
    tools: [],
  },
});

const ENTRIES = RECEPTIONIST_TEMPLATES.map(entry);

export const libraryTemplates = () => ENTRIES;

export const libraryTemplate = (id) => ENTRIES.find((t) => t.id === id) ?? null;

/**
 * An id that could only ever have been one of these. `library-` is what the
 * list used before these templates were written, and a page left open since
 * then still sends one: it is told so here instead of being looked up at
 * Telnyx, where nothing has such an id.
 */
export const isLibraryId = (id) => /^(ours|library)-/.test(String(id));
