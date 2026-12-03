import { useCallback, useEffect, useState } from 'react';
import {
  BadgeCheck,
  Check,
  Copy,
  Download,
  ExternalLink,
  Fuel,
  KeyRound,
  LogIn,
  MapPin,
  Megaphone,
  Package,
  Plus,
  Radio,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  User,
  Users,
  X,
} from 'lucide-react';
import type {
  AuthUser,
  CarrierPromotion,
  CarrierSettings,
  DashboardCarrier,
  EdmcTokenStatus,
  MarketBestEntry,
  StationMarketItem,
} from '../types';
import { formatNumber, formatRelativeTime } from '../lib/format';
import { DashboardAccountView } from './dashboard/DashboardAccountView';
import { CarrierOverridesPanel } from './dashboard/CarrierOverridesPanel';
import { CarrierPromotionsPanel } from './dashboard/CarrierPromotionsPanel';
import { SquadronOpsView } from './dashboard/SquadronOpsView';

interface DashboardPageProps {
  user: AuthUser | null;
  onRequireAuth: (mode?: 'login' | 'signup') => void;
  onRefreshSession: () => void;
  onInspectSystem: (address: string) => void;
  onLogout: () => void;
  onAccountDeleted: () => void;
}

type DashView = 'carriers' | 'squadron' | 'account';
type RightPanelTab = 'overrides' | 'promotions' | 'tools';

