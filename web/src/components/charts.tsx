import { useId, useMemo, useState, type ReactNode } from 'react';
import { Card, cx } from './ui';

/**
 * Small SVG chart set. Colours come from the validated palette exposed as
 * CSS variables (--series-1..3), so light and dark are each stepped for
 * their own surface rather than flipped.
 */
export const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];

type Point = Record<string, any>;
type SeriesDef = { key: string; label: string; color?: string };

const PAD = { top: 16, right: 16, bottom: 26, left: 44 };

function niceMax(value: number) {
  if (value <= 5) return 5;
  const mag = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / mag) * mag;
}

const shortNum = (n: number) =>
  Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k` : String(Math.round(n));

// ------------------------------------------------------------- line chart ---

export function LineChart({
  data, series, x, height = 220, formatValue = shortNum, formatX,
}: {
  data: Point[];
  series: SeriesDef[];
  x: string;
  height?: number;
  formatValue?: (n: number) => string;
  formatX?: (v: string) => string;
}) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  const width = 720;

  const { max, points } = useMemo(() => {
    const max = niceMax(Math.max(1, ...data.flatMap((d) => series.map((s) => Number(d[s.key]) || 0))));
    const innerW = width - PAD.left - PAD.right;
    const innerH = height - PAD.top - PAD.bottom;
    const step = data.length > 1 ? innerW / (data.length - 1) : 0;
    const points = data.map((d, i) => ({
      d,
      cx: PAD.left + i * step,
      values: series.map((s) => ({
        key: s.key,
        value: Number(d[s.key]) || 0,
        cy: PAD.top + innerH - ((Number(d[s.key]) || 0) / max) * innerH,
      })),
    }));
    return { max, points };
  }, [data, series, height]);

  if (!data.length) {
    return <div className="px-5 py-12 text-center text-sm text-slate-500 dark:text-neutral-400">No call data yet</div>;
  }

  const innerH = height - PAD.top - PAD.bottom;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const active = hover !== null ? points[hover] : null;

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        style={{ height }}
        role="img"
        aria-label={`Trend of ${series.map((s) => s.label).join(' and ')}`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - rect.left) / rect.width) * width;
          const step = points.length > 1 ? points[1].cx - points[0].cx : 1;
          const idx = Math.round((px - PAD.left) / step);
          setHover(Math.max(0, Math.min(points.length - 1, idx)));
        }}
      >
        {/* recessive grid */}
        {ticks.map((t) => (
          <g key={t}>
            <line
              x1={PAD.left} x2={width - PAD.right}
              y1={PAD.top + innerH * (1 - t)} y2={PAD.top + innerH * (1 - t)}
              stroke="var(--chart-grid)" strokeWidth={1}
            />
            <text
              x={PAD.left - 8} y={PAD.top + innerH * (1 - t) + 4}
              textAnchor="end" fontSize={10} fill="var(--chart-ink-muted)" className="tnum"
            >
              {formatValue(max * t)}
            </text>
          </g>
        ))}

        {series.map((s, si) => {
          const color = s.color ?? SERIES[si % SERIES.length];
          const path = points
            .map((p, i) => `${i === 0 ? 'M' : 'L'}${p.cx.toFixed(1)},${p.values[si].cy.toFixed(1)}`)
            .join(' ');
          const area = `${path} L${points.at(-1)!.cx},${PAD.top + innerH} L${points[0].cx},${PAD.top + innerH} Z`;
          return (
            <g key={s.key}>
              {series.length === 1 && (
                <>
                  <defs>
                    <linearGradient id={`${id}-fill-${si}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={color} stopOpacity={0.22} />
                      <stop offset="100%" stopColor={color} stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <path d={area} fill={`url(#${id}-fill-${si})`} />
                </>
              )}
              <path d={path} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            </g>
          );
        })}

        {active && (
          <g>
            <line
              x1={active.cx} x2={active.cx} y1={PAD.top} y2={PAD.top + innerH}
              stroke="var(--chart-ink-muted)" strokeWidth={1} strokeDasharray="3 3"
            />
            {active.values.map((v, si) => (
              // 2px surface ring keeps overlapping markers separable
              <circle
                key={v.key} cx={active.cx} cy={v.cy} r={4.5}
                fill={series[si].color ?? SERIES[si % SERIES.length]}
                stroke="var(--surface-1)" strokeWidth={2}
              />
            ))}
          </g>
        )}

        {/* x labels: first, middle, last only -- never one per point */}
        {[0, Math.floor(points.length / 2), points.length - 1]
          .filter((i, idx, arr) => arr.indexOf(i) === idx && points[i])
          .map((i) => (
            <text
              key={i} x={points[i].cx} y={height - 8}
              textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'}
              fontSize={10} fill="var(--chart-ink-muted)"
            >
              {formatX ? formatX(points[i].d[x]) : points[i].d[x]}
            </text>
          ))}
      </svg>

      {active && (
        <div
          className="pointer-events-none absolute top-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
          style={{
            left: `${Math.min(78, Math.max(2, ((active.cx - PAD.left) / (width - PAD.left - PAD.right)) * 100))}%`,
          }}
        >
          <div className="mb-1 font-medium text-slate-900 dark:text-neutral-100">
            {formatX ? formatX(active.d[x]) : active.d[x]}
          </div>
          {active.values.map((v, si) => (
            <div key={v.key} className="flex items-center gap-2 text-slate-600 dark:text-neutral-300">
              <span
                className="h-2 w-2 rounded-full"
                style={{ background: series[si].color ?? SERIES[si % SERIES.length] }}
              />
              <span>{series[si].label}</span>
              <span className="tnum ml-auto font-medium text-slate-900 dark:text-neutral-100">
                {formatValue(v.value)}
              </span>
            </div>
          ))}
        </div>
      )}

      {series.length > 1 && <Legend series={series} />}
    </div>
  );
}

