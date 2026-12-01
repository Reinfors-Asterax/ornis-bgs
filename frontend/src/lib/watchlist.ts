import { useCallback, useState } from 'react';

const STORAGE_KEY = 'ornis:watchlist:v1';

export interface WatchlistSystem {
  address: number;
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
    return {
      systems: Array.isArray(parsed.systems) ? parsed.systems.slice(0, 24) : [],
      factions: Array.isArray(parsed.factions) ? parsed.factions.slice(0, 24) : [],
    };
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

  const toggleSystem = useCallback((address: number, name: string) => {
    setWatchlist((prev) => {
      const exists = prev.systems.some((s) => s.address === address);
      const next: WatchlistState = {
        ...prev,
        systems: exists
          ? prev.systems.filter((s) => s.address !== address)
          : [{ address, name }, ...prev.systems].slice(0, 24),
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
    (address: number) => watchlist.systems.some((s) => s.address === address),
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
