import {
  createContext, useContext, useEffect, useRef, useState,
  type AnchorHTMLAttributes, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode,
  type RefObject,
  type KeyboardEvent as ReactKeyboardEvent, type SelectHTMLAttributes,
} from 'react';
import { useLocation } from 'react-router-dom';
import { headlineFor, problemsIn } from '../lib/errors';
import { may } from '../lib/may';
import { setPageTitle } from '../lib/title';

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// ------------------------------------------------------------------ shell ---

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cx(
        'rounded-xl border border-slate-200 bg-white shadow-sm',
        'dark:border-neutral-800 dark:bg-neutral-900',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function CardHeader({
  title, subtitle, action,
}: { title: ReactNode; subtitle?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4 dark:border-neutral-800">
      <div className="min-w-0">
        <h2 className="truncate text-sm font-semibold text-slate-900 dark:text-neutral-100">{title}</h2>
        {subtitle && <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

export function PageHeader({
  title, subtitle, actions, className,
}: { title: string; subtitle?: ReactNode; actions?: ReactNode; className?: string }) {
  useEffect(() => setPageTitle(title), [title]);
  return (
    <header className={cx('mb-6 flex flex-wrap items-end justify-between gap-3', className)}>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-neutral-50">{title}</h1>
        {/*
          The mark's own gradient, as a rule under the title -- blue through
          cyan into the orange of the S.

          This is the one place the orange is spent on decoration. Everywhere
          else it means a warning: a handset that has not registered, a plan
          priced below cost, a line nobody holds. Using it for ordinary accents
          as well would leave the portal with no colour that means "look at
          this", so it is kept to the logo and to this rule, where it sits
          under a heading and could not be read as a status.
        */}
        <div
          aria-hidden
          className="mt-2 h-[3px] w-12 rounded-full bg-gradient-to-r from-brand-500 via-brandcyan-400 to-accent-500"
        />
        {subtitle && <p className="mt-2 text-sm text-slate-500 dark:text-neutral-400">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

// ---------------------------------------------------------------- controls ---

type ButtonStyle = {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md';
  /** The route it calls, or opens a form for: not drawn for a role that may not. See lib/may.ts. */
  needs?: string | string[];
};
// `as="a"` renders an anchor that looks like a button. A thing that navigates
// should be a link, not a button with an onClick -- middle-click, open in a
// new tab and "copy link" all come free, and screen readers announce it for
// what it is.
type ButtonProps =
  | (ButtonHTMLAttributes<HTMLButtonElement> & ButtonStyle & { as?: 'button' })
  | (AnchorHTMLAttributes<HTMLAnchorElement> & ButtonStyle & { as: 'a' });

export function Button({ variant = 'secondary', size = 'md', className, as, needs, ...props }: ButtonProps) {
  if (!may(needs)) return null;
  const variants = {
    primary: 'bg-brand-600 text-white hover:bg-brand-500 disabled:bg-brand-400',
    secondary:
      'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800',
    ghost: 'text-slate-600 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
    danger: 'bg-red-600 text-white hover:bg-red-500',
  };
  const Tag = as === 'a' ? 'a' : 'button';
  return (
    <Tag
      {...(props as any)}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1',
        'disabled:cursor-not-allowed disabled:opacity-60 dark:focus-visible:ring-offset-neutral-900',
        // Bigger where the pointer is a finger. A `sm` button is about 26px
        // tall, which is comfortable with a mouse and a coin-toss with a
        // thumb -- and these are the Delete and Revoke buttons, so a mis-tap
        // is not a cosmetic problem.
        //
        // Keyed off `pointer: coarse` rather than a width breakpoint, because
        // the question is what is doing the pointing, not how wide the screen
        // is: a touchscreen laptop needs the bigger target and a narrow
        // desktop window does not.
        '[@media(pointer:coarse)]:min-h-11',
        size === 'sm' ? 'px-2.5 py-1.5 text-xs' : 'px-3.5 py-2 text-sm',
        variants[variant],
        className,
      )}
    />
  );
}

const fieldClass =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm ' +
  'placeholder:text-slate-400 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 ' +
  'disabled:bg-slate-50 disabled:text-slate-500 ' +
  'dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:disabled:bg-neutral-900';

export function Field({
  label, error, hint, children, className, needs,
}: { label?: string; error?: string; hint?: string; children: ReactNode; className?: string; /** As on Button: "PATCH /api/dids/:id#label". */ needs?: string }) {
  if (!may(needs)) return null;
  return (
    <label className={cx('block', className)}>
      {label && (
        <span className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-neutral-300">{label}</span>
      )}
      {children}
      {error ? (
        <span className="mt-1 block text-xs text-red-600 dark:text-red-400">{error}</span>
      ) : hint ? (
        <span className="mt-1 block text-xs text-slate-500 dark:text-neutral-400">{hint}</span>
      ) : null}
    </label>
  );
}

export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => (
  <input {...p} className={cx(fieldClass, p.className)} />
);

export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...p} className={cx(fieldClass, 'pr-8', p.className)} />
);

export function Toggle({
  checked, onChange, label, disabled: off, name, needs,
}: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; /** What it is, read out, where no label is drawn. */ name?: string; /** As on Button, but it still says whether it is on. */ needs?: string | string[] }) {
  const disabled = off || !may(needs);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label ? undefined : name}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="flex items-center gap-2.5 text-left text-sm text-slate-700 disabled:opacity-60 dark:text-neutral-300"
    >
      <span
        className={cx(
          'relative h-5 w-9 shrink-0 rounded-full transition',
          checked ? 'bg-brand-600' : 'bg-slate-300 dark:bg-neutral-700',
        )}
      >
        <span
          className={cx(
            'absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all',
            checked ? 'left-4.5' : 'left-0.5',
          )}
        />
      </span>
      {label}
    </button>
  );
}

