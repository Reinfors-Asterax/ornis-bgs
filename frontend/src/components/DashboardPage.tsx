import { useCallback, useEffect, useState } from 'react';
import {
  BadgeCheck,
  Check,
  Copy,
  ExternalLink,
  LogIn,
  LogOut,
  MapPin,
  Megaphone,
  Package,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  User,
  X,
} from 'lucide-react';
import type {
  AuthUser,
  CarrierPromotion,
  CarrierSearchItem,
  CarrierSettings,
  DashboardCarrier,
  DockingAccess,
  StationMarketItem,
} from '../types';
import { formatNumber, formatRelativeTime, formatUtcTime } from '../lib/format';

interface DashboardPageProps {
  user: AuthUser | null;
  onRequireAuth: (mode?: 'login' | 'signup') => void;
  onRefreshSession: () => void;
  onInspectSystem: (address: string) => void;
  onLogout: () => void;
  onAccountDeleted: () => void;
}

type DashView = 'carriers' | 'account';
type RightPanelTab = 'overrides' | 'promotions';

const DOCKING_OPTIONS: { id: DockingAccess; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'squadronfriends', label: 'Squad & Friends' },
  { id: 'squadron', label: 'Squadron' },
  { id: 'friends', label: 'Friends' },
  { id: 'none', label: 'Closed' },
];

const SERVICE_LABELS: Record<string, string> = {
  refuel: 'Refuel',
  repair: 'Repair',
  rearm: 'Rearm',
  shipyard: 'Shipyard',
  outfitting: 'Outfitting',
  universal_cartographics: 'Universal Cartographics',
  vista_genomics: 'Vista Genomics',
  pioneer_supplies: 'Pioneer Supplies',
  redemption: 'Redemption',
  bartender: 'Bartender',
  black_market: 'Secure Warehouse',
};

const EMPTY_SETTINGS: CarrierSettings = {
  display_name: '',
  docking_access: 'all',
  notorious_allowed: true,
  tariff_pct: 0,
  services: [],
  squadron_tag: '',
  jump_destination: '',
  jump_eta: '',
  public_note: '',
  is_public: true,
};