// -------------------------------------------------------------- bar chart ---

export function BarChart({
  data, series, x, height = 220, formatValue = shortNum, formatX,
}: {
  data: Point[];
  series: SeriesDef[];
  x: string;
  height?: number;
  formatValue?: (n: number) => string;
  formatX?: (v: string) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 720;
  const innerW = width - PAD.left - PAD.right;
  const innerH = height - PAD.top - PAD.bottom;

  if (!data.length) {
    return <div className="px-5 py-12 text-center text-sm text-slate-500 dark:text-neutral-400">No data yet</div>;
  }

  const max = niceMax(Math.max(1, ...data.flatMap((d) => series.map((s) => Number(d[s.key]) || 0))));
  const slot = innerW / data.length;
  const barW = Math.min(26, (slot - 8) / series.length);
  const ticks = [0, 0.5, 1];

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full" style={{ height }} role="img"
        aria-label={`${series.map((s) => s.label).join(' versus ')} by period`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={width - PAD.right} y1={PAD.top + innerH * (1 - t)} y2={PAD.top + innerH * (1 - t)}
              stroke="var(--chart-grid)" strokeWidth={1} />
            <text x={PAD.left - 8} y={PAD.top + innerH * (1 - t) + 4} textAnchor="end" fontSize={10}
              fill="var(--chart-ink-muted)" className="tnum">
              {formatValue(max * t)}
            </text>
          </g>
        ))}

        {data.map((d, i) => (
          <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
            {/* generous hit target, larger than the bars themselves */}
            <rect x={PAD.left + i * slot} y={PAD.top} width={slot} height={innerH} fill="transparent" />
            {series.map((s, si) => {
              const value = Number(d[s.key]) || 0;
              const h = Math.max(value > 0 ? 3 : 0, (value / max) * innerH);
              const groupW = barW * series.length + 2 * (series.length - 1);
              const bx = PAD.left + i * slot + (slot - groupW) / 2 + si * (barW + 2);
              return (
                <rect
                  key={s.key} x={bx} y={PAD.top + innerH - h} width={barW} height={h}
                  rx={4} ry={4}
                  fill={s.color ?? SERIES[si % SERIES.length]}
                  opacity={hover === null || hover === i ? 1 : 0.45}
                />
              );
            })}
          </g>
        ))}

        {[0, data.length - 1].filter((i, idx, a) => a.indexOf(i) === idx).map((i) => (
          <text key={i} x={PAD.left + i * slot + slot / 2} y={height - 8}
            textAnchor={i === 0 ? 'start' : 'end'} fontSize={10} fill="var(--chart-ink-muted)">
            {formatX ? formatX(data[i][x]) : data[i][x]}
          </text>
        ))}
      </svg>

      {hover !== null && (
        <div
          className="pointer-events-none absolute top-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
          style={{ left: `${Math.min(76, ((hover * slot) / width) * 100 + 6)}%` }}
        >
          <div className="mb-1 font-medium text-slate-900 dark:text-neutral-100">
            {formatX ? formatX(data[hover][x]) : data[hover][x]}
          </div>
          {series.map((s, si) => (
            <div key={s.key} className="flex items-center gap-2 text-slate-600 dark:text-neutral-300">
              <span className="h-2 w-2 rounded-full" style={{ background: s.color ?? SERIES[si % SERIES.length] }} />
              <span>{s.label}</span>
              <span className="tnum ml-auto font-medium text-slate-900 dark:text-neutral-100">
                {formatValue(Number(data[hover][s.key]) || 0)}
              </span>
            </div>
          ))}
        </div>
      )}

      {series.length > 1 && <Legend series={series} />}
    </div>
  );
}

