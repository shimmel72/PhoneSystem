import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { number as fmtNumber } from '../lib/format';
import { BarChart, StatTile } from '../components/charts';
import {
  Badge, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Select,
} from './ui';
import { Greetings, type Box } from './voicemail-parts';
import { MediaPicker } from './media-picker';
import { NumberedMailboxSettings } from './ring-group-panels';

/**
 * The parts of an IVR menu that are not its keys: what it says, and what
 * callers did with it.
 */

/** The keys of a phone, in the order they sit on one. */
export const KEYPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;

/**
 * The same four mailbox slots, described for a menu.
 *
 * A menu's mailbox is a person's mailbox with a different job: its name
 * recording is the greeting every caller hears, and "your name" would send
 * somebody to record two words where they needed the whole menu.
 */
export const IVR_GREETING_LABEL: Record<string, { title: string; hint: string }> = {
  name: {
    title: 'Menu greeting',
    hint: 'What every caller hears: the options, in the order of the keys. While it plays they can press one — or *, which asks for a mailbox and its PIN. From the mailbox menu: 0, then 3.',
  },
  temp: {
    title: 'Temporary greeting',
    hint: 'Plays instead of the menu greeting while it is set — a closure, a holiday. Give it an end date and it comes down by itself; the keys keep working underneath it. From a handset: 0, then 4.',
  },
  unavail: {
    title: 'Leave-a-message greeting',
    hint: 'Only heard if a key on this menu sends the caller to this menu’s own mailbox. From a handset: 0, then 1.',
  },
};

export function NeedsSaving({ what }: { what: string }) {
  return (
    <p className="rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500 dark:border-neutral-700 dark:text-neutral-400">
      Save the menu first. {what}
    </p>
  );
}

export function useIvrMailbox(ivrId: number | null) {
  return useQuery({
    queryKey: ['ivr-mailbox', ivrId],
    queryFn: () => api<Box>(`/routing/ivrs/${ivrId}/mailbox`),
    enabled: ivrId !== null,
  });
}

/**
 * The menu's mailbox: its PIN, and where anything left in it goes.
 *
 * The greeting a caller hears is a recording in this mailbox, and the PIN
 * is what lets somebody re-record it from a handset -- so the PIN has to be
 * where the greeting is, not only on the Voicemail page under a number
 * nobody connects with the menu.
 */
export function IvrMailboxSettings({ ivrId }: { ivrId: number | null }) {
  const { data: box, isLoading } = useIvrMailbox(ivrId);
  if (ivrId === null) return <NeedsSaving what="Its mailbox is created with it." />;
  if (!box || isLoading) return <LoadingBlock />;
  return <NumberedMailboxSettings box={box} owner="menu" />;
}

// ------------------------------------------------------------------ keypad ---

/**
 * The menu as the caller sees it: a phone's keys, each saying what it does.
 *
 * A list of rows says the same thing and is what gets edited; this is what
 * gets read. A key with nothing on it is a key the caller can press and hear
 * "invalid" for, and that is easier to notice on a keypad than in a list
 * that only has the rows somebody added.
 */
