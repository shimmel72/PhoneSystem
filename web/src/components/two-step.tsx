import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { fieldError } from '../lib/errors';
import { post, useAction } from '../lib/hooks';
import { BackupCodes } from './MfaEnrolment';
import { Button, ErrorNote, Field, Input, LoadingBlock, Modal } from './ui';

/** The person's own password and a code: what both of these ask for. */
function Proof({ password, code, onPassword, onCode, byText = false }: {
  password: string;
  code: string;
  onPassword: (v: string) => void;
  onCode: (v: string) => void;
  /** This login has no app, only a number that codes are texted to. */
  byText?: boolean;
}) {
  const text = useAction({
    request: () => post('/auth/mfa/sms/send', {}),
    success: (d: any) => `A code was sent to ${d.masked}`,
  });
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Your own password">
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => onPassword(e.target.value)} />
        </Field>
        <Field label={byText ? 'The code texted to you' : 'Code from your own app'}>
          <Input inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={code} onChange={(e) => onCode(e.target.value)} />
        </Field>
      </div>
      {byText && (
        <Button size="sm" disabled={text.isPending} onClick={() => text.mutate(undefined)}>
          {text.isPending ? 'Sending…' : 'Text me a code'}
        </Button>
      )}
    </>
  );
}

/** In Settings: how many backup codes are left, and a new set of them. */
export function OwnBackupCodes({ byText }: { byText: boolean }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const { data, refetch } = useQuery({
    queryKey: ['backup-codes'],
    queryFn: () => api<{ left: number }>('/auth/mfa/backup-codes'),
  });
  const make = useAction({
    request: () => post('/auth/mfa/backup-codes', { password, code: code.trim() }),
    onDone: (d: any) => {
      setCodes(d.backup_codes);
      setOpen(false);
      setPassword('');
      setCode('');
      refetch();
    },
  });

  return (
    <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
      {codes ? (
        <BackupCodes codes={codes} onDone={() => setCodes(null)} />
      ) : (
        <div className="space-y-3">
          <div className="text-sm font-medium">Backup codes</div>
          <p className="text-sm text-slate-600 dark:text-neutral-300">
            {data ? `${data.left} left. ` : ''}Each one signs you in once when you do not have your phone.
            Make a new set if you never saw yours, have lost the list, or used most of it.
          </p>
          {open ? (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                make.mutate(undefined);
              }}
            >
              <ErrorNote error={make.error} />
              <Proof password={password} code={code} onPassword={setPassword} onCode={setCode} byText={byText} />
              <p className="text-xs text-slate-500 dark:text-neutral-400">The codes you have now stop working.</p>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" disabled={make.isPending || !password || code.trim().length < 6}>
                  {make.isPending ? 'Making them…' : 'Make them'}
                </Button>
                <Button onClick={() => setOpen(false)}>Cancel</Button>
              </div>
            </form>
          ) : (
            <Button onClick={() => setOpen(true)}>Make new backup codes</Button>
          )}
        </div>
      )}
    </div>
  );
}

type About = {
  name: string;
  has_authenticator: boolean;
  outside: boolean;
  only_administrator: boolean;
  confirm_by: 'totp' | 'sms' | '';
};

/**
 * Taking the authenticator off somebody else's login. What has to be written
 * down depends on who is asking and for whom, so the server is asked first:
 * the screen then never promises less than it will demand.
 */
export function ResetTwoStep({ of, target, onClose }: {
  of: 'users' | 'staff';
  target: { id: number; name: string; email: string; account_kind?: string };
  onClose: () => void;
}) {
  const at = `/${of}/${target.id}/authenticator-reset`;
  const { data, error, isPending } = useQuery({ queryKey: ['authenticator-reset', of, target.id], queryFn: () => api<About>(at) });
  const [form, setForm] = useState({ password: '', code: '', asked_by: '', identified_by: '', procedure_followed: false });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const reset = useAction({
    request: () => post(at, { ...form, code: form.code.trim() }),
    invalidate: [[of]],
    success: `${target.name} sets up a new authenticator at the next sign-in`,
    onDone: onClose,
  });
  const ready = Boolean(data?.confirm_by);

  return (
    <Modal
      open
      onClose={onClose}
      title={`Reset two-step sign-in for ${target.name}`}
      description="For somebody who has lost both their authenticator app and their backup codes."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="danger"
            disabled={!ready || reset.isPending || !form.password || form.code.trim().length < 6}
            onClick={() => reset.mutate(undefined)}
          >
            {reset.isPending ? 'Resetting…' : 'Reset two-step sign-in'}
          </Button>
        </>
      }
    >
      {isPending ? (
        <LoadingBlock />
      ) : !data ? (
        <ErrorNote error={error} />
      ) : (
        <div className="space-y-4">
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600 dark:text-neutral-300">
            <li>Be sure that it is them who asks: call them on a number you already have.</li>
            <li>
              They are signed out everywhere, and set up a new authenticator the next time they sign in with
              their password.
              {target.account_kind === 'phone' ? ' The calling app on their phone does not ring until they have.' : ''}
            </li>
            <li>
              {target.name} is emailed
              {data.only_administrator
                ? ', and so is the billing contact of the account.'
                : data.outside
                  ? ', and so are the other administrators of the account.'
                  : ', and so are you and any other administrator.'}
            </li>
            <li>If the phone was stolen, reset their password as well.</li>
          </ul>
          {data.outside && (
            <>
              {data.only_administrator && (
                <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
                  <p>
                    This is the only administrator of the account, so nobody there can see a mistake. Follow your
                    emergency access procedure: call a number that was already on the account and not one they
                    give you, have a second person with you, and keep the record.
                  </p>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4"
                      checked={form.procedure_followed}
                      onChange={(e) => set({ procedure_followed: e.target.checked })}
                    />
                    <span>We followed the emergency access procedure</span>
                  </label>
                </div>
              )}
              <Field label="Who asked" error={fieldError(reset.error, 'asked_by')}>
                <Input value={form.asked_by} onChange={(e) => set({ asked_by: e.target.value })} placeholder="Dana Reeves, office manager" />
              </Field>
              <Field
                label="How you made sure of it"
                error={fieldError(reset.error, 'identified_by')}
                hint="Kept in the activity log, where the account can read it"
              >
                <Input
                  value={form.identified_by}
                  onChange={(e) => set({ identified_by: e.target.value })}
                  placeholder="Called back on the office number on the account"
                />
              </Field>
            </>
          )}
          {ready ? (
            <Proof
              password={form.password}
              code={form.code}
              onPassword={(password) => set({ password })}
              onCode={(code) => set({ code })}
              byText={data.confirm_by === 'sms'}
            />
          ) : (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              This needs a code from your own two-step sign-in. Set it up under Settings first.
            </p>
          )}
          <ErrorNote error={reset.error} />
        </div>
      )}
    </Modal>
  );
}
