import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import {
  Compass,
  Home,
  LayoutDashboard,
  LogIn,
  LogOut,
  Monitor,
  Moon,
  Radar,
  Search,
  Sun,
  Terminal,
  TrendingUp,
  User,
} from 'lucide-react';
import type { AuthUser, BgsStats, CarrierClaim, SystemSummary } from './types';
import { useWatchlist } from './lib/watchlist';
import { LandingPage } from './components/LandingPage';
import { CommandPalette } from './components/CommandPalette';
import { AuthModal } from './components/AuthModal';
import { LegalModal } from './components/LegalModal';

const loadExplorerPage = () => import('./components/ExplorerPage');
const ExplorerPage = lazy(() =>
  loadExplorerPage().then((m) => ({ default: m.ExplorerPage }))
);
const TradePage = lazy(() =>
  import('./components/TradePage').then((m) => ({ default: m.TradePage }))
);
const ApiDocsPage = lazy(() =>
  import('./components/ApiDocsPage').then((m) => ({ default: m.ApiDocsPage }))
);
const DashboardPage = lazy(() =>
  import('./components/DashboardPage').then((m) => ({ default: m.DashboardPage }))
);
const CarrierProfilePage = lazy(() =>
  import('./components/CarrierProfilePage').then((m) => ({ default: m.CarrierProfilePage }))
);

type View = 'landing' | 'explorer' | 'trade' | 'api' | 'dashboard' | 'carrier';
type ThemeMode = 'light dark' | 'dark' | 'light';

function pushPath(path: string) {
  if (window.location.pathname !== path || window.location.hash !== '') {
    window.history.pushState(null, '', path);
  }
}

