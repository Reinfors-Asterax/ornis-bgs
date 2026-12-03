import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Building2,
  Check,
  Layers,
  Link2,
  MapPin,
  MessageSquare,
  Pin,
  Radar,
  Swords,
} from 'lucide-react';
import type { NearbySystem, StationMarketItem, SystemDetail } from '../types';
import {
  distanceFromSol,
  formatDelta,
  formatDiscordSummary,
  formatEdToken,
  formatNumber,
  formatRelativeTime,
  formatUtcTime,
  getSystemBgsAlerts,
  parseStateTags,
  stateTone,
} from '../lib/format';
import { FactionDonut } from './FactionDonut';
import { InfluenceChart } from './InfluenceChart';

type InspectorTab = 'overview' | 'factions' | 'nearby' | 'stations' | 'conflicts';
type FactionSortKey = 'influence' | 'delta' | 'name';
type ExpansionStatusFilter = 'all' | 'open' | 'full' | 'present';
type ExpansionRadius = 20 | 30 | 40;

interface SystemInspectorProps {
  detail: SystemDetail;
  latestTick: string | null | undefined;
  backLabel?: string | null;
  onBack?: () => void;
  isWatched: boolean;
  onToggleWatch: (address: string, name: string) => void;
  onSelectSystem: (address: string) => void;
  onSelectFaction: (id: number) => void;
}

const nearbyCache = new Map<string, { data: NearbySystem[]; expiresAt: number }>();

