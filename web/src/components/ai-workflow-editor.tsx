import { useMemo } from 'react';
import { Badge, Button, Field, Input, Select, cx } from './ui';
import { VoicePicker } from './ai-voice-picker';

/**
 * A conversation workflow, as Telnyx defines one: steps (nodes) and the
 * transitions (edges) between them, stored in Telnyx's own shape.
 *
 * Telnyx draws it on a canvas; this lists it -- each step with its
 * instructions and, beneath it, where the conversation can go next and when.
 * The same graph either way, and the canvas positions Telnyx's editor uses
 * are kept untouched, so a workflow opened in Telnyx's portal afterwards is
 * laid out as it was.
 *
 * What a step can be is what a receptionist may carry: a prompt step (the
 * model talks, guided by the step's instructions) or a scripted message
 * (spoken word for word, then on). A transition is taken when the model
 * decides the caller's intent matches, when a variable comparison holds, or
 * -- only after a scripted message -- otherwise. Telnyx's tool steps and
 * hand-offs to other assistants are not offered: see CONVERSATION_FLOW in
 * server/src/services/ai-receptionist.js.
 */

type Node = {
  id: string;
  type: 'prompt' | 'speak';
  name?: string;
  instructions?: string;
  instructions_mode?: 'append' | 'replace';
  message?: string;
  model?: string;
  voice_settings?: { voice: string; voice_speed?: number; expressive_mode?: boolean };
  transcription?: { model?: string; language?: string; settings?: Record<string, number> };
  position?: { x: number; y: number };
};
type Condition =
  | { type: 'llm'; prompt: string }
  | { type: 'expression'; expression: any }
  | { type: 'default' };
type Edge = { id: string; start_node_id: string; condition: Condition; target: { type: 'node'; node_id: string } };
export type Flow = { start_node_id: string; nodes: Node[]; edges?: Edge[] };

const TEXTAREA =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-brand-500 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100';

/** Telnyx's Blank Workflow: one step that adds nothing to the main instructions. */
export const STARTER_FLOW: Flow = {
  start_node_id: 'start',
  nodes: [{ id: 'start', type: 'prompt', name: 'Start', instructions: '', instructions_mode: 'append' }],
  edges: [],
};

const OPS = ['==', '!=', '<', '<=', '>', '>=', 'contains', 'not_contains'] as const;

/** A step id from its name, unique in the flow -- ids are what transitions point at, so they never change after. */
function newId(base: string, taken: Set<string>) {
  const root = (base.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'step').slice(0, 40);
  let id = root;
  for (let i = 2; taken.has(id); i++) id = `${root}_${i}`;
  return id;
}

/** The simple shape of a variable condition this editor writes: variable, operator, value. */
function readComparison(expression: any): { name: string; op: string; value: string } | null {
  if (expression?.type !== 'comparison' || expression.left?.type !== 'variable') return null;
  const r = expression.right;
  if (!['string_literal', 'number_literal', 'bool_literal'].includes(r?.type)) return null;
  return { name: expression.left.name, op: expression.op, value: String(r.value) };
}

function writeComparison(name: string, op: string, value: string) {
  const right =
    value === 'true' || value === 'false'
      ? { type: 'bool_literal', value: value === 'true' }
      : value.trim() !== '' && !Number.isNaN(Number(value))
        ? { type: 'number_literal', value: Number(value) }
        : { type: 'string_literal', value };
  return { type: 'comparison', op, left: { type: 'variable', name }, right };
}

/** What Telnyx would refuse, said before saving rather than after. The server checks the same. */
export function flowProblems(flow: Flow): string[] {
  const out: string[] = [];
  const ids = new Set(flow.nodes.map((n) => n.id));
  if (!flow.nodes.length) out.push('A workflow needs at least one step.');
  if (!ids.has(flow.start_node_id)) out.push('Choose the step the conversation starts on.');
  for (const n of flow.nodes) {
    const outEdges = (flow.edges ?? []).filter((e) => e.start_node_id === n.id);
    if (n.type === 'speak') {
      if (!n.message?.trim()) out.push(`“${n.name || n.id}” needs the message it speaks.`);
      const d = outEdges.filter((e) => e.condition.type === 'default').length;
      if (outEdges.length && d !== 1) out.push(`“${n.name || n.id}” needs exactly one “Otherwise” transition.`);
    }
    for (const e of outEdges) {
      if (!ids.has(e.target.node_id)) out.push(`A transition from “${n.name || n.id}” goes to a step that no longer exists.`);
      if (e.condition.type === 'llm' && !e.condition.prompt.trim()) out.push(`A transition from “${n.name || n.id}” does not say when it is taken.`);
      if (e.condition.type === 'expression' && !readComparison(e.condition.expression)?.name)
        out.push(`A transition from “${n.name || n.id}” needs a variable name.`);
    }
  }
  return out;
}