function parseRoute(): {
  view: View;
  systemAddress: string | null;
  factionId: number | null;
  carrierId: string | null;
  explorerMode: 'massacre' | null;
  massacreTarget: string | null;
} {
  const pathname = window.location.pathname.replace(/^\/+|\/+$/g, '');
  const legacyHash = window.location.hash.replace(/^#\/?/, '');
  const routeStr = pathname || legacyHash;

  const normalizeLegacy = (view: View) => {
    if (!pathname && legacyHash && view !== 'landing') {
      window.history.replaceState(null, '', `/${legacyHash}`);
    }
  };

  if (routeStr === 'explorer') {
    normalizeLegacy('explorer');
    return {
      view: 'explorer',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    };
  }
  const massacreTargetMatch = routeStr.match(/^explorer\/massacre\/([^/?#]+)$/);
  if (massacreTargetMatch) {
    normalizeLegacy('explorer');
    return {
      view: 'explorer',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: 'massacre',
      massacreTarget: decodeURIComponent(massacreTargetMatch[1]),
    };
  }
  if (routeStr === 'explorer/massacre') {
    normalizeLegacy('explorer');
    return {
      view: 'explorer',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: 'massacre',
      massacreTarget: null,
    };
  }
  if (routeStr === 'trade') {
    normalizeLegacy('trade');
    return {
      view: 'trade',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    };
  }
  if (routeStr === 'api') {
    normalizeLegacy('api');
    return {
      view: 'api',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    };
  }
  if (routeStr === 'dashboard') {
    normalizeLegacy('dashboard');
    return {
      view: 'dashboard',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    };
  }
  const carrierMatch = routeStr.match(/^carrier\/([^/?#]+)$/);
  if (carrierMatch) {
    normalizeLegacy('carrier');
    return {
      view: 'carrier',
      systemAddress: null,
      factionId: null,
      carrierId: decodeURIComponent(carrierMatch[1]),
      explorerMode: null,
      massacreTarget: null,
    };
  }
  const sysMatch = routeStr.match(/^system\/(\d+)$/);
  if (sysMatch) {
    normalizeLegacy('explorer');
    return {
      view: 'explorer',
      systemAddress: sysMatch[1],
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    };
  }
  const facMatch = routeStr.match(/^faction\/(\d+)$/);
  if (facMatch) {
    normalizeLegacy('explorer');
    return {
      view: 'explorer',
      systemAddress: null,
      factionId: Number(facMatch[1]),
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    };
  }
  return {
    view: 'landing',
    systemAddress: null,
    factionId: null,
    carrierId: null,
    explorerMode: null,
    massacreTarget: null,
  };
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
  const [route, setRoute] = useState(parseRoute);
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [stats, setStats] = useState<BgsStats | null>(null);
  const [recentSystems, setRecentSystems] = useState<SystemSummary[]>([]);
  const [online, setOnline] = useState(true);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [claims, setClaims] = useState<CarrierClaim[]>([]);
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [legalOpen, setLegalOpen] = useState(false);

  const refreshSession = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (!res.ok) return;
      const json = (await res.json()) as { user: AuthUser | null; claims: CarrierClaim[] };
      setUser(json.user);
      setClaims(json.claims ?? []);
    } catch {
      // Ignore network errors
    }
  }, []);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  // Preload Explorer chunk in the background so opening Explorer is instant
  useEffect(() => {
    const id = window.setTimeout(() => {
      void loadExplorerPage();
    }, 600);
    return () => window.clearTimeout(id);
  }, []);

  const openAuth = useCallback((mode: 'login' | 'signup' = 'login') => {
    setAuthMode(mode);
    setAuthOpen(true);
  }, []);

  const handleLogout = useCallback(async () => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    setUser(null);
    setClaims([]);
  }, []);

  const view = route.view;

  const {
    watchlist,
    toggleSystem,
    toggleFaction,
    isSystemWatched,
    isFactionWatched,
  } = useWatchlist();

  const navigate = useCallback((next: View) => {
    pushPath(next === 'landing' ? '/' : `/${next}`);
    setRoute({
      view: next,
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    });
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
    const onRouteChange = () => {
      setRoute(parseRoute());
    };
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);
    return () => {
      window.removeEventListener('hashchange', onRouteChange);
      window.removeEventListener('popstate', onRouteChange);
    };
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
          fetch('/api/systems?limit=24'),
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
    pushPath(`/system/${address}`);
    setRoute({
      view: 'explorer',
      systemAddress: address,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    });
  }, []);

  const handleInspectFaction = useCallback((id: number) => {
    pushPath(`/faction/${id}`);
    setRoute({
      view: 'explorer',
      systemAddress: null,
      factionId: id,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    });
  }, []);

  const handleOpenMassacre = useCallback((target?: string | null) => {
    const clean = target?.trim();
    pushPath(clean ? `/explorer/massacre/${encodeURIComponent(clean)}` : '/explorer/massacre');
    setRoute({
      view: 'explorer',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: 'massacre',
      massacreTarget: clean || null,
    });
  }, []);

  const handleClearSelection = useCallback(() => {
    pushPath('/explorer');
    setRoute({
      view: 'explorer',
      systemAddress: null,
      factionId: null,
      carrierId: null,
      explorerMode: null,
      massacreTarget: null,
    });
  }, []);

  const ThemeIcon = theme === 'dark' ? Moon : theme === 'light' ? Sun : Monitor;

  return (
    <div className="shell">
      <header className="site-header">
        <div className="header-inner">
          <div className="header-left">
            <a
              href="/"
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
                    href="/"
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
                    href="/explorer"
                    className="nav-link"
                    aria-current={view === 'explorer' ? 'page' : undefined}
                    onMouseEnter={() => void loadExplorerPage()}
                    onFocus={() => void loadExplorerPage()}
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
                    href="/trade"
                    className="nav-link"
                    aria-current={view === 'trade' ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate('trade');
                    }}
                  >
                    <TrendingUp size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>Trade</span>
                  </a>
                </li>
                <li>
                  <a
                    href="/api"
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
                {user ? (
                  <li>
                    <a
                      href="/dashboard"
                      className="nav-link"
                      aria-current={view === 'dashboard' ? 'page' : undefined}
                      onClick={(e) => {
                        e.preventDefault();
                        navigate('dashboard');
                      }}
                    >
                      <LayoutDashboard size={15} strokeWidth={1.75} aria-hidden="true" />
                      <span>Dashboard</span>
                    </a>
                  </li>
                ) : null}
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

            {user ? (
              <div className="user-pill">
                <button
                  type="button"
                  className="user-pill-link"
                  title="Open Commander Dashboard"
                  onClick={() => navigate('dashboard')}
                >
                  <User size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>{user.username}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ inlineSize: '24px', blockSize: '24px' }}
                  title="Sign out"
                  aria-label="Sign out"
                  onClick={() => void handleLogout()}
                >
                  <LogOut size={13} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openAuth('login')}
              >
                <LogIn size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>Sign in</span>
              </button>
            )}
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
            user={user}
            claims={claims}
            onRequireAuth={openAuth}
            onRefreshClaims={() => void refreshSession()}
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
              initialSystems={recentSystems}
              activeSystemAddress={route.systemAddress}
              activeFactionId={route.factionId}
              routeExplorerMode={route.explorerMode}
              activeMassacreTarget={route.massacreTarget}
              onOpenSystem={handleInspectSystem}
              onOpenFaction={handleInspectFaction}
              onOpenMassacre={handleOpenMassacre}
              onClearSelection={handleClearSelection}
              isSystemWatched={isSystemWatched}
              isFactionWatched={isFactionWatched}
              onToggleWatchSystem={toggleSystem}
              onToggleWatchFaction={toggleFaction}
            />
          ) : null}

          {view === 'trade' ? <TradePage onInspectSystem={handleInspectSystem} /> : null}

          {view === 'api' ? <ApiDocsPage /> : null}

          {view === 'carrier' && route.carrierId ? (
            <CarrierProfilePage
              carrierId={route.carrierId}
              onInspectSystem={handleInspectSystem}
              onBack={() => navigate('trade')}
            />
          ) : null}

          {view === 'dashboard' ? (
            <DashboardPage
              user={user}
              onRequireAuth={openAuth}
              onRefreshSession={() => void refreshSession()}
              onInspectSystem={handleInspectSystem}
              onLogout={() => void handleLogout()}
              onAccountDeleted={() => {
                setUser(null);
                setClaims([]);
                navigate('landing');
              }}
            />
          ) : null}
        </Suspense>
      </main>

      <footer className="site-footer">
        <div className="footer-inner">
          <span>Ornis — Elite Dangerous galaxy tracker</span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: '0.8rem' }}
              onClick={() => setLegalOpen(true)}
            >
              Privacy &amp; Terms
            </button>
            <span className="mono">Not affiliated with Frontier Developments</span>
          </div>
        </div>
      </footer>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        onSelectSystem={handleInspectSystem}
        onSelectFaction={handleInspectFaction}
      />

      <AuthModal
        open={authOpen}
        initialMode={authMode}
        onClose={() => setAuthOpen(false)}
        onOpenLegal={() => setLegalOpen(true)}
        onAuthenticated={(loggedInUser) => {
          setUser(loggedInUser);
          void refreshSession();
        }}
      />

      <LegalModal
        open={legalOpen}
        user={user}
        onClose={() => setLegalOpen(false)}
        onAccountDeleted={() => {
          setUser(null);
          setClaims([]);
        }}
      />
    </div>
  );
}
