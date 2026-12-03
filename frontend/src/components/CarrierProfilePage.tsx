import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BadgeCheck,
  Check,
  Copy,
  ExternalLink,
  Fuel,
  MapPin,
  Megaphone,
  Navigation,
  Package,
  Radio,
} from 'lucide-react';
import type { CarrierPublicDetail } from '../types';
import { formatNumber, formatRelativeTime, formatUtcTime } from '../lib/format';

const DOCKING_LABELS: Record<string, string> = {
  all: 'All Commanders',
  squadronfriends: 'Squadron & Friends',
  squadron: 'Squadron Only',
  friends: 'Friends Only',
  none: 'Closed',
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

interface CarrierProfilePageProps {
  carrierId: string;
  onInspectSystem: (address: string) => void;
  onBack: () => void;
}

export function CarrierProfilePage({
  carrierId,
  onInspectSystem,
  onBack,
}: CarrierProfilePageProps) {
  const [detail, setDetail] = useState<CarrierPublicDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    fetch(`/api/carriers/${encodeURIComponent(carrierId)}`)
      .then(async (res) => {
        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(j.error || 'Fleet Carrier not found');
        }
        return res.json() as Promise<CarrierPublicDetail>;
      })
      .then((json) => {
        if (active) setDetail(json);
      })
      .catch((err) => {
        if (active) setError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [carrierId]);

  async function copyShareUrl() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  }

  if (loading) {
    return (
      <div className="dash-shell">
        <div className="dash-panel">
          <div className="skeleton-stack">
            <div className="skeleton-line" style={{ blockSize: '42px', inlineSize: '40%' }} />
            <div className="skeleton-line" style={{ blockSize: '140px' }} />
          </div>
        </div>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="dash-shell">
        <div className="dash-empty">
          <Package size={24} className="muted" aria-hidden="true" />
          <h1 style={{ margin: '10px 0 4px', fontSize: '1.15rem' }}>
            {error || 'Fleet Carrier not found'}
          </h1>
          <button type="button" className="btn btn-sm" onClick={onBack}>
            <ArrowLeft size={13} aria-hidden="true" />
            <span>Back to Ornis</span>
          </button>
        </div>
      </div>
    );
  }

  const { carrier, settings, market, promotions } = detail;
  const services =
    settings?.services && settings.services.length > 0 ? settings.services : carrier.services;
  const tel = carrier.telemetry;

  return (
    <div className="dash-shell">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-sm" onClick={onBack}>
          <ArrowLeft size={13} aria-hidden="true" />
          <span>Back</span>
        </button>
        <div style={{ display: 'inline-flex', gap: '6px' }}>
          <button type="button" className="btn btn-sm" onClick={() => void copyShareUrl()}>
            {copiedLink ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copiedLink ? 'Copied link' : 'Share'}</span>
          </button>
          <a
            href={`/api/carriers/${encodeURIComponent(carrier.name)}`}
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

      <section className="dash-hero-card" aria-label="Fleet Carrier public overview">
        {settings?.carrier_image_url && /^https:\/\//i.test(settings.carrier_image_url) ? (
          <img
            src={settings.carrier_image_url}
            alt={settings.display_name || carrier.name}
            style={{
              inlineSize: '100%',
              maxBlockSize: '210px',
              objectFit: 'cover',
              borderRadius: '10px',
              border: '1px solid var(--border)',
              marginBlockEnd: '6px',
            }}
          />
        ) : null}

        <div className="dash-hero-badges">
          <span className="dash-eddn-badge">
            <Radio size={11} aria-hidden="true" />
            <span>Live Telemetry</span>
          </span>
          {carrier.verified ? (
            <span className="state-pill state-ok">
              <BadgeCheck size={12} aria-hidden="true" />
              <span>Verified Owner</span>
            </span>
          ) : null}
          {settings?.squadron_tag ? (
            <span className="sub-state-tag mono">[{settings.squadron_tag}]</span>
          ) : null}
        </div>

        <div className="dash-hero-identity">
          <h1 className="dash-hero-callsign mono">{carrier.name}</h1>
          {settings?.display_name ? (
            <span className="dash-hero-name">{settings.display_name}</span>
          ) : null}
        </div>

        {settings?.public_note ? (
          <p style={{ margin: 0, fontSize: '0.88rem', color: 'var(--text-2)', lineHeight: 1.5 }}>
            {settings.public_note}
          </p>
        ) : null}

        {settings?.jump_destination ? (
          <div className="dash-verify-strip" style={{ borderColor: 'var(--accent)' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem' }}>
              <Navigation size={14} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>
                Scheduled Jump to <strong>{settings.jump_destination}</strong>
                {settings.jump_eta ? ` · Departure ${formatRelativeTime(settings.jump_eta)}` : ''}
              </span>
            </div>
          </div>
        ) : null}

        <div className="dash-telemetry-row">
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Current System</span>
            <span className="dash-telemetry-val">
              <MapPin size={13} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <button
                type="button"
                className="link-btn"
                style={{ fontWeight: 600 }}
                onClick={() => onInspectSystem(carrier.system_address)}
              >
                {carrier.system_name}
              </button>
            </span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Docking Policy</span>
            <span className="dash-telemetry-val">
              {settings ? DOCKING_LABELS[settings.docking_access] || settings.docking_access : 'Public'}
            </span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Tariff</span>
            <span className="dash-telemetry-val mono">
              {settings ? `${settings.tariff_pct}%` : '—'}
            </span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Tritium Fuel</span>
            <span className="dash-telemetry-val mono">
              <Fuel size={13} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>
                {tel && tel.fuel_level !== null ? `${formatNumber(tel.fuel_level)} / 1,000 t` : '—'}
              </span>
            </span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Last Updated</span>
            <span className="dash-telemetry-val mono" title={formatUtcTime(carrier.updated_at)}>
              {formatRelativeTime(carrier.updated_at)}
            </span>
          </div>
        </div>

        {services.length > 0 ? (
          <div className="dash-services-block">
            <span className="dash-telemetry-label">Active Services</span>
            <div className="dash-service-tags">
              {services.map((svc) => (
                <span key={svc} className="dash-service-tag">
                  {SERVICE_LABELS[svc] || svc}
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {promotions.length > 0 ? (
        <section className="dash-panel" aria-label="Active hauling promotions">
          <div className="dash-panel-head">
            <h2 className="dash-panel-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <Megaphone size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>Active Hauling Orders</span>
            </h2>
          </div>
          <div className="dash-promo-list">
            {promotions.map((p) => (
              <div key={p.id} className="dash-promo-item">
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <span className={p.order_type === 'loading' ? 'state-pill state-ok' : 'state-pill state-warn'}>
                      {p.order_type === 'loading' ? 'Loading' : 'Unloading'}
                    </span>
                    <strong>{p.commodity_name}</strong>
                  </div>
                  <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                    Expires {formatRelativeTime(p.expires_at)}
                  </span>
                </div>
                {p.note ? <div style={{ fontSize: '0.82rem', color: 'var(--text-2)' }}>{p.note}</div> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {detail.jump_history && detail.jump_history.length > 0 ? (
        <section className="dash-panel" aria-label="Carrier jump log">
          <div className="dash-panel-head">
            <h2 className="dash-panel-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <Navigation size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>Jump History</span>
            </h2>
            <span className="mono muted" style={{ fontSize: '0.78rem' }}>
              Last {detail.jump_history.length} systems
            </span>
          </div>
          <div className="dash-market-list">
            {detail.jump_history.map((j, idx) => (
              <div key={`${j.system_address}-${idx}`} className="dash-market-row">
                <div className="dash-market-name">
                  <MapPin size={13} className="muted" aria-hidden="true" />
                  <button
                    type="button"
                    className="link-btn"
                    style={{ fontWeight: 600 }}
                    onClick={() => onInspectSystem(j.system_address)}
                  >
                    {j.system_name}
                  </button>
                </div>
                <span className="mono muted" style={{ fontSize: '0.78rem' }} title={formatUtcTime(j.jumped_at)}>
                  {formatRelativeTime(j.jumped_at)}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section className="dash-panel" aria-label="Live commodity market">
        <div className="dash-panel-head">
          <h2 className="dash-panel-title">Live Commodity Market</h2>
          <span className="mono muted" style={{ fontSize: '0.78rem' }}>
            {market.length} listed
          </span>
        </div>
        {market.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
            No active buy or sell orders reported on EDDN yet.
          </p>
        ) : (
          <div className="dash-market-list">
            {market.map((m) => {
              const isBuying = m.sell_price > 0 && m.demand > 0;
              return (
                <div key={m.commodity_id} className="dash-market-row">
                  <div className="dash-market-name">
                    <span className={isBuying ? 'state-pill state-ok' : 'state-pill state-warn'}>
                      {isBuying ? 'Buying' : 'Selling'}
                    </span>
                    <strong>{m.name}</strong>
                  </div>
                  <div className="dash-market-nums mono">
                    <span>{formatNumber(isBuying ? m.sell_price : m.buy_price)} Cr</span>
                    <span className="muted">{formatNumber(isBuying ? m.demand : m.stock)}t</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
