import { useState } from 'react';
import { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { fieldErrors } from '../lib/hooks';
import { Button, Card, ErrorNote, Field, Input } from '../components/ui';
import { setPageTitle } from '../lib/title';
import { SignInBrand } from '../components/Brand';

/**
 * A business opening an account for itself, when the operator has opened
 * sign-up. The account it makes can be set up straight away; calls to
 * outside numbers open once platform staff have checked the business.
 */
export function Signup() {
  useEffect(() => setPageTitle('Open an account'), []);
  const open = useQuery({
    queryKey: ['signup-open'],
    queryFn: () => api<{ enabled: boolean }>('/signup'),
  });
  const [form, setForm] = useState({ company: '', name: '', email: '', phone: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState('');
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const errs = fieldErrors(error);

  // The link from the confirmation email lands here with ?confirm=.
  const [search] = useSearchParams();
  const confirm = search.get('confirm');
  useEffect(() => {
    if (!confirm) return;
    api<{ message: string }>('/signup/confirm', { method: 'POST', body: { token: confirm } })
      .then((r) => setDone(r.message))
      .catch(setError);
  }, [confirm]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ message: string }>('/signup', { method: 'POST', body: form });
      setDone(res.message);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10 dark:bg-neutral-950">
      <Card className="w-full max-w-md p-7">
        <div className="mb-6">
          <h1><SignInBrand /></h1>
          <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">Open an account</p>
        </div>
        {confirm && !done ? (
          <ErrorNote error={error} />
        ) : open.data && !open.data.enabled && !done ? (
          <p className="text-sm text-slate-600 dark:text-neutral-300">
            Accounts are not opened online here. Contact us to open one.
          </p>
        ) : done ? (
          <div className="space-y-4">
            <p className="text-sm text-slate-700 dark:text-neutral-200">{done}</p>
            <Link to="/login" className="text-sm font-medium text-brand-600 hover:underline dark:text-brand-400">
              Go to sign in
            </Link>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <ErrorNote error={error} />
            <Field label="Business name" error={errs.company}>
              <Input value={form.company} onChange={(e) => set({ company: e.target.value })} autoComplete="organization" />
            </Field>
            <Field label="Your name" error={errs.name}>
              <Input value={form.name} onChange={(e) => set({ name: e.target.value })} autoComplete="name" />
            </Field>
            <Field label="Email" error={errs.email}>
              <Input type="email" value={form.email} onChange={(e) => set({ email: e.target.value })} autoComplete="email" />
            </Field>
            <Field label="Phone" error={errs.phone}>
              <Input value={form.phone} onChange={(e) => set({ phone: e.target.value })} autoComplete="tel" />
            </Field>
            <Field label="Password" hint="At least 12 characters, and not a common one. Three or four unrelated words do well." error={errs.password}>
              <Input
                type="password"
                value={form.password}
                onChange={(e) => set({ password: e.target.value })}
                autoComplete="new-password"
              />
            </Field>
            <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              You can set up your account straight away. Calls to outside numbers open once we have checked your
              business details.
            </p>
            <Button type="submit" variant="primary" className="w-full" disabled={busy}>
              {busy ? 'Opening…' : 'Open my account'}
            </Button>
            <p className="text-center text-sm">
              <Link to="/login" className="text-brand-600 hover:underline dark:text-brand-400">
                I already have an account
              </Link>
            </p>
          </form>
        )}
      </Card>
    </main>
  );
}
