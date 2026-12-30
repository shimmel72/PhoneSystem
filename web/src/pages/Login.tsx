import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, hasSession, saidWhyEnded, whyEnded } from '../lib/api';
import { useAuth, type MfaMethod } from '../lib/auth';
import { afterSignIn } from '../lib/after-sign-in';
import { Button, Card, ErrorNote, Field, Input, cx } from '../components/ui';
import { setPageTitle } from '../lib/title';
import { MfaEnrolment } from '../components/MfaEnrolment';
import { SignInBrand } from '../components/Brand';
import { MaintenanceBanner } from '../components/maintenance';

type DemoAccount = { email: string; name: string; role: string; reseller: string | null; tenant: string | null };

const ROLE_COPY: Record<string, { title: string; blurb: string }> = {
  super_admin: { title: 'Platform admin', blurb: 'Every reseller, every account, the whole switch' },
  reseller_admin: { title: 'Reseller admin', blurb: 'Only the customers this reseller sold' },
  customer_admin: { title: 'Customer admin', blurb: 'One account: extensions, routing and billing' },
  customer_user: { title: 'Customer user', blurb: 'Self-service for a single seat' },
};

/** What each answer from the company sign-in means, in words. */
const SSO_ERRORS: Record<string, string> = {
  expired: 'That sign-in had expired or was already used. Try again.',
  not_set_up: 'Company sign-in is no longer set up for this account. Use your password.',
  refused: 'Your company account did not sign you in. Try again, or use your password.',
  no_email: 'Your company account did not give an email address this account signs in for.',
  no_login: 'There is no portal login for you on this account. Ask your administrator to add you.',
  other_browser: 'That sign-in was started in another browser or window. Start it again here.',
  failed: 'Company sign-in did not work. Try again, or use your password.',
};

