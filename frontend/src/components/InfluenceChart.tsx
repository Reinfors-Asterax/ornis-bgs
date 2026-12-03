import { useEffect, useMemo, useState } from 'react';
import type { HistoryPoint } from '../types';

const SERIES_COLORS = [
  '#4cc38a',
  '#e0a458',
  '#5b9cf6',
  '#e5484d',
  '#c084fc',
  '#2dd4bf',
  '#f472b6',
  '#948b7e',
];

type RangeDays = 7 | 14 | 30;
type ScaleMode = 'auto' | 'full';

interface InfluenceChartProps {
  history: HistoryPoint[];
  ticks?: string[];
  title?: string;
  emptyMessage?: string;
}

function formatAxisTime(ms: number, sameDay: boolean): string {
  const d = new Date(ms);
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function InfluenceChart({
  history,
  ticks = [],
  title = 'Influence trend',
  emptyMessage = 'Influence trend chart will appear after at least two snapshots are recorded.',
}: InfluenceChartProps) {
  const [rangeDays, setRangeDays] = useState<RangeDays>(30);
  const [scaleMode, setScaleMode] = useState<ScaleMode>('auto');
  const [soloKey, setSoloKey] = useState<string | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    setSoloKey(null);
    setHoverIdx(null);
  }, [history]);

  const chart = useMemo(() => {
    if (history.length < 2) return null;

    const cutoffMs = Date.now() - rangeDays * 24 * 60 * 60 * 1000;
    const parsed = history.map((h) => ({
      ...h,
      t: new Date(h.recorded_at).getTime(),
      key: h.faction_id !== undefined ? `f:${h.faction_id}` : `s:${h.system_address ?? ''}`,
      label: h.name ?? h.system_name ?? 'Unknown',
    }));

    const filtered = parsed.filter((h) => h.t >= cutoffMs);
    const source = filtered.length >= 2 ? filtered : parsed;

    const uniqueTimes = Array.from(new Set(source.map((h) => h.t))).sort((a, b) => a - b);
    if (uniqueTimes.length < 2) return null;

    const minT = uniqueTimes[0];
    const maxT = uniqueTimes[uniqueTimes.length - 1];
    const spanT = Math.max(maxT - minT, 1);
    const sameDay = new Date(minT).toDateString() === new Date(maxT).toDateString();

    const bySeries = new Map<string, { label: string; points: { t: number; inf: number }[] }>();
    for (const h of source) {
      const inf = Number(h.influence) * 100;
      const entry = bySeries.get(h.key);
      if (entry) {
        entry.points.push({ t: h.t, inf });
      } else {
        bySeries.set(h.key, { label: h.label, points: [{ t: h.t, inf }] });
      }
    }

    const rawSeries = Array.from(bySeries.entries()).map(([key, data], idx) => {
      const sorted = data.points.sort((a, b) => a.t - b.t);
      return {
        key,
        name: data.label,
        color: SERIES_COLORS[idx % SERIES_COLORS.length],
        points: sorted,
      };
    });

    const visibleForScale =
      soloKey !== null ? rawSeries.filter((s) => s.key === soloKey) : rawSeries;
    const activeForScale = visibleForScale.length > 0 ? visibleForScale : rawSeries;

    let minY = 0;
    let maxY = 100;
    if (scaleMode === 'auto') {
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of activeForScale) {
        for (const p of s.points) {
          if (p.inf < lo) lo = p.inf;
          if (p.inf > hi) hi = p.inf;
        }
      }
      const spread = Math.max(hi - lo, 1);
      const pad = Math.max(spread * 0.18, 0.5);
      minY = Math.max(0, Math.floor((lo - pad) * 2) / 2);
      maxY = Math.min(100, Math.ceil((hi + pad) * 2) / 2);
      if (maxY - minY < 1) {
        minY = Math.max(0, minY - 0.5);
        maxY = Math.min(100, maxY + 0.5);
      }
    }

    const width = 960;
    const height = 260;
    const padL = 48;
    const padR = 16;
    const padT = 16;
    const padB = 30;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const ySpan = Math.max(maxY - minY, 0.1);

    const toX = (t: number) => padL + ((t - minT) / spanT) * plotW;
    const toY = (val: number) =>
      padT + (1 - Math.max(0, Math.min(1, (val - minY) / ySpan))) * plotH;

    const series = rawSeries.map((s) => {
      const pts = s.points;
      let d = '';
      for (let i = 0; i < pts.length; i++) {
        const x = toX(pts[i].t);
        const y = toY(pts[i].inf);
        if (i === 0) {
          d = `M ${x.toFixed(1)} ${y.toFixed(1)}`;
        } else {
          d += ` H ${x.toFixed(1)} V ${y.toFixed(1)}`;
        }
      }
      const last = pts[pts.length - 1];
      if (last && last.t < maxT) {
        d += ` H ${toX(maxT).toFixed(1)}`;
      }

      const getAtTime = (targetT: number) => {
        let curIdx = -1;
        for (let i = 0; i < pts.length; i++) {
          if (pts[i].t <= targetT) curIdx = i;
          else break;
        }
        if (curIdx < 0) return null;
        const cur = pts[curIdx];
        const prev = curIdx > 0 ? pts[curIdx - 1] : null;
        return {
          inf: cur.inf,
          delta: prev ? cur.inf - prev.inf : 0,
          x: toX(targetT),
          y: toY(cur.inf),
        };
      };

      const firstVal = pts[0]?.inf ?? 0;
      const lastVal = last?.inf ?? 0;

      return {
        ...s,
        pathD: d,
        totalDelta: lastVal - firstVal,
        latestInf: lastVal,
        getAtTime,
      };
    });

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => {
      const val = minY + frac * ySpan;
      return { val, y: toY(val) };
    });

    const xTicks = [0, 0.33, 0.66, 1].map((frac) => {
      const t = minT + frac * spanT;
      return { x: toX(t), label: formatAxisTime(t, sameDay) };
    });

    const tickMarkers = ticks
      .map((iso) => new Date(iso).getTime())
      .filter((t) => !Number.isNaN(t) && t > minT && t < maxT)
      .map((t) => ({ t, x: toX(t) }));

    return {
      width,
      height,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      minT,
      maxT,
      spanT,
      uniqueTimes,
      series,
      yTicks,
      xTicks,
      tickMarkers,
    };
  }, [history, ticks, rangeDays, scaleMode, soloKey]);

  if (!chart) {
    return (
      <p className="muted" style={{ fontSize: '0.84rem', margin: 0 }}>
        {emptyMessage}
      </p>
    );
  }

  const activeTime = hoverIdx !== null ? chart.uniqueTimes[hoverIdx] : null;
  const activeX =
    activeTime !== null
      ? chart.padL + ((activeTime - chart.minT) / chart.spanT) * chart.plotW
      : null;

  function handlePointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (!chart) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * chart.width;
    const ratio = Math.max(0, Math.min(1, (relX - chart.padL) / chart.plotW));
    const targetT = chart.minT + ratio * chart.spanT;

    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < chart.uniqueTimes.length; i++) {
      const diff = Math.abs(chart.uniqueTimes[i] - targetT);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    setHoverIdx(bestIdx);
  }

  return (
    <div className="chart-container">
      <div className="chart-toolbar">
        <div>
          <span className="chart-title">{title}</span>
          <span className="mono muted" style={{ fontSize: '0.76rem', marginInlineStart: '10px' }}>
            {activeTime !== null
              ? new Date(activeTime).toLocaleString()
              : soloKey !== null
                ? 'Click item again to show all'
                : 'Click below to isolate · scrub chart to inspect'}
          </span>
        </div>

        <div className="chart-controls">
          <div className="chart-btn-group" role="group" aria-label="Y-axis scale">
            <button
              type="button"
              className="filter-chip"
              aria-pressed={scaleMode === 'auto'}
              onClick={() => setScaleMode('auto')}
            >
              Auto zoom
            </button>
            <button
              type="button"
              className="filter-chip"
              aria-pressed={scaleMode === 'full'}
              onClick={() => setScaleMode('full')}
            >
              0–100%
            </button>
          </div>

          <div className="chart-btn-group" role="group" aria-label="Time range">
            {([7, 14, 30] as const).map((d) => (
              <button
                key={d}
                type="button"
                className="filter-chip"
                aria-pressed={rangeDays === d}
                onClick={() => setRangeDays(d)}
              >
                {d}d
              </button>
            ))}
          </div>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${chart.width} ${chart.height}`}
        className="chart-svg-wide"
        style={{ touchAction: 'pan-y' }}
        role="img"
        aria-label={title}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerMove}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {chart.yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={chart.padL}
              y1={tick.y}
              x2={chart.width - chart.padR}
              y2={tick.y}
              stroke="currentColor"
              strokeOpacity="0.1"
              strokeWidth="1"
            />
            <text
              x={chart.padL - 8}
              y={tick.y + 3.5}
              textAnchor="end"
              fontSize="11"
              fill="currentColor"
              fillOpacity="0.55"
            >
              {tick.val.toFixed(tick.val % 1 === 0 ? 0 : 1)}%
            </text>
          </g>
        ))}

        {chart.tickMarkers.map((tm) => (
          <line
            key={tm.t}
            x1={tm.x}
            y1={chart.padT}
            x2={tm.x}
            y2={chart.height - chart.padB}
            stroke="var(--accent)"
            strokeOpacity="0.22"
            strokeDasharray="2 4"
            strokeWidth="1"
          />
        ))}

        {activeX !== null ? (
          <line
            x1={activeX}
            y1={chart.padT}
            x2={activeX}
            y2={chart.height - chart.padB}
            stroke="currentColor"
            strokeOpacity="0.32"
            strokeDasharray="4 3"
            strokeWidth="1"
          />
        ) : null}

        {chart.series.map((s) => {
          const dimmed = soloKey !== null && soloKey !== s.key;
          const activePt = activeTime !== null ? s.getAtTime(activeTime) : null;
          return (
            <g key={s.key} opacity={dimmed ? 0.14 : 1}>
              <path
                d={s.pathD}
                fill="none"
                stroke={s.color}
                strokeWidth={soloKey === s.key ? 2.6 : 2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {activePt && !dimmed ? (
                <circle
                  cx={activePt.x}
                  cy={activePt.y}
                  r="4.5"
                  fill={s.color}
                  stroke="var(--surface)"
                  strokeWidth="2"
                />
              ) : null}
            </g>
          );
        })}

        {chart.xTicks.map((tick, idx) => (
          <text
            key={idx}
            x={tick.x}
            y={chart.height - 6}
            textAnchor={idx === 0 ? 'start' : idx === chart.xTicks.length - 1 ? 'end' : 'middle'}
            fontSize="11"
            fill="currentColor"
            fillOpacity="0.55"
          >
            {tick.label}
          </text>
        ))}
      </svg>

      <div className="chart-legend-interactive">
        {chart.series.map((s) => {
          const isSolo = soloKey === s.key;
          const dimmed = soloKey !== null && !isSolo;
          const snap = activeTime !== null ? s.getAtTime(activeTime) : null;
          const val = snap ? snap.inf : s.latestInf;
          const delta = snap ? snap.delta : s.totalDelta;
          const hasDelta = Math.abs(delta) >= 0.05;
          const deltaStr = hasDelta ? `${delta > 0 ? '+' : ''}${delta.toFixed(1)}%` : null;

          return (
            <button
              key={s.key}
              type="button"
              className={isSolo ? 'legend-pill active' : 'legend-pill'}
              style={{ opacity: dimmed ? 0.4 : 1 }}
              onClick={() => setSoloKey((prev) => (prev === s.key ? null : s.key))}
            >
              <span className="legend-dot" style={{ background: s.color }} aria-hidden="true" />
              <span>{s.name}</span>
              <span className="mono" style={{ fontWeight: 500 }}>
                {val.toFixed(1)}%
              </span>
              {deltaStr ? (
                <span
                  className="mono"
                  style={{
                    fontSize: '0.74rem',
                    color: delta > 0 ? 'var(--ok)' : 'var(--err)',
                  }}
                >
                  {deltaStr}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