export function DashboardPage({
  user,
  onRequireAuth,
  onRefreshSession,
  onInspectSystem,
  onLogout,
  onAccountDeleted,
}: DashboardPageProps) {
  const [dashView, setDashView] = useState<DashView>('carriers');
  const [rightTab, setRightTab] = useState<RightPanelTab>('overrides');
  const [carriers, setCarriers] = useState<DashboardCarrier[]>([]);
  const [promotions, setPromotions] = useState<CarrierPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [draft, setDraft] = useState<CarrierSettings>(EMPTY_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [copiedApi, setCopiedApi] = useState(false);

  const [market, setMarket] = useState<StationMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<CarrierSearchItem[]>([]);
  const [claimBusyId, setClaimBusyId] = useState<string | null>(null);

  const [promoCommodityId, setPromoCommodityId] = useState('');
  const [promoOrderType, setPromoOrderType] = useState<'loading' | 'unloading'>('loading');
  const [promoHours, setPromoHours] = useState('24');
  const [promoNote, setPromoNote] = useState('');
  const [promoSubmitting, setPromoSubmitting] = useState(false);
  const [promoFeedback, setPromoFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null
  );

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  const loadDashboard = useCallback(async () => {
    if (!user) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/dashboard', { credentials: 'same-origin' });
      if (!res.ok) return;
      const json = (await res.json()) as {
        carriers: DashboardCarrier[];
        promotions: CarrierPromotion[];
      };
      setCarriers(json.carriers ?? []);
      setPromotions(json.promotions ?? []);
      setSelectedId((prev) => {
        if (prev && json.carriers.some((c) => c.market_id === prev)) return prev;
        return json.carriers[0]?.market_id ?? null;
      });
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const activeCarrier = carriers.find((c) => c.market_id === selectedId) ?? null;

  useEffect(() => {
    if (!activeCarrier) {
      setDraft(EMPTY_SETTINGS);
      setMarket([]);
      setPromoCommodityId('');
      return;
    }
    setDraft({ ...activeCarrier.settings });
    setFeedback(null);

    let cancelled = false;
    setMarketLoading(true);
    fetch(`/api/stations/${activeCarrier.market_id}/market`)
      .then((res) => (res.ok ? (res.json() as Promise<{ commodities: StationMarketItem[] }>) : null))
      .then((json) => {
        if (cancelled) return;
        const items = json?.commodities ?? [];
        setMarket(items);
        setPromoCommodityId(items[0] ? String(items[0].commodity_id) : '');
      })
      .catch(() => {
        if (!cancelled) setMarket([]);
      })
      .finally(() => {
        if (!cancelled) setMarketLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeCarrier?.market_id]);

  useEffect(() => {
    if (!addOpen) return;
    const id = window.setTimeout(() => {
      fetch(`/api/carriers/search?q=${encodeURIComponent(searchQ.trim())}&limit=8`)
        .then((res) =>
          res.ok ? (res.json() as Promise<{ data: CarrierSearchItem[] }>) : { data: [] }
        )
        .then((json) => setSearchResults(json.data))
        .catch(() => {});
    }, 220);
    return () => window.clearTimeout(id);
  }, [addOpen, searchQ]);

  async function claimCarrier(item: CarrierSearchItem) {
    setClaimBusyId(item.market_id);
    setFeedback(null);
    try {
      const res = await fetch('/api/carriers/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ market_id: item.market_id }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        setFeedback({ tone: 'err', text: json.error || 'Could not claim this Fleet Carrier.' });
        return;
      }
      setAddOpen(false);
      setSearchQ('');
      await loadDashboard();
      setSelectedId(item.market_id);
      onRefreshSession();
    } finally {
      setClaimBusyId(null);
    }
  }

  async function verifyActiveCarrier() {
    if (!activeCarrier) return;
    setVerifyBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/carriers/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ market_id: activeCarrier.market_id }),
      });
      const json = (await res.json()) as { verified?: boolean; error?: string };
      if (!res.ok || !json.verified) {
        setFeedback({ tone: 'err', text: json.error || 'EDDN verification price not detected yet.' });
        return;
      }
      setFeedback({ tone: 'ok', text: `Ownership verified for ${activeCarrier.callsign}.` });
      await loadDashboard();
      onRefreshSession();
    } finally {
      setVerifyBusy(false);
    }
  }

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!activeCarrier) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/carriers/${activeCarrier.market_id}/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(draft),
      });
      const json = (await res.json()) as { ok?: boolean; settings?: CarrierSettings; error?: string };
      if (!res.ok || !json.ok) {
        setFeedback({ tone: 'err', text: json.error || 'Failed to save settings.' });
        return;
      }
      setCarriers((prev) =>
        prev.map((c) =>
          c.market_id === activeCarrier.market_id && json.settings
            ? { ...c, settings: json.settings }
            : c
        )
      );
      setFeedback({ tone: 'ok', text: 'Saved.' });
    } finally {
      setSaving(false);
    }
  }

  async function releaseCarrier(marketId: string) {
    const res = await fetch(`/api/carriers/${marketId}/claim`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    if (res.ok) {
      await loadDashboard();
      onRefreshSession();
    }
  }

  function startPromoteFromMarket(item: StationMarketItem) {
    const isBuying = item.sell_price > 0 && item.demand > 0;
    setPromoCommodityId(String(item.commodity_id));
    setPromoOrderType(isBuying ? 'loading' : 'unloading');
    setPromoFeedback(null);
    setRightTab('promotions');
  }

  async function publishPromotion(e: React.FormEvent) {
    e.preventDefault();
    if (!activeCarrier || !promoCommodityId) {
      setPromoFeedback({ tone: 'err', text: 'Select a live EDDN commodity first.' });
      return;
    }
    setPromoSubmitting(true);
    setPromoFeedback(null);
    try {
      const res = await fetch('/api/promotions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          market_id: activeCarrier.market_id,
          commodity_id: Number(promoCommodityId),
          order_type: promoOrderType,
          note: promoNote,
          hours: Number(promoHours) || 24,
        }),
      });
      const json = (await res.json()) as { id?: number; error?: string };
      if (!res.ok) {
        setPromoFeedback({ tone: 'err', text: json.error || 'Failed to publish promotion.' });
        return;
      }
      setPromoNote('');
      setPromoFeedback({ tone: 'ok', text: 'Published to live hauling board.' });
      await loadDashboard();
    } finally {
      setPromoSubmitting(false);
    }
  }

  async function deletePromotion(id: number) {
    const res = await fetch(`/api/promotions/${id}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    if (res.ok) {
      setPromotions((prev) => prev.filter((p) => p.id !== id));
    }
  }

  async function copyCarrierApiUrl(callsignOrId: string) {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    try {
      await navigator.clipboard.writeText(`${origin}/api/carriers/${encodeURIComponent(callsignOrId)}`);
      setCopiedApi(true);
      setTimeout(() => setCopiedApi(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function deleteAccount() {
    setDeletingAccount(true);
    try {
      const res = await fetch('/api/auth/account', {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (res.ok) onAccountDeleted();
    } finally {
      setDeletingAccount(false);
    }
  }

  async function regenerateRecoveryKey() {
    setRecoveryBusy(true);
    try {
      const res = await fetch('/api/auth/recovery-key/regenerate', {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!res.ok) return;
      const json = (await res.json()) as { recoveryKey?: string };
      if (json.recoveryKey) {
        setRecoveryKey(json.recoveryKey);
        setCopiedRecovery(false);
      }
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function copyRecoveryKey() {
    if (!recoveryKey) return;
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopiedRecovery(true);
      setTimeout(() => setCopiedRecovery(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  }

  if (!user) {
    return (
      <section className="dash-gate" aria-label="Sign in required">
        <div className="dash-gate-card">
          <ShieldCheck size={26} strokeWidth={1.6} style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <h1 className="dash-gate-title">Commander Dashboard</h1>
          <p className="muted" style={{ margin: '0 0 20px', fontSize: '0.92rem', lineHeight: 1.55 }}>
            Link your Fleet Carrier to monitor live EDDN telemetry automatically, publish hauling
            orders, and set optional carrier overrides.
          </p>
          <div style={{ display: 'inline-flex', gap: '10px', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary" onClick={() => onRequireAuth('login')}>
              <LogIn size={15} aria-hidden="true" />
              <span>Sign in</span>
            </button>
            <button type="button" className="btn" onClick={() => onRequireAuth('signup')}>
              <span>Create account</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="dash-shell">
      {/* Minimal Editorial Header */}
      <header className="dash-header">
        <div>
          <span className="dash-eyebrow">CMDR {user.username}</span>
          <h1 className="dash-title">
            {dashView === 'account' ? 'Account & Security' : 'Fleet Carrier Deck'}
          </h1>
        </div>
        <div className="dash-header-actions">
          <div className="dash-seg-tabs" style={{ gridTemplateColumns: '1fr 1fr' }} role="tablist" aria-label="Dashboard view">
            <button
              type="button"
              role="tab"
              aria-selected={dashView === 'carriers'}
              className={dashView === 'carriers' ? 'dash-seg-tab active' : 'dash-seg-tab'}
              onClick={() => setDashView('carriers')}
            >
              <Package size={13} aria-hidden="true" />
              <span>Carriers</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dashView === 'account'}
              className={dashView === 'account' ? 'dash-seg-tab active' : 'dash-seg-tab'}
              onClick={() => {
                setDashView('account');
                setAddOpen(false);
              }}
            >
              <User size={13} aria-hidden="true" />
              <span>Account</span>
            </button>
          </div>
          {dashView === 'carriers' ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadDashboard()}
                disabled={loading}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>Sync</span>
              </button>
              <button
                type="button"
                className={addOpen ? 'btn btn-sm' : 'btn btn-primary btn-sm'}
                onClick={() => setAddOpen((prev) => !prev)}
              >
                {addOpen ? <X size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
                <span>{addOpen ? 'Close' : 'Link Carrier'}</span>
              </button>
            </>
          ) : null}
        </div>
      </header>

      {dashView === 'account' ? (
        <section className="dash-panel" style={{ maxInlineSize: '640px' }} aria-label="Account and recovery settings">
          <div className="dash-telemetry-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
            <div className="dash-telemetry-item">
              <span className="dash-telemetry-label">Commander</span>
              <span className="dash-telemetry-val">{user.username}</span>
            </div>
            <div className="dash-telemetry-item">
              <span className="dash-telemetry-label">Verification</span>
              <span className="dash-telemetry-val">{user.asterlyth_status || 'verified'}</span>
            </div>
            <div className="dash-telemetry-item">
              <span className="dash-telemetry-label">Linked Carriers</span>
              <span className="dash-telemetry-val mono">{carriers.length}</span>
            </div>
          </div>

          <div className="dash-promo-box">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '0.88rem' }}>Account Recovery Key</strong>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={recoveryBusy}
                onClick={() => void regenerateRecoveryKey()}
              >
                {recoveryBusy ? 'Generating...' : recoveryKey ? 'Rotate Key' : 'Generate New Key'}
              </button>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.5 }}>
              Ornis does not collect or store email addresses. Save a Recovery Key in your password
              manager — it recovers both your username and password if you ever lose access.
            </p>
            {recoveryKey ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', paddingBlockStart: '4px' }}>
                <code className="mono" style={{ fontSize: '0.9rem', fontWeight: 600 }}>
                  {recoveryKey}
                </code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void copyRecoveryKey()}
                >
                  {copiedRecovery ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copiedRecovery ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            ) : null}
          </div>

          <div className="dash-card-foot" style={{ paddingBlockStart: '12px', borderTop: '1px solid var(--border)' }}>
            <button type="button" className="btn btn-sm" onClick={onLogout}>
              <LogOut size={13} aria-hidden="true" />
              <span>Sign out</span>
            </button>

            {confirmDelete ? (
              <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                <span className="muted" style={{ fontSize: '0.78rem' }}>Delete account?</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ color: 'var(--err)', borderColor: 'var(--err)' }}
                  disabled={deletingAccount}
                  onClick={() => void deleteAccount()}
                >
                  {deletingAccount ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="link-btn"
                style={{ fontSize: '0.8rem', color: 'var(--err)' }}
                onClick={() => setConfirmDelete(true)}
              >
                Delete account
              </button>
            )}
          </div>
        </section>
      ) : (
        <>

      {/* Inline Carrier Claim Drawer */}
      {addOpen ? (
        <section className="dash-claim-drawer" aria-label="Link Fleet Carrier from EDDN">
          <div className="dash-claim-top">
            <div>
              <strong>Link a Fleet Carrier from live EDDN</strong>
              <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                Location, services, and commodity markets sync automatically once linked.
              </p>
            </div>
          </div>
          <div className="input-wrap">
            <Search size={15} className="input-icon" aria-hidden="true" />
            <input
              type="search"
              className="field"
              placeholder="Search callsign (e.g. K4V-91B) or system..."
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
            />
          </div>
          {searchResults.length > 0 ? (
            <div className="promo-carrier-picks">
              {searchResults.map((c) => (
                <button
                  key={c.market_id}
                  type="button"
                  className="result-card"
                  disabled={claimBusyId === c.market_id}
                  onClick={() => void claimCarrier(c)}
                >
                  <div className="list-item-top">
                    <span className="mono">{c.name}</span>
                    <span className="mono muted" style={{ fontSize: '0.74rem' }}>
                      {c.market_items} items
                    </span>
                  </div>
                  <div className="list-item-sub">
                    <span>{c.system_name}</span>
                    <span>{claimBusyId === c.market_id ? 'Linking...' : 'Link'}</span>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
              No matching carriers found yet. Dock at your carrier with EDMC or EDDiscovery running.
            </p>
          )}
        </section>
      ) : null}

      {/* Carrier Switcher Strip (Horizontal, full-width) */}
      {carriers.length > 0 ? (
        <div className="dash-carrier-strip" role="tablist" aria-label="Linked Fleet Carriers">
          {carriers.map((c) => {
            const active = c.market_id === activeCarrier?.market_id;
            return (
              <button
                key={c.market_id}
                type="button"
                role="tab"
                aria-selected={active}
                className={active ? 'dash-carrier-chip active' : 'dash-carrier-chip'}
                onClick={() => setSelectedId(c.market_id)}
              >
                <span className="mono" style={{ fontWeight: 600 }}>
                  {c.callsign}
                </span>
                {c.settings.display_name ? (
                  <span className="dash-chip-name">{c.settings.display_name}</span>
                ) : null}
                <span className="dash-chip-meta">
                  {c.system_name || 'Unknown'}
                  {c.status === 'verified' ? (
                    <BadgeCheck size={12} style={{ color: 'var(--accent)' }} aria-label="Verified" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Main Content */}
      {loading ? (
        <p className="muted">Syncing Fleet Carrier telemetry...</p>
      ) : !activeCarrier ? (
        <div className="dash-empty">
          <Package size={24} strokeWidth={1.5} className="muted" aria-hidden="true" />
          <h2 style={{ margin: '10px 0 4px', fontSize: '1.1rem', fontWeight: 600 }}>
            No Fleet Carrier linked yet
          </h2>
          <p className="muted" style={{ margin: '0 0 16px', fontSize: '0.88rem', maxInlineSize: '44ch' }}>
            Link your carrier from live EDDN data. Location, services, and commodity orders update
            automatically — no manual setup required.
          </p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setAddOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            <span>Link your Fleet Carrier</span>
          </button>
        </div>
      ) : (
        <div className="dash-grid">
          {/* LEFT COLUMN: AUTOMATIC EDDN TELEMETRY */}
          <div className="dash-col">
            <section className="dash-hero-card" aria-label="Live EDDN carrier telemetry">
              <div className="dash-hero-top">
                <div>
                  <div className="dash-hero-badges">
                    <span className="dash-eddn-badge">
                      <Radio size={11} aria-hidden="true" />
                      <span>Auto-synced via EDDN</span>
                    </span>
                    {activeCarrier.status === 'verified' ? (
                      <span className="state-pill state-ok">
                        <BadgeCheck size={12} aria-hidden="true" />
                        <span>Verified Owner</span>
                      </span>
                    ) : (
                      <span className="state-pill state-warn">Unverified</span>
                    )}
                  </div>

                  <div className="dash-hero-identity">
                    <h2 className="dash-hero-callsign mono">{activeCarrier.callsign}</h2>
                    {activeCarrier.settings.display_name ? (
                      <span className="dash-hero-name">{activeCarrier.settings.display_name}</span>
                    ) : null}
                    {activeCarrier.settings.squadron_tag ? (
                      <span className="sub-state-tag mono">[{activeCarrier.settings.squadron_tag}]</span>
                    ) : null}
                  </div>
                </div>

                <div style={{ display: 'inline-flex', gap: '6px' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void copyCarrierApiUrl(activeCarrier.callsign)}
                  >
                    {copiedApi ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    <span>{copiedApi ? 'Copied' : 'API'}</span>
                  </button>
                  <a
                    href={`/api/carriers/${encodeURIComponent(activeCarrier.callsign)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                    title="Open live carrier JSON"
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                  </a>
                </div>
              </div>

              <div className="dash-telemetry-row">
                <div className="dash-telemetry-item">
                  <span className="dash-telemetry-label">Current System</span>
                  <span className="dash-telemetry-val">
                    <MapPin size={13} aria-hidden="true" style={{ color: 'var(--accent)' }} />
                    {activeCarrier.system_address && activeCarrier.system_name ? (
                      <button
                        type="button"
                        className="link-btn"
                        style={{ fontWeight: 600 }}
                        onClick={() => onInspectSystem(activeCarrier.system_address!)}
                      >
                        {activeCarrier.system_name}
                      </button>
                    ) : (
                      <span>{activeCarrier.system_name || 'Unknown'}</span>
                    )}
                  </span>
                </div>
                <div className="dash-telemetry-item">
                  <span className="dash-telemetry-label">Distance</span>
                  <span className="dash-telemetry-val mono">
                    {activeCarrier.distance_ls !== null
                      ? `${formatNumber(Math.round(activeCarrier.distance_ls))} Ls`
                      : '—'}
                  </span>
                </div>
                <div className="dash-telemetry-item">
                  <span className="dash-telemetry-label">Market Orders</span>
                  <span className="dash-telemetry-val mono">{activeCarrier.market_items}</span>
                </div>
                <div className="dash-telemetry-item">
                  <span className="dash-telemetry-label">Last EDDN Ping</span>
                  <span className="dash-telemetry-val mono">
                    {activeCarrier.eddn_updated_at
                      ? formatRelativeTime(activeCarrier.eddn_updated_at)
                      : '—'}
                  </span>
                </div>
              </div>

              {/* Auto-synced EDDN Services */}
              <div className="dash-services-block">
                <span className="dash-telemetry-label">Detected Services (Automatic)</span>
                {activeCarrier.eddn_services.length > 0 ? (
                  <div className="dash-service-tags">
                    {activeCarrier.eddn_services.map((svc) => (
                      <span key={svc} className="dash-service-tag">
                        {SERVICE_LABELS[svc] || svc}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.8rem' }}>
                    Will populate automatically on the next EDDN Docked event at this carrier.
                  </p>
                )}
              </div>

              {/* Pending Ownership Verification */}
              {activeCarrier.status !== 'verified' ? (
                <div className="dash-verify-strip">
                  <div style={{ fontSize: '0.82rem', lineHeight: 1.45 }}>
                    <strong>Verify ownership:</strong> list <strong>1t Biowaste</strong> at{' '}
                    <strong className="mono">{formatNumber(activeCarrier.challenge_price)} Cr</strong>{' '}
                    in-game with EDMC/EDDiscovery running, then check.
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={verifyBusy}
                    onClick={() => void verifyActiveCarrier()}
                  >
                    {verifyBusy ? 'Checking...' : 'Check EDDN'}
                  </button>
                </div>
              ) : null}
            </section>

            {/* Live EDDN Market Board */}
            <section className="dash-panel" aria-label="Live EDDN commodity market">
              <div className="dash-panel-head">
                <div>
                  <h3 className="dash-panel-title">Live Commodity Board</h3>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    Synced automatically from EDDN · click Promote to advertise any order
                  </span>
                </div>
                <span className="mono muted" style={{ fontSize: '0.76rem' }}>
                  {market.length} active
                </span>
              </div>

              {marketLoading ? (
                <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                  Loading market...
                </p>
              ) : market.length === 0 ? (
                <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                  No active buy or sell orders reported on EDDN yet.
                </p>
              ) : (
                <div className="dash-market-list">
                  {market.slice(0, 12).map((m) => {
                    const isBuying = m.sell_price > 0 && m.demand > 0;
                    return (
                      <div key={m.commodity_id} className="dash-market-row">
                        <div className="dash-market-name">
                          <span
                            className={isBuying ? 'state-pill state-ok' : 'state-pill state-warn'}
                          >
                            {isBuying ? 'Buying' : 'Selling'}
                          </span>
                          <strong>{m.name}</strong>
                        </div>
                        <div className="dash-market-nums mono">
                          <span>{formatNumber(isBuying ? m.sell_price : m.buy_price)} Cr</span>
                          <span className="muted">
                            {formatNumber(isBuying ? m.demand : m.stock)}t
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '4px 9px', fontSize: '0.74rem' }}
                          onClick={() => startPromoteFromMarket(m)}
                        >
                          <Megaphone size={12} aria-hidden="true" />
                          <span>Promote</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          {/* RIGHT COLUMN: OPTIONAL OVERRIDES & PROMOTIONS */}
          <div className="dash-col">
            <div className="dash-panel">
              <div className="dash-seg-tabs" style={{ gridTemplateColumns: '1fr 1fr' }} role="tablist" aria-label="Carrier management">
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'overrides'}
                  className={rightTab === 'overrides' ? 'dash-seg-tab active' : 'dash-seg-tab'}
                  onClick={() => setRightTab('overrides')}
                >
                  <SlidersHorizontal size={13} aria-hidden="true" />
                  <span>Overrides</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'promotions'}
                  className={rightTab === 'promotions' ? 'dash-seg-tab active' : 'dash-seg-tab'}
                  onClick={() => setRightTab('promotions')}
                >
                  <Megaphone size={13} aria-hidden="true" />
                  <span>Promotions ({promotions.length})</span>
                </button>
              </div>

              {/* SUB-TAB 1: OPTIONAL OVERRIDES */}
              {rightTab === 'overrides' ? (
                <form className="dash-form" onSubmit={(e) => void saveSettings(e)}>
                  <p className="muted" style={{ margin: 0, fontSize: '0.8rem', lineHeight: 1.45 }}>
                    Optional metadata EDDN doesn&apos;t broadcast (custom name, docking policy,
                    planned jumps, and hauler notes).
                  </p>

                  <div className="dash-field-row">
                    <label className="dash-field">
                      <span>Carrier Name</span>
                      <input
                        type="text"
                        className="api-param-input"
                        maxLength={96}
                        placeholder="e.g. HMS Sovereign"
                        value={draft.display_name}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, display_name: e.target.value }))
                        }
                      />
                    </label>
                    <label className="dash-field" style={{ maxInlineSize: '120px' }}>
                      <span>Squadron</span>
                      <input
                        type="text"
                        className="api-param-input mono"
                        maxLength={16}
                        placeholder="ORNS"
                        value={draft.squadron_tag}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, squadron_tag: e.target.value }))
                        }
                      />
                    </label>
                  </div>

                  <div className="dash-field">
                    <span>Docking Access</span>
                    <div className="api-ai-stack-row" role="radiogroup" aria-label="Docking access">
                      {DOCKING_OPTIONS.map((opt) => {
                        const active = draft.docking_access === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={active ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'}
                            onClick={() =>
                              setDraft((prev) => ({ ...prev, docking_access: opt.id }))
                            }
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="dash-field-row">
                    <label className="dash-field">
                      <span>Next Planned Jump</span>
                      <input
                        type="text"
                        className="api-param-input"
                        maxLength={128}
                        placeholder="System name (optional)"
                        value={draft.jump_destination}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, jump_destination: e.target.value }))
                        }
                      />
                    </label>
                    <label className="dash-field" style={{ maxInlineSize: '130px' }}>
                      <span>Jump ETA</span>
                      <input
                        type="text"
                        className="api-param-input"
                        maxLength={64}
                        placeholder="20:00 UTC"
                        value={draft.jump_eta}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, jump_eta: e.target.value }))
                        }
                      />
                    </label>
                  </div>

                  <div className="dash-field-row">
                    <label className="dash-field">
                      <span>Public Note</span>
                      <input
                        type="text"
                        className="api-param-input"
                        maxLength={280}
                        placeholder="Note shown to haulers & API users..."
                        value={draft.public_note}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, public_note: e.target.value }))
                        }
                      />
                    </label>
                    <label className="dash-field" style={{ maxInlineSize: '96px' }}>
                      <span>Tariff %</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        className="api-param-input mono"
                        value={draft.tariff_pct}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            tariff_pct: Math.min(100, Math.max(0, Number(e.target.value) || 0)),
                          }))
                        }
                      />
                    </label>
                  </div>

                  <div className="dash-toggles">
                    <label className="dash-toggle">
                      <input
                        type="checkbox"
                        checked={draft.notorious_allowed}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, notorious_allowed: e.target.checked }))
                        }
                      />
                      <span>Allow notorious docking</span>
                    </label>
                    <label className="dash-toggle">
                      <input
                        type="checkbox"
                        checked={draft.is_public}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, is_public: e.target.checked }))
                        }
                      />
                      <span>Expose in public Carrier API</span>
                    </label>
                  </div>

                  {feedback ? (
                    <p
                      style={{
                        margin: 0,
                        fontSize: '0.82rem',
                        color: feedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
                      }}
                    >
                      {feedback.text}
                    </p>
                  ) : null}

                  <div className="dash-card-foot">
                    <button
                      type="button"
                      className="link-btn"
                      style={{ fontSize: '0.78rem', color: 'var(--err)' }}
                      onClick={() => void releaseCarrier(activeCarrier.market_id)}
                    >
                      Unlink carrier
                    </button>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                      <Save size={13} aria-hidden="true" />
                      <span>{saving ? 'Saving...' : 'Save Overrides'}</span>
                    </button>
                  </div>
                </form>
              ) : null}

              {/* SUB-TAB 2: PROMOTIONS */}
              {rightTab === 'promotions' ? (
                <div className="dash-form">
                  <form className="dash-promo-box" onSubmit={(e) => void publishPromotion(e)}>
                    <strong style={{ fontSize: '0.84rem' }}>
                      Promote {activeCarrier.callsign} Order
                    </strong>
                    <div className="dash-field-row">
                      <label className="dash-field">
                        <span>EDDN Commodity</span>
                        <select
                          className="api-param-input"
                          value={promoCommodityId}
                          onChange={(e) => setPromoCommodityId(e.target.value)}
                          required
                        >
                          {market.length === 0 ? (
                            <option value="">No active commodities</option>
                          ) : (
                            market.map((m) => (
                              <option key={m.commodity_id} value={m.commodity_id}>
                                {m.name} (
                                {m.sell_price > 0
                                  ? `Buying @ ${formatNumber(m.sell_price)}`
                                  : `Selling @ ${formatNumber(m.buy_price)}`}
                                )
                              </option>
                            ))
                          )}
                        </select>
                      </label>
                      <label className="dash-field" style={{ maxInlineSize: '120px' }}>
                        <span>Duration</span>
                        <select
                          className="api-param-input"
                          value={promoHours}
                          onChange={(e) => setPromoHours(e.target.value)}
                        >
                          <option value="12">12h</option>
                          <option value="24">24h</option>
                          <option value="48">48h</option>
                          <option value="72">72h</option>
                        </select>
                      </label>
                    </div>

                    <div className="api-ai-stack-row" role="radiogroup" aria-label="Order type">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={promoOrderType === 'loading'}
                        className={
                          promoOrderType === 'loading'
                            ? 'api-ai-stack-pill active'
                            : 'api-ai-stack-pill'
                        }
                        onClick={() => setPromoOrderType('loading')}
                      >
                        Loading (Carrier buying)
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={promoOrderType === 'unloading'}
                        className={
                          promoOrderType === 'unloading'
                            ? 'api-ai-stack-pill active'
                            : 'api-ai-stack-pill'
                        }
                        onClick={() => setPromoOrderType('unloading')}
                      >
                        Unloading (Carrier selling)
                      </button>
                    </div>

                    <input
                      type="text"
                      className="api-param-input"
                      maxLength={240}
                      placeholder="Optional note (e.g. 5 Ls from station, 15k/t profit)..."
                      value={promoNote}
                      onChange={(e) => setPromoNote(e.target.value)}
                    />

                    {promoFeedback ? (
                      <p
                        style={{
                          margin: 0,
                          fontSize: '0.8rem',
                          color: promoFeedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
                        }}
                      >
                        {promoFeedback.text}
                      </p>
                    ) : null}

                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={promoSubmitting || market.length === 0}
                      >
                        {promoSubmitting ? 'Publishing...' : 'Publish Order'}
                      </button>
                    </div>
                  </form>

                  <div className="dash-promo-list">
                    {promotions.length === 0 ? (
                      <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                        No active promotions yet.
                      </p>
                    ) : (
                      promotions.map((p) => {
                        const isLoadingOrder = p.order_type === 'loading';
                        const price = isLoadingOrder ? p.sell_price : p.buy_price;
                        const qty = isLoadingOrder ? p.demand : p.stock;
                        return (
                          <div key={p.id} className="dash-promo-item">
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                <span
                                  className={
                                    isLoadingOrder ? 'state-pill state-ok' : 'state-pill state-warn'
                                  }
                                >
                                  {isLoadingOrder ? 'Loading' : 'Unloading'}
                                </span>
                                <strong>{p.commodity_name}</strong>
                              </div>
                              <button
                                type="button"
                                className="icon-btn"
                                style={{ inlineSize: '24px', blockSize: '24px' }}
                                title="Remove promotion"
                                aria-label="Remove promotion"
                                onClick={() => void deletePromotion(p.id)}
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </div>
                            <div className="mono" style={{ fontSize: '0.8rem', color: 'var(--text-2)' }}>
                              {p.carrier_name} · {price > 0 ? `${formatNumber(price)} Cr/t` : 'Live EDDN'}
                              {qty > 0 ? ` · ${formatNumber(qty)}t` : ''}
                            </div>
                            {p.note ? (
                              <div style={{ fontSize: '0.78rem', color: 'var(--text-2)' }}>{p.note}</div>
                            ) : null}
                            <div className="muted mono" style={{ fontSize: '0.72rem' }} title={formatUtcTime(p.expires_at)}>
                              Expires {formatRelativeTime(p.expires_at)}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
