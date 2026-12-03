import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Clock,
  Compass,
  Globe,
  MapPin,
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
  MassacreHub,
  SystemDetail,
  SystemSummary,
  TickRecord,
} from '../types';
import {
  formatEdToken,
  formatNumber,
  formatRelativeTime,
  formatUtcTime,
  getNextTickWindowStatus,
} from '../lib/format';
import { SystemInspector } from './SystemInspector';
import { FactionInspector } from './FactionInspector';

type SearchMode = 'systems' | 'factions' | 'conflicts' | 'massacre';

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
const EXPLORER_ECONOMIES = [
  'High Tech',
  'Industrial',
  'Refinery',
  'Extraction',
  'Agriculture',
  'Military',
  'Tourism',
  'Service',
  'Colony',
];
const CLIENT_CACHE_TTL_MS = 30000;
const systemDetailCache = new Map<string, { detail: SystemDetail; expiresAt: number }>();
const factionDetailCache = new Map<number, { detail: FactionDetail; expiresAt: number }>();
const searchResultsCache = new Map<
  string,
  {
    systems?: SystemSummary[];
    nearOriginName?: string | null;
    factions?: FactionSummary[];
    conflicts?: Conflict[];
    massacreHubs?: MassacreHub[];
    hasMore: boolean;
    expiresAt: number;
  }
>();
const inFlightPrefetches = new Set<string>();

