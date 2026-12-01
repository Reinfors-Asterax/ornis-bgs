import { useDeferredValue, useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Clock,
  Compass,
  ExternalLink,
  Globe,
  Layers,
  Link2,
  MapPin,
  MessageSquare,
  Pin,
  Radar,
  Search,
  SlidersHorizontal,
  Swords,
  Users,
  X,
} from 'lucide-react';
import type {
  BgsStats,
  Conflict,
  FactionDetail,
  FactionSummary,
  NearbySystem,
  SystemDetail,
  SystemSummary,
} from '../types';
import {
  distanceFromSol,
  formatCompactNumber,
  formatDiscordSummary,
  formatEdToken,
  formatHappiness,
  formatNumber,
  formatRelativeTime,
  formatUtcTime,
  getNextTickWindowStatus,
  parseStateTags,
} from '../lib/format';
import { InfluenceChart } from './InfluenceChart';
import { FactionDonut } from './FactionDonut';

type SearchMode = 'systems' | 'factions' | 'conflicts';
type InspectorTab = 'overview' | 'factions' | 'nearby' | 'conflicts';
type FactionTab = 'overview' | 'systems' | 'conflicts';

const BGS_STATES = [
  '',
  'War',
  'CivilWar',
  'Election',
  'Boom',
  'Expansion',
  'Investment',
  'Outbreak',
  'Famine',
  'Lockdown',
  'Bust',
  'Retreat',
];
const CONFLICT_TYPES = [
  { value: '', label: 'All types' },
  { value: 'war', label: 'War' },
  { value: 'civilwar', label: 'Civil War' },
  { value: 'election', label: 'Election' },
];
const CLIENT_CACHE_TTL_MS = 30000;
const systemDetailCache = new Map<
  number,
  { detail: SystemDetail; nearby: NearbySystem[]; expiresAt: number }
>();
const factionDetailCache = new Map<number, { detail: FactionDetail; expiresAt: number }>();

interface ExplorerPageProps {
  stats: BgsStats | null;
  initialSystemAddress: number | null;
  initialFactionId: number | null;
  onClearInitial: () => void;
  isSystemWatched: (address: number) => boolean;
  isFactionWatched: (id: number) => boolean;
  onToggleWatchSystem: (address: number, name: string) => void;
  onToggleWatchFaction: (id: number, name: string) => void;
}

