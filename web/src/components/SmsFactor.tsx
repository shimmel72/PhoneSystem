import { useState } from 'react';
import { api } from '../lib/api';
import { Button, ErrorNote, Field, Input } from './ui';

/**
 * Enrolling a mobile number, so a code can be texted instead.
 *
 * Two steps and no way to skip the second, which is the whole point: the
 * number is not stored until a code sent to it has come back. A number saved
 * on the strength of somebody typing it correctly is a lockout waiting for a
 * transposed digit -- and it would be discovered on the morning that person is
 * trying to sign in from a hotel.
 *
 * The copy says plainly that this is the weaker of the two channels. It is
 * offered anyway, because a second factor people will turn on beats a stronger
 * one they will not, and both beat a password on its own -- but somebody
 * choosing between them deserves to know a phone number can be taken from them
 * at a carrier shop in a way an authenticator app cannot.
 */
export function SmsFactor({
  masked,
  onChanged,
}: {
  masked: string;
  onChanged: () => void;
}) {
  const [step, setStep] = useState<'idle' | 'code'>('idle');
  const [number, setNumber] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ masked: string }>('/auth/mfa/sms/start', {
        method: 'POST',
        body: { number: number.trim() },
      });
      setSentTo(res.masked);
      setStep('code');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ backup_codes: string[] | null }>('/auth/mfa/sms/confirm', {
        method: 'POST',
        body: { code: code.trim() },
      });
      // Only when this account had none. Somebody whose only factor is a
      // texted code needs a way back in when the number goes.
      if (res.backup_codes?.length) setCodes(res.backup_codes);
      else {
        setStep('idle');
        setNumber('');
        setCode('');
        onChanged();
      }
    } catch (err) {
      setError(err);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  if (codes) {
    return (
      <div className="space-y-3">
        <div className="text-sm font-medium text-slate-900 dark:text-neutral-50">
          Your backup codes
        </div>
        <p className="text-sm text-slate-600 dark:text-neutral-300">
          Each works once, in place of a texted code, on the day you do not have that number —
          it was changed, the handset was lost, the carrier is down.{' '}
          <strong>This is the only time they are shown.</strong>
        </p>
        <ul className="grid grid-cols-2 gap-1 rounded-lg bg-slate-50 p-3 font-mono text-sm dark:bg-neutral-900">
          {codes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <Button
          variant="primary"
          onClick={() => {
            setCodes(null);
            setStep('idle');
            setNumber('');
            setCode('');
            onChanged();
          }}
        >
          I have saved them
        </Button>
      </div>
    );
  }

  if (step === 'code') {
    return (
      <form onSubmit={confirm} className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-neutral-300">
          A six-digit code is on its way to {sentTo}. Type it here to confirm the number is yours.
        </p>
        <Field label="Code">
          <Input
            autoFocus inputMode="numeric" autoComplete="one-time-code" required
            value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456"
          />
        </Field>
        <ErrorNote error={error} />
        <div className="flex gap-2">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? 'Checking...' : 'Confirm the number'}
          </Button>
          <Button type="button" onClick={() => { setStep('idle'); setError(null); }}>
            Use a different number
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={start} className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-neutral-300">
        {masked
          ? `Codes go to ${masked}.`
          : 'A code texted to your mobile, when you do not have the app to hand.'}
      </p>
      {/* Not a footnote. Somebody picking between the two channels is making a
          security decision and should be able to make it knowingly. */}
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        Weaker than the app: a phone number can be moved to somebody else's handset by convincing
        a carrier — a SIM swap — and an authenticator cannot. Use it as a spare, not as the only
        one, where you have the choice.
      </p>
      <Field label={masked ? 'Change to a different number' : 'Mobile number'}>
        <Input
          type="tel" autoComplete="tel" inputMode="tel" required
          value={number} onChange={(e) => setNumber(e.target.value)} placeholder="(415) 555-0123"
        />
      </Field>
      <ErrorNote error={error} />
      <Button type="submit" variant="primary" disabled={busy || number.trim().length < 7}>
        {busy ? 'Sending...' : 'Text me a code'}
      </Button>
    </form>
  );
}