function prefetchSystemDetail(address: string) {
  const cached = systemDetailCache.get(address);
  if (cached && Date.now() < cached.expiresAt) return;
  const key = `sys:${address}`;
  if (inFlightPrefetches.has(key)) return;
  inFlightPrefetches.add(key);
  fetch(`/api/systems/${address}`)
    .then((res) => (res.ok ? (res.json() as Promise<SystemDetail>) : null))
    .then((detail) => {
      if (!detail) return;
      if (systemDetailCache.size > 40) systemDetailCache.clear();
      systemDetailCache.set(address, { detail, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
    })
    .catch(() => {})
    .finally(() => inFlightPrefetches.delete(key));
}

function prefetchFactionDetail(id: number) {
  const cached = factionDetailCache.get(id);
  if (cached && Date.now() < cached.expiresAt) return;
  const key = `fac:${id}`;
  if (inFlightPrefetches.has(key)) return;
  inFlightPrefetches.add(key);
  fetch(`/api/factions/${id}`)
    .then((res) => (res.ok ? (res.json() as Promise<FactionDetail>) : null))
    .then((detail) => {
      if (!detail) return;
      if (factionDetailCache.size > 40) factionDetailCache.clear();
      factionDetailCache.set(id, { detail, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
    })
    .catch(() => {})
    .finally(() => inFlightPrefetches.delete(key));
}

interface NavTrailItem {
  kind: 'system' | 'faction';
  id: string;
  name: string;
}

interface ExplorerPageProps {
  stats: BgsStats | null;
  initialSystems?: SystemSummary[];
  activeSystemAddress: string | null;
  activeFactionId: number | null;
  routeExplorerMode?: 'massacre' | null;
  activeMassacreTarget?: string | null;
  onOpenSystem: (address: string) => void;
  onOpenFaction: (id: number) => void;
  onOpenMassacre?: (target?: string | null) => void;
  onClearSelection: () => void;
  isSystemWatched: (address: string) => boolean;
  isFactionWatched: (id: number) => boolean;
  onToggleWatchSystem: (address: string, name: string) => void;
  onToggleWatchFaction: (id: number, name: string) => void;
}

function matchesMassacreTarget(
  targetSystem: { system_address: string; name: string },
  targetQuery: string
): boolean {
  const key = targetQuery.trim().toLowerCase();
  return targetSystem.system_address === targetQuery || targetSystem.name.toLowerCase() === key;
}

export function ExplorerPage({
  stats,
  initialSystems = [],
  activeSystemAddress,
  activeFactionId,
  routeExplorerMode = null,
  activeMassacreTarget = null,
  onOpenSystem,
  onOpenFaction,
  onOpenMassacre,
  onClearSelection,
  isSystemWatched,
  isFactionWatched,
  onToggleWatchSystem,
  onToggleWatchFaction,
}: ExplorerPageProps) {
  const [mode, setMode] = useState<SearchMode>(() =>
    routeExplorerMode === 'massacre' ? 'massacre' : 'systems'
  );
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [economyFilter, setEconomyFilter] = useState('');
  const [nearSystem, setNearSystem] = useState('');
  const [debouncedNear, setDebouncedNear] = useState('');
  const [radiusLy, setRadiusLy] = useState('30');
  const [conflictType, setConflictType] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [systemResults, setSystemResults] = useState<SystemSummary[]>(initialSystems);
  const [nearOriginName, setNearOriginName] = useState<string | null>(null);
  const [factionResults, setFactionResults] = useState<FactionSummary[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [massacreHubs, setMassacreHubs] = useState<MassacreHub[]>([]);
  const massacreHubsRef = useRef<MassacreHub[]>(massacreHubs);
  massacreHubsRef.current = massacreHubs;
  const [selectedMassacreTargetAddr, setSelectedMassacreTargetAddr] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(initialSystems.length >= 24);
  const [loadingMore, setLoadingMore] = useState(false);
  const [resultsOpen, setResultsOpen] = useState(false);
  const [searching, setSearching] = useState(false);

  const [selectedSystem, setSelectedSystem] = useState<SystemDetail | null>(null);
  const [selectedFaction, setSelectedFaction] = useState<FactionDetail | null>(null);
  const [navTrail, setNavTrail] = useState<NavTrailItem[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [ticksOpen, setTicksOpen] = useState(false);
  const [tickHistory, setTickHistory] = useState<TickRecord[]>([]);
  const [ticksLoading, setTicksLoading] = useState(false);

  const searchCardRef = useRef<HTMLElement>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const expectedDrillKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedQuery(query.trim()), 120);
    return () => window.clearTimeout(id);
  }, [query]);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedNear(nearSystem.trim()), 180);
    return () => window.clearTimeout(id);
  }, [nearSystem]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (searchCardRef.current && !searchCardRef.current.contains(e.target as Node)) {
        setResultsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setResultsOpen(false);
        setTicksOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const navigateToSystem = useCallback(
    (address: string, pushCurrent = false) => {
      if (pushCurrent) {
        expectedDrillKeyRef.current = `system:${address}`;
        if (selectedSystem && selectedSystem.system.system_address !== address) {
          setNavTrail((prev) => [
            ...prev.slice(-14),
            {
              kind: 'system',
              id: selectedSystem.system.system_address,
              name: selectedSystem.system.name,
            },
          ]);
        } else if (selectedFaction) {
          setNavTrail((prev) => [
            ...prev.slice(-14),
            {
              kind: 'faction',
              id: String(selectedFaction.faction.id),
              name: selectedFaction.faction.name,
            },
          ]);
        }
      } else {
        expectedDrillKeyRef.current = null;
        setNavTrail([]);
      }
      setResultsOpen(false);
      onOpenSystem(address);
    },
    [selectedSystem, selectedFaction, onOpenSystem]
  );

  const navigateToFaction = useCallback(
    (id: number, pushCurrent = false) => {
      if (pushCurrent) {
        expectedDrillKeyRef.current = `faction:${id}`;
        if (selectedSystem) {
          setNavTrail((prev) => [
            ...prev.slice(-14),
            {
              kind: 'system',
              id: selectedSystem.system.system_address,
              name: selectedSystem.system.name,
            },
          ]);
        } else if (selectedFaction && selectedFaction.faction.id !== id) {
          setNavTrail((prev) => [
            ...prev.slice(-14),
            {
              kind: 'faction',
              id: String(selectedFaction.faction.id),
              name: selectedFaction.faction.name,
            },
          ]);
        }
      } else {
        expectedDrillKeyRef.current = null;
        setNavTrail([]);
      }
      setResultsOpen(false);
      onOpenFaction(id);
    },
    [selectedSystem, selectedFaction, onOpenFaction]
  );

  const handleBack = useCallback(() => {
    if (navTrail.length === 0) return;
    window.history.back();
  }, [navTrail.length]);

  useEffect(() => {
    const currentKey =
      activeSystemAddress !== null
        ? `system:${activeSystemAddress}`
        : activeFactionId !== null
          ? `faction:${activeFactionId}`
          : null;

    if (currentKey === null) {
      expectedDrillKeyRef.current = null;
      setNavTrail([]);
    } else if (expectedDrillKeyRef.current === currentKey) {
      expectedDrillKeyRef.current = null;
    } else {
      // Navigation came from browser Back/Forward, CommandPalette, or direct URL
      setNavTrail((prev) => {
        if (prev.length === 0) return prev;
        const top = prev[prev.length - 1];
        if (`${top.kind}:${top.id}` === currentKey) {
          return prev.slice(0, -1);
        }
        const matchIdx = prev.findIndex((item) => `${item.kind}:${item.id}` === currentKey);
        return matchIdx >= 0 ? prev.slice(0, matchIdx) : [];
      });
    }
  }, [activeSystemAddress, activeFactionId]);

  useEffect(() => {
    detailAbortRef.current?.abort();

    if (activeSystemAddress !== null) {
      const address = activeSystemAddress;
      setError(null);
      setSelectedFaction(null);
      setResultsOpen(false);

      const cached = systemDetailCache.get(address);
      if (cached && Date.now() < cached.expiresAt) {
        setSelectedSystem(cached.detail);
        setDetailLoading(false);
        return;
      }

      setSelectedSystem(null);
      const controller = new AbortController();
      detailAbortRef.current = controller;
      setDetailLoading(true);

      fetch(`/api/systems/${address}`, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error('Failed to load system details');
          return res.json() as Promise<SystemDetail>;
        })
        .then((detail) => {
          setSelectedSystem(detail);
          if (systemDetailCache.size > 40) systemDetailCache.clear();
          systemDetailCache.set(address, { detail, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
        })
        .catch((err) => {
          if ((err as Error).name !== 'AbortError') {
            setSelectedSystem(null);
            setError((err as Error).message);
          }
        })
        .finally(() => {
          if (detailAbortRef.current === controller) setDetailLoading(false);
        });

      return () => controller.abort();
    }

    if (activeFactionId !== null) {
      const id = activeFactionId;
      setError(null);
      setSelectedSystem(null);
      setResultsOpen(false);

      const cached = factionDetailCache.get(id);
      if (cached && Date.now() < cached.expiresAt) {
        setSelectedFaction(cached.detail);
        setDetailLoading(false);
        return;
      }

      setSelectedFaction(null);
      const controller = new AbortController();
      detailAbortRef.current = controller;
      setDetailLoading(true);

      fetch(`/api/factions/${id}`, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error('Failed to load faction details');
          return res.json() as Promise<FactionDetail>;
        })
        .then((data) => {
          setSelectedFaction(data);
          if (factionDetailCache.size > 40) factionDetailCache.clear();
          factionDetailCache.set(id, { detail: data, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
        })
        .catch((err) => {
          if ((err as Error).name !== 'AbortError') {
            setSelectedFaction(null);
            setError((err as Error).message);
          }
        })
        .finally(() => {
          if (detailAbortRef.current === controller) setDetailLoading(false);
        });

      return () => controller.abort();
    }

    // Both null (#explorer) -> clear active inspector
    setSelectedSystem(null);
    setSelectedFaction(null);
    setDetailLoading(false);
  }, [activeSystemAddress, activeFactionId]);

  useEffect(() => {
    if (routeExplorerMode === 'massacre') {
      setMode('massacre');
      if (!activeMassacreTarget) {
        setSelectedMassacreTargetAddr(null);
      }
    }
  }, [routeExplorerMode, activeMassacreTarget]);

  useEffect(() => {
    const controller = new AbortController();
    const q = debouncedQuery;
    const near = debouncedNear;

    async function runQuery() {
      // Seed default systems directory instantly from App-level preloaded systems
      if (
        mode === 'systems' &&
        !q &&
        !near &&
        !stateFilter &&
        !economyFilter &&
        initialSystems.length > 0
      ) {
        setSystemResults(initialSystems);
        setNearOriginName(null);
        setHasMore(initialSystems.length >= 24);
        setSearching(false);
        return;
      }

      const targetRef =
        mode === 'massacre' && !q && !near && activeMassacreTarget ? activeMassacreTarget : null;
      if (
        targetRef &&
        massacreHubsRef.current.some((hub) => matchesMassacreTarget(hub.target_system, targetRef))
      ) {
        setSearching(false);
        return;
      }

      const searchKey =
        mode === 'systems'
          ? `sys:${q.toLowerCase()}:${stateFilter}:${economyFilter}:${near.toLowerCase()}:${radiusLy || '30'}`
          : mode === 'factions'
            ? `fac:${q.toLowerCase()}`
            : mode === 'massacre'
              ? `mass:${(q || near || targetRef || 'sol').toLowerCase()}:${radiusLy || '50'}`
              : `conf:${q.toLowerCase()}:${conflictType}`;

      const cached = searchResultsCache.get(searchKey);
      if (cached && Date.now() < cached.expiresAt) {
        if (mode === 'systems' && cached.systems) {
          setSystemResults(cached.systems);
          setNearOriginName(cached.nearOriginName ?? null);
        } else if (mode === 'factions' && cached.factions) {
          setFactionResults(cached.factions);
        } else if (mode === 'massacre' && cached.massacreHubs) {
          setMassacreHubs(cached.massacreHubs);
          setNearOriginName(cached.nearOriginName ?? null);
        } else if (mode === 'conflicts' && cached.conflicts) {
          setConflicts(cached.conflicts);
        }
        setHasMore(cached.hasMore);
        setSearching(false);
        return;
      }

      setSearching(true);
      setError(null);
      try {
        if (mode === 'systems') {
          const params = new URLSearchParams({ limit: '24', offset: '0' });
          if (q) params.set('q', q);
          if (stateFilter) params.set('state', stateFilter);
          if (economyFilter) params.set('economy', economyFilter);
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
            hasMore?: boolean;
            error?: string;
          };
          setSystemResults(json.data);
          setNearOriginName(json.origin?.name ?? null);
          setHasMore(Boolean(json.hasMore));
          if (json.error) setError(json.error);
          else {
            if (searchResultsCache.size > 60) searchResultsCache.clear();
            searchResultsCache.set(searchKey, {
              systems: json.data,
              nearOriginName: json.origin?.name ?? null,
              hasMore: Boolean(json.hasMore),
              expiresAt: Date.now() + CLIENT_CACHE_TTL_MS,
            });
          }
        } else if (mode === 'factions') {
          const res = await fetch(
            `/api/factions?q=${encodeURIComponent(q)}&limit=24&offset=0`,
            { signal: controller.signal }
          );
          if (!res.ok) throw new Error('Failed to search factions');
          const json = (await res.json()) as { data: FactionSummary[]; hasMore?: boolean };
          setFactionResults(json.data);
          setHasMore(Boolean(json.hasMore));
          if (searchResultsCache.size > 60) searchResultsCache.clear();
          searchResultsCache.set(searchKey, {
            factions: json.data,
            hasMore: Boolean(json.hasMore),
            expiresAt: Date.now() + CLIENT_CACHE_TTL_MS,
          });
        } else if (mode === 'massacre') {
          const ref = q || near || targetRef || 'Sol';
          const params = new URLSearchParams({
            near: ref,
            radius: radiusLy || '50',
            limit: '40',
          });
          const res = await fetch(`/api/systems/massacre?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error('Failed to load massacre hubs');
          const json = (await res.json()) as {
            data: MassacreHub[];
            origin?: { name: string } | null;
            error?: string;
          };
          setMassacreHubs(json.data ?? []);
          setNearOriginName(json.origin?.name ?? ref);
          setHasMore(false);
          if (json.error) setError(json.error);
          else {
            if (searchResultsCache.size > 60) searchResultsCache.clear();
            searchResultsCache.set(searchKey, {
              massacreHubs: json.data ?? [],
              nearOriginName: json.origin?.name ?? ref,
              hasMore: false,
              expiresAt: Date.now() + CLIENT_CACHE_TTL_MS,
            });
          }
        } else {
          const params = new URLSearchParams({ limit: '30', offset: '0' });
          if (q) params.set('q', q);
          if (conflictType) params.set('type', conflictType);
          const res = await fetch(`/api/conflicts?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok) throw new Error('Failed to load conflicts');
          const json = (await res.json()) as { data: Conflict[]; hasMore?: boolean };
          setConflicts(json.data);
          setHasMore(Boolean(json.hasMore));
          if (searchResultsCache.size > 60) searchResultsCache.clear();
          searchResultsCache.set(searchKey, {
            conflicts: json.data,
            hasMore: Boolean(json.hasMore),
            expiresAt: Date.now() + CLIENT_CACHE_TTL_MS,
          });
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
  }, [mode, debouncedQuery, stateFilter, economyFilter, debouncedNear, radiusLy, conflictType, activeMassacreTarget]);

  async function loadMore() {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      if (mode === 'systems') {
        const params = new URLSearchParams({
          limit: '24',
          offset: String(systemResults.length),
        });
        if (debouncedQuery) params.set('q', debouncedQuery);
        if (stateFilter) params.set('state', stateFilter);
        if (economyFilter) params.set('economy', economyFilter);
        if (debouncedNear) {
          params.set('near', debouncedNear);
          params.set('radius', radiusLy || '30');
        }
        const res = await fetch(`/api/systems?${params.toString()}`);
        if (res.ok) {
          const json = (await res.json()) as { data: SystemSummary[]; hasMore?: boolean };
          setSystemResults((prev) => [...prev, ...json.data]);
          setHasMore(Boolean(json.hasMore));
        }
      } else if (mode === 'factions') {
        const res = await fetch(
          `/api/factions?q=${encodeURIComponent(debouncedQuery)}&limit=24&offset=${factionResults.length}`
        );
        if (res.ok) {
          const json = (await res.json()) as { data: FactionSummary[]; hasMore?: boolean };
          setFactionResults((prev) => [...prev, ...json.data]);
          setHasMore(Boolean(json.hasMore));
        }
      } else {
        const params = new URLSearchParams({
          limit: '30',
          offset: String(conflicts.length),
        });
        if (debouncedQuery) params.set('q', debouncedQuery);
        if (conflictType) params.set('type', conflictType);
        const res = await fetch(`/api/conflicts?${params.toString()}`);
        if (res.ok) {
          const json = (await res.json()) as { data: Conflict[]; hasMore?: boolean };
          setConflicts((prev) => [...prev, ...json.data]);
          setHasMore(Boolean(json.hasMore));
        }
      }
    } finally {
      setLoadingMore(false);
    }
  }

  async function toggleTickHistory() {
    const next = !ticksOpen;
    setTicksOpen(next);
    if (next && tickHistory.length === 0) {
      setTicksLoading(true);
      try {
        const res = await fetch('/api/ticks?limit=10');
        if (res.ok) {
          const json = (await res.json()) as { data: TickRecord[] };
          setTickHistory(json.data);
        }
      } finally {
        setTicksLoading(false);
      }
    }
  }

  const groupedMassacreTargets = useMemo(() => {
    const groups = new Map<
      string,
      {
        target: MassacreHub['target_system'];
        hubs: MassacreHub[];
        totalFactions: number;
        bestPurity: number;
      }
    >();
    for (const hub of massacreHubs) {
      const key = hub.target_system.system_address;
      const existing = groups.get(key);
      if (existing) {
        existing.hubs.push(hub);
        existing.totalFactions += hub.faction_count;
        if (
          hub.anarchy_targets_10ly !== undefined &&
          hub.anarchy_targets_10ly < existing.bestPurity
        ) {
          existing.bestPurity = hub.anarchy_targets_10ly;
        }
      } else {
        groups.set(key, {
          target: hub.target_system,
          hubs: [hub],
          totalFactions: hub.faction_count,
          bestPurity: hub.anarchy_targets_10ly ?? 99,
        });
      }
    }
    const list = [...groups.values()];
    for (const g of list) {
      g.hubs.sort(
        (a, b) =>
          (a.anarchy_targets_10ly ?? 99) - (b.anarchy_targets_10ly ?? 99) ||
          b.faction_count - a.faction_count ||
          a.target_system.distance_ly - b.target_system.distance_ly
      );
    }
    list.sort(
      (a, b) =>
        Number(b.target.name === nearOriginName) - Number(a.target.name === nearOriginName) ||
        a.bestPurity - b.bestPurity ||
        b.hubs.length - a.hubs.length ||
        b.totalFactions - a.totalFactions
    );
    return list;
  }, [massacreHubs, nearOriginName]);

  const activeMassacreGroup = useMemo(() => {
    if (activeMassacreTarget) {
      const match = groupedMassacreTargets.find((g) =>
        matchesMassacreTarget(g.target, activeMassacreTarget)
      );
      if (match) return match;
    }
    return selectedMassacreTargetAddr
      ? (groupedMassacreTargets.find(
          (g) => g.target.system_address === selectedMassacreTargetAddr
        ) ?? null)
      : null;
  }, [groupedMassacreTargets, activeMassacreTarget, selectedMassacreTargetAddr]);

  useEffect(() => {
    if (!activeMassacreTarget) return;
    const match = groupedMassacreTargets.find((g) =>
      matchesMassacreTarget(g.target, activeMassacreTarget)
    );
    if (match) {
      setSelectedMassacreTargetAddr(match.target.system_address);
    }
  }, [activeMassacreTarget, groupedMassacreTargets]);

  const hasDetailOpen = Boolean(selectedSystem || selectedFaction);
  const showSearchResults =
    hasDetailOpen &&
    resultsOpen &&
    ((mode === 'systems' &&
      (debouncedQuery.length > 0 ||
        debouncedNear.length > 0 ||
        stateFilter.length > 0 ||
        economyFilter.length > 0)) ||
      (mode === 'factions' && debouncedQuery.length > 0));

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
          {stats?.recentSystems15m !== undefined || stats?.recentMarkets15m !== undefined ? (
            <>
              <span className="ops-ribbon-sep" aria-hidden="true" />
              <span className="ops-ribbon-stat" title="EDDN updates in the last 15 minutes">
                <span className="muted">Pulse 15m:</span>
                <strong className="num">{formatNumber(stats?.recentSystems15m ?? 0)}</strong>
                <span className="muted">sys</span>
                <span className="muted">/</span>
                <strong className="num">{formatNumber(stats?.recentMarkets15m ?? 0)}</strong>
                <span className="muted">mkts</span>
              </span>
            </>
          ) : null}
          {stats?.latestSystemUpdate ? (
            <>
              <span className="ops-ribbon-sep" aria-hidden="true" />
              <span
                className="ops-ribbon-stat"
                title={`Latest EDDN system ingestion: ${formatUtcTime(stats.latestSystemUpdate)}`}
              >
                <span className="muted">Freshness:</span>
                <strong
                  className="mono"
                  style={{
                    color:
                      Date.now() - new Date(stats.latestSystemUpdate).getTime() < 10 * 60 * 1000
                        ? 'var(--ok)'
                        : 'var(--accent)',
                  }}
                >
                  {formatRelativeTime(stats.latestSystemUpdate)}
                </strong>
              </span>
            </>
          ) : null}
        </div>

        <div style={{ position: 'relative' }}>
          <button
            type="button"
            className="ops-ribbon-tick tick-trigger mono"
            aria-expanded={ticksOpen}
            title={formatUtcTime(stats?.latestTick)}
            onClick={() => void toggleTickHistory()}
          >
            <Clock size={13} strokeWidth={1.75} style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span>
              {stats?.latestTick
                ? `Tick ${formatRelativeTime(stats.latestTick)}`
                : getNextTickWindowStatus()}
            </span>
          </button>

          {ticksOpen ? (
            <div className="tick-popover" role="region" aria-label="Recent BGS ticks">
              <div className="tick-popover-head">
                <strong>Recent daily ticks</strong>
                <span className="muted mono" style={{ fontSize: '0.72rem' }}>
                  UTC
                </span>
              </div>
              {stats?.latestTick ? (
                <div
                  className="muted mono"
                  style={{ fontSize: '0.74rem', marginBlockEnd: '6px' }}
                >
                  Next est. tick:{' '}
                  {formatRelativeTime(
                    new Date(new Date(stats.latestTick).getTime() + 24 * 60 * 60 * 1000).toISOString()
                  )}
                </div>
              ) : null}
              {ticksLoading ? (
                <p className="muted" style={{ margin: '6px 0', fontSize: '0.8rem' }}>
                  Loading ticks...
                </p>
              ) : tickHistory.length === 0 ? (
                <p className="muted" style={{ margin: '6px 0', fontSize: '0.8rem' }}>
                  No confirmed ticks recorded yet.
                </p>
              ) : (
                <ul className="tick-list">
                  {tickHistory.map((t) => (
                    <li key={t.id} className="tick-list-row mono">
                      <span>{new Date(t.tick_time).toISOString().replace('T', ' ').slice(0, 16)}</span>
                      <span className="muted">{formatRelativeTime(t.tick_time)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {/* Full-width Search & Mode Bar */}
      <section ref={searchCardRef} className="search-bar-card" aria-label="Search galaxy">
        <div className="search-bar-top">
          <div
            className="segmented"
            style={{ minInlineSize: '260px' }}
            role="tablist"
            aria-label="Search mode"
          >
            <button
              type="button"
              role="tab"
              className="seg-btn"
              aria-selected={mode === 'systems'}
              onClick={() => {
                setMode('systems');
                setSelectedMassacreTargetAddr(null);
                if (routeExplorerMode === 'massacre') onClearSelection();
              }}
            >
              Systems
            </button>
            <button
              type="button"
              role="tab"
              className="seg-btn"
              aria-selected={mode === 'factions'}
              onClick={() => {
                setMode('factions');
                setSelectedMassacreTargetAddr(null);
                if (routeExplorerMode === 'massacre') onClearSelection();
              }}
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
                setSelectedMassacreTargetAddr(null);
                setNavTrail([]);
                onClearSelection();
              }}
            >
              Conflicts
            </button>
            <button
              type="button"
              role="tab"
              className="seg-btn"
              aria-selected={mode === 'massacre'}
              onClick={() => {
                setMode('massacre');
                setSelectedMassacreTargetAddr(null);
                setNavTrail([]);
                if (onOpenMassacre) {
                  onOpenMassacre(null);
                } else {
                  onClearSelection();
                }
              }}
            >
              Massacre Hubs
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
                    : mode === 'massacre'
                      ? 'Reference system for massacre hubs (default Sol)...'
                      : 'Search conflicts by system or faction...'
              }
              aria-label={`Search ${mode}`}
              value={query}
              onFocus={() => setResultsOpen(true)}
              onChange={(e) => {
                setQuery(e.target.value);
                if (mode === 'massacre') {
                  setSelectedMassacreTargetAddr(null);
                  if (activeMassacreTarget) onOpenMassacre?.(null);
                }
                setResultsOpen(true);
              }}
            />
          </div>

          {mode === 'systems' ? (
            <button
              type="button"
              className={
                filtersOpen || stateFilter || economyFilter || nearSystem.trim()
                  ? 'btn btn-sm filter-toggle-active'
                  : 'btn btn-sm'
              }
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((prev) => !prev)}
            >
              <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Filters</span>
              {(stateFilter ? 1 : 0) + (economyFilter ? 1 : 0) + (nearSystem.trim() ? 1 : 0) > 0 ? (
                <span className="tab-count">
                  {(stateFilter ? 1 : 0) + (economyFilter ? 1 : 0) + (nearSystem.trim() ? 1 : 0)}
                </span>
              ) : null}
            </button>
          ) : null}

          {selectedSystem || selectedFaction ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setNavTrail([]);
                onClearSelection();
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
              <select
                className="api-param-input"
                aria-label="Filter by system economy"
                value={economyFilter}
                onChange={(e) => {
                  setEconomyFilter(e.target.value);
                  setResultsOpen(true);
                }}
              >
                <option value="">All economies</option>
                {EXPLORER_ECONOMIES.map((econ) => (
                  <option key={econ} value={econ}>
                    {econ}
                  </option>
                ))}
              </select>
              {stateFilter || economyFilter || nearSystem.trim() ? (
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: '0.8rem', marginInlineStart: 'auto' }}
                  onClick={() => {
                    setStateFilter('');
                    setEconomyFilter('');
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
                    setResultsOpen(true);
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
              {searching &&
            ((mode === 'systems' && systemResults.length === 0) ||
              (mode === 'factions' && factionResults.length === 0)) ? (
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
                      onMouseEnter={() => prefetchSystemDetail(sys.system_address)}
                      onFocus={() => prefetchSystemDetail(sys.system_address)}
                      onClick={() => navigateToSystem(sys.system_address, false)}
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
                    onMouseEnter={() => prefetchFactionDetail(fac.id)}
                    onFocus={() => prefetchFactionDetail(fac.id)}
                    onClick={() => navigateToFaction(fac.id, false)}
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
            {hasMore && !searching ? (
              <div style={{ marginBlockStart: '10px', textAlign: 'center' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {loadingMore ? 'Loading...' : 'Load more results'}
                </button>
              </div>
            ) : null}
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
          <SystemInspector
            key={selectedSystem.system.system_address}
            detail={selectedSystem}
            latestTick={stats?.latestTick}
            backLabel={
              navTrail.length > 0
                ? navTrail[navTrail.length - 1].name
                : mode === 'massacre' && activeMassacreGroup
                  ? `${activeMassacreGroup.target.name} Massacre Stack`
                  : null
            }
            onBack={
              navTrail.length > 0
                ? handleBack
                : mode === 'massacre' && activeMassacreGroup
                  ? () =>
                      onOpenMassacre
                        ? onOpenMassacre(activeMassacreGroup.target.name)
                        : onClearSelection()
                  : undefined
            }
            isWatched={isSystemWatched(selectedSystem.system.system_address)}
            onToggleWatch={onToggleWatchSystem}
            onSelectSystem={(addr) => navigateToSystem(addr, true)}
            onSelectFaction={(id) => navigateToFaction(id, true)}
          />
        ) : selectedFaction ? (
          <FactionInspector
            key={selectedFaction.faction.id}
            detail={selectedFaction}
            backLabel={
              navTrail.length > 0
                ? navTrail[navTrail.length - 1].name
                : mode === 'massacre' && activeMassacreGroup
                  ? `${activeMassacreGroup.target.name} Massacre Stack`
                  : null
            }
            onBack={
              navTrail.length > 0
                ? handleBack
                : mode === 'massacre' && activeMassacreGroup
                  ? () =>
                      onOpenMassacre
                        ? onOpenMassacre(activeMassacreGroup.target.name)
                        : onClearSelection()
                  : undefined
            }
            isWatched={isFactionWatched(selectedFaction.faction.id)}
            onToggleWatch={onToggleWatchFaction}
            onSelectSystem={(addr) => navigateToSystem(addr, true)}
          />
        ) : mode === 'massacre' ? (
          activeMassacreGroup ? (
            <div className="inspector-stack">
              <div className="entity-banner">
                <div style={{ marginBlockEnd: '10px' }}>
                  <button
                    type="button"
                    className="banner-btn"
                    onClick={() => {
                      setSelectedMassacreTargetAddr(null);
                      onOpenMassacre?.(null);
                    }}
                  >
                    <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>Back to Massacre Targets</span>
                  </button>
                </div>

                <div className="inspector-hero-top">
                  <div>
                    <div
                      className="muted mono"
                      style={{ fontSize: '0.72rem', letterSpacing: '0.05em', marginBlockEnd: '4px' }}
                    >
                      HUNT PIRATES IN
                    </div>
                    <div className="inspector-title-row">
                      <h1 className="entity-banner-title">{activeMassacreGroup.target.name}</h1>
                      {activeMassacreGroup.target.is_native_pirate ? (
                        <span className="state-pill state-ok">
                          Native Pirate — Cannot Retreat
                        </span>
                      ) : (
                        <span className="banner-badge">Non-Native Pirate</span>
                      )}
                    </div>
                    <div className="entity-banner-meta">
                      <span>Target Pirate Faction:</span>
                      <strong style={{ color: 'var(--text)' }}>
                        {activeMassacreGroup.target.pirate_faction || 'Anarchy Minor Faction'}
                      </strong>
                    </div>
                  </div>

                  <div className="inspector-actions">
                    <button
                      type="button"
                      className="banner-btn banner-btn-accent"
                      onClick={() =>
                        navigateToSystem(activeMassacreGroup.target.system_address, false)
                      }
                    >
                      <Compass size={14} aria-hidden="true" />
                      <span>Inspect {activeMassacreGroup.target.name}</span>
                    </button>
                  </div>
                </div>

                <div className="entity-banner-stats">
                  <div>
                    <span className="banner-stat-label">Source Hub Systems</span>
                    <span className="banner-stat-val num">
                      {activeMassacreGroup.hubs.length}
                    </span>
                  </div>
                  <div>
                    <span className="banner-stat-label">Combined Mission Factions</span>
                    <span className="banner-stat-val num">
                      {activeMassacreGroup.totalFactions}
                    </span>
                  </div>
                </div>
              </div>

              <div className="inspector-card" style={{ padding: '14px 16px' }}>
                <strong style={{ fontSize: '0.9rem' }}>How to Run This Massacre Stack</strong>
                <p className="muted" style={{ margin: '6px 0 0', fontSize: '0.84rem', lineHeight: 1.5 }}>
                  1. Dock at any of the <strong>Source Systems</strong> below and accept pirate
                  massacre missions targeting{' '}
                  <strong>
                    {activeMassacreGroup.target.pirate_faction || 'the Anarchy faction'}
                  </strong>{' '}
                  (1 mission per faction stacks; multiple missions from the same faction do not).{' '}
                  <br />
                  2. Jump into <strong>{activeMassacreGroup.target.name}</strong> and hunt wanted{' '}
                  <strong>
                    {activeMassacreGroup.target.pirate_faction || 'pirate'}
                  </strong>{' '}
                  ships at Resource Extraction Sites (High/HazRES), Compromised Nav Beacons, or
                  Mission Signal Sources. Every kill counts toward all stacked factions at once.
                </p>
              </div>

              <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
                <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
                  <table className="nearby-table spacious-table">
                    <caption>
                      Source Systems Issuing Missions for {activeMassacreGroup.target.name} (
                      {activeMassacreGroup.hubs.length})
                    </caption>
                    <thead>
                      <tr>
                        <th>Source System (Take Missions Here)</th>
                        <th>Distance to {activeMassacreGroup.target.name}</th>
                        <th>Mission Factions</th>
                        <th>Security</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeMassacreGroup.hubs.map((hub) => (
                        <tr key={hub.system_address}>
                          <th>
                            <button
                              type="button"
                              className="link-btn"
                              style={{ fontWeight: 700, color: 'var(--text)' }}
                              onClick={() => navigateToSystem(hub.system_address, false)}
                            >
                              {hub.name}
                            </button>
                            {hub.controlling_faction ? (
                              <div className="muted" style={{ fontSize: '0.74rem', fontWeight: 400 }}>
                                Controller: {hub.controlling_faction}
                              </div>
                            ) : null}
                          </th>
                          <td className="mono">{hub.target_system.distance_ly} Ly</td>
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
                          <td>{formatEdToken(hub.security) || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="inspector-card">
              <div className="explorer-dir-head" style={{ marginBlockEnd: '12px' }}>
                <div>
                  <h2 className="explorer-dir-title">
                    Pirate Massacre Targets near {nearOriginName || 'Sol'}
                  </h2>
                  <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem', lineHeight: 1.45 }}>
                    Merged by pirate hunting system. Click any target card to see all source hub
                    systems, mission-stacking factions, and hunting details.
                  </p>
                </div>
              </div>
              {searching ? (
                <div className="skeleton-stack">
                  <div className="skeleton-line" />
                  <div className="skeleton-line" />
                </div>
              ) : groupedMassacreTargets.length === 0 ? (
                <div className="detail-empty" style={{ minBlockSize: '220px' }}>
                  <Swords size={26} strokeWidth={1.5} aria-hidden="true" />
                  <p style={{ margin: 0 }}>
                    No massacre stacking targets found within {radiusLy || 50} Ly.
                  </p>
                </div>
              ) : (
                <div className="explorer-dir-grid">
                  {groupedMassacreTargets.map((group) => (
                    <button
                      key={group.target.system_address}
                      type="button"
                      className="explorer-dir-card"
                      style={{ textAlign: 'left', gap: '8px' }}
                      onClick={() => {
                        setSelectedMassacreTargetAddr(group.target.system_address);
                        onOpenMassacre?.(group.target.name);
                      }}
                    >
                      <div className="explorer-dir-card-top">
                        <strong className="explorer-dir-card-name">{group.target.name}</strong>
                        {group.target.is_native_pirate ? (
                          <span className="state-pill state-ok" style={{ whiteSpace: 'nowrap' }}>
                            Native Pirate
                          </span>
                        ) : null}
                      </div>
                      <div className="explorer-dir-card-faction">
                        Pirates:{' '}
                        <strong>{group.target.pirate_faction || 'Anarchy Pirates'}</strong>
                      </div>
                      <div className="explorer-dir-card-meta muted">
                        <span className="mono">
                          {group.hubs.length} source {group.hubs.length === 1 ? 'hub' : 'hubs'} ·{' '}
                          {group.totalFactions} factions
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )
        ) : mode === 'conflicts' ? (
          <div className="inspector-card">
            {searching && conflicts.length === 0 ? (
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
              <>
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
                            onClick={() => navigateToSystem(c.system_address!, false)}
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
                {hasMore ? (
                  <div style={{ marginBlockStart: '16px', textAlign: 'center' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={loadingMore}
                      onClick={() => void loadMore()}
                    >
                      {loadingMore ? 'Loading...' : 'Load more conflicts'}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <div className="inspector-card explorer-directory">
            <div className="explorer-dir-head">
              <div>
                <h2 className="explorer-dir-title">
                  {mode === 'systems'
                    ? nearOriginName
                      ? `Systems within ${radiusLy || 30} Ly of ${nearOriginName}`
                      : debouncedQuery
                        ? `Systems matching "${debouncedQuery}"`
                        : stateFilter || economyFilter
                          ? `Systems${stateFilter ? ` in ${stateFilter}` : ''}${economyFilter ? ` (${economyFilter})` : ''}`
                          : 'Recently Updated Systems'
                    : debouncedQuery
                      ? `Factions matching "${debouncedQuery}"`
                      : 'Top Minor Factions'}
                </h2>
                <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                  {mode === 'systems'
                    ? 'Click any system to inspect faction influence, conflicts, stations, and 30-day history.'
                    : 'Click any minor faction to inspect controlled systems, expansion footprint, and conflicts.'}
                </p>
              </div>
              {mode === 'systems' ? (
                <div className="explorer-quick-chips" role="group" aria-label="Quick BGS state filter">
                  {['', 'War', 'CivilWar', 'Election', 'Boom', 'Expansion', 'Retreat'].map((st) => (
                    <button
                      key={st || 'all'}
                      type="button"
                      className="filter-chip"
                      aria-pressed={stateFilter === st}
                      onClick={() => setStateFilter(st)}
                    >
                      {st === 'CivilWar' ? 'Civil War' : st || 'All'}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            {searching &&
            ((mode === 'systems' && systemResults.length === 0) ||
              (mode === 'factions' && factionResults.length === 0)) ? (
              <div className="explorer-dir-grid">
                {Array.from({ length: 9 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="skeleton-line"
                    style={{ blockSize: '82px', borderRadius: '10px' }}
                  />
                ))}
              </div>
            ) : mode === 'systems' ? (
              systemResults.length === 0 ? (
                <div className="detail-empty" style={{ minBlockSize: '220px' }}>
                  <Compass
                    size={26}
                    strokeWidth={1.5}
                    style={{ color: 'var(--accent)' }}
                    aria-hidden="true"
                  />
                  <p style={{ margin: 0, fontWeight: 500, color: 'var(--text)' }}>
                    No matching star systems found
                  </p>
                  <p style={{ margin: 0, fontSize: '0.84rem' }}>
                    Try clearing your filters or searching another system name.
                  </p>
                </div>
              ) : (
                <>
                  <div className="explorer-dir-grid">
                    {systemResults.map((sys) => (
                      <button
                        key={sys.system_address}
                        type="button"
                        className="explorer-dir-card"
                        onMouseEnter={() => prefetchSystemDetail(sys.system_address)}
                        onFocus={() => prefetchSystemDetail(sys.system_address)}
                        onClick={() => navigateToSystem(sys.system_address, false)}
                      >
                        <div className="explorer-dir-card-top">
                          <strong className="explorer-dir-card-name">{sys.name}</strong>
                          <span className="mono muted explorer-dir-card-time">
                            {sys.distance_ly !== undefined
                              ? `${Number(sys.distance_ly).toFixed(1)} Ly`
                              : formatRelativeTime(sys.updated_at)}
                          </span>
                        </div>
                        <div className="explorer-dir-card-faction">
                          {sys.controlling_faction ?? 'Uncontrolled'}
                        </div>
                        <div className="explorer-dir-card-meta muted">
                          <span>{formatEdToken(sys.economy) || '—'}</span>
                          <span>{sys.allegiance || 'Independent'}</span>
                          {sys.population > 0 ? (
                            <span className="mono">{formatNumber(sys.population)}</span>
                          ) : null}
                        </div>
                      </button>
                    ))}
                  </div>
                  {hasMore ? (
                    <div style={{ marginBlockStart: '16px', textAlign: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={loadingMore}
                        onClick={() => void loadMore()}
                      >
                        {loadingMore ? 'Loading...' : 'Load more systems'}
                      </button>
                    </div>
                  ) : null}
                </>
              )
            ) : factionResults.length === 0 ? (
              <div className="detail-empty" style={{ minBlockSize: '220px' }}>
                <Users
                  size={26}
                  strokeWidth={1.5}
                  style={{ color: 'var(--accent)' }}
                  aria-hidden="true"
                />
                <p style={{ margin: 0, fontWeight: 500, color: 'var(--text)' }}>
                  No matching minor factions found
                </p>
              </div>
            ) : (
              <>
                <div className="explorer-dir-grid">
                  {factionResults.map((fac) => (
                    <button
                      key={fac.id}
                      type="button"
                      className="explorer-dir-card"
                      onMouseEnter={() => prefetchFactionDetail(fac.id)}
                      onFocus={() => prefetchFactionDetail(fac.id)}
                      onClick={() => navigateToFaction(fac.id, false)}
                    >
                      <div className="explorer-dir-card-top">
                        <strong className="explorer-dir-card-name">{fac.name}</strong>
                        <span className="state-pill state-neutral mono" style={{ flexShrink: 0 }}>
                          {fac.system_count} sys
                        </span>
                      </div>
                      <div className="explorer-dir-card-meta muted" style={{ marginBlockStart: '4px' }}>
                        <span>{formatEdToken(fac.government) || '—'}</span>
                        <span>{fac.allegiance || 'Independent'}</span>
                      </div>
                    </button>
                  ))}
                </div>
                {hasMore ? (
                  <div style={{ marginBlockStart: '16px', textAlign: 'center' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={loadingMore}
                      onClick={() => void loadMore()}
                    >
                      {loadingMore ? 'Loading...' : 'Load more factions'}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