function stateTone(state: string): string {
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

export function ExplorerPage({
  stats,
  initialSystemAddress,
  initialFactionId,
  onClearInitial,
  isSystemWatched,
  isFactionWatched,
  onToggleWatchSystem,
  onToggleWatchFaction,
}: ExplorerPageProps) {
  const [mode, setMode] = useState<SearchMode>('systems');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('overview');
  const [factionTab, setFactionTab] = useState<FactionTab>('overview');
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [nearSystem, setNearSystem] = useState('');
  const [radiusLy, setRadiusLy] = useState('30');
  const [conflictType, setConflictType] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const deferredQuery = useDeferredValue(query);
  const deferredNear = useDeferredValue(nearSystem);

  const [systemResults, setSystemResults] = useState<SystemSummary[]>([]);
  const [nearOriginName, setNearOriginName] = useState<string | null>(null);
  const [factionResults, setFactionResults] = useState<FactionSummary[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [resultsOpen, setResultsOpen] = useState(false);
  const [searching, setSearching] = useState(false);

  const [selectedSystem, setSelectedSystem] = useState<SystemDetail | null>(null);
  const [nearbySystems, setNearbySystems] = useState<NearbySystem[]>([]);
  const [selectedFaction, setSelectedFaction] = useState<FactionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedDiscord, setCopiedDiscord] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function copyShareLink(hashPath: string) {
    const url = `${window.location.origin}/${hashPath}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function copyDiscordReport(detail: SystemDetail) {
    try {
      await navigator.clipboard.writeText(formatDiscordSummary(detail));
      setCopiedDiscord(true);
      setTimeout(() => setCopiedDiscord(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function loadSystemDetail(address: number) {
    setError(null);
    setSelectedFaction(null);
    setInspectorTab('overview');
    setResultsOpen(false);

    const cached = systemDetailCache.get(address);
    if (cached && Date.now() < cached.expiresAt) {
      setSelectedSystem(cached.detail);
      setNearbySystems(cached.nearby);
      return;
    }

    setDetailLoading(true);
    setNearbySystems([]);
    try {
      const [detailRes, nearbyRes] = await Promise.all([
        fetch(`/api/systems/${address}`),
        fetch(`/api/systems/${address}/nearby?radius=20&limit=15`),
      ]);
      if (!detailRes.ok) throw new Error('Failed to load system details');
      const detail = (await detailRes.json()) as SystemDetail;
      const nearby = nearbyRes.ok
        ? ((await nearbyRes.json()) as { data: NearbySystem[] }).data
        : [];
      setSelectedSystem(detail);
      setNearbySystems(nearby);
      if (systemDetailCache.size > 40) systemDetailCache.clear();
      systemDetailCache.set(address, {
        detail,
        nearby,
        expiresAt: Date.now() + CLIENT_CACHE_TTL_MS,
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDetailLoading(false);
    }
  }

  async function loadFactionDetail(id: number) {
    setError(null);
    setSelectedSystem(null);
    setNearbySystems([]);
    setFactionTab('overview');
    setResultsOpen(false);

    const cached = factionDetailCache.get(id);
    if (cached && Date.now() < cached.expiresAt) {
      setSelectedFaction(cached.detail);
      return;
    }

    setDetailLoading(true);
    try {
      const res = await fetch(`/api/factions/${id}`);
      if (!res.ok) throw new Error('Failed to load faction details');
      const data = (await res.json()) as FactionDetail;
      setSelectedFaction(data);
      if (factionDetailCache.size > 40) factionDetailCache.clear();
      factionDetailCache.set(id, { detail: data, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDetailLoading(false);
    }
  }

  useEffect(() => {
    if (initialSystemAddress !== null) {
      void loadSystemDetail(initialSystemAddress);
      onClearInitial();
    } else if (initialFactionId !== null) {
      void loadFactionDetail(initialFactionId);
      onClearInitial();
    }
  }, [initialSystemAddress, initialFactionId, onClearInitial]);

  useEffect(() => {
    const controller = new AbortController();
    const q = deferredQuery.trim();
    const near = deferredNear.trim();

    async function runQuery() {
      if (mode === 'systems' && !q && !near) {
        setSystemResults([]);
        setNearOriginName(null);
        return;
      }
      if (mode === 'factions' && !q) {
        setFactionResults([]);
        return;
      }

      setSearching(true);
      setError(null);
      try {
        if (mode === 'systems') {
          const params = new URLSearchParams({ limit: '24' });
          if (q) params.set('q', q);
          if (stateFilter) params.set('state', stateFilter);
          if (near) {
            params.set('near', near);
            params.set('radius', radiusLy || '30');
          }
          const res = await fetch(`/api/systems?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error('Failed to search systems');
          const json = (await res.json()) as {
            data: SystemSummary[];
            origin?: { name: string } | null;
            error?: string;
          };
          setSystemResults(json.data);
          setNearOriginName(json.origin?.name ?? null);
          if (json.error) setError(json.error);
        } else if (mode === 'factions') {
          const res = await fetch(`/api/factions?q=${encodeURIComponent(q)}&limit=24`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error('Failed to search factions');
          const json = (await res.json()) as { data: FactionSummary[] };
          setFactionResults(json.data);
        } else {
          const params = new URLSearchParams({ limit: '40' });
          if (q) params.set('q', q);
          if (conflictType) params.set('type', conflictType);
          const res = await fetch(`/api/conflicts?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error('Failed to load conflicts');
          const json = (await res.json()) as { data: Conflict[] };
          setConflicts(json.data);
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setError((err as Error).message);
        }
      } finally {
        setSearching(false);
      }
    }

    void runQuery();
    return () => controller.abort();
  }, [mode, deferredQuery, stateFilter, deferredNear, radiusLy, conflictType]);

  const showSearchResults =
    resultsOpen &&
    ((mode === 'systems' &&
      (deferredQuery.trim().length > 0 || deferredNear.trim().length > 0)) ||
      (mode === 'factions' && deferredQuery.trim().length > 0));

  return (
    <div className="explorer-shell">
      <div className="ops-ribbon" aria-label="Galaxy status">
        <div className="ops-ribbon-items">
          <span className="ops-ribbon-stat">
            <Globe size={14} strokeWidth={1.75} aria-hidden="true" />
            <strong className="num">{stats ? formatNumber(stats.systems) : '—'}</strong>
            <span className="muted">systems</span>
          </span>
          <span className="ops-ribbon-sep" aria-hidden="true" />
          <span className="ops-ribbon-stat">
            <Users size={14} strokeWidth={1.75} aria-hidden="true" />
            <strong className="num">{stats ? formatNumber(stats.factions) : '—'}</strong>
            <span className="muted">factions</span>
          </span>
          <span className="ops-ribbon-sep" aria-hidden="true" />
          <span className="ops-ribbon-stat">
            <Swords size={14} strokeWidth={1.75} aria-hidden="true" />
            <strong className="num">{stats ? formatNumber(stats.activeConflicts) : '—'}</strong>
            <span className="muted">conflicts</span>
          </span>
        </div>

        <div className="ops-ribbon-tick mono">
          <Clock size={13} strokeWidth={1.75} style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <span title={formatUtcTime(stats?.latestTick)}>
            {stats?.latestTick
              ? `Tick ${formatRelativeTime(stats.latestTick)}`
              : getNextTickWindowStatus()}
          </span>
        </div>
      </div>

      {/* Full-width Search & Mode Bar */}
      <section className="search-bar-card" aria-label="Search galaxy">
        <div className="search-bar-top">
          <div className="segmented" style={{ minInlineSize: '260px' }} role="tablist" aria-label="Search mode">
            <button
              type="button"
              role="tab"
              className="seg-btn"
              aria-selected={mode === 'systems'}
              onClick={() => setMode('systems')}
            >
              Systems
            </button>
            <button
              type="button"
              role="tab"
              className="seg-btn"
              aria-selected={mode === 'factions'}
              onClick={() => setMode('factions')}
            >
              Factions
            </button>
            <button
              type="button"
              role="tab"
              className="seg-btn"
              aria-selected={mode === 'conflicts'}
              onClick={() => {
                setMode('conflicts');
                setSelectedSystem(null);
                setSelectedFaction(null);
              }}
            >
              Conflicts
            </button>
          </div>

          <div className="input-wrap" style={{ flex: 1, minInlineSize: '220px' }}>
            <Search size={16} strokeWidth={1.75} className="input-icon" aria-hidden="true" />
            <input
              type="search"
              className="field"
              placeholder={
                mode === 'systems'
                  ? 'Search star system (e.g. Sol, Shinrarta Dezhra)...'
                  : mode === 'factions'
                    ? 'Search minor faction name...'
                    : 'Search conflicts by system or faction...'
              }
              aria-label={`Search ${mode}`}
              value={query}
              onFocus={() => setResultsOpen(true)}
              onChange={(e) => {
                setQuery(e.target.value);
                setResultsOpen(true);
              }}
            />
          </div>

          {mode === 'systems' ? (
            <button
              type="button"
              className={
                filtersOpen || stateFilter || nearSystem.trim()
                  ? 'btn btn-sm filter-toggle-active'
                  : 'btn btn-sm'
              }
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((prev) => !prev)}
            >
              <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Filters</span>
              {(stateFilter ? 1 : 0) + (nearSystem.trim() ? 1 : 0) > 0 ? (
                <span className="tab-count">
                  {(stateFilter ? 1 : 0) + (nearSystem.trim() ? 1 : 0)}
                </span>
              ) : null}
            </button>
          ) : null}

          {selectedSystem || selectedFaction ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setSelectedSystem(null);
                setSelectedFaction(null);
                setNearbySystems([]);
              }}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Clear view</span>
            </button>
          ) : null}
        </div>

        {mode === 'systems' && filtersOpen ? (
          <div className="filters-drawer">
            <div className="near-filter-group">
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                Around system:
              </span>
              <div className="input-wrap" style={{ inlineSize: '200px' }}>
                <MapPin size={15} strokeWidth={1.75} className="input-icon" aria-hidden="true" />
                <input
                  type="search"
                  className="field"
                  placeholder="Near system (e.g. Sol)..."
                  aria-label="Reference system for distance search"
                  value={nearSystem}
                  onFocus={() => setResultsOpen(true)}
                  onChange={(e) => {
                    setNearSystem(e.target.value);
                    setResultsOpen(true);
                  }}
                />
              </div>
              <div className="radius-wrap">
                <input
                  type="text"
                  inputMode="numeric"
                  className="radius-input mono"
                  aria-label="Search radius in light years"
                  value={radiusLy}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/[^\d]/g, '').slice(0, 3);
                    setRadiusLy(digits);
                    setResultsOpen(true);
                  }}
                />
                <span className="radius-unit mono">Ly</span>
              </div>
              {stateFilter || nearSystem.trim() ? (
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: '0.8rem', marginInlineStart: 'auto' }}
                  onClick={() => {
                    setStateFilter('');
                    setNearSystem('');
                    setRadiusLy('30');
                  }}
                >
                  Reset filters
                </button>
              ) : null}
            </div>

            <div className="chip-row" role="group" aria-label="Filter by BGS state">
              {BGS_STATES.map((st) => (
                <button
                  key={st || 'all'}
                  type="button"
                  className="filter-chip"
                  aria-pressed={stateFilter === st}
                  onClick={() => {
                    setStateFilter(st);
                    if (query.trim() || nearSystem.trim()) setResultsOpen(true);
                  }}
                >
                  {st || 'All states'}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {mode === 'conflicts' ? (
          <div className="chip-row" role="group" aria-label="Filter by conflict type">
            {CONFLICT_TYPES.map((ct) => (
              <button
                key={ct.value || 'all'}
                type="button"
                className="filter-chip"
                aria-pressed={conflictType === ct.value}
                onClick={() => setConflictType(ct.value)}
              >
                {ct.label}
              </button>
            ))}
          </div>
        ) : null}

        {showSearchResults ? (
          <div className="search-results-wrap">
            {mode === 'systems' && nearOriginName ? (
              <div className="muted" style={{ fontSize: '0.8rem', marginBlockEnd: '8px' }}>
                Showing systems{stateFilter ? ` in ${stateFilter}` : ''} within{' '}
                <strong className="mono">{radiusLy || 30} Ly</strong> of{' '}
                <strong>{nearOriginName}</strong>
              </div>
            ) : null}
            <div className="search-results-grid" aria-label="Search results">
              {searching ? (
                <p className="muted" style={{ margin: '4px 0', fontSize: '0.86rem' }}>
                  Searching...
                </p>
              ) : mode === 'systems' ? (
                systemResults.length === 0 ? (
                  <p className="muted" style={{ margin: '4px 0', fontSize: '0.86rem' }}>
                    No matching systems found.
                  </p>
                ) : (
                  systemResults.map((sys) => (
                    <button
                      key={sys.system_address}
                      type="button"
                      className="result-card"
                      onClick={() => void loadSystemDetail(sys.system_address)}
                    >
                      <div className="list-item-top">
                        <span>{sys.name}</span>
                        <span className="mono muted" style={{ fontSize: '0.74rem' }}>
                          {sys.distance_ly !== undefined
                            ? `${Number(sys.distance_ly).toFixed(2)} Ly`
                            : formatRelativeTime(sys.updated_at)}
                        </span>
                      </div>
                      <div className="list-item-sub">
                        <span>{sys.controlling_faction ?? 'Uncontrolled'}</span>
                        <span>{formatEdToken(sys.economy)}</span>
                      </div>
                    </button>
                  ))
                )
              ) : factionResults.length === 0 ? (
                <p className="muted" style={{ margin: '4px 0', fontSize: '0.86rem' }}>
                  No matching factions found.
                </p>
              ) : (
                factionResults.map((fac) => (
                  <button
                    key={fac.id}
                    type="button"
                    className="result-card"
                    onClick={() => void loadFactionDetail(fac.id)}
                  >
                    <div className="list-item-top">
                      <span>{fac.name}</span>
                      <span className="mono muted" style={{ fontSize: '0.74rem' }}>
                        {fac.system_count} sys
                      </span>
                    </div>
                    <div className="list-item-sub">
                      <span>{formatEdToken(fac.government)}</span>
                      <span>{fac.allegiance ?? '—'}</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        ) : null}
      </section>

      {error ? (
        <p style={{ color: 'var(--err)', margin: 0, fontSize: '0.9rem' }}>{error}</p>
      ) : null}

      {/* Full-Width Inspector or Conflicts Directory */}
      <section className="inspector-stack" aria-label="Workspace inspector">
        {detailLoading ? (
          <div className="inspector-card">
            <div className="skeleton-stack" aria-label="Loading details">
              <div className="skeleton-line" style={{ blockSize: '42px', inlineSize: '42%' }} />
              <div className="skeleton-line" style={{ blockSize: '84px' }} />
              <div className="skeleton-line" style={{ blockSize: '240px' }} />
            </div>
          </div>
        ) : selectedSystem ? (
          <>
            <div className="entity-banner">
              <div className="inspector-hero-top">
                <div>
                  <div className="inspector-title-row">
                    <h1 className="entity-banner-title">{selectedSystem.system.name}</h1>
                    {selectedSystem.system.allegiance ? (
                      <span className="banner-badge">{selectedSystem.system.allegiance}</span>
                    ) : null}
                  </div>
                  <div className="entity-banner-meta mono">
                    <MapPin size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      {selectedSystem.system.x !== undefined
                        ? `${Number(selectedSystem.system.x).toFixed(2)}, ${Number(
                            selectedSystem.system.y
                          ).toFixed(2)}, ${Number(selectedSystem.system.z).toFixed(2)}`
                        : `Addr ${selectedSystem.system.system_address}`}
                    </span>
                    {distanceFromSol(
                      selectedSystem.system.x,
                      selectedSystem.system.y,
                      selectedSystem.system.z
                    ) ? (
                      <>
                        <span>·</span>
                        <span>
                          {distanceFromSol(
                            selectedSystem.system.x,
                            selectedSystem.system.y,
                            selectedSystem.system.z
                          )}
                        </span>
                      </>
                    ) : null}
                    <span>·</span>
                    <span title={formatUtcTime(selectedSystem.system.updated_at)}>
                      Updated {formatRelativeTime(selectedSystem.system.updated_at)}
                    </span>
                  </div>
                </div>

                <div className="inspector-actions">
                  <button
                    type="button"
                    className="banner-btn"
                    onClick={() => void copyDiscordReport(selectedSystem)}
                  >
                    {copiedDiscord ? (
                      <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span>{copiedDiscord ? 'Copied' : 'Discord'}</span>
                  </button>
                  <button
                    type="button"
                    className="banner-btn"
                    onClick={() =>
                      void copyShareLink(`#system/${selectedSystem.system.system_address}`)
                    }
                  >
                    {copiedLink ? (
                      <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span>{copiedLink ? 'Copied' : 'Share'}</span>
                  </button>
                  <button
                    type="button"
                    className={
                      isSystemWatched(selectedSystem.system.system_address)
                        ? 'banner-btn banner-btn-accent'
                        : 'banner-btn'
                    }
                    onClick={() =>
                      onToggleWatchSystem(
                        selectedSystem.system.system_address,
                        selectedSystem.system.name
                      )
                    }
                  >
                    <Pin size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      {isSystemWatched(selectedSystem.system.system_address) ? 'Pinned' : 'Pin'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="entity-banner-stats">
                <div>
                  <span className="banner-stat-label">Controlling faction</span>
                  <span className="banner-stat-val">
                    {selectedSystem.system.controlling_faction ?? '—'}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Population</span>
                  <span className="banner-stat-val num">
                    {formatNumber(selectedSystem.system.population)}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Government</span>
                  <span className="banner-stat-val">
                    {formatEdToken(selectedSystem.system.government)}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Security</span>
                  <span className="banner-stat-val">
                    {formatEdToken(selectedSystem.system.security)}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Economy</span>
                  <span className="banner-stat-val">
                    {formatEdToken(selectedSystem.system.economy)}
                  </span>
                </div>
              </div>
            </div>

            <div className="underline-tabs" role="tablist" aria-label="System inspector views">
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={inspectorTab === 'overview'}
                onClick={() => setInspectorTab('overview')}
              >
                <Activity size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Overview</span>
              </button>
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={inspectorTab === 'factions'}
                onClick={() => setInspectorTab('factions')}
              >
                <Layers size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Factions &amp; States</span>
                <span className="tab-count">{selectedSystem.factions.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={inspectorTab === 'nearby'}
                onClick={() => setInspectorTab('nearby')}
              >
                <Radar size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Nearby 20 Ly</span>
                <span className="tab-count">{nearbySystems.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={inspectorTab === 'conflicts'}
                onClick={() => setInspectorTab('conflicts')}
              >
                <Swords size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Conflicts</span>
                <span className="tab-count">{selectedSystem.conflicts.length}</span>
              </button>
            </div>

            {inspectorTab === 'overview' ? (
              <>
                <div className="analytics-card">
                  <div className="analytics-card-head">
                    <h2 className="analytics-card-title">Faction influence share</h2>
                    <span className="mono muted" style={{ fontSize: '0.78rem' }}>
                      {selectedSystem.factions.length} present
                    </span>
                  </div>
                  <FactionDonut
                    factions={selectedSystem.factions}
                    onSelectFaction={(id) => void loadFactionDetail(id)}
                  />
                </div>

                {selectedSystem.history.length >= 2 ? (
                  <div className="analytics-card">
                    <InfluenceChart history={selectedSystem.history} />
                  </div>
                ) : null}
              </>
            ) : null}

            {inspectorTab === 'factions' ? (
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
                      Present factions &amp; BGS states ({selectedSystem.factions.length})
                    </caption>
                    <thead>
                      <tr>
                        <th>Faction</th>
                        <th>Influence</th>
                        <th>Active, Pending &amp; Recovering</th>
                        <th>Government</th>
                        <th>Allegiance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedSystem.factions.map((fac) => {
                        const pct = Math.max(0, Math.min(100, Number(fac.influence) * 100));
                        const pending = parseStateTags(fac.pending_states);
                        const recovering = parseStateTags(fac.recovering_states);
                        return (
                          <tr key={fac.faction_id}>
                            <th>
                              <button
                                type="button"
                                className="link-btn"
                                onClick={() => void loadFactionDetail(fac.faction_id)}
                              >
                                {fac.name}
                              </button>
                            </th>
                            <td>
                              <div className="inline-bar-cell">
                                <span className="mono" style={{ minInlineSize: '52px' }}>
                                  {pct.toFixed(1)}%
                                </span>
                                <div className="inline-bar-track" aria-hidden="true">
                                  <div
                                    className="inline-bar-fill"
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className="state-cell">
                                <span className={stateTone(fac.state)}>{fac.state}</span>
                                {pending.map((st) => (
                                  <span
                                    key={`p-${st}`}
                                    className="sub-state-tag"
                                    title="Pending state"
                                  >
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
              </div>
            ) : null}

            {inspectorTab === 'nearby' ? (
              <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
                {nearbySystems.length === 0 ? (
                  <div className="detail-empty" style={{ minBlockSize: '220px' }}>
                    <Radar size={24} strokeWidth={1.5} aria-hidden="true" />
                    <p style={{ margin: 0 }}>
                      No other populated systems recorded within 20 Ly of{' '}
                      {selectedSystem.system.name}.
                    </p>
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
                        Populated systems within 20 Ly expansion range ({nearbySystems.length})
                      </caption>
                      <thead>
                        <tr>
                          <th>System</th>
                          <th>Distance</th>
                          <th>Controlling faction</th>
                          <th>Population</th>
                          <th>Allegiance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {nearbySystems.map((ns) => (
                          <tr key={ns.system_address}>
                            <th>
                              <button
                                type="button"
                                className="link-btn"
                                onClick={() => void loadSystemDetail(ns.system_address)}
                              >
                                {ns.name}
                              </button>
                            </th>
                            <td className="mono">{Number(ns.distance_ly).toFixed(2)} Ly</td>
                            <td>{ns.controlling_faction ?? '—'}</td>
                            <td className="num">{formatNumber(ns.population)}</td>
                            <td>{ns.allegiance ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : null}

            {inspectorTab === 'conflicts' ? (
              <div className="inspector-card">
                {selectedSystem.conflicts.length === 0 ? (
                  <div className="detail-empty" style={{ minBlockSize: '200px' }}>
                    <Swords size={24} strokeWidth={1.5} aria-hidden="true" />
                    <p style={{ margin: 0 }}>
                      No active or pending conflicts in {selectedSystem.system.name}.
                    </p>
                  </div>
                ) : (
                  <div className="conflict-grid" style={{ marginBlockEnd: 0 }}>
                    {selectedSystem.conflicts.map((c, idx) => (
                      <div
                        className="conflict-card"
                        key={`${c.faction1_name}-${c.faction2_name}-${idx}`}
                      >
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
        ) : selectedFaction ? (
          <>
            <div className="entity-banner">
              <div className="inspector-hero-top">
                <div>
                  <div className="inspector-title-row">
                    <h1 className="entity-banner-title">{selectedFaction.faction.name}</h1>
                    {selectedFaction.faction.allegiance ? (
                      <span className="banner-badge">{selectedFaction.faction.allegiance}</span>
                    ) : null}
                    <span
                      className="banner-badge"
                      style={{
                        background:
                          selectedFaction.faction.is_player_faction === 1
                            ? 'rgb(224 164 88 / 0.16)'
                            : 'rgb(243 237 226 / 0.08)',
                        color:
                          selectedFaction.faction.is_player_faction === 1 ? '#e0a458' : '#b8afa2',
                        borderColor:
                          selectedFaction.faction.is_player_faction === 1
                            ? 'rgb(224 164 88 / 0.35)'
                            : 'rgb(243 237 226 / 0.14)',
                      }}
                    >
                      {selectedFaction.faction.is_player_faction === 1
                        ? 'Player Faction'
                        : selectedFaction.faction.is_player_faction === 0
                          ? 'NPC Faction'
                          : 'Minor Faction'}
                    </span>
                  </div>
                  <div className="entity-banner-meta">
                    <span>{formatEdToken(selectedFaction.faction.government)}</span>
                    {selectedFaction.faction.home_system_name ? (
                      <>
                        <span>·</span>
                        <span>Home: {selectedFaction.faction.home_system_name}</span>
                      </>
                    ) : null}
                    <span>·</span>
                    <span title={formatUtcTime(selectedFaction.faction.updated_at)}>
                      Updated {formatRelativeTime(selectedFaction.faction.updated_at)}
                    </span>
                  </div>
                </div>

                <div className="inspector-actions">
                  <a
                    href={`https://inara.cz/elite/minorfactions/?search=${encodeURIComponent(
                      selectedFaction.faction.name
                    )}`}
                    target="_blank"
                    rel="noreferrer"
                    className="banner-btn"
                    style={{ textDecoration: 'none' }}
                  >
                    <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>Inara</span>
                  </a>
                  <button
                    type="button"
                    className="banner-btn"
                    onClick={() => void copyShareLink(`#faction/${selectedFaction.faction.id}`)}
                  >
                    {copiedLink ? (
                      <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span>{copiedLink ? 'Copied' : 'Share'}</span>
                  </button>
                  <button
                    type="button"
                    className={
                      isFactionWatched(selectedFaction.faction.id)
                        ? 'banner-btn banner-btn-accent'
                        : 'banner-btn'
                    }
                    onClick={() =>
                      onToggleWatchFaction(
                        selectedFaction.faction.id,
                        selectedFaction.faction.name
                      )
                    }
                  >
                    <Pin size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      {isFactionWatched(selectedFaction.faction.id) ? 'Pinned' : 'Pin'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="entity-banner-stats">
                <div>
                  <span className="banner-stat-label">Systems present</span>
                  <span className="banner-stat-val num">
                    {selectedFaction.summary.total_systems}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Systems controlled</span>
                  <span className="banner-stat-val num">
                    {selectedFaction.summary.controlled_systems}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Controlled population</span>
                  <span
                    className="banner-stat-val num"
                    title={formatNumber(selectedFaction.summary.controlled_population)}
                  >
                    {selectedFaction.summary.controlled_population > 0
                      ? formatCompactNumber(selectedFaction.summary.controlled_population)
                      : '—'}
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Average influence</span>
                  <span className="banner-stat-val mono">
                    {(selectedFaction.summary.avg_influence * 100).toFixed(1)}%
                  </span>
                </div>
                <div>
                  <span className="banner-stat-label">Active conflicts</span>
                  <span className="banner-stat-val num">
                    {selectedFaction.summary.active_conflicts}
                  </span>
                </div>
              </div>
            </div>

            <div className="underline-tabs" role="tablist" aria-label="Faction inspector views">
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={factionTab === 'overview'}
                onClick={() => setFactionTab('overview')}
              >
                <Activity size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Overview</span>
              </button>
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={factionTab === 'systems'}
                onClick={() => setFactionTab('systems')}
              >
                <Globe size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Systems</span>
                <span className="tab-count">{selectedFaction.systems.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                className="underline-tab"
                aria-selected={factionTab === 'conflicts'}
                onClick={() => setFactionTab('conflicts')}
              >
                <Swords size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>Conflicts</span>
                <span className="tab-count">{selectedFaction.conflicts.length}</span>
              </button>
            </div>

            {factionTab === 'overview' ? (
              <div className="analytics-grid">
                <div className="analytics-card">
                  <div className="analytics-card-head">
                    <h2 className="analytics-card-title">Strongest systems by influence</h2>
                    <span className="mono muted" style={{ fontSize: '0.78rem' }}>
                      Top {Math.min(selectedFaction.systems.length, 8)}
                    </span>
                  </div>
                  <div className="share-list">
                    {selectedFaction.systems.slice(0, 8).map((sys) => {
                      const pct = Math.max(0, Math.min(100, Number(sys.influence) * 100));
                      return (
                        <div className="share-row" key={sys.system_address}>
                          <div className="share-row-head">
                            <button
                              type="button"
                              className="link-btn"
                              style={{ color: 'var(--text)' }}
                              onClick={() => void loadSystemDetail(sys.system_address)}
                            >
                              {sys.system_name}
                            </button>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '8px',
                              }}
                            >
                              {sys.is_controlling ? (
                                <span className="state-pill state-ok">Controlling</span>
                              ) : null}
                              <span className={stateTone(sys.state)}>{sys.state}</span>
                              <span className="mono" style={{ fontWeight: 500 }}>
                                {pct.toFixed(1)}%
                              </span>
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
                      Across {selectedFaction.summary.total_systems} systems
                    </span>
                  </div>
                  <div className="state-cell" style={{ gap: '8px', marginBlockEnd: '18px' }}>
                    {Object.entries(selectedFaction.summary.state_counts)
                      .sort((a, b) => b[1] - a[1])
                      .map(([st, count]) => (
                        <span key={st} className={stateTone(st)}>
                          {st} ({count})
                        </span>
                      ))}
                  </div>
                  <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                    Player Minor Faction (PMF) ownership is not broadcast in live game journals;
                    use the Inara link above to check squadron affiliation.
                  </p>
                </div>
              </div>
            ) : null}

            {factionTab === 'systems' ? (
              <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="fac-systems-caption"
                  className="table-wrapper"
                  style={{ border: 'none', borderRadius: 0, maxBlockSize: 'none' }}
                >
                  <table className="factions-table spacious-table">
                    <caption id="fac-systems-caption">
                      System presence ({selectedFaction.systems.length})
                    </caption>
                    <thead>
                      <tr>
                        <th>System</th>
                        <th>Influence</th>
                        <th>States</th>
                        <th>Happiness</th>
                        <th>Updated</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedFaction.systems.map((s) => {
                        const pct = Math.max(0, Math.min(100, Number(s.influence) * 100));
                        const pending = parseStateTags(s.pending_states);
                        const recovering = parseStateTags(s.recovering_states);
                        return (
                          <tr key={s.system_address}>
                            <th>
                              <div
                                style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}
                              >
                                <button
                                  type="button"
                                  className="link-btn"
                                  onClick={() => void loadSystemDetail(s.system_address)}
                                >
                                  {s.system_name}
                                </button>
                                {s.is_controlling ? (
                                  <span className="state-pill state-ok">Control</span>
                                ) : null}
                              </div>
                            </th>
                            <td>
                              <div className="inline-bar-cell">
                                <span className="mono" style={{ minInlineSize: '52px' }}>
                                  {pct.toFixed(1)}%
                                </span>
                                <div className="inline-bar-track" aria-hidden="true">
                                  <div
                                    className="inline-bar-fill"
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className="state-cell">
                                <span className={stateTone(s.state)}>{s.state}</span>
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

            {factionTab === 'conflicts' ? (
              <div className="inspector-card">
                {selectedFaction.conflicts.length === 0 ? (
                  <div className="detail-empty" style={{ minBlockSize: '200px' }}>
                    <Swords size={24} strokeWidth={1.5} aria-hidden="true" />
                    <p style={{ margin: 0 }}>
                      No active or pending conflicts for {selectedFaction.faction.name}.
                    </p>
                  </div>
                ) : (
                  <div className="conflict-grid" style={{ marginBlockEnd: 0 }}>
                    {selectedFaction.conflicts.map((c, idx) => (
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
                              onClick={() => void loadSystemDetail(c.system_address!)}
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
        ) : mode === 'conflicts' ? (
          <div className="inspector-card">
            {searching ? (
              <div className="skeleton-stack">
                <div className="skeleton-line" />
                <div className="skeleton-line" />
                <div className="skeleton-line" />
              </div>
            ) : conflicts.length === 0 ? (
              <div className="detail-empty" style={{ minBlockSize: '260px' }}>
                <Swords size={26} strokeWidth={1.5} aria-hidden="true" />
                <p style={{ margin: 0 }}>No active conflicts recorded yet.</p>
              </div>
            ) : (
              <div className="conflict-grid" style={{ marginBlockEnd: 0 }}>
                {conflicts.map((c, idx) => (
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
                          style={{ fontSize: '0.82rem' }}
                          onClick={() => void loadSystemDetail(c.system_address!)}
                        >
                          {c.system_name}
                        </button>
                      ) : null}
                    </div>
                    <div className="conflict-score">
                      <span>{c.faction1_name}</span>
                      <span className="mono">
                        {c.faction1_won_days} — {c.faction2_won_days}
                      </span>
                      <span style={{ textAlign: 'right' }}>{c.faction2_name}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="inspector-card">
            <div className="detail-empty" style={{ minBlockSize: '300px' }}>
              <Compass size={30} strokeWidth={1.5} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <div style={{ display: 'grid', gap: '6px' }}>
                <p style={{ margin: 0, fontWeight: 500, color: 'var(--text)' }}>
                  Search for a star system or minor faction above
                </p>
                <p style={{ margin: 0, fontSize: '0.86rem' }}>
                  You can also switch to Conflicts or press <kbd className="kbd">Ctrl K</kbd> to
                  jump anywhere.
                </p>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
