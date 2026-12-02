import { useEffect, useState } from 'react';
import {
  BadgeCheck,
  Download,
  MapPin,
  Megaphone,
  Package,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AuthUser,
  CarrierClaim,
  CarrierPromotion,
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
  onInspectSystem,
}: CarrierPromoSectionProps) {
  const [promotions, setPromotions] = useState<CarrierPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [composerOpen, setComposerOpen] = useState(false);

  const verifiedClaims = claims.filter(
    (c) => c.status === 'verified' && c.verified_via === 'edmc'
  );

  // Composer state
  const [selectedCarrier, setSelectedCarrier] = useState<CarrierClaim | null>(null);
  const [carrierMarket, setCarrierMarket] = useState<StationMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [selectedCommodityId, setSelectedCommodityId] = useState<string>('');
  const [orderType, setOrderType] = useState<'loading' | 'unloading'>('loading');
  const [note, setNote] = useState('');
  const [hours, setHours] = useState('24');
  const [submitting, setSubmitting] = useState(false);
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
    if (!selectedCarrier && verifiedClaims.length > 0) {
      void selectCarrier(verifiedClaims[0]);
    }
  }, [composerOpen, verifiedClaims.length]);

  async function selectCarrier(carrier: CarrierClaim) {
    setSelectedCarrier(carrier);
    setSelectedCommodityId('');
    setFeedback(null);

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
        verifiedClaims.length === 0 ? (
          <div className="promo-composer">
            <div className="promo-verify-box">
              <div style={{ fontSize: '0.84rem', lineHeight: 1.5 }}>
                <strong>Verify your Fleet Carrier first:</strong>
                <p className="muted" style={{ margin: '4px 0 0' }}>
                  Only verified Fleet Carrier owners can publish hauling orders. Download the Ornis
                  EDMC Sync plugin, paste your Sync Token from the <strong>Dashboard</strong>, and
                  open Carrier Management in-game to link and verify automatically.
                </p>
              </div>
              <a
                href="/api/edmc/plugin"
                download="load.py"
                className="btn btn-primary btn-sm"
                style={{ textDecoration: 'none', flexShrink: 0 }}
              >
                <Download size={13} aria-hidden="true" />
                <span>Download load.py</span>
              </a>
            </div>
          </div>
        ) : (
        <form className="promo-composer" onSubmit={(e) => void publishPromotion(e)}>
          <div className="promo-composer-step">
            <label className="trade-field">
              <span>1. Select your Verified Fleet Carrier</span>
              <select
                className="api-param-input"
                value={selectedCarrier?.market_id ?? ''}
                onChange={(e) => {
                  const found = verifiedClaims.find((c) => c.market_id === e.target.value);
                  if (found) void selectCarrier(found);
                }}
              >
                {verifiedClaims.map((c) => (
                  <option key={c.market_id} value={c.market_id}>
                    {c.callsign}
                    {c.system_name ? ` — ${c.system_name}` : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {selectedCarrier ? (
            <>
              <div className="promo-selected-bar">
                <div>
                  <strong className="mono">{selectedCarrier.callsign}</strong>{' '}
                  {selectedCarrier.system_name ? (
                    <span className="muted">in {selectedCarrier.system_name}</span>
                  ) : null}
                  <span className="state-pill state-ok" style={{ marginInlineStart: '8px' }}>
                    <BadgeCheck size={12} aria-hidden="true" />
                    <span>Verified Owner</span>
                  </span>
                </div>
              </div>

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
        )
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
            const primaryPrice = isLoadingOrder ? p.sell_price : p.buy_price;
            const fallbackPrice = isLoadingOrder ? p.buy_price : p.sell_price;
            const price = primaryPrice > 0 ? primaryPrice : fallbackPrice;
            const primaryQty = isLoadingOrder ? p.demand : p.stock;
            const fallbackQty = isLoadingOrder ? p.stock : p.demand;
            const qty = primaryQty > 0 ? primaryQty : fallbackQty;

            return (
              <article key={p.id} className="promo-card">
                <div className="promo-card-top">
                  <strong className="promo-card-commodity">{p.commodity_name}</strong>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                    <span
                      className={
                        isLoadingOrder ? 'state-pill state-ok' : 'state-pill state-warn'
                      }
                    >
                      {isLoadingOrder ? 'Loading' : 'Unloading'}
                    </span>
                    {user && user.id === p.user_id ? (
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
                    ) : null}
                  </div>
                </div>

                {price > 0 || qty > 0 ? (
                  <div className="promo-card-metrics">
                    {price > 0 ? (
                      <span className="promo-card-rate mono">
                        {formatNumber(price)} <span className="muted" style={{ fontSize: '0.78rem', fontWeight: 400 }}>Cr/t</span>
                      </span>
                    ) : null}
                    {qty > 0 ? (
                      <span className="promo-card-qty muted">
                        <span className="mono">{formatNumber(qty)}t</span>{' '}
                        {isLoadingOrder ? 'needed' : 'available'}
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <p className="promo-card-stale muted">
                    Market order awaiting next EDDN tick
                  </p>
                )}

                <div className="promo-card-carrier">
                  <div className="promo-card-carrier-row">
                    <span className="mono promo-card-callsign">{p.carrier_name}</span>
                    {p.owner_verified ? (
                      <BadgeCheck
                        size={14}
                        style={{ color: 'var(--accent)', flexShrink: 0 }}
                        aria-label="Verified Fleet Carrier Owner"
                      />
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="link-btn promo-card-system"
                    onClick={() => onInspectSystem(p.system_address)}
                  >
                    <MapPin size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
                    <span>{p.system_name}</span>
                  </button>
                </div>

                {p.note ? <p className="promo-card-note">{p.note}</p> : null}

                <div className="promo-card-foot muted">
                  <span>CMDR {p.username}</span>
                  <span title={formatUtcTime(p.market_updated_at ?? p.created_at)}>
                    {formatRelativeTime(p.market_updated_at ?? p.created_at)}
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