export function Keypad({
  labels, repeat, login, onPick,
}: {
  /** Key -> what the caller hears, for keys that do something. */
  labels: Record<string, string>;
  repeat?: string;
  /**
   * Whether an unassigned * is the mailbox login -- "mailbox?", then the
   * PIN. Shown on the key rather than left as a surprise: it is what a
   * caller gets by pressing *, and the person assigning keys should know the
   * key is doing something before they take it for an option.
   */
  login?: boolean;
  onPick: (key: string) => void;
}) {
  return (
    <div className="grid w-full max-w-xs grid-cols-3 gap-2">
      {KEYPAD.map((k) => {
        const label = labels[k];
        const isRepeat = repeat === k;
        const isLogin = login === true && k === '*' && !label && !isRepeat;
        const assigned = Boolean(label) || isRepeat;
        const says = isRepeat ? 'hear the menu again' : isLogin ? 'mailbox login: asks which, then the PIN' : label;
        return (
          <button
            key={k}
            type="button"
            onClick={() => onPick(k)}
            title={assigned || isLogin ? `${k}: ${says}` : `Assign ${k}`}
            className={
              assigned
                ? 'flex h-16 flex-col items-center justify-center rounded-xl border border-brand-300 bg-brand-50 px-1 text-slate-900 dark:border-brand-800 dark:bg-brand-950 dark:text-neutral-100'
                : isLogin
                  ? 'flex h-16 flex-col items-center justify-center rounded-xl border border-dotted border-slate-400 px-1 text-slate-500 hover:border-slate-500 hover:text-slate-700 dark:border-neutral-600 dark:text-neutral-400 dark:hover:text-neutral-200'
                  : 'flex h-16 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 text-slate-400 hover:border-slate-400 hover:text-slate-600 dark:border-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-300'
            }
          >
            <span className="text-lg font-semibold leading-none">{k}</span>
            <span className="mt-1 max-w-full truncate text-[11px] leading-tight">
              {isRepeat ? 'hear again' : isLogin ? 'mailbox login' : label ?? 'unused'}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- greeting ---

export function IvrGreeting({
  ivrId, number, file, onFileChange,
}: { ivrId: number | null; number: string; file: string; onFileChange: (v: string) => void }) {
  const { data: box, isLoading, error } = useIvrMailbox(ivrId);
  const [advanced, setAdvanced] = useState(false);

  return (
    <div className="space-y-4">
      {ivrId === null ? (
        <NeedsSaving what="Its mailbox is created with it, and the greeting is recorded there." />
      ) : isLoading ? (
        <LoadingBlock />
      ) : error || !box ? (
        <ErrorNote error={error ?? new Error('The mailbox could not be loaded')} />
      ) : (
        <>
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
            The greeting is a recording in <strong>mailbox {number}</strong>, so it can be re-recorded
            from any phone: ring the menu and press <code>*</code> while the greeting plays — or, from a
            handset on this account, dial <code>*98</code>. Give mailbox <code>{number}</code> and its PIN,
            press <code>0</code>, then the number beside each greeting. Callers hear whatever was
            recorded last, from here or from a phone. Record the options in the order of the keys.
          </p>
          <Greetings box={box} labels={IVR_GREETING_LABEL} />
        </>
      )}

      {/* The file the row names, for a menu set up before recordings or one
          that wants audio produced elsewhere. Plays only when nothing has
          been recorded, and hidden by default because it is a path on the
          switch and most people should never see one. */}
      <div className="border-t border-slate-200 pt-3 dark:border-neutral-800">
        <button
          type="button"
          className="text-xs text-slate-500 hover:underline dark:text-neutral-400"
          onClick={() => setAdvanced((a) => !a)}
        >
          {advanced ? 'Hide the fallback sound file' : 'Use a sound file on the switch instead'}
        </button>
        {advanced && (
          <div className="mt-2 max-w-md">
            <Field
              label="Sound file"
              hint="A prompt uploaded under Settings, Calls, Hold music and prompts, or a sound on the switch. Played only when no greeting is recorded above."
            >
              <MediaPicker kind="prompt" value={file ?? ''} onChange={onFileChange} noneLabel="The switch’s welcome (custom/welcome)" />
            </Field>
          </div>
        )}
      </div>
    </div>
  );
}

// ----------------------------------------------------------------- reports ---

export function IvrReports({ ivrId }: { ivrId: number | null }) {
  const [days, setDays] = useState('7');
  const { data: stats, isLoading } = useQuery({
    queryKey: ['ivr-stats', ivrId, days],
    queryFn: () => api<any>(`/routing/ivrs/${ivrId}/stats${qs({ days })}`),
    enabled: ivrId !== null,
  });
  if (ivrId === null) return <NeedsSaving what="Keys are counted from the moment it exists." />;
  if (isLoading || !stats) return <LoadingBlock />;

  return (
    <div className="space-y-4">
      <Field label="Over the last" className="w-40">
        <Select value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">Day</option>
          <option value="7">7 days</option>
          <option value="30">30 days</option>
        </Select>
      </Field>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatTile
          label="Callers"
          value={fmtNumber(stats.entries)}
          sub={stats.logins ? `Reached this menu · ${fmtNumber(stats.logins)} pressed * to open its mailbox` : 'Reached this menu'}
        />
        <StatTile
          label="Chose a key"
          value={stats.chose_pct === null ? '—' : `${stats.chose_pct}%`}
          tone={stats.chose_pct === null ? undefined : stats.chose_pct >= 80 ? 'good' : stats.chose_pct >= 50 ? 'warning' : 'critical'}
          sub={`${fmtNumber(stats.chose)} presses that meant something`}
        />
        <StatTile
          label="Said nothing"
          value={fmtNumber(stats.timeouts)}
          tone={stats.entries && stats.timeouts > stats.entries / 2 ? 'warning' : undefined}
          sub="Times the menu waited and got no key"
        />
        <StatTile
          label="Wrong key"
          value={fmtNumber(stats.invalids)}
          tone={stats.entries && stats.invalids > stats.entries / 2 ? 'warning' : undefined}
          sub={`${fmtNumber(stats.repeats)} asked to hear it again`}
        />
      </div>

      {stats.entries > 0 && (
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Many silences or wrong keys usually mean the greeting does not say the options clearly, or says
          them in a different order from the keys.
        </p>
      )}

      <Card>
        <CardHeader title="Keys" subtitle="What callers actually press" />
        <DataTable
          rows={stats.keys ?? []}
          rowKey={(k: any, i) => `${k.kind}-${k.key}-${i}`}
          dense
          empty="No key has been pressed on this menu in this period"
          columns={[
            {
              key: 'key',
              header: 'Key',
              render: (k: any) => <span className="tnum text-base font-semibold">{k.key}</span>,
            },
            {
              key: 'what',
              header: 'Does',
              render: (k: any) =>
                k.current ? (
                  <span>{k.label || (k.kind === 'direct' ? 'dials an extension' : 'an option')}</span>
                ) : (
                  <span className="text-slate-500 dark:text-neutral-400">
                    no longer on the menu
                  </span>
                ),
            },
            { key: 'n', header: 'Presses', align: 'right', render: (k: any) => <span className="tnum">{fmtNumber(k.presses)}</span> },
            {
              key: 'share',
              header: 'Of callers',
              align: 'right',
              render: (k: any) => (
                <span className="tnum text-xs">{stats.entries ? `${Math.round((k.presses / stats.entries) * 100)}%` : '—'}</span>
              ),
            },
          ]}
        />
      </Card>

      {stats.hourly?.length > 0 && (
        <Card>
          <CardHeader title="By hour of day" subtitle="When callers reach this menu" />
          <BarChart
            data={stats.hourly.map((h: any) => ({ ...h, label: `${String(h.hour).padStart(2, '0')}:00` }))}
            x="label"
            series={[{ key: 'entries', label: 'Callers' }]}
          />
        </Card>
      )}
    </div>
  );
}

/** A small badge for the list: which greeting a caller would hear right now. */
export function GreetingState({ state, file }: { state?: string; file?: string }) {
  if (state === 'temporary') return <Badge tone="warning">temporary greeting</Badge>;
  if (state === 'recorded') return <Badge tone="good">recorded</Badge>;
  return (
    <span className="text-xs text-slate-500 dark:text-neutral-400" title={file}>
      not recorded{file ? ` · file ${file}` : ''}
    </span>
  );
}
