import { useEffect, useState } from 'react';
import { ArrowRight, Package, Repeat, Search, TrendingUp } from 'lucide-react';
import type { CommodityInfo, MarketBestEntry, TradeLoop, TradeRoute } from '../types';
import { formatCompactNumber, formatNumber, formatRelativeTime, formatUtcTime } from '../lib/format';

type TradeMode = 'routes' | 'loops' | 'best';

interface TradePageProps {
  onInspectSystem: (address: string) => void;
}

export function TradePage({ onInspectSystem }: TradePageProps) {
  const [mode, setMode] = useState<TradeMode>('routes');
  const [commodities, setCommodities] = useState<CommodityInfo[]>([]);

  // Shared filters
  const [near, setNear] = useState('Sol');
  const [radius, setRadius] = useState('60');
  const [minPad, setMinPad] = useState('L');
  const [minQty, setMinQty] = useState('100');
  const [maxLs, setMaxLs] = useState('');
  const [includeCarriers, setIncludeCarriers] = useState(true);

  // Route finder filters
  const [maxHop, setMaxHop] = useState('40');
  const [cargo, setCargo] = useState('720');
  const [routeCommodity, setRouteCommodity] = useState('');
  const [sellFaction, setSellFaction] = useState('');

  // Best price filters
  const [bestCommodity, setBestCommodity] = useState('tritium');
  const [bestMode, setBestMode] = useState<'buy' | 'sell'>('buy');
  const [bestFaction, setBestFaction] = useState('');

  const [routes, setRoutes] = useState<TradeRoute[]>([]);
  const [loops, setLoops] = useState<TradeLoop[]>([]);
  const [bestRows, setBestRows] = useState<MarketBestEntry[]>([]);
  const [originName, setOriginName] = useState<string | null>(null);
  const [activeCommodityName, setActiveCommodityName] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  useEffect(() => {
    fetch('/api/commodities')
      .then((res) => (res.ok ? (res.json() as Promise<{ data: CommodityInfo[] }>) : { data: [] }))
      .then((json) => setCommodities(json.data))
      .catch(() => {});
  }, []);

  async function runSearch(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setLoading(true);
    setError(null);
    setHasSearched(true);

    try {
      if (mode === 'routes') {
        const params = new URLSearchParams({
          near: near.trim() || 'Sol',
          radius: radius || '60',
          maxHop: maxHop || '40',
          minPad,
          minQty: minQty || '100',
          cargo: cargo || '720',
          includeCarriers: String(includeCarriers),
          limit: '30',
        });
        if (maxLs.trim()) params.set('maxLs', maxLs.trim());
        if (routeCommodity.trim()) params.set('commodity', routeCommodity.trim());
        if (sellFaction.trim()) params.set('sellFaction', sellFaction.trim());

        const res = await fetch(`/api/markets/routes?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to find trade routes');
        const json = (await res.json()) as {
          origin?: { name: string } | null;
          data: TradeRoute[];
          error?: string;
        };
        setRoutes(json.data);
        setOriginName(json.origin?.name ?? null);
        if (json.error) setError(json.error);
      } else if (mode === 'loops') {
        const params = new URLSearchParams({
          near: near.trim() || 'Sol',
          radius: radius || '60',
          maxHop: maxHop || '40',
          minPad,
          minQty: minQty || '100',
          cargo: cargo || '720',
          includeCarriers: String(includeCarriers),
          limit: '25',
        });
        if (maxLs.trim()) params.set('maxLs', maxLs.trim());

        const res = await fetch(`/api/markets/loops?${params.toString()}`);
        if (!res.ok) throw new Error('Failed to find round-trip loops');
        const json = (await res.json()) as {
          origin?: { name: string } | null;
          data: TradeLoop[];
          error?: string;
        };
        setLoops(json.data ?? []);
        setOriginName(json.origin?.name ?? null);
        if (json.error) setError(json.error);
      } else {
        if (!bestCommodity.trim()) {
          setError('Select or enter a commodity name first.');
          setBestRows([]);
          return;
        }
        const params = new URLSearchParams({
          commodity: bestCommodity.trim(),
          mode: bestMode,
          minPad,
          minQty: minQty || '1',
          includeCarriers: String(includeCarriers),
          limit: '30',
        });
        if (near.trim()) {
          params.set('near', near.trim());
          params.set('radius', radius || '60');
        }
        if (maxLs.trim()) params.set('maxLs', maxLs.trim());
        if (bestFaction.trim()) params.set('faction', bestFaction.trim());

        const res = await fetch(`/api/markets/best?${params.toString()}`);
        const json = (await res.json()) as {
          commodity?: CommodityInfo;
          origin?: { name: string } | null;
          data?: MarketBestEntry[];
          error?: string;
        };
        if (!res.ok) throw new Error(json.error || 'Failed to load market prices');
        setBestRows(json.data ?? []);
        setOriginName(json.origin?.name ?? null);
        setActiveCommodityName(json.commodity?.name ?? bestCommodity);
        if (json.error) setError(json.error);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="explorer-shell">
      <div className="workspace-head">
        <div>
          <h1 className="workspace-title">Commodity Trading</h1>
          <p className="workspace-sub">
            Live NPC station &amp; Fleet Carrier market prices sourced from EDDN, with optional BGS
            faction targeting.
          </p>
        </div>

        <div className="segmented" style={{ minInlineSize: '360px' }} role="tablist" aria-label="Trade tool">
          <button
            type="button"
            role="tab"
            className="seg-btn"
            aria-selected={mode === 'routes'}
            onClick={() => {
              setMode('routes');
              setError(null);
            }}
          >
            Route Finder
          </button>
          <button
            type="button"
            role="tab"
            className="seg-btn"
            aria-selected={mode === 'loops'}
            onClick={() => {
              setMode('loops');
              setError(null);
            }}
          >
            Round-Trip Loops
          </button>
          <button
            type="button"
            role="tab"
            className="seg-btn"
            aria-selected={mode === 'best'}
            onClick={() => {
              setMode('best');
              setError(null);
            }}
          >
            Best Buy / Sell
          </button>
        </div>
      </div>

      <form className="search-bar-card" onSubmit={(e) => void runSearch(e)}>
        <div className="trade-form-grid">
          <label className="trade-field">
            <span>Reference system</span>
            <input
              type="text"
              className="api-param-input"
              placeholder="e.g. Sol"
              value={near}
              onChange={(e) => setNear(e.target.value)}
            />
          </label>

          <label className="trade-field">
            <span>Radius (Ly)</span>
            <input
              type="number"
              min={5}
              max={250}
              className="api-param-input mono"
              value={radius}
              onChange={(e) => setRadius(e.target.value)}
            />
          </label>

          {mode === 'routes' || mode === 'loops' ? (
            <>
              <label className="trade-field">
                <span>Max hop (Ly)</span>
                <input
                  type="number"
                  min={1}
                  max={150}
                  className="api-param-input mono"
                  value={maxHop}
                  onChange={(e) => setMaxHop(e.target.value)}
                />
              </label>

              <label className="trade-field">
                <span>Cargo (t)</span>
                <input
                  type="number"
                  min={1}
                  max={2000}
                  className="api-param-input mono"
                  value={cargo}
                  onChange={(e) => setCargo(e.target.value)}
                />
              </label>
            </>
          ) : (
            <>
              <label className="trade-field">
                <span>Commodity</span>
                <input
                  type="text"
                  list="ornis-commodities-list"
                  className="api-param-input"
                  placeholder="e.g. Tritium, Gold, Platinum"
                  value={bestCommodity}
                  onChange={(e) => setBestCommodity(e.target.value)}
                />
              </label>

              <label className="trade-field">
                <span>Action</span>
                <select
                  className="api-param-input"
                  value={bestMode}
                  onChange={(e) => setBestMode(e.target.value as 'buy' | 'sell')}
                >
                  <option value="buy">Buy (Lowest price)</option>
                  <option value="sell">Sell (Highest price)</option>
                </select>
              </label>
            </>
          )}

          <label className="trade-field">
            <span>Min landing pad</span>
            <select
              className="api-param-input"
              value={minPad}
              onChange={(e) => setMinPad(e.target.value)}
            >
              <option value="S">Any (S / M / L)</option>
              <option value="M">Medium+</option>
              <option value="L">Large only</option>
            </select>
          </label>

          <label className="trade-field">
            <span>Min stock / demand</span>
            <input
              type="number"
              min={1}
              className="api-param-input mono"
              value={minQty}
              onChange={(e) => setMinQty(e.target.value)}
            />
          </label>

          <label className="trade-field">
            <span>Max distance (Ls)</span>
            <input
              type="number"
              min={0}
              placeholder="Any"
              className="api-param-input mono"
              value={maxLs}
              onChange={(e) => setMaxLs(e.target.value)}
            />
          </label>

          {mode === 'routes' || mode === 'loops' ? (
            <>
              <label className="trade-field">
                <span>Commodity (optional)</span>
                <input
                  type="text"
                  list="ornis-commodities-list"
                  className="api-param-input"
                  placeholder="All commodities"
                  value={routeCommodity}
                  onChange={(e) => setRouteCommodity(e.target.value)}
                />
              </label>

              <label className="trade-field">
                <span>BGS Sell Faction (optional)</span>
                <input
                  type="text"
                  className="api-param-input"
                  placeholder="Boost faction influence..."
                  value={sellFaction}
                  onChange={(e) => setSellFaction(e.target.value)}
                />
              </label>
            </>
          ) : (
            <label className="trade-field">
              <span>Controlling Faction (optional)</span>
              <input
                type="text"
                className="api-param-input"
                placeholder="Filter by faction..."
                value={bestFaction}
                onChange={(e) => setBestFaction(e.target.value)}
              />
            </label>
          )}
        </div>

        <datalist id="ornis-commodities-list">
          {commodities.map((c) => (
            <option key={c.id} value={c.name} />
          ))}
        </datalist>

        <div className="trade-form-footer">
          <label className="trade-checkbox">
            <input
              type="checkbox"
              checked={includeCarriers}
              onChange={(e) => setIncludeCarriers(e.target.checked)}
            />
            <span>Include Fleet Carriers</span>
          </label>

          <button type="submit" className="btn btn-primary" disabled={loading}>
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {loading
                ? 'Searching...'
                : mode === 'routes'
                  ? 'Find Trade Routes'
                  : mode === 'loops'
                    ? 'Find Round-Trip Loops'
                    : 'Find Best Prices'}
            </span>
          </button>
        </div>
      </form>

      {error ? (
        <p style={{ color: 'var(--err)', margin: 0, fontSize: '0.9rem' }}>{error}</p>
      ) : null}

      <section className="inspector-stack" aria-label="Trade results">
        {loading ? (
          <div className="inspector-card">
            <div className="skeleton-stack">
              <div className="skeleton-line" />
              <div className="skeleton-line" />
              <div className="skeleton-line" />
            </div>
          </div>
        ) : !hasSearched ? (
          <div className="inspector-card">
            <div className="detail-empty" style={{ minBlockSize: '260px' }}>
              <TrendingUp
                size={28}
                strokeWidth={1.5}
                style={{ color: 'var(--accent)' }}
                aria-hidden="true"
              />
              <div style={{ display: 'grid', gap: '6px' }}>
                <p style={{ margin: 0, fontWeight: 500, color: 'var(--text)' }}>
                  Search live trade routes or best commodity prices
                </p>
                <p style={{ margin: 0, fontSize: '0.86rem' }}>
                  Includes both NPC stations and Fleet Carriers as commanders dock via EDDN.
                </p>
              </div>
            </div>
          </div>
        ) : mode === 'routes' ? (
          routes.length === 0 ? (
            <div className="inspector-card">
              <div className="detail-empty" style={{ minBlockSize: '220px' }}>
                <Repeat size={24} strokeWidth={1.5} aria-hidden="true" />
                <p style={{ margin: 0 }}>
                  No profitable routes found near {originName ?? near} with these filters. Try
                  widening the radius or lowering min stock.
                </p>
              </div>
            </div>
          ) : (
            <div className="trade-route-list">
              {routes.map((r, idx) => (
                <div
                  key={`${r.commodity_id}-${r.buy.market_id}-${r.sell.market_id}-${idx}`}
                  className="trade-route-card"
                >
                  <div className="trade-route-head">
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                      <Package size={15} strokeWidth={1.75} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                      <strong>{r.commodity_name}</strong>
                      <span className="sub-state-tag mono">{r.hop_ly} Ly hop</span>
                    </div>
                    <div className="trade-profit-pill mono">
                      +{formatNumber(r.profit_per_ton)} Cr/t ·{' '}
                      <strong>{formatCompactNumber(r.total_profit)} Cr</strong> ({r.units}t)
                    </div>
                  </div>

                  <div className="trade-legs">
                    <div className="trade-leg">
                      <span className="trade-leg-label">BUY · {formatNumber(r.buy.price)} Cr</span>
                      <div className="trade-leg-station">
                        <strong>{r.buy.station_name}</strong>
                        {r.buy.is_carrier ? (
                          <span className="state-pill state-warn">Carrier</span>
                        ) : null}
                        {r.buy.max_pad_size ? (
                          <span className="sub-state-tag mono">Pad {r.buy.max_pad_size}</span>
                        ) : null}
                      </div>
                      <div className="trade-leg-meta">
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(r.buy.system_address)}
                        >
                          {r.buy.system_name}
                        </button>
                        <span>·</span>
                        <span className="mono">Stock {formatNumber(r.buy.stock ?? 0)}</span>
                        <span>·</span>
                        <span title={formatUtcTime(r.buy.updated_at)}>
                          {formatRelativeTime(r.buy.updated_at)}
                        </span>
                      </div>
                    </div>

                    <div className="trade-leg-arrow" aria-hidden="true">
                      <ArrowRight size={18} strokeWidth={1.75} />
                    </div>

                    <div className="trade-leg">
                      <span className="trade-leg-label">
                        SELL · {formatNumber(r.sell.price)} Cr
                      </span>
                      <div className="trade-leg-station">
                        <strong>{r.sell.station_name}</strong>
                        {r.sell.is_carrier ? (
                          <span className="state-pill state-warn">Carrier</span>
                        ) : null}
                        {r.sell.max_pad_size ? (
                          <span className="sub-state-tag mono">Pad {r.sell.max_pad_size}</span>
                        ) : null}
                      </div>
                      <div className="trade-leg-meta">
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(r.sell.system_address)}
                        >
                          {r.sell.system_name}
                        </button>
                        {r.sell.controlling_faction && !r.sell.is_carrier ? (
                          <>
                            <span>·</span>
                            <span>{r.sell.controlling_faction}</span>
                          </>
                        ) : null}
                        <span>·</span>
                        <span className="mono">Demand {formatNumber(r.sell.demand ?? 0)}</span>
                        <span>·</span>
                        <span title={formatUtcTime(r.sell.updated_at)}>
                          {formatRelativeTime(r.sell.updated_at)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : mode === 'loops' ? (
          loops.length === 0 ? (
            <div className="inspector-card">
              <div className="detail-empty" style={{ minBlockSize: '220px' }}>
                <Repeat size={24} strokeWidth={1.5} aria-hidden="true" />
                <p style={{ margin: 0 }}>
                  No profitable round-trip loops found near {originName ?? near} with these filters.
                </p>
              </div>
            </div>
          ) : (
            <div className="trade-route-list">
              {loops.map((loop, idx) => (
                <div
                  key={`${loop.leg1.buy.market_id}-${loop.leg1.sell.market_id}-${idx}`}
                  className="trade-route-card"
                >
                  <div className="trade-route-head">
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <Repeat size={15} strokeWidth={1.75} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                      <strong>
                        {loop.leg1.buy.station_name} ⇄ {loop.leg1.sell.station_name}
                      </strong>
                      <span className="sub-state-tag mono">{loop.hop_ly} Ly loop</span>
                    </div>
                    <div className="trade-profit-pill mono">
                      +{formatNumber(loop.total_profit_per_ton)} Cr/t round-trip ·{' '}
                      <strong>{formatCompactNumber(loop.total_profit)} Cr</strong>
                    </div>
                  </div>

                  <div className="trade-legs">
                    <div className="trade-leg">
                      <span className="trade-leg-label">
                        OUTBOUND · {loop.leg1.commodity_name} (+{formatNumber(loop.leg1.profit_per_ton)} Cr/t)
                      </span>
                      <div className="trade-leg-station">
                        <strong>
                          {loop.leg1.buy.station_name} → {loop.leg1.sell.station_name}
                        </strong>
                      </div>
                      <div className="trade-leg-meta">
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(loop.leg1.buy.system_address)}
                        >
                          {loop.leg1.buy.system_name}
                        </button>
                        <span>→</span>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(loop.leg1.sell.system_address)}
                        >
                          {loop.leg1.sell.system_name}
                        </button>
                        <span>·</span>
                        <span className="mono">
                          {formatNumber(loop.leg1.buy.price)} → {formatNumber(loop.leg1.sell.price)} Cr
                        </span>
                      </div>
                    </div>

                    <div className="trade-leg-arrow" aria-hidden="true">
                      <Repeat size={17} strokeWidth={1.75} />
                    </div>

                    <div className="trade-leg">
                      <span className="trade-leg-label">
                        RETURN · {loop.leg2.commodity_name} (+{formatNumber(loop.leg2.profit_per_ton)} Cr/t)
                      </span>
                      <div className="trade-leg-station">
                        <strong>
                          {loop.leg2.buy.station_name} → {loop.leg2.sell.station_name}
                        </strong>
                      </div>
                      <div className="trade-leg-meta">
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(loop.leg2.buy.system_address)}
                        >
                          {loop.leg2.buy.system_name}
                        </button>
                        <span>→</span>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(loop.leg2.sell.system_address)}
                        >
                          {loop.leg2.sell.system_name}
                        </button>
                        <span>·</span>
                        <span className="mono">
                          {formatNumber(loop.leg2.buy.price)} → {formatNumber(loop.leg2.sell.price)} Cr
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : bestRows.length === 0 ? (
          <div className="inspector-card">
            <div className="detail-empty" style={{ minBlockSize: '220px' }}>
              <Package size={24} strokeWidth={1.5} aria-hidden="true" />
              <p style={{ margin: 0 }}>
                No matching markets found for {activeCommodityName ?? bestCommodity}.
              </p>
            </div>
          </div>
        ) : (
          <div className="inspector-card" style={{ padding: 0, overflow: 'hidden' }}>
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="best-markets-caption"
              className="table-wrapper"
              style={{ border: 'none', borderRadius: 0, maxBlockSize: 'none' }}
            >
              <table className="nearby-table spacious-table">
                <caption id="best-markets-caption">
                  Best {bestMode === 'buy' ? 'buy' : 'sell'} prices for{' '}
                  {activeCommodityName ?? bestCommodity}
                  {originName ? ` near ${originName}` : ''} ({bestRows.length})
                </caption>
                <thead>
                  <tr>
                    <th>Station / Carrier</th>
                    <th>System</th>
                    <th>Pad</th>
                    <th>{bestMode === 'buy' ? 'Buy Price' : 'Sell Price'}</th>
                    <th>{bestMode === 'buy' ? 'Stock' : 'Demand'}</th>
                    <th>Distance</th>
                    <th>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {bestRows.map((row) => (
                    <tr key={row.market_id}>
                      <th>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <span>{row.station_name}</span>
                          {row.is_carrier ? (
                            <span className="state-pill state-warn">Carrier</span>
                          ) : null}
                        </div>
                      </th>
                      <td>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => onInspectSystem(row.system_address)}
                        >
                          {row.system_name}
                        </button>
                      </td>
                      <td className="mono">{row.max_pad_size ?? '—'}</td>
                      <td className="mono" style={{ fontWeight: 600 }}>
                        {formatNumber(bestMode === 'buy' ? row.buy_price : row.sell_price)} Cr
                      </td>
                      <td className="mono">
                        {formatNumber(bestMode === 'buy' ? row.stock : row.demand)}
                      </td>
                      <td className="mono">
                        {row.distance_ly !== undefined
                          ? `${Number(row.distance_ly).toFixed(2)} Ly`
                          : row.distance_ls !== null
                            ? `${Math.round(row.distance_ls)} ls`
                            : '—'}
                      </td>
                      <td className="mono" title={formatUtcTime(row.updated_at)}>
                        {formatRelativeTime(row.updated_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
