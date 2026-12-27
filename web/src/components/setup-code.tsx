import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import type { E911Row } from './e911';
import { Badge, Button, ErrorNote, Input, LoadingBlock, Modal, StatusDot } from './ui';

type CodeState = {
  state: 'none' | 'waiting' | 'used' | 'expired';
  seconds_left: number;
  used_at: string | null;
  used_ip: string;
  used_agent: string;
  program: string;
  minutes: number;
  /** Why this device cannot be set up this way, or ''. */
  problem: string;
};
type NewCode = CodeState & { url: string; picture: { size: number; path: string } };

/** The address as one line. */
const oneLine = (a: E911Row) =>
  [[a.street, a.unit].filter(Boolean).join(' '), a.city, [a.state, a.postal_code].filter(Boolean).join(' ')]
    .filter(Boolean)
    .join(', ');

/**
 * Setting up a softphone by scanning a code (server/src/lib/setup-code.js).
 *
 * The 911 step comes first and is not a line under the picture: once the phone
 * works nobody comes back to this dialog, and a softphone is the one kind of
 * device that is somewhere else tomorrow.
 *
 * The code is in this component and nowhere else. Closing the dialog loses the
 * picture and does not end the code, because somebody may have closed it after
 * scanning and before their phone asked; "End this code" is for a picture the
 * wrong person saw.
 */
