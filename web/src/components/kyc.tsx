import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { post, put, useAction } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Badge, Button, ErrorNote, Field, Input, Select } from './ui';

/**
 * Who an account really is, on the account's edit screen.
 *
 * Reseller staff who look after the account can fill it in; only platform
 * staff can mark it verified, because the verification is the platform's
 * answer when a carrier traces a call back to it. The identifier itself is
 * never shown again once saved -- only its last four -- and typing a new one
 * replaces it.
 */

type Kyc = {
  business_name: string;
  id_type: string;
  id_last4: string;
  has_id: boolean;
  contact_name: string;
  contact_email: string;
  contact_phone: string;
  notes: string;
  verified: boolean;
  verified_by: string;
  verified_at: string | null;
  international_enabled: boolean;
  international_held: boolean;
};

const ID_TYPES: [string, string][] = [
  ['', 'Choose…'],
  ['ein', 'EIN (federal tax id)'],
  ['state_registration', 'State business registration'],
  ['sole_proprietor', 'Sole proprietor (owner’s id)'],
  ['other', 'Other'],
];

export function KycSection({ tenantId }: { tenantId: number }) {
  const { isSuper } = useAuth();
  const record = useQuery({
    queryKey: ['kyc', tenantId],
    queryFn: () => api<Kyc>(`/trust/kyc/${tenantId}`),
  });
  const [form, setForm] = useState<any>(null);
  useEffect(() => {
    if (record.data && !form) setForm({ ...record.data, id_value: '' });
  }, [record.data, form]);
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: () =>
      api<any>(`/trust/kyc/${tenantId}`, {
        method: 'PUT',
        envelope: true,
        body: {
          business_name: form.business_name,
          id_type: form.id_type,
          ...(form.id_value ? { id_value: form.id_value } : {}),
          contact_name: form.contact_name,
          contact_email: form.contact_email,
          contact_phone: form.contact_phone,
          notes: form.notes,
        },
      }),
    invalidate: [['kyc', tenantId]],
    success: (r: any) =>
      r?.unverified
        ? 'Saved. The business name or identifier changed, so it needs verifying again.'
        : 'Know-your-customer record saved',
    tone: (r: any) => (r?.unverified ? 'warning' : 'good'),
    onDone: (r: any) => setForm({ ...r.data, id_value: '' }),
  });
  const verify = useAction({
    request: (verified: boolean) => post(`/trust/kyc/${tenantId}/verify`, { verified }),
    invalidate: [['kyc', tenantId]],
    success: (_d: any, v: boolean) => (v ? 'Marked verified' : 'Verification removed'),
    onDone: (d: any) => setForm((f: any) => ({ ...f, ...d, id_value: '' })),
  });

  if (record.error) return <ErrorNote error={record.error} />;
  if (!form) return null;
  const k = record.data!;

  return (
    <div className="space-y-4 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
          Know your customer
        </p>
        <Badge tone={k.verified ? 'good' : 'warning'}>
          {k.verified ? `Verified ${dateTime(k.verified_at)} by ${k.verified_by}` : 'Not verified'}
        </Badge>
        {k.international_held && (
          <Badge tone="critical">International calling held until verified</Badge>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Legal business name">
          <Input value={form.business_name} onChange={(e) => set({ business_name: e.target.value })} />
        </Field>
        <Field label="Identifier type">
          <Select value={form.id_type} onChange={(e) => set({ id_type: e.target.value })}>
            {ID_TYPES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Identifier"
          hint={k.has_id ? `On file, ending ${k.id_last4}. Type a new one only to replace it.` : 'Stored encrypted; only the last four are shown again.'}
        >
          <Input
            value={form.id_value}
            autoComplete="off"
            onChange={(e) => set({ id_value: e.target.value })}
            placeholder={k.has_id ? `•••••${k.id_last4}` : '12-3456789'}
          />
        </Field>
        <Field label="Contact name">
          <Input value={form.contact_name} onChange={(e) => set({ contact_name: e.target.value })} />
        </Field>
        <Field label="Contact email">
          <Input type="email" value={form.contact_email} onChange={(e) => set({ contact_email: e.target.value })} />
        </Field>
        <Field label="Contact phone">
          <Input value={form.contact_phone} onChange={(e) => set({ contact_phone: e.target.value })} />
        </Field>
      </div>
      <Field label="Notes" hint="What was checked, against which document">
        <textarea
          className="h-20 w-full rounded-lg border border-slate-300 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
          value={form.notes}
          onChange={(e) => set({ notes: e.target.value })}
        />
      </Field>
      <ErrorNote error={save.error || verify.error} />
      <div className="flex flex-wrap gap-2">
        <Button needs="PUT /api/trust/kyc/:tenantId" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          {save.isPending ? 'Saving…' : 'Save know-your-customer record'}
        </Button>
        {isSuper && (
          <Button needs="POST /api/trust/kyc/:tenantId/verify" variant={k.verified ? 'secondary' : 'primary'} disabled={verify.isPending} onClick={() => verify.mutate(!k.verified)}>
            {k.verified ? 'Remove verification' : 'Mark verified'}
          </Button>
        )}
      </div>
    </div>
  );
}
