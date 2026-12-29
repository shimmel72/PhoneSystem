import { useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, onSessionOver, sessionOver } from '../lib/api';
import { cleanDial } from '../lib/dial';
import { post, useAction } from '../lib/hooks';
import { Button, Card, CardHeader, ErrorNote, LoadingBlock, PageHeader } from '../components/ui';
import { LocationModal, type E911Row } from '../components/e911';
import {
  CallPanel, Keypad, LineBadge, NoticeModal, SessionOverNote, SilentNote, useSoftphone, useSoftphoneStatus,
} from '../components/softphone';
import { MyMessages } from '../components/voicemail-parts';
import { CallWith } from '../components/PhoneNumber';
import { PresenceOfExtension } from '../components/presence';

/**
 * The browser phone's own page: set it up, read the 911 notice, connect, and
 * dial. A call carries on in the corner of every other page (SoftphoneDock),
 * so leaving this page does not hang up.
 */
export function Phone() {
  const phone = useSoftphone();
  const qc = useQueryClient();
  const { data: status, isLoading } = useSoftphoneStatus();
  const [number, setNumber] = useState('');
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [locating, setLocating] = useState<E911Row | null>(null);
  const over = useSyncExternalStore(onSessionOver, sessionOver);

  const setup = useAction({
    request: () => post('/softphone/start'),
    invalidate: [['softphone']],
    success: 'Your browser phone is set up',
  });
  const deviceId = status?.device?.id;
  const { data: rows } = useQuery({
    queryKey: ['e911', 'softphone', deviceId],
    queryFn: () => api<E911Row[]>('/e911'),
    enabled: Boolean(deviceId),
  });
  const row = rows?.find((r) => r.device_id === deviceId) ?? null;

  if (isLoading || !phone) return <LoadingBlock label="Loading the browser phone" />;
  if (!status) return null;

  const config = status.config;
  const ready = phone.line === 'ready';
  const busy = Boolean(phone.call && phone.call.phase !== 'ended');
  // The switch can turn the phone's registration down while it has a call up.
  const callGoesOn = !ready && phone.line !== 'connecting' && (busy || Boolean(phone.waiting));
  const connect = () => {
    if (!config) return;
    if (!config.notice.accepted) setNoticeOpen(true);
    else void phone.connect();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Browser phone"
        subtitle="Make and take calls on your own line from this browser, alongside your other phones"
        actions={config ? <LineBadge line={phone.line} /> : undefined}
      />

      {!status.allowed && (
        <Card>
          <div className="p-5 text-sm text-slate-700 dark:text-neutral-300">{status.reason}</div>
        </Card>
      )}

      {status.allowed && !config && (
        <Card>
          <div className="space-y-3 p-5 text-sm text-slate-700 dark:text-neutral-300">
            {status.device && status.device.status !== 'active' && !['softphone_off', 'login_off', 'line_off'].includes(status.device.disabled_by) ? (
              <p>Your browser phone was switched off on the Devices page by an administrator. Ask them to switch it back on.</p>
            ) : (
              <>
                <p>
                  Your browser phone rings with your other phones and calls out as your line. It is a phone of its own, so
                  it needs its own 911 address — you will be asked about that next.
                </p>
                <ErrorNote error={setup.error} />
                <Button variant="primary" disabled={setup.isPending} onClick={() => setup.mutate(undefined)}>
                  {status.device ? 'Switch my browser phone back on' : 'Set up my browser phone'}
                </Button>
              </>
            )}
          </div>
        </Card>
      )}

      {/* Switched off by an administrator while a call is up: the person on it still has to be able to end it. */}
      {!config && phone.call && (
        <Card>
          <CardHeader title="Call" />
          <div className="p-5"><CallPanel /></div>
        </Card>
      )}

      {config && (
        <>
          <Card>
            <CardHeader title="911 from this browser" subtitle="A 911 address belongs to each phone, and this browser phone is one" />
            <div className="space-y-3 p-5 text-sm">
              {config.emergency.dispatchable ? (
                <p className="text-slate-700 dark:text-neutral-300">
                  A 911 call from this browser phone sends <strong>{config.emergency.address}</strong>. If you are using it
                  somewhere else, change it before you call.
                </p>
              ) : (
                <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-red-800 dark:bg-red-950/50 dark:text-red-200">
                  <strong>Your browser phone has no 911 address.</strong> A 911 call from it will still connect, but the
                  dispatcher will not be told where you are and will have to ask. Set its address so they are.
                </p>
              )}
              {row && (
                <Button onClick={() => setLocating(row)}>
                  {config.emergency.dispatchable ? 'Change its 911 address' : 'Set its 911 address'}
                </Button>
              )}
            </div>
          </Card>

          {config.warnings.filter((w) => !/911/.test(w)).map((w) => (
            <p key={w} className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">{w}</p>
          ))}

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader
                title={config.sip.extension ? `Your line, extension ${config.sip.extension}` : 'Your line'}
                subtitle={config.label}
              />
              <div className="space-y-4 p-5">
                {phone.lineError && (
                  <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/50 dark:text-red-200">{phone.lineError}</p>
                )}
                {phone.silent && <SilentNote />}
                {phone.line === 'elsewhere' && !phone.lineError && (
                  <p className="text-sm text-slate-600 dark:text-neutral-400">
                    It is running in another tab or window of this browser, and rings there. This one takes over when that one is closed.
                  </p>
                )}
                {phone.line === 'moved' && (
                  <p className="text-sm text-slate-600 dark:text-neutral-400">
                    It was connected in another browser or on another computer, and rings there now.
                  </p>
                )}
                <div className="space-y-2">
                  {phone.line === 'connecting' || phone.line === 'ready' ? (
                    <Button disabled={phone.onEmergency} onClick={phone.disconnect}>Disconnect</Button>
                  ) : (
                    <Button variant="primary" disabled={phone.onEmergency || callGoesOn} onClick={connect}>
                      {phone.line === 'elsewhere' || phone.line === 'moved' ? 'Use it here' : 'Connect'}
                    </Button>
                  )}
                  <p className="text-xs text-slate-500 dark:text-neutral-400">
                    {callGoesOn
                      ? `You are on a ${phone.emergencyCall || 'call'}, and it is still up. The phone can be connected again when it is over.`
                      : phone.onEmergency
                      ? `You are on a ${phone.emergencyCall}. The phone can be disconnected when it is over.`
                      : phone.line === 'ready' && phone.ringBackUntil > Date.now()
                      ? 'You called 911 a short time ago. If you disconnect, the dispatcher cannot ring this phone back.'
                      : phone.line === 'ready'
                      ? 'It rings on every page of the portal, and connects again by itself after a reload, until you disconnect it.'
                      : 'Once connected it stays so in this browser, whenever the portal is open, until you disconnect it.'}
                  </p>
                </div>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (cleanDial(number)) phone.dial(number);
                  }}
                >
                  {/* In a line that is there anyway: nothing may move the keys under a finger. */}
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <label htmlFor="dial" className="shrink-0 text-sm font-medium text-slate-700 dark:text-neutral-300">Number to call</label>
                    <PresenceOfExtension number={number} />
                  </div>
                  <input
                    id="dial"
                    inputMode="tel"
                    autoComplete="off"
                    value={number}
                    onChange={(e) => setNumber(e.target.value)}
                    placeholder="Extension or phone number"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-lg tracking-wide dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
                  />
                  <Keypad onKey={(k) => setNumber((n) => n + k)} disabled={busy} />
                  <div className="flex gap-2">
                    <Button type="submit" variant="primary" disabled={!ready || busy || !cleanDial(number)}>Call</Button>
                    <Button type="button" disabled={!number} onClick={() => setNumber((n) => n.slice(0, -1))}>Delete</Button>
                  </div>
                  {!ready && !callGoesOn && <p className="text-xs text-slate-500 dark:text-neutral-400">Connect first to make or take calls.</p>}
                </form>
                <CallWith />
              </div>
            </Card>
            <Card>
              <CardHeader title="Call" />
              <div className="p-5">
                {phone.call ? <CallPanel /> : (
                  <div className="space-y-3">
                    <p className="text-sm text-slate-500 dark:text-neutral-400">No call right now.</p>
                    <SessionOverNote />
                  </div>
                )}
              </div>
            </Card>
          </div>

          {/* Not on a page that has only stayed for its phone: they are a signed-out person's. */}
          {!over && (
            <MyMessages
              canCall={ready && !busy}
              onCall={(n) => {
                setNumber(n);
                phone.dial(n);
              }}
            />
          )}

          {noticeOpen && (
            <NoticeModal
              config={config}
              onClose={() => setNoticeOpen(false)}
              onAccepted={() => {
                setNoticeOpen(false);
                void phone.connect();
              }}
            />
          )}
        </>
      )}

      {locating && (
        <LocationModal
          target={locating}
          onClose={() => {
            setLocating(null);
            void qc.invalidateQueries({ queryKey: ['softphone'] });
            void qc.invalidateQueries({ queryKey: ['e911'] });
          }}
        />
      )}
    </div>
  );
}