const SERVICE_WEEKLY_UPKEEP: Record<string, number> = {
  refuel: 1_500_000,
  repair: 1_500_000,
  rearm: 1_250_000,
  shipyard: 6_500_000,
  outfitting: 5_000_000,
  universal_cartographics: 1_850_000,
  vista_genomics: 1_500_000,
  pioneer_supplies: 5_000_000,
  redemption: 1_850_000,
  bartender: 1_750_000,
  black_market: 2_000_000,
};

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
  discord_webhook_url: '',
  discord_notify_jumps: true,
  discord_alerts: {
    departure: true,
    cancelled: true,
    arrival: true,
    promotions: true,
  },
  carrier_image_url: '',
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
  const [initialLoading, setInitialLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [draft, setDraft] = useState<CarrierSettings>(EMPTY_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [copiedApi, setCopiedApi] = useState(false);
  const [tripLy, setTripLy] = useState('500');
  const [tritiumStations, setTritiumStations] = useState<MarketBestEntry[]>([]);
  const [tritiumLoading, setTritiumLoading] = useState(false);

  const [market, setMarket] = useState<StationMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);

  const [addOpen, setAddOpen] = useState(false);

  const [promoCommodityId, setPromoCommodityId] = useState('');
  const [promoOrderType, setPromoOrderType] = useState<'loading' | 'unloading'>('loading');
  const [promoHours, setPromoHours] = useState('24');
  const [promoNote, setPromoNote] = useState('');
  const [promoNotifyDiscord, setPromoNotifyDiscord] = useState(true);
  const [promoSubmitting, setPromoSubmitting] = useState(false);
  const [promoFeedback, setPromoFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null
  );

  const [discordBusy, setDiscordBusy] = useState<string | null>(null);
  const [discordFeedback, setDiscordFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null
  );

  const [edmcStatus, setEdmcStatus] = useState<EdmcTokenStatus | null>(null);
  const [edmcToken, setEdmcToken] = useState<string | null>(null);
  const [edmcBusy, setEdmcBusy] = useState(false);
  const [edmcError, setEdmcError] = useState<string | null>(null);
  const [copiedEdmc, setCopiedEdmc] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  const userId = user?.id ?? null;

  const loadDashboard = useCallback(
    async (silent = false) => {
      if (!userId) {
        setInitialLoading(false);
        return;
      }
      if (!silent) setSyncing(true);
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
        setInitialLoading(false);
        setSyncing(false);
      }
    },
    [userId]
  );

  useEffect(() => {
    void loadDashboard(true);
  }, [loadDashboard]);

  const loadEdmcToken = useCallback(async () => {
    if (!userId) return;
    try {
      const res = await fetch('/api/edmc/token', { credentials: 'same-origin' });
      if (res.ok) {
        const json = (await res.json()) as EdmcTokenStatus;
        setEdmcStatus(json);
      }
    } catch {
      // ignore
    }
  }, [userId]);

  useEffect(() => {
    void loadEdmcToken();
  }, [loadEdmcToken]);

  const activeCarrier = carriers.find((c) => c.market_id === selectedId) ?? null;
  const isEdmcVerified = Boolean(
    activeCarrier && activeCarrier.status === 'verified' && activeCarrier.verified_via === 'edmc'
  );
  const isLegacyClaim = Boolean(
    activeCarrier && activeCarrier.status === 'verified' && activeCarrier.verified_via !== 'edmc'
  );

  useEffect(() => {
    if (!activeCarrier) {
      setDraft(EMPTY_SETTINGS);
      setMarket([]);
      setPromoCommodityId('');
      return;
    }
    setDraft({
      ...EMPTY_SETTINGS,
      ...activeCarrier.settings,
      discord_webhook_url: activeCarrier.settings.discord_webhook_url ?? '',
      discord_notify_jumps: activeCarrier.settings.discord_notify_jumps ?? true,
      discord_alerts: {
        departure: activeCarrier.settings.discord_alerts?.departure ?? true,
        cancelled: activeCarrier.settings.discord_alerts?.cancelled ?? true,
        arrival: activeCarrier.settings.discord_alerts?.arrival ?? true,
        promotions: activeCarrier.settings.discord_alerts?.promotions ?? true,
      },
      carrier_image_url: activeCarrier.settings.carrier_image_url ?? '',
    });
    setFeedback(null);
    setDiscordFeedback(null);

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
          notify_discord:
            promoNotifyDiscord && Boolean(activeCarrier.settings.discord_webhook_url),
        }),
      });
      const json = (await res.json()) as { id?: number; discord_sent?: boolean; error?: string };
      if (!res.ok) {
        setPromoFeedback({ tone: 'err', text: json.error || 'Failed to publish promotion.' });
        return;
      }
      setPromoNote('');
      setPromoFeedback({
        tone: 'ok',
        text: json.discord_sent
          ? 'Published to hauling board & posted to Discord.'
          : 'Published to live hauling board.',
      });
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
    if (!deletePassword) {
      setDeleteError('Enter your password to confirm.');
      return;
    }
    setDeletingAccount(true);
    setDeleteError(null);
    try {
      const res = await fetch('/api/auth/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password: deletePassword }),
      });
      if (res.ok) {
        onAccountDeleted();
      } else {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setDeleteError(json.error || 'Failed to delete account.');
      }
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

  async function generateEdmcToken() {
    setEdmcBusy(true);
    setEdmcError(null);
    try {
      const res = await fetch('/api/edmc/token', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const json = (await res.json().catch(() => ({}))) as {
        token?: string;
        token_preview?: string;
        error?: string;
      };
      if (!res.ok || !json.token) {
        setEdmcError(json.error || `Failed to generate Sync Token (HTTP ${res.status}).`);
        return;
      }
      setEdmcToken(json.token);
      setCopiedEdmc(false);
      setEdmcStatus({
        has_token: true,
        token_preview: json.token_preview ?? null,
        last_used_at: null,
      });
    } catch {
      setEdmcError('Could not reach server to generate Sync Token.');
    } finally {
      setEdmcBusy(false);
    }
  }

  async function revokeEdmcToken() {
    setEdmcBusy(true);
    try {
      const res = await fetch('/api/edmc/token', {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (res.ok) {
        setEdmcToken(null);
        setEdmcStatus({ has_token: false, token_preview: null, last_used_at: null });
      }
    } finally {
      setEdmcBusy(false);
    }
  }

  async function copyEdmcToken() {
    if (!edmcToken) return;
    try {
      await navigator.clipboard.writeText(edmcToken);
      setCopiedEdmc(true);
      setTimeout(() => setCopiedEdmc(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  }

  async function sendToDiscord(type: 'status' | 'jump' | 'promotion', promotionId?: number) {
    if (!activeCarrier) return;
    const key = promotionId ? `promo-${promotionId}` : type;
    setDiscordBusy(key);
    setDiscordFeedback(null);
    try {
      const res = await fetch(`/api/carriers/${activeCarrier.market_id}/discord`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          type,
          promotion_id: promotionId,
          webhook_url: draft.discord_webhook_url || undefined,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setDiscordFeedback({
          tone: 'err',
          text: json.error || 'Failed to send Discord notification.',
        });
        return;
      }
      setDiscordFeedback({
        tone: 'ok',
        text:
          type === 'jump'
            ? 'Jump alert sent to Discord.'
            : type === 'promotion'
              ? 'Promotion posted to Discord.'
              : 'Carrier status sent to Discord.',
      });
    } finally {
      setDiscordBusy(null);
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
          <div
            className="dash-seg-tabs"
            style={{ gridTemplateColumns: '1fr 1fr 1fr', minInlineSize: '330px' }}
            role="tablist"
            aria-label="Dashboard view"
          >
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
              aria-selected={dashView === 'squadron'}
              className={dashView === 'squadron' ? 'dash-seg-tab active' : 'dash-seg-tab'}
              onClick={() => {
                setDashView('squadron');
                setAddOpen(false);
              }}
            >
              <Users size={13} aria-hidden="true" />
              <span>Squadron Ops</span>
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
          <div
            className="dash-header-carrier-btns"
            style={{
              display: 'inline-flex',
              gap: '8px',
              visibility: dashView === 'carriers' ? 'visible' : 'hidden',
              pointerEvents: dashView === 'carriers' ? 'auto' : 'none',
            }}
            aria-hidden={dashView !== 'carriers'}
          >
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadDashboard(false)}
              disabled={syncing}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{syncing ? 'Syncing...' : 'Sync'}</span>
            </button>
            <button
              type="button"
              className={addOpen ? 'btn btn-sm' : 'btn btn-primary btn-sm'}
              onClick={() => setAddOpen((prev) => !prev)}
            >
              {addOpen ? <X size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
              <span>{addOpen ? 'Close' : 'Link Carrier'}</span>
            </button>
          </div>
        </div>
      </header>

      {dashView === 'squadron' ? (
        <SquadronOpsView user={user} />
      ) : dashView === 'account' ? (
        <DashboardAccountView
          user={user}
          carrierCount={carriers.length}
          recoveryKey={recoveryKey}
          recoveryBusy={recoveryBusy}
          copiedRecovery={copiedRecovery}
          edmcStatus={edmcStatus}
          edmcToken={edmcToken}
          edmcBusy={edmcBusy}
          copiedEdmc={copiedEdmc}
          confirmDelete={confirmDelete}
          deletePassword={deletePassword}
          deleteError={deleteError}
          deletingAccount={deletingAccount}
          onRegenerateRecoveryKey={() => void regenerateRecoveryKey()}
          onCopyRecoveryKey={() => void copyRecoveryKey()}
          onGenerateEdmcToken={() => void generateEdmcToken()}
          onRevokeEdmcToken={() => void revokeEdmcToken()}
          onCopyEdmcToken={() => void copyEdmcToken()}
          onLogout={onLogout}
          onSetConfirmDelete={(v) => {
            setConfirmDelete(v);
            if (!v) setDeleteError(null);
          }}
          onSetDeletePassword={setDeletePassword}
          onDeleteAccount={() => void deleteAccount()}
        />
      ) : (
        <>

      {/* Inline EDMC Plugin Link & Verify Drawer */}
      {addOpen ? (
        <section className="dash-claim-drawer" aria-label="Link Fleet Carrier via EDMC Plugin">
          <div className="dash-claim-top">
            <div>
              <strong>Link &amp; Verify your Fleet Carrier via EDMC Plugin</strong>
              <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.82rem', lineHeight: 1.5 }}>
                Carriers are linked and verified automatically through the Ornis EDMC Sync plugin so
                only the real in-game owner can manage settings, Discord webhooks, or hauling
                promotions.
              </p>
            </div>
          </div>

          <ol className="muted" style={{ margin: 0, paddingInlineStart: '18px', fontSize: '0.82rem', lineHeight: 1.6 }}>
            <li>
              Download <code>load.py</code> and place it in EDMC&apos;s{' '}
              <code>plugins/OrnisSync/</code> folder, then restart EDMC.
            </li>
            <li>
              Generate a Sync Token below and paste it into{' '}
              <strong>EDMC → Settings → OrnisSync</strong>.
            </li>
            <li>
              Open <strong>Carrier Management</strong> in-game — your carrier will appear here
              automatically as <strong>Verified Owner</strong>.
            </li>
          </ol>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <a
              href="/api/edmc/plugin"
              download="load.py"
              className="btn btn-sm"
              style={{ textDecoration: 'none' }}
            >
              <Download size={13} aria-hidden="true" />
              <span>Download load.py</span>
            </a>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={edmcBusy}
              onClick={() => void generateEdmcToken()}
            >
              <KeyRound size={13} aria-hidden="true" />
              <span>
                {edmcBusy
                  ? 'Generating...'
                  : edmcStatus?.has_token
                    ? 'Rotate Sync Token'
                    : 'Generate Sync Token'}
              </span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={syncing}
              onClick={() => {
                void loadDashboard(false);
                onRefreshSession();
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{syncing ? 'Checking...' : 'Check for Synced Carrier'}</span>
            </button>
          </div>

          {edmcError ? (
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--err)' }}>{edmcError}</p>
          ) : null}

          {edmcToken ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>Sync Token:</span>
              <code className="mono" style={{ fontSize: '0.84rem', fontWeight: 600 }}>
                {edmcToken}
              </code>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyEdmcToken()}
              >
                {copiedEdmc ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                <span>{copiedEdmc ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          ) : edmcStatus?.has_token ? (
            <p className="muted mono" style={{ margin: 0, fontSize: '0.78rem' }}>
              Active token: {edmcStatus.token_preview}
              {edmcStatus.last_used_at
                ? ` · Last synced ${formatRelativeTime(edmcStatus.last_used_at)}`
                : ' · Waiting for first EDMC sync'}
            </p>
          ) : null}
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
                  {c.status === 'verified' && c.verified_via === 'edmc' ? (
                    <BadgeCheck size={12} style={{ color: 'var(--accent)' }} aria-label="Verified" />
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Main Content */}
      {initialLoading ? (
        <div className="dash-panel" aria-label="Loading carrier dashboard">
          <div className="skeleton-stack">
            <div className="skeleton-line" style={{ blockSize: '36px', inlineSize: '38%' }} />
            <div className="skeleton-line" style={{ blockSize: '120px' }} />
          </div>
        </div>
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
                    {isEdmcVerified ? (
                      <span className="state-pill state-ok">
                        <BadgeCheck size={12} aria-hidden="true" />
                        <span>Verified Owner</span>
                      </span>
                    ) : isLegacyClaim ? (
                      <span className="state-pill state-warn">EDMC Sync Required</span>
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
                  <a
                    href={`/carrier/${encodeURIComponent(activeCarrier.callsign)}`}
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                    title="Open shareable public Fleet Carrier page"
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>Public Page</span>
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void copyCarrierApiUrl(activeCarrier.callsign)}
                  >
                    {copiedApi ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    <span>{copiedApi ? 'Copied' : 'API'}</span>
                  </button>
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
                  <span className="dash-telemetry-label">Tritium Fuel</span>
                  <span className="dash-telemetry-val mono">
                    {activeCarrier.telemetry?.fuel_level !== null &&
                    activeCarrier.telemetry?.fuel_level !== undefined
                      ? `${formatNumber(activeCarrier.telemetry.fuel_level)} / 1,000 t`
                      : '—'}
                  </span>
                </div>
                <div className="dash-telemetry-item">
                  <span className="dash-telemetry-label">Cargo Used</span>
                  <span className="dash-telemetry-val mono">
                    {activeCarrier.telemetry?.cargo_used !== null &&
                    activeCarrier.telemetry?.cargo_used !== undefined
                      ? `${formatNumber(activeCarrier.telemetry.cargo_used)} / ${formatNumber(
                          activeCarrier.telemetry.cargo_capacity ?? 25000
                        )} t`
                      : '—'}
                  </span>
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

              {/* Pending or Legacy Ownership Verification via EDMC Plugin */}
              {!isEdmcVerified ? (
                <div className="dash-verify-strip" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <div style={{ fontSize: '0.82rem', lineHeight: 1.45 }}>
                      {isLegacyClaim ? (
                        <>
                          <strong>Upgrade to EDMC Sync required:</strong> manual cargo verification
                          has been retired. Install <code>OrnisSync/load.py</code> in EDMC, paste
                          your Sync Token, and open Carrier Management in-game to unlock your
                          carrier (your saved settings are preserved).
                        </>
                      ) : (
                        <>
                          <strong>Verify ownership via EDMC Sync (no price numbers):</strong>{' '}
                          install <code>OrnisSync/load.py</code> in EDMC, paste your Sync Token, and
                          open Carrier Management in-game.
                        </>
                      )}
                    </div>
                    <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap', flexShrink: 0 }}>
                      <a
                        href="/api/edmc/plugin"
                        download="load.py"
                        className="btn btn-sm"
                        style={{ textDecoration: 'none' }}
                      >
                        <Download size={12} aria-hidden="true" />
                        <span>Download Plugin</span>
                      </a>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={edmcBusy}
                        onClick={() => void generateEdmcToken()}
                      >
                        <KeyRound size={12} aria-hidden="true" />
                        <span>{edmcStatus?.has_token ? 'New Token' : 'Get Token'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={verifyBusy}
                        onClick={() => void verifyActiveCarrier()}
                      >
                        {verifyBusy ? 'Checking...' : 'Check Sync'}
                      </button>
                    </div>
                  </div>
                  {edmcError ? (
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--err)' }}>{edmcError}</p>
          ) : null}

          {edmcToken ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span className="muted" style={{ fontSize: '0.76rem' }}>Sync Token:</span>
                      <code className="mono" style={{ fontSize: '0.8rem', fontWeight: 600 }}>
                        {edmcToken}
                      </code>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copyEdmcToken()}
                      >
                        {copiedEdmc ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                        <span>{copiedEdmc ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  ) : null}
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
                          disabled={!isEdmcVerified}
                          title={
                            !isEdmcVerified
                              ? 'Verify ownership via EDMC Sync plugin first'
                              : 'Promote this order'
                          }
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

          {/* RIGHT COLUMN: SETTINGS & PROMOTIONS (EDMC-VERIFIED OWNERS ONLY) */}
          <div className="dash-col">
            <div className="dash-panel">
              {!isEdmcVerified ? (
                <div className="dash-promo-box" style={{ gap: '8px' }}>
                  <strong style={{ fontSize: '0.88rem', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <ShieldCheck size={15} aria-hidden="true" style={{ color: 'var(--accent)' }} />
                    <span>{isLegacyClaim ? 'EDMC Plugin Migration Required' : 'Verification Required'}</span>
                  </strong>
                  <p className="muted" style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.5 }}>
                    {isLegacyClaim
                      ? `Manual cargo verification has been retired. Sync ${activeCarrier.callsign} once with the Ornis EDMC Sync plugin to unlock Settings, Discord webhooks, and Promotions — your existing settings are safely preserved.`
                      : `Settings, Discord webhooks, and hauling promotions are locked until ${activeCarrier.callsign} is verified via the Ornis EDMC Sync plugin.`}
                  </p>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <a
                      href="/api/edmc/plugin"
                      download="load.py"
                      className="btn btn-sm"
                      style={{ textDecoration: 'none' }}
                    >
                      <Download size={12} aria-hidden="true" />
                      <span>Download Plugin</span>
                    </a>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={verifyBusy}
                      onClick={() => void verifyActiveCarrier()}
                    >
                      {verifyBusy ? 'Checking...' : 'Check Sync'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
              <div className="dash-seg-tabs" style={{ gridTemplateColumns: '1fr 1fr 1fr' }} role="tablist" aria-label="Carrier management">
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'overrides'}
                  className={rightTab === 'overrides' ? 'dash-seg-tab active' : 'dash-seg-tab'}
                  onClick={() => setRightTab('overrides')}
                >
                  <SlidersHorizontal size={13} aria-hidden="true" />
                  <span>Settings</span>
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
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'tools'}
                  className={rightTab === 'tools' ? 'dash-seg-tab active' : 'dash-seg-tab'}
                  onClick={() => setRightTab('tools')}
                >
                  <Fuel size={13} aria-hidden="true" />
                  <span>Upkeep &amp; Tritium</span>
                </button>
              </div>

              {/* SUB-TAB 1: OPTIONAL OVERRIDES */}
              {rightTab === 'overrides' ? (
                <CarrierOverridesPanel
                  carrier={activeCarrier}
                  draft={draft}
                  setDraft={setDraft}
                  saving={saving}
                  feedback={feedback}
                  discordBusy={discordBusy}
                  discordFeedback={discordFeedback}
                  onSave={(e) => void saveSettings(e)}
                  onRelease={(id) => void releaseCarrier(id)}
                  onSendDiscord={(type) => void sendToDiscord(type)}
                />
              ) : null}

              {/* SUB-TAB 2: PROMOTIONS */}
              {rightTab === 'promotions' ? (
                <CarrierPromotionsPanel
                  carrier={activeCarrier}
                  market={market}
                  promotions={promotions}
                  promoCommodityId={promoCommodityId}
                  promoOrderType={promoOrderType}
                  promoHours={promoHours}
                  promoNote={promoNote}
                  promoNotifyDiscord={promoNotifyDiscord}
                  promoSubmitting={promoSubmitting}
                  promoFeedback={promoFeedback}
                  discordBusy={discordBusy}
                  onSetCommodityId={setPromoCommodityId}
                  onSetOrderType={setPromoOrderType}
                  onSetHours={setPromoHours}
                  onSetNote={setPromoNote}
                  onSetNotifyDiscord={setPromoNotifyDiscord}
                  onPublish={(e) => void publishPromotion(e)}
                  onDelete={(id) => void deletePromotion(id)}
                  onSendPromotionDiscord={(id) => void sendToDiscord('promotion', id)}
                />
              ) : null}

              {/* SUB-TAB 3: UPKEEP & TRITIUM PLANNER */}
              {rightTab === 'tools' ? (
                (() => {
                  const activeSvcs =
                    activeCarrier.eddn_services.length > 0
                      ? activeCarrier.eddn_services
                      : activeCarrier.settings.services;
                  const weeklyUpkeep =
                    5_000_000 +
                    activeSvcs.reduce((sum, s) => sum + (SERVICE_WEEKLY_UPKEEP[s] ?? 0), 0);
                  const cargoUsed = activeCarrier.telemetry?.cargo_used ?? 0;
                  const tritPer500 = Math.ceil(5 + (500 * (cargoUsed + 25000)) / 200000);
                  const dist = Math.max(0, Number(tripLy) || 0);
                  const jumps = dist > 0 ? Math.ceil(dist / 500) : 0;
                  const tripTrit = Math.ceil(5 + (dist * (cargoUsed + 25000)) / 200000);
                  const depotFuel = activeCarrier.telemetry?.fuel_level ?? 0;
                  const deficit = Math.max(0, tripTrit - depotFuel);

                  async function findNearestTritium() {
                    if (!activeCarrier) return;
                    setTritiumLoading(true);
                    try {
                      const nearSys = activeCarrier.system_name || 'Sol';
                      const res = await fetch(
                        `/api/markets/best?commodity=tritium&mode=buy&near=${encodeURIComponent(nearSys)}&radius=120&minPad=L&minQty=100&limit=5`
                      );
                      if (res.ok) {
                        const json = (await res.json()) as { data?: MarketBestEntry[] };
                        setTritiumStations(json.data ?? []);
                      }
                    } finally {
                      setTritiumLoading(false);
                    }
                  }

                  return (
                    <div className="dash-form">
                      <div className="dash-promo-box" style={{ gap: '8px' }}>
                        <strong style={{ fontSize: '0.88rem' }}>Weekly Upkeep Estimate</strong>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.84rem' }}>
                          <span className="muted">Core Hull + {activeSvcs.length} services</span>
                          <strong className="mono">{formatNumber(weeklyUpkeep)} Cr / wk</strong>
                        </div>
                        <span className="muted" style={{ fontSize: '0.76rem' }}>
                          Tritium per 500 Ly jump at {formatNumber(cargoUsed)} t cargo:{' '}
                          <strong className="mono">{tritPer500} t</strong>
                        </span>
                      </div>

                      <div className="dash-promo-box" style={{ gap: '10px' }}>
                        <strong style={{ fontSize: '0.88rem' }}>Tritium Jump &amp; Refuel Planner</strong>
                        <div className="dash-field-row" style={{ alignItems: 'flex-end' }}>
                          <label className="dash-field">
                            <span>Planned Trip Distance (Ly)</span>
                            <input
                              type="number"
                              min={0}
                              max={65000}
                              className="api-param-input mono"
                              value={tripLy}
                              onChange={(e) => setTripLy(e.target.value)}
                            />
                          </label>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={tritiumLoading}
                            onClick={() => void findNearestTritium()}
                          >
                            {tritiumLoading ? 'Searching...' : 'Find Nearest Tritium'}
                          </button>
                        </div>
                        <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: '0.82rem' }}>
                          <span>
                            <span className="muted">Jumps:</span>{' '}
                            <strong className="mono">{jumps}</strong>
                          </span>
                          <span>
                            <span className="muted">Est. Tritium:</span>{' '}
                            <strong className="mono">{formatNumber(tripTrit)} t</strong>
                          </span>
                          <span>
                            <span className="muted">Depot Deficit:</span>{' '}
                            <strong
                              className="mono"
                              style={{ color: deficit > 0 ? 'var(--accent)' : 'var(--ok)' }}
                            >
                              {deficit > 0 ? `${formatNumber(deficit)} t needed` : 'Covered'}
                            </strong>
                          </span>
                        </div>

                        {tritiumStations.length > 0 ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', paddingBlockStart: '4px' }}>
                            <span className="muted" style={{ fontSize: '0.75rem' }}>
                              Nearest Large-Pad Tritium Sellers:
                            </span>
                            {tritiumStations.map((st) => (
                              <div
                                key={st.market_id}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  fontSize: '0.78rem',
                                  gap: '8px',
                                }}
                              >
                                <span>
                                  <strong>{st.station_name}</strong> ({st.system_name})
                                </span>
                                <span className="mono">
                                  {formatNumber(st.buy_price)} Cr · {formatNumber(st.stock)}t ·{' '}
                                  {st.distance_ly?.toFixed(1)} Ly
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })()
              ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