export function SystemInspector({
  detail,
  latestTick,
  backLabel,
  onBack,
  isWatched,
  onToggleWatch,
  onSelectSystem,
  onSelectFaction,
}: SystemInspectorProps) {
  const [tab, setTab] = useState<InspectorTab>('overview');
  const [nearbySystems, setNearbySystems] = useState<NearbySystem[]>([]);
  const [nearbyLoading, setNearbyLoading] = useState(false);
  const [nearbyLoadedKey, setNearbyLoadedKey] = useState<string | null>(null);
  const [nearbyRadius, setNearbyRadius] = useState<ExpansionRadius>(20);
  const [nearbyFactionId, setNearbyFactionId] = useState<string>('');
  const [nearbyStatus, setNearbyStatus] = useState<ExpansionStatusFilter>('all');
  const [nearbyAllegiance, setNearbyAllegiance] = useState<string>('');
  const [nearbyQuery, setNearbyQuery] = useState<string>('');
  const [sortKey, setSortKey] = useState<FactionSortKey>('influence');
  const [sortAsc, setSortAsc] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedDiscord, setCopiedDiscord] = useState(false);
  const [activeMarketId, setActiveMarketId] = useState<string | null>(null);
  const [marketItems, setMarketItems] = useState<StationMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);

  async function toggleStationMarket(marketId: string) {
    if (activeMarketId === marketId) {
      setActiveMarketId(null);
      setMarketItems([]);
      return;
    }
    setActiveMarketId(marketId);
    setMarketLoading(true);
    try {
      const res = await fetch(`/api/stations/${marketId}/market`);
      if (res.ok) {
        const json = (await res.json()) as { commodities: StationMarketItem[] };
        setMarketItems(json.commodities);
      } else {
        setMarketItems([]);
      }
    } catch {
      setMarketItems([]);
    } finally {
      setMarketLoading(false);
    }
  }

  const address = detail.system.system_address;
  const nearbyCacheKey = `${address}:${nearbyRadius}:${nearbyFactionId || 'ctrl'}`;

  useEffect(() => {
    setTab('overview');
    setNearbySystems([]);
    setNearbyLoadedKey(null);
    setNearbyRadius(20);
    setNearbyFactionId('');
    setNearbyStatus('all');
    setNearbyAllegiance('');
    setNearbyQuery('');
  }, [address]);

  // Lazy-load nearby systems when the Expansion tab is opened or radius/faction changes
  useEffect(() => {
    if (tab !== 'nearby' || nearbyLoadedKey === nearbyCacheKey) return;
    const cached = nearbyCache.get(nearbyCacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      setNearbySystems(cached.data);
      setNearbyLoadedKey(nearbyCacheKey);
      return;
    }

    const controller = new AbortController();
    setNearbyLoading(true);
    const params = new URLSearchParams({
      radius: String(nearbyRadius),
      limit: nearbyRadius > 20 ? '80' : '50',
    });
    if (nearbyFactionId) params.set('factionId', nearbyFactionId);

    fetch(`/api/systems/${address}/nearby?${params.toString()}`, { signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<{ data: NearbySystem[] }>) : { data: [] }))
      .then((json) => {
        setNearbySystems(json.data);
        setNearbyLoadedKey(nearbyCacheKey);
        if (nearbyCache.size > 40) nearbyCache.clear();
        nearbyCache.set(nearbyCacheKey, { data: json.data, expiresAt: Date.now() + 30000 });
      })
      .catch(() => {
        // Ignore abort/network errors
      })
      .finally(() => setNearbyLoading(false));

    return () => controller.abort();
  }, [tab, address, nearbyRadius, nearbyFactionId, nearbyCacheKey, nearbyLoadedKey]);

  const nearbyCounts = useMemo(() => {
    let open = 0;
    let full = 0;
    let present = 0;
    for (const ns of nearbySystems) {
      if (ns.controller_present) present += 1;
      else if (ns.faction_count < 7) open += 1;
      else full += 1;
    }
    return { all: nearbySystems.length, open, full, present };
  }, [nearbySystems]);

  const nearbyAllegiances = useMemo(() => {
    const set = new Set<string>();
    for (const ns of nearbySystems) {
      if (ns.allegiance) set.add(ns.allegiance);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [nearbySystems]);

  const filteredNearby = useMemo(() => {
    const q = nearbyQuery.trim().toLowerCase();
    return nearbySystems.filter((ns) => {
      if (nearbyStatus === 'open' && !(ns.faction_count < 7 && !ns.controller_present)) {
        return false;
      }
      if (nearbyStatus === 'full' && !(ns.faction_count >= 7 && !ns.controller_present)) {
        return false;
      }
      if (nearbyStatus === 'present' && !ns.controller_present) {
        return false;
      }
      if (nearbyAllegiance && (ns.allegiance ?? '') !== nearbyAllegiance) {
        return false;
      }
      if (q) {
        const nameMatch = ns.name.toLowerCase().includes(q);
        const facMatch = (ns.controlling_faction ?? '').toLowerCase().includes(q);
        if (!nameMatch && !facMatch) return false;
      }
      return true;
    });
  }, [nearbySystems, nearbyStatus, nearbyAllegiance, nearbyQuery]);

  const hasNearbyFilters =
    nearbyStatus !== 'all' || nearbyAllegiance !== '' || nearbyQuery.trim() !== '';

  const alerts = useMemo(
    () => getSystemBgsAlerts(detail.factions, detail.system.updated_at, latestTick),
    [detail.factions, detail.system.updated_at, latestTick]
  );

  const sortedFactions = useMemo(() => {
    const copy = [...detail.factions];
    copy.sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'name') cmp = a.name.localeCompare(b.name);
      else if (sortKey === 'delta') {
        cmp = Number(a.influence_delta ?? 0) - Number(b.influence_delta ?? 0);
      } else {
        cmp = Number(a.influence) - Number(b.influence);
      }
      return sortAsc ? cmp : -cmp;
    });
    return copy;
  }, [detail.factions, sortKey, sortAsc]);

  function toggleSort(nextKey: FactionSortKey) {
    if (sortKey === nextKey) setSortAsc((prev) => !prev);
    else {
      setSortKey(nextKey);
      setSortAsc(nextKey === 'name');
    }
  }

  async function copyShareLink() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/system/${address}`);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function copyDiscordReport() {
    try {
      await navigator.clipboard.writeText(formatDiscordSummary(detail, latestTick));
      setCopiedDiscord(true);
      setTimeout(() => setCopiedDiscord(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  const stations = detail.stations ?? [];
  const nativeCount = useMemo(
    () => detail.factions.filter((f) => Boolean(f.is_native)).length,
    [detail.factions]
  );
  const [simOpen, setSimOpen] = useState(false);
  const [simWorkInf, setSimWorkInf] = useState('4');
  const solDist = distanceFromSol(detail.system.x, detail.system.y, detail.system.z);

  const bgsMetrics = useMemo(() => {
    const pop = Number(detail.system.population) || 0;
    const tier =
      pop <= 0
        ? { label: 'Unpopulated', multiplier: '—' }
        : pop < 100_000
          ? { label: 'Micro (<100k)', multiplier: 'High (~1.5x INF shift per cap)' }
          : pop < 10_000_000
            ? { label: 'Small (<10M)', multiplier: 'Moderate (1.0x baseline)' }
            : pop < 500_000_000
              ? { label: 'Medium (<500M)', multiplier: 'Heavy (needs sustained wing ops)' }
              : { label: 'High Pop (500M+)', multiplier: 'Fortress (slow diminishing returns)' };
    const top1 = detail.factions[0];
    const top2 = detail.factions[1];
    const topGap = top1 && top2 ? (Number(top1.influence) - Number(top2.influence)) * 100 : null;
    const expHeadroom = top1 ? (0.75 - Number(top1.influence)) * 100 : null;
    return { tier, top1, top2, topGap, expHeadroom };
  }, [detail.system.population, detail.factions]);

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
              <h1 className="entity-banner-title">{detail.system.name}</h1>
              {detail.system.allegiance ? (
                <span className="banner-badge">{detail.system.allegiance}</span>
              ) : null}
              {detail.system.power ? (
                <span className="banner-badge" title="Powerplay 2.0">
                  {detail.system.power}
                  {detail.system.power_state ? ` · ${detail.system.power_state}` : ''}
                </span>
              ) : null}
            </div>
            <div className="entity-banner-meta mono">
              <MapPin size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>
                {detail.system.x !== undefined
                  ? `${Number(detail.system.x).toFixed(2)}, ${Number(detail.system.y).toFixed(
                      2
                    )}, ${Number(detail.system.z).toFixed(2)}`
                  : `Addr ${address}`}
              </span>
              {solDist ? (
                <>
                  <span>·</span>
                  <span>{solDist}</span>
                </>
              ) : null}
              <span>·</span>
              <span title={formatUtcTime(detail.system.updated_at)}>
                Updated {formatRelativeTime(detail.system.updated_at)}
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
              onClick={() => onToggleWatch(address, detail.system.name)}
            >
              <Pin size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{isWatched ? 'Pinned' : 'Pin'}</span>
            </button>
          </div>
        </div>

        <div className="entity-banner-stats">
          <div>
            <span className="banner-stat-label">Controlling faction</span>
            <span className="banner-stat-val">{detail.system.controlling_faction ?? '—'}</span>
          </div>
          <div>
            <span className="banner-stat-label">Population</span>
            <span className="banner-stat-val num">{formatNumber(detail.system.population)}</span>
          </div>
          <div>
            <span className="banner-stat-label">Government</span>
            <span className="banner-stat-val">{formatEdToken(detail.system.government)}</span>
          </div>
          <div>
            <span className="banner-stat-label">Security</span>
            <span className="banner-stat-val">{formatEdToken(detail.system.security)}</span>
          </div>
          <div>
            <span className="banner-stat-label">Economy</span>
            <span className="banner-stat-val">{formatEdToken(detail.system.economy)}</span>
          </div>
        </div>

        {alerts.length > 0 ? (
          <div className="bgs-alerts-row" role="status" aria-label="BGS threshold alerts">
            {alerts.map((alert, idx) => (
              <span key={`${alert.kind}-${idx}`} className={`state-pill state-${alert.tone}`}>
                <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>{alert.label}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="underline-tabs" role="tablist" aria-label="System inspector views">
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
          aria-selected={tab === 'factions'}
          onClick={() => setTab('factions')}
        >
          <Layers size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Factions &amp; States</span>
          <span className="tab-count">{detail.factions.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          className="underline-tab"
          aria-selected={tab === 'nearby'}
          onClick={() => setTab('nearby')}
        >
          <Radar size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Expansion {nearbyRadius} Ly</span>
          {nearbyLoadedKey === nearbyCacheKey ? (
            <span className="tab-count">{nearbySystems.length}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          className="underline-tab"
          aria-selected={tab === 'stations'}
          onClick={() => setTab('stations')}
        >
          <Building2 size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>Stations</span>
          <span className="tab-count">{stations.length}</span>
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
      </div>

      {tab === 'overview' ? (
        <>
          <div className="analytics-card">
            <div className="analytics-card-head">
              <h2 className="analytics-card-title">Faction influence share</h2>
              <span className="mono muted" style={{ fontSize: '0.78rem' }}>
                {detail.factions.length} / 7 slots
                {nativeCount > 0 ? ` · ${nativeCount} native` : ''}
              </span>
            </div>
            <FactionDonut factions={detail.factions} onSelectFaction={onSelectFaction} />
          </div>

          {detail.history.length >= 2 ? (
            <div className="analytics-card">
              <InfluenceChart history={detail.history} ticks={detail.ticks} />
            </div>
          ) : null}
        </>
      ) : null}

      {tab === 'factions' ? (
        <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="sys-factions-caption"
            className="table-wrapper"
            style={{ border: 'none', borderRadius: 0, maxBlockSize: 'none' }}
          >
            <table className="factions-table spacious-table">
              <caption id="sys-factions-caption">
                Present factions &amp; BGS states ({detail.factions.length})
              </caption>
              <thead>
                <tr>
                  <th>
                    <button type="button" className="sort-th-btn" onClick={() => toggleSort('name')}>
                      <span>Faction</span>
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
                  <th>Active, Pending &amp; Recovering</th>
                  <th>Government</th>
                  <th>Allegiance</th>
                </tr>
              </thead>
              <tbody>
                {sortedFactions.map((fac) => {
                  const pct = Math.max(0, Math.min(100, Number(fac.influence) * 100));
                  const deltaStr = formatDelta(fac.influence_delta);
                  const deltaVal = Number(fac.influence_delta ?? 0);
                  const activeExtra = parseStateTags(fac.active_states).filter(
                    (s) => s !== fac.state
                  );
                  const pending = parseStateTags(fac.pending_states);
                  const recovering = parseStateTags(fac.recovering_states);
                  return (
                    <tr key={fac.faction_id}>
                      <th>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => onSelectFaction(fac.faction_id)}
                          >
                            {fac.name}
                          </button>
                          {fac.is_native ? (
                            <span
                              className="state-pill state-native"
                              title="Native faction — cannot retreat from this system"
                            >
                              Native
                            </span>
                          ) : null}
                          {Number(fac.influence) >= 0.7 ? (
                            <span
                              className="state-pill state-ok"
                              title="Approaching 75% Expansion threshold"
                            >
                              Expansion Watch
                            </span>
                          ) : !fac.is_native && Number(fac.influence) > 0 && Number(fac.influence) <= 0.05 ? (
                            <span
                              className="state-pill state-danger"
                              title="Low influence — at risk of Retreat"
                            >
                              Retreat Risk
                            </span>
                          ) : null}
                          {fac.government === 'Anarchy' ? (
                            <span
                              className="state-pill state-warn"
                              style={{ whiteSpace: 'nowrap' }}
                              title="Anarchy minor faction — eligible target for Pirate Massacre Stacking"
                            >
                              Massacre Stacking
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
                          <span className={stateTone(fac.state)}>{fac.state}</span>
                          {activeExtra.map((st) => (
                            <span key={`a-${st}`} className={stateTone(st)} title="Active state">
                              {st}
                            </span>
                          ))}
                          {pending.map((st) => (
                            <span key={`p-${st}`} className="sub-state-tag" title="Pending state">
                              Pending: {st}
                            </span>
                          ))}
                          {recovering.map((st) => (
                            <span
                              key={`r-${st}`}
                              className="sub-state-tag"
                              title="Recovering state"
                            >
                              Recovering: {st}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>{formatEdToken(fac.government)}</td>
                      <td>{fac.allegiance ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div style={{ padding: '12px 16px', borderTop: '1px solid var(--border)' }}>
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={simOpen}
              onClick={() => setSimOpen((p) => !p)}
            >
              <span>{simOpen ? 'Hide' : 'Show'} BGS Safe Cap &amp; Effort Simulator</span>
            </button>
            {simOpen ? (
              <div
                className="dash-promo-box"
                style={{ marginBlockStart: '10px', gap: '8px', fontSize: '0.82rem' }}
              >
                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
                  <span>
                    <span className="muted">Pop Resistance:</span>{' '}
                    <strong>{bgsMetrics.tier.label}</strong> ({bgsMetrics.tier.multiplier})
                  </span>
                  {bgsMetrics.topGap !== null ? (
                    <span>
                      <span className="muted">Leader Lead over #2:</span>{' '}
                      <strong className="mono">{bgsMetrics.topGap.toFixed(1)}%</strong>{' '}
                      <span className="muted">
                        (Conflict triggers when gap narrows inside ~2.5%)
                      </span>
                    </span>
                  ) : null}
                  {bgsMetrics.expHeadroom !== null ? (
                    <span>
                      <span className="muted">75% Expansion Headroom:</span>{' '}
                      <strong className="mono">
                        {bgsMetrics.expHeadroom > 0
                          ? `+${bgsMetrics.expHeadroom.toFixed(1)}%`
                          : 'Threshold reached'}
                      </strong>
                    </span>
                  ) : null}
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span className="muted">Planned INF swing (%):</span>
                  <input
                    type="number"
                    className="api-param-input mono"
                    style={{ inlineSize: '75px', padding: '3px 7px' }}
                    min={-30}
                    max={30}
                    step={0.5}
                    value={simWorkInf}
                    onChange={(e) => setSimWorkInf(e.target.value)}
                  />
                  {bgsMetrics.top1 ? (
                    <span>
                      Projected #1:{' '}
                      <strong className="mono">
                        {Math.max(
                          1,
                          Math.min(99, Number(bgsMetrics.top1.influence) * 100 + (Number(simWorkInf) || 0))
                        ).toFixed(1)}
                        %
                      </strong>
                    </span>
                  ) : null}
                </label>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {tab === 'nearby' ? (
        <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="expansion-toolbar">
            <div className="expansion-toolbar-row">
              <div className="expansion-pills" role="tablist" aria-label="Expansion target status">
                <button
                  type="button"
                  role="tab"
                  className="seg-btn"
                  aria-selected={nearbyStatus === 'all'}
                  onClick={() => setNearbyStatus('all')}
                >
                  All ({nearbyCounts.all})
                </button>
                <button
                  type="button"
                  role="tab"
                  className="seg-btn"
                  aria-selected={nearbyStatus === 'open'}
                  onClick={() => setNearbyStatus('open')}
                >
                  Open targets ({nearbyCounts.open})
                </button>
                <button
                  type="button"
                  role="tab"
                  className="seg-btn"
                  aria-selected={nearbyStatus === 'full'}
                  onClick={() => setNearbyStatus('full')}
                >
                  Full 7/7 ({nearbyCounts.full})
                </button>
                <button
                  type="button"
                  role="tab"
                  className="seg-btn"
                  aria-selected={nearbyStatus === 'present'}
                  onClick={() => setNearbyStatus('present')}
                >
                  Present ({nearbyCounts.present})
                </button>
              </div>

              <div className="expansion-controls">
                <select
                  aria-label="Expansion radius"
                  className="expansion-select"
                  value={nearbyRadius}
                  onChange={(e) => setNearbyRadius(Number(e.target.value) as ExpansionRadius)}
                >
                  <option value={20}>20 Ly (Standard)</option>
                  <option value={30}>30 Ly (Investment)</option>
                  <option value={40}>40 Ly (Extended)</option>
                </select>

                {detail.factions.length > 1 ? (
                  <select
                    aria-label="Expanding faction"
                    className="expansion-select"
                    value={nearbyFactionId}
                    onChange={(e) => setNearbyFactionId(e.target.value)}
                  >
                    <option value="">
                      Controlling ({detail.system.controlling_faction ?? 'None'})
                    </option>
                    {detail.factions.map((f) => (
                      <option key={f.faction_id} value={String(f.faction_id)}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
            </div>

            <div className="expansion-controls">
              <input
                type="search"
                className="expansion-search"
                placeholder="Filter by system or controlling faction..."
                aria-label="Filter nearby systems"
                value={nearbyQuery}
                onChange={(e) => setNearbyQuery(e.target.value)}
              />

              <select
                aria-label="Filter by allegiance"
                className="expansion-select"
                value={nearbyAllegiance}
                onChange={(e) => setNearbyAllegiance(e.target.value)}
              >
                <option value="">All allegiances</option>
                {nearbyAllegiances.map((al) => (
                  <option key={al} value={al}>
                    {al}
                  </option>
                ))}
              </select>

              {hasNearbyFilters ? (
                <button
                  type="button"
                  className="banner-btn"
                  onClick={() => {
                    setNearbyStatus('all');
                    setNearbyAllegiance('');
                    setNearbyQuery('');
                  }}
                >
                  Reset
                </button>
              ) : null}
            </div>
          </div>

          {nearbyLoading ? (
            <div style={{ padding: '20px' }}>
              <div className="skeleton-stack">
                <div className="skeleton-line" />
                <div className="skeleton-line" />
                <div className="skeleton-line" />
              </div>
            </div>
          ) : nearbySystems.length === 0 ? (
            <div className="detail-empty" style={{ minBlockSize: '220px' }}>
              <Radar size={24} strokeWidth={1.5} aria-hidden="true" />
              <p style={{ margin: 0 }}>
                No other populated systems recorded within {nearbyRadius} Ly of {detail.system.name}.
              </p>
            </div>
          ) : filteredNearby.length === 0 ? (
            <div className="detail-empty" style={{ minBlockSize: '200px' }}>
              <Radar size={24} strokeWidth={1.5} aria-hidden="true" />
              <p style={{ margin: 0 }}>No nearby systems match the active expansion filters.</p>
              <button
                type="button"
                className="banner-btn"
                style={{ marginBlockStart: '8px' }}
                onClick={() => {
                  setNearbyStatus('all');
                  setNearbyAllegiance('');
                  setNearbyQuery('');
                }}
              >
                Reset filters
              </button>
            </div>
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="nearby-systems-caption"
              className="table-wrapper"
              style={{ border: 'none', borderRadius: 0, maxBlockSize: 'none' }}
            >
              <table className="nearby-table spacious-table">
                <caption id="nearby-systems-caption">
                  {hasNearbyFilters
                    ? `Showing ${filteredNearby.length} of ${nearbySystems.length} populated systems within ${nearbyRadius} Ly`
                    : `Populated systems within ${nearbyRadius} Ly expansion range (${nearbySystems.length})`}
                </caption>
                <thead>
                  <tr>
                    <th>System</th>
                    <th>Distance</th>
                    <th>Slots</th>
                    <th>Controlling faction</th>
                    <th>Population</th>
                    <th>Allegiance</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredNearby.map((ns) => {
                    const openSlot = ns.faction_count < 7 && !ns.controller_present;
                    return (
                      <tr key={ns.system_address}>
                        <th>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => onSelectSystem(ns.system_address)}
                          >
                            {ns.name}
                          </button>
                        </th>
                        <td className="mono">{Number(ns.distance_ly).toFixed(2)} Ly</td>
                        <td>
                          <div className="state-cell">
                            <span
                              className={
                                ns.faction_count < 7
                                  ? 'state-pill state-ok'
                                  : 'state-pill state-warn'
                              }
                            >
                              {ns.faction_count}/7
                            </span>
                            {ns.controller_present ? (
                              <span className="sub-state-tag">Present</span>
                            ) : openSlot ? (
                              <span className="sub-state-tag">Open target</span>
                            ) : (
                              <span className="sub-state-tag">Invasion</span>
                            )}
                          </div>
                        </td>
                        <td>{ns.controlling_faction ?? '—'}</td>
                        <td className="num">{formatNumber(ns.population)}</td>
                        <td>{ns.allegiance ?? '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {tab === 'stations' ? (
        <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
          {stations.length === 0 ? (
            <div className="detail-empty" style={{ minBlockSize: '200px' }}>
              <Building2 size={24} strokeWidth={1.5} aria-hidden="true" />
              <p style={{ margin: 0 }}>
                No stations recorded for {detail.system.name} yet. Stations appear automatically as
                commanders dock via EDDN.
              </p>
            </div>
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="sys-stations-caption"
              className="table-wrapper"
              style={{ border: 'none', borderRadius: 0, maxBlockSize: 'none' }}
            >
              <table className="nearby-table spacious-table">
                <caption id="sys-stations-caption">
                  Tracked stations &amp; assets ({stations.length})
                </caption>
                <thead>
                  <tr>
                    <th>Station / Carrier</th>
                    <th>Type</th>
                    <th>Pad</th>
                    <th>Controlling faction</th>
                    <th>Economy</th>
                    <th>Distance</th>
                    <th>Market</th>
                  </tr>
                </thead>
                <tbody>
                  {stations.map((st) => (
                    <tr key={st.market_id}>
                      <th>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <span>{st.name}</span>
                          {st.is_carrier ? (
                            <span className="state-pill state-warn">Carrier</span>
                          ) : null}
                        </div>
                      </th>
                      <td>{st.station_type ?? '—'}</td>
                      <td className="mono">{st.max_pad_size ?? '—'}</td>
                      <td>{st.is_carrier ? 'Private Carrier' : (st.controlling_faction ?? '—')}</td>
                      <td>{formatEdToken(st.economy)}</td>
                      <td className="mono">
                        {st.distance_ls !== null ? `${Math.round(st.distance_ls)} ls` : '—'}
                      </td>
                      <td>
                        {(st.market_items ?? 0) > 0 ? (
                          <button
                            type="button"
                            className="link-btn mono"
                            style={{ fontSize: '0.8rem' }}
                            onClick={() => void toggleStationMarket(st.market_id)}
                          >
                            {activeMarketId === st.market_id
                              ? 'Hide'
                              : `${st.market_items} items`}
                          </button>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {activeMarketId ? (
                <div className="station-market-panel">
                  <div className="station-market-head">
                    <strong>
                      Live Market —{' '}
                      {stations.find((s) => s.market_id === activeMarketId)?.name ?? 'Station'}
                    </strong>
                    <button
                      type="button"
                      className="link-btn"
                      style={{ fontSize: '0.8rem' }}
                      onClick={() => {
                        setActiveMarketId(null);
                        setMarketItems([]);
                      }}
                    >
                      Close
                    </button>
                  </div>
                  {marketLoading ? (
                    <p className="muted" style={{ margin: '8px 0', fontSize: '0.84rem' }}>
                      Loading commodity prices...
                    </p>
                  ) : marketItems.length === 0 ? (
                    <p className="muted" style={{ margin: '8px 0', fontSize: '0.84rem' }}>
                      No active commodity listings.
                    </p>
                  ) : (
                    <div className="table-wrapper" style={{ maxBlockSize: '360px' }}>
                      <table className="nearby-table spacious-table">
                        <thead>
                          <tr>
                            <th>Commodity</th>
                            <th>Buy</th>
                            <th>Stock</th>
                            <th>Sell</th>
                            <th>Demand</th>
                          </tr>
                        </thead>
                        <tbody>
                          {marketItems.map((m) => (
                            <tr key={m.commodity_id}>
                              <th>{m.name}</th>
                              <td className="mono">
                                {m.buy_price > 0 ? `${formatNumber(m.buy_price)} Cr` : '—'}
                              </td>
                              <td className="mono">
                                {m.stock > 0 ? formatNumber(m.stock) : '—'}
                              </td>
                              <td className="mono">
                                {m.sell_price > 0 ? `${formatNumber(m.sell_price)} Cr` : '—'}
                              </td>
                              <td className="mono">
                                {m.demand > 0 ? formatNumber(m.demand) : '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ) : null}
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
                No active or pending conflicts in {detail.system.name}.
              </p>
            </div>
          ) : (
            <div className="conflict-grid" style={{ marginBlockEnd: 0 }}>
              {detail.conflicts.map((c, idx) => (
                <div className="conflict-card" key={`${c.faction1_name}-${c.faction2_name}-${idx}`}>
                  <div className="conflict-head">
                    <span
                      className="state-pill state-danger"
                      style={{ display: 'inline-flex', gap: '5px' }}
                    >
                      <Swords size={12} strokeWidth={1.75} aria-hidden="true" />
                      <span>{c.war_type}</span>
                    </span>
                    <span className="muted" style={{ fontSize: '0.78rem' }}>
                      {c.status}
                    </span>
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
