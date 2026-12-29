import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { useTenant } from '../lib/tenant';
import { phone as fmtPhone, dateTime } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadingBlock, PageHeader, PAGE_SIZES, TableFooter, Toggle,
  usePageSize,
} from '../components/ui';

/**
 * Hot desking: shared desk phones anybody on the account can sign in to, so
 * the phone rings and calls as them (server/src/services/hotdesk.js).
 *
 * Each phone keeps its own 911 address and callback number whoever is
 * signed in, and cannot be signed in to without one -- so the address and
 * the number a dispatcher would ring are shown on every phone here.
 */

type Phone = {
  id: number;
  label: string;
  brand: string;
  keys: boolean;
  status: string;
  hotdesk: boolean;
  home: { number: string; name: string } | null;
  ready: boolean;
  reason: string;
  address: string;
  callback: string;
  signed_in: { number: string; name: string; since: string } | null;
};
type Overview = {
  enabled: boolean;
  signout_time: string;
  timezone: string;
  last_signout: string | null;
  codes: { sign_in: string; sign_out: string };
  lockout: { calls: number; minutes: number };
  phones: Phone[];
  locks: { number: string; failures: number; locked_until: string }[];
};

export function HotDesks() {
  const { user } = useAuth();
  const { tenantId } = useTenant();
  const scoped = user?.is_staff && tenantId ? `?tenantId=${tenantId}` : '';
  const q = (p: string) => `/hotdesk${p}${scoped}`;
  const key = ['hotdesk', scoped];
  const { data, isLoading, error } = useQuery({
    queryKey: key,
    queryFn: () => api<Overview>(q('')),
    enabled: !user?.is_staff || Boolean(tenantId),
  });

  return (
    <div>
      <PageHeader
        title="Hot desks"
        subtitle="Shared desk phones that anybody on the account can sign in to with their extension and voicemail PIN"
      />
      {user?.is_staff && !tenantId ? (
        <Card>
          <p className="px-5 py-4 text-sm text-slate-600 dark:text-neutral-300">Choose a customer account first.</p>
        </Card>
      ) : isLoading ? (
        <LoadingBlock label="Loading hot desks" />
      ) : error ? (
        <ErrorNote error={error} />
      ) : data ? (
        <div className="space-y-6">
          <Settings data={data} q={q} keyOf={key} />
          <Phones data={data} q={q} keyOf={key} />
          {data.locks.length > 0 && <Locks data={data} q={q} keyOf={key} />}
        </div>
      ) : null}
    </div>
  );
}

type Props = { data: Overview; q: (p: string) => string; keyOf: unknown[] };

function Settings({ data, q, keyOf }: Props) {
  const [time, setTime] = useState(data.signout_time);
  useEffect(() => {
    setTime(data.signout_time);
  }, [data.signout_time]);
  const save = useAction({
    request: (body: { enabled?: boolean; signout_time?: string }) => put(q('/settings'), body),
    invalidate: [keyOf],
    success: 'Saved',
  });
  return (
    <Card>
      <CardHeader
        title="Hot desking on this account"
        subtitle="Off until you turn it on. Nothing changes for phones that are not hot desks."
        action={<Badge tone={data.enabled ? 'good' : 'neutral'}>{data.enabled ? 'On' : 'Off'}</Badge>}
      />
      <div className="space-y-4 p-5 text-sm text-slate-700 dark:text-neutral-300">
        <Toggle needs="PUT /api/hotdesk/settings"
          checked={data.enabled}
          label={data.enabled ? 'Hot desking is on' : 'Hot desking is off'}
          disabled={save.isPending}
          onChange={(v) => save.mutate({ enabled: v })}
        />
        <div className="space-y-1">
          <p>
            <strong>To sign in</strong>, dial <code className="font-mono">{data.codes.sign_in}</code> on a hot desk phone, then your
            extension and <kbd>#</kbd>, then your voicemail PIN. The phone then rings for you and calls out with your caller ID.
          </p>
          <p>
            <strong>To sign out</strong>, dial <code className="font-mono">{data.codes.sign_out}</code>. Signing in at another hot desk signs you
            out of this one.
          </p>
          <p className="text-slate-500 dark:text-neutral-400">
            After {data.lockout.calls} sign-in calls in a row without the right PIN, that extension cannot sign in to a hot desk for{' '}
            {data.lockout.minutes} minutes.
          </p>
        </div>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ signout_time: time });
          }}
        >
          <Field label={`Sign everybody out at (${data.timezone})`} hint="Leave empty to keep people signed in until they sign out" className="w-64">
            <Input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </Field>
          <Button needs="PUT /api/hotdesk/settings" type="submit" size="sm" disabled={save.isPending}>Save time</Button>
        </form>
        {data.signout_time && data.last_signout && (
          <p className="text-slate-500 dark:text-neutral-400">Last automatic sign-out: {dateTime(data.last_signout)}.</p>
        )}
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}