export function Login() {
  useEffect(() => setPageTitle('Sign in'), []);
  const { login, verifyMfa } = useAuth();
  // Always in place of this page: to somebody signed in, Back would come to it
  // and only be sent on again.
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  /** Why the last session here ended. Of no concern to whoever types a password next. */
  const [ended, setEnded] = useState(whyEnded);
  useEffect(saidWhyEnded, []);
  const [busy, setBusy] = useState(false);
  /**
   * The second step, when there is one.
   *
   * 'required' -- this account has an authenticator; 'enrol' -- it must set
   * one up before it goes anywhere. Both states already hold a token, and that
   * token reaches the two-factor routes and nothing else.
   */
  const [step, setStep] = useState<'password' | 'required' | 'enrol' | 'forgot'>('password');
  /**
   * What the server said after "send me a link". The same sentence whatever
   * address was typed -- the server never says whether it is somebody's -- so
   * this page shows it as it came and draws no conclusion of its own.
   */
  const [forgotSent, setForgotSent] = useState('');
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
  /**
   * A phone account made at this person's first company sign-in, on an
   * account where people have no portal of their own: the one-minute code
   * for a link to choose the password their phone app signs in with.
   */
  const [phoneCode, setPhoneCode] = useState('');

  // Self-service sign-up, offered only where the operator has opened it.
  const signupOpen = useQuery({
    queryKey: ['signup-open'],
    queryFn: () => api<{ enabled: boolean }>('/signup'),
    retry: false,
  });

  const { data: demo } = useQuery({
    queryKey: ['demo-accounts'],
    // Also says whether "Forgot password?" can work here: a server with no
    // way to send mail must not offer a link that promises an email.
    queryFn: () =>
      api<{ enabled: boolean; password: string; accounts: DemoAccount[]; forgot_password?: boolean }>(
        '/auth/demo-accounts',
      ),
  });

  const askForLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ ok: boolean; message: string }>('/auth/forgot-password', {
        method: 'POST',
        body: { email: email.trim() },
      });
      setForgotSent(res.message);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const backToSignIn = () => {
    setStep('password');
    setForgotSent('');
    setError(null);
  };

  /**
   * Single sign-on: asks whether this address's company signs in through
   * its own identity provider, and goes there if so. The provider sends the
   * browser back to this page with a one-time code after the #, which the
   * effect below trades for a session.
   */
  const companySignIn = async () => {
    setError(null);
    if (!email.trim()) {
      setError(new Error('Type your work email address first.'));
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ sso: boolean; url?: string }>(`/sso/start?email=${encodeURIComponent(email.trim())}`);
      if (res.sso && res.url) {
        window.location.assign(res.url);
        return;
      }
      setError(new Error('Your company does not sign in this way here. Use your password.'));
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };

  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const code = hash.get('sso');
    const problem = hash.get('sso_error');
    const phone = hash.get('sso_phone');
    if (!code && !problem && !phone) return;
    // Out of the address bar and the history at once: the code is good for
    // one use and a minute, and is nobody's business after that.
    window.history.replaceState(null, '', window.location.pathname);
    if (phone) {
      setPhoneCode(phone);
      return;
    }
    if (problem) {
      // Only fixed sentences: the link's text is anybody's to write.
      setError(new Error(Object.hasOwn(SSO_ERRORS, problem) ? SSO_ERRORS[problem] : SSO_ERRORS.failed));
      return;
    }
    setBusy(true);
    login('', '', code!)
      .then((res) => {
        setEnded('');
        setMethods(res.methods);
        setReason(res.reason);
        if (res.next === 'done') navigate(afterSignIn(), { replace: true });
        else setStep(res.next);
      })
      .catch(setError)
      .finally(() => setBusy(false));
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setAppPassword = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ link: string }>('/sso/app-password', { method: 'POST', body: { code: phoneCode } });
      window.location.assign(res.link);
      return;
    } catch (err) {
      setError(err);
      setPhoneCode('');
    }
    setBusy(false);
  };

  const submit = async (e: React.FormEvent, creds?: { email: string; password: string }) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await login(creds?.email ?? email, creds?.password ?? password);
      setEnded('');
      setMethods(res.methods);
      setReason(res.reason);
      if (res.next === 'done') navigate(afterSignIn(), { replace: true });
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
      const res = await verifyMfa(code.trim(), remember);
      if (res.next === 'done') return navigate(afterSignIn(), { replace: true });
      setReason(res.reason);
      setCode('');
      setStep(res.next);
    } catch (err) {
      setError(err);
      setCode('');
      // Half signed in for too long, so no code will do: back to the password.
      if (!hasSession()) setStep('password');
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
      if (!hasSession()) setStep('password');
    } finally {
      setSending(false);
    }
  };

  // One example of each role, so the demo shows the access model at a glance.
  const byRole = ['super_admin', 'reseller_admin', 'customer_admin', 'customer_user']
    .map((role) => demo?.accounts.find((a) => a.role === role))
    .filter(Boolean) as DemoAccount[];

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10 dark:bg-neutral-950">
      <div className="grid w-full max-w-5xl gap-6 lg:grid-cols-[minmax(0,380px)_1fr]">
        <Card className="min-w-0 p-7">
          <MaintenanceBanner from="/notices" className="mb-5 rounded-lg border px-3 py-2" />
          {/* The logo, rather than the letter P a rename left behind. This is
              the one screen where the platform's own name is the right one to
              show: nobody has signed in yet, so there is no reseller whose
              brand should be standing here instead. */}
          <div className="mb-6">
            <h1>
              <SignInBrand />
            </h1>
            <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
              Cloud phone system portal
            </p>
          </div>

          {step === 'required' ? (
            <form onSubmit={submitCode} className="space-y-4">
              <p className="text-sm text-slate-600 dark:text-neutral-300">
                {methods.includes('totp')
                  ? 'Enter the six-digit code from your authenticator app.'
                  : methods.includes('sms')
                    ? 'Press “Text me a code”, then enter the six digits.'
                    : 'Codes cannot be texted from here at the moment. Enter one of your backup codes, or ask an administrator to reset your two-step sign-in.'}{' '}
                {methods.length > 0 && 'If you have lost the phone, one of your backup codes works here instead.'}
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
                      ? 'Sending…'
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
                {busy ? 'Checking…' : 'Continue'}
              </Button>
            </form>
          ) : step === 'enrol' ? (
            <MfaEnrolment
              onDone={() => navigate(afterSignIn(), { replace: true })}
              // The server's own words for why, not this page's guess at
              // them. The sentence that used to be hardcoded here talked
              // about health information, which stopped being the reason
              // when the requirement went platform-wide — and nothing would
              // have caught that, because it renders perfectly either way.
              intro={reason || 'This login needs an authenticator app before you can go any further.'}
            />
          ) : step === 'forgot' ? (
            forgotSent ? (
              <div className="space-y-4">
                <h2 className="text-base font-semibold text-slate-900 dark:text-neutral-50">Check your email</h2>
                <p className="text-sm text-slate-600 dark:text-neutral-300">{forgotSent}</p>
                <Button type="button" className="w-full" onClick={backToSignIn}>
                  Back to sign in
                </Button>
              </div>
            ) : (
              <form onSubmit={askForLink} className="space-y-4">
                <h2 className="text-base font-semibold text-slate-900 dark:text-neutral-50">Forgot your password?</h2>
                <p className="text-sm text-slate-600 dark:text-neutral-300">
                  Enter the email address you sign in with. If it belongs to a login here, we will email
                  it a link to choose a new password. You will still need your two-step sign-in code
                  afterwards, if your login has one.
                </p>
                <Field label="Email">
                  <Input
                    type="email" autoComplete="username" autoFocus required value={email}
                    onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com"
                  />
                </Field>
                <ErrorNote error={error} />
                <Button type="submit" variant="primary" className="w-full" disabled={busy}>
                  {busy ? 'Sending…' : 'Email me a link'}
                </Button>
                <button
                  type="button"
                  onClick={backToSignIn}
                  className="w-full text-center text-sm text-brand-600 hover:underline dark:text-brand-400"
                >
                  Back to sign in
                </button>
              </form>
            )
          ) : phoneCode ? (
            <div className="space-y-4">
              <h2 className="text-base font-semibold text-slate-900 dark:text-neutral-50">Your login is ready</h2>
              <p className="text-sm text-slate-600 dark:text-neutral-300">
                Set a password to use the phone app. This portal is for administrators; the app is where your
                calls are.
              </p>
              <ErrorNote error={error} />
              <Button type="button" variant="primary" className="w-full" disabled={busy} onClick={setAppPassword}>
                {busy ? 'Opening…' : 'Set a password'}
              </Button>
            </div>
          ) : (
          <form onSubmit={submit} className="space-y-4">
            {ended && !error && (
              <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
                {ended}
              </p>
            )}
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
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
            {/* For an account whose administrator set up its own identity
                provider. Asked by the email's domain; a password still works. */}
            <button
              type="button"
              onClick={companySignIn}
              disabled={busy}
              className="w-full text-center text-sm text-brand-600 hover:underline dark:text-brand-400"
            >
              Sign in with your company account
            </button>
            {/* Only where the server can send the email. Offered anywhere
                else, it would promise a link that never comes. */}
            {demo?.forgot_password && (
              <button
                type="button"
                onClick={() => {
                  setStep('forgot');
                  setError(null);
                }}
                className="w-full text-center text-sm text-brand-600 hover:underline dark:text-brand-400"
              >
                Forgot password?
              </button>
            )}
            {signupOpen.data?.enabled && (
              <p className="text-center text-sm">
                <a href="/signup" className="text-brand-600 hover:underline dark:text-brand-400">
                  Open an account
                </a>
              </p>
            )}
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
    </main>
  );
}
