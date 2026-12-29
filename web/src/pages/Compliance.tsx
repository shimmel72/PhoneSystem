import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useState } from 'react';
import { useTenantScope } from '../lib/tenant';
import { post, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, ErrorNote, LoadingBlock, PageHeader,
} from '../components/ui';

/**
 * What the platform is doing with this account's information.
 *
 * The page a customer's compliance officer asks for, and normally gets as a
 * PDF written by somebody in marketing. Everything here is read off the
 * running system: what is encrypted is counted from the disk, who listened to
 * a voicemail comes out of the audit log, and whether the people with access
 * have a second factor is a query rather than an assurance.
 *
 * No score and no green tick that says "compliant". A number gets quoted back
 * as though it meant something, and no report produced by the system being
 * audited can tell anybody they are compliant. What it can do is answer the
 * questions and be plain where the answer is no.
 */

type Report = {
  generated_at: string;
  account: { id: number; name: string; phi_mode: boolean; phi_since: string | null; phi_set_by: string | null };
  media: {
    policy: string;
    policy_source: string;
    sealing: boolean;
    bytes: number;
    per: Record<string, { total: number; sealed: number; clear: number; missing: number; unhashed: number }>;
  };
  retention: any;
  access: { days: number; total: number; people: { email: string; count: number }[]; recent: any[] };
  people: { total: number; with_mfa: number; without_mfa: { name: string; email: string; role: string }[] };
  transport: any;
  disclosures: any;
  sessions: { idle_minutes: number; token_ttl: string };
  disclaimer: string;
};

const KIND_LABEL: Record<string, string> = {
  recording: 'Call recordings',
  voicemail: 'Voicemail',
  fax: 'Faxes',
  chat: 'Files in team chat',
};

const gb = (bytes: number) =>
  bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

function Row({ label, value, tone }: { label: string; value: React.ReactNode; tone?: 'good' | 'warning' | 'bad' }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-slate-100 py-2 last:border-0 dark:border-neutral-800">
      <span className="text-sm text-slate-600 dark:text-neutral-300">{label}</span>
      <span
        className={
          tone === 'bad'
            ? 'text-sm font-medium text-rose-600'
            : tone === 'warning'
              ? 'text-sm font-medium text-amber-700 dark:text-amber-500'
              : 'text-sm font-medium'
        }
      >
        {value}
      </span>
    </div>
  );
}

