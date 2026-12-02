import { useCallback, useEffect, useState } from 'react';
import {
  BadgeCheck,
  Check,
  Copy,
  ExternalLink,
  LogIn,
  LogOut,
  Megaphone,
  Package,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings,
  ShieldCheck,
  Trash2,
  User,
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

type DashTab = 'carriers' | 'promotions' | 'account';

const DOCKING_OPTIONS: { id: DockingAccess; label: string }[] = [
  { id: 'all', label: 'All CMDRs' },
  { id: 'squadronfriends', label: 'Squadron & Friends' },
  { id: 'squadron', label: 'Squadron Only' },
  { id: 'friends', label: 'Friends Only' },
  { id: 'none', label: 'Closed' },
];

const CARRIER_SERVICES: { id: string; label: string }[] = [
  { id: 'refuel', label: 'Refuel' },
  { id: 'repair', label: 'Repair' },
  { id: 'rearm', label: 'Rearm' },
  { id: 'shipyard', label: 'Shipyard' },
  { id: 'outfitting', label: 'Outfitting' },
  { id: 'universal_cartographics', label: 'Universal Cartographics' },
  { id: 'vista_genomics', label: 'Vista Genomics' },
  { id: 'pioneer_supplies', label: 'Pioneer Supplies' },
  { id: 'redemption', label: 'Redemption Office' },
  { id: 'bartender', label: 'Bartender' },
  { id: 'black_market', label: 'Secure Warehouse' },
];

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
  const [tab, setTab] = useState<DashTab>('carriers');
  const [carriers, setCarriers] = useState<DashboardCarrier[]>([]);
  const [promotions, setPromotions] = useState<CarrierPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Settings form state
  const [draft, setDraft] = useState<CarrierSettings>(EMPTY_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [copiedApi, setCopiedApi] = useState(false);

  // Live market for selected carrier
  const [market, setMarket] = useState<StationMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);

  // Add / Claim carrier search
  const [addOpen, setAddOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<CarrierSearchItem[]>([]);
  const [claimBusyId, setClaimBusyId] = useState<string | null>(null);

  // Quick promotion composer
  const [promoCommodityId, setPromoCommodityId] = useState('');
  const [promoOrderType, setPromoOrderType] = useState<'loading' | 'unloading'>('loading');
  const [promoHours, setPromoHours] = useState('24');
  const [promoNote, setPromoNote] = useState('');
  const [promoSubmitting, setPromoSubmitting] = useState(false);
  const [promoFeedback, setPromoFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null
  );

  // Account deletion
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);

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
      fetch(`/api/carriers/search?q=${encodeURIComponent(searchQ.trim())}&limit=10`)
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
      setFeedback({ tone: 'ok', text: `Ownership verified for ${activeCarrier.callsign}!` });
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
        setFeedback({ tone: 'err', text: json.error || 'Failed to save carrier settings.' });
        return;
      }
      setCarriers((prev) =>
        prev.map((c) =>
          c.market_id === activeCarrier.market_id && json.settings
            ? { ...c, settings: json.settings }
            : c
        )
      );
      setFeedback({ tone: 'ok', text: 'Carrier settings saved.' });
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
      setFeedback({ tone: 'ok', text: 'Carrier removed from your dashboard.' });
      await loadDashboard();
      onRefreshSession();
    }
  }

  function toggleService(serviceId: string) {
    setDraft((prev) => ({
      ...prev,
      services: prev.services.includes(serviceId)
        ? prev.services.filter((s) => s !== serviceId)
        : [...prev.services, serviceId],
    }));
  }

  async function publishPromotion(e: React.FormEvent) {
    e.preventDefault();
    if (!activeCarrier || !promoCommodityId) {
      setPromoFeedback({ tone: 'err', text: 'Select a carrier with an active EDDN commodity.' });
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
      setPromoFeedback({ tone: 'ok', text: 'Promotion published to the live hauling board.' });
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
      if (res.ok) {
        onAccountDeleted();
      }
    } finally {
      setDeletingAccount(false);
    }
  }

  if (!user) {
    return (
      <section className="dash-gate" aria-label="Sign in required">
        <div className="dash-gate-card">
          <ShieldCheck size={28} strokeWidth={1.6} style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <h1 style={{ margin: '8px 0 6px', fontSize: '1.35rem' }}>Commander Dashboard</h1>
          <p className="muted" style={{ margin: '0 0 18px', fontSize: '0.92rem' }}>
            Sign in to claim and verify your Fleet Carriers, configure docking access, tariffs,
            services, planned jumps, and manage live hauling promotions.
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

  const verifiedCount = carriers.filter((c) => c.status === 'verified').length;

  return (
    <>
      <div className="workspace-head">
        <div>
          <h1 className="workspace-title">Commander Dashboard</h1>
          <p className="workspace-sub">
            Manage your Fleet Carriers, docking &amp; service settings, planned jumps, and live
            EDDN hauling orders.
          </p>
        </div>
        <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadDashboard()}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setTab('carriers');
              setAddOpen((prev) => !prev);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            <span>Claim Carrier</span>
          </button>
        </div>
      </div>

      {/* Overview Strip */}
      <div className="api-quickstart-grid" aria-label="Dashboard summary">
        <div className="meta-cell">
          <span className="meta-cell-label">Commander</span>
          <span className="meta-cell-val">{user.username}</span>
        </div>
        <div className="meta-cell">
          <span className="meta-cell-label">Claimed Carriers</span>
          <span className="meta-cell-val mono">{carriers.length}</span>
        </div>
        <div className="meta-cell">
          <span className="meta-cell-label">EDDN Verified</span>
          <span className="meta-cell-val mono">{verifiedCount}</span>
        </div>
        <div className="meta-cell">
          <span className="meta-cell-label">Active Promotions</span>
          <span className="meta-cell-val mono">{promotions.length}</span>
        </div>
      </div>

      {/* Dashboard Tabs */}
      <div className="dash-tabs" role="tablist" aria-label="Dashboard sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'carriers'}
          className={tab === 'carriers' ? 'dash-tab active' : 'dash-tab'}
          onClick={() => setTab('carriers')}
        >
          <Settings size={14} aria-hidden="true" />
          <span>My Fleet Carriers ({carriers.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'promotions'}
          className={tab === 'promotions' ? 'dash-tab active' : 'dash-tab'}
          onClick={() => setTab('promotions')}
        >
          <Megaphone size={14} aria-hidden="true" />
          <span>Hauling Promotions ({promotions.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'account'}
          className={tab === 'account' ? 'dash-tab active' : 'dash-tab'}
          onClick={() => setTab('account')}
        >
          <User size={14} aria-hidden="true" />
          <span>Account</span>
        </button>
      </div>

      {/* TAB 1: MY FLEET CARRIERS & SETTINGS */}
      {tab === 'carriers' ? (
        <>
          {addOpen ? (
            <section className="dash-card" style={{ marginBlockEnd: '18px' }}>
              <div className="dash-card-head">
                <div>
                  <h2 className="dash-card-title">Claim a Fleet Carrier from EDDN</h2>
                  <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                    Search your carrier callsign (e.g. K4V-91B) or current star system to link it
                    to your dashboard.
                  </p>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => setAddOpen(false)}>
                  Close
                </button>
              </div>
              <div className="input-wrap">
                <Search size={15} className="input-icon" aria-hidden="true" />
                <input
                  type="search"
                  className="field"
                  placeholder="Search carrier callsign or system..."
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
                        <span>{c.name}</span>
                        <span className="mono muted" style={{ fontSize: '0.74rem' }}>
                          {c.market_items} items
                        </span>
                      </div>
                      <div className="list-item-sub">
                        <span>{c.system_name}</span>
                        <span>
                          {claimBusyId === c.market_id
                            ? 'Claiming...'
                            : c.claim_status === 'verified'
                              ? 'Verified'
                              : 'Click to claim'}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                  No matching Fleet Carriers found in EDDN yet. Dock at your carrier with
                  EDMC/EDDiscovery running so EDDN reports it.
                </p>
              )}
            </section>
          ) : null}

          {loading ? (
            <p className="muted">Loading your Fleet Carriers...</p>
          ) : carriers.length === 0 ? (
            <div className="dash-card" style={{ textAlign: 'center', padding: '32px 20px' }}>
              <Package size={24} strokeWidth={1.5} className="muted" aria-hidden="true" />
              <h2 style={{ margin: '8px 0 4px', fontSize: '1.05rem' }}>No Fleet Carriers linked yet</h2>
              <p className="muted" style={{ margin: '0 0 14px', fontSize: '0.88rem' }}>
                Claim your Fleet Carrier from live EDDN data to configure docking access, services,
                tariffs, planned jumps, and API visibility.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setAddOpen(true)}
              >
                <Plus size={14} aria-hidden="true" />
                <span>Claim your Fleet Carrier</span>
              </button>
            </div>
          ) : (
            <div className="dash-layout">
              <aside className="dash-sidebar" aria-label="Your Fleet Carriers">
                {carriers.map((c) => {
                  const active = c.market_id === activeCarrier?.market_id;
                  return (
                    <button
                      key={c.market_id}
                      type="button"
                      className={active ? 'dash-carrier-item active' : 'dash-carrier-item'}
                      onClick={() => setSelectedId(c.market_id)}
                    >
                      <div className="list-item-top">
                        <strong>{c.callsign}</strong>
                        <span
                          className={
                            c.status === 'verified'
                              ? 'state-pill state-ok'
                              : 'state-pill state-warn'
                          }
                        >
                          {c.status === 'verified' ? 'Verified' : 'Pending'}
                        </span>
                      </div>
                      {c.settings.display_name ? (
                        <div style={{ fontSize: '0.8rem', color: 'var(--text)' }}>
                          {c.settings.display_name}
                        </div>
                      ) : null}
                      <div className="list-item-sub">
                        <span>{c.system_name || 'Unknown system'}</span>
                        <span className="mono">{c.market_items} items</span>
                      </div>
                    </button>
                  );
                })}
              </aside>

              {activeCarrier ? (
                <section className="dash-main" aria-label="Carrier settings">
                  {/* Carrier Header Bar */}
                  <div className="dash-card">
                    <div className="dash-card-head">
                      <div>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <h2 className="dash-card-title mono" style={{ fontSize: '1.12rem' }}>
                            {activeCarrier.callsign}
                          </h2>
                          {activeCarrier.settings.display_name ? (
                            <span style={{ fontWeight: 500 }}>
                              {activeCarrier.settings.display_name}
                            </span>
                          ) : null}
                          {activeCarrier.status === 'verified' ? (
                            <span className="state-pill state-ok">
                              <BadgeCheck size={12} aria-hidden="true" />
                              <span>Verified Owner</span>
                            </span>
                          ) : (
                            <span className="state-pill state-warn">Pending Verification</span>
                          )}
                        </div>
                        <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.84rem' }}>
                          {activeCarrier.system_name ? (
                            <>
                              Parked in{' '}
                              {activeCarrier.system_address ? (
                                <button
                                  type="button"
                                  className="link-btn"
                                  onClick={() => onInspectSystem(activeCarrier.system_address!)}
                                >
                                  {activeCarrier.system_name}
                                </button>
                              ) : (
                                activeCarrier.system_name
                              )}
                            </>
                          ) : (
                            'System unknown'
                          )}
                          {activeCarrier.distance_ls !== null
                            ? ` · ${formatNumber(Math.round(activeCarrier.distance_ls))} Ls`
                            : ''}
                          {activeCarrier.eddn_updated_at
                            ? ` · EDDN ${formatRelativeTime(activeCarrier.eddn_updated_at)}`
                            : ''}
                        </p>
                      </div>

                      <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void copyCarrierApiUrl(activeCarrier.callsign)}
                        >
                          {copiedApi ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                          <span>{copiedApi ? 'Copied API URL' : 'Copy API URL'}</span>
                        </button>
                        <a
                          href={`/api/carriers/${encodeURIComponent(activeCarrier.callsign)}`}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-sm"
                          style={{ textDecoration: 'none' }}
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                          <span>JSON</span>
                        </a>
                      </div>
                    </div>

                    {activeCarrier.status !== 'verified' ? (
                      <div className="promo-verify-box">
                        <div style={{ fontSize: '0.82rem' }}>
                          <strong>Verify Ownership via EDDN:</strong>
                          <p className="muted" style={{ margin: '4px 0 0' }}>
                            Set a buy or sell order for <strong>1t of Biowaste</strong> at exactly{' '}
                            <strong className="mono">
                              {formatNumber(activeCarrier.challenge_price)} Cr
                            </strong>{' '}
                            on <strong>{activeCarrier.callsign}</strong>, open your carrier market
                            with EDMC/EDDiscovery running, then click Check EDDN.
                          </p>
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
                  </div>

                  {/* Carrier Settings Form */}
                  <form className="dash-card" onSubmit={(e) => void saveSettings(e)}>
                    <div className="dash-card-head">
                      <div>
                        <h3 className="dash-card-title">Carrier Settings</h3>
                        <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                          Configure how your carrier appears to haulers and in the public Fleet
                          Carrier API.
                        </p>
                      </div>
                    </div>

                    <div className="dash-form-grid">
                      <label className="trade-field">
                        <span>Custom Carrier Name</span>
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

                      <label className="trade-field">
                        <span>Squadron Tag</span>
                        <input
                          type="text"
                          className="api-param-input mono"
                          maxLength={16}
                          placeholder="e.g. ORNS"
                          value={draft.squadron_tag}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, squadron_tag: e.target.value }))
                          }
                        />
                      </label>

                      <label className="trade-field">
                        <span>Service Tariff (%)</span>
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

                    <div className="api-ai-kit-section">
                      <span className="api-ai-kit-label">Docking Access</span>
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

                    <div className="api-ai-kit-section">
                      <span className="api-ai-kit-label">Installed Carrier Services</span>
                      <div className="api-ai-stack-row">
                        {CARRIER_SERVICES.map((svc) => {
                          const active = draft.services.includes(svc.id);
                          return (
                            <button
                              key={svc.id}
                              type="button"
                              aria-pressed={active}
                              className={active ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'}
                              onClick={() => toggleService(svc.id)}
                            >
                              {svc.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="dash-form-grid">
                      <label className="trade-field">
                        <span>Planned Jump Destination (optional)</span>
                        <input
                          type="text"
                          className="api-param-input"
                          maxLength={128}
                          placeholder="e.g. Colonia or Shinrarta Dezhra"
                          value={draft.jump_destination}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, jump_destination: e.target.value }))
                          }
                        />
                      </label>

                      <label className="trade-field">
                        <span>Planned Jump ETA / Schedule</span>
                        <input
                          type="text"
                          className="api-param-input"
                          maxLength={64}
                          placeholder="e.g. 20:00 UTC or Daily"
                          value={draft.jump_eta}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, jump_eta: e.target.value }))
                          }
                        />
                      </label>
                    </div>

                    <label className="trade-field">
                      <span>Public Carrier Note (for haulers &amp; API consumers)</span>
                      <input
                        type="text"
                        className="api-param-input"
                        maxLength={280}
                        placeholder="e.g. Open to all haulers — Tritium refuel available, 0% tariff."
                        value={draft.public_note}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, public_note: e.target.value }))
                        }
                      />
                    </label>

                    <div className="dash-toggles">
                      <label className="dash-toggle">
                        <input
                          type="checkbox"
                          checked={draft.notorious_allowed}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, notorious_allowed: e.target.checked }))
                          }
                        />
                        <span>Allow notorious CMDRs to dock</span>
                      </label>

                      <label className="dash-toggle">
                        <input
                          type="checkbox"
                          checked={draft.is_public}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, is_public: e.target.checked }))
                          }
                        />
                        <span>Include these settings in public API (GET /api/carriers/:id)</span>
                      </label>
                    </div>

                    {feedback ? (
                      <p
                        style={{
                          margin: 0,
                          fontSize: '0.84rem',
                          color: feedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
                        }}
                      >
                        {feedback.text}
                      </p>
                    ) : null}

                    <div className="dash-card-foot">
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ color: 'var(--err)' }}
                        onClick={() => void releaseCarrier(activeCarrier.market_id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        <span>Remove Claim</span>
                      </button>

                      <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                        <Save size={14} aria-hidden="true" />
                        <span>{saving ? 'Saving...' : 'Save Settings'}</span>
                      </button>
                    </div>
                  </form>

                  {/* Live EDDN Market Preview */}
                  <div className="dash-card">
                    <div className="dash-card-head">
                      <div>
                        <h3 className="dash-card-title">Live EDDN Market ({market.length})</h3>
                        <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                          Active buy &amp; sell orders automatically synced from EDDN.
                        </p>
                      </div>
                      {market.length > 0 ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setTab('promotions')}
                        >
                          <Megaphone size={13} aria-hidden="true" />
                          <span>Promote order</span>
                        </button>
                      ) : null}
                    </div>

                    {marketLoading ? (
                      <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                        Loading carrier market...
                      </p>
                    ) : market.length === 0 ? (
                      <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                        No active commodities reported on EDDN for {activeCarrier.callsign}.
                      </p>
                    ) : (
                      <div className="table-wrapper">
                        <table className="api-params-table">
                          <thead>
                            <tr>
                              <th>Commodity</th>
                              <th>Order</th>
                              <th>Price</th>
                              <th>Qty</th>
                              <th>Updated</th>
                            </tr>
                          </thead>
                          <tbody>
                            {market.slice(0, 12).map((m) => {
                              const isBuying = m.sell_price > 0 && m.demand > 0;
                              return (
                                <tr key={m.commodity_id}>
                                  <td style={{ fontWeight: 500 }}>{m.name}</td>
                                  <td>
                                    <span
                                      className={
                                        isBuying ? 'state-pill state-ok' : 'state-pill state-warn'
                                      }
                                    >
                                      {isBuying ? 'Loading' : 'Unloading'}
                                    </span>
                                  </td>
                                  <td className="mono">
                                    {formatNumber(isBuying ? m.sell_price : m.buy_price)} Cr
                                  </td>
                                  <td className="mono">
                                    {formatNumber(isBuying ? m.demand : m.stock)} t
                                  </td>
                                  <td className="mono muted" style={{ fontSize: '0.76rem' }}>
                                    {formatRelativeTime(m.updated_at)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </>
      ) : null}

      {/* TAB 2: HAULING PROMOTIONS */}
      {tab === 'promotions' ? (
        <div style={{ display: 'grid', gap: '16px' }}>
          {activeCarrier ? (
            <form className="dash-card" onSubmit={(e) => void publishPromotion(e)}>
              <div className="dash-card-head">
                <div>
                  <h2 className="dash-card-title">
                    Publish Hauling Order for {activeCarrier.callsign}
                  </h2>
                  <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem' }}>
                    Advertise a live EDDN commodity order on the Ornis Trade board &amp; public API.
                  </p>
                </div>
              </div>

              <div className="dash-form-grid">
                <label className="trade-field">
                  <span>Carrier</span>
                  <select
                    className="api-param-input"
                    value={activeCarrier.market_id}
                    onChange={(e) => setSelectedId(e.target.value)}
                  >
                    {carriers.map((c) => (
                      <option key={c.market_id} value={c.market_id}>
                        {c.callsign} {c.system_name ? `(${c.system_name})` : ''}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="trade-field">
                  <span>Live EDDN Commodity</span>
                  <select
                    className="api-param-input"
                    value={promoCommodityId}
                    onChange={(e) => setPromoCommodityId(e.target.value)}
                    required
                  >
                    {market.length === 0 ? (
                      <option value="">No active EDDN commodities</option>
                    ) : (
                      market.map((m) => (
                        <option key={m.commodity_id} value={m.commodity_id}>
                          {m.name} (
                          {m.sell_price > 0
                            ? `Buying @ ${formatNumber(m.sell_price)} Cr`
                            : `Selling @ ${formatNumber(m.buy_price)} Cr`}
                          )
                        </option>
                      ))
                    )}
                  </select>
                </label>

                <label className="trade-field">
                  <span>Order Type</span>
                  <select
                    className="api-param-input"
                    value={promoOrderType}
                    onChange={(e) =>
                      setPromoOrderType(e.target.value as 'loading' | 'unloading')
                    }
                  >
                    <option value="loading">Loading (Carrier buying)</option>
                    <option value="unloading">Unloading (Carrier selling)</option>
                  </select>
                </label>

                <label className="trade-field">
                  <span>Duration</span>
                  <select
                    className="api-param-input"
                    value={promoHours}
                    onChange={(e) => setPromoHours(e.target.value)}
                  >
                    <option value="12">12 hours</option>
                    <option value="24">24 hours</option>
                    <option value="48">48 hours</option>
                    <option value="72">72 hours</option>
                  </select>
                </label>
              </div>

              <label className="trade-field">
                <span>Hauler Note (optional)</span>
                <input
                  type="text"
                  className="api-param-input"
                  maxLength={240}
                  placeholder="e.g. Parked 5 Ls from station — 15k/t profit, large pads open!"
                  value={promoNote}
                  onChange={(e) => setPromoNote(e.target.value)}
                />
              </label>

              {promoFeedback ? (
                <p
                  style={{
                    margin: 0,
                    fontSize: '0.84rem',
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
                  {promoSubmitting ? 'Publishing...' : 'Publish Promotion'}
                </button>
              </div>
            </form>
          ) : (
            <div className="dash-card">
              <p className="muted" style={{ margin: 0, fontSize: '0.86rem' }}>
                Claim a Fleet Carrier in the <strong>My Fleet Carriers</strong> tab first to
                publish hauling promotions here.
              </p>
            </div>
          )}

          <div className="dash-card">
            <h3 className="dash-card-title">Your Active Promotions ({promotions.length})</h3>
            {promotions.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                You have no active Fleet Carrier promotions right now.
              </p>
            ) : (
              <div className="promo-grid">
                {promotions.map((p) => {
                  const isLoadingOrder = p.order_type === 'loading';
                  const price = isLoadingOrder ? p.sell_price : p.buy_price;
                  const qty = isLoadingOrder ? p.demand : p.stock;
                  return (
                    <div key={p.id} className="promo-card">
                      <div className="promo-card-top">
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
                          style={{ inlineSize: '26px', blockSize: '26px' }}
                          title="Remove promotion"
                          aria-label="Remove promotion"
                          onClick={() => void deletePromotion(p.id)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                      <div className="promo-card-price mono">
                        <span>{price > 0 ? `${formatNumber(price)} Cr/t` : 'Check market'}</span>
                        <span className="muted" style={{ fontSize: '0.78rem' }}>
                          {qty > 0
                            ? `${formatNumber(qty)}t ${isLoadingOrder ? 'demand' : 'stock'}`
                            : 'Live EDDN'}
                        </span>
                      </div>
                      <div className="promo-card-carrier">
                        <strong>{p.carrier_name}</strong>
                        <button
                          type="button"
                          className="link-btn"
                          style={{ fontSize: '0.82rem' }}
                          onClick={() => onInspectSystem(p.system_address)}
                        >
                          {p.system_name}
                        </button>
                      </div>
                      {p.note ? <p className="promo-card-note">{p.note}</p> : null}
                      <div className="promo-card-foot muted">
                        <span>Expires {formatRelativeTime(p.expires_at)}</span>
                        <span className="mono" title={formatUtcTime(p.created_at)}>
                          {formatRelativeTime(p.created_at)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {/* TAB 3: ACCOUNT */}
      {tab === 'account' ? (
        <div className="dash-card" style={{ maxInlineSize: '620px' }}>
          <h2 className="dash-card-title">Commander Account</h2>
          <div className="dash-form-grid">
            <div className="meta-cell">
              <span className="meta-cell-label">Username</span>
              <span className="meta-cell-val">{user.username}</span>
            </div>
            <div className="meta-cell">
              <span className="meta-cell-label">Verification</span>
              <span className="meta-cell-val">{user.asterlyth_status || 'passed'}</span>
            </div>
          </div>

          <div className="dash-card-foot" style={{ paddingBlockStart: '12px', borderTop: '1px solid var(--border)' }}>
            <button type="button" className="btn btn-sm" onClick={onLogout}>
              <LogOut size={14} aria-hidden="true" />
              <span>Sign out</span>
            </button>

            {confirmDelete ? (
              <div style={{ display: 'inline-flex', gap: '8px', alignItems: 'center' }}>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  Delete account &amp; claims?
                </span>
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
                className="btn btn-sm"
                style={{ color: 'var(--err)' }}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>Delete Account</span>
              </button>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
