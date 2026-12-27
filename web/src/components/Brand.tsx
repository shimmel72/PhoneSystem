import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { setSiteTitle } from '../lib/title';
import { cx } from './ui';

/**
 * The Skyway mark and wordmark.
 *
 * One place, so the logo cannot drift between the sign-in card, the sidebar
 * and the tab icon. The mark here is the same geometry as public/favicon.svg
 * -- two stroked paths and two gradients -- rather than an <img>, because an
 * inline SVG inherits size from its box, stays sharp at any of them, and costs
 * no request.
 *
 * Gradient ids are suffixed per instance. Two of these on one page -- the
 * sidebar and a dialog, say -- would otherwise define the same id twice, and
 * a browser resolves url(#id) against the *first* one it finds, so the second
 * mark would quietly take the first's colours.
 */

let seq = 0;
const nextId = () => `sky${++seq}`;

export function SkywayMark({ className = 'h-8 w-8' }: { className?: string }) {
  const id = nextId();
  return (
    <svg viewBox="0 0 1024 1024" className={className} role="img" aria-label="Skyway">
      <defs>
        <linearGradient id={`${id}-frame`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#3B82F6" />
          <stop offset="1" stopColor="#22D3EE" />
        </linearGradient>
        <linearGradient id={`${id}-s`} x1="0.15" y1="0" x2="0.85" y2="1">
          <stop offset="0" stopColor="#F7AE3E" />
          <stop offset="1" stopColor="#ED7A1F" />
        </linearGradient>
      </defs>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M131 565 V131 H893 V893 H475" stroke={`url(#${id}-frame)`} strokeWidth="70" />
        <path
          d="M605.5 350 A108 108 0 1 0 512 512 A108 108 0 1 1 418.5 674"
          stroke={`url(#${id}-s)`}
          strokeWidth="78"
        />
      </g>
    </svg>
  );
}

/**
 * The name, coloured the way the logo colours it: SKY running blue into cyan,
 * WAY in the orange of the S.
 *
 * Set as text rather than traced as paths. Tracing would pin the letterforms
 * to one rendering of one font at one size; text stays selectable, scales with
 * its box, and reflows for a screen reader -- and the thing that makes the
 * wordmark recognisable is the colour split and the wide tracking, both of
 * which survive.
 *
 * The blue half is lightened in dark mode. The logo's blue is chosen against
 * white, and on a near-black surface it reads as a dark smudge where the
 * orange half stays bright -- so the two halves of one word would have
 * different weight.
 */
export function SkywayWordmark({ className = 'text-xl' }: { className?: string }) {
  return (
    <span
      className={cx('font-semibold tracking-[0.18em] whitespace-nowrap select-none', className)}
      // The whole word for anything that reads the page, since it is split
      // into two spans purely to colour it.
      role="img"
      aria-label="Skyway"
    >
      <span
        aria-hidden
        className="bg-gradient-to-r from-brand-600 via-brand-500 to-brandcyan-400 bg-clip-text text-transparent dark:from-brand-400 dark:via-brand-300 dark:to-brandcyan-400"
      >
        SKY
      </span>
      <span aria-hidden className="text-accent-500 dark:text-accent-400">
        WAY
      </span>
    </span>
  );
}

/** The mark and the name together, as they appear on the sign-in card. */
export function SkywayLockup({
  className = '',
  markClass = 'h-10 w-10',
  textClass = 'text-xl',
}: {
  className?: string;
  markClass?: string;
  textClass?: string;
}) {
  return (
    <span className={cx('flex items-center gap-3', className)}>
      <SkywayMark className={markClass} />
      <SkywayWordmark className={textClass} />
    </span>
  );
}

// ------------------------------------------------------- the chosen brand ---

/**
 * The name, colour and pictures the operator set under Settings → Branding,
 * and the reseller whose own sign-in address this page was opened at.
 * Answered without a session, so the sign-in page can use it.
 *
 * Until the operator chooses a name, `custom` is false and every place that
 * shows the brand shows the mark above, exactly as before.
 */
export type BrandInfo = {
  name: string;
  custom: boolean;
  color: string | null;
  favicon_url: string | null;
  reseller: { id: number; name: string; color: string | null; logo_url: string | null } | null;
};

export function useBrand() {
  return useQuery({
    queryKey: ['brand'],
    queryFn: async (): Promise<BrandInfo> => {
      const res = await fetch('/api/brand');
      if (!res.ok) throw new Error(String(res.status));
      return (await res.json()).data as BrandInfo;
    },
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The brand of the person signed in, as the server decides it: the same one their emails carry. */
export type OwnBrand = { platform: boolean; name: string; color: string; logo_url: string | null };

/**
 * Keeps the tab's title and icon on the chosen brand: that of the person
 * signed in, or of the address the page was opened at. The page loads with
 * the built-in ones, so nothing changes where nothing was chosen.
 */
export function useDocumentBrand(own?: OwnBrand | null) {
  const { data } = useBrand();
  useEffect(() => {
    if (!data) return;
    const theirs = own ? (own.platform ? null : own) : data.reseller;
    const name = theirs?.name || (data.custom ? data.name : '');
    if (name) setSiteTitle(`${name} — Cloud PBX Portal`);
    const icon = theirs ? theirs.logo_url : data.favicon_url;
    if (icon) {
      for (const link of Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="apple-touch-icon"]'))) {
        link.href = icon;
        link.removeAttribute('type');
        link.removeAttribute('sizes');
      }
    }
  }, [data, own]);
}

/** A chosen name, set as text in the chosen colour. */
function NameMark({ name, color, logo, className = '' }: { name: string; color: string | null; logo: string | null; className?: string }) {
  return (
    <span className={cx('flex min-w-0 items-center gap-3', className)}>
      {logo ? (
        <img src={logo} alt="" className="h-9 max-w-[9rem] shrink-0 object-contain" />
      ) : (
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-base font-semibold text-white"
          style={{ backgroundColor: color || '#3b82f6' }}
          aria-hidden
        >
          {name.slice(0, 1).toUpperCase()}
        </span>
      )}
      <span className="truncate text-lg font-semibold text-slate-900 dark:text-neutral-50">{name}</span>
    </span>
  );
}

/**
 * What heads the sign-in page: the reseller's logo and name on a reseller's
 * own address, the chosen platform name once there is one, and the built-in
 * mark otherwise.
 */
export function SignInBrand({ own }: { own?: OwnBrand | null }) {
  const { data } = useBrand();
  if (own && !own.platform) return <NameMark name={own.name} color={own.color} logo={own.logo_url} />;
  if (own && data?.reseller) return data.custom ? <NameMark name={data.name} color={data.color} logo={data.favicon_url} /> : <SkywayLockup markClass="h-9 w-9" textClass="text-lg" />;
  if (data?.reseller) return <NameMark name={data.reseller.name} color={data.reseller.color} logo={data.reseller.logo_url} />;
  if (data?.custom) return <NameMark name={data.name} color={data.color} logo={data.favicon_url} />;
  return <SkywayLockup markClass="h-9 w-9" textClass="text-lg" />;
}

/** The platform's corner of the sidebar, for staff and accounts without a reseller brand. */
export function PlatformCorner({ subtitle }: { subtitle: string }) {
  const { data } = useBrand();
  if (data?.custom) {
    return (
      <>
        {data.favicon_url ? (
          <img src={data.favicon_url} alt="" className="h-8 w-8 shrink-0 rounded object-contain" />
        ) : (
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm font-semibold text-white"
            style={{ backgroundColor: data.color || '#3b82f6' }}
            aria-hidden
          >
            {data.name.slice(0, 1).toUpperCase()}
          </span>
        )}
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-slate-900 dark:text-neutral-50">{data.name}</p>
          <p className="truncate text-[11px] text-slate-500 dark:text-neutral-400">{subtitle}</p>
        </div>
      </>
    );
  }
  return (
    <>
      <SkywayMark className="h-8 w-8 shrink-0" />
      <div className="min-w-0">
        <SkywayWordmark className="block truncate text-sm" />
        <p className="truncate text-[11px] text-slate-500 dark:text-neutral-400">{subtitle}</p>
      </div>
    </>
  );
}
