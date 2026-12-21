import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { post, put, useAction } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select, useToast, type Tone } from './ui';

/**
 * An account's tax exemption: which taxes it does not pay, the certificate
 * that says so, and the file itself.
 *
 * Set by the platform and by the reseller for its own customers, with
 * pricing access; read by them and by the account's own administrators. The
 * exemption is saved on its own, apart from the rest of the account's form,
 * because it changes what the account is charged and has its own record in
 * the audit log -- a save of the address should never carry it along.
 *
 * The 911 fee and the universal service funds start off, and each says why:
 * a state's exemption certificate almost never covers either, and turning
 * them on by habit would leave off charges that are owed.
 */

export type Exemption = {
  tenant_id: number;
  exempt_sales: boolean;
  exempt_e911: boolean;
  exempt_usf: boolean;
  certificate_number: string;
  issuing_state: string;
  expires_on: string | null;
  note?: string;
  certificate: { id: number; filename: string; content_type: string; size_bytes: number; uploaded_at: string; uploaded_by: string } | null;
  status: 'none' | 'active' | 'expiring' | 'expired' | 'incomplete';
  applies: boolean;
  days_left: number | null;
  warnings?: string[];
  updated_at: string | null;
  updated_by?: string;
};

const MAX_BYTES = 5 * 1024 * 1024;

const STATUS: Record<Exemption['status'], { tone: Tone; label: string }> = {
  none: { tone: 'neutral', label: 'Not tax exempt' },
  active: { tone: 'good', label: 'Tax exempt' },
  expiring: { tone: 'warning', label: 'Certificate expiring' },
  expired: { tone: 'critical', label: 'Certificate expired' },
  incomplete: { tone: 'warning', label: 'Not in force' },
};

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** What the exemption covers, in a few words. */
function covers(x: Pick<Exemption, 'exempt_sales' | 'exempt_e911' | 'exempt_usf'>) {
  const list = [
    x.exempt_sales && 'sales and communications tax',
    x.exempt_e911 && '911 fees',
    x.exempt_usf && 'universal service funds',
  ].filter(Boolean) as string[];
  return list.length ? list.join(', ') : 'nothing';
}

export function useExemption(tenantId?: number | null) {
  return useQuery({
    queryKey: ['tax-exemption', tenantId],
    queryFn: () => api<Exemption>(`/tenants/${tenantId}/tax-exemption`),
    enabled: !!tenantId,
  });
}

function useCertificateDownload(tenantId: number) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const get = async () => {
    setBusy(true);
    try {
      await download(`/tenants/${tenantId}/tax-exemption/certificate`, 'tax-exemption-certificate');
    } catch (err: any) {
      toast(err?.message ?? 'The certificate could not be downloaded', 'critical');
    } finally {
      setBusy(false);
    }
  };
  return { get, busy };
}

/**
 * The panel inside an account's Edit dialog. `canChange` is the platform or
 * the account's reseller with pricing access; anybody else sees it read only.
 */
