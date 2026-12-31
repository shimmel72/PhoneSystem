import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { del, fieldErrors, post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select, Toggle } from './ui';

/**
 * Single sign-on for this account, set up by its administrator.
 *
 * People whose work email is in one of the listed domains get "Sign in with
 * your company account" on the sign-in page, which goes to the company's own
 * identity provider and comes back signed in -- matched by email to the
 * login they already have here. Passwords keep working beside it.
 *
 * Two kinds: OpenID Connect (Microsoft, Google, others), with a client ID and
 * secret; and SAML, where the provider is given this account's addresses and
 * gives back its metadata, or its Entity ID, sign-in address and certificate.
 */

type Certificate = { fingerprint: string; subject: string; not_after: string | null; from: string; gone_at: string | null };

type Config = {
  provider?: string;
  issuer?: string;
  directory?: string;
  client_id?: string;
  has_secret?: boolean;
  domains?: string;
  enabled: boolean;
  skip_mfa?: boolean;
  create_people?: boolean;
  create_limit?: number;
  redirect_uri: string;
  base_url_set?: boolean;
  saml_available?: boolean;
  saml?: { entity_id: string; acs_url: string; metadata_url: string } | null;
  idp_entity_id?: string;
  idp_sso_url?: string;
  idp_metadata_url?: string;
  idp_metadata_at?: string | null;
  email_attribute?: string;
  certificates?: Certificate[];
  last_test?: { at: string; ok: boolean; email?: string; problem?: string } | null;
  metadata_note?: { entity_id: string; sso_url: string; at: string } | null;
};

const area =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs shadow-sm focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100';

const formOf = (data: Config) => ({
  provider: data.provider ?? 'microsoft',
  issuer: data.issuer ?? '',
  directory: data.directory ?? '',
  client_id: data.client_id ?? '',
  client_secret: '',
  domains: data.domains ?? '',
  enabled: data.enabled,
  skip_mfa: Boolean(data.skip_mfa),
  idp_metadata_url: data.idp_metadata_url ?? '',
  idp_entity_id: data.idp_entity_id ?? '',
  idp_sso_url: data.idp_sso_url ?? '',
  idp_cert: '',
  idp_metadata: '',
  idp_metadata_name: '',
  email_attribute: data.email_attribute ?? '',
  remove_certs: [] as string[],
  create_people: Boolean(data.create_people),
  create_limit: String(data.create_limit ?? 25),
});

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const daysLeft = (iso: string | null) => (iso ? Math.floor((Date.parse(iso) - Date.now()) / 86_400_000) : null);

/** A value to copy into the identity provider, on its own line so a long address wraps rather than runs off a phone. */
function Copyable({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs font-medium text-slate-700 dark:text-neutral-300">{label}</div>
      <code className="mt-0.5 block rounded bg-slate-100 px-2 py-1 text-xs break-all text-slate-800 select-all dark:bg-neutral-800 dark:text-neutral-200">{value}</code>
    </div>
  );
}