export function Compliance() {
  // Which account this is about.
  //
  // The page asked for /compliance with no tenant at all, and the route needs
  // one for anybody who is not a customer -- so every staff login got a 400
  // and, below, a blank page. It never worked for them, including from inside
  // a customer's phone system.
  const { params, ready } = useTenantScope();
  const { user, canPrice } = useAuth();
  const [exportError, setExportError] = useState<unknown>(null);
  const [exporting, setExporting] = useState(false);
  // The account's administrators, platform staff and reseller administrators;
  // the server decides, this only hides a button that would be refused.
  // A technician without the pricing permission is refused: it has the invoices in it.
  const mayExport = ['customer_admin', 'super_admin', 'reseller_admin'].includes(user?.role ?? '')
    || (user?.role === 'reseller_tech' && canPrice);

  const report = useQuery({
    queryKey: ['compliance', params],
    // envelope: true. api() unwraps `{ data }` by default, so asking for
    // `{ data: Report }` got the Report itself and `report.data?.data` was
    // undefined -- which fell straight into the `return null` below. That is
    // why this page was blank even for a customer, whose request answered 200.
    queryFn: () => api<{ data: Report }>(`/compliance${qs(params)}`, { envelope: true }),
    enabled: ready,
  });

  const verify = useAction({
    request: () => post(`/compliance/verify${qs(params)}`, {}),
    success: 'Every stored file checked against its hash',
  });

  // Staff standing in their own console, with no account open. Not an error --
  // this report is about one company, and nobody has said which.
  if (!ready) {
    return (
      <div className="space-y-6">
        <PageHeader title="Data protection" subtitle="What this platform does with an account's information" />
        <Card>
          <div className="p-6 text-sm text-slate-600 dark:text-neutral-300">
            This report is about one customer account. Open one from{' '}
            <Link to="/customers" className="text-brand-600 underline dark:text-brand-400">
              Accounts
            </Link>{' '}
            and come back.
          </div>
        </Card>
      </div>
    );
  }

  if (report.isLoading) return <LoadingBlock label="Reading the account" />;

  // Never a blank page.
  //
  // This used to `return null` on any failure, which renders nothing at all --
  // no heading, no error, no hint that a request was even made. A page that
  // shows nothing is indistinguishable from a page that is broken, and it is
  // how this went unnoticed: the tab looked empty rather than failing.
  const r = report.data?.data;
  if (!r) {
    return (
      <div className="space-y-6">
        <PageHeader title="Data protection" subtitle="What this platform does with an account's information" />
        <ErrorNote error={report.error ?? new Error('The report came back empty.')} />
        <Button onClick={() => report.refetch()}>Try again</Button>
      </div>
    );
  }

  const clear = Object.values(r.media.per).reduce((n, k) => n + k.clear, 0);
  const sealed = Object.values(r.media.per).reduce((n, k) => n + k.sealed, 0);
  const missing = Object.values(r.media.per).reduce((n, k) => n + k.missing, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Data protection"
        subtitle={`${r.account.name} — assembled from the running system, ${relative(r.generated_at)}`}
        actions={
          mayExport && (
            <Button
              disabled={exporting}
              onClick={async () => {
                setExportError(null);
                setExporting(true);
                try {
                  await download(`/tenants/${r.account.id}/export.zip`, 'account-data.zip');
                } catch (err) {
                  setExportError(err);
                } finally {
                  setExporting(false);
                }
              }}
            >
              {exporting ? 'Preparing…' : 'Download account data'}
            </Button>
          )
        }
      />
      <ErrorNote error={exportError} />
      {mayExport && (
        <p className="-mt-3 text-xs text-slate-500 dark:text-neutral-400">
          A zip of the account, its people, lines, devices, numbers, sites, call records, invoices, payments and activity log.
          No passwords or credentials, and no recordings or voicemail. Each download is recorded in the activity log.
        </p>
      )}

      <Card>
        <CardHeader
          title="Health information"
          subtitle="Whether this account is treated as carrying PHI"
        />
        <div className="px-5 pb-5">
          {r.account.phi_mode ? (
            <p className="text-sm text-slate-600 dark:text-neutral-300">
              <Badge tone="good">On</Badge>{' '}
              {r.account.phi_since
                ? `Set ${relative(r.account.phi_since)}${r.account.phi_set_by ? ` by ${r.account.phi_set_by}` : ''}.`
                : 'Set before this was recorded.'}{' '}
              Voicemail is not texted, the email carries no content, and speech services are
              refused unless a Business Associate Agreement is recorded for them.
            </p>
          ) : (
            <p className="text-sm text-slate-600 dark:text-neutral-300">
              <Badge tone="neutral">Off</Badge> This account is treated as an ordinary business:
              voicemail can be texted and emailed with the recording attached. Turn it on under
              the account's settings if they are a covered entity.
            </p>
          )}
        </div>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Stored media" subtitle={`Encryption at rest — ${r.media.policy_source}`} />
          <div className="px-5 pb-5">
            <Row
              label="Encrypted on disk"
              value={`${sealed} file(s)`}
              tone={r.media.sealing && clear ? 'warning' : undefined}
            />
            <Row
              label="Still in the clear"
              value={clear}
              tone={r.media.sealing && clear ? 'warning' : undefined}
            />
            <Row label="Indexed but not on disk" value={missing} tone={missing ? 'bad' : undefined} />
            <Row label="Total held" value={gb(r.media.bytes)} />
            <div className="mt-3 space-y-1 text-xs text-slate-500 dark:text-neutral-400">
              {Object.entries(r.media.per).map(([kind, k]) => (
                <div key={kind}>
                  {KIND_LABEL[kind] ?? kind}: {k.total} held, {k.sealed} encrypted
                  {k.unhashed ? `, ${k.unhashed} with no stored hash` : ''}
                </div>
              ))}
            </div>
            {r.media.sealing && clear > 0 && (
              <p className="mt-3 text-xs text-amber-700 dark:text-amber-500">
                The switch writes these files, so each is encrypted shortly after it is written
                rather than as it is written. A backlog here is the sweep catching up.
              </p>
            )}
            <Button needs="POST /api/compliance/verify" className="mt-4" disabled={verify.isPending} onClick={() => verify.mutate(undefined)}>
              {verify.isPending ? 'Checking every file…' : 'Check every file against its hash'}
            </Button>
            {verify.data ? (
              <p className="mt-2 text-xs text-slate-500">
                {verify.data.checked} checked, {verify.data.ok} match,{' '}
                {verify.data.failed} altered, {verify.data.missing} gone,{' '}
                {verify.data.unknown} recorded before hashes were kept.
              </p>
            ) : null}
          </div>
        </Card>

        <Card>
          <CardHeader title="Retention" subtitle="What is kept, and whether it is being destroyed" />
          <div className="px-5 pb-5">
            <Row label="Call recordings" value={r.retention.recordings_days ? `${r.retention.recordings_days} days` : 'kept for ever'} tone={r.retention.recordings_days ? undefined : 'warning'} />
            <Row label="Voicemail" value={r.retention.voicemail_days ? `${r.retention.voicemail_days} days` : 'until the mailbox is full'} />
            <Row label="Faxes" value={r.retention.fax_days ? `${r.retention.fax_days} days` : 'kept for ever'} tone={r.retention.fax_days ? undefined : 'warning'} />
            {r.retention.archive_enabled && (
              <Row label="Archived recordings" value={r.retention.archive_days ? `${r.retention.archive_days} days` : 'kept for ever'} />
            )}
            <Row
              label="Team chat"
              value={`${r.retention.chat.on ? 'on' : 'off'}${
                r.retention.chat.on || r.retention.chat.messages ? `, ${r.retention.chat.messages} messages ${r.retention.chat.days ? `kept ${r.retention.chat.days} days` : 'kept until deleted'}` : ''
              }`}
            />
            <Row
              label="Under legal hold"
              value={`${r.retention.on_hold}${r.retention.chat.holds ? `, and ${r.retention.chat.holds} ${r.retention.chat.holds === 1 ? 'hold' : 'holds'} on team chat` : ''}`}
            />
            <Row
              label="Past its date and still here"
              value={r.retention.overdue.recordings + r.retention.overdue.voicemail + r.retention.overdue.fax + r.retention.chat.overdue}
              tone={
                r.retention.overdue.recordings + r.retention.overdue.voicemail + r.retention.overdue.fax + r.retention.chat.overdue
                  ? 'bad'
                  : undefined
              }
            />
            <Row
              label="Destroyed in the last 90 days"
              value={
                r.retention.disposed_90d.recordings +
                r.retention.disposed_90d.voicemail +
                r.retention.disposed_90d.fax +
                r.retention.chat.disposed_90d
              }
            />
          </div>
        </Card>

        <Card>
          <CardHeader title="Who has read what" subtitle={`Every play, download and forward, last ${r.access.days} days`} />
          <div className="px-5 pb-5">
            <Row label="Times something was opened" value={r.access.total} />
            {r.access.people.length ? (
              <ul className="mt-3 space-y-1 text-sm text-slate-600 dark:text-neutral-300">
                {r.access.people.slice(0, 8).map((p) => (
                  <li key={p.email} className="flex justify-between">
                    <span>{p.email}</span>
                    <span className="tabular-nums">{p.count}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-sm text-slate-500">Nobody has opened a recording or a message.</p>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="Access" subtitle="The logins that can reach it" />
          <div className="px-5 pb-5">
            <Row label="Active logins" value={r.people.total} />
            <Row
              label="With a second factor"
              value={`${r.people.with_mfa} of ${r.people.total}`}
              tone={r.people.without_mfa.length && r.account.phi_mode ? 'bad' : r.people.without_mfa.length ? 'warning' : undefined}
            />
            <Row
              label="Signed out when idle"
              value={r.sessions.idle_minutes ? `after ${r.sessions.idle_minutes} minutes` : 'no idle timeout'}
              tone={r.sessions.idle_minutes ? undefined : 'warning'}
            />
            {r.people.without_mfa.length ? (
              <p className="mt-3 text-xs text-slate-500 dark:text-neutral-400">
                Without one: {r.people.without_mfa.map((p) => p.name || p.email).join(', ')}
              </p>
            ) : null}
          </div>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader
            title="Where information can leave"
            subtitle="The paths people are surprised by"
          />
          <div className="px-5 pb-5">
            <Row
              label="Voicemail texted to a mobile"
              value={
                r.disclosures.voicemail_to_sms.blocked
                  ? `refused (${r.disclosures.voicemail_to_sms.mailboxes} mailbox(es) had asked)`
                  : `${r.disclosures.voicemail_to_sms.mailboxes} mailbox(es)`
              }
              tone={!r.disclosures.voicemail_to_sms.blocked && r.disclosures.voicemail_to_sms.mailboxes ? 'warning' : undefined}
            />
            <Row
              label="Voicemail emailed"
              value={
                r.disclosures.voicemail_to_email.content_stripped
                  ? `notification only, no recording (${r.disclosures.voicemail_to_email.mailboxes} mailbox(es))`
                  : `${r.disclosures.voicemail_to_email.mailboxes} mailbox(es), recording attached`
              }
              tone={!r.disclosures.voicemail_to_email.content_stripped && r.disclosures.voicemail_to_email.mailboxes ? 'warning' : undefined}
            />
            <Row
              label="Transcription"
              value={
                !r.disclosures.transcription.configured
                  ? 'not configured'
                  : r.disclosures.transcription.allowed
                    ? `${r.disclosures.transcription.provider} (BAA recorded)`
                    : `refused — no BAA recorded for ${r.disclosures.transcription.provider}`
              }
              tone={r.disclosures.transcription.configured && !r.disclosures.transcription.allowed ? 'warning' : undefined}
            />
            <Row
              label="AI receptionist"
              value={
                !r.disclosures.ai_receptionist.count
                  ? 'none'
                  : r.disclosures.ai_receptionist.allowed
                    ? `${r.disclosures.ai_receptionist.count} on ${r.disclosures.ai_receptionist.provider}`
                    : `${r.disclosures.ai_receptionist.count} — no BAA recorded`
              }
            />
            <Row label="Audio to the carrier" value={r.transport.trunk_encrypted ? 'TLS with SRTP' : 'in the clear'} tone={r.transport.trunk_encrypted ? undefined : 'warning'} />
            <Row
              label="Audio to the handsets"
              value={`${r.transport.devices_encrypted} of ${r.transport.devices_total} encrypted`}
              tone={r.transport.devices_encrypted < r.transport.devices_total ? 'warning' : undefined}
            />
            <Row
              label="Business Associate Agreements recorded"
              value={r.disclosures.baa_providers.length ? r.disclosures.baa_providers.join(', ') : 'none'}
            />
          </div>
        </Card>
      </div>

      <p className="text-xs text-slate-500 dark:text-neutral-400">{r.disclaimer}</p>
    </div>
  );
}
