import { useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Button, ErrorNote, Field, Input } from './ui';

/**
 * Setting up an authenticator app.
 *
 * Used from two places that look different and are the same three steps: the
 * sign-in page, where somebody is being made to enrol before they can go
 * anywhere, and their own profile, where they are choosing to.
 *
 * No QR code. Generating one means either a dependency or a hand-rolled
 * encoder, and neither earns its place here: every authenticator app accepts a
 * typed secret, and the otpauth:// link works as a tap on the phone the app is
 * already on. If somebody wants the camera, they can paste the link.
 *
 * The backup codes are shown once, after the code is accepted, because that is
 * the only moment they exist in readable form -- the server keeps hashes. The
 * screen says so, which is the difference between somebody writing them down
 * and somebody discovering next year that they cannot.
 */
export function MfaEnrolment({
  onDone,
  intro,
}: {
  onDone: (arg?: unknown) => void;
  intro?: string;
}) {
  const { completeMfaEnrolment } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const begin = async () => {
    setBusy(true);
    setError(null);
    try {
      setSetup(await api<{ secret: string; uri: string }>('/auth/mfa/setup', { method: 'POST' }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const enable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setup) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ backup_codes: string[] }>('/auth/mfa/enable', {
        method: 'POST',
        body: { secret: setup.secret, code: code.trim() },
      });
      setCodes(res.backup_codes);
    } catch (err) {
      setError(err);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  // The session is fully signed in from here, so the rest of the portal
  // answers -- but only once the codes have been read. Telling the app who is
  // signed in takes the sign-in page away, and it used to be told the moment
  // the codes arrived: on a first sign-in they were gone before anybody saw
  // them, and they are shown once.
  const finish = async () => {
    setBusy(true);
    setError(null);
    try {
      const me = await api<{ user: Parameters<typeof completeMfaEnrolment>[0] }>('/auth/me');
      completeMfaEnrolment(me.user);
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (codes) {
    return (
      <BackupCodes codes={codes} onDone={finish} error={error} busy={busy} />
    );
  }

  if (!setup) {
    return (
      <div className="space-y-4">
        {intro ? <p className="text-sm text-slate-600 dark:text-neutral-300">{intro}</p> : null}
        <ErrorNote error={error} />
        <Button variant="primary" className="w-full" onClick={begin} disabled={busy}>
          {busy ? 'Just a moment…' : 'Set up an authenticator app'}
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={enable} className="space-y-4">
      <p className="text-sm text-slate-600 dark:text-neutral-300">
        Add this to your authenticator app — 1Password, Authy, Google Authenticator, whichever
        you use — then type the six digits it shows.
      </p>
      <div className="rounded-lg bg-slate-50 p-3 dark:bg-neutral-900">
        <div className="text-xs text-slate-500 dark:text-neutral-400">Secret</div>
        <div className="break-all font-mono text-sm">{setup.secret}</div>
        <a
          className="mt-2 inline-block break-all text-xs text-brand-600 hover:underline"
          href={setup.uri}
        >
          Or open it in the app on this device
        </a>
      </div>
      <Field label="Code from the app">
        <Input
          autoFocus inputMode="numeric" autoComplete="one-time-code" required
          value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456"
        />
      </Field>
      <ErrorNote error={error} />
      <Button type="submit" variant="primary" className="w-full" disabled={busy}>
        {busy ? 'Checking…' : 'Turn it on'}
      </Button>
    </form>
  );
}

/** The codes themselves, the one time that they can be read. */
export function BackupCodes({ codes, onDone, error, busy = false }: { codes: string[]; onDone: () => void; error?: unknown; busy?: boolean }) {
  return (
    <div className="space-y-4">
      <h2 className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
        Your backup codes
      </h2>
      <p className="text-sm text-slate-600 dark:text-neutral-300">
        Each one works once, in place of a code from the app, on the day you do not have your
        phone. <strong>This is the only time they are shown</strong> — only hashes are kept, so a
        lost set is replaced rather than recovered.
      </p>
      <ul className="grid grid-cols-2 gap-1 rounded-lg bg-slate-50 p-3 font-mono text-sm dark:bg-neutral-900">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <ErrorNote error={error} />
      <Button variant="primary" className="w-full" onClick={onDone} disabled={busy}>
        I have saved them
      </Button>
    </div>
  );
}
