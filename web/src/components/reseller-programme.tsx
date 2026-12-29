import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { may } from '../lib/may';
import { post, useAction } from '../lib/hooks';
import { date } from '../lib/format';
import { Button, Card, CardHeader, ErrorNote, Field, Input, Select } from './ui';

/**
 * The reseller programme's records on the payouts page: which agreement the
 * reseller signed, and -- on wholesale terms -- the monthly statement of
 * what they owe the platform. The operator records a signed agreement; the
 * reseller sees its own.
 */

type Signed = { id: number; agreement: string; version: string; signed_on: string; signed_by: string; signed_title: string; recorded_by: string };

const AGREEMENTS: [string, string][] = [
  ['reseller-agreement-wholesale', 'Wholesale reseller agreement'],
  ['reseller-agreement-revenue-share', 'Revenue share agreement'],
  ['reseller-agreement-co-op', 'Co-Op agreement'],
  ['master-service-agreement', 'Master service agreement'],
];
const label = (slug: string) => AGREEMENTS.find(([s]) => s === slug)?.[1] ?? slug;

const lastMonth = () => {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
};

export function ProgrammeRecords({ resellerId, isSuper, wholesale }: { resellerId: number; isSuper: boolean; wholesale: boolean }) {
  const signed = useQuery({
    queryKey: ['reseller-agreements', resellerId],
    queryFn: () => api<Signed[]>(`/reseller-programme/${resellerId}/agreements`),
  });
  const [form, setForm] = useState({ agreement: AGREEMENTS[0][0], version: '', signed_on: '', signed_by: '', signed_title: '' });
  const record = useAction({
    request: () => post(`/reseller-programme/${resellerId}/agreements`, form),
    invalidate: [['reseller-agreements', resellerId]],
    success: 'Signed agreement recorded',
    onDone: () => setForm((f) => ({ ...f, version: '', signed_on: '', signed_by: '', signed_title: '' })),
  });
  const [period, setPeriod] = useState(lastMonth());
  const [dlError, setDlError] = useState<unknown>(null);
  const get = (format: 'csv' | 'pdf') =>
    download(`/reseller-programme/${resellerId}/wholesale?period=${period}&format=${format}`, `wholesale-${period}.${format}`).catch(setDlError);

  return (
    <div className="mt-6 grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader title="Agreements signed" subtitle="Which agreement, which version, when, and who signed it" />
        <div className="space-y-3 p-5">
          <ErrorNote error={signed.error} />
          {signed.data && signed.data.length === 0 && (
            <p className="text-sm text-slate-500 dark:text-neutral-400">Nothing recorded yet.</p>
          )}
          <ul className="space-y-2 text-sm">
            {(signed.data ?? []).map((s) => (
              <li key={s.id}>
                <span className="font-medium">{label(s.agreement)}</span>, version {s.version}, signed {date(s.signed_on)} by{' '}
                {s.signed_by}
                {s.signed_title ? ` (${s.signed_title})` : ''}
                <span className="text-xs text-slate-500 dark:text-neutral-400"> · recorded by {s.recorded_by}</span>
              </li>
            ))}
          </ul>
          {isSuper && may('POST /api/reseller-programme/:resellerId/agreements') && (
            <div className="space-y-3 border-t border-slate-200 pt-3 dark:border-neutral-800">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Agreement">
                  <Select value={form.agreement} onChange={(e) => setForm({ ...form, agreement: e.target.value })}>
                    {AGREEMENTS.map(([s, l]) => (
                      <option key={s} value={s}>
                        {l}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Version">
                  <Input value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} placeholder="2026-10" />
                </Field>
                <Field label="Signed on">
                  <Input type="date" value={form.signed_on} onChange={(e) => setForm({ ...form, signed_on: e.target.value })} />
                </Field>
                <Field label="Signed by">
                  <Input value={form.signed_by} onChange={(e) => setForm({ ...form, signed_by: e.target.value })} />
                </Field>
                <Field label="Their title">
                  <Input value={form.signed_title} onChange={(e) => setForm({ ...form, signed_title: e.target.value })} />
                </Field>
              </div>
              <ErrorNote error={record.error} />
              <Button needs="POST /api/reseller-programme/:resellerId/agreements" disabled={record.isPending} onClick={() => record.mutate(undefined)}>
                Record signed agreement
              </Button>
            </div>
          )}
        </div>
      </Card>
      {wholesale && (
        <Card>
          <CardHeader
            title="Wholesale statement"
            subtitle="What is owed to the platform for a month: the wholesale cost of everything on the customers' invoices issued that month"
          />
          <div className="flex flex-wrap items-end gap-3 p-5">
            <Field label="Month">
              <Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
            </Field>
            <Button onClick={() => get('pdf')}>PDF</Button>
            <Button onClick={() => get('csv')}>CSV</Button>
            <ErrorNote error={dlError} />
          </div>
        </Card>
      )}
    </div>
  );
}
