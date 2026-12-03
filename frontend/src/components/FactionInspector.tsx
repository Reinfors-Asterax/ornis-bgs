import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  ArrowUpDown,
  Check,
  ExternalLink,
  Globe,
  Link2,
  MessageSquare,
  Pin,
  Radar,
  Swords,
} from 'lucide-react';
import type { ExpansionTarget, FactionDetail, HistoryPoint, MassacreHub } from '../types';
import {
  formatCompactNumber,
  formatDelta,
  formatEdToken,
  formatFactionDiscordSummary,
  formatHappiness,
  formatNumber,
  formatRelativeTime,
  formatUtcTime,
  parseStateTags,
  stateTone,
} from '../lib/format';
import { InfluenceChart } from './InfluenceChart';

type FactionTab = 'overview' | 'systems' | 'conflicts' | 'massacre';
type SystemSortKey = 'influence' | 'delta' | 'name' | 'updated';

interface FactionInspectorProps {
  detail: FactionDetail;
  backLabel?: string | null;
  onBack?: () => void;
  isWatched: boolean;
  onToggleWatch: (id: number, name: string) => void;
  onSelectSystem: (address: string) => void;
}

const factionHistoryCache = new Map<
  number,
  { history: HistoryPoint[]; ticks: string[]; expiresAt: number }
>();

