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