export function SetupCode({
  device,
  address,
  addressKnown,
  live,
  onLocate,
  onTypeInstead,
  onClose,
}: {
  device: { id: number; label: string; user_name: string | null };
  address: E911Row | null;
  /** False while the 911 list is still loading, when nothing can be said about it. */
  addressKnown: boolean;
  live: { tone: 'neutral' | 'good' | 'warning' | 'critical'; label: string };
  onLocate?: () => void;
  onTypeInstead: () => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [code, setCode] = useState<NewCode | null>(null);
  const key = ['setup-code', device.id];
  const state = useQuery({
    queryKey: key,
    queryFn: () => api<CodeState>(`/devices/${device.id}/setup-code`),
    // Only while there is a picture to be scanned, which is ten minutes at most.
    refetchInterval: (q) => (code && q.state.data?.state === 'waiting' ? 3000 : false),
  });
  const now = state.data;

  const make = useAction({
    request: () => post(`/devices/${device.id}/setup-code`, { address_seen: true }),
    onDone: (data: any) => {
      setCode(data as NewCode);
      qc.setQueryData(key, data);
    },
  });
  const end = useAction({
    request: () => del(`/devices/${device.id}/setup-code`),
    onDone: (data: any) => {
      setCode(null);
      qc.setQueryData(key, data);
    },
    success: 'That code does not work any more',
  });

  // The seconds between two answers from the server.
  const [left, setLeft] = useState(0);
  useEffect(() => setLeft(now?.seconds_left ?? 0), [now]);
  useEffect(() => {
    if (!code) return;
    const t = window.setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearInterval(t);
  }, [code]);

  const program = now?.program ?? 'Linphone';
  const step = code ? now?.state ?? 'waiting' : 'address';
  const over = step === 'expired' || (step === 'waiting' && left === 0);

  return (
    <Modal
      open
      onClose={onClose}
      title={`Set up ${device.label} by scanning`}
      description={step === 'address' ? 'First, the 911 address' : `With the ${program} app`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="ghost" onClick={onTypeInstead}>
            Type the settings instead
          </Button>
          {step === 'address' && now && !now.problem && (
            <>
              {onLocate && !address?.dispatchable && (
                <Button variant="primary" onClick={onLocate}>
                  Set 911 address
                </Button>
              )}
              <Button
                variant={address?.dispatchable || !onLocate ? 'primary' : 'secondary'}
                disabled={make.isPending || !addressKnown}
                onClick={() => make.mutate(undefined)}
              >
                {address?.dispatchable ? 'Show the code' : 'Show the code without one'}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="space-y-4 text-sm text-slate-700 dark:text-neutral-300">
        <ErrorNote error={state.error ?? make.error ?? end.error} />
        {!now && !state.error && <LoadingBlock />}

        {now?.problem && step === 'address' && (
          <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">{now.problem}</p>
        )}

        {now && !now.problem && step === 'address' && (
          <>
            {!addressKnown ? (
              <p>Looking up its 911 address…</p>
            ) : address?.dispatchable ? (
              <div className="rounded-lg border border-slate-200 px-3 py-2.5 dark:border-neutral-800">
                <p className="text-xs text-slate-500 dark:text-neutral-400">A 911 call from this softphone gives the dispatcher</p>
                <p className="font-medium text-slate-900 dark:text-neutral-100">{oneLine(address)}</p>
                {onLocate && (
                  <Button size="sm" className="mt-2" onClick={onLocate}>
                    Change it
                  </Button>
                )}
              </div>
            ) : (
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
                This softphone has no registered 911 address. A 911 call from it connects, and the dispatcher is not told
                where the person is and has to ask.
              </p>
            )}
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                The address does not follow the phone. Before using it at home, at another office or while travelling,
                change its 911 address here.
              </li>
              <li>
                A softphone needs a charged phone and an internet connection, and the app has to be open. On a mobile
                phone, call 911 with the phone&rsquo;s own dialler, which sends its position.
              </li>
              {device.user_name && <li>If the softphone is for {device.user_name}, tell them both of these.</li>}
            </ul>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              The code is for {program}, a free app for iPhone, Android, Windows, macOS and Linux. For any other softphone,
              type the settings.
              {now.state === 'used' && ` The last code was used ${relative(now.used_at)}.`}
              {now.state === 'waiting' && ' A code made earlier is still good; making another ends it.'}
            </p>
          </>
        )}

        {code && step === 'waiting' && !over && (
          <>
            <div className="flex flex-col items-center gap-2">
              {/* On white in the dark theme as well: a scanner wants dark squares on a light ground. */}
              <svg
                viewBox={`0 0 ${code.picture.size} ${code.picture.size}`}
                className="w-60 max-w-full rounded-lg bg-white"
                role="img"
                aria-label={`Set-up code for ${device.label}`}
                shapeRendering="crispEdges"
              >
                <path d={code.picture.path} fill="#000" />
              </svg>
              <p className="tnum text-xs text-slate-500 dark:text-neutral-400">
                Works once, for another {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
              </p>
            </div>
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>Install {program} on the phone or computer and open it.</li>
              <li>
                Choose <strong>Scan QR code</strong> and point it at the picture. The phone&rsquo;s ordinary camera does
                not work for this.
              </li>
              <li>
                On a computer, choose <strong>Provisioning link</strong> (or <em>Remote provisioning URL</em>, in its
                advanced settings) and paste this address instead.
              </li>
            </ol>
            <CopyLine value={code.url} />
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              Whoever scans this first can call as this line, so show it only to the person it is for. If {program} already
              has an account in it, the first one there is replaced.
            </p>
            <Button size="sm" variant="ghost" disabled={end.isPending} onClick={() => end.mutate(undefined)}>
              End this code
            </Button>
          </>
        )}

        {code && over && (
          <div className="space-y-3">
            <p>That code is over: it lasts {now?.minutes ?? 10} minutes. Nothing was set up with it.</p>
            <Button variant="primary" disabled={make.isPending} onClick={() => make.mutate(undefined)}>
              Make a new code
            </Button>
          </div>
        )}

        {code && step === 'used' && now && (
          <div className="space-y-3" role="status">
            <p className="font-medium text-slate-900 dark:text-neutral-100">
              The settings were fetched {relative(now.used_at)}, from {now.used_ip || 'an unknown address'}.
            </p>
            <p className="flex items-center gap-2">
              On the phone system now:
              <Badge tone={live.tone}>
                <StatusDot tone={live.tone} />
                {live.label}
              </Badge>
            </p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              A device added a moment ago can take a minute to register. Leave {program} open to be called: a phone that has
              put it to sleep, an iPhone above all, may not ring.
            </p>
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              Not you, or not the person it was for? Choose <strong>Type the settings instead</strong>, then{' '}
              <strong>Rotate password</strong>. That cuts off whoever has it.
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** An address to copy, whole and selectable, with a button for it. */
function CopyLine({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex gap-2">
      <Input readOnly value={value} aria-label="Set-up address" onFocus={(e) => e.target.select()} className="min-w-0 text-xs" />
      <Button
        type="button"
        onClick={() =>
          void navigator.clipboard?.writeText(value).then(
            () => setCopied(true),
            // It stays selectable by hand.
            () => undefined,
          )
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}
