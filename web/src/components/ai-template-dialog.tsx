import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Button, ErrorNote, LoadingBlock, Modal, cx } from './ui';

/**
 * Creating an AI receptionist: first how it is written -- one prompt, or a
 * conversation workflow -- then a template of that kind, browsed by use case.
 *
 * Use cases down the left with counts, the templates as cards on the right,
 * each with its use case and the tools it ships with. The templates are our
 * own (server/src/data/receptionist-templates.js) and, after them, any
 * assistant on the platform's Telnyx account this login may start from.
 * Continue loads the chosen one and hands its fields back; whoever opened the
 * dialog decides what saving means.
 */

export type AgentMode = 'single' | 'workflow';

export type TemplateChoice = {
  form: any;
  source: { id: string; name: string };
  skipped: string[];
  variables?: { name: string; description: string }[];
  /** What to do before callers reach it. */
  setup?: string[];
  mode: AgentMode;
};

type Template = {
  id: string;
  name: string;
  description: string;
  category?: string;
  categories?: string[];
  mode: AgentMode;
  source: 'library' | 'account';
  tools?: { type: string; carried: boolean }[];
};

/** The use cases, in the order they are listed. One with no templates is not shown. */
const USE_CASES: { id: string; label: string; badge: string }[] = [
  { id: 'general', label: 'Any business', badge: 'border-cyan-400 text-cyan-700 dark:border-cyan-600 dark:text-cyan-300' },
  { id: 'healthcare', label: 'Health care', badge: 'border-emerald-400 text-emerald-700 dark:border-emerald-600 dark:text-emerald-300' },
  { id: 'professional', label: 'Offices', badge: 'border-sky-400 text-sky-700 dark:border-sky-600 dark:text-sky-300' },
  { id: 'home', label: 'Homes & property', badge: 'border-violet-400 text-violet-700 dark:border-violet-600 dark:text-violet-300' },
  { id: 'shops', label: 'Shops & food', badge: 'border-amber-400 text-amber-700 dark:border-amber-600 dark:text-amber-300' },
  { id: 'community', label: 'Schools & churches', badge: 'border-lime-500 text-lime-700 dark:border-lime-600 dark:text-lime-300' },
  { id: 'multilingual', label: 'Two languages', badge: 'border-rose-400 text-rose-700 dark:border-rose-600 dark:text-rose-300' },
  { id: 'account', label: 'Your Telnyx account', badge: 'border-slate-400 text-slate-700 dark:border-neutral-500 dark:text-neutral-300' },
];
const useCase = (id?: string) => USE_CASES.find((u) => u.id === id);

/** Why a tool on a card will not come across, said on hover. */
const LEFT_BEHIND: Record<string, string> = {
  transfer: 'Transfers are the receptionist’s own options',
  invite: 'Transfers are the receptionist’s own options',
  send_message: 'Would text callers from the platform’s numbers',
};

const MODES: { id: AgentMode; title: string; badge: string; text: string }[] = [
  {
    id: 'single',
    title: 'Single prompt',
    badge: 'Classic',
    text: 'One set of instructions handles the whole call. Right for most receptionists: answer questions, take details, put the caller through.',
  },
  {
    id: 'workflow',
    title: 'Conversation workflow',
    badge: 'Workflow',
    text: 'The call moves through steps, each with its own instructions — intake, booking, wrap-up — and rules for when to move on.',
  },
];

