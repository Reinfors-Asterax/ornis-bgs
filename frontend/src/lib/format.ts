import type {
  FactionDetail,
  FactionPresence,
  FactionStateTag,
  SystemDetail,
  WatchlistTelemetry,
} from '../types';

export function formatNumber(n: number): string {
  return new Intl.NumberFormat().format(n);
}

export function formatCompactNumber(n: number): string {
  return new Intl.NumberFormat(undefined, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(n);
}

const HAPPINESS_BANDS: Record<string, string> = {
  '$faction_happinessband1;': 'Elated',
  '$faction_happinessband2;': 'Happy',
  '$faction_happinessband3;': 'Discontented',
  '$faction_happinessband4;': 'Unhappy',
  '$faction_happinessband5;': 'Despondent',
};

export function formatHappiness(val: string | undefined | null): string {
  if (!val) return '—';
  const mapped = HAPPINESS_BANDS[val.trim().toLowerCase()];
  return mapped ?? formatEdToken(val);
}

const KNOWN_TOKENS: Record<string, string> = {
  hightech: 'High Tech',
  agri: 'Agriculture',
  extraction: 'Extraction',
  refinery: 'Refinery',
  industrial: 'Industrial',
  terraforming: 'Terraforming',
  tourism: 'Tourism',
  service: 'Service',
  military: 'Military',
  colony: 'Colony',
  damaged: 'Damaged',
  repair: 'Repair',
  rescue: 'Rescue',
  none: 'None',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  anarchy: 'Anarchy',
  lawless: 'Lawless',
};

export function formatEdToken(val: string | undefined | null): string {
  if (!val) return '—';
  let s = val.trim();
  if (!s) return '—';
  if (s.startsWith('$') && s.endsWith(';')) {
    s = s.slice(1, -1);
    s = s.replace(/^(government|economy|SYSTEM_SECURITY|system_security|Faction_HappinessBand)_/i, '');
  }
  const lower = s.toLowerCase();
  if (KNOWN_TOKENS[lower]) return KNOWN_TOKENS[lower];
  s = s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function formatUtcTime(iso: string | undefined | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

export function formatRelativeTime(iso: string | undefined | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';

  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function distanceFromSol(x?: number, y?: number, z?: number): string | null {
  if (x === undefined || y === undefined || z === undefined) return null;
  const dist = Math.sqrt(x * x + y * y + z * z);
  return `${dist.toFixed(2)} Ly from Sol`;
}

export function parseStateTags(raw: FactionStateTag[] | string | null | undefined): string[] {
  if (!raw) return [];
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) =>
      typeof item === 'object' && item && 'State' in item
        ? String((item as FactionStateTag).State)
        : ''
    )
    .filter((s) => s.length > 0 && s !== 'None');
}

export function formatDelta(delta: number | null | undefined): string | null {
  if (delta === null || delta === undefined || Number.isNaN(delta)) return null;
  const pct = delta * 100;
  if (Math.abs(pct) < 0.05) return '0.0%';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

export function isStaleSinceTick(
  updatedAt: string | null | undefined,
  latestTick: string | null | undefined
): boolean {
  if (!updatedAt) return true;
  const uMs = new Date(updatedAt).getTime();
  if (Number.isNaN(uMs)) return true;
  if (latestTick) {
    const tMs = new Date(latestTick).getTime();
    if (!Number.isNaN(tMs)) return uMs < tMs;
  }
  return Date.now() - uMs > 24 * 60 * 60 * 1000;
}

export interface BgsAlert {
  kind: 'expansion' | 'retreat' | 'conflict-risk' | 'stale';
  tone: 'ok' | 'warn' | 'danger';
  label: string;
}

export function getSystemBgsAlerts(
  factions: FactionPresence[],
  updatedAt: string,
  latestTick: string | null | undefined
): BgsAlert[] {
  const alerts: BgsAlert[] = [];

  if (isStaleSinceTick(updatedAt, latestTick)) {
    alerts.push({
      kind: 'stale',
      tone: 'warn',
      label: 'Needs scout jump (pre-tick data)',
    });
  }

  for (const f of factions) {
    const pct = Number(f.influence) * 100;
    if (pct >= 75) {
      alerts.push({
        kind: 'expansion',
        tone: 'ok',
        label: `Expansion threshold: ${f.name} (${pct.toFixed(1)}%)`,
      });
    } else if (!f.is_native && pct > 0 && pct <= 2.5) {
      alerts.push({
        kind: 'retreat',
        tone: 'danger',
        label: `Retreat risk: ${f.name} (${pct.toFixed(1)}%)`,
      });
    }
  }

  // Detect pairs within 3.5% influence of each other (potential war/election)
  const sorted = [...factions].sort((a, b) => Number(b.influence) - Number(a.influence));
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const aPct = Number(a.influence) * 100;
    const bPct = Number(b.influence) * 100;
    if (bPct < 5) continue;
    const gap = aPct - bPct;
    const alreadyInConflict =
      /war|election/i.test(a.state) || /war|election/i.test(b.state);
    if (gap <= 3.5 && !alreadyInConflict) {
      alerts.push({
        kind: 'conflict-risk',
        tone: 'warn',
        label: `Conflict risk: ${a.name} vs ${b.name} (${gap.toFixed(1)}% gap)`,
      });
      break;
    }
  }

  return alerts;
}

export function stateTone(state: string): string {
  const s = state.toLowerCase();
  if (s.includes('war') || s.includes('retreat') || s.includes('famine') || s.includes('bust')) {
    return 'state-pill state-danger';
  }
  if (s.includes('boom') || s.includes('expansion') || s.includes('investment')) {
    return 'state-pill state-ok';
  }
  if (s.includes('election') || s.includes('lockdown') || s.includes('outbreak')) {
    return 'state-pill state-warn';
  }
  return 'state-pill';
}

export function getNextTickWindowStatus(now = new Date()): string {
  const utcH = now.getUTCHours();
  const utcM = now.getUTCMinutes();
  if (utcH >= 14 && utcH < 16) {
    return 'Inside daily tick window (14:00–16:00 UTC)';
  }
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 14, 0, 0)
  );
  if (utcH >= 16) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  const diffMs = Math.max(0, next.getTime() - now.getTime());
  const hrs = Math.floor(diffMs / 3600000);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  return `Next tick window in ${hrs}h ${mins}m (${utcH.toString().padStart(2, '0')}:${utcM
    .toString()
    .padStart(2, '0')} UTC)`;
}