export function WorkflowEditor({
  flow, onChange, models = [],
}: { flow: Flow; onChange: (f: Flow) => void; models?: string[] }) {
  const edges = flow.edges ?? [];
  const ids = useMemo(() => new Set(flow.nodes.map((n) => n.id)), [flow.nodes]);
  const problems = flowProblems(flow);

  const setNode = (id: string, patch: Partial<Node>) =>
    onChange({ ...flow, nodes: flow.nodes.map((n) => (n.id === id ? ({ ...n, ...patch } as Node) : n)) });
  const setEdge = (id: string, patch: Partial<Edge>) =>
    onChange({ ...flow, edges: edges.map((e) => (e.id === id ? { ...e, ...patch } : e)) });

  const addNode = (type: 'prompt' | 'speak') => {
    const name = type === 'prompt' ? 'New step' : 'Scripted message';
    const id = newId(name, ids);
    const node: Node =
      type === 'prompt'
        ? { id, type, name, instructions: '', instructions_mode: 'append' }
        : { id, type, name, message: '' };
    onChange({ ...flow, nodes: [...flow.nodes, node] });
  };

  const removeNode = (id: string) => {
    const nodes = flow.nodes.filter((n) => n.id !== id);
    onChange({
      start_node_id: flow.start_node_id === id ? nodes[0]?.id ?? '' : flow.start_node_id,
      nodes,
      edges: edges.filter((e) => e.start_node_id !== id && e.target.node_id !== id),
    });
  };

  const addEdge = (from: Node) => {
    const taken = new Set(edges.map((e) => e.id));
    const target = flow.nodes.find((n) => n.id !== from.id)?.id ?? from.id;
    // Telnyx's own rule of thumb: the first transition out of a scripted
    // message is its "otherwise"; anything after that needs a condition.
    const hasDefault = edges.some((e) => e.start_node_id === from.id && e.condition.type === 'default');
    const condition: Condition = from.type === 'speak' && !hasDefault ? { type: 'default' } : { type: 'llm', prompt: '' };
    onChange({
      ...flow,
      edges: [...edges, { id: newId(`${from.id}_to_${target}`, taken), start_node_id: from.id, condition, target: { type: 'node', node_id: target } }],
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Field label="Starts on" hint="The step every conversation begins with">
          <Select value={flow.start_node_id} onChange={(e) => onChange({ ...flow, start_node_id: e.target.value })}>
            {flow.nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name || n.id}
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => addNode('prompt')}>
            Add prompt step
          </Button>
          <Button size="sm" onClick={() => addNode('speak')}>
            Add scripted message
          </Button>
        </div>
      </div>

      {problems.length > 0 && (
        <ul className="list-disc rounded-lg border border-amber-200 bg-amber-50 py-2 pl-7 pr-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}

      {flow.nodes.map((n) => {
        const out = edges.filter((e) => e.start_node_id === n.id);
        return (
          <div
            key={n.id}
            className={cx(
              'rounded-lg border p-3',
              n.id === flow.start_node_id
                ? 'border-brand-300 dark:border-brand-800'
                : 'border-slate-200 dark:border-neutral-800',
            )}
          >
            <div className="mb-2 flex items-center gap-2">
              <Input
                className="max-w-xs font-medium"
                value={n.name ?? ''}
                placeholder={n.id}
                onChange={(e) => setNode(n.id, { name: e.target.value })}
              />
              <Badge tone={n.type === 'speak' ? 'info' : 'neutral'}>{n.type === 'speak' ? 'scripted message' : 'prompt step'}</Badge>
              {n.id === flow.start_node_id && <Badge tone="good">start</Badge>}
              <div className="ml-auto">
                <Button size="sm" variant="ghost" disabled={flow.nodes.length === 1} onClick={() => removeNode(n.id)}>
                  Remove step
                </Button>
              </div>
            </div>

            {n.type === 'speak' ? (
              <Field label="Message" hint="Spoken word for word, with no model turn. {{variables}} work here.">
                <textarea className={TEXTAREA} rows={2} value={n.message ?? ''} onChange={(e) => setNode(n.id, { message: e.target.value })} />
              </Field>
            ) : (
              <div className="space-y-3">
                <Field
                  label="Instructions for this step"
                  hint={
                    n.instructions_mode === 'replace'
                      ? 'Used instead of the main instructions while this step is active. The transfer options are added for it.'
                      : 'Added to the main instructions while this step is active. Leave empty to use the main instructions alone.'
                  }
                >
                  <textarea
                    className={TEXTAREA}
                    rows={4}
                    value={n.instructions ?? ''}
                    onChange={(e) => setNode(n.id, { instructions: e.target.value })}
                  />
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="With the main instructions" hint="Adding keeps the main rules and tone — Telnyx's recommended default">
                    <Select
                      value={n.instructions_mode ?? 'replace'}
                      onChange={(e) => setNode(n.id, { instructions_mode: e.target.value as Node['instructions_mode'] })}
                    >
                      <option value="append">Add to them</option>
                      <option value="replace">Replace them</option>
                    </Select>
                  </Field>
                  <Field label="Model for this step" hint="Blank uses the agent's model">
                    <Select value={n.model ?? ''} onChange={(e) => setNode(n.id, { model: e.target.value || undefined })}>
                      <option value="">The agent's model</option>
                      {models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                <VoicePicker
                  label="Voice for this step"
                  emptyLabel="The agent's voice"
                  value={n.voice_settings?.voice ?? ''}
                  language={n.transcription?.language || undefined}
                  onChange={(voice) =>
                    setNode(n.id, { voice_settings: voice ? { ...(n.voice_settings ?? {}), voice } : undefined })
                  }
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Language for this step" hint="es, de… blank uses the agent's">
                    <Input
                      value={n.transcription?.language ?? ''}
                      onChange={(e) => {
                        const t = { ...(n.transcription ?? {}), language: e.target.value || undefined };
                        setNode(n.id, { transcription: Object.values(t).some((v) => v !== undefined) ? t : undefined });
                      }}
                    />
                  </Field>
                </div>
              </div>
            )}

            <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 dark:border-neutral-800">
              <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Then</p>
              {out.map((e) => {
                const cmp = e.condition.type === 'expression' ? readComparison(e.condition.expression) ?? { name: '', op: '==', value: '' } : null;
                return (
                  <div key={e.id} className="grid items-start gap-2 sm:grid-cols-[170px_150px_1fr_auto]">
                    <Select value={e.target.node_id} aria-label="Next step" onChange={(ev) => setEdge(e.id, { target: { type: 'node', node_id: ev.target.value } })}>
                      {flow.nodes.map((t) => (
                        <option key={t.id} value={t.id}>
                          go to {t.name || t.id}
                        </option>
                      ))}
                    </Select>
                    <Select
                      aria-label="When"
                      value={e.condition.type}
                      onChange={(ev) => {
                        const type = ev.target.value;
                        setEdge(e.id, {
                          condition:
                            type === 'default'
                              ? { type: 'default' }
                              : type === 'expression'
                                ? { type: 'expression', expression: writeComparison('', '==', '') }
                                : { type: 'llm', prompt: '' },
                        });
                      }}
                    >
                      <option value="llm">when the caller…</option>
                      <option value="expression">when a variable…</option>
                      {n.type === 'speak' && <option value="default">otherwise</option>}
                    </Select>
                    {e.condition.type === 'llm' ? (
                      <Input
                        value={e.condition.prompt}
                        placeholder="The caller wants to speak with a specific person or department."
                        onChange={(ev) => setEdge(e.id, { condition: { type: 'llm', prompt: ev.target.value } })}
                      />
                    ) : cmp ? (
                      <div className="grid grid-cols-[1fr_90px_1fr] gap-2">
                        <Input
                          aria-label="Variable"
                          value={cmp.name}
                          placeholder="customer_tier"
                          onChange={(ev) =>
                            setEdge(e.id, { condition: { type: 'expression', expression: writeComparison(ev.target.value.replace(/[^A-Za-z0-9_]/g, '_'), cmp.op, cmp.value) } })
                          }
                        />
                        <Select
                          aria-label="Compared how"
                          value={cmp.op}
                          onChange={(ev) => setEdge(e.id, { condition: { type: 'expression', expression: writeComparison(cmp.name, ev.target.value, cmp.value) } })}
                        >
                          {OPS.map((o) => (
                            <option key={o} value={o}>
                              {o.replace('_', ' ')}
                            </option>
                          ))}
                        </Select>
                        <Input
                          aria-label="Compared with"
                          value={cmp.value}
                          placeholder="enterprise"
                          onChange={(ev) => setEdge(e.id, { condition: { type: 'expression', expression: writeComparison(cmp.name, cmp.op, ev.target.value) } })}
                        />
                      </div>
                    ) : (
                      <p className="px-1 py-2 text-xs text-slate-500 dark:text-neutral-400">
                        {e.condition.type === 'default' ? 'Taken after the message is spoken, when nothing else applies' : 'A condition this editor cannot show — it is kept as it is'}
                      </p>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => onChange({ ...flow, edges: edges.filter((x) => x.id !== e.id) })}>
                      Remove
                    </Button>
                  </div>
                );
              })}
              {!out.length && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  {n.type === 'speak' ? 'Nowhere — the conversation ends after the message.' : 'Nowhere else — the conversation stays on this step.'}
                </p>
              )}
              <Button size="sm" variant="ghost" onClick={() => addEdge(n)}>
                Add transition
              </Button>
            </div>
          </div>
        );
      })}
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        Transfers are the receptionist's options under Tools, and every step can use them. Steps that would run a Telnyx
        shared tool, or hand the caller to another assistant, are not available here.
      </p>
    </div>
  );
}
