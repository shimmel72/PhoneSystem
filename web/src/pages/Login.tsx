import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth, type MfaMethod } from '../lib/auth';
import { Button, Card, ErrorNote, Field, Input, cx } from '../components/ui';
import { MfaEnrolment } from '../components/MfaEnrolment';
import { SkywayLockup } from '../components/Brand';

type DemoAccount = { email: string; name: string; role: string; reseller: string | null; tenant: string | null };

const ROLE_COPY: Record<string, { title: string; blurb: string }> = {
  super_admin: { title: 'Platform admin', blurb: 'Every reseller, every account, the whole switch' },
  reseller_admin: { title: 'Reseller admin', blurb: 'Only the customers this reseller sold' },
  customer_admin: { title: 'Customer admin', blurb: 'One account: extensions, routing and billing' },
  customer_user: { title: 'Customer user', blurb: 'Self-service for a single seat' },
};

export function Login() {
  const { login, verifyMfa } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  /**
   * The second step, when there is one.
   *
   * 'required' -- this account has an authenticator; 'enrol' -- it must set
   * one up before it goes anywhere. Both states already hold a token, and that
   * token reaches the two-factor routes and nothing else.
   */
  const [step, setStep] = useState<'password' | 'required' | 'enrol'>('password');
  const [code, setCode] = useState('');
  /**
   * Which challenges this account can answer.
   *
   * Straight from the server rather than assumed, so the "text me a code"
   * button appears only where there is a verified number and a provider able
   * to reach it. A button that 409s is worse than no button when somebody is
   * halfway through signing in.
   */
  const [methods, setMethods] = useState<MfaMethod[]>([]);
  /** Why this login is being made to enrol, in the server's words. */
  const [reason, setReason] = useState('');
  const [texted, setTexted] = useState('');
  const [sending, setSending] = useState(false);
  /**
   * Ticked by default.
   *
   * A second factor demanded every single morning is one people turn off, or
   * write beside the screen. The default that keeps it switched on is the one
   * that asks rarely -- and it costs little, because what is remembered is one
   * browser for thirty days, it is not a session, and it is forgotten the
   * moment the password changes or the authenticator is removed.
   */
  const [remember, setRemember] = useState(true);

  const { data: demo } = useQuery({
    queryKey: ['demo-accounts'],
    queryFn: () => api<{ enabled: boolean; password: string; accounts: DemoAccount[] }>('/auth/demo-accounts'),
  });

  const submit = async (e: React.FormEvent, creds?: { email: string; password: string }) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await login(creds?.email ?? email, creds?.password ?? password);
      setMethods(res.methods);
      setReason(res.reason);
      if (res.next === 'done') navigate('/');
      else setStep(res.next);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await verifyMfa(code.trim(), remember);
      navigate('/');
    } catch (err) {
      setError(err);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Asks the server to text a code to the number already on the account.
   *
   * Nothing here says where it goes — the destination is read from the
   * account, server-side, and no field on this page can influence it. That is
   * what keeps a sign-in form from being a way to send texts to strangers.
   */
  const textMe = async () => {
    setSending(true);
    setError(null);
    try {
      const res = await api<{ masked: string; expires_in_minutes: number }>('/auth/mfa/sms/send', {
        method: 'POST',
      });
      setTexted(`Sent to ${res.masked}. It expires in ${res.expires_in_minutes} minutes.`);
    } catch (err) {
      setError(err);
      setTexted('');
    } finally {
      setSending(false);
    }
  };

  // One example of each role, so the demo shows the access model at a glance.
  const byRole = ['super_admin', 'reseller_admin', 'customer_admin', 'customer_user']
    .map((role) => demo?.accounts.find((a) => a.role === role))
    .filter(Boolean) as DemoAccount[];

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10 dark:bg-neutral-950">
      <div className="grid w-full max-w-5xl gap-6 lg:grid-cols-[minmax(0,380px)_1fr]">
        <Card className="p-7">
          {/* The logo, rather than the letter P a rename left behind. This is
              the one screen where the platform's own name is the right one to
              show: nobody has signed in yet, so there is no reseller whose
              brand should be standing here instead. */}
          <div className="mb-6">
            <h1>
              <SkywayLockup markClass="h-9 w-9" textClass="text-lg" />
            </h1>
            <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
              Multi-tenant Asterisk portal
            </p>
          </div>

          {step === 'required' ? (
            <form onSubmit={submitCode} className="space-y-4">
              <p className="text-sm text-slate-600 dark:text-neutral-300">
                {methods.includes('totp')
                  ? 'Enter the six-digit code from your authenticator app.'
                  : 'Enter the six-digit code we text you.'}{' '}
                If you have lost the phone, one of your backup codes works here instead.
              </p>
              <Field label="Code">
                <Input
                  // A code is digits, but a backup code is not -- so no numeric
                  // input mode, which on a phone would offer a keypad that
                  // cannot type one.
                  autoFocus autoComplete="one-time-code" required value={code}
                  onChange={(e) => setCode(e.target.value)} placeholder="123456"
                />
              </Field>
              {methods.includes('sms') && (
                <div>
                  <button
                    type="button"
                    onClick={textMe}
                    disabled={sending}
                    className="text-sm text-brand-600 hover:underline disabled:opacity-60 dark:text-brand-400"
                  >
                    {sending
                      ? 'Sending...'
                      : texted
                        ? 'Send another code'
                        : methods.includes('totp')
                          ? 'Text me a code instead'
                          : 'Text me a code'}
                  </button>
                  {texted && (
                    <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">{texted}</p>
                  )}
                </div>
              )}
              <label className="flex cursor-pointer items-start gap-2.5 text-sm text-slate-600 [@media(pointer:coarse)]:py-1 dark:text-neutral-300">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600 dark:border-neutral-700"
                />
                <span>
                  Don't ask for a code on this browser for 30 days
                  {/* Said plainly rather than left to be discovered. Somebody
                      who ticks this on a shared or borrowed machine has made a
                      decision they should be making knowingly. */}
                  <span className="mt-0.5 block text-xs text-slate-400 dark:text-neutral-500">
                    Only on a device that is yours. You can undo it in Settings.
                  </span>
                </span>
              </label>
              <ErrorNote error={error} />
              <Button type="submit" variant="primary" className="w-full" disabled={busy}>
                {busy ? 'Checking...' : 'Continue'}
              </Button>
            </form>
          ) : step === 'enrol' ? (
            <MfaEnrolment
              onDone={() => navigate('/')}
              // The server's own words for why, not this page's guess at
              // them. The sentence that used to be hardcoded here talked
              // about health information, which stopped being the reason
              // when the requirement went platform-wide — and nothing would
              // have caught that, because it renders perfectly either way.
              intro={reason || 'This login needs an authenticator app before you can go any further.'}
            />
          ) : (
          <form onSubmit={submit} className="space-y-4">
            <Field label="Email">
              <Input
                type="email" autoComplete="username" required value={email}
                onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com"
              />
            </Field>
            <Field label="Password">
              <Input
                type="password" autoComplete="current-password" required value={password}
                onChange={(e) => setPassword(e.target.value)} placeholder="••••••••"
              />
            </Field>
            <ErrorNote error={error} />
            <Button type="submit" variant="primary" className="w-full" disabled={busy}>
              {busy ? 'Signing in...' : 'Sign in'}
            </Button>
          </form>
          )}
        </Card>

        {demo?.enabled && (
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">Demo accounts</h2>
            <p className="mt-1 mb-3 text-sm text-slate-500 dark:text-neutral-400">
              Each role sees a different slice of the same platform. Password for all:{' '}
              <code className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-xs dark:bg-neutral-800">
                {demo.password}
              </code>
            </p>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {byRole.map((account) => (
                <button
                  key={account.email}
                  onClick={(e) => submit(e, { email: account.email, password: demo.password })}
                  disabled={busy}
                  className={cx(
                    'rounded-xl border border-slate-200 bg-white p-4 text-left transition',
                    'hover:border-brand-400 hover:shadow-md disabled:opacity-60',
                    'dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-brand-500',
                  )}
                >
                  <p className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
                    {ROLE_COPY[account.role]?.title ?? account.role}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
                    {ROLE_COPY[account.role]?.blurb}
                  </p>
                  <p className="mt-2 font-mono text-[11px] text-brand-600 dark:text-brand-400">{account.email}</p>
                  {(account.tenant || account.reseller) && (
                    <p className="mt-1 text-[11px] text-slate-400 dark:text-neutral-500">
                      {account.tenant ?? account.reseller}
                    </p>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