export function formatDiscordSummary(detail: SystemDetail, latestTick?: string | null): string {
  const { system, factions, conflicts } = detail;
  const alerts = getSystemBgsAlerts(factions, system.updated_at, latestTick);
  const lines: string[] = [
    `**${system.name}** — ${system.allegiance ?? 'Independent'} · Pop ${formatNumber(
      system.population
    )}`,
    `Controlling: **${system.controlling_faction ?? 'None'}** · Updated ${formatRelativeTime(
      system.updated_at
    )}`,
    '',
    ...factions.map((f) => {
      const pct = (Number(f.influence) * 100).toFixed(1).padStart(5, ' ');
      const d = formatDelta(f.influence_delta);
      const deltaTxt = d && d !== '0.0%' ? ` (${d})` : '';
      const active = parseStateTags(f.active_states).filter((s) => s !== f.state);
      const pending = parseStateTags(f.pending_states);
      const extraStates = [
        active.length > 0 ? `+${active.join(', ')}` : '',
        pending.length > 0 ? `Pending: ${pending.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const extraTxt = extraStates ? ` [${extraStates}]` : '';
      const nativeTxt = f.is_native ? ' (Native)' : '';
      return `• \`${pct}%\`${deltaTxt} **${f.name}**${nativeTxt} — ${f.state}${extraTxt}`;
    }),
  ];

  if (conflicts.length > 0) {
    lines.push('', '**Active Conflicts**');
    for (const c of conflicts) {
      lines.push(
        `• ${c.war_type} (${c.status}): **${c.faction1_name}** ${c.faction1_won_days}–${c.faction2_won_days} **${c.faction2_name}**`
      );
    }
  }

  if (alerts.length > 0) {
    lines.push('', '**BGS Alerts**');
    for (const a of alerts) {
      lines.push(`• ${a.label}`);
    }
  }

  return lines.join('\n');
}

export function formatFactionDiscordSummary(detail: FactionDetail): string {
  const { faction, summary, systems, conflicts } = detail;
  const lines: string[] = [
    `**${faction.name}** — ${faction.allegiance ?? 'Independent'} · ${formatEdToken(
      faction.government
    )}`,
    `Systems: **${summary.controlled_systems}/${summary.total_systems}** controlled · Avg Inf: **${(
      summary.avg_influence * 100
    ).toFixed(1)}%** · Conflicts: **${summary.active_conflicts}**`,
    '',
    ...systems.slice(0, 12).map((s) => {
      const pct = (Number(s.influence) * 100).toFixed(1).padStart(5, ' ');
      const d = formatDelta(s.influence_delta);
      const deltaTxt = d && d !== '0.0%' ? ` (${d})` : '';
      const ctrl = s.is_controlling ? ' ★' : '';
      return `• \`${pct}%\`${deltaTxt} **${s.system_name}**${ctrl} — ${s.state}`;
    }),
  ];
  if (systems.length > 12) {
    lines.push(`…and ${systems.length - 12} more systems`);
  }
  if (conflicts.length > 0) {
    lines.push('', '**Active Conflicts**');
    for (const c of conflicts) {
      lines.push(
        `• ${c.system_name ?? 'System'} (${c.war_type}): **${c.faction1_name}** ${
          c.faction1_won_days
        }–${c.faction2_won_days} **${c.faction2_name}**`
      );
    }
  }
  return lines.join('\n');
}

export function formatWatchlistDiscordSummary(telemetry: WatchlistTelemetry): string {
  const lines: string[] = [
    `**Ornis Squadron Briefing** — Tick: ${
      telemetry.latestTick ? formatRelativeTime(telemetry.latestTick) : 'Unknown'
    }`,
  ];
  if (telemetry.systems.length > 0) {
    lines.push('', '**Pinned Systems**');
    for (const s of telemetry.systems) {
      const inf =
        s.controlling_influence !== null
          ? `${(s.controlling_influence * 100).toFixed(1)}%`
          : '—';
      const stale = isStaleSinceTick(s.updated_at, telemetry.latestTick) ? ' [STALE]' : '';
      const conf = s.conflict_count > 0 ? ` · ⚔ ${s.conflict_count}` : '';
      lines.push(
        `• **${s.name}** — ${s.controlling_faction ?? 'Uncontrolled'} (\`${inf}\`, ${
          s.controlling_state ?? 'None'
        })${conf}${stale}`
      );
    }
  }
  if (telemetry.factions.length > 0) {
    lines.push('', '**Pinned Factions**');
    for (const f of telemetry.factions) {
      const conf = f.conflict_count > 0 ? ` · ⚔ ${f.conflict_count}` : '';
      lines.push(
        `• **${f.name}** — ${f.controlled_systems}/${f.system_count} controlled · Avg \`${(
          f.avg_influence * 100
        ).toFixed(1)}%\`${conf}`
      );
    }
  }
  return lines.join('\n');
}
