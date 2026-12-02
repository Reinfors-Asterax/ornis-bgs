import { useCallback, useState } from 'react';

const STORAGE_KEY = 'ornis:watchlist:v1';

export interface WatchlistSystem {
  address: string;
  name: string;
}

export interface WatchlistFaction {
  id: number;
  name: string;
}

export interface WatchlistState {
  systems: WatchlistSystem[];
  factions: WatchlistFaction[];
}

function readWatchlist(): WatchlistState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { systems: [], factions: [] };
    const parsed = JSON.parse(raw) as Partial<WatchlistState>;
    const systems = Array.isArray(parsed.systems)
      ? parsed.systems
          .slice(0, 24)
          .map((s) => ({ address: String(s.address), name: String(s.name) }))
          .filter((s) => /^\d+$/.test(s.address))
      : [];
    const factions = Array.isArray(parsed.factions)
      ? parsed.factions
          .slice(0, 24)
          .map((f) => ({ id: Number(f.id), name: String(f.name) }))
          .filter((f) => Number.isFinite(f.id) && f.id > 0)
      : [];
    return { systems, factions };
  } catch {
    return { systems: [], factions: [] };
  }
}

function saveWatchlist(state: WatchlistState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage quota or private mode
  }
}

export function useWatchlist() {
  const [watchlist, setWatchlist] = useState<WatchlistState>(readWatchlist);

  const toggleSystem = useCallback((address: string, name: string) => {
    const addrStr = String(address);
    setWatchlist((prev) => {
      const exists = prev.systems.some((s) => s.address === addrStr);
      const next: WatchlistState = {
        ...prev,
        systems: exists
          ? prev.systems.filter((s) => s.address !== addrStr)
          : [{ address: addrStr, name }, ...prev.systems].slice(0, 24),
      };
      saveWatchlist(next);
      return next;
    });
  }, []);

  const toggleFaction = useCallback((id: number, name: string) => {
    setWatchlist((prev) => {
      const exists = prev.factions.some((f) => f.id === id);
      const next: WatchlistState = {
        ...prev,
        factions: exists
          ? prev.factions.filter((f) => f.id !== id)
          : [{ id, name }, ...prev.factions].slice(0, 24),
      };
      saveWatchlist(next);
      return next;
    });
  }, []);

  const isSystemWatched = useCallback(
    (address: string) => watchlist.systems.some((s) => s.address === String(address)),
    [watchlist.systems]
  );

  const isFactionWatched = useCallback(
    (id: number) => watchlist.factions.some((f) => f.id === id),
    [watchlist.factions]
  );

  return {
    watchlist,
    toggleSystem,
    toggleFaction,
    isSystemWatched,
    isFactionWatched,
  };
}
