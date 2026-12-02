import type { FormEvent } from 'react';
import { Send, Trash2 } from 'lucide-react';
import type { CarrierPromotion, DashboardCarrier, StationMarketItem } from '../../types';
import { formatNumber, formatRelativeTime, formatUtcTime } from '../../lib/format';

interface CarrierPromotionsPanelProps {
  carrier: DashboardCarrier;
  market: StationMarketItem[];
  promotions: CarrierPromotion[];
  promoCommodityId: string;
  promoOrderType: 'loading' | 'unloading';
  promoHours: string;
  promoNote: string;
  promoNotifyDiscord: boolean;
  promoSubmitting: boolean;
  promoFeedback: { tone: 'ok' | 'err'; text: string } | null;
  discordBusy: string | null;
  onSetCommodityId: (v: string) => void;
  onSetOrderType: (v: 'loading' | 'unloading') => void;
  onSetHours: (v: string) => void;
  onSetNote: (v: string) => void;
  onSetNotifyDiscord: (v: boolean) => void;
  onPublish: (e: FormEvent) => void;
  onDelete: (id: number) => void;
  onSendPromotionDiscord: (id: number) => void;
}

export function CarrierPromotionsPanel({
  carrier,
  market,
  promotions,
  promoCommodityId,
  promoOrderType,
  promoHours,
  promoNote,
  promoNotifyDiscord,
  promoSubmitting,
  promoFeedback,
  discordBusy,
  onSetCommodityId,
  onSetOrderType,
  onSetHours,
  onSetNote,
  onSetNotifyDiscord,
  onPublish,
  onDelete,
  onSendPromotionDiscord,
}: CarrierPromotionsPanelProps) {
  return (
    <div className="dash-form">
      <form className="dash-promo-box" onSubmit={onPublish}>
        <strong style={{ fontSize: '0.84rem' }}>Promote {carrier.callsign} Order</strong>
        <div className="dash-field-row">
          <label className="dash-field">
            <span>EDDN Commodity</span>
            <select
              className="api-param-input"
              value={promoCommodityId}
              onChange={(e) => onSetCommodityId(e.target.value)}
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
              onChange={(e) => onSetHours(e.target.value)}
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
              promoOrderType === 'loading' ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'
            }
            onClick={() => onSetOrderType('loading')}
          >
            Loading (Carrier buying)
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={promoOrderType === 'unloading'}
            className={
              promoOrderType === 'unloading' ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'
            }
            onClick={() => onSetOrderType('unloading')}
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
          onChange={(e) => onSetNote(e.target.value)}
        />

        {carrier.settings.discord_webhook_url ? (
          <label className="dash-toggle">
            <input
              type="checkbox"
              checked={promoNotifyDiscord}
              onChange={(e) => onSetNotifyDiscord(e.target.checked)}
            />
            <span>Also post order to Discord webhook</span>
          </label>
        ) : null}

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
                    <span className={isLoadingOrder ? 'state-pill state-ok' : 'state-pill state-warn'}>
                      {isLoadingOrder ? 'Loading' : 'Unloading'}
                    </span>
                    <strong>{p.commodity_name}</strong>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    {carrier.settings.discord_webhook_url && p.market_id === carrier.market_id ? (
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ inlineSize: '24px', blockSize: '24px' }}
                        title="Send to Discord"
                        aria-label="Send promotion to Discord"
                        disabled={discordBusy === `promo-${p.id}`}
                        onClick={() => onSendPromotionDiscord(p.id)}
                      >
                        <Send size={12} aria-hidden="true" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ inlineSize: '24px', blockSize: '24px' }}
                      title="Remove promotion"
                      aria-label="Remove promotion"
                      onClick={() => onDelete(p.id)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="mono" style={{ fontSize: '0.8rem', color: 'var(--text-2)' }}>
                  {p.carrier_name} · {price > 0 ? `${formatNumber(price)} Cr/t` : 'Live EDDN'}
                  {qty > 0 ? ` · ${formatNumber(qty)}t` : ''}
                </div>
                {p.note ? (
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-2)' }}>{p.note}</div>
                ) : null}
                <div
                  className="muted mono"
                  style={{ fontSize: '0.72rem' }}
                  title={formatUtcTime(p.expires_at)}
                >
                  Expires {formatRelativeTime(p.expires_at)}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
