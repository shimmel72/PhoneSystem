import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, phoneBusy, saidWhyEnded } from '../lib/api';
import { useAuth, type User } from '../lib/auth';
import { SignInBrand, type OwnBrand } from '../components/Brand';
import { Button, Card, ErrorNote, Field, Input, LoadingBlock } from '../components/ui';
import { setPageTitle } from '../lib/title';

type Check = {
  valid: boolean;
  name?: string;
  email?: string;
  reason?: string;
  expired?: boolean;
  used?: boolean;
  /** A "forgot password" link rather than a welcome one. */
  reset?: boolean;
  /** Whose account it is. Only with a good link. */
  brand?: OwnBrand;
};

/**
 * What setting the password answered. A welcome link signs the person in on
 * the spot where a password is all a sign-in takes. A "forgot password" link
 * does not, nor does any link where there is a second step (`signin`): they
 * sign in with the new password, and set up or give their code there.
 */
type SetResult = {
  token: string | null;
  user?: User;
  portal: boolean;
  /** A phone account that may use its own web page as well as the apps. */
  personal_portal?: boolean;
  signin?: boolean;
  email?: string;
};

/**
 * Where a welcome link lands.
 *
 * Public, because the whole point is that the person has no password yet and
 * so cannot sign in to get one. What stands in for a session is the token in
 * the URL: an HMAC bound to the account and to its current password state, so
 * it can only be used once and only to set a password.
 *
 * The link is checked before the form is drawn rather than after the password
 * is typed twice. A dead link is the common case here -- somebody clicks the
 * welcome email a month later, or clicks it again after using it -- and
 * finding out at submit is how a person concludes they typed something wrong.
 */
