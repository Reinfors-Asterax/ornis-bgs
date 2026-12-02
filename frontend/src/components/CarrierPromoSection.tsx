import { useEffect, useState } from 'react';
import {
  BadgeCheck,
  Megaphone,
  Package,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AuthUser,
  CarrierClaim,
  CarrierPromotion,
  CarrierSearchItem,
  StationMarketItem,
} from '../types';
import { formatNumber, formatRelativeTime, formatUtcTime } from '../lib/format';

interface CarrierPromoSectionProps {
  user: AuthUser | null;
  claims: CarrierClaim[];
  onRequireAuth: (mode?: 'login' | 'signup') => void;
  onRefreshClaims: () => void;
  onInspectSystem: (address: string) => void;
}

export function CarrierPromoSection({
  user,
  claims,
  onRequireAuth,
  onRefreshClaims,
  onInspectSystem,
}: CarrierPromoSectionProps) {
  const [promotions, setPromotions] = useState<CarrierPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [composerOpen, setComposerOpen] = useState(false);

  // Composer state
  const [carrierQuery, setCarrierQuery] = useState('');
  const [carrierResults, setCarrierResults] = useState<CarrierSearchItem[]>([]);
  const [selectedCarrier, setSelectedCarrier] = useState<CarrierSearchItem | null>(null);
  const [carrierMarket, setCarrierMarket] = useState<StationMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [selectedCommodityId, setSelectedCommodityId] = useState<string>('');
  const [orderType, setOrderType] = useState<'loading' | 'unloading'>('loading');
  const [note, setNote] = useState('');
  const [hours, setHours] = useState('24');
  const [submitting, setSubmitting] = useState(false);
  const [claimBusy, setClaimBusy] = useState(false);
  const [activeClaim, setActiveClaim] = useState<CarrierClaim | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'err' | 'ok'; text: string } | null>(null);

  async function loadPromotions() {
    try {
      const res = await fetch('/api/promotions');
      if (res.ok) {
        const json = (await res.json()) as { data: CarrierPromotion[] };
        setPromotions(json.data);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadPromotions();
  }, []);

  useEffect(() => {
    if (!composerOpen) return;
    const id = window.setTimeout(() => {
      fetch(`/api/carriers/search?q=${encodeURIComponent(carrierQuery.trim())}&limit=12`)
        .then((res) =>
          res.ok ? (res.json() as Promise<{ data: CarrierSearchItem[] }>) : { data: [] }
        )
        .then((json) => setCarrierResults(json.data))
        .catch(() => {});
    }, 220);
    return () => window.clearTimeout(id);
  }, [composerOpen, carrierQuery]);

  async function selectCarrier(carrier: CarrierSearchItem) {
    setSelectedCarrier(carrier);
    setSelectedCommodityId('');
    setFeedback(null);
    const existingClaim = claims.find((c) => c.market_id === carrier.market_id) ?? null;
    setActiveClaim(existingClaim);

    setMarketLoading(true);
    try {
      const res = await fetch(`/api/stations/${carrier.market_id}/market`);
      if (res.ok) {
        const json = (await res.json()) as { commodities: StationMarketItem[] };
        setCarrierMarket(json.commodities);
        if (json.commodities.length > 0) {
          setSelectedCommodityId(String(json.commodities[0].commodity_id));
        }
      } else {
        setCarrierMarket([]);
      }
    } finally {
      setMarketLoading(false);
    }
  }

  async function startOwnershipChallenge() {
    if (!selectedCarrier) return;
    setClaimBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/carriers/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ market_id: selectedCarrier.market_id }),
      });
      const json = (await res.json()) as { claim?: CarrierClaim; error?: string };
      if (!res.ok || !json.claim) {
        setFeedback({ tone: 'err', text: json.error || 'Could not start verification.' });
        return;
      }
      setActiveClaim(json.claim);
      onRefreshClaims();
    } finally {
      setClaimBusy(false);
    }
  }

  async function checkOwnershipChallenge() {
    if (!selectedCarrier) return;
    setClaimBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/carriers/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ market_id: selectedCarrier.market_id }),
      });
      const json = (await res.json()) as { verified?: boolean; error?: string };
      if (!res.ok || !json.verified) {
        setFeedback({ tone: 'err', text: json.error || 'Verification not detected yet.' });
        return;
      }
      setActiveClaim((prev) => (prev ? { ...prev, status: 'verified' } : prev));
      setFeedback({ tone: 'ok', text: `Ownership verified for ${selectedCarrier.name}!` });
      onRefreshClaims();
      void loadPromotions();
    } finally {
      setClaimBusy(false);
    }
  }

  async function publishPromotion(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedCarrier || !selectedCommodityId) {
      setFeedback({ tone: 'err', text: 'Select a Fleet Carrier and a live EDDN commodity.' });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/promotions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          market_id: selectedCarrier.market_id,
          commodity_id: Number(selectedCommodityId),
          order_type: orderType,
          note,
          hours: Number(hours) || 24,
        }),
      });
      const json = (await res.json()) as { id?: number; error?: string };
      if (!res.ok) {
        setFeedback({ tone: 'err', text: json.error || 'Failed to publish promotion.' });
        return;
      }
      setNote('');
      setComposerOpen(false);
      setSelectedCarrier(null);
      await loadPromotions();
    } finally {
      setSubmitting(false);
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

  return (
    <section className="promo-section" aria-label="Promoted Fleet Carrier Orders">
      <div className="promo-section-head">
        <div>
          <h2 className="promo-section-title">
            <Megaphone size={17} strokeWidth={1.75} style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span>Promoted Fleet Carrier Orders</span>
          </h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.84rem' }}>
            Live commodity loading &amp; unloading orders pulled directly from EDDN carrier markets.
          </p>
        </div>

        {user ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setComposerOpen((prev) => !prev)}
          >
            {composerOpen ? (
              <>
                <X size={14} aria-hidden="true" />
                <span>Close</span>
              </>
            ) : (
              <>
                <Plus size={14} aria-hidden="true" />
                <span>Promote my carrier</span>
              </>
            )}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onRequireAuth('signup')}
          >
            <ShieldCheck size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Sign in to promote carrier</span>
          </button>
        )}
      </div>

      {user && composerOpen ? (
        <form className="promo-composer" onSubmit={(e) => void publishPromotion(e)}>
          <div className="promo-composer-step">
            <label className="trade-field">
              <span>1. Find your Fleet Carrier (from EDDN)</span>
              <div className="input-wrap">
                <Search size={15} className="input-icon" aria-hidden="true" />
                <input
                  type="search"
                  className="field"
                  placeholder="Search callsign (e.g. K4V-91B) or system..."
                  value={carrierQuery}
                  onChange={(e) => setCarrierQuery(e.target.value)}
                />
              </div>
            </label>

            {carrierResults.length > 0 && !selectedCarrier ? (
              <div className="promo-carrier-picks">
                {carrierResults.map((c) => (
                  <button
                    key={c.market_id}
                    type="button"
                    className="result-card"
                    onClick={() => void selectCarrier(c)}
                  >
                    <div className="list-item-top">
                      <span>{c.name}</span>
                      <span className="mono muted" style={{ fontSize: '0.74rem' }}>
                        {c.market_items} items
                      </span>
                    </div>
                    <div className="list-item-sub">
                      <span>{c.system_name}</span>
                      <span>{c.claim_status === 'verified' ? 'Verified' : 'EDDN'}</span>
                    </div>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {selectedCarrier ? (
            <>
              <div className="promo-selected-bar">
                <div>
                  <strong>{selectedCarrier.name}</strong>{' '}
                  <span className="muted">in {selectedCarrier.system_name}</span>
                  {activeClaim?.status === 'verified' ? (
                    <span className="state-pill state-ok" style={{ marginInlineStart: '8px' }}>
                      <BadgeCheck size={12} aria-hidden="true" />
                      <span>Verified Owner</span>
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: '0.8rem' }}
                  onClick={() => {
                    setSelectedCarrier(null);
                    setCarrierMarket([]);
                    setActiveClaim(null);
                  }}
                >
                  Change carrier
                </button>
              </div>

              {/* Automatic Ownership Verification via Ornis EDMC Plugin */}
              {activeClaim?.status !== 'verified' ? (
                <div className="promo-verify-box">
                  <div style={{ fontSize: '0.82rem' }}>
                    <strong>Verify ownership (optional, earns Verified badge):</strong>
                    {activeClaim ? (
                      <p className="muted" style={{ margin: '4px 0 0' }}>
                        Carrier linked. To verify <strong>{selectedCarrier.name}</strong> automatically
                        without entering any price numbers, download the{' '}
                        <a href="/api/edmc/plugin" download="load.py">
                          Ornis EDMC Sync plugin
                        </a>{' '}
                        and paste your Sync Token from the <strong>Dashboard</strong>, then open
                        Carrier Management in-game.
                      </p>
                    ) : (
                      <p className="muted" style={{ margin: '4px 0 0' }}>
                        Link {selectedCarrier.name} to your account, then verify automatically via
                        the Ornis EDMC Sync plugin so no one else can claim it.
                      </p>
                    )}
                  </div>
                  <div style={{ display: 'inline-flex', gap: '8px', flexShrink: 0 }}>
                    {!activeClaim ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={claimBusy}
                        onClick={() => void startOwnershipChallenge()}
                      >
                        Link carrier
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={claimBusy}
                        onClick={() => void checkOwnershipChallenge()}
                      >
                        {claimBusy ? 'Checking...' : 'Check Sync'}
                      </button>
                    )}
                  </div>
                </div>
              ) : null}

              <div className="trade-form-grid">
                <label className="trade-field">
                  <span>2. Live EDDN Commodity</span>
                  {marketLoading ? (
                    <span className="muted">Loading carrier market...</span>
                  ) : (
                    <select
                      className="api-param-input"
                      value={selectedCommodityId}
                      onChange={(e) => setSelectedCommodityId(e.target.value)}
                      required
                    >
                      {carrierMarket.length === 0 ? (
                        <option value="">No active EDDN commodities</option>
                      ) : (
                        carrierMarket.map((m) => (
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
                  )}
                </label>

                <label className="trade-field">
                  <span>Order type</span>
                  <select
                    className="api-param-input"
                    value={orderType}
                    onChange={(e) => setOrderType(e.target.value as 'loading' | 'unloading')}
                  >
                    <option value="loading">Loading (Carrier buying)</option>
                    <option value="unloading">Unloading (Carrier selling)</option>
                  </select>
                </label>

                <label className="trade-field">
                  <span>Duration</span>
                  <select
                    className="api-param-input"
                    value={hours}
                    onChange={(e) => setHours(e.target.value)}
                  >
                    <option value="12">12 hours</option>
                    <option value="24">24 hours</option>
                    <option value="48">48 hours</option>
                    <option value="72">72 hours</option>
                  </select>
                </label>

                <label className="trade-field" style={{ gridColumn: '1 / -1' }}>
                  <span>Note for haulers (optional)</span>
                  <input
                    type="text"
                    className="api-param-input"
                    maxLength={240}
                    placeholder="e.g. Parked 4 Ls from station — 15k/t profit, large pads open to all!"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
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

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={submitting || carrierMarket.length === 0}
                >
                  {submitting ? 'Publishing...' : 'Publish Promotion'}
                </button>
              </div>
            </>
          ) : null}
        </form>
      ) : null}

      {loading ? (
        <p className="muted" style={{ fontSize: '0.84rem', margin: '8px 0 0' }}>
          Loading promoted carrier orders...
        </p>
      ) : promotions.length === 0 ? (
        <div className="promo-empty">
          <Package size={20} strokeWidth={1.5} className="muted" aria-hidden="true" />
          <span className="muted" style={{ fontSize: '0.86rem' }}>
            No Fleet Carrier promotions active yet. Sign in to advertise your live EDDN buy/sell
            orders here.
          </span>
        </div>
      ) : (
        <div className="promo-grid">
          {promotions.map((p) => {
            const isLoadingOrder = p.order_type === 'loading';
            const price = isLoadingOrder ? p.sell_price : p.buy_price;
            const qty = isLoadingOrder ? p.demand : p.stock;
            return (
              <div key={p.id} className="promo-card">
                <div className="promo-card-top">
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span
                      className={
                        isLoadingOrder ? 'state-pill state-ok' : 'state-pill state-warn'
                      }
                    >
                      {isLoadingOrder ? 'Loading' : 'Unloading'}
                    </span>
                    <strong>{p.commodity_name}</strong>
                  </div>
                  {user && user.id === p.user_id ? (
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
                  ) : null}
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
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <strong>{p.carrier_name}</strong>
                    {p.owner_verified ? (
                      <span
                        className="state-pill state-ok"
                        title="Verified Fleet Carrier Owner via EDDN"
                      >
                        <BadgeCheck size={11} aria-hidden="true" />
                        <span>Verified</span>
                      </span>
                    ) : null}
                  </span>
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
                  <span>by {p.username}</span>
                  <span className="mono" title={formatUtcTime(p.market_updated_at ?? p.created_at)}>
                    {formatRelativeTime(p.market_updated_at ?? p.created_at)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