export function TaxExemptionPanel({
  tenantId, states, canChange,
}: { tenantId: number; states: { state: string; name: string }[]; canChange: boolean }) {
  const { data, isLoading } = useExemption(tenantId);
  const [form, setForm] = useState({
    exempt_sales: false,
    exempt_e911: false,
    exempt_usf: false,
    certificate_number: '',
    issuing_state: '',
    expires_on: '',
    note: '',
  });
  // What is saved, once it arrives and each time it is saved again -- but
  // not when only the certificate file changes, so an upload does not wipe
  // what is being typed into the form beside it.
  const saved = data
    ? JSON.stringify([
        data.tenant_id, data.exempt_sales, data.exempt_e911, data.exempt_usf,
        data.certificate_number, data.issuing_state, data.expires_on, data.note,
      ])
    : '';
  useEffect(() => {
    if (!data) return;
    setForm({
      exempt_sales: data.exempt_sales,
      exempt_e911: data.exempt_e911,
      exempt_usf: data.exempt_usf,
      certificate_number: data.certificate_number,
      issuing_state: data.issuing_state,
      expires_on: data.expires_on ?? '',
      note: data.note ?? '',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const save = useAction({
    request: () => put(`/tenants/${tenantId}/tax-exemption`, { ...form, expires_on: form.expires_on || null }),
    invalidate: [['tax-exemption', tenantId], ['usage']],
    success: (d: Exemption) =>
      d.applies ? `Saved. The next invoice leaves off ${covers(d)}.` : 'Saved. The account is taxed in full from the next invoice.',
  });

  const [file, setFile] = useState<{ name: string; data: string; size: number } | null>(null);
  const [fileError, setFileError] = useState('');
  const pick = async (f: File | undefined) => {
    setFileError('');
    if (!f) return setFile(null);
    if (f.size > MAX_BYTES) {
      setFile(null);
      return setFileError(`That file is ${kb(f.size)}. A certificate can be up to 5 MB — scan it at a lower resolution or save it as a PDF.`);
    }
    const bytes = new Uint8Array(await f.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    setFile({ name: f.name, data: btoa(binary), size: f.size });
  };
  const upload = useAction({
    request: () => post(`/tenants/${tenantId}/tax-exemption/certificate`, { document: file?.data, filename: file?.name }),
    invalidate: [['tax-exemption', tenantId]],
    success: 'Certificate uploaded',
    onDone: () => setFile(null),
  });
  const certificate = useCertificateDownload(tenantId);

  if (isLoading || !data) return null;
  const status = STATUS[data.status];

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Tax exemption</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            For a customer with an exemption certificate from its state. Applies to invoices made after it is
            saved, while the certificate is in date; invoices already made are not changed.
          </p>
        </div>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>

      {(data.warnings ?? []).map((w) => (
        <p key={w} className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
          {w}
        </p>
      ))}

      <ErrorNote error={save.error ?? upload.error} />

      <fieldset disabled={!canChange} className="space-y-2">
        <legend className="mb-1 text-xs font-medium text-slate-700 dark:text-neutral-300">Not charged</legend>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={form.exempt_sales} onChange={(e) => set({ exempt_sales: e.target.checked })} />
          <span>
            Sales and communications tax
            <span className="block text-xs text-slate-500 dark:text-neutral-400">
              The state’s tax and its county and city lines, in the state that issued the certificate. What an
              exemption certificate is normally for.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={form.exempt_e911} onChange={(e) => set({ exempt_e911: e.target.checked })} />
          <span>
            911 fees
            <span className="block text-xs text-slate-500 dark:text-neutral-400">
              Usually not. Almost every state charges its 911 fee to schools, charities and government offices
              too. Leave this off unless the certificate or the state’s 911 authority says otherwise.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={form.exempt_usf} onChange={(e) => set({ exempt_usf: e.target.checked })} />
          <span>
            Universal service funds
            <span className="block text-xs text-slate-500 dark:text-neutral-400">
              Usually not. Only a buyer that pays into the fund itself — a carrier reselling this service, with its
              own FCC filer ID and reseller certificate — is exempt. A state’s certificate does not cover it.
            </span>
          </span>
        </label>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Certificate number">
          <Input
            value={form.certificate_number}
            disabled={!canChange}
            onChange={(e) => set({ certificate_number: e.target.value })}
            placeholder="As printed on it"
          />
        </Field>
        <Field label="Issued by" hint="It exempts this state’s tax only">
          <Select value={form.issuing_state} disabled={!canChange} onChange={(e) => set({ issuing_state: e.target.value })}>
            <option value="">Choose the state…</option>
            {states.map((s) => (
              <option key={s.state} value={s.state}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Expires" hint="Blank if it has no end date. You are emailed 30 days before.">
          <Input type="date" value={form.expires_on} disabled={!canChange} onChange={(e) => set({ expires_on: e.target.value })} />
        </Field>
      </div>
      {canChange && (
        <Field label="Note" hint="For you and the platform; the customer does not see it">
          <Input value={form.note} onChange={(e) => set({ note: e.target.value })} placeholder="e.g. blanket certificate, received by email" />
        </Field>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3 dark:border-neutral-800">
        <div className="min-w-0 text-xs text-slate-500 dark:text-neutral-400">
          {data.certificate ? (
            <>
              On file: {data.certificate.filename} ({kb(data.certificate.size_bytes)}), uploaded {dateTime(data.certificate.uploaded_at)}.{' '}
              <button type="button" className="font-medium text-brand-600 hover:underline dark:text-brand-400" disabled={certificate.busy} onClick={certificate.get}>
                {certificate.busy ? 'Downloading…' : 'Download'}
              </button>
            </>
          ) : (
            'No copy of the certificate is on file.'
          )}
        </div>
        {canChange && (
          <Button variant="primary" size="sm" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save exemption'}
          </Button>
        )}
      </div>

      {canChange && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label={data.certificate ? 'Replace the certificate' : 'Upload the certificate'} hint={fileError || 'A PDF, PNG or JPEG, up to 5 MB. Earlier copies are kept.'} className="min-w-0 flex-1">
            <Input type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" onChange={(e) => pick(e.target.files?.[0])} />
          </Field>
          <Button className="mb-[1.375rem]" disabled={!file || upload.isPending} onClick={() => upload.mutate(undefined)}>
            {upload.isPending ? 'Uploading…' : 'Upload'}
          </Button>
        </div>
      )}

      {data.updated_at && data.updated_by && (
        <p className="text-[11px] text-slate-400 dark:text-neutral-500">Last changed {dateTime(data.updated_at)} by {data.updated_by}</p>
      )}
    </div>
  );
}

/**
 * The account's own view, on its Billing page: what it is exempt from, the
 * certificate, and when it runs out. Nothing at all for an account with no
 * exemption, and nothing for a user who is not one of its administrators.
 */
export function AccountTaxExemption({ tenantId }: { tenantId: number | null | undefined }) {
  const { data } = useExemption(tenantId);
  const certificate = useCertificateDownload(tenantId ?? 0);
  if (!tenantId || !data || (data.status === 'none' && !data.certificate)) return null;
  const status = STATUS[data.status];
  return (
    <Card className="mb-6">
      <CardHeader
        title="Tax exemption"
        subtitle={
          data.applies
            ? `Your invoices leave off ${covers(data)}, under certificate ${data.certificate_number} (${data.issuing_state})${data.expires_on ? `, valid to ${data.expires_on}` : ''}.`
            : data.status === 'expired'
              ? `Certificate ${data.certificate_number} expired on ${data.expires_on}, so invoices are taxed in full. Send your provider the renewed certificate.`
              : 'Your provider has not recorded an exemption in force for this account.'
        }
        action={<Badge tone={status.tone}>{status.label}</Badge>}
      />
      {data.certificate && (
        <div className="px-5 pb-4 text-xs text-slate-500 dark:text-neutral-400">
          The certificate on file: {data.certificate.filename}.{' '}
          <button type="button" className="font-medium text-brand-600 hover:underline dark:text-brand-400" disabled={certificate.busy} onClick={certificate.get}>
            {certificate.busy ? 'Downloading…' : 'Download'}
          </button>
        </div>
      )}
    </Card>
  );
}
