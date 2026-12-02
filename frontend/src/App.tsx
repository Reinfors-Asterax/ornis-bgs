import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import {
  Compass,
  Home,
  Monitor,
  Moon,
  Radar,
  Search,
  Sun,
  Terminal,
} from 'lucide-react';
import type { BgsStats, SystemSummary } from './types';
import { useWatchlist } from './lib/watchlist';
import { LandingPage } from './components/LandingPage';
import { CommandPalette } from './components/CommandPalette';

const ExplorerPage = lazy(() =>
  import('./components/ExplorerPage').then((m) => ({ default: m.ExplorerPage }))
);
const ApiDocsPage = lazy(() =>
  import('./components/ApiDocsPage').then((m) => ({ default: m.ApiDocsPage }))
);

type View = 'landing' | 'explorer' | 'api';
type ThemeMode = 'light dark' | 'dark' | 'light';

function parseHash(): { view: View; systemAddress: string | null; factionId: number | null } {
  const hash = window.location.hash.replace(/^#/, '');
  if (hash === 'explorer') return { view: 'explorer', systemAddress: null, factionId: null };
  if (hash === 'api') return { view: 'api', systemAddress: null, factionId: null };
  const sysMatch = hash.match(/^system\/(\d+)$/);
  if (sysMatch) {
    return { view: 'explorer', systemAddress: sysMatch[1], factionId: null };
  }
  const facMatch = hash.match(/^faction\/(\d+)$/);
  if (facMatch) {
    return { view: 'explorer', systemAddress: null, factionId: Number(facMatch[1]) };
  }
  return { view: 'landing', systemAddress: null, factionId: null };
}

function getInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('ornis:theme');
    if (saved === 'dark' || saved === 'light' || saved === 'light dark') return saved;
  } catch {
    // Storage unavailable
  }
  return 'light dark';
}

