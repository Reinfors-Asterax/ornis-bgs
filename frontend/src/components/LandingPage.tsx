import { Activity, ArrowRight, Compass, Pin, Radar, Search } from 'lucide-react';
import type { BgsStats, SystemSummary } from '../types';
import type { WatchlistState } from '../lib/watchlist';
import { formatNumber, formatRelativeTime, formatUtcTime } from '../lib/format';

interface LandingPageProps {
  stats: BgsStats | null;
  recentSystems: SystemSummary[];
  watchlist: WatchlistState;
  online: boolean;
  onNavigate: (view: 'landing' | 'explorer' | 'api') => void;
  onInspectSystem: (address: number) => void;
  onInspectFaction: (id: number) => void;
  onOpenCommandPalette: () => void;
}

export function LandingPage({
  stats,
  recentSystems,
  watchlist,
  online,
  onNavigate,
  onInspectSystem,
  onInspectFaction,
  onOpenCommandPalette,
}: LandingPageProps) {
  const hasWatchlist = watchlist.systems.length > 0 || watchlist.factions.length > 0;

  return (
    <>
      <section className="hero-grid" style={{ borderBlockEnd: 'none', marginBlockEnd: hasWatchlist ? '32px' : 0 }}>
        <div>
          <div className="hero-eyebrow">
            <span className={online ? 'live-dot' : 'live-dot offline'} aria-hidden="true" />
            <span>
              {stats?.latestTick
                ? `Last daily tick ${formatRelativeTime(stats.latestTick)}`
                : 'Live Elite Dangerous galaxy tracker'}
            </span>
          </div>

          <h1 className="hero-title">
            Keep track of your squadron&apos;s <em>systems</em> and factions
          </h1>

          <p className="hero-subtitle">
            Check faction influence after every daily tick, spot wars and elections early, and see
            nearby systems within expansion range without juggling spreadsheets.
          </p>

          <div className="hero-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onNavigate('explorer')}
            >
              <span>Browse systems</span>
              <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <button type="button" className="btn" onClick={onOpenCommandPalette}>
              <Search size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>Quick search</span>
              <kbd className="kbd">Ctrl K</kbd>
            </button>
          </div>
        </div>

        <aside className="telemetry-card" aria-label="Live galaxy activity">
          <div className="telemetry-head">
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                fontWeight: 500,
                color: '#f3ede2',
              }}
            >
              <Activity size={15} strokeWidth={1.75} style={{ color: '#4cc38a' }} aria-hidden="true" />
              <span>Live galaxy pulse</span>
            </span>
            <span className="mono" title={formatUtcTime(stats?.latestTick)}>
              {online ? 'Updating live' : 'Offline'}
            </span>
          </div>

          <div className="telemetry-body">
            <div className="telemetry-kpis">
              <div className="kpi-box">
                <span className="kpi-label">Populated systems</span>
                <span className="kpi-val num">{stats ? formatNumber(stats.systems) : '—'}</span>
              </div>
              <div className="kpi-box">
                <span className="kpi-label">Minor factions</span>
                <span className="kpi-val num">{stats ? formatNumber(stats.factions) : '—'}</span>
              </div>
              <div className="kpi-box">
                <span className="kpi-label">Active conflicts</span>
                <span className="kpi-val num">
                  {stats ? formatNumber(stats.activeConflicts) : '—'}
                </span>
              </div>
            </div>

            <div className="telemetry-feed">
              {recentSystems.length === 0 ? (
                <p style={{ margin: '8px 0', fontSize: '0.86rem', color: '#948b7e' }}>
                  Waiting for commanders to report in. Systems will appear here as players travel.
                </p>
              ) : (
                recentSystems.slice(0, 5).map((sys) => (
                  <button
                    key={sys.system_address}
                    type="button"
                    className="feed-row"
                    onClick={() => onInspectSystem(sys.system_address)}
                  >
                    <div>
                      <div style={{ fontWeight: 500 }}>{sys.name}</div>
                      <div style={{ fontSize: '0.78rem', color: '#948b7e' }}>
                        {sys.controlling_faction ?? 'Uncontrolled'}
                      </div>
                    </div>
                    <div className="feed-meta">
                      <span>{sys.allegiance ?? '—'}</span>
                      <span className="mono" title={formatUtcTime(sys.updated_at)}>
                        {formatRelativeTime(sys.updated_at)}
                      </span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        </aside>
      </section>

      {hasWatchlist ? (
        <section className="watchlist-bar" aria-label="Pinned watchlist">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                fontWeight: 600,
                fontSize: '0.92rem',
              }}
            >
              <Pin size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>Your pinned systems and factions</span>
            </span>
            <span className="muted" style={{ fontSize: '0.8rem' }}>
              Saved in this browser
            </span>
          </div>
          <div className="watchlist-chips">
            {watchlist.systems.map((sys) => (
              <button
                key={`sys-${sys.address}`}
                type="button"
                className="watch-chip"
                onClick={() => onInspectSystem(sys.address)}
              >
                <Compass size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{sys.name}</span>
              </button>
            ))}
            {watchlist.factions.map((fac) => (
              <button
                key={`fac-${fac.id}`}
                type="button"
                className="watch-chip"
                onClick={() => onInspectFaction(fac.id)}
              >
                <Radar size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{fac.name}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
