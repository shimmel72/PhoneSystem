import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { may } from '../lib/may';
import { api } from '../lib/api';
import { patch, post } from '../lib/hooks';
import { Button, ErrorNote, Field, Input, Select, Toggle, cx } from './ui';
import { TemplateDialog, type AgentMode, type TemplateChoice } from './ai-template-dialog';
import { STARTER_FLOW, WorkflowEditor, type Flow } from './ai-workflow-editor';
import { VoicePicker } from './ai-voice-picker';

/**
 * The parts of an AI receptionist's editor that mirror Telnyx's own assistant
 * editor: where it starts from, which model and voice, how it listens, its
 * extra tools, how a call is handled, what is analysed afterwards, and a test
 * conversation. What it may transfer to and where it sends a caller it cannot
 * help stay in pages/Routing.tsx, beside the menu editor they share a
 * destination picker with.
 *
 * Everything here lands in `form.agent_settings`, in Telnyx's own field
 * names, and the server holds it to an allowlist (AGENT_SETTINGS in
 * server/src/services/ai-receptionist.js) -- so these panels offer exactly
 * what will save, and nothing that would let a receptionist reach past its
 * own options.
 */

export const TEXTAREA =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-brand-500 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100';

type Settings = Record<string, any>;
type Props = { form: any; set: (p: any) => void };

/** Drop what is empty, so the stored settings are only what somebody chose. */
function prune(value: any): any {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const p = prune(v);
      if (p === undefined) continue;
      if (p && typeof p === 'object' && !Array.isArray(p) && !Object.keys(p).length) continue;
      out[k] = p;
    }
    return out;
  }
  return value;
}

/** Reading and writing one section of `form.agent_settings`. */
function useSettings({ form, set }: Props) {
  const settings: Settings = form.agent_settings ?? {};
  const put = (key: string, value: any) => set({ agent_settings: prune({ ...settings, [key]: value }) });
  const putIn = (key: string, sub: string, value: any) => put(key, { ...(settings[key] ?? {}), [sub]: value });
  return { settings, put, putIn };
}

/** A number input whose empty means "not set" rather than zero. */
const num = (v: string) => (v === '' ? undefined : Number(v));

export type Catalog = {
  available: boolean;
  problem: string | null;
  models: string[];
  default_model: string;
  transcription_models: string[];
  noise_suppression: string[];
  insight_groups: { id: string; name: string }[];
  failed?: string[];
};

export function useAiCatalog() {
  return useQuery({
    queryKey: ['ai-receptionists', 'telnyx-catalog'],
    queryFn: () => api<Catalog>('/routing/ai-receptionists/telnyx/catalog'),
    staleTime: 10 * 60_000,
  });
}

function CatalogNote({ catalog }: { catalog?: Catalog }) {
  if (!catalog) return null;
  if (!catalog.available) {
    return (
      <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
        {catalog.problem} The lists below are not loaded from Telnyx; you can still type values.
      </p>
    );
  }
  if (catalog.failed?.length) {
    return (
      <p className="text-xs text-amber-700 dark:text-amber-300">
        Telnyx did not return its {catalog.failed.join(' or ')} list just now; type a value or try again shortly.
      </p>
    );
  }
  return null;
}

// ----------------------------------------------------- template header ---

/** What the last template applied brought, and what it left behind. */
export type Applied = {
  name: string;
  skipped: string[];
  variables?: { name: string; description: string }[];
  setup?: string[];
  /** For an existing receptionist, saved and pushed at once: how that went. */
  sync?: string;
  syncError?: string;
};

/**
 * How the agent is written, and the way to start it again from a template.
 *
 * On a receptionist that exists, choosing a template saves it and pushes it
 * to Telnyx at once -- that is the point of choosing one -- after saying what
 * it replaces. On a new one there is nothing at Telnyx yet: the template
 * fills the form, and the first save creates the agent.
 */
