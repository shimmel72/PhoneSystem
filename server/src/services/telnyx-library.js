/**
 * Telnyx's template library, as data.
 *
 * Telnyx publishes starter templates for its AI assistants -- on its website
 * (telnyx.com/templates) and in the "Create new assistant" dialog of its
 * portal -- but its API has no endpoint that lists them: they live in
 * Telnyx's own front end. So the ones offered here are copied in, each as
 * the assistant Telnyx's template creates, in Telnyx's own field names, with
 * the page it came from. A template is applied exactly like an assistant
 * picked from the platform's Telnyx account (assistantToForm in
 * services/ai-receptionist.js), through the same allowlist.
 *
 * Each entry:
 *   id          'library-<slug>' -- unique, and how the browser asks for it
 *   name        as Telnyx titles it
 *   category    Telnyx's category for it (Support, Scheduling & Booking, ...)
 *   description one line, as Telnyx describes it
 *   source      the Telnyx page it was copied from
 *   assistant   the assistant the template creates: instructions, greeting,
 *               tools, and conversation_flow for a workflow template
 *
 * Empty until the templates can be read from Telnyx -- never filled with
 * text that only looks like Telnyx's.
 */
export const TELNYX_LIBRARY = [];

export const libraryTemplate = (id) => TELNYX_LIBRARY.find((t) => t.id === id) ?? null;