export function SsoCard({ params }: { params: Record<string, any> }) {
  // While a test sign-in is open in another tab, its result is looked for here.
  const [testing, setTesting] = useState(0);
  const { data, error } = useQuery({
    queryKey: ['sso-config', params],
    queryFn: () => api<Config>(`/sso/config${qs(params)}`),
    refetchInterval: testing && Date.now() - testing < 5 * 60_000 ? 3000 : false,
  });
  const [form, setForm] = useState<any>(null);
  useEffect(() => {
    if (data && !form) setForm(formOf(data));
  }, [data, form]);
  // A result from before this test does not end the wait for this one. Told
  // apart by the time the server wrote on it, never by this browser's clock.
  const [previous, setPrevious] = useState<string | null>(null);
  const fresh = Boolean(testing && data?.last_test && data.last_test.at !== previous);
  useEffect(() => {
    if (fresh) setTesting(0);
  }, [fresh]);
  // Sent as it is shown; a limit that is not a number is the server's to refuse.
  const people = () => ({ create_people: form.create_people, create_limit: Number(form.create_limit) });
  const body = (extra: Record<string, unknown> = {}) =>
    form.provider === 'saml'
      ? {
          provider: 'saml',
          domains: form.domains,
          enabled: form.enabled,
          idp_metadata_url: form.idp_metadata_url,
          idp_entity_id: form.idp_entity_id,
          idp_sso_url: form.idp_sso_url,
          idp_cert: form.idp_cert || undefined,
          idp_metadata: form.idp_metadata || undefined,
          remove_certs: form.remove_certs.length ? form.remove_certs : undefined,
          email_attribute: form.email_attribute,
          ...people(),
          ...extra,
        }
      : {
          provider: form.provider,
          issuer: form.issuer,
          directory: form.directory,
          client_id: form.client_id,
          client_secret: form.client_secret || undefined,
          domains: form.domains,
          enabled: form.enabled,
          skip_mfa: form.skip_mfa,
          ...people(),
        };
  const save = useAction({
    request: (extra?: Record<string, unknown>) => put(`/sso/config${qs(params)}`, body(extra)),
    invalidate: [['sso-config', params]],
    success: (d: any) => (d.enabled ? 'Single sign-on is on' : 'Saved; single sign-on is off'),
    // What the server kept, including what it read from the provider's metadata.
    onDone: (d: any) => setForm(formOf(d)),
  });
  const remove = useAction({
    request: () => del(`/sso/config${qs(params)}`),
    invalidate: [['sso-config', params]],
    success: 'Single sign-on removed',
    onDone: () => setForm(null),
  });
  const test = useAction({
    request: async (tab: Window | null) => {
      try {
        const r = await post(`/sso/config/test${qs(params)}`);
        if (tab) tab.location.href = r.url;
        else window.location.assign(r.url);
        setTesting(Date.now());
        return r;
      } catch (err) {
        tab?.close();
        throw err;
      }
    },
    invalidate: [['sso-config', params]],
  });
  if (error) return null;
  if (!data || !form) return null;
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  const saml = form.provider === 'saml';
  const wrong = fieldErrors(save.error);
  const replacing = data.provider && data.provider !== form.provider && (data.client_id || data.saml);
  const readFile = (file: File | undefined) => {
    if (!file) return;
    file.text().then((text) => set({ idp_metadata: text, idp_metadata_name: file.name }));
  };
  const startTest = () => {
    // Opened before the request, so that the browser counts it as the click's;
    // and cut from this page, so the provider's page cannot reach back into it.
    setPrevious(data.last_test?.at ?? '');
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    test.mutate(tab);
  };

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Single sign-on"
        subtitle="Let people sign in with their work account: Microsoft, Google, or any SAML or OpenID Connect provider. Passwords keep working beside it."
      />
      <div className="space-y-4 p-5">
        {!data.base_url_set && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            This server has no public address set (PUBLIC_BASE_URL), so single sign-on cannot be turned on. Ask your provider.
          </p>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Provider">
            <Select value={form.provider} onChange={(e) => set({ provider: e.target.value })}>
              <option value="microsoft">Microsoft Entra ID (Microsoft 365)</option>
              <option value="google">Google Workspace</option>
              <option value="oidc">Another OpenID Connect provider</option>
              {(data.saml_available || data.provider === 'saml') && <option value="saml">SAML 2.0 (Entra ID, Okta, Google and others)</option>}
            </Select>
          </Field>
          <Field label="Email domains" hint="Whose sign-ins it handles, e.g. yourcompany.com" error={wrong.domains}>
            <Input value={form.domains} onChange={(e) => set({ domains: e.target.value })} />
          </Field>
        </div>
        {replacing && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Saving replaces the {data.provider === 'saml' ? 'SAML' : 'OpenID Connect'} set-up this account has now.
          </p>
        )}

        {!saml && (
          <>
            <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              In your identity provider, register an application (a web app) with this redirect address:{' '}
              <code className="rounded bg-slate-100 px-1 break-all dark:bg-neutral-800">{data.redirect_uri}</code>, then copy its client ID and a
              client secret here. People are matched by email to the logins they already have on this account;{' '}
              {form.create_people ? 'anybody else your provider vouches for gets one at their first sign-in, as set below.' : 'nobody is created unless you tick “Create a login” below.'}
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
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
            </div>
          </>
        )}

        {saml && (
          <>
            <div className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
              <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                In your identity provider, add a SAML application with these two values. Sign-in starts on this portal’s sign-in page;
                starting it from your provider’s own app list is not offered.
              </p>
              {data.saml && data.provider === 'saml' ? (
                <div className="grid gap-2">
                  <Copyable label="Reply URL / Single sign-on URL (ACS)" value={data.saml.acs_url} />
                  <Copyable label="Identifier / Entity ID / Audience URI" value={data.saml.entity_id} />
                  <Copyable label="This portal’s metadata, for providers that read it" value={data.saml.metadata_url} />
                </div>
              ) : (
                <p className="text-sm text-slate-700 dark:text-neutral-300">Type your email domains above and press Save: the addresses to give your provider appear here.</p>
              )}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Provider’s metadata address"
                hint="Best: the certificate is then renewed by itself. In Entra ID, “App Federation Metadata Url”."
                error={wrong.idp_metadata_url}
                className="sm:col-span-2"
              >
                <Input inputMode="url" placeholder="https://" value={form.idp_metadata_url} onChange={(e) => set({ idp_metadata_url: e.target.value })} />
              </Field>
              <Field label="Or the metadata file" hint={form.idp_metadata_name ? `${form.idp_metadata_name}: read when you save` : 'An .xml file from your provider'} error={wrong.idp_metadata}>
                <input
                  type="file"
                  accept=".xml,application/xml,text/xml,application/samlmetadata+xml"
                  className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm dark:text-neutral-300 dark:file:bg-neutral-800 dark:file:text-neutral-200"
                  onChange={(e) => readFile(e.target.files?.[0])}
                />
              </Field>
              <Field label="Email attribute (optional)" hint="Only if the address is not the NameID or the usual email claim" error={wrong.email_attribute}>
                <Input value={form.email_attribute} onChange={(e) => set({ email_attribute: e.target.value })} />
              </Field>
              <Field label="Entity ID (issuer)" hint="Filled in from the metadata, or typed" error={wrong.idp_entity_id}>
                <Input value={form.idp_entity_id} onChange={(e) => set({ idp_entity_id: e.target.value })} />
              </Field>
              <Field label="Sign-in address (SSO URL)" hint="For the HTTP-Redirect binding" error={wrong.idp_sso_url}>
                <Input inputMode="url" value={form.idp_sso_url} onChange={(e) => set({ idp_sso_url: e.target.value })} />
              </Field>
            </div>
            {data.metadata_note && (
              <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                Your provider’s metadata now gives{' '}
                {data.metadata_note.entity_id !== data.idp_entity_id && <>the Entity ID <code className="break-all">{data.metadata_note.entity_id}</code> </>}
                {data.metadata_note.sso_url !== data.idp_sso_url && <>the sign-in address <code className="break-all">{data.metadata_note.sso_url}</code> </>}
                instead. It was not taken. If your provider changed it, press Fetch metadata.
              </p>
            )}
            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-700 dark:text-neutral-300">Certificates it signs with</div>
              {(data.certificates ?? []).length === 0 && <p className="text-sm text-slate-500 dark:text-neutral-400">None yet.</p>}
              <ul className="space-y-2">
                {(data.certificates ?? []).map((c) => {
                  const left = daysLeft(c.not_after);
                  const removing = form.remove_certs.includes(c.fingerprint);
                  return (
                    <li key={c.fingerprint} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-slate-200 p-2 text-sm dark:border-neutral-800">
                      <div className="min-w-0">
                        <div className="font-medium text-slate-800 dark:text-neutral-200">{c.subject || 'Certificate'}</div>
                        <div className="font-mono text-xs break-all text-slate-500 dark:text-neutral-400">SHA-256 {c.fingerprint}</div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {left !== null && (
                            <Badge tone={left < 0 ? 'critical' : left <= 30 ? 'warning' : 'neutral'}>
                              {left < 0 ? `Expired ${day(c.not_after)}` : `Expires ${day(c.not_after)}`}
                            </Badge>
                          )}
                          {c.from === 'metadata' && <Badge tone="info">From metadata</Badge>}
                          {c.gone_at && <Badge tone="warning">No longer in the metadata</Badge>}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => set({ remove_certs: removing ? form.remove_certs.filter((f: string) => f !== c.fingerprint) : [...form.remove_certs, c.fingerprint] })}
                      >
                        {removing ? 'Keep' : 'Remove on save'}
                      </Button>
                    </li>
                  );
                })}
              </ul>
              <Field label="Add a certificate" hint="Paste the whole block. It is added beside the others, so sign-in goes on while your provider changes over." error={wrong.idp_cert}>
                <textarea rows={3} className={area} placeholder="-----BEGIN CERTIFICATE-----" value={form.idp_cert} onChange={(e) => set({ idp_cert: e.target.value })} />
              </Field>
            </div>
            {data.last_test && !testing && (
              <p className={`rounded-lg p-3 text-sm ${data.last_test.ok ? 'bg-green-50 text-green-800 dark:bg-green-950 dark:text-green-300' : 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300'}`}>
                {data.last_test.ok ? (
                  <>Test sign-in worked: your provider sent <strong className="break-words">{data.last_test.email}</strong>. Nobody was signed in.</>
                ) : (
                  <>Test sign-in did not work: {data.last_test.problem}</>
                )}
              </p>
            )}
            {testing > 0 && <p className="text-sm text-slate-500 dark:text-neutral-400">Waiting for the test sign-in in the other tab…</p>}
          </>
        )}

        <Toggle checked={form.enabled} onChange={(v) => set({ enabled: v })} label="Offer single sign-on" />
        {!saml && (
          <Toggle
            checked={form.skip_mfa}
            onChange={(v) => set({ skip_mfa: v })}
            label="Accept the identity provider's own second step instead of this portal's code (only if your provider requires one)"
          />
        )}
        {saml && <p className="text-xs text-slate-500 dark:text-neutral-400">People who have an authenticator here are still asked for its code after a SAML sign-in.</p>}
        <div className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <Toggle
            checked={form.create_people}
            onChange={(v) => set({ create_people: v })}
            label="Create a login for anybody your provider vouches for"
          />
          <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Somebody with an address in your domains and no login here gets one at their first sign-in: an ordinary
            person, never an administrator, with no line, no number and nothing on the bill until you give them one.
            Not for an address used anywhere else, or one your staff directory removed. You get a list each day.
          </p>
          {form.create_people && (
            <Field label="At most this many a day" error={wrong.create_limit} className="max-w-48">
              <Input type="number" min={1} max={500} inputMode="numeric" value={form.create_limit} onChange={(e) => set({ create_limit: e.target.value })} />
            </Field>
          )}
        </div>
        <ErrorNote error={save.error || remove.error || test.error} />
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
          {saml && data.provider === 'saml' && form.idp_metadata_url && (
            <Button disabled={save.isPending} onClick={() => save.mutate({ refresh_metadata: true })}>
              Fetch metadata
            </Button>
          )}
          {saml && data.provider === 'saml' && data.saml && (data.certificates ?? []).length > 0 && data.idp_sso_url && (
            <Button disabled={test.isPending} onClick={startTest}>
              Test sign-in
            </Button>
          )}
          {(data.client_id || data.provider === 'saml') && (
            <Button variant="ghost" onClick={() => remove.mutate(undefined)}>
              Remove
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
