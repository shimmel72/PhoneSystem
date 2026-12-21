import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Modal } from './ui';

/**
 * Getting an account ready: the checklist on the home page and the
 * spreadsheet import on the Users page.
 */

type Item = { key: string; label: string; done: boolean; detail: string; link: string };

/**
 * What is still to do before this account's phones are really in service.
 * Each item ticks itself off when the thing is done, wherever it was done,
 * and the card goes away once everything is.
 */
export function SetupChecklist({ params }: { params: Record<string, any> }) {
  const { data } = useQuery({
    queryKey: ['setup-checklist', params],
    queryFn: () => api<{ items: Item[]; done: number; total: number }>(`/onboarding/checklist${qs(params)}`),
  });
  // An account that has run for years without, say, a 933 test on record
  // would otherwise carry this card for ever: it can be put away, per
  // browser and per account.
  const hideKey = `phonesystem.setup-hidden.${params.tenantId ?? 'own'}`;
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(hideKey) === '1';
    } catch {
      return false;
    }
  });
  if (!data || data.done === data.total || hidden) return null;
  const hide = () => {
    try {
      localStorage.setItem(hideKey, '1');
    } catch {}
    setHidden(true);
  };
  return (
    <Card className="mx-auto mb-6 max-w-4xl">
      <CardHeader
        title="Getting set up"
        subtitle={`${data.done} of ${data.total} done. Each item ticks itself off when it is finished.`}
        action={
          <Button size="sm" variant="ghost" onClick={hide}>
            Hide
          </Button>
        }
      />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {data.items.map((i) => (
          <li key={i.key} className="flex items-center gap-3 px-5 py-3">
            <span
              aria-hidden
              className={
                'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ' +
                (i.done
                  ? 'bg-emerald-500 text-white'
                  : 'border border-slate-300 text-transparent dark:border-neutral-600')
              }
            >
              ✓
            </span>
            <div className="min-w-0 flex-1">
              <p className={'text-sm font-medium ' + (i.done ? 'text-slate-500 line-through dark:text-neutral-500' : '')}>
                {i.label}
              </p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">{i.detail}</p>
            </div>
            {!i.done && (
              <Link to={i.link} className="text-sm font-medium text-brand-600 hover:underline dark:text-brand-400">
                Open
              </Link>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

type Row = {
  line: number;
  name: string;
  email: string;
  extension: string;
  ok: boolean;
  errors: string[];
  steps: string[];
};
type Result = { line: number; email: string; outcome: string; detail: string };

/**
 * People, lines and desk phones from a spreadsheet: download the template,
 * check the file (nothing changes), then import the rows that passed.
 * Running the same file again changes nothing.
 */
export function ImportDialog({ params, onClose }: { params: Record<string, any>; onClose: () => void }) {
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [results, setResults] = useState<{ results: Result[]; done: number; failed: number; skipped: number; already: number } | null>(null);

  const check = useAction({
    request: () => api<{ rows: Row[] }>(`/onboarding/import/preview${qs(params)}`, { method: 'POST', body: { csv } }),
    onDone: (d: any) => {
      setRows(d.rows);
      setResults(null);
    },
  });
  // An import runs on the server and is followed here until it finishes: a
  // big file takes longer than one request is allowed to.
  const [job, setJob] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const qc = useQueryClient();
  const run = useAction({
    request: () => api<{ job: string }>(`/onboarding/import/apply${qs(params)}`, { method: 'POST', body: { csv } }),
    onDone: (d: any) => setJob(d.job),
  });
  useEffect(() => {
    if (!job) return;
    let stop = false;
    const tick = async () => {
      try {
        const j = await api<any>(`/onboarding/import/jobs/${job}`);
        if (stop) return;
        setProgress({ done: j.done_rows, total: j.total_rows });
        if (j.status === 'running') {
          setTimeout(tick, 1500);
          return;
        }
        setJob(null);
        if (j.result) setResults(j.result);
        for (const key of [['users'], ['extensions'], ['devices'], ['endpoint-users'], ['setup-checklist']]) {
          qc.invalidateQueries({ queryKey: key });
        }
      } catch {
        if (!stop) setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      stop = true;
    };
  }, [job, qc]);

  const ready = rows?.filter((r) => r.ok).length ?? 0;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title="Import people and phones"
      description="One row per person: their sign-in, their line and number, and the desk phone on their desk. Each new person is sent the welcome email to set their password."
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {rows && !results && (
            <Button variant="primary" disabled={!ready || run.isPending || Boolean(job)} onClick={() => run.mutate(undefined)}>
              {job
                ? `Importing… ${progress?.done ?? 0} of ${progress?.total || ready}`
                : `Import ${ready} row${ready === 1 ? '' : 's'}`}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => download(`/onboarding/import/template.csv${qs(params)}`, 'people-and-phones.csv')}>
            Download the template
          </Button>
          <label className="cursor-pointer text-sm text-brand-600 hover:underline dark:text-brand-400">
            {fileName ? `Chosen: ${fileName}` : 'Choose a CSV file…'}
            <input
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setFileName(f.name);
                setCsv(await f.text());
                setRows(null);
                setResults(null);
              }}
            />
          </label>
          <Button variant="primary" disabled={!csv || check.isPending} onClick={() => check.mutate(undefined)}>
            {check.isPending ? 'Checking…' : 'Check the file'}
          </Button>
        </div>
        <ErrorNote error={check.error || run.error} />

        {rows && !results && (
          <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-neutral-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 dark:bg-neutral-900 dark:text-neutral-400">
                <tr>
                  <th className="px-3 py-2">Line</th>
                  <th className="px-3 py-2">Person</th>
                  <th className="px-3 py-2">What will happen</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.line} className="border-t border-slate-100 align-top dark:border-neutral-800">
                    <td className="px-3 py-2">{r.line}</td>
                    <td className="px-3 py-2">
                      <div className="font-medium">{r.name || '—'}</div>
                      <div className="text-slate-500">{r.email}</div>
                    </td>
                    <td className="px-3 py-2">
                      {r.ok ? (
                        <span className="text-slate-600 dark:text-neutral-300">{r.steps.join(' · ')}</span>
                      ) : (
                        <ul className="list-disc pl-4 text-red-700 dark:text-red-400">
                          {r.errors.map((e) => (
                            <li key={e}>{e}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {results && (
          <div className="space-y-2">
            <p className="text-sm">
              {results.done} imported, {results.already} already there, {results.skipped} skipped, {results.failed} failed.
            </p>
            <ul className="space-y-1 text-xs">
              {results.results.map((r) => (
                <li key={r.line} className="flex gap-2">
                  <Badge tone={r.outcome === 'done' ? 'good' : r.outcome === 'failed' ? 'critical' : 'neutral'}>{r.outcome}</Badge>
                  <span>
                    Line {r.line} {r.email}
                    {r.detail ? ` — ${r.detail}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
