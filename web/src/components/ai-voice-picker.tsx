import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Field, Input, Select } from './ui';

/**
 * Choosing one of Telnyx's voices the way Telnyx's own editor does: a
 * provider, its model, then the voice -- with a language between, because
 * Telnyx's list has the same name in many (MiniMax's "Calm Woman" speaks six
 * languages; Azure has two dozen "Grant"s). Each list shows names alone; what
 * is saved is the voice exactly as Telnyx writes it, `Provider.Model.Voice`.
 *
 * The list is Telnyx's (GET /routing/ai-receptionists/telnyx/voices, from
 * Telnyx's /text-to-speech/voices). Without it -- no carrier key, Telnyx
 * unreachable -- the voice can still be typed, as before.
 */

type Voice = [id: string, name: string, language: string];
export type VoiceList = {
  available: boolean;
  problem: string | null;
  providers: { id: string; name: string; models: { id: string; voices: Voice[] }[] }[];
};

export function useTelnyxVoices() {
  return useQuery({
    queryKey: ['ai-receptionists', 'telnyx-voices'],
    queryFn: () => api<VoiceList>('/routing/ai-receptionists/telnyx/voices'),
    staleTime: 30 * 60_000,
  });
}

const languageNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

/** "en-US" as "American English"; Telnyx's "auto" as what it means. */
function languageName(code: string) {
  if (!code) return 'Other';
  if (code === 'auto') return 'Any language';
  try {
    return languageNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

const languagesOf = (voices: Voice[]) =>
  [...new Set(voices.map((v) => v[2]))].sort((a, b) => languageName(a).localeCompare(languageName(b)));

/** The language to open a model on: the one in use, else the receptionist's, else the first. */
function pickLanguage(voices: Voice[], keep: string, hint: string) {
  const langs = languagesOf(voices);
  if (langs.includes(keep)) return keep;
  const h = (hint || 'en').toLowerCase();
  const near = langs.filter((l) => l.toLowerCase() === h || l.toLowerCase().startsWith(`${h}-`));
  if (near.length) {
    // The variant with the most voices: en-US over en-AU.
    const count = (l: string) => voices.filter((v) => v[2] === l).length;
    return near.sort((a, b) => count(b) - count(a))[0];
  }
  return langs[0] ?? '';
}

type Place = { provider: string; model: string; language: string };

export function VoicePicker({
  value,
  onChange,
  language = 'en',
  emptyLabel,
  label = 'Voice',
}: {
  value: string;
  onChange: (voice: string) => void;
  /** The receptionist's (or step's) language: where a new provider opens. */
  language?: string;
  /** What no voice means here: Telnyx's default, or the agent's own. */
  emptyLabel: string;
  label?: string;
}) {
  const { data, isLoading } = useTelnyxVoices();
  const providers = data?.providers ?? [];

  // Where each voice lives, to open the pickers on the one in use.
  const places = useMemo(() => {
    const map = new Map<string, Place>();
    for (const p of providers)
      for (const m of p.models) for (const v of m.voices) map.set(v[0], { provider: p.id, model: m.id, language: v[2] });
    return map;
  }, [providers]);

  const found = value ? places.get(value) : undefined;
  const [place, setPlace] = useState<Place | null>(found ?? null);
  // A voice set from elsewhere (a template, the saved receptionist) moves the pickers to it.
  useEffect(() => {
    if (found) setPlace(found);
    else if (!value) setPlace(null);
  }, [value, found?.provider, found?.model, found?.language]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading) {
    return (
      <Field label={label}>
        <Select disabled>
          <option>Loading Telnyx's voices…</option>
        </Select>
      </Field>
    );
  }

  if (!data?.available || !providers.length) {
    return (
      <Field
        label={label}
        hint={`${data?.problem ?? 'Telnyx listed no voices.'} Type a voice as Telnyx writes it, e.g. Telnyx.KokoroTTS.af_heart, or leave it blank for ${emptyLabel.toLowerCase()}.`}
      >
        <Input value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="Telnyx.KokoroTTS.af_heart" />
      </Field>
    );
  }

  const provider = providers.find((p) => p.id === place?.provider);
  const model = provider?.models.find((m) => m.id === place?.model) ?? provider?.models[0];
  const langs = model ? languagesOf(model.voices) : [];
  const lang = model ? pickLanguage(model.voices, place?.language ?? '', language) : '';
  const shown = model ? (langs.length > 1 ? model.voices.filter((v) => v[2] === lang) : model.voices) : [];

  // Names alone; a name that recurs in one list is numbered, so each can be told apart.
  const seen = new Map<string, number>();
  const options = shown.map(([id, name]) => {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return { id, label: n > 1 ? `${name} (${n})` : name };
  });

  /** Move to a provider/model/language, and take its first voice -- as Telnyx's editor does. */
  const go = (providerId: string, modelId?: string, langCode?: string) => {
    if (!providerId) {
      setPlace(null);
      onChange('');
      return;
    }
    const p = providers.find((x) => x.id === providerId);
    if (!p) return;
    // A new provider opens on its first model -- Telnyx's default for it.
    const m =
      p.models.find((x) => x.id === modelId) ??
      (p.id === place?.provider ? p.models.find((x) => x.id === place?.model) : undefined) ??
      p.models[0];
    const l = pickLanguage(m.voices, langCode ?? place?.language ?? '', language);
    const pool = languagesOf(m.voices).length > 1 ? m.voices.filter((v) => v[2] === l) : m.voices;
    setPlace({ provider: p.id, model: m.id, language: l });
    if (pool[0]) onChange(pool[0][0]);
  };

  const unknown = Boolean(value) && !found;

  return (
    <div className="space-y-2">
      {unknown && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          The voice in use, <span className="font-mono">{value}</span>, is not in Telnyx's list (one of your own, or a
          provider's that needs its own key). It stays until you choose another.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Voice provider">
          <Select
            value={unknown && !place ? '__kept' : (place?.provider ?? '')}
            onChange={(e) => go(e.target.value)}
          >
            {unknown && !place && (
              <option value="__kept" disabled>
                Choose a provider…
              </option>
            )}
            <option value="">{emptyLabel}</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        {provider && model && provider.models.length > 1 && (
          <Field label="Model">
            <Select value={model.id} onChange={(e) => go(provider.id, e.target.value)}>
              {provider.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id || 'Standard'}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {provider && model && langs.length > 1 && (
          <Field label="Voice language">
            <Select value={lang} onChange={(e) => go(provider.id, model.id, e.target.value)}>
              {langs.map((l) => (
                <option key={l} value={l}>
                  {languageName(l)}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {provider && model && (
          <Field label={label}>
            <Select value={found ? value : ''} onChange={(e) => e.target.value && onChange(e.target.value)}>
              {!found && (
                <option value="" disabled>
                  Choose a voice…
                </option>
              )}
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>
    </div>
  );
}
