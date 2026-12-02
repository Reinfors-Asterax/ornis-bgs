import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  Compass,
  MessageSquare,
  Pin,
  Radar,
  Search,
  Swords,
} from 'lucide-react';
import type { AuthUser, BgsStats, CarrierClaim, SystemSummary, WatchlistTelemetry } from '../types';
import type { WatchlistState } from '../lib/watchlist';
import { CarrierPromoSection } from './CarrierPromoSection';
import {
  formatNumber,
  formatRelativeTime,
  formatUtcTime,
  formatWatchlistDiscordSummary,
  isStaleSinceTick,
  stateTone,
} from '../lib/format';

interface LandingPageProps {
  stats: BgsStats | null;
  recentSystems: SystemSummary[];
  watchlist: WatchlistState;
  online: boolean;
  user: AuthUser | null;
  claims: CarrierClaim[];
  onRequireAuth: (mode?: 'login' | 'signup') => void;
  onRefreshClaims: () => void;
  onNavigate: (view: 'landing' | 'explorer' | 'trade' | 'api') => void;
  onInspectSystem: (address: string) => void;
  onInspectFaction: (id: number) => void;
  onOpenCommandPalette: () => void;
}

export function LandingPage({
  stats,
  recentSystems,
  watchlist,
  online,
  user,
  claims,
  onRequireAuth,
  onRefreshClaims,
  onNavigate,
  onInspectSystem,
  onInspectFaction,
  onOpenCommandPalette,
}: LandingPageProps) {
  const hasWatchlist = watchlist.systems.length > 0 || watchlist.factions.length > 0;
  const [telemetry, setTelemetry] = useState<WatchlistTelemetry | null>(null);
  const [copiedBriefing, setCopiedBriefing] = useState(false);

  const sysKey = watchlist.systems.map((s) => s.address).join(',');
  const facKey = watchlist.factions.map((f) => f.id).join(',');

  useEffect(() => {
    if (!hasWatchlist) {
      setTelemetry(null);
      return;
    }

    const controller = new AbortController();
    const params = new URLSearchParams();
    if (sysKey) params.set('systems', sysKey);
    if (facKey) params.set('factions', facKey);

    fetch(`/api/watchlist?${params.toString()}`, { signal: controller.signal })
      .then((res) => (res.ok ? (res.json() as Promise<WatchlistTelemetry>) : null))
      .then((data) => {
        if (data) setTelemetry(data);
      })
      .catch(() => {
        // Ignore abort/network error
      });

    return () => controller.abort();
  }, [hasWatchlist, sysKey, facKey]);

  async function copyBriefing() {
    if (!telemetry) return;
    try {
      await navigator.clipboard.writeText(formatWatchlistDiscordSummary(telemetry));
      setCopiedBriefing(true);
      setTimeout(() => setCopiedBriefing(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  const latestTick = telemetry?.latestTick ?? stats?.latestTick;

  return (
    <>
      <section
        className="hero-grid"
        style={{ borderBlockEnd: 'none', marginBlockEnd: hasWatchlist ? '32px' : 0 }}
      >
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
        <section className="watchlist-bar" aria-label="Squadron watchlist dashboard">
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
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
                fontSize: '0.94rem',
              }}
            >
              <Pin size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>Squadron Watchlist Dashboard</span>
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px' }}>
              {telemetry ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyBriefing()}
                >
                  {copiedBriefing ? (
                    <Check size={13} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <MessageSquare size={13} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span>{copiedBriefing ? 'Copied' : 'Copy Discord briefing'}</span>
                </button>
              ) : null}
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                Saved in this browser
              </span>
            </div>
          </div>

          {telemetry && (telemetry.systems.length > 0 || telemetry.factions.length > 0) ? (
            <div className="watchlist-dashboard-grid">
              {telemetry.systems.map((sys) => {
                const stale = isStaleSinceTick(sys.updated_at, latestTick);
                return (
                  <button
                    key={`ws-${sys.system_address}`}
                    type="button"
                    className="watch-card"
                    onClick={() => onInspectSystem(sys.system_address)}
                  >
                    <div className="watch-card-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Compass size={14} strokeWidth={1.75} className="muted" aria-hidden="true" />
                        <strong>{sys.name}</strong>
                      </span>
                      <span className="mono muted" style={{ fontSize: '0.75rem' }}>
                        {formatRelativeTime(sys.updated_at)}
                      </span>
                    </div>
                    <div className="watch-card-mid">
                      <span className="muted" style={{ fontSize: '0.8rem' }}>
                        {sys.controlling_faction ?? 'Uncontrolled'}
                      </span>
                      {sys.controlling_influence !== null ? (
                        <span className="mono" style={{ fontWeight: 500, fontSize: '0.82rem' }}>
                          {(sys.controlling_influence * 100).toFixed(1)}%
                        </span>
                      ) : null}
                    </div>
                    <div className="state-cell">
                      {sys.controlling_state ? (
                        <span className={stateTone(sys.controlling_state)}>
                          {sys.controlling_state}
                        </span>
                      ) : null}
                      <span className="sub-state-tag">{sys.faction_count}/7 slots</span>
                      {sys.conflict_count > 0 ? (
                        <span className="state-pill state-danger">
                          <Swords size={11} aria-hidden="true" />
                          <span>{sys.conflict_count}</span>
                        </span>
                      ) : null}
                      {stale ? (
                        <span className="state-pill state-warn" title="Not updated since last tick">
                          <AlertTriangle size={11} aria-hidden="true" />
                          <span>Stale</span>
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}

              {telemetry.factions.map((fac) => (
                <button
                  key={`wf-${fac.id}`}
                  type="button"
                  className="watch-card"
                  onClick={() => onInspectFaction(fac.id)}
                >
                  <div className="watch-card-top">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <Radar size={14} strokeWidth={1.75} className="muted" aria-hidden="true" />
                      <strong>{fac.name}</strong>
                    </span>
                    <span className="mono muted" style={{ fontSize: '0.75rem' }}>
                      {fac.controlled_systems}/{fac.system_count} ctrl
                    </span>
                  </div>
                  <div className="watch-card-mid">
                    <span className="muted" style={{ fontSize: '0.8rem' }}>
                      {fac.allegiance ?? 'Independent'}
                    </span>
                    <span className="mono" style={{ fontWeight: 500, fontSize: '0.82rem' }}>
                      Avg {(fac.avg_influence * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="state-cell">
                    {fac.conflict_count > 0 ? (
                      <span className="state-pill state-danger">
                        <Swords size={11} aria-hidden="true" />
                        <span>{fac.conflict_count} conflicts</span>
                      </span>
                    ) : (
                      <span className="sub-state-tag">No active conflicts</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          ) : (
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
          )}
        </section>
      ) : null}

      <CarrierPromoSection
        user={user}
        claims={claims}
        onRequireAuth={onRequireAuth}
        onRefreshClaims={onRefreshClaims}
        onInspectSystem={onInspectSystem}
      />
    </>
  );
}