export function TemplateDialog({
  open, initialMode, onClose, onChosen, applying,
}: {
  open: boolean;
  /** The way it is written now, chosen to begin with; the first step still asks. */
  initialMode?: AgentMode | null;
  onClose: () => void;
  onChosen: (choice: TemplateChoice) => void | Promise<void>;
  /** Shown on Continue while the opener saves what was chosen. */
  applying?: boolean;
}) {
  const [step, setStep] = useState<'mode' | 'template'>('mode');
  const [mode, setMode] = useState<AgentMode>(initialMode ?? 'single');
  const [category, setCategory] = useState('all');
  const [picked, setPicked] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (open) {
      setStep('mode');
      setMode(initialMode ?? 'single');
      setCategory('all');
      setPicked(null);
      setError(null);
    }
  }, [open, initialMode]);

  const list = useQuery({
    queryKey: ['ai-receptionists', 'templates'],
    queryFn: () =>
      api<{ available: boolean; problem: string | null; note?: string; templates: Template[] }>(
        '/routing/ai-receptionists/telnyx/templates',
      ),
    enabled: open,
  });

  const ofMode = useMemo(() => (list.data?.templates ?? []).filter((t) => t.mode === mode), [list.data, mode]);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const t of ofMode) for (const cat of t.categories?.length ? t.categories : [t.category ?? '']) c[cat] = (c[cat] ?? 0) + 1;
    return c;
  }, [ofMode]);
  const shown = category === 'all' ? ofMode : ofMode.filter((t) => (t.categories ?? [t.category]).includes(category));

  // The first one, a blank, is chosen to begin with: Continue always has
  // something to continue with.
  useEffect(() => {
    if (step === 'template' && !picked && ofMode.length) setPicked(ofMode[0].id);
  }, [step, picked, ofMode]);

  const choose = async (id = picked) => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api<Omit<TemplateChoice, 'mode'>>(`/routing/ai-receptionists/telnyx/templates/${encodeURIComponent(id)}`);
      await onChosen({ ...res, mode: res.form?.agent_settings?.mode ?? mode });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  const busy = loading || applying;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="wider"
      title={step === 'mode' ? 'How should this receptionist work?' : `Choose a ${mode === 'single' ? 'single-prompt' : 'workflow'} template`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {step === 'template' && (
            <Button
              onClick={() => {
                setStep('mode');
                setPicked(null);
              }}
            >
              Back
            </Button>
          )}
          {step === 'mode' ? (
            <Button
              variant="primary"
              onClick={() => {
                setStep('template');
                setCategory('all');
                setPicked(null);
              }}
            >
              Continue
            </Button>
          ) : (
            <Button variant="primary" disabled={!picked || busy} onClick={() => choose()}>
              {busy ? 'Loading…' : 'Continue'}
            </Button>
          )}
        </>
      }
    >
      {step === 'mode' ? (
        <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="How it is written">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              onClick={() => setMode(m.id)}
              className={cx(
                'rounded-xl border p-4 text-left transition',
                mode === m.id
                  ? 'border-brand-500 ring-1 ring-brand-500'
                  : 'border-slate-200 hover:border-slate-300 dark:border-neutral-700 dark:hover:border-neutral-600',
              )}
            >
              <span className="flex items-center gap-2">
                <Radio on={mode === m.id} />
                <span className="font-semibold text-slate-900 dark:text-neutral-100">{m.title}</span>
                <span className="rounded-full border border-slate-300 px-2 py-0.5 text-xs text-slate-600 dark:border-neutral-600 dark:text-neutral-300">
                  {m.badge}
                </span>
              </span>
              <span className="mt-2 block text-sm text-slate-600 dark:text-neutral-400">{m.text}</span>
            </button>
          ))}
        </div>
      ) : (
        // minmax(0, 1fr), not the implicit auto column: on a phone the use
        // cases scroll sideways in one row, and an auto column grows to that
        // row's full width and pushes every card off the right of the screen.
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-[220px_minmax(0,1fr)]">
          <nav aria-label="Browse by use case" className="min-w-0 sm:border-r sm:border-slate-200 sm:pr-4 dark:sm:border-neutral-800">
            <p className="mb-2 text-xs font-medium text-slate-500 dark:text-neutral-400">Browse by use case</p>
            <ul className="flex gap-1 overflow-x-auto sm:block sm:space-y-0.5">
              {[{ id: 'all', label: 'All' }, ...USE_CASES].map((u) => {
                const n = u.id === 'all' ? ofMode.length : counts[u.id] ?? 0;
                if (u.id !== 'all' && !n) return null;
                return (
                  <li key={u.id} className="shrink-0">
                    <button
                      type="button"
                      onClick={() => setCategory(u.id)}
                      className={cx(
                        'flex w-full items-center justify-between gap-3 rounded-lg px-3 py-1.5 text-left text-sm',
                        category === u.id
                          ? 'bg-brand-600 text-white'
                          : 'text-slate-700 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
                      )}
                    >
                      <span>{u.label}</span>
                      <span className={cx('text-xs', category === u.id ? 'text-white/80' : 'text-slate-400')}>{n}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className="min-w-0">
            <ErrorNote error={error ?? list.error} />
            {list.data?.problem && (
              <p className="mb-2 text-xs text-slate-500 dark:text-neutral-400">
                Showing the built-in templates only — {list.data.problem}
              </p>
            )}
            {list.isLoading ? (
              <LoadingBlock label="Loading templates" />
            ) : (
              <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2" role="radiogroup" aria-label="Templates">
                {shown.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={picked === t.id}
                    onClick={() => setPicked(t.id)}
                    onDoubleClick={() => {
                      setPicked(t.id);
                      void choose(t.id);
                    }}
                    className={cx(
                      'flex min-w-0 flex-col rounded-xl border p-3 text-left transition',
                      picked === t.id
                        ? 'border-brand-500 ring-1 ring-brand-500'
                        : 'border-slate-200 hover:border-slate-300 dark:border-neutral-700 dark:hover:border-neutral-600',
                    )}
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <Radio on={picked === t.id} />
                      <span className="font-semibold text-slate-900 dark:text-neutral-100">{t.name}</span>
                      {useCase(t.category) && (
                        <span className={cx('rounded-full border px-2 py-0.5 text-xs', useCase(t.category)!.badge)}>
                          {useCase(t.category)!.label}
                        </span>
                      )}
                    </span>
                    {t.description && <span className="mt-1.5 text-sm text-slate-600 dark:text-neutral-400">{t.description}</span>}
                    {!!t.tools?.length && (
                      <span className="mt-2 flex flex-wrap items-center gap-1.5">
                        <ToolIcon />
                        {t.tools.map((tool) => (
                          <span
                            key={`${tool.type}-${tool.carried}`}
                            title={tool.carried ? undefined : LEFT_BEHIND[tool.type] ?? 'Not carried over — it belongs to the account that made it'}
                            className={cx(
                              'rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide',
                              tool.carried
                                ? 'bg-slate-100 text-slate-700 dark:bg-neutral-800 dark:text-neutral-300'
                                : 'bg-slate-50 text-slate-400 line-through decoration-slate-300 dark:bg-neutral-900 dark:text-neutral-500',
                            )}
                          >
                            {tool.type}
                          </span>
                        ))}
                      </span>
                    )}
                  </button>
                ))}
                {!shown.length && (
                  <p className="col-span-full py-8 text-center text-sm text-slate-500 dark:text-neutral-400">No templates here.</p>
                )}
              </div>
            )}
            {/* Only an assistant from the Telnyx account can have one. */}
            {shown.some((t) => t.tools?.some((tool) => !tool.carried)) && (
              <p className="mt-3 text-xs text-slate-500 dark:text-neutral-400">
                Tools struck through do not come across: a receptionist puts callers through with its own options, and
                does not text from the platform’s numbers.
              </p>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function Radio({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cx(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
        on ? 'border-brand-600' : 'border-slate-400 dark:border-neutral-500',
      )}
    >
      {on && <span className="h-2 w-2 rounded-full bg-brand-600" />}
    </span>
  );
}

function ToolIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 text-slate-500 dark:text-neutral-400" fill="none" stroke="currentColor" strokeWidth={2} aria-label="Tools">
      <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z" />
    </svg>
  );
}