export function SetPassword() {
  useEffect(() => setPageTitle('Set your password'), []);
  // Why an older session here ended is of no concern to somebody who has just
  // chosen a password, and would be the first thing the sign-in page says.
  useEffect(saidWhyEnded, []);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { adopt } = useAuth();
  const token = params.get('token') ?? '';

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const { data: check, isLoading } = useQuery({
    queryKey: ['set-password', token],
    queryFn: () => api<Check>(`/auth/set-password/${encodeURIComponent(token)}`),
    enabled: !!token,
    retry: false,
  });

  // Checked here as well as on the server, so somebody is told before a round
  // trip rather than after it.
  const tooShort = password.length > 0 && password.length < 12;
  const mismatch = confirm.length > 0 && confirm !== password;
  const ready = password.length >= 12 && confirm === password;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    // It may sign another person in here, whose phone takes the place of this one.
    if (phoneBusy('911')) return setError(new Error('There is a 911 call on this page. Set the password when it is over.'));
    setBusy(true);
    setError(null);
    try {
      const res = await api<SetResult>('/auth/set-password', {
        method: 'POST',
        body: { token, password },
      });
      if (res.signin || !res.token || !res.user) {
        // A link proves only that somebody can read the mailbox, so it is not
        // a sign-in: the person signs in as usual, code and all.
        setReset({ email: res.email ?? check?.email ?? '', portal: res.portal || !!res.personal_portal, apps: !!res.personal_portal });
      } else if (res.portal) {
        // Signed in on the spot. Having just proved they hold the address the
        // link was sent to and chosen a password, sending them to a sign-in
        // form to type it again is a step that only ever loses people.
        adopt(res.token, res.user);
        navigate('/', { replace: true });
      } else {
        // A phone account cannot use the portal, and a token it can do nothing
        // with is worse than none: it would land them on a screen that refuses
        // them with no explanation.
        setDone({ email: res.user.email, web: !!res.personal_portal });
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const [done, setDone] = useState<{ email: string; web: boolean } | null>(null);
  const [reset, setReset] = useState<{ email: string; portal: boolean; apps: boolean } | null>(null);

  return (
    <Shell brand={check?.brand}>
      {!token ? (
        <Note
          title="That link is incomplete"
          body="It has no token on it. Copy the whole address out of the email — some mail clients break long links across lines."
        />
      ) : isLoading ? (
        <LoadingBlock label="Checking your link" />
      ) : reset ? (
        reset.portal ? (
          <Note
            title={check?.reset ? 'Password changed' : 'Password set'}
            body={
              (check?.reset
                ? `Sign in as ${reset.email} with your new password. If your login has two-step sign-in, you will be asked for your code as usual.`
                : `Now sign in as ${reset.email} with the password you just chose. You are then asked for your two-step code, or shown how to set it up.`) +
              (reset.apps ? ' Your phone apps ask for the new password too.' : '')
            }
            signIn
          />
        ) : (
          <Note
            title={check?.reset ? 'Password changed' : 'Password set'}
            body={`Open the mobile or desktop app and sign in as ${reset.email} with your new password.`}
          />
        )
      ) : done ? (
        <Note
          title="Password set"
          body={
            done.web
              ? `Open the desktop or mobile app and sign in as ${done.email}, or sign in here to see your voicemail and calls and change your settings.`
              : `Open the desktop app and sign in as ${done.email}. This is a phone account, so it does not use the portal.`
          }
          signIn={done.web}
        />
      ) : !check?.valid ? (
        <Note
          title={check?.expired ? 'That link has expired' : check?.used ? 'That link has been used' : 'That link is no good'}
          body={
            check?.reason ??
            (check?.reset ? 'Ask for another from the sign-in page.' : 'Ask your administrator to send another.')
          }
          // Only where signing in is actually the next step. Telling somebody
          // whose link merely expired to go and sign in sends them to a form
          // they have no password for.
          signIn={!!check?.used}
        />
      ) : (
        <>
          <h1 className="text-lg font-semibold text-slate-900 dark:text-neutral-50">
            {check.reset
              ? 'Choose a new password'
              : check.name
                ? `Welcome, ${check.name.split(' ')[0]}`
                : 'Set your password'}
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-neutral-400">
            Choose a password for <span className="font-medium text-slate-700 dark:text-neutral-200">{check.email}</span>.
          </p>

          <form onSubmit={submit} className="mt-6 space-y-4">
            <ErrorNote error={error} />
            <Field label="New password" hint="Three or four unrelated words do well." error={tooShort ? 'Use at least 12 characters' : undefined}>
              <Input
                type="password"
                autoComplete="new-password"
                autoFocus
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            <Field label="Again, to be sure" error={mismatch ? 'The two do not match' : undefined}>
              <Input
                type="password"
                autoComplete="new-password"
                required
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </Field>
            <Button type="submit" variant="primary" className="w-full" disabled={busy || !ready}>
              {busy ? 'Setting…' : check.reset ? 'Change password' : 'Set password'}
            </Button>
          </form>

          <p className="mt-4 text-xs text-slate-400 dark:text-neutral-500">
            {check.reset
              ? 'This link works once. Changing your password signs you out everywhere else; you then sign in with the new one.'
              : 'This link works once. After you set a password it stops working, and so does any temporary password you were given.'}
          </p>
        </>
      )}
    </Shell>
  );
}

/** The same card the sign-in page uses, so this does not look like a different product. */
function Shell({ children, brand }: { children: React.ReactNode; brand?: OwnBrand }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10 dark:bg-neutral-950">
      <Card className="w-full max-w-md p-7">
        <div className="mb-6">
          <h1><SignInBrand own={brand} /></h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">Cloud phone system portal</p>
        </div>
        {children}
      </Card>
    </main>
  );
}

function Note({ title, body, signIn = false }: { title: string; body: string; signIn?: boolean }) {
  return (
    <div>
      <h2 className="text-lg font-semibold text-slate-900 dark:text-neutral-50">{title}</h2>
      <p className="mt-2 text-sm text-slate-600 dark:text-neutral-300">{body}</p>
      {signIn && (
        <a
          className="mt-5 inline-block text-sm font-medium text-brand-600 hover:underline dark:text-brand-400"
          href="/login"
        >
          Go to sign in
        </a>
      )}
    </div>
  );
}
