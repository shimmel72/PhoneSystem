import { Link } from 'react-router-dom';
import { Card } from './ui';
import { mayOpen } from '../lib/may';

/**
 * The tile grid that both home pages are made of.
 *
 * It lived inside StaffHome, which was fine while staff were the only people
 * who got one. They are not any more — everybody lands on tiles now — and two
 * copies of a card layout drift within a release: one grows a hover state, the
 * other keeps the old icon size, and the portal quietly has two looks.
 *
 * Each tile carries at most one live number. A grid of identical cards is a
 * menu; the number is what makes it worth reading on the way past, and it is
 * usually the number that would send somebody into that screen.
 */

export type Tile = {
  to: string;
  title: string;
  blurb: string;
  stat?: string;
  statLabel?: string;
  /**
   * The whole of why the number is missing, for hovering over.
   *
   * The label has room for "could not be loaded (500)" and no more, and a
   * status on its own does not say *what* went wrong -- the server already
   * sent the reason in the response body and it was being thrown away. Kept
   * out of the label rather than truncated into it: this is for the one person
   * who is trying to fix it, not for everyone reading the page.
   */
  statTitle?: string;
  icon: string;
  /** A capability this tile needs, filtered by the page that builds the list. */
  needs?: 'pricing';
};

/**
 * One path each, drawn on a 24×24 grid.
 *
 * Inline rather than an icon dependency: there are two dozen of them, they
 * never change, and a package here would be a hundred kilobytes to draw
 * eighteen lines.
 */
export const ICONS: Record<string, string> = {
  accounts: 'M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75',
  quotes: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M9 13h6M9 17h4',
  pricing: 'M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01',
  reports: 'M3 3v18h18M7 15l4-4 3 3 5-6',
  resellers: 'M3 21h18M5 21V5a2 2 0 012-2h10a2 2 0 012 2v16M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2',
  trunks: 'M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71',
  rates: 'M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01',
  tax: 'M19 5L5 19M6.5 9a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM17.5 20a2.5 2.5 0 100-5 2.5 2.5 0 000 5z',
  security: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM12 8v4M12 16h.01',
  provisioning: 'M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3',
  // The customer side of the house.
  people: 'M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM22 21v-2a4 4 0 00-3-3.87M17 3.13a4 4 0 010 7.75',
  numbers: 'M4 9h16M4 15h16M10 3L8 21M16 3l-2 18',
  routing: 'M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  voicemail: 'M5.5 16a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM18.5 16a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM5.5 16h13',
  devices: 'M5 2h14a2 2 0 012 2v16a2 2 0 01-2 2H5a2 2 0 01-2-2V4a2 2 0 012-2zM12 18h.01',
  history: 'M12 22a10 10 0 100-20 10 10 0 000 20zM12 6v6l4 2',
  recordings: 'M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3zM19 10v2a7 7 0 01-14 0v-2M12 19v4M8 23h8',
  billing: 'M1 4h22v16H1zM1 10h22',
  live: 'M22 12h-4l-3 9L9 3l-3 9H2',
  queues: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  settings: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 008 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.6 15a1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.6a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9V9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z',
  dashboard: 'M3 3h8v8H3zM13 3h8v5h-8zM13 12h8v9h-8zM3 15h8v6H3z',
};

/** One row of tiles. Shared, so the two home pages cannot drift apart. */
export function TileGrid({ tiles }: { tiles: Tile[] }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {tiles.filter((t) => mayOpen(t.to)).map((t) => (
        <Link key={`${t.to}-${t.title}`} to={t.to} className="group">
          <Card className="h-full p-6 transition group-hover:border-brand-300 group-hover:shadow-sm dark:group-hover:border-brand-800">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="mb-3 h-7 w-7 text-brand-600 dark:text-brand-400"
            >
              <path d={ICONS[t.icon]} />
            </svg>
            <p className="text-base font-semibold text-slate-900 dark:text-neutral-100">{t.title}</p>
            <p className="mt-0.5 text-sm text-slate-500 dark:text-neutral-400">{t.blurb}</p>
            {t.stat !== undefined && (
              <p className="mt-4 flex items-baseline gap-1.5" title={t.statTitle}>
                <span className="tnum text-2xl font-semibold text-slate-900 dark:text-neutral-50">
                  {t.stat}
                </span>
                <span className="text-xs text-slate-500 dark:text-neutral-400">{t.statLabel}</span>
              </p>
            )}
          </Card>
        </Link>
      ))}
    </div>
  );
}
