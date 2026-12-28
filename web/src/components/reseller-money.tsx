import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { del, fieldErrors, post, put, useAction } from '../lib/hooks';
import { toBase64 } from '../lib/record-wav';
import { date, dateTime } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Modal, Select, Toggle } from './ui';

type Details = {
  id: number;
  method: 'ach' | 'wire' | 'check';
  method_name: string;
  account_name: string;
  bank_name: string;
  account_type: string;
  routing_number: string;
  account_last4: string;
  has_account_number: boolean;
  mail_to: string;
  contact_email: string;
  set_by: string;
  set_at: string;
  hold_until: string | null;
};
type Told = { address: string; state: 'waiting' | 'sent' | 'refused' | 'dropped'; detail: string; sent_at: string | null };
type TaxForm = {
  id: number;
  kind: 'w9' | 'w8';
  legal_name: string;
  id_type: string;
  tax_id_last4: string;
  signed_on: string;
  filename: string;
  uploaded_by: string;
  uploaded_at: string;
};
type Money = {
  details: Details | null;
  held: (Details & { told: Told[] }) | null;
  tax_forms: TaxForm[];
  statement_emails: { on: boolean; since: string | null; to: string[] };
  house: boolean;
};

const FORM_NAME = { w9: 'W-9', w8: 'W-8' };
const small = 'text-xs text-slate-500 dark:text-neutral-400';

/**
 * Where a reseller's payouts go, and the tax form they are reported with.
 *
 * The reseller's administrator and the operator both keep it. A whole account
 * number, and the form itself, are only the operator's, one at a time and
 * with their password again -- so a screen left open shows neither.
 */
