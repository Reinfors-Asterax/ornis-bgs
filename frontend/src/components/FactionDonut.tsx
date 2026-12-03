import { useState } from 'react';
import type { FactionPresence } from '../types';

const COLORS = [
  '#4cc38a',
  '#e0a458',
  '#5b9cf6',
  '#e5484d',
  '#c084fc',
  '#2dd4bf',
  '#f472b6',
  '#948b7e',
];

interface FactionDonutProps {
  factions: FactionPresence[];
  onSelectFaction: (id: number) => void;
}

export function FactionDonut({ factions, onSelectFaction }: FactionDonutProps) {
  const [hoveredId, setHoveredId] = useState<number | null>(null);

  if (factions.length === 0) return null;

  const size = 196;
  const cx = size / 2;
  const cy = size / 2;
  const r = 74;
  const stroke = 20;
  const circumference = 2 * Math.PI * r;

  const total = factions.reduce((acc, f) => acc + Math.max(0, Number(f.influence)), 0) || 1;
  let offset = 0;

  const segments = factions.map((fac, idx) => {
    const share = Math.max(0, Number(fac.influence)) / total;
    const len = share * circumference;
    const seg = {
      fac,
      color: COLORS[idx % COLORS.length],
      pct: Number(fac.influence) * 100,
      dashArray: `${Math.max(0, len - 2)} ${circumference}`,
      dashOffset: -offset,
    };
    offset += len;
    return seg;
  });

  const activeSeg =
    segments.find((s) => s.fac.faction_id === hoveredId) ?? segments[0];

  return (
    <div className="donut-layout">
      <div className="donut-wrap">
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="donut-svg"
          role="img"
          aria-label="Faction influence donut chart"
        >
          <circle
            cx={cx}
            cy={cy}
            r={r}
            fill="none"
            stroke="var(--surface-2)"
            strokeWidth={stroke}
          />
          {segments.map((seg) => {
            const isActive = hoveredId === null || hoveredId === seg.fac.faction_id;
            return (
              <circle
                key={seg.fac.faction_id}
                cx={cx}
                cy={cy}
                r={r}
                fill="none"
                stroke={seg.color}
                strokeWidth={hoveredId === seg.fac.faction_id ? stroke + 4 : stroke}
                strokeDasharray={seg.dashArray}
                strokeDashoffset={seg.dashOffset}
                transform={`rotate(-90 ${cx} ${cy})`}
                opacity={isActive ? 1 : 0.32}
                style={{ cursor: 'pointer', transition: 'opacity 150ms ease, stroke-width 150ms ease' }}
                onMouseEnter={() => setHoveredId(seg.fac.faction_id)}
                onMouseLeave={() => setHoveredId(null)}
                onClick={() => onSelectFaction(seg.fac.faction_id)}
              />
            );
          })}
        </svg>

        <div className="donut-center">
          <span className="donut-pct mono">{activeSeg.pct.toFixed(1)}%</span>
          <span className="donut-name" title={activeSeg.fac.name}>
            {activeSeg.fac.name}
          </span>
        </div>
      </div>

      <div className="donut-list">
        {segments.map((seg) => (
          <button
            key={seg.fac.faction_id}
            type="button"
            className={
              hoveredId === seg.fac.faction_id ? 'donut-row active' : 'donut-row'
            }
            onMouseEnter={() => setHoveredId(seg.fac.faction_id)}
            onMouseLeave={() => setHoveredId(null)}
            onClick={() => onSelectFaction(seg.fac.faction_id)}
          >
            <span className="donut-row-left">
              <span
                className="legend-dot"
                style={{ background: seg.color }}
                aria-hidden="true"
              />
              <span className="donut-row-name">{seg.fac.name}</span>
              {seg.fac.is_native ? (
                <span
                  className="state-pill state-native"
                  style={{ fontSize: '0.68rem', padding: '1px 6px', flexShrink: 0 }}
                  title="Native faction — cannot retreat from this system"
                >
                  Native
                </span>
              ) : null}
              {seg.fac.government === 'Anarchy' ? (
                <span
                  className="state-pill state-warn"
                  style={{ fontSize: '0.68rem', padding: '1px 6px', flexShrink: 0, whiteSpace: 'nowrap' }}
                  title="Anarchy minor faction — eligible target for Pirate Massacre Stacking"
                >
                  Massacre Stacking
                </span>
              ) : null}
            </span>
            <span className="mono donut-row-pct">{seg.pct.toFixed(1)}%</span>
          </button>
        ))}
      </div>
    </div>
  );
}
