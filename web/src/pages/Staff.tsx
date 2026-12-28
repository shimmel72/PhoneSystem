import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { fieldError } from '../lib/errors';
import { useAuth } from '../lib/auth';
import { del, patch, post, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import { ResetTwoStep } from '../components/two-step';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock,
  Modal, PageHeader, PasswordField, Select, StatusDot, statusTone, useToast,
} from '../components/ui';

type StaffMember = {
  id: number;
  email: string;
  name: string;
  role: 'super_admin' | 'reseller_admin' | 'reseller_tech';
  reseller_id: number | null;
  reseller_name: string | null;
  can_price: number;
  status: string;
  last_login_at: string | null;
  welcome_status?: string;
  welcome_error?: string;
  two_step?: 0 | 1;
  created_at: string;
};

const ROLES: Record<string, string> = {
  super_admin: 'Platform admin',
  reseller_admin: 'Reseller admin',
  reseller_tech: 'Reseller technician',
};

/** The states worth offering a resend for: nothing reached anybody, and could. */
const NEEDS_WELCOME = new Set(['skipped', 'failed']);

/**
 * Staff logins: the people who run the platform and the resellers on it.
 *
 * These have had a complete API since the staff table was split out of users
 * -- list, create, edit, disable, reset a password, resend a welcome -- and
 * no screen anywhere. Which was survivable right up until disabling a login
 * came to mean something: a reseller admin switched off could only be switched
 * back on with a hand-written request, and the person most likely to need that
 * done is the one who can no longer sign in to ask.
 *
 * Separate from Users on purpose, and not a tab on it. `users` and `staff` are
 * two tables with two id spaces and two sign-in paths; one screen over both
 * would be one screen that has to keep saying which kind of thing each row is,
 * and every action on it would branch. Users is a company's people. This is
 * the operator's.
 */