export function ResellerMoney({ resellerId, isSuper }: { resellerId: number; isSuper: boolean }) {
  const key = ['reseller-money', resellerId];
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Money>(`/reseller-programme/${resellerId}/money`) });
  const [changing, setChanging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [asking, setAsking] = useState<{ title: string; path: string } | null>(null);
  const [dlError, setDlError] = useState<unknown>(null);

  const cancel = useAction({
    request: () => del(`/reseller-programme/${resellerId}/payout-details/held`),
    invalidate: [key, ['payouts']],
    success: 'The change was cancelled',
  });
  const remove = useAction({
    request: (id: number) => del(`/reseller-programme/${resellerId}/tax-form/${id}`),
    invalidate: [key, ['payouts']],
    success: 'Tax form removed',
  });
  const emails = useAction({
    request: (on: boolean) => put(`/reseller-programme/${resellerId}/statement-emails`, { on }),
    invalidate: [key],
    success: 'Saved',
  });

  if (error) return <div className="mt-6"><ErrorNote error={error} /></div>;
  if (!data || data.house) return null;
  const [form, ...earlier] = data.tax_forms;
  const reveal = (d: Details) => setAsking({ title: 'Show the account number', path: `/reseller-programme/${resellerId}/payout-details/${d.id}/reveal` });
  const untold = data.held?.told.filter((t) => t.state !== 'sent') ?? [];

  return (
    <div className="mt-6 grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader
          title="Where payouts are sent"
          subtitle="A change waits three days before it is used, and is emailed to whoever heard about payouts before it"
          action={<Button needs="PUT /api/reseller-programme/:resellerId/payout-details" size="sm" onClick={() => setChanging(true)}>{data.details || data.held ? 'Change' : 'Add'}</Button>}
        />
        <div className="space-y-4 p-5 text-sm">
          {data.held && (
            <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-500/40 dark:bg-amber-500/10">
              <p className="flex flex-wrap items-center gap-2 font-medium text-amber-900 dark:text-amber-200">
                New details, on hold until {dateTime(data.held.hold_until)}
              </p>
              <DetailLines d={data.held} />
              <p className="text-xs text-amber-900 dark:text-amber-200">
                {isSuper
                  ? 'Send nothing to these yet. Call the reseller on a number you already have and ask whether they made this change.'
                  : 'Nothing is sent to these before then. If nobody here asked for this, cancel it and change your passwords.'}
              </p>
              {untold.length > 0 && (
                <p className="text-xs text-red-700 dark:text-red-400">
                  Not told by email yet: {untold.map((t) => `${t.address}${t.detail ? ` (${t.detail})` : ''}`).join(', ')}
                </p>
              )}
              <Button needs="DELETE /api/reseller-programme/:resellerId/payout-details/held" size="sm" disabled={cancel.isPending} onClick={() => confirm('Cancel this change? Payouts keep going where they went before.') && cancel.mutate(undefined)}>
                Cancel the change
              </Button>
              <ErrorNote error={cancel.error} />
            </div>
          )}
          {data.details ? (
            <div className="space-y-2">
              {data.held && <p className={small}>In use until then</p>}
              <DetailLines d={data.details} />
              {isSuper && data.details.has_account_number && (
                <Button needs="POST /api/reseller-programme/:resellerId/payout-details/:detailsId/reveal" size="sm" onClick={() => reveal(data.details!)}>Show the account number</Button>
              )}
            </div>
          ) : (
            <p className="text-slate-500 dark:text-neutral-400">{data.held ? 'Nothing was on file before.' : 'Nothing on file yet.'}</p>
          )}
          <div className="border-t border-slate-200 pt-3 dark:border-neutral-800">
            {isSuper ? (
              <>
                <Toggle needs="PUT /api/reseller-programme/:resellerId/statement-emails"
                  label="Email each statement when it is issued"
                  disabled={emails.isPending}
                  checked={data.statement_emails.on}
                  onChange={(on) => emails.mutate(on)}
                />
                <p className={`mt-1.5 ${small}`}>
                  {data.statement_emails.to.length
                    ? `To ${data.statement_emails.to.join(', ')}: a link to this page, with nothing attached.`
                    : 'There is no address to send it to yet.'}
                </p>
              </>
            ) : (
              <p className={small}>
                {data.statement_emails.on ? `Each statement is emailed to ${data.statement_emails.to.join(', ')} when it is issued.` : 'Statements are not emailed: they are on this page.'}
              </p>
            )}
            <ErrorNote error={emails.error} />
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Tax form"
          subtitle="A W-9, or a W-8 from outside the United States. Kept encrypted; only the platform can open it"
          action={<Button needs="POST /api/reseller-programme/:resellerId/tax-form" size="sm" onClick={() => setUploading(true)}>{form ? 'Replace' : 'Add'}</Button>}
        />
        <div className="space-y-4 p-5 text-sm">
          {!form && <p className="text-slate-500 dark:text-neutral-400">Nothing on file yet.</p>}
          {form && <FormLines f={form} />}
          {form && isSuper && <FormButtons f={form} open={() => setAsking({ title: `Open the ${FORM_NAME[form.kind]}`, path: `/reseller-programme/${resellerId}/tax-form/${form.id}/open` })} remove={() => remove.mutate(form.id)} />}
          {earlier.length > 0 && (
            <div className="space-y-3 border-t border-slate-200 pt-3 dark:border-neutral-800">
              <p className={small}>Before it</p>
              {earlier.map((f) => (
                <div key={f.id} className="space-y-2">
                  <FormLines f={f} />
                  {isSuper && <FormButtons f={f} open={() => setAsking({ title: `Open the ${FORM_NAME[f.kind]}`, path: `/reseller-programme/${resellerId}/tax-form/${f.id}/open` })} remove={() => remove.mutate(f.id)} />}
                </div>
              ))}
            </div>
          )}
          <ErrorNote error={remove.error} />
          <div className="border-t border-slate-200 pt-3 dark:border-neutral-800">
            <Button needs="GET /api/reseller-programme/:resellerId/export.zip"
              size="sm"
              onClick={() => {
                setDlError(null);
                download(`/reseller-programme/${resellerId}/export.zip`, 'payout-records.zip').catch(setDlError);
              }}
            >
              Download payout records
            </Button>
            <p className={`mt-1.5 ${small}`}>Statements, earnings, payout details and agreements as spreadsheets. Last four digits only.</p>
            <ErrorNote error={dlError} />
          </div>
        </div>
      </Card>

      {changing && <ChangeDetails resellerId={resellerId} isSuper={isSuper} current={data.details} first={!data.details && !data.held} onClose={() => setChanging(false)} />}
      {uploading && <SendForm resellerId={resellerId} onClose={() => setUploading(false)} />}
      {asking && <WithPassword {...asking} onClose={() => setAsking(null)} />}
    </div>
  );
}

function DetailLines({ d }: { d: Details }) {
  return (
    <div>
      <p className="font-medium text-slate-900 dark:text-neutral-100">
        {d.method_name}
        {d.account_last4 && <span className="tnum"> ending {d.account_last4}</span>}
      </p>
      <p className="text-slate-600 dark:text-neutral-300">
        {[d.account_name, d.bank_name, d.account_type, d.routing_number && `routing ${d.routing_number}`].filter(Boolean).join(' · ')}
      </p>
      {d.mail_to && <p className="whitespace-pre-line text-slate-600 dark:text-neutral-300">{d.mail_to}</p>}
      <p className={small}>
        Told about payouts: {d.contact_email}. Set {date(d.set_at)} by {d.set_by}
      </p>
    </div>
  );
}

