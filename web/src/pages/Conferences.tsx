import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { onlyWhatMay } from '../lib/may';
import { useTenantScope } from '../lib/tenant';
import { del, patch, post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader, Select, Toggle } from '../components/ui';

/**
 * Conference rooms: a number people dial to talk together.
 *
 * A room can have a PIN everybody types, a host PIN that marks the host,
 * and "wait for the host", which keeps everybody else on hold music until a
 * host joins. A phone number can ring a room, so people outside can dial
 * straight in; menus and other routing can send callers to one too.
 */

type Room = {
  id: number;
  number: string;
  name: string;
  pin?: string;
  host_pin?: string;
  has_pin: boolean;
  has_host_pin: boolean;
  wait_for_host: boolean;
  max_members: number;
  announce_count: boolean;
  enabled: boolean;
  pin_unreadable?: boolean;
};

const blank = { number: '', name: '', pin: '', host_pin: '', wait_for_host: false, max_members: 20, announce_count: true, enabled: true };

export function ConferencesPage() {
  const { params, ready } = useTenantScope();
  const { canEdit } = useAuth();
  const { data, error, isPending } = useQuery({ queryKey: ['conferences', params], queryFn: () => api<Room[]>(`/conferences${qs(params)}`), enabled: ready });
  const { data: dids = [] } = useQuery({ queryKey: ['dids', params], queryFn: () => api<any[]>(`/dids${qs(params)}`), enabled: ready && canEdit });
  const [editing, setEditing] = useState<(typeof blank & { id?: number }) | null>(null);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Conference rooms"
        subtitle="A number people dial to talk together"
        actions={canEdit && <Button variant="primary" onClick={() => setEditing({ ...blank })}>New room</Button>}
      />
      {error && <ErrorNote error={error} />}
      {isPending && ready ? (
        <LoadingBlock />
      ) : !data?.length ? (
        <Card>
          <EmptyState title="No conference rooms yet" hint="Make one, then dial its number from any phone on the account, or point a phone number at it." />
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
            {data.map((r) => {
              const ringing = dids.filter((d: any) => d.destination_type === 'conference' && d.destination_id === r.id);
              return (
                <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                  <span className="font-mono text-slate-700 dark:text-neutral-300">{r.number}</span>
                  <span className="font-medium text-slate-800 dark:text-neutral-100">{r.name}</span>
                  {!r.enabled && <Badge>Off</Badge>}
                  {r.pin_unreadable && <Badge tone="critical">PIN unreadable: room closed, set the PINs again</Badge>}
                  {r.has_pin ? <Badge>PIN</Badge> : <Badge tone="warning">No PIN</Badge>}
                  {r.has_host_pin && <Badge>Host PIN</Badge>}
                  {r.wait_for_host && r.has_host_pin && <Badge>Waits for host</Badge>}
                  {ringing.length > 0 && <span className="text-xs text-slate-500 dark:text-neutral-400">Dial in: {ringing.map((d: any) => d.e164).join(', ')}</span>}
                  {canEdit && (
                    <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setEditing({ ...blank, ...r, pin: r.pin ?? '', host_pin: r.host_pin ?? '' })}>
                      Edit
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {editing && <RoomModal room={editing} dids={dids} params={params} onClose={() => setEditing(null)} />}
    </div>
  );
}

function RoomModal({ room, dids, params, onClose }: { room: typeof blank & { id?: number }; dids: any[]; params: Record<string, any>; onClose: () => void }) {
  const [form, setForm] = useState(room);
  const [dialIn, setDialIn] = useState('');
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const save = useAction({
    request: () => {
      const body: any = { ...form, max_members: Number(form.max_members) };
      delete body.id;
      // An existing room's PINs are sent only if somebody changed them, so
      // saving the name never clears a PIN the screen could not show.
      if (room.id && form.pin === room.pin) delete body.pin;
      if (room.id && form.host_pin === room.host_pin) delete body.host_pin;
      delete body.has_pin;
      delete body.has_host_pin;
      delete body.pin_unreadable;
      return room.id
        ? put(`/conferences/${room.id}${qs(params)}`, onlyWhatMay('PUT /api/conferences/:id', body))
        : post(`/conferences${qs(params)}`, onlyWhatMay('POST /api/conferences', body));
    },
    invalidate: [['conferences']],
    success: room.id ? 'Saved' : 'Room made',
    onDone: onClose,
  });
  const remove = useAction({
    request: () => del(`/conferences/${room.id}${qs(params)}`),
    invalidate: [['conferences']],
    success: 'Room removed',
    onDone: onClose,
  });
  const ring = useAction({
    request: () => patch(`/dids/${dialIn}${qs(params)}`, { destination_type: 'conference', destination_id: room.id }),
    invalidate: [['dids'], ['conferences']],
    success: 'That number now rings this room',
    onDone: () => setDialIn(''),
  });
  const spare = dids.filter((d) => d.status === 'active' && (d.destination_type === 'unrouted' || !d.destination_id));

  return (
    <Modal open onClose={onClose} title={room.id ? room.name : 'New conference room'}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Number people dial">
            <Input value={form.number} inputMode="numeric" onChange={(e) => set({ number: e.target.value })} />
          </Field>
          <Field label="Name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field needs="PUT /api/conferences/:id#pin" label="PIN" hint="4 to 10 digits. Empty lets anybody who dials in join.">
            <Input value={form.pin} inputMode="numeric" onChange={(e) => set({ pin: e.target.value })} />
          </Field>
          <Field needs="PUT /api/conferences/:id#host_pin" label="Host PIN" hint="Optional. Marks the host.">
            <Input value={form.host_pin} inputMode="numeric" onChange={(e) => set({ host_pin: e.target.value })} />
          </Field>
          <Field label="Most people at once">
            <Input type="number" min={2} max={100} value={form.max_members} onChange={(e) => set({ max_members: Number(e.target.value) })} />
          </Field>
        </div>
        <Toggle checked={form.wait_for_host} onChange={(v) => set({ wait_for_host: v })} label="Hold everybody on music until a host joins (needs a host PIN)" />
        <Toggle checked={form.announce_count} onChange={(v) => set({ announce_count: v })} label="Tell each person how many are already there" />
        <Toggle checked={form.enabled} onChange={(v) => set({ enabled: v })} label="Room is on" />
        {room.id && spare.length > 0 && (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Let people dial in on" className="flex-1">
              <Select value={dialIn} onChange={(e) => setDialIn(e.target.value)}>
                <option value="">Choose a spare number…</option>
                {spare.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.e164}
                  </option>
                ))}
              </Select>
            </Field>
            <Button disabled={!dialIn || ring.isPending} onClick={() => ring.mutate(undefined)}>
              Ring this room
            </Button>
          </div>
        )}
        {(save.error || remove.error || ring.error) && <ErrorNote error={save.error || remove.error || ring.error} />}
        <div className="flex justify-between gap-2">
          {room.id ? (
            <Button needs="DELETE /api/conferences/:id" variant="danger" onClick={() => confirm(`Remove ${room.name}?`) && remove.mutate(undefined)}>
              Remove
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!form.number || !form.name || save.isPending} onClick={() => save.mutate(undefined)}>
              Save
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