export function App() {
  const initialRoute = parseHash();
  const [view, setView] = useState<View>(initialRoute.view);
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [stats, setStats] = useState<BgsStats | null>(null);
  const [recentSystems, setRecentSystems] = useState<SystemSummary[]>([]);
  const [online, setOnline] = useState(true);
  const [inspectAddress, setInspectAddress] = useState<string | null>(initialRoute.systemAddress);
  const [inspectFactionId, setInspectFactionId] = useState<number | null>(initialRoute.factionId);
  const [cmdOpen, setCmdOpen] = useState(false);

  const {
    watchlist,
    toggleSystem,
    toggleFaction,
    isSystemWatched,
    isFactionWatched,
  } = useWatchlist();

  const navigate = useCallback((next: View) => {
    setView(next);
    window.location.hash = next === 'landing' ? '' : next;
  }, []);

  useEffect(() => {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', theme);
    try {
      localStorage.setItem('ornis:theme', theme);
    } catch {
      // Storage unavailable
    }
  }, [theme]);

  const cycleTheme = useCallback(() => {
    setTheme((prev) =>
      prev === 'light dark' ? 'dark' : prev === 'dark' ? 'light' : 'light dark'
    );
  }, []);

  useEffect(() => {
    const onHash = () => {
      const parsed = parseHash();
      setView(parsed.view);
      if (parsed.systemAddress !== null) {
        setInspectFactionId(null);
        setInspectAddress(parsed.systemAddress);
      } else if (parsed.factionId !== null) {
        setInspectAddress(null);
        setInspectFactionId(parsed.factionId);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    let active = true;

    async function loadSummary() {
      try {
        const [statsRes, sysRes] = await Promise.all([
          fetch('/api/stats'),
          fetch('/api/systems?limit=10'),
        ]);
        if (!active) return;
        if (!statsRes.ok || !sysRes.ok) {
          setOnline(false);
          return;
        }
        const [statsJson, sysJson] = await Promise.all([
          statsRes.json() as Promise<BgsStats>,
          sysRes.json() as Promise<{ data: SystemSummary[] }>,
        ]);
        if (!active) return;
        setStats(statsJson);
        setRecentSystems(sysJson.data);
        setOnline(true);
      } catch {
        if (active) setOnline(false);
      }
    }

    void loadSummary();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadSummary();
      }
    }, 30000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadSummary();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const handleInspectSystem = useCallback((address: string) => {
    setInspectFactionId(null);
    setInspectAddress(address);
    setView('explorer');
    window.location.hash = `system/${address}`;
  }, []);

  const handleInspectFaction = useCallback((id: number) => {
    setInspectAddress(null);
    setInspectFactionId(id);
    setView('explorer');
    window.location.hash = `faction/${id}`;
  }, []);

  const clearInitial = useCallback(() => {
    setInspectAddress(null);
    setInspectFactionId(null);
  }, []);

  const ThemeIcon = theme === 'dark' ? Moon : theme === 'light' ? Sun : Monitor;

  return (
    <div className="shell">
      <header className="site-header">
        <div className="header-inner">
          <div className="header-left">
            <a
              href="#landing"
              className="brand"
              onClick={(e) => {
                e.preventDefault();
                navigate('landing');
              }}
            >
              <span className="brand-icon" aria-hidden="true">
                <Radar size={16} strokeWidth={1.75} />
              </span>
              <span>Ornis</span>
            </a>

            <nav aria-label="Primary">
              <ul className="nav-links">
                <li>
                  <a
                    href="#landing"
                    className="nav-link"
                    aria-current={view === 'landing' ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate('landing');
                    }}
                  >
                    <Home size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>Overview</span>
                  </a>
                </li>
                <li>
                  <a
                    href="#explorer"
                    className="nav-link"
                    aria-current={view === 'explorer' ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate('explorer');
                    }}
                  >
                    <Compass size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>Explorer</span>
                  </a>
                </li>
                <li>
                  <a
                    href="#api"
                    className="nav-link"
                    aria-current={view === 'api' ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate('api');
                    }}
                  >
                    <Terminal size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>API</span>
                  </a>
                </li>
              </ul>
            </nav>
          </div>

          <div className="header-controls">
            <button
              type="button"
              className="search-trigger"
              onClick={() => setCmdOpen(true)}
              aria-label="Open quick search"
            >
              <Search size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Search...</span>
              <kbd className="kbd">Ctrl K</kbd>
            </button>

            <button
              type="button"
              className="icon-btn"
              onClick={cycleTheme}
              title={`Theme: ${theme === 'light dark' ? 'System' : theme}`}
              aria-label="Cycle color theme"
            >
              <ThemeIcon size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>

            <div className="live-pill" aria-live="polite">
              <span className={online ? 'live-dot' : 'live-dot offline'} aria-hidden="true" />
              <span>{online ? 'Live' : 'Offline'}</span>
            </div>
          </div>
        </div>
      </header>

      <main className="page">
        {view === 'landing' ? (
          <LandingPage
            stats={stats}
            recentSystems={recentSystems}
            watchlist={watchlist}
            online={online}
            onNavigate={navigate}
            onInspectSystem={handleInspectSystem}
            onInspectFaction={handleInspectFaction}
            onOpenCommandPalette={() => setCmdOpen(true)}
          />
        ) : null}

        <Suspense fallback={<p className="muted">Loading view...</p>}>
          {view === 'explorer' ? (
            <ExplorerPage
              stats={stats}
              initialSystemAddress={inspectAddress}
              initialFactionId={inspectFactionId}
              onClearInitial={clearInitial}
              isSystemWatched={isSystemWatched}
              isFactionWatched={isFactionWatched}
              onToggleWatchSystem={toggleSystem}
              onToggleWatchFaction={toggleFaction}
            />
          ) : null}

          {view === 'api' ? <ApiDocsPage /> : null}
        </Suspense>
      </main>

      <footer className="site-footer">
        <div className="footer-inner">
          <span>Ornis — Elite Dangerous galaxy tracker</span>
          <span className="mono">Not affiliated with Frontier Developments</span>
        </div>
      </footer>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        onSelectSystem={handleInspectSystem}
        onSelectFaction={handleInspectFaction}
      />
    </div>
  );
}