function FormLines({ f }: { f: TaxForm }) {
  return (
    <div>
      <p className="font-medium text-slate-900 dark:text-neutral-100">
        {FORM_NAME[f.kind]}, {f.legal_name}
      </p>
      <p className={small}>
        {f.tax_id_last4 ? `${f.id_type === 'ein' ? 'EIN' : f.id_type === 'ssn' ? 'SSN' : 'Tax number'} ending ${f.tax_id_last4}. ` : ''}
        Signed {date(f.signed_on)}. Uploaded {date(f.uploaded_at)} by {f.uploaded_by}
      </p>
    </div>
  );
}

function FormButtons({ f, open, remove }: { f: TaxForm; open: () => void; remove: () => void }) {
  return (
    <div className="flex gap-2">
      <Button needs="POST /api/reseller-programme/:resellerId/tax-form/:formId/open" size="sm" onClick={open}>Open</Button>
      <Button needs="DELETE /api/reseller-programme/:resellerId/tax-form/:formId" size="sm" variant="ghost" onClick={() => confirm(`Remove this ${FORM_NAME[f.kind]} for good? Only for one uploaded by mistake: a form payments were made on has to be kept.`) && remove()}>
        Remove
      </Button>
    </div>
  );
}

/**
 * Starts from the details in use, never from a change on hold: the server
 * keeps an account number that is left empty from those, and a change nobody
 * has confirmed is not what the next person should be saving again.
 */