function TemplateHeader({
  form, set, row, applied, onApplied,
}: Props & { row?: any | null; applied?: Applied | null; onApplied: (a: Applied) => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mode: AgentMode = form.agent_settings?.mode === 'workflow' ? 'workflow' : 'single';

  const chosen = async (choice: TemplateChoice) => {
    const fields = { ...choice.form, agent_settings: { ...(choice.form.agent_settings ?? {}), mode: choice.mode } };
    if (!row) {
      set({ ...fields, ...(form.name || /^blank/i.test(choice.source.name) ? {} : { name: choice.source.name }) });
      onApplied({ name: choice.source.name, skipped: choice.skipped, variables: choice.variables, setup: choice.setup });
      setOpen(false);
      return;
    }
    const ok = window.confirm(
      `Start “${row.name}” again from “${choice.source.name}”? Its instructions, greeting, voice and agent settings are ` +
        'replaced and pushed to Telnyx now. Its name, numbers, transfer options and fallbacks stay as they are.',
    );
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      const saved: any = await patch(`/routing/ai-receptionists/${row.id}`, fields);
      set(fields);
      onApplied({
        name: choice.source.name,
        skipped: choice.skipped,
        variables: choice.variables,
        setup: choice.setup,
        sync: saved?.agent_sync,
        syncError: saved?.agent_sync_error,
      });
      qc.invalidateQueries({ queryKey: ['ai-receptionists'] });
      setOpen(false);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-slate-500 dark:text-neutral-400">Written as</span>
          <div className="inline-flex rounded-lg border border-slate-200 p-0.5 dark:border-neutral-700" role="radiogroup" aria-label="How it is written">
            {(['single', 'workflow'] as AgentMode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                onClick={() =>
                  set({
                    agent_settings: prune({
                      ...(form.agent_settings ?? {}),
                      mode: m,
                      ...(m === 'workflow' && !form.agent_settings?.conversation_flow ? { conversation_flow: STARTER_FLOW } : {}),
                    }),
                  })
                }
                className={cx(
                  'rounded-md px-2.5 py-1 text-xs font-medium',
                  mode === m ? 'bg-brand-600 text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
                )}
              >
                {m === 'single' ? 'Single prompt' : 'Conversation workflow'}
              </button>
            ))}
          </div>
        </div>
        <Button size="sm" disabled={saving} onClick={() => setOpen(true)}>
          {saving ? 'Saving…' : row ? 'Start again from a template…' : 'Choose a template…'}
        </Button>
      </div>
      <ErrorNote error={error} />
      {applied && (
        <div
          className={cx(
            'rounded-lg border px-3 py-2 text-xs',
            applied.sync === 'failed'
              ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300',
          )}
        >
          {applied.sync === 'failed'
            ? `Saved from “${applied.name}”, but Telnyx refused the push: ${applied.syncError}`
            : applied.sync
              ? `Started again from “${applied.name}”, saved and pushed to Telnyx (${applied.sync}). Customise it below.`
              : `From the template “${applied.name}”. Customise it, then save to create the agent at Telnyx.`}
          {applied.skipped.length > 0 && (
            <ul className="mt-1 list-disc pl-4">
              {applied.skipped.map((s) => (
                <li key={s}>Not carried over — {s}</li>
              ))}
            </ul>
          )}
          {!!applied.setup?.length && (
            <>
              <p className="mt-2 font-medium">Before callers reach it</p>
              <ul className="mt-1 list-disc pl-4">
                {applied.setup.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <TemplateDialog open={open} initialMode={mode} onClose={() => setOpen(false)} onChosen={chosen} applying={saving} />
    </div>
  );
}

// -------------------------------------------------------------- agent ---

export function AgentPanel(
  props: Props & { catalog?: Catalog; row?: any | null; applied?: Applied | null; onApplied: (a: Applied) => void },
) {
  const { form, set, catalog, row, applied, onApplied } = props;
  const { settings, put } = useSettings(props);
  const workflow = settings.mode === 'workflow';
  const help = Object.fromEntries((applied?.variables ?? []).map((v) => [v.name, v.description]));
  const mode = settings.greeting_mode ?? 'speaks';
  const vars: Record<string, string> = settings.dynamic_variables ?? {};
  const entries = Object.entries(vars);
  const [draft, setDraft] = useState<{ key: string; value: string }>({ key: '', value: '' });
  // Support staff change the words and not the agent: see AGENT in pages/Routing.tsx.
  const whole = may('PATCH /api/routing/:resource/:id#agent_settings');

  return (
    <div className="space-y-4">
      {whole && <>
      <TemplateHeader form={form} set={set} row={row} applied={applied} onApplied={onApplied} />
      <CatalogNote catalog={catalog} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Model" hint="The language model the agent thinks with. Telnyx runs these itself.">
          <Select value={settings.model ?? ''} onChange={(e) => put('model', e.target.value || undefined)}>
            <option value="">Platform default ({catalog?.default_model ?? '…'})</option>
            {(catalog?.models ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Greeting" hint="How the call opens">
          <Select value={mode} onChange={(e) => put('greeting_mode', e.target.value === 'speaks' ? undefined : e.target.value)}>
            <option value="speaks">Agent speaks first, with the greeting below</option>
            <option value="generated">Agent speaks first, with a greeting it writes itself</option>
            <option value="waits">Agent waits for the caller to speak</option>
          </Select>
        </Field>
      </div>
      </>}

      {mode === 'speaks' && (
        <Field label="What it says first" hint="Spoken, not a recording. {{caller_name}} and other variables work here.">
          <Input
            value={form.greeting ?? ''}
            onChange={(e) => set({ greeting: e.target.value })}
            placeholder="Thanks for calling Acme Manufacturing — how can I help?"
          />
        </Field>
      )}

      <Field
        label={workflow ? 'Main instructions' : 'Instructions'}
        hint={
          workflow
            ? 'Who it is and the rules for every step. Steps that add to the main instructions build on these; the list of transfers is added for it automatically.'
            : 'Who it is, what it knows and what it must never say. The list of transfers is added for it automatically.'
        }
      >
        <textarea
          className={TEXTAREA}
          rows={8}
          value={form.instructions ?? ''}
          onChange={(e) => set({ instructions: e.target.value })}
          placeholder={
            'You are the receptionist for Acme Manufacturing in Cleveland.\n' +
            'We are open 8am to 5pm Eastern, Monday to Friday.\n' +
            'Be brief. Never quote prices or promise a delivery date.'
          }
        />
      </Field>

      {workflow && whole && (
        <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
          <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Workflow</p>
          <p className="mb-3 text-xs text-slate-500 dark:text-neutral-400">
            The steps of the conversation and when it moves between them — Telnyx’s conversation workflow.
          </p>
          <WorkflowEditor
            flow={(settings.conversation_flow as Flow) ?? STARTER_FLOW}
            onChange={(f) => put('conversation_flow', f)}
            models={catalog?.models ?? []}
          />
        </div>
      )}

      {whole && <>
      <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
        <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Dynamic variables</p>
        <p className="mb-2 text-xs text-slate-500 dark:text-neutral-400">
          Use them as {'{{name}}'} in the greeting and instructions. Every call already carries{' '}
          <code>{'{{caller_number}}'}</code>, <code>{'{{caller_name}}'}</code> and <code>{'{{account_name}}'}</code>;
          these are defaults for the rest.
        </p>
        <div className="space-y-1">
          {entries.map(([k, v]) => (
            <div key={k} className="grid items-center gap-2 sm:grid-cols-[200px_1fr_auto]">
              <code className="truncate text-xs text-slate-700 dark:text-neutral-300" title={help[k] || undefined}>
                {`{{${k}}}`}
                {help[k] && <span className="block truncate font-sans text-[11px] text-slate-500 dark:text-neutral-400">{help[k]}</span>}
              </code>
              <Input value={v} aria-label={help[k] || k} onChange={(e) => put('dynamic_variables', { ...vars, [k]: e.target.value })} />
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  const next = { ...vars };
                  delete next[k];
                  put('dynamic_variables', Object.keys(next).length ? next : undefined);
                }}
              >
                Remove
              </Button>
            </div>
          ))}
          <div className="grid items-end gap-2 sm:grid-cols-[200px_1fr_auto]">
            <Input
              value={draft.key}
              placeholder="business_hours"
              onChange={(e) => setDraft({ ...draft, key: e.target.value.replace(/[^A-Za-z0-9_]/g, '_') })}
            />
            <Input value={draft.value} placeholder="Default value" onChange={(e) => setDraft({ ...draft, value: e.target.value })} />
            <Button
              size="sm"
              disabled={!/^[A-Za-z_][A-Za-z0-9_]*$/.test(draft.key)}
              onClick={() => {
                put('dynamic_variables', { ...vars, [draft.key]: draft.value });
                setDraft({ key: '', value: '' });
              }}
            >
              Add
            </Button>
          </div>
        </div>
        <div className="mt-3 grid gap-4 sm:grid-cols-[1fr_180px]">
          <Field
            label="Variables webhook"
            hint="Optional. Telnyx asks this address for values when a call starts; it must answer { &quot;dynamic_variables&quot;: { … } }."
          >
            <Input
              value={settings.dynamic_variables_webhook_url ?? ''}
              placeholder="https://example.com/telnyx/variables"
              onChange={(e) => put('dynamic_variables_webhook_url', e.target.value || undefined)}
            />
          </Field>
          <Field label="Webhook timeout (ms)" hint="1–10000; defaults are used past it">
            <Input
              type="number"
              value={settings.dynamic_variables_webhook_timeout_ms ?? ''}
              onChange={(e) => put('dynamic_variables_webhook_timeout_ms', num(e.target.value))}
            />
          </Field>
        </div>
      </div>

      <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
        <Field
          label="Use your own Telnyx assistant instead"
          hint="Leave blank and the portal builds and maintains the assistant from this form. Fill it in only for an assistant this account manages itself at Telnyx — then none of the settings here are pushed."
        >
          <Input
            value={form.assistant_id ?? ''}
            onChange={(e) => set({ assistant_id: e.target.value })}
            placeholder="assistant-4f2c…  or  ai@front-desk.sip.telnyx.com"
          />
        </Field>
      </div>
      </>}
    </div>
  );
}

// -------------------------------------------------------------- voice ---

export function VoicePanel(props: Props) {
  const { form, set } = props;
  const { settings, putIn } = useSettings(props);
  const voice = settings.voice_settings ?? {};
  const bg = voice.background_audio ?? null;
  const bgKind = !bg ? 'none' : bg.type === 'media_url' ? 'url' : bg.value;

  return (
    <div className="space-y-4">
      <VoicePicker
        value={form.voice ?? ''}
        onChange={(voice) => set({ voice })}
        language={form.language}
        emptyLabel="Telnyx's default voice"
      />
      {!form.voice && (
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          With no voice chosen Telnyx uses its default, and the settings below are not sent.
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Voice speed" hint="0.6 to 1.5, 1.0 is normal. Telnyx Ultra voices.">
          <Input
            type="number"
            step="0.05"
            min={0.6}
            max={1.5}
            value={voice.voice_speed ?? ''}
            onChange={(e) => putIn('voice_settings', 'voice_speed', num(e.target.value))}
          />
        </Field>
        <div className="pt-6">
          <Toggle
            checked={Boolean(voice.expressive_mode)}
            onChange={(v) => putIn('voice_settings', 'expressive_mode', v || undefined)}
            label="Expressive speech (Telnyx Ultra voices)"
          />
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-[1fr_1fr_120px]">
        <Field label="Background sound" hint="Played under the conversation">
          <Select
            value={bgKind}
            onChange={(e) => {
              const k = e.target.value;
              putIn(
                'voice_settings',
                'background_audio',
                k === 'none'
                  ? undefined
                  : k === 'url'
                    ? { type: 'media_url', value: '' }
                    : { type: 'predefined_media', value: k, volume: bg?.volume ?? 0.5 },
              );
            }}
          >
            <option value="none">None</option>
            <option value="office">Office</option>
            <option value="silence">Silence</option>
            <option value="url">An MP3 of your own</option>
          </Select>
        </Field>
        {bgKind === 'url' ? (
          <Field label="MP3 address" hint="https://, looped">
            <Input
              value={bg?.value ?? ''}
              onChange={(e) => putIn('voice_settings', 'background_audio', { type: 'media_url', value: e.target.value })}
            />
          </Field>
        ) : bgKind === 'office' || bgKind === 'silence' ? (
          <Field label="Volume" hint="0.1 to 1.0">
            <Input
              type="number"
              step="0.1"
              min={0.1}
              max={1}
              value={bg?.volume ?? ''}
              onChange={(e) =>
                putIn('voice_settings', 'background_audio', { ...bg, volume: num(e.target.value) })
              }
            />
          </Field>
        ) : (
          <div />
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="While a tool runs" hint="What the caller hears while a webhook answers">
          <Select
            value={voice.tool_call_audio ? 'typing' : 'none'}
            onChange={(e) =>
              putIn(
                'voice_settings',
                'tool_call_audio',
                e.target.value === 'typing' ? { type: 'predefined_media', value: 'typing', volume: 0.5 } : undefined,
              )
            }
          >
            <option value="none">Nothing</option>
            <option value="typing">Keyboard typing</option>
          </Select>
        </Field>
      </div>
    </div>
  );
}

// ------------------------------------------------------ transcription ---

export function TranscriptionPanel(props: Props & { catalog?: Catalog }) {
  const { form, set, catalog } = props;
  const { settings, put, putIn } = useSettings(props);
  const t = settings.transcription ?? {};
  const s = t.settings ?? {};
  const interrupt = settings.interruption_settings ?? {};
  const putSetting = (k: string, v: any) => putIn('transcription', 'settings', { ...s, [k]: v });
  const flux = (t.model ?? '') === 'deepgram/flux';

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Speech-to-text model" hint="Deepgram Flux is built for taking turns in conversation">
          <Select value={t.model ?? ''} onChange={(e) => putIn('transcription', 'model', e.target.value || undefined)}>
            <option value="">Telnyx default</option>
            {(catalog?.transcription_models ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Language" hint="en, es, fr… or auto to detect it">
          <Input value={form.language ?? 'en'} onChange={(e) => set({ language: e.target.value })} />
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Toggle checked={Boolean(s.smart_format)} onChange={(v) => putSetting('smart_format', v || undefined)} label="Smart formatting (dates, money, addresses)" />
        <Toggle checked={Boolean(s.numerals)} onChange={(v) => putSetting('numerals', v || undefined)} label="Write numbers as digits" />
      </div>
      <Field label="Key terms" hint="Names and words it should expect — products, street names, the company's name">
        <Input value={s.keyterm ?? ''} onChange={(e) => putSetting('keyterm', e.target.value || undefined)} placeholder="Acme, Euclid Avenue, ProLine 400" />
      </Field>

      {flux && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="End-of-turn confidence" hint="0–1; higher waits for a surer end">
            <Input type="number" step="0.05" min={0} max={1} value={s.eot_threshold ?? ''} onChange={(e) => putSetting('eot_threshold', num(e.target.value))} />
          </Field>
          <Field label="Eager end of turn" hint="0–1; replies early when this sure">
            <Input type="number" step="0.05" min={0} max={1} value={s.eager_eot_threshold ?? ''} onChange={(e) => putSetting('eager_eot_threshold', num(e.target.value))} />
          </Field>
          <Field label="End-of-turn timeout (ms)" hint="Silence that ends a turn regardless">
            <Input type="number" value={s.eot_timeout_ms ?? ''} onChange={(e) => putSetting('eot_timeout_ms', num(e.target.value))} />
          </Field>
        </div>
      )}

      <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-neutral-800">
        <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Interruptions</p>
        <Toggle
          checked={interrupt.enable !== false}
          onChange={(v) => put('interruption_settings', { ...interrupt, enable: v ? undefined : false })}
          label="Callers can interrupt the agent while it speaks"
        />
        <Toggle
          checked={Boolean(interrupt.disable_greeting_interruption)}
          onChange={(v) => put('interruption_settings', { ...interrupt, disable_greeting_interruption: v || undefined })}
          label="But not during the greeting"
        />
        <div className="grid gap-4 pt-2 sm:grid-cols-2">
          <Field label="Interruption prediction" hint="0–1: how readily it stops when the caller is about to speak. Blank or 0 is off.">
            <Input
              type="number"
              step="0.05"
              min={0}
              max={1}
              value={interrupt.interrupt_prediction_threshold ?? ''}
              onChange={(e) => put('interruption_settings', { ...interrupt, interrupt_prediction_threshold: num(e.target.value) })}
            />
          </Field>
          <Field label="Wait before answering (seconds)" hint="After the caller stops, before it starts to speak">
            <Input
              type="number"
              step="0.05"
              min={0}
              max={5}
              value={interrupt.start_speaking_plan?.wait_seconds ?? ''}
              onChange={(e) =>
                put('interruption_settings', {
                  ...interrupt,
                  start_speaking_plan: { ...(interrupt.start_speaking_plan ?? {}), wait_seconds: num(e.target.value) },
                })
              }
            />
          </Field>
        </div>
      </div>
    </div>
  );
}

// -------------------------------------------------------------- tools ---

/**
 * The tools beyond transfers. Transfers are the options list, built into a
 * refer tool by the server; hang up is always on. What is left is what
 * Telnyx's editor offers that cannot reach past the receptionist: pressing
 * keys on the line, staying quiet for a turn, and calling a webhook.
 */
export function ExtraToolsPanel(props: Props) {
  const { settings, put } = useSettings(props);
  const tools: any[] = settings.tools ?? [];
  const has = (type: string) => tools.some((t) => t.type === type);
  const toggle = (type: string, on: boolean, tool: any) =>
    put('tools', on ? [...tools, tool] : tools.filter((t) => t.type !== type));
  const webhooks = tools.map((t, i) => ({ t, i })).filter(({ t }) => t.type === 'webhook');
  const replace = (i: number, t: any) => put('tools', tools.map((x, idx) => (idx === i ? t : x)));
  const remove = (i: number) => put('tools', tools.filter((_, idx) => idx !== i));

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <div className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-neutral-800">
          <p className="font-medium text-slate-900 dark:text-neutral-100">Hang up</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">Always on — the agent ends the call when it is done</p>
        </div>
        <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800">
          <Toggle checked={has('send_dtmf')} onChange={(v) => toggle('send_dtmf', v, { type: 'send_dtmf', send_dtmf: {} })} label="Send keypresses" />
          <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">Lets the agent press keys on the line</p>
        </div>
        <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800">
          <Toggle checked={has('skip_turn')} onChange={(v) => toggle('skip_turn', v, { type: 'skip_turn', skip_turn: {} })} label="Skip turn" />
          <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">Lets it stay quiet when the caller is not finished</p>
        </div>
      </div>

      <div className="flex items-center justify-between pt-2">
        <div>
          <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Webhooks</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            Calls your system mid-conversation — look up an order, book an appointment. Telnyx calls these, not this server.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() =>
            put('tools', [
              ...tools,
              { type: 'webhook', webhook: { name: '', description: '', url: '', method: 'POST' } },
            ])
          }
        >
          Add webhook
        </Button>
      </div>
      {webhooks.map(({ t, i }) => (
        <WebhookTool key={i} tool={t} onChange={(next) => replace(i, next)} onRemove={() => remove(i)} />
      ))}
    </div>
  );
}

function WebhookTool({ tool, onChange, onRemove }: { tool: any; onChange: (t: any) => void; onRemove: () => void }) {
  const w = tool.webhook ?? {};
  const setW = (patchObj: any) => onChange({ ...tool, webhook: prune({ ...w, ...patchObj }) });
  const headers: { name: string; value: string }[] = w.headers ?? [];
  const [schemaText, setSchemaText] = useState(w.body_parameters ? JSON.stringify(w.body_parameters, null, 2) : '');
  const [schemaError, setSchemaError] = useState('');

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="grid gap-3 sm:grid-cols-[200px_1fr_auto]">
        <Field label="Name">
          <Input value={w.name ?? ''} placeholder="lookup_order" onChange={(e) => setW({ name: e.target.value.replace(/[^A-Za-z0-9_-]/g, '_') })} />
        </Field>
        <Field label="When to use it" hint="The agent decides from this">
          <Input value={w.description ?? ''} placeholder="Look up an order by its number" onChange={(e) => setW({ description: e.target.value })} />
        </Field>
        <div className="pt-6">
          <Button size="sm" variant="ghost" onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[110px_1fr_140px]">
        <Field label="Method">
          <Select value={w.method ?? 'POST'} onChange={(e) => setW({ method: e.target.value })}>
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </Select>
        </Field>
        <Field label="URL" hint="https://. {id} in the path is filled in by the agent">
          <Input value={w.url ?? ''} placeholder="https://example.com/orders/{id}" onChange={(e) => setW({ url: e.target.value })} />
        </Field>
        <Field label="Timeout (ms)">
          <Input type="number" value={tool.timeout_ms ?? ''} onChange={(e) => onChange(prune({ ...tool, timeout_ms: num(e.target.value) }))} />
        </Field>
      </div>
      <Toggle checked={Boolean(w.async)} onChange={(v) => setW({ async: v || undefined })} label="Don't wait for the answer (fire and forget)" />
      <div>
        <p className="mb-1 text-xs font-medium text-slate-700 dark:text-neutral-300">Headers</p>
        {headers.map((h, idx) => (
          <div key={idx} className="mb-1 grid gap-2 sm:grid-cols-[200px_1fr_auto]">
            <Input value={h.name} placeholder="Authorization" onChange={(e) => setW({ headers: headers.map((x, j) => (j === idx ? { ...x, name: e.target.value } : x)) })} />
            <Input value={h.value} placeholder="Bearer …" onChange={(e) => setW({ headers: headers.map((x, j) => (j === idx ? { ...x, value: e.target.value } : x)) })} />
            <Button size="sm" variant="ghost" onClick={() => setW({ headers: headers.filter((_, j) => j !== idx) })}>
              Remove
            </Button>
          </div>
        ))}
        <Button size="sm" variant="ghost" onClick={() => setW({ headers: [...headers, { name: '', value: '' }] })}>
          Add header
        </Button>
      </div>
      <Field
        label="Body parameters (JSON Schema)"
        hint={schemaError || 'What the agent fills in and sends, e.g. {"type":"object","properties":{"order_number":{"type":"string"}},"required":["order_number"]}'}
        error={schemaError || undefined}
      >
        <textarea
          className={cx(TEXTAREA, 'font-mono text-xs')}
          rows={4}
          value={schemaText}
          onChange={(e) => {
            const text = e.target.value;
            setSchemaText(text);
            if (!text.trim()) {
              setSchemaError('');
              setW({ body_parameters: undefined });
              return;
            }
            try {
              const parsed = JSON.parse(text);
              if (parsed?.type !== 'object') throw new Error('The top level must be {"type": "object", …}');
              setSchemaError('');
              setW({ body_parameters: parsed });
            } catch (err: any) {
              setSchemaError(err?.message?.startsWith('The top') ? err.message : 'Not valid JSON yet');
            }
          }}
        />
      </Field>
    </div>
  );
}

// ------------------------------------------------------- call settings ---

export function CallSettingsPanel(props: Props & { catalog?: Catalog }) {
  const { form, set, catalog } = props;
  const { settings, putIn } = useSettings(props);
  const tel = settings.telephony_settings ?? {};

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Time limit (seconds)" hint="The longest one conversation may run — 30 to 1800. A stuck agent must not hold the call open.">
          <Input type="number" value={form.max_seconds ?? 300} onChange={(e) => set({ max_seconds: Number(e.target.value) })} />
        </Field>
        <Field
          label="Status"
          hint={form.status === 'active' ? 'Disabling stops it answering' : 'Disabled: callers sent here reach nothing until this is set back'}
        >
          <Select value={form.status ?? 'active'} onChange={(e) => set({ status: e.target.value })}>
            <option value="active">Active</option>
            <option value="disabled">Disabled</option>
          </Select>
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Check in after silence (seconds)" hint="The agent asks whether the caller is still there">
          <Input type="number" value={tel.user_idle_reply_secs ?? ''} onChange={(e) => putIn('telephony_settings', 'user_idle_reply_secs', num(e.target.value))} />
        </Field>
        <Field label="Give up after silence (seconds)" hint="The agent stops, and the caller goes on to “It could not help”">
          <Input type="number" value={tel.user_idle_timeout_secs ?? ''} onChange={(e) => putIn('telephony_settings', 'user_idle_timeout_secs', num(e.target.value))} />
        </Field>
      </div>
      <Field label="Noise suppression" hint="Cleans up the caller's audio before it is transcribed. aiCoustics is tuned for speech recognition.">
        <Select value={tel.noise_suppression ?? ''} onChange={(e) => putIn('telephony_settings', 'noise_suppression', e.target.value || undefined)}>
          <option value="">Telnyx default</option>
          {(catalog?.noise_suppression ?? ['aicoustics', 'krisp', 'deepfilternet', 'disabled']).map((n) => (
            <option key={n} value={n}>
              {n === 'disabled' ? 'Off' : n}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}

// --------------------------------------------------- insights/privacy ---

export function InsightsPanel(props: Props & { catalog?: Catalog }) {
  const { catalog } = props;
  const { settings, put } = useSettings(props);
  const group = settings.insight_settings?.insight_group_id ?? '';
  const known = (catalog?.insight_groups ?? []).some((g) => g.id === group);

  return (
    <div className="space-y-4">
      <Field label="Insights" hint="An insight group from Telnyx runs on every conversation when it ends — a summary, a sentiment, what the caller wanted">
        <Select value={group} onChange={(e) => put('insight_settings', e.target.value ? { insight_group_id: e.target.value } : undefined)}>
          <option value="">None</option>
          {group && !known && <option value={group}>{group}</option>}
          {(catalog?.insight_groups ?? []).map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </Select>
      </Field>
      <Toggle
        checked={settings.privacy_settings?.data_retention !== false}
        onChange={(v) => put('privacy_settings', v ? undefined : { data_retention: false })}
        label="Keep conversation history and insights at Telnyx"
      />
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        Off, Telnyx stores neither, and does not record the conversation either — Telnyx allows no recording without the
        history. It does not change call recording on this phone system, which follows the account's own recording settings.
      </p>
    </div>
  );
}

// --------------------------------------------------------------- test ---

/**
 * Talking to the agent by typing, through Telnyx's chat endpoint. It is the
 * saved agent, not the form: Telnyx holds what was last pushed.
 */
export function TestPanel({ row }: { row: any | null }) {
  const newId = () =>
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).replace(
      /[^A-Za-z0-9_-]/g,
      '',
    );
  const [conversation, setConversation] = useState(newId);
  const [messages, setMessages] = useState<{ who: 'you' | 'agent'; text: string }[]>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ready = useMemo(() => row && (row.agent_sync === 'synced' || row.agent_sync === 'external'), [row]);

  if (!row) {
    return <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">Save the receptionist first. The test talks to the agent at Telnyx, which is made when it is saved.</p>;
  }

  const send = async () => {
    const content = text.trim();
    if (!content) return;
    setText('');
    setError(null);
    setMessages((m) => [...m, { who: 'you', text: content }]);
    setSending(true);
    try {
      const res: any = await post(`/routing/ai-receptionists/${row.id}/chat`, { content, conversation_id: conversation });
      setMessages((m) => [...m, { who: 'agent', text: res?.content || '(no reply)' }]);
    } catch (err) {
      setError(err);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        Type as a caller would. This talks to the agent as it was last saved — save your changes first. A transfer shows up
        as text here; it only moves a real call.
      </p>
      {!ready && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          The agent is not synced with Telnyx ({row.agent_sync || 'never pushed'}). {row.agent_sync_error}
        </p>
      )}
      <div className="h-64 space-y-2 overflow-y-auto rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
        {messages.map((m, i) => (
          <div key={i} className={cx('flex', m.who === 'you' ? 'justify-end' : 'justify-start')}>
            <p
              className={cx(
                'max-w-[80%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm',
                m.who === 'you'
                  ? 'bg-brand-600 text-white'
                  : 'bg-slate-100 text-slate-900 dark:bg-neutral-800 dark:text-neutral-100',
              )}
            >
              {m.text}
            </p>
          </div>
        ))}
        {!messages.length && <p className="text-center text-xs text-slate-400">No messages yet</p>}
      </div>
      <ErrorNote error={error} />
      <div className="flex gap-2">
        <Input
          value={text}
          disabled={!ready || sending}
          placeholder="Hi, I'd like to talk to someone about my bill"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') send();
          }}
        />
        <Button variant="primary" disabled={!ready || sending || !text.trim()} onClick={send}>
          {sending ? 'Sending…' : 'Send'}
        </Button>
        <Button
          onClick={() => {
            setMessages([]);
            setConversation(newId());
          }}
        >
          New conversation
        </Button>
      </div>
    </div>
  );
}