/** Identity is never colour-alone: swatch + written label, always present. */
function Legend({ series }: { series: SeriesDef[] }) {
  return (
    <div className="mt-1 flex flex-wrap items-center gap-4 px-4 pb-1">
      {series.map((s, i) => (
        <span key={s.key} className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-neutral-400">
          <span className="h-2 w-2 rounded-full" style={{ background: s.color ?? SERIES[i % SERIES.length] }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

// -------------------------------------------------------------- stat tile ---

export function StatTile({
  label, value, sub, tone, icon,
}: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'good' | 'warning' | 'critical'; icon?: ReactNode }) {
  const toneClass = {
    good: 'text-emerald-600 dark:text-emerald-400',
    warning: 'text-amber-600 dark:text-amber-400',
    critical: 'text-red-600 dark:text-red-400',
  };
  return (
    // Tighter on a phone, where these sit two to a row and each has about
    // 180px to work with. The label is the part that suffers -- "ASSIGNED BUT
    // SILENT" at 12px wraps to three lines and pushes the number it describes
    // off the bottom of the tile -- so it drops a step there and returns to
    // full size the moment there is room.
    <Card className="p-3 sm:p-4">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[10px] font-medium tracking-wide text-slate-500 uppercase sm:text-xs dark:text-neutral-400">
          {label}
        </p>
        {icon && <span className="text-slate-400 dark:text-neutral-500">{icon}</span>}
      </div>
      <p
        className={cx(
          'tnum mt-1.5 text-xl font-semibold text-slate-900 sm:mt-2 sm:text-2xl dark:text-neutral-50',
          tone && toneClass[tone],
        )}
      >
        {value}
      </p>
      {sub && <p className="mt-1 text-[11px] text-slate-500 sm:text-xs dark:text-neutral-400">{sub}</p>}
    </Card>
  );
}

/** Usage against an allowance -- a meter, not a chart. */
export function Meter({
  label, value, max, formatValue = (n: number) => String(n), caption,
}: { label: string; value: number; max: number; formatValue?: (n: number) => string; caption?: ReactNode }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const over = max > 0 && value > max;
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-slate-600 dark:text-neutral-300">{label}</span>
        <span className="tnum text-xs text-slate-500 dark:text-neutral-400">
          {formatValue(value)} {max > 0 && <>/ {formatValue(max)}</>}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-neutral-800">
        <div
          className="h-full rounded-full transition-all"
          style={{ width: `${max > 0 ? pct : 100}%`, background: over ? 'var(--status-warning)' : 'var(--series-1)' }}
        />
      </div>
      {caption && <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">{caption}</p>}
    </div>
  );
}
