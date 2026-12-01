import type { FactionStateTag, SystemDetail } from '../types';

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
    .map((item) => (typeof item === 'object' && item && 'State' in item ? String((item as FactionStateTag).State) : ''))
    .filter((s) => s.length > 0 && s !== 'None');
}

export function getNextTickWindowStatus(now = new Date()): string {
  const utcH = now.getUTCHours();
  const utcM = now.getUTCMinutes();
  if (utcH >= 14 && utcH < 16) {
    return 'Inside daily tick window (14:00–16:00 UTC)';
  }
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 14, 0, 0));
  if (utcH >= 16) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  const diffMs = Math.max(0, next.getTime() - now.getTime());
  const hrs = Math.floor(diffMs / 3600000);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  return `Next tick window in ${hrs}h ${mins}m (${utcH.toString().padStart(2, '0')}:${utcM.toString().padStart(2, '0')} UTC)`;
}

export function formatDiscordSummary(detail: SystemDetail): string {
  const { system, factions, conflicts } = detail;
  const lines: string[] = [
    `**${system.name}** — ${system.allegiance ?? 'Independent'} · Pop ${formatNumber(system.population)}`,
    `Controlling: **${system.controlling_faction ?? 'None'}**`,
    '',
    ...factions.map((f) => {
      const pct = (Number(f.influence) * 100).toFixed(1).padStart(5, ' ');
      const pending = parseStateTags(f.pending_states);
      const pendingTxt = pending.length > 0 ? ` (Pending: ${pending.join(', ')})` : '';
      return `• \`${pct}%\` **${f.name}** — ${f.state}${pendingTxt}`;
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

  return lines.join('\n');
}