function ChangeDetails({ resellerId, isSuper, current, first, onClose }: { resellerId: number; isSuper: boolean; current: Details | null; first: boolean; onClose: () => void }) {
  const [form, setForm] = useState({
    method: current?.method ?? 'ach',
    account_name: current?.account_name ?? '',
    bank_name: current?.bank_name ?? '',
    account_type: current?.account_type || 'checking',
    routing_number: current?.routing_number ?? '',
    account_number: '',
    mail_to: current?.mail_to ?? '',
    contact_email: current?.contact_email ?? '',
  });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const save = useAction({
    request: () => put(`/reseller-programme/${resellerId}/payout-details`, form),
    invalidate: [['reseller-money', resellerId], ['payouts']],
    success: 'Payout details saved',
    onDone: onClose,
  });
  const wrong = fieldErrors(save.error);
  const keeps = Boolean(current?.has_account_number && current.method === form.method && current.routing_number === form.routing_number);
  const check = form.method === 'check';
  return (
    <Modal
      open
      onClose={onClose}
      title={first ? 'Where payouts are sent' : 'Change where payouts are sent'}
      description={
        first && isSuper
          ? 'The first details are used straight away. Any change after that waits three days.'
          : 'These are used in three days. Whoever hears about payouts now is told by email.'
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="How">
          <Select value={form.method} onChange={(e) => set({ method: e.target.value as Details['method'] })}>
            <option value="ach">Bank transfer (ACH)</option>
            <option value="wire">Wire transfer</option>
            <option value="check">Cheque by post</option>
          </Select>
        </Field>
        <Field label={check ? 'Payable to' : 'Name on the account'} error={wrong.account_name}>
          <Input value={form.account_name} onChange={(e) => set({ account_name: e.target.value })} />
        </Field>
        {check ? (
          <Field label="Posted to" error={wrong.mail_to}>
            <textarea
              rows={3}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              value={form.mail_to}
              onChange={(e) => set({ mail_to: e.target.value })}
              maxLength={300}
            />
          </Field>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Bank" error={wrong.bank_name}>
                <Input value={form.bank_name} onChange={(e) => set({ bank_name: e.target.value })} />
              </Field>
              {form.method === 'ach' && (
                <Field label="Account">
                  <Select value={form.account_type} onChange={(e) => set({ account_type: e.target.value })}>
                    <option value="checking">Checking</option>
                    <option value="savings">Savings</option>
                  </Select>
                </Field>
              )}
            </div>
            <Field label={form.method === 'ach' ? 'Routing number' : 'Routing number or SWIFT code'} error={wrong.routing_number}>
              <Input value={form.routing_number} autoComplete="off" onChange={(e) => set({ routing_number: e.target.value })} />
            </Field>
            <Field
              label={form.method === 'ach' ? 'Account number' : 'Account number or IBAN'}
              error={wrong.account_number}
              hint={keeps ? `Leave empty to keep the one ending ${current!.account_last4}` : undefined}
            >
              <Input value={form.account_number} autoComplete="off" onChange={(e) => set({ account_number: e.target.value })} />
            </Field>
          </>
        )}
        <Field label="Email that hears about payouts" error={wrong.contact_email} hint="Told when a statement is issued, if that is on, and always when these details change">
          <Input type="email" value={form.contact_email} onChange={(e) => set({ contact_email: e.target.value })} />
        </Field>
      </div>
    </Modal>
  );
}

function SendForm({ resellerId, onClose }: { resellerId: number; onClose: () => void }) {
  const [form, setForm] = useState({ kind: 'w9', legal_name: '', id_type: 'ein', tax_id: '', signed_on: '' });
  const [file, setFile] = useState<File | null>(null);
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const save = useAction({
    request: async () =>
      post(`/reseller-programme/${resellerId}/tax-form`, {
        ...form,
        id_type: form.kind === 'w9' ? form.id_type : '',
        document: file ? await toBase64(file) : '',
        filename: file?.name ?? '',
      }),
    invalidate: [['reseller-money', resellerId], ['payouts']],
    success: 'Tax form stored',
    onDone: onClose,
  });
  const wrong = fieldErrors(save.error);
  const w9 = form.kind === 'w9';
  return (
    <Modal
      open
      onClose={onClose}
      title="Tax form"
      description="As it is on the signed form. The number is shown as its last four digits from then on."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Storing…' : 'Store it'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Which form">
          <Select value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
            <option value="w9">W-9</option>
            <option value="w8">W-8 (outside the United States)</option>
          </Select>
        </Field>
        <Field label="Name on the form" error={wrong.legal_name}>
          <Input value={form.legal_name} onChange={(e) => set({ legal_name: e.target.value })} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          {w9 && (
            <Field label="Which number" error={wrong.id_type}>
              <Select value={form.id_type} onChange={(e) => set({ id_type: e.target.value })}>
                <option value="ein">Employer number (EIN)</option>
                <option value="ssn">Social security number</option>
              </Select>
            </Field>
          )}
          <Field label={w9 ? 'The number' : 'Tax number, if the form has one'} error={wrong.tax_id}>
            <Input value={form.tax_id} autoComplete="off" onChange={(e) => set({ tax_id: e.target.value })} />
          </Field>
          <Field label="Signed on" error={wrong.signed_on}>
            <Input type="date" value={form.signed_on} onChange={(e) => set({ signed_on: e.target.value })} />
          </Field>
        </div>
        <Field label="The signed form" error={wrong.document} hint="A PDF, or a JPEG, PNG or TIFF scan, up to 10 MB">
          <Input
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,application/pdf,image/png,image/jpeg,image/tiff"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </Field>
      </div>
    </Modal>
  );
}

type Opened = { account_number?: string; tax_id?: string; filename?: string; content_type?: string; document?: string };

/** Asks for the operator's password again, then shows the one thing it was asked for. */
function WithPassword({ title, path, onClose }: { title: string; path: string; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [opened, setOpened] = useState<Opened | null>(null);
  const ask = useAction<undefined, Opened>({
    request: () => post(path, { password }) as Promise<Opened>,
    onDone: (d) => {
      setPassword('');
      setOpened(d);
    },
  });
  const show = () => ask.mutate(undefined);
  const save = () => {
    if (!opened?.document) return;
    const bytes = Uint8Array.from(atob(opened.document), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: opened.content_type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = opened.filename ?? 'tax-form';
    a.click();
    URL.revokeObjectURL(url);
  };
  const number = opened?.account_number ?? opened?.tax_id;
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        opened ? (
          <Button onClick={onClose}>Close</Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!password || ask.isPending} onClick={show}>
              {ask.isPending ? 'Checking…' : 'Show'}
            </Button>
          </>
        )
      }
    >
      {opened ? (
        <div className="space-y-3">
          {number ? (
            <p className="tnum text-lg font-semibold break-all text-slate-900 dark:text-neutral-50">{number}</p>
          ) : (
            <p className="text-sm text-slate-600 dark:text-neutral-300">There is no tax number recorded with this form.</p>
          )}
          {opened.document && <Button onClick={save}>Save {opened.filename}</Button>}
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-slate-600 dark:text-neutral-300">Type your own password again. The activity log records that you looked.</p>
          <ErrorNote error={ask.error} />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (password) show();
            }}
          >
            <Field label="Your password" error={fieldErrors(ask.error).password}>
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          </form>
        </div>
      )}
    </Modal>
  );
}

/** For the operator's table of resellers: where the money goes and whether there is a tax form, or what is missing. */
export function PaidTo({ details, form }: { details: { method_name: string | null; last4: string; hold_until: string | null }; form: { kind: string } | null }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className={details.method_name ? '' : 'text-slate-500 dark:text-neutral-400'}>
        {details.method_name ? `${details.method_name}${details.last4 ? ` ${details.last4}` : ''}` : 'No payout details'}
      </span>
      {details.hold_until && <Badge tone="warning">change on hold</Badge>}
      {!form && <Badge tone="neutral">no tax form</Badge>}
    </span>
  );
}