export function Staff() {
  const { user, isSuper } = useAuth();
  const [editing, setEditing] = useState<StaffMember | null>(null);
  const [creating, setCreating] = useState(false);
  const [resetting, setResetting] = useState<StaffMember | null>(null);
  const [lostPhone, setLostPhone] = useState<StaffMember | null>(null);

  const { data: staff = [], isLoading } = useQuery({
    queryKey: ['staff'],
    queryFn: () => api<StaffMember[]>('/staff'),
  });

  const remove = useAction({
    request: (s: StaffMember) => del(`/staff/${s.id}`),
    invalidate: [['staff']],
    success: 'Login removed',
  });

  // A technician may see who is who -- they work alongside these people --
  // but making and changing logins is an administrator's job. The buttons are
  // not offered rather than offered and refused.
  const mayManage = user?.role === 'super_admin' || user?.role === 'reseller_admin';
  const disabled = staff.filter((s) => s.status !== 'active').length;

  const columns: Column<StaffMember>[] = [
    {
      key: 'who',
      header: 'Person',
      render: (s) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {s.name}
            {s.id === user?.id && <span className="ml-2 text-xs text-slate-400">you</span>}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{s.email}</p>
        </div>
      ),
    },
    {
      key: 'role',
      header: 'Access',
      render: (s) => (
        <div>
          <Badge tone="neutral">{ROLES[s.role] ?? s.role}</Badge>
          {s.role === 'reseller_tech' && s.can_price ? (
            <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">may quote and see margin</p>
          ) : null}
        </div>
      ),
    },
    ...(isSuper
      ? [
          {
            key: 'for',
            header: 'Works for',
            render: (s: StaffMember) => (
              <span className="text-xs">{s.reseller_name ?? 'The platform'}</span>
            ),
          } as Column<StaffMember>,
        ]
      : []),
    {
      key: 'status',
      header: 'Status',
      render: (s) => (
        <Badge tone={statusTone(s.status)}>
          <StatusDot tone={statusTone(s.status)} />
          {s.status}
        </Badge>
      ),
    },
    {
      key: 'seen',
      header: 'Last sign-in',
      render: (s) => (
        <div>
          <p className="text-xs">{relative(s.last_login_at)}</p>
          {!s.last_login_at && s.welcome_status && s.welcome_status !== 'sent' && (
            <p className="text-xs text-amber-600 dark:text-amber-400" title={s.welcome_error || undefined}>
              {s.welcome_status === 'skipped'
                ? 'never emailed — no mail server'
                : s.welcome_status === 'filed'
                  ? 'welcome written to the outbox'
                  : 'welcome email failed'}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (s) =>
        mayManage && (
          <div className="flex justify-end gap-1.5">
            {/* One click for the thing somebody comes to this screen to do.
                Buried in the edit form it is three, and the third is a Save
                that reads as though it might change something else too. */}
            {s.status !== 'active' && <Reinstate member={s} />}
            <Button size="sm" onClick={() => setEditing(s)}>
              Edit
            </Button>
            {NEEDS_WELCOME.has(s.welcome_status ?? '') && <ResendWelcome member={s} />}
            <Button size="sm" onClick={() => setResetting(s)}>
              Reset password
            </Button>
            {isSuper && s.two_step && s.id !== user?.id ? (
              <Button size="sm" onClick={() => setLostPhone(s)}>
                Reset two-step
              </Button>
            ) : null}
            {s.id !== user?.id && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => confirm(`Remove ${s.email}?`) && remove.mutate(s)}
              >
                Delete
              </Button>
            )}
          </div>
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Staff logins"
        subtitle={
          isSuper
            ? 'The people who run the platform, and each reseller’s own administrators and technicians'
            : 'Your administrators and technicians'
        }
        actions={
          mayManage && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New staff login
            </Button>
          )
        }
      />

      <Card>
        <CardHeader
          title="Everyone with a staff login"
          subtitle={
            disabled
              ? `${staff.length} total, ${disabled} disabled — a disabled login cannot sign in, and is switched back on from here`
              : `${staff.length} total`
          }
        />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={staff}
            rowKey={(s) => s.id}
            empty="No staff logins yet"
            paginate="staff"
          />
        )}
      </Card>

      {(creating || editing) && (
        <StaffModal
          member={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
      {resetting && <ResetModal member={resetting} onClose={() => setResetting(null)} />}
      {lostPhone && <ResetTwoStep of="staff" target={lostPhone} onClose={() => setLostPhone(null)} />}
    </>
  );
}

/** Switching a login back on, in one click from the row it is on. */
function Reinstate({ member }: { member: StaffMember }) {
  const back = useAction({
    request: () => patch(`/staff/${member.id}`, { status: 'active' }),
    invalidate: [['staff']],
    success: `${member.name} can sign in again`,
  });
  return (
    <Button size="sm" variant="primary" disabled={back.isPending} onClick={() => back.mutate(undefined)}>
      {back.isPending ? 'Enabling…' : 'Enable'}
    </Button>
  );
}

function ResendWelcome({ member }: { member: StaffMember }) {
  const toast = useToast();
  const again = useAction({
    request: () => post(`/staff/${member.id}/welcome`),
    invalidate: [['staff']],
    // The request succeeding is not the mail going out.
    onDone: (d: any) => {
      const went = d.status === 'sent' || d.status === 'filed';
      toast(went ? `Emailed to ${d.email}` : d.error || 'Still could not email it', went ? 'good' : 'critical');
    },
  });
  return (
    <Button size="sm" variant="ghost" disabled={again.isPending} onClick={() => again.mutate(undefined)}>
      {again.isPending ? 'Emailing…' : 'Send welcome'}
    </Button>
  );
}

function StaffModal({ member, onClose }: { member: StaffMember | null; onClose: () => void }) {
  const { user, isSuper } = useAuth();
  const [form, setForm] = useState<any>(
    member ?? {
      name: '',
      email: '',
      password: '',
      role: isSuper ? 'reseller_admin' : 'reseller_tech',
      reseller_id: user?.reseller_id ?? '',
      can_price: 0,
      status: 'active',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: resellers = [] } = useQuery({
    queryKey: ['resellers'],
    queryFn: () => api<any[]>('/resellers'),
    enabled: isSuper,
  });

  const save = useAction({
    request: () =>
      member
        ? patch(`/staff/${member.id}`, {
            name: form.name,
            email: form.email,
            role: form.role,
            can_price: form.can_price ? 1 : 0,
            status: form.status,
          })
        : post('/staff', {
            name: form.name,
            email: form.email,
            password: form.password,
            role: form.role,
            can_price: form.can_price ? 1 : 0,
            status: form.status,
            ...(form.role === 'super_admin'
              ? {}
              : { reseller_id: form.reseller_id === '' ? undefined : Number(form.reseller_id) }),
          }),
    invalidate: [['staff']],
    // The same honesty the Users screen learned: an account created against a
    // mail server that refused it is not "created" full stop.
    success: (d: any) =>
      member
        ? 'Saved'
        : d?.welcome?.status === 'failed'
          ? `Created, but the welcome email could not be sent: ${d.welcome.error}`
          : d?.welcome?.status === 'skipped'
            ? 'Created, but nobody was emailed: no mail server is configured'
            : 'Created and emailed',
    tone: (d: any) =>
      member || d?.welcome?.status === 'sent' || d?.welcome?.status === 'filed' ? 'good' : 'warning',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={member ? `Edit ${member.name}` : 'New staff login'}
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
        <Field label="Full name" error={fieldError(save.error, 'name')}>
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Sam Vance" />
        </Field>
        <Field label="Email" error={fieldError(save.error, 'email')}>
          <Input
            type="email"
            value={form.email}
            onChange={(e) => set({ email: e.target.value })}
            placeholder="sam@beacon.example"
          />
        </Field>

        {!member && (
          <PasswordField
            label="Temporary password"
            hint="They get a link to set their own; this is the fallback if mail is not configured."
            value={form.password}
            onChange={(v: string) => set({ password: v })}
            error={fieldError(save.error, 'password')}
          />
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Access">
            <Select value={form.role} onChange={(e) => set({ role: e.target.value })}>
              {isSuper && <option value="super_admin">Platform admin</option>}
              <option value="reseller_admin">Reseller admin</option>
              <option value="reseller_tech">Reseller technician</option>
            </Select>
          </Field>
          <Field
            label="Status"
            hint={
              form.status === 'active'
                ? 'Disabling ends their sessions and stops them signing in'
                : 'They cannot sign in until this is set back to active'
            }
          >
            <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="active">Active</option>
              <option value="disabled">Disabled</option>
            </Select>
          </Field>
        </div>

        {isSuper && form.role !== 'super_admin' && !member && (
          <Field label="Works for" hint="Which reseller’s book they administer">
            <Select value={form.reseller_id} onChange={(e) => set({ reseller_id: e.target.value })}>
              <option value="">Choose a reseller…</option>
              {resellers.map((r: any) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {/* Only on the role it means anything for. A technician does the same
            work on the same customers; what they do not get by default is
            quotes, margin and what a plan costs. */}
        {form.role === 'reseller_tech' && (
          <Field label="Pricing" hint="Quotes, margin and what a plan costs">
            <Select
              value={form.can_price ? '1' : '0'}
              onChange={(e) => set({ can_price: e.target.value === '1' ? 1 : 0 })}
            >
              <option value="0">No pricing access</option>
              <option value="1">May quote and see margin</option>
            </Select>
          </Field>
        )}
      </div>
    </Modal>
  );
}

function ResetModal({ member, onClose }: { member: StaffMember; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const save = useAction({
    request: () => post(`/staff/${member.id}/reset-password`, { password }),
    invalidate: [['staff']],
    success: 'Password reset',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Reset ${member.name}'s password`}
      description="Their existing sessions end immediately."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={save.isPending || password.length < 12}
            onClick={() => save.mutate(undefined)}
          >
            {save.isPending ? 'Resetting…' : 'Reset password'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <PasswordField
          label="New password"
          hint="At least 12 characters"
          value={password}
          onChange={setPassword}
          error={fieldError(save.error, 'password')}
        />
      </div>
    </Modal>
  );
}