// ------------------------------------------------------------------ status ---

const TONES = {
  neutral: 'bg-slate-100 text-slate-700 dark:bg-neutral-800 dark:text-neutral-300',
  good: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
  warning: 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  critical: 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300',
  info: 'bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300',
};

export type Tone = keyof typeof TONES;

/** Status always pairs colour with a word -- never colour alone. */
export function Badge({
  tone = 'neutral',
  title,
  className,
  children,
}: {
  tone?: Tone;
  /** Hover detail, for a badge that has to shorten what it is showing. */
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={cx(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function StatusDot({ tone = 'neutral' }: { tone?: Tone }) {
  const colors = {
    neutral: 'bg-slate-400',
    good: 'bg-emerald-500',
    warning: 'bg-amber-500',
    critical: 'bg-red-500',
    info: 'bg-brand-500',
  };
  return <span className={cx('inline-block h-1.5 w-1.5 shrink-0 rounded-full', colors[tone])} />;
}

const STATUS_TONES: Record<string, Tone> = {
  active: 'good', registered: 'good', paid: 'good', Reachable: 'good', ANSWERED: 'good',
  trial: 'info', draft: 'info', open: 'info', Up: 'good', Ring: 'info',
  suspended: 'warning', overdue: 'critical', offline: 'critical', disabled: 'neutral',
  void: 'neutral', Unreachable: 'critical', BUSY: 'warning', 'NO ANSWER': 'warning', FAILED: 'critical',
};

export const statusTone = (status: string): Tone => STATUS_TONES[status] ?? 'neutral';

// ------------------------------------------------------------------ tables ---

export type Column<T> = {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  align?: 'left' | 'right' | 'center';
  className?: string;
  /**
   * What this column becomes on a phone, where the table is a list of cards.
   *
   * Left unset it is inferred, and the inference is right for almost every
   * table here -- see `mobileRole`. Set it where it is not:
   *
   *   title    the heading of the card. The first column by default.
   *   actions  buttons, laid along the bottom. Any column with no header.
   *   hide     dropped on a phone. For a column that is genuinely secondary --
   *            not for one that is merely wide, which is what the card layout
   *            is for.
   *   field    a labelled value. Everything else.
   */
  mobile?: 'title' | 'actions' | 'hide' | 'field';
};

/**
 * What a column turns into on a narrow screen when the page has not said.
 *
 * The default has to be right without 36 pages being edited, and it can be,
 * because the tables here already share a shape: something identifying first,
 * and an unlabelled column of buttons last. So the first column is the card's
 * heading and a column with no header is its actions -- both read off what the
 * pages already declare rather than needing a new one.
 */
function mobileRole<T>(column: Column<T>, index: number): 'title' | 'actions' | 'hide' | 'field' {
  if (column.mobile) return column.mobile;
  if (index === 0) return 'title';
  // An empty header is this codebase's spelling of "these are the buttons".
  return column.header === '' || column.header == null ? 'actions' : 'field';
}

export const PAGE_SIZES = [10, 25, 50, 100];
export const DEFAULT_PAGE_SIZE = 10;

const ROWS_KEY = 'phonesystem.rows';

/**
 * How many rows somebody wants to see, remembered per table.
 *
 * Per table rather than one setting for the whole portal, because the answer
 * genuinely differs: a full page of phone numbers is useful and a full page of
 * invoices is not. Which is also why every paging table has to name itself --
 * an unnamed one would quietly share a neighbour's setting or quietly forget.
 *
 * Only the size is kept. Restoring a page *number* would drop somebody on
 * page seven of a list that has changed since they last looked, which is
 * disorienting in a way that a row count is not.
 */
function storedSize(key: string) {
  try {
    const n = Number(localStorage.getItem(`${ROWS_KEY}.${key}`));
    // Anything that is not currently on offer -- a hand-edited value, a size
    // this build no longer has -- falls back rather than putting an
    // unreachable option in the select.
    return PAGE_SIZES.includes(n) ? n : DEFAULT_PAGE_SIZE;
  } catch {
    // Storage can be unavailable or full. A remembered preference is not
    // worth failing a page render over.
    return DEFAULT_PAGE_SIZE;
  }
}

export function usePageSize(key: string): [number, (n: number) => void] {
  const [size, setSize] = useState(() => storedSize(key));

  // The key can change under a mounted table -- a route that swaps which list
  // it is showing. Read during render rather than in an effect, so the first
  // frame is not the previous table's size.
  const seen = useRef(key);
  if (seen.current !== key) {
    seen.current = key;
    const next = storedSize(key);
    if (next !== size) setSize(next);
  }

  return [
    size,
    (n: number) => {
      setSize(n);
      try {
        localStorage.setItem(`${ROWS_KEY}.${key}`, String(n));
      } catch {
        // Not remembering it is a smaller problem than throwing on a click.
      }
    },
  ];
}

/**
 * Server-side paging state for a table whose rows are fetched a page at a
 * time -- what usePaging() returns, plus the count. A table whose rows all
 * arrive at once needs none of this: its name is enough.
 */
export type Paging = {
  page: number;
  pageSize: number;
  /** Rows on the server, not rows in hand -- the count the footer reports. */
  total: number;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
};

const STOPS = 'a[href],button,input,select,textarea,summary,audio[controls],[tabindex="0"]';

/**
 * Whether a box scrolls and holds nothing the keyboard can go to. Such a box
 * has to take the focus itself, or its far end is for people with a mouse.
 * Only then: every table would otherwise be one more stop on the way.
 */
function useUnreachable(ref: RefObject<HTMLElement | null>, there: boolean) {
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!there || !el || typeof ResizeObserver === 'undefined') return;
    const look = new ResizeObserver(() =>
      setStuck((el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) && !el.querySelector(STOPS)),
    );
    look.observe(el);
    if (el.firstElementChild) look.observe(el.firstElementChild);
    return () => look.disconnect();
  }, [ref, there]);
  return stuck;
}

export function DataTable<T>({
  columns, rows, empty = 'Nothing here yet', rowKey, onRowClick, dense, paginate,
}: {
  columns: Column<T>[];
  rows: T[];
  empty?: ReactNode;
  rowKey: (row: T, i: number) => string | number;
  onRowClick?: (row: T) => void;
  dense?: boolean;
  /**
   * A name pages the rows it was given, and remembers the chosen size under
   * that name -- so it has to be unique and stable, not "table2". A Paging
   * object means the caller fetches one page at a time and owns the state
   * (usePaging takes the same name); the rows passed in are already the page,
   * and `total` says how many there are altogether.
   */
  paginate?: string | Paging;
}) {
  const server = typeof paginate === 'object' ? paginate : null;
  const client = typeof paginate === 'string' ? paginate : null;

  // Client-side state, unused when the caller owns it. Declared either way,
  // because hooks cannot be conditional -- hence the placeholder name, which
  // nothing reads unless this table is paging its own rows.
  const [ownSize, setOwnSize] = usePageSize(client ?? '_unused');
  const [ownPage, setOwnPage] = useState(0);

  const pageSize = server ? server.pageSize : client ? ownSize : rows.length;
  const total = server ? server.total : rows.length;
  const pageCount = Math.max(1, Math.ceil(total / (pageSize || 1)));
  // A filter that shrinks the results can leave the page number past the end.
  // Clamping shows the last page rather than an empty table with no hint that
  // the rows are elsewhere.
  const page = server ? server.page : client ? Math.min(ownPage, pageCount - 1) : 0;

  const shown = client ? rows.slice(page * pageSize, page * pageSize + pageSize) : rows;

  const frame = useRef<HTMLDivElement>(null);
  const stuck = useUnreachable(frame, shown.length > 0);

  // A row that opens something opens from the keyboard too. Only when the row
  // itself has the focus: Enter on a button inside it is that button's.
  const opens = (row: T) =>
    onRowClick
      ? {
          onClick: () => onRowClick(row),
          tabIndex: 0,
          onKeyDown: (e: ReactKeyboardEvent) => {
            if (e.key === 'Enter' && e.target === e.currentTarget) onRowClick(row);
          },
        }
      : {};

  const footer = paginate ? (
    <TableFooter
      page={page}
      pageSize={pageSize}
      total={total}
      setPage={server ? server.setPage : setOwnPage}
      setPageSize={(n) => {
        if (server) server.setPageSize(n);
        else {
          setOwnSize(n);
          // Holding the page number while the page grows scrolls somebody past
          // what they were reading; the first row is the one they can find again.
          setOwnPage(0);
        }
      }}
    />
  ) : null;

  if (!shown.length) {
    return (
      <>
        <div className="px-5 py-12 text-center text-sm text-slate-500 dark:text-neutral-400">{empty}</div>
        {/* Only when there is something to page back to. An empty list needs
            no controls; a page past the end of a filtered one needs the way
            back, or the rows are unreachable. */}
        {total > 0 ? footer : null}
      </>
    );
  }
  return (
    <>
    {/*
      A phone gets cards, not a table. Eight columns on a 390px screen is a
      horizontal scroll in which the name of a row and its buttons can never be
      on screen at the same time -- so reading one row means scrolling right,
      losing the label, and scrolling back to check which row it was.

      Same data, same order, same renderers. Only the frame changes, which is
      what keeps this from becoming a second table that drifts from the first.
    */}
    <ul className="divide-y divide-slate-100 md:hidden dark:divide-neutral-800">
      {shown.map((row, i) => {
        const roles = columns.map((c, index) => [c, mobileRole(c, index)] as const);
        const title = roles.filter(([, r]) => r === 'title');
        const fields = roles.filter(([, r]) => r === 'field');
        const actions = roles.filter(([, r]) => r === 'actions');
        return (
          <li
            key={rowKey(row, i)}
            {...opens(row)}
            className={cx('px-4 py-3.5', onRowClick && 'cursor-pointer active:bg-slate-50 dark:active:bg-neutral-800/60')}
          >
            {title.map(([c]) => (
              <div key={c.key} className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                {c.render(row)}
              </div>
            ))}
            {fields.length > 0 && (
              // Two columns of label-over-value. A definition list on one
              // column runs a six-field row down most of a screen; paired, a
              // card stays a card.
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
                {fields.map(([c]) => (
                  <div key={c.key} className="min-w-0">
                    <dt className="text-[11px] tracking-wide text-slate-400 uppercase dark:text-neutral-500">
                      {c.header}
                    </dt>
                    <dd className="mt-0.5 text-sm text-slate-700 dark:text-neutral-300">{c.render(row)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {actions.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {actions.map(([c]) => (
                  <div key={c.key} className="contents">{c.render(row)}</div>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ul>

    <div
      ref={frame}
      className="relative hidden overflow-x-auto md:block"
      {...(stuck ? { tabIndex: 0, role: 'group', 'aria-label': 'Table' } : {})}
    >
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-slate-200 text-left dark:border-neutral-800">
            {columns.map((c) => (
              <th
                key={c.key}
                className={cx(
                  'px-4 py-2.5 text-xs font-medium tracking-wide text-slate-500 uppercase dark:text-neutral-400',
                  c.align === 'right' && 'text-right',
                  c.align === 'center' && 'text-center',
                )}
              >
                {/* A column of buttons has no heading to look at, and still one to hear. */}
                {c.header || <span className="sr-only">{c.key === 'status' ? 'Status' : 'Actions'}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-neutral-800">
          {shown.map((row, i) => (
            <tr
              key={rowKey(row, i)}
              {...opens(row)}
              className={cx(
                'transition-colors',
                onRowClick && 'cursor-pointer hover:bg-slate-50 dark:hover:bg-neutral-800/60',
              )}
            >
              {columns.map((c) => (
                <td
                  key={c.key}
                  className={cx(
                    dense ? 'px-4 py-2' : 'px-4 py-3',
                    'text-slate-700 dark:text-neutral-300',
                    c.align === 'right' && 'text-right',
                    c.align === 'center' && 'text-center',
                    c.className,
                  )}
                >
                  {c.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {footer}
    </>
  );
}

/**
 * How many rows are in view, which page of them, and how to move.
 *
 * The count is spelled out ("11-20 of 214") rather than shown as a page
 * number alone: on a filtered list the useful question is how much matched,
 * and a bare "page 2" answers neither half of it.
 */
export function TableFooter({
  page, pageSize, total, setPage, setPageSize,
}: Paging & { page: number; pageSize: number; total: number }) {
  const pageCount = Math.max(1, Math.ceil(total / (pageSize || 1)));
  const first = total === 0 ? 0 : page * pageSize + 1;
  const last = Math.min((page + 1) * pageSize, total);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 dark:border-neutral-800">
      <label className="flex items-center gap-2 text-xs text-slate-500 dark:text-neutral-400">
        Rows
        <Select
          value={pageSize}
          onChange={(e) => setPageSize(Number(e.target.value))}
          className="w-auto py-1 text-xs"
          aria-label="Rows per page"
        >
          {/* A size somebody arrived with -- a saved link, an older default --
              stays selectable rather than silently snapping to another. */}
          {(PAGE_SIZES.includes(pageSize) ? PAGE_SIZES : [...PAGE_SIZES, pageSize].sort((a, b) => a - b)).map(
            (n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ),
          )}
        </Select>
      </label>

      <div className="flex items-center gap-3">
        <span className="tnum text-xs text-slate-500 dark:text-neutral-400">
          {total ? `${first}–${last} of ${total.toLocaleString()}` : 'Nothing to show'}
        </span>
        <div className="flex gap-1">
          <Button size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button size="sm" disabled={page + 1 >= pageCount} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ modals ---

export function Modal({
  open, onClose, title, description, children, footer, wide, size,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /**
   * Wider still than `wide`, for a dialog that is a table rather than a form.
   * A column layout has a width below which it stops being a column layout:
   * the tracks collapse, the selects clip their own labels, and the thing
   * reads as broken. `wide` is right for a two-column form and too narrow for
   * twenty rows of four columns.
   */
  size?: 'wider';
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [open, onClose]);

  // The keyboard goes into the dialog with the person, stays in it, and goes
  // back to the button that opened it. Apart from the effect above, which runs
  // again on every keystroke of a form whose parent makes a new onClose.
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const stuck = useUnreachable(body, open);
  // Noted while drawing: by the time an effect runs, a field in the dialog may
  // have taken the focus already.
  const opener = useRef<HTMLElement | null>(null);
  if (!open) opener.current = null;
  else if (!opener.current) opener.current = document.activeElement as HTMLElement | null;
  useEffect(() => {
    if (!open) return;
    const from = opener.current;
    // The dialog and not its first field, which on a phone would bring the
    // keyboard up over it. A field that asked for the focus keeps it.
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    return () => {
      if (from?.isConnected) from.focus();
    };
  }, [open]);
  const stayInside = (e: ReactKeyboardEvent) => {
    if (e.key !== 'Tab' || !box.current) return;
    // A call in the corner of the page must stay within reach.
    if (document.querySelector('[aria-label="Browser phone call"]')) return;
    const stops = Array.from(
      box.current.querySelectorAll<HTMLElement>(STOPS),
    ).filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
    const last = stops[stops.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === stops[0] || at === box.current)) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && at === last) {
      e.preventDefault();
      stops[0]?.focus();
    }
  };

  if (!open) return null;
  return (
    <div
      className={cx(
        'fixed inset-0 z-50 flex justify-center bg-slate-900/40 backdrop-blur-sm',
        // A sheet on a phone: no gutter to waste, anchored to the bottom so
        // the buttons sit under the thumb rather than off the top of a long
        // form. A centred dialog from sm: up, as before.
        'items-end p-0 sm:items-start sm:overflow-y-auto sm:p-8',
      )}
    >
      <div
        className={cx(
          'flex max-h-full w-full flex-col rounded-t-2xl border border-slate-200 bg-white shadow-xl focus:outline-none',
          'sm:my-auto sm:rounded-xl',
          'dark:border-neutral-800 dark:bg-neutral-900',
          size === 'wider' ? 'max-w-5xl' : wide ? 'max-w-3xl' : 'max-w-lg',
        )}
        ref={box}
        tabIndex={-1}
        onKeyDown={stayInside}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-start gap-3 border-b border-slate-200 px-5 py-4 dark:border-neutral-800">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-slate-900 dark:text-neutral-50">{title}</h2>
            {description && <p className="mt-1 text-sm text-slate-500 dark:text-neutral-400">{description}</p>}
          </div>
          {/*
            A phone has no Escape key, and the backdrop here does not dismiss.
            Every dialog but one happens to carry a Cancel button in its
            footer, so this was survivable on a desktop and a trap on a phone:
            open the one without a footer and there is no way out but reloading
            the page. A close control belongs on the dialog rather than on the
            goodwill of each caller to supply one.
          */}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="-m-1.5 shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 [@media(pointer:coarse)]:m-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 dark:text-neutral-500 dark:hover:bg-neutral-800 dark:hover:text-neutral-300"
          >
            <svg viewBox="0 0 24 24" className="mx-auto h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2}>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        {/*
          Flex rather than a fixed 65vh. On a phone the viewport shrinks when
          the keyboard opens, and a body measured against the whole screen then
          scrolls inside a box taller than what is left -- the field being
          typed into ends up under the keyboard with no way to reach it.
        */}
        <div
          ref={body}
          tabIndex={stuck ? 0 : undefined}
          className={cx(
            'min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4',
            // A table wants to be read as a table: at 65vh a twenty-row
            // dialog shows eleven of them, and what is off the bottom is
            // exactly what somebody opened this to look at.
            size === 'wider' ? 'sm:max-h-[78vh]' : 'sm:max-h-[65vh]',
          )}
        >
          {children}
        </div>
        {footer && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 px-5 py-3 dark:border-neutral-800">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * What went wrong, in the words of whoever has to fix it.
 *
 * A rejected form used to render "Validation failed" and stop there, which
 * tells somebody that one of the fifteen boxes in front of them is wrong and
 * nothing else. When the server names the fields -- it almost always does --
 * they are listed, one line each.
 */
export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  const problems = problemsIn(error);
  const headline = headlineFor(error, problems.length);

  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300">
      <p className={problems.length ? 'font-medium' : undefined}>{headline}</p>
      {problems.length > 0 && (
        <ul className="mt-1.5 list-disc space-y-1 pl-5">
          {problems.map((p) => (
            <li key={p.field}>{p.text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ toasts ---

type ToastAction = { label: string; onClick: () => void };
type Toast = { id: number; message: string; tone: Tone; action?: ToastAction };
const ToastContext = createContext<(message: string, tone?: Tone, action?: ToastAction) => void>(() => {});
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const onChat = useLocation().pathname.startsWith('/chat');

  const push = (message: string, tone: Tone = 'good', action?: ToastAction) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, message, tone, action }]);
    // Longer where there is something to press.
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), action ? 8000 : 4000);
  };

  return (
    <ToastContext.Provider value={push}>
      {children}
      {/* Chat has its Send button in the bottom corner, and what it says about 911. */}
      <div role="status" className={cx('pointer-events-none fixed right-4 z-100 flex flex-col gap-2', onChat ? 'top-16' : 'bottom-4')}>
        {toasts.map((t) => (
          <div
            key={t.id}
            className={cx(
              'pointer-events-auto flex items-center gap-2 rounded-lg border px-4 py-2.5 text-sm shadow-lg',
              'border-slate-200 bg-white text-slate-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100',
            )}
          >
            <StatusDot tone={t.tone} />
            {t.message}
            {t.action && (
              <button
                type="button"
                className="ml-1 rounded font-medium text-brand-700 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:text-brand-300"
                onClick={() => {
                  setToasts((all) => all.filter((x) => x.id !== t.id));
                  t.action!.onClick();
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ---------------------------------------------------------------- loading ---

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx('animate-pulse rounded-md bg-slate-200 dark:bg-neutral-800', className)} />;
}

export function LoadingBlock({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 px-5 py-12 text-sm text-slate-500 dark:text-neutral-400">
      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-300 border-t-brand-600" />
      {label}…
    </div>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="px-5 py-14 text-center">
      <p className="text-sm font-medium text-slate-700 dark:text-neutral-200">{title}</p>
      {hint && <p className="mx-auto mt-1 max-w-md text-sm text-slate-500 dark:text-neutral-400">{hint}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

/**
 * A password field with a generator beside it.
 *
 * Offered, never imposed. Somebody setting up a phone for a person standing
 * next to them often wants a password they choose and can say out loud, and a
 * field that generated one on its own would be fighting them. So the button
 * is there and does nothing until pressed.
 *
 * Shown in clear rather than masked, deliberately. This is a password being
 * *handed over* -- it has to be read off the screen and typed somewhere else,
 * and masking it only means somebody pastes it into a text file to see what
 * they just made. The moment it matters is the moment before it is delivered.
 */
export function PasswordField({
  value, onChange, label = 'Password', hint, error, required, autoComplete = 'new-password',
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  autoComplete?: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // A clipboard the browser will not give us is not worth an error: the
      // value is on screen and can be selected.
    }
  };

  return (
    <Field
      label={label}
      error={error}
      hint={hint ?? (required ? 'At least 12 characters' : 'Leave blank to keep the current one')}
    >
      <div className="flex gap-1.5">
        <Input
          value={value}
          autoComplete={autoComplete}
          onChange={(e) => onChange(e.target.value)}
          className="font-mono"
          placeholder={required ? '' : '••••••••'}
        />
        <Button type="button" onClick={() => onChange(generatePassword())} title="Generate a password">
          Generate
        </Button>
        {value && (
          <Button type="button" onClick={copy} title="Copy to clipboard">
            {copied ? 'Copied' : 'Copy'}
          </Button>
        )}
      </div>
    </Field>
  );
}

/**
 * A password somebody will have to read off a screen and type into a handset.
 *
 * No 0/O, 1/l/I, or 5/S: this gets dictated down a phone line and written on a
 * sticky note, and a character somebody cannot tell apart is a support call.
 * Four groups of four, hyphenated, for the same reason -- it is a length
 * people can hold in their head one chunk at a time.
 *
 * 16 characters from a 28-symbol alphabet is about 77 bits, which is far more
 * than a password that gets changed on first sign-in needs, and costs nothing.
 */
export function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint32Array(16);
  crypto.getRandomValues(bytes);
  const chars = [...bytes].map((n) => alphabet[n % alphabet.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

/**
 * A voicemail PIN.
 *
 * Digits only, and its own generator rather than the password one: a handset
 * keypad has no letters, so that alphabet would produce something nobody
 * could enter.
 *
 * Four, because it is entered from memory on a keypad, often by somebody
 * standing in front of a phone that is not theirs. Six is stronger and people
 * write it down, which moves the secret from the switch to a sticky note.
 *
 * That is a real trade and worth naming: four digits is ten thousand guesses,
 * and a mailbox is reachable from any phone in the world. What makes it
 * defensible here is that the PIN is generated rather than chosen -- no more
 * 1234, no birthdays -- and that fail2ban watches the same log the switch
 * writes its failures to. If mailbox guessing ever shows up in that log, the
 * answer is rate limiting on the retrieval menu rather than more digits.
 */
export function generatePin(digits = 4) {
  const bytes = new Uint32Array(digits);
  crypto.getRandomValues(bytes);
  return [...bytes].map((n) => n % 10).join('');
}