function Phones({ data, q, keyOf }: Props) {
  const change = useAction({
    request: ({ id, hotdesk }: { id: number; hotdesk: boolean }) => put(q(`/phones/${id}`), { hotdesk }),
    invalidate: [keyOf],
    success: 'Saved',
  });
  const out = useAction({
    request: (id: number) => post(q(`/phones/${id}/sign-out`)),
    invalidate: [keyOf],
    success: 'Signed out',
  });
  // A building's worth of desk phones would otherwise push everything below
  // this card off the screen; a page at a time, as other lists in the portal.
  const [pageSize, setPageSize] = usePageSize('hotdesk.phones');
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(data.phones.length / pageSize));
  // A phone removed elsewhere can leave the page number past the end.
  const at = Math.min(page, pageCount - 1);
  const shown = data.phones.slice(at * pageSize, at * pageSize + pageSize);
  if (!data.phones.length) {
    return (
      <Card>
        <EmptyState title="No desk phones" hint="Add a desk phone under Devices first. Any desk phone can be made a hot desk." />
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader
        title="Desk phones"
        subtitle="Make a phone a hot desk. It keeps its own line, 911 address and callback number whoever is signed in."
      />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {shown.map((p) => (
          <li key={p.id} className="space-y-2 px-5 py-4 text-sm">
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-medium text-slate-900 dark:text-neutral-100">{p.label || `Phone ${p.id}`}</span>
              {p.home && (
                <span className="text-slate-500 dark:text-neutral-400">
                  own line {p.home.number}
                  {p.home.name ? ` (${p.home.name})` : ''}
                </span>
              )}
              {p.brand && <Badge>{p.brand}</Badge>}
              <Toggle needs="PUT /api/hotdesk/phones/:id"
                checked={p.hotdesk}
                label={p.hotdesk ? 'Hot desk' : 'Not a hot desk'}
                disabled={change.isPending}
                onChange={(v) => change.mutate({ id: p.id, hotdesk: v })}
              />
              {p.hotdesk &&
                (p.signed_in ? (
                  <Badge tone="good">Signed in: {p.signed_in.name || p.signed_in.number} ({p.signed_in.number})</Badge>
                ) : p.ready ? (
                  <Badge>Free</Badge>
                ) : (
                  <Badge tone="critical">Cannot be signed in to</Badge>
                ))}
            </div>
            {p.hotdesk && (
              <div className="space-y-1 text-slate-600 dark:text-neutral-400">
                {!p.ready && data.enabled && <p className="text-red-700 dark:text-red-400">{p.reason}</p>}
                <p>
                  911 address: {p.address || 'none registered'}
                  {p.callback ? ` · a dispatcher calls back ${fmtPhone(p.callback)}, which rings this phone` : ''}
                </p>
                {p.signed_in && (
                  <p className="flex flex-wrap items-center gap-2">
                    Since {dateTime(p.signed_in.since)}
                    <Button needs="POST /api/hotdesk/phones/:id/sign-out" size="sm" variant="secondary" disabled={out.isPending} onClick={() => out.mutate(p.id)}>
                      Sign out
                    </Button>
                  </p>
                )}
                <p>
                  {p.keys
                    ? 'This phone can have “Hot desk: sign in” and “sign out” keys: add them under Devices, Keys.'
                    : `This phone signs in with the codes ${data.codes.sign_in} and ${data.codes.sign_out}; its template has no programmable keys for them.`}
                </p>
              </div>
            )}
          </li>
        ))}
      </ul>
      {/* A handful of phones fits without any controls. */}
      {data.phones.length > PAGE_SIZES[0] && (
        <TableFooter
          page={at}
          pageSize={pageSize}
          total={data.phones.length}
          setPage={setPage}
          setPageSize={(n) => {
            setPageSize(n);
            setPage(0);
          }}
        />
      )}
      <div className="px-5 pb-4">
        <ErrorNote error={change.error || out.error} />
      </div>
    </Card>
  );
}

function Locks({ data, q, keyOf }: Props) {
  const lift = useAction({
    request: (number: string) => del(q(`/locks/${encodeURIComponent(number)}`)),
    invalidate: [keyOf],
    success: 'Unlocked',
  });
  return (
    <Card>
      <CardHeader title="Locked extensions" subtitle="Too many sign-in calls without the right voicemail PIN" />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {data.locks.map((l) => (
          <li key={l.number} className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm">
            <span className="font-medium text-slate-900 dark:text-neutral-100">Extension {l.number}</span>
            <span className="text-slate-500 dark:text-neutral-400">until {dateTime(l.locked_until)}</span>
            <Button needs="DELETE /api/hotdesk/locks/:number" size="sm" variant="secondary" disabled={lift.isPending} onClick={() => lift.mutate(l.number)}>
              Unlock now
            </Button>
          </li>
        ))}
      </ul>
      <div className="px-5 pb-4">
        <ErrorNote error={lift.error} />
      </div>
    </Card>
  );
}