export function FactionInspector({
  detail,
  backLabel,
  onBack,
  isWatched,
  onToggleWatch,
  onSelectSystem,
}: FactionInspectorProps) {
  const [tab, setTab] = useState<FactionTab>('overview');
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [ticks, setTicks] = useState<string[]>([]);
  const [sortKey, setSortKey] = useState<SystemSortKey>('influence');
  const [sortAsc, setSortAsc] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedDiscord, setCopiedDiscord] = useState(false);
  const [expOpen, setExpOpen] = useState(false);
  const [expTargets, setExpTargets] = useState<ExpansionTarget[]>([]);
  const [expLoading, setExpLoading] = useState(false);
  const [massacreRows, setMassacreRows] = useState<MassacreHub[]>([]);
  const [massacreLoading, setMassacreLoading] = useState(false);
  const [massacreLoaded, setMassacreLoaded] = useState(false);

  const factionId = detail.faction.id;
  const isAnarchy = detail.faction.government === 'Anarchy';
  const primarySystemName = detail.faction.home_system_name || detail.systems[0]?.system_name || '';

  useEffect(() => {
    setExpOpen(false);
    setExpTargets([]);
    setMassacreRows([]);
    setMassacreLoaded(false);
  }, [factionId]);

  useEffect(() => {
    if (tab !== 'massacre' || !isAnarchy || !primarySystemName || massacreLoaded) return;
    let active = true;
    setMassacreLoading(true);
    fetch(`/api/systems/massacre?near=${encodeURIComponent(primarySystemName)}&radius=15&limit=25`)
      .then((res) => (res.ok ? (res.json() as Promise<{ data?: MassacreHub[] }>) : { data: [] }))
      .then((json) => {
        if (!active) return;
        const presentAddrs = new Set(detail.systems.map((s) => s.system_address));
        const filtered = (json.data ?? []).filter(
          (h) =>
            presentAddrs.has(h.target_system.system_address) ||
            h.target_system.name === primarySystemName
        );
        setMassacreRows(filtered);
        setMassacreLoaded(true);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setMassacreLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tab, isAnarchy, primarySystemName, massacreLoaded, detail.systems]);

  async function toggleExpansionPredictor() {
    const next = !expOpen;
    setExpOpen(next);
    if (next && expTargets.length === 0 && !expLoading) {
      setExpLoading(true);
      try {
        const res = await fetch(`/api/factions/${factionId}/expansion-targets`);
        if (res.ok) {
          const json = (await res.json()) as { data?: ExpansionTarget[] };
          setExpTargets(json.data ?? []);
        }
      } finally {
        setExpLoading(false);
      }
    }
  }

  useEffect(() => {
    setTab('overview');
    const cached = factionHistoryCache.get(factionId);
    if (cached && Date.now() < cached.expiresAt) {
      setHistory(cached.history);
      setTicks(cached.ticks);
      return;
    }

    const controller = new AbortController();
    fetch(`/api/factions/${factionId}/history?days=30`, { signal: controller.signal })
      .then((res) =>
        res.ok
          ? (res.json() as Promise<{ data: HistoryPoint[]; ticks: string[] }>)
          : { data: [], ticks: [] }
      )
      .then((json) => {
        setHistory(json.data);
        setTicks(json.ticks ?? []);
        if (factionHistoryCache.size > 40) factionHistoryCache.clear();
        factionHistoryCache.set(factionId, {
          history: json.data,
          ticks: json.ticks ?? [],
          expiresAt: Date.now() + 30000,
        });
      })
      .catch(() => {
        // Ignore abort/network errors
      });

    return () => controller.abort();
  }, [factionId]);

  const sortedSystems = useMemo(() => {
    const copy = [...detail.systems];
    copy.sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'name') cmp = a.system_name.localeCompare(b.system_name);
      else if (sortKey === 'delta') {
        cmp = Number(a.influence_delta ?? 0) - Number(b.influence_delta ?? 0);
      } else if (sortKey === 'updated') {
        cmp = new Date(a.updated_at).getTime() - new Date(b.updated_at).getTime();
      } else {
        cmp = Number(a.influence) - Number(b.influence);
      }
      return sortAsc ? cmp : -cmp;
    });
    return copy;
  }, [detail.systems, sortKey, sortAsc]);

  function toggleSort(nextKey: SystemSortKey) {
    if (sortKey === nextKey) setSortAsc((prev) => !prev);
    else {
      setSortKey(nextKey);
      setSortAsc(nextKey === 'name');
    }
  }

  async function copyShareLink() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/faction/${factionId}`);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function copyDiscordReport() {
    try {
      await navigator.clipboard.writeText(formatFactionDiscordSummary(detail));
      setCopiedDiscord(true);
      setTimeout(() => setCopiedDiscord(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <>
      <div className="entity-banner">
        {backLabel && onBack ? (
          <div style={{ marginBlockEnd: '10px' }}>
            <button type="button" className="banner-btn" onClick={onBack}>
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Back to {backLabel}</span>
            </button>
          </div>
        ) : null}
        <div className="inspector-hero-top">
          <div>
            <div className="inspector-title-row">
              <h1 className="entity-banner-title">{detail.faction.name}</h1>
              {detail.faction.allegiance ? (
                <span className="banner-badge">{detail.faction.allegiance}</span>
              ) : null}
              <span
                className="banner-badge"
                style={{
                  background:
                    detail.faction.is_player_faction === 1
                      ? 'rgb(224 164 88 / 0.16)'
                      : 'rgb(243 237 226 / 0.08)',
                  color: detail.faction.is_player_faction === 1 ? '#e0a458' : '#b8afa2',
                  borderColor:
                    detail.faction.is_player_faction === 1
                      ? 'rgb(224 164 88 / 0.35)'
                      : 'rgb(243 237 226 / 0.14)',
                }}
              >
                {detail.faction.is_player_faction === 1
                  ? 'Player Faction'
                  : detail.faction.is_player_faction === 0
                    ? 'NPC Faction'
                    : 'Minor Faction'}
              </span>
            </div>
            <div className="entity-banner-meta">
              <span>{formatEdToken(detail.faction.government)}</span>
              {detail.faction.home_system_name ? (
                <>
                  <span>·</span>
                  <span>
                    Home:{' '}
                    {detail.faction.home_system_address ? (
                      <button
                        type="button"
                        className="link-btn"
                        style={{ fontSize: 'inherit' }}
                        onClick={() => onSelectSystem(detail.faction.home_system_address!)}
                      >
                        {detail.faction.home_system_name}
                      </button>
                    ) : (
                      detail.faction.home_system_name
                    )}
                  </span>
                </>
              ) : null}
              <span>·</span>
              <span title={formatUtcTime(detail.faction.updated_at)}>
                Updated {formatRelativeTime(detail.faction.updated_at)}
              </span>
            </div>
          </div>

          <div className="inspector-actions">
            <button type="button" className="banner-btn" onClick={() => void copyDiscordReport()}>
              {copiedDiscord ? (
                <Check size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>{copiedDiscord ? 'Copied' : 'Discord'}</span>
            </button>
            <a
              href={`https://inara.cz/elite/minorfactions/?search=${encodeURIComponent(
                detail.faction.name
              )}`}
              target="_blank"
              rel="noreferrer"
              className="banner-btn"
              style={{ textDecoration: 'none' }}
            >
              <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Inara</span>
            </a>
            <button type="button" className="banner-btn" onClick={() => void copyShareLink()}>
              {copiedLink ? (
                <Check size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>{copiedLink ? 'Copied' : 'Share'}</span>
            </button>
            <button
              type="button"
              className={isWatched ? 'banner-btn banner-btn-accent' : 'banner-btn'}
              onClick={() => onToggleWatch(factionId, detail.faction.name)}
            >
              <Pin size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{isWatched ? 'Pinned' : 'Pin'}</span>
            </button>
          </div>
        </div>

        <div className="entity-banner-stats">
          <div>
            <span className="banner-stat-label">Systems present</span>
            <span className="banner-stat-val num">{detail.summary.total_systems}</span>
          </div>
          <div>
            <span className="banner-stat-label">Systems controlled</span>
            <span className="banner-stat-val num">{detail.summary.controlled_systems}</span>
          </div>
          <div>
            <span className="banner-stat-label">Controlled population</span>
            <span
              className="banner-stat-val num"
              title={formatNumber(detail.summary.controlled_population)}
            >
              {detail.summary.controlled_population > 0
                ? formatCompactNumber(detail.summary.controlled_population)
                : '—'}
            </span>
          </div>
          <div>
            <span className="banner-stat-label">Average influence</span>
            <span className="banner-stat-val mono">
              {(detail.summary.avg_influence * 100).toFixed(1)}%
            </span>
          </div>
          <div>
            <span className="banner-stat-label">Active conflicts</span>
            <span className="banner-stat-val num">{detail.summary.active_conflicts}</span>
          </div>
        </div>
      </div>

      <div className="underline-tabs" role="tablist" aria-label="Faction inspector views">
        <button
          type="button"
          role="tab"
          className="underline-tab"
          aria-selected={tab === 'overview'}
          onClick={() => setTab('overview')}
        >
          <Activity size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Overview</span>
        </button>
        <button
          type="button"
          role="tab"
          className="underline-tab"
          aria-selected={tab === 'systems'}
          onClick={() => setTab('systems')}
        >
          <Globe size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Systems</span>
          <span className="tab-count">{detail.systems.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          className="underline-tab"
          aria-selected={tab === 'conflicts'}
          onClick={() => setTab('conflicts')}
        >
          <Swords size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Conflicts</span>
          <span className="tab-count">{detail.conflicts.length}</span>
        </button>
        {isAnarchy ? (
          <button
            type="button"
            role="tab"
            className="underline-tab"
            aria-selected={tab === 'massacre'}
            onClick={() => setTab('massacre')}
          >
            <Radar size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>Massacre Stacking</span>
          </button>
        ) : null}
      </div>

      {tab === 'overview' ? (
        <>
          <div className="analytics-grid">
            <div className="analytics-card">
              <div className="analytics-card-head">
                <h2 className="analytics-card-title">Strongest systems by influence</h2>
                <span className="mono muted" style={{ fontSize: '0.78rem' }}>
                  Top {Math.min(detail.systems.length, 8)}
                </span>
              </div>
              <div className="share-list">
                {detail.systems.slice(0, 8).map((sys) => {
                  const pct = Math.max(0, Math.min(100, Number(sys.influence) * 100));
                  const deltaStr = formatDelta(sys.influence_delta);
                  const deltaVal = Number(sys.influence_delta ?? 0);
                  return (
                    <div className="share-row" key={sys.system_address}>
                      <div className="share-row-head">
                        <button
                          type="button"
                          className="link-btn"
                          style={{ color: 'var(--text)' }}
                          onClick={() => onSelectSystem(sys.system_address)}
                        >
                          {sys.system_name}
                        </button>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                          {sys.is_native ? (
                            <span
                              className="state-pill state-native"
                              title="Native home system — cannot retreat here"
                            >
                              Native
                            </span>
                          ) : null}
                          {sys.is_controlling ? (
                            <span className="state-pill state-ok">Controlling</span>
                          ) : null}
                          <span className={stateTone(sys.state)}>{sys.state}</span>
                          <span className="mono" style={{ fontWeight: 500 }}>
                            {pct.toFixed(1)}%
                          </span>
                          {deltaStr && deltaStr !== '0.0%' ? (
                            <span
                              className="mono"
                              style={{
                                fontSize: '0.75rem',
                                color: deltaVal > 0 ? 'var(--ok)' : 'var(--err)',
                              }}
                            >
                              {deltaStr}
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <div className="share-track" aria-hidden="true">
                        <div
                          className="share-fill"
                          style={{
                            width: `${pct}%`,
                            background: sys.is_controlling ? 'var(--accent)' : '#e0a458',
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="analytics-card">
              <div className="analytics-card-head">
                <h2 className="analytics-card-title">BGS state summary</h2>
                <span className="muted" style={{ fontSize: '0.78rem' }}>
                  Across {detail.summary.total_systems} systems
                </span>
              </div>
              <div className="state-cell" style={{ gap: '8px', marginBlockEnd: '18px' }}>
                {Object.entries(detail.summary.state_counts)
                  .sort((a, b) => b[1] - a[1])
                  .map(([st, count]) => (
                    <span key={st} className={stateTone(st)}>
                      {st} ({count})
                    </span>
                  ))}
              </div>
              <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                Player Minor Faction (PMF) ownership is not broadcast in live game journals; use the
                Inara link above to check squadron affiliation.
              </p>
            </div>
          </div>

          {history.length >= 2 ? (
            <div className="analytics-card">
              <InfluenceChart
                history={history}
                ticks={ticks}
                title="Influence across top systems"
                emptyMessage="Multi-system influence chart will appear after two snapshots are recorded."
              />
            </div>
          ) : null}

          <div className="analytics-card" style={{ marginBlockStart: '12px' }}>
            <div className="analytics-card-head">
              <h2
                className="analytics-card-title"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <Radar size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                <span>Expansion Target Predictor (20 Ly)</span>
              </h2>
              <button
                type="button"
                className="btn btn-sm"
                aria-expanded={expOpen}
                onClick={() => void toggleExpansionPredictor()}
              >
                {expOpen ? 'Hide targets' : 'Predict targets'}
              </button>
            </div>
            {expOpen ? (
              expLoading ? (
                <p className="muted" style={{ margin: '8px 0 0', fontSize: '0.84rem' }}>
                  Scanning nearby open systems...
                </p>
              ) : expTargets.length === 0 ? (
                <p className="muted" style={{ margin: '8px 0 0', fontSize: '0.84rem' }}>
                  No inhabited systems with &lt; 7 factions found within 20 Ly of this faction.
                </p>
              ) : (
                <div className="table-wrapper" style={{ marginBlockStart: '10px' }}>
                  <table className="nearby-table">
                    <thead>
                      <tr>
                        <th>Target System</th>
                        <th>Distance</th>
                        <th>From System</th>
                        <th>Slots</th>
                        <th>Controlling</th>
                      </tr>
                    </thead>
                    <tbody>
                      {expTargets.map((t) => (
                        <tr key={t.system_address}>
                          <td>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => onSelectSystem(t.system_address)}
                            >
                              {t.name}
                            </button>
                          </td>
                          <td className="mono">{t.distance_ly.toFixed(1)} Ly</td>
                          <td>{t.from_system}</td>
                          <td className="mono">{t.faction_count} / 7</td>
                          <td>{t.controlling_faction ?? 'Uncontrolled'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : null}
          </div>
        </>
      ) : null}

      {tab === 'systems' ? (
        <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="fac-systems-caption"
            className="table-wrapper"
            style={{ border: 'none', borderRadius: 0, maxBlockSize: 'none' }}
          >
            <table className="factions-table spacious-table">
              <caption id="fac-systems-caption">System presence ({detail.systems.length})</caption>
              <thead>
                <tr>
                  <th>
                    <button type="button" className="sort-th-btn" onClick={() => toggleSort('name')}>
                      <span>System</span>
                      <ArrowUpDown size={12} aria-hidden="true" />
                    </button>
                  </th>
                  <th>
                    <button
                      type="button"
                      className="sort-th-btn"
                      onClick={() => toggleSort('influence')}
                    >
                      <span>Influence</span>
                      <ArrowUpDown size={12} aria-hidden="true" />
                    </button>
                  </th>
                  <th>
                    <button
                      type="button"
                      className="sort-th-btn"
                      onClick={() => toggleSort('delta')}
                    >
                      <span>Delta</span>
                      <ArrowUpDown size={12} aria-hidden="true" />
                    </button>
                  </th>
                  <th>States</th>
                  <th>Happiness</th>
                  <th>
                    <button
                      type="button"
                      className="sort-th-btn"
                      onClick={() => toggleSort('updated')}
                    >
                      <span>Updated</span>
                      <ArrowUpDown size={12} aria-hidden="true" />
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedSystems.map((s) => {
                  const pct = Math.max(0, Math.min(100, Number(s.influence) * 100));
                  const deltaStr = formatDelta(s.influence_delta);
                  const deltaVal = Number(s.influence_delta ?? 0);
                  const activeExtra = parseStateTags(s.active_states).filter((st) => st !== s.state);
                  const pending = parseStateTags(s.pending_states);
                  const recovering = parseStateTags(s.recovering_states);
                  return (
                    <tr key={s.system_address}>
                      <th>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => onSelectSystem(s.system_address)}
                          >
                            {s.system_name}
                          </button>
                          {s.is_native ? (
                            <span
                              className="state-pill state-native"
                              title="Native home system — cannot retreat here"
                            >
                              Native
                            </span>
                          ) : null}
                          {s.is_controlling ? (
                            <span className="state-pill state-ok">Control</span>
                          ) : null}
                          {Number(s.influence) >= 0.7 ? (
                            <span
                              className="state-pill state-ok"
                              title="Approaching 75% Expansion threshold"
                            >
                              Expansion Watch
                            </span>
                          ) : !s.is_native && Number(s.influence) > 0 && Number(s.influence) <= 0.05 ? (
                            <span
                              className="state-pill state-danger"
                              title="Low influence — at risk of Retreat"
                            >
                              Retreat Risk
                            </span>
                          ) : null}
                        </div>
                      </th>
                      <td>
                        <div className="inline-bar-cell">
                          <span className="mono" style={{ minInlineSize: '52px' }}>
                            {pct.toFixed(1)}%
                          </span>
                          <div className="inline-bar-track" aria-hidden="true">
                            <div className="inline-bar-fill" style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      </td>
                      <td
                        className="mono"
                        style={{
                          color:
                            deltaVal > 0.0005
                              ? 'var(--ok)'
                              : deltaVal < -0.0005
                                ? 'var(--err)'
                                : 'var(--text-3)',
                        }}
                      >
                        {deltaStr ?? '—'}
                      </td>
                      <td>
                        <div className="state-cell">
                          <span className={stateTone(s.state)}>{s.state}</span>
                          {activeExtra.map((st) => (
                            <span key={`a-${st}`} className={stateTone(st)}>
                              {st}
                            </span>
                          ))}
                          {pending.map((st) => (
                            <span key={`p-${st}`} className="sub-state-tag">
                              Pending: {st}
                            </span>
                          ))}
                          {recovering.map((st) => (
                            <span key={`r-${st}`} className="sub-state-tag">
                              Recovering: {st}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>{formatHappiness(s.happiness)}</td>
                      <td className="mono" title={formatUtcTime(s.updated_at)}>
                        {formatRelativeTime(s.updated_at)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {tab === 'massacre' ? (
        <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
            <strong style={{ fontSize: '0.94rem' }}>
              Massacre Mission Sources Targeting {detail.faction.name}
            </strong>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.82rem' }}>
              Take pirate massacre missions from different factions at any{' '}
              <strong>From (Hub)</strong> system below → travel to{' '}
              <strong>{primarySystemName || 'target'}</strong> to hunt{' '}
              <strong>{detail.faction.name}</strong>.
            </p>
          </div>
          {massacreLoading ? (
            <div style={{ padding: '16px' }}>
              <div className="skeleton-stack">
                <div className="skeleton-line" />
                <div className="skeleton-line" />
              </div>
            </div>
          ) : massacreRows.length === 0 ? (
            <div className="detail-empty" style={{ minBlockSize: '200px' }}>
              <Radar size={24} strokeWidth={1.5} aria-hidden="true" />
              <p style={{ margin: 0 }}>
                No nearby mission hub systems (with 3+ factions within 10 Ly) found targeting{' '}
                {primarySystemName || detail.faction.name}.
              </p>
            </div>
          ) : (
            <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
              <table className="nearby-table spacious-table">
                <thead>
                  <tr>
                    <th>Take Missions From (Hub)</th>
                    <th>→ Hunt In (Target)</th>
                    <th>Stack</th>
                    <th>Mission Chance</th>
                  </tr>
                </thead>
                <tbody>
                  {massacreRows.map((hub) => (
                    <tr key={hub.system_address}>
                      <th>
                        <button
                          type="button"
                          className="link-btn"
                          style={{ fontWeight: 700, color: 'var(--text)' }}
                          onClick={() => onSelectSystem(hub.system_address)}
                        >
                          {hub.name}
                        </button>
                        <div className="muted" style={{ fontSize: '0.74rem', fontWeight: 400 }}>
                          {formatEdToken(hub.security) || '—'} security
                        </div>
                      </th>
                      <td>
                        <button
                          type="button"
                          className="link-btn"
                          style={{ fontWeight: 600 }}
                          onClick={() => onSelectSystem(hub.target_system.system_address)}
                        >
                          {hub.target_system.name}
                        </button>{' '}
                        <span className="mono muted" style={{ fontSize: '0.78rem' }}>
                          ({hub.target_system.distance_ly} Ly)
                        </span>
                      </td>
                      <td>
                        {(() => {
                          const busy = hub.busy_faction_count ?? 0;
                          const active = hub.active_faction_count ?? hub.faction_count;
                          return busy > 0 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              <span
                                className={
                                  active >= 3
                                    ? 'state-pill state-ok mono'
                                    : 'state-pill state-warn mono'
                                }
                                style={{ whiteSpace: 'nowrap', alignSelf: 'flex-start' }}
                              >
                                {active}/{hub.faction_count} ready
                              </span>
                              <span className="muted" style={{ fontSize: '0.73rem' }}>
                                {busy} busy (War/Election/etc.)
                              </span>
                            </div>
                          ) : (
                            <span className="state-pill state-ok mono" style={{ whiteSpace: 'nowrap' }}>
                              {hub.faction_count} factions
                            </span>
                          );
                        })()}
                      </td>
                      <td>
                        {(() => {
                          const n = hub.anarchy_targets_10ly ?? 1;
                          return n === 1 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              <span
                                className="state-pill state-ok"
                                style={{ whiteSpace: 'nowrap', alignSelf: 'flex-start' }}
                              >
                                High
                              </span>
                              <span className="muted" style={{ fontSize: '0.73rem' }}>
                                All pirate missions target here
                              </span>
                            </div>
                          ) : n === 2 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              <span
                                className="state-pill state-warn"
                                style={{ whiteSpace: 'nowrap', alignSelf: 'flex-start' }}
                              >
                                Medium
                              </span>
                              <span className="muted" style={{ fontSize: '0.73rem' }}>
                                Missions split with 1 other system
                              </span>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              <span
                                className="state-pill state-neutral"
                                style={{ whiteSpace: 'nowrap', alignSelf: 'flex-start' }}
                              >
                                Low
                              </span>
                              <span className="muted" style={{ fontSize: '0.73rem' }}>
                                Missions split with {n - 1} other systems
                              </span>
                            </div>
                          );
                        })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {tab === 'conflicts' ? (
        <div className="inspector-card">
          {detail.conflicts.length === 0 ? (
            <div className="detail-empty" style={{ minBlockSize: '200px' }}>
              <Swords size={24} strokeWidth={1.5} aria-hidden="true" />
              <p style={{ margin: 0 }}>
                No active or pending conflicts for {detail.faction.name}.
              </p>
            </div>
          ) : (
            <div className="conflict-grid" style={{ marginBlockEnd: 0 }}>
              {detail.conflicts.map((c, idx) => (
                <div
                  className="conflict-card"
                  key={`${c.system_address ?? idx}-${c.faction1_name}-${c.faction2_name}`}
                >
                  <div className="conflict-head">
                    <span
                      className="state-pill state-danger"
                      style={{ display: 'inline-flex', gap: '5px' }}
                    >
                      <Swords size={12} strokeWidth={1.75} aria-hidden="true" />
                      <span>{c.war_type}</span>
                    </span>
                    {c.system_address ? (
                      <button
                        type="button"
                        className="link-btn"
                        style={{ fontSize: '0.8rem' }}
                        onClick={() => onSelectSystem(c.system_address!)}
                      >
                        {c.system_name}
                      </button>
                    ) : (
                      <span className="muted" style={{ fontSize: '0.78rem' }}>
                        {c.status}
                      </span>
                    )}
                  </div>
                  <div className="conflict-score">
                    <span>{c.faction1_name}</span>
                    <span className="mono">
                      {c.faction1_won_days} — {c.faction2_won_days}
                    </span>
                    <span style={{ textAlign: 'right' }}>{c.faction2_name}</span>
                  </div>
                  {c.faction1_stake || c.faction2_stake ? (
                    <div className="conflict-stakes muted">
                      <span>Stake: {c.faction1_stake || 'None'}</span>
                      <span>Stake: {c.faction2_stake || 'None'}</span>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </>
  );
}
