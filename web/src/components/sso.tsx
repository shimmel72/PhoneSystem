import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { del, put, useAction } from '../lib/hooks';
import { Button, Card, CardHeader, ErrorNote, Field, Input, Select, Toggle } from './ui';

/**
 * Single sign-on for this account, set up by its administrator.
 *
 * People whose work email is in one of the listed domains get "Sign in with
 * your company account" on the sign-in page, which goes to the company's own
 * identity provider and comes back signed in -- matched by email to the
 * login they already have here. Passwords keep working beside it.
 */

type Config = {
  provider?: string;
  issuer?: string;
  directory?: string;
  client_id?: string;
  has_secret?: boolean;
  domains?: string;
  enabled: boolean;
  skip_mfa?: boolean;
  redirect_uri: string;
  base_url_set?: boolean;
};

export function SsoCard({ params }: { params: Record<string, any> }) {
  const { data, error } = useQuery({
    queryKey: ['sso-config', params],
    queryFn: () => api<Config>(`/sso/config${qs(params)}`),
  });
  const [form, setForm] = useState<any>(null);
  useEffect(() => {
    if (data && !form) setForm({ provider: data.provider ?? 'microsoft', issuer: data.issuer ?? '', directory: data.directory ?? '', client_id: data.client_id ?? '', client_secret: '', domains: data.domains ?? '', enabled: data.enabled, skip_mfa: Boolean(data.skip_mfa) });
  }, [data, form]);
  const save = useAction({
    request: () => put(`/sso/config${qs(params)}`, { ...form, client_secret: form.client_secret || undefined }),
    invalidate: [['sso-config', params]],
    success: (d: any) => (d.enabled ? 'Single sign-on is on' : 'Saved; single sign-on is off'),
    onDone: () => setForm((f: any) => ({ ...f, client_secret: '' })),
  });
  const remove = useAction({
    request: () => del(`/sso/config${qs(params)}`),
    invalidate: [['sso-config', params]],
    success: 'Single sign-on removed',
    onDone: () => setForm(null),
  });
  if (error) return null;
  if (!data || !form) return null;
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Single sign-on"
        subtitle="Let people sign in with their Microsoft or Google work account. Passwords keep working beside it."
      />
      <div className="space-y-4 p-5">
        {!data.base_url_set && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            This server has no public address set (PUBLIC_BASE_URL), so single sign-on cannot be turned on. Ask your provider.
          </p>
        )}
        <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          In your identity provider, register an application (a web app) with this redirect address:{' '}
          <code className="rounded bg-slate-100 px-1 dark:bg-neutral-800">{data.redirect_uri}</code>, then copy its client ID and a
          client secret here. People are matched by email to the logins they already have on this account; nobody is created.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Provider">
            <Select value={form.provider} onChange={(e) => set({ provider: e.target.value })}>
              <option value="microsoft">Microsoft Entra ID (Microsoft 365)</option>
              <option value="google">Google Workspace</option>
              <option value="oidc">Another OpenID Connect provider</option>
            </Select>
          </Field>
          {form.provider === 'microsoft' && (
            <Field label="Directory (tenant) ID" hint="On the app's Overview page in Entra ID">
              <Input value={form.directory} onChange={(e) => set({ directory: e.target.value })} />
            </Field>
          )}
          {form.provider === 'oidc' && (
            <Field label="Issuer URL" hint="Starts https://, as the provider documents it">
              <Input value={form.issuer} onChange={(e) => set({ issuer: e.target.value })} />
            </Field>
          )}
          <Field label="Client (application) ID">
            <Input value={form.client_id} onChange={(e) => set({ client_id: e.target.value })} />
          </Field>
          <Field label="Client secret" hint={data.has_secret ? 'Saved. Type a new one only to replace it.' : 'Stored encrypted; never shown again.'}>
            <Input type="password" autoComplete="off" value={form.client_secret} onChange={(e) => set({ client_secret: e.target.value })} />
          </Field>
          <Field label="Email domains" hint="Whose sign-ins it handles, e.g. yourcompany.com">
            <Input value={form.domains} onChange={(e) => set({ domains: e.target.value })} />
          </Field>
        </div>
        <Toggle checked={form.enabled} onChange={(v) => set({ enabled: v })} label="Offer single sign-on" />
        <Toggle
          checked={form.skip_mfa}
          onChange={(v) => set({ skip_mfa: v })}
          label="Accept the identity provider's own second step instead of this portal's code (only if your provider requires one)"
        />
        <ErrorNote error={save.error || remove.error} />
        <div className="flex gap-2">
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
          {data.client_id && (
            <Button variant="ghost" onClick={() => remove.mutate(undefined)}>
              Remove
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
