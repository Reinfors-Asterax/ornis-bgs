import { Router } from 'express';
import { pool } from '../db.js';
import { escapeLike, getCached, padFilterSql, resolveOriginSystem, setCached, setPublicCache } from '../lib/http.js';

const router = Router();

router.get('/api/commodities', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const cacheKey = !q ? 'commodities:all' : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      setPublicCache(res, 60, 120);
      res.json(cached);
      return;
    }
  }

  try {
    const sql = q
      ? 'SELECT id, symbol, name FROM commodities WHERE name LIKE ? OR symbol LIKE ? ORDER BY name ASC LIMIT 100'
      : 'SELECT id, symbol, name FROM commodities ORDER BY name ASC';
    const params = q ? [`%${escapeLike(q)}%`, `%${escapeLike(q)}%`] : [];
    const [rows] = await pool.query(sql, params);
    const payload = { data: rows.map((r) => ({ ...r, id: Number(r.id) })) };
    if (cacheKey) setCached(cacheKey, payload, 60000);
    setPublicCache(res, 60, 120);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/commodities error:', err.message);
    res.status(500).json({ error: 'Failed to load commodities' });
  }
});

router.get('/api/stations/:marketId/market', async (req, res) => {
  const marketId = req.params.marketId;
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Invalid market ID' });
    return;
  }

  try {
    const [[stationRows], [items]] = await Promise.all([
      pool.query(
        `SELECT st.market_id, st.name, st.station_type, st.is_carrier, st.economy,
                st.max_pad_size, st.distance_ls, st.updated_at,
                s.system_address, s.name AS system_name,
                f.name AS controlling_faction
         FROM stations st
         INNER JOIN systems s ON s.system_address = st.system_address
         LEFT JOIN factions f ON f.id = st.controlling_faction_id
         WHERE st.market_id = ? LIMIT 1`,
        [marketId]
      ),
      pool.query(
        `SELECT sm.commodity_id, c.symbol, c.name,
                sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at
         FROM station_markets sm
         INNER JOIN commodities c ON c.id = sm.commodity_id
         WHERE sm.market_id = ?
         ORDER BY c.name ASC`,
        [marketId]
      ),
    ]);

    if (stationRows.length === 0) {
      res.status(404).json({ error: 'Station not found' });
      return;
    }

    setPublicCache(res, 15, 30);
    res.json({
      station: {
        ...stationRows[0],
        is_carrier: Number(stationRows[0].is_carrier ?? 0),
      },
      commodities: items.map((r) => ({
        ...r,
        commodity_id: Number(r.commodity_id),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/stations/:marketId/market error:', err.message);
    res.status(500).json({ error: 'Failed to load station market' });
  }
});

router.get('/api/markets/best', async (req, res) => {
  const commodityParam = typeof req.query.commodity === 'string' ? req.query.commodity.trim() : '';
  if (!commodityParam) {
    res.status(400).json({ error: 'Query parameter "commodity" is required' });
    return;
  }

  const mode = req.query.mode === 'sell' ? 'sell' : 'buy';
  const near = typeof req.query.near === 'string' ? req.query.near.trim() : '';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 60) || 60, 1), 250);
  const minPad = typeof req.query.minPad === 'string' ? req.query.minPad.trim() : '';
  const minQty = Math.max(Number(req.query.minQty ?? 1) || 1, 1);
  const maxLs = Number(req.query.maxLs ?? 0) || 0;
  const includeCarriers = req.query.includeCarriers !== 'false';
  const faction = typeof req.query.faction === 'string' ? req.query.faction.trim() : '';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 50);

  try {
    const [comRows] = /^\d+$/.test(commodityParam)
      ? await pool.query('SELECT id, symbol, name FROM commodities WHERE id = ? LIMIT 1', [
          commodityParam,
        ])
      : await pool.query(
          'SELECT id, symbol, name FROM commodities WHERE symbol = ? OR name = ? OR name LIKE ? LIMIT 1',
          [commodityParam.toLowerCase(), commodityParam, `${escapeLike(commodityParam)}%`]
        );

    if (comRows.length === 0) {
      res.status(404).json({ error: `Commodity "${commodityParam}" not found` });
      return;
    }
    const commodity = { ...comRows[0], id: Number(comRows[0].id) };

    let origin = null;
    if (near) {
      origin = await resolveOriginSystem(near);
      if (!origin) {
        res.json({
          commodity,
          mode,
          origin: null,
          data: [],
          error: `Reference system "${near}" not found`,
        });
        return;
      }
    }

    const where = ['sm.commodity_id = ?'];
    const params = [];
    let selectDist = '';
    let havingSql = '';

    if (origin) {
      selectDist =
        ', ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly';
      params.push(origin.x, origin.y, origin.z);
    }

    params.push(commodity.id);

    if (mode === 'buy') {
      where.push('sm.buy_price > 0 AND sm.stock >= ?');
      params.push(minQty);
    } else {
      where.push('sm.sell_price > 0 AND sm.demand >= ?');
      params.push(minQty);
    }

    if (!includeCarriers) {
      where.push('st.is_carrier = 0');
    }

    const padSql = padFilterSql(minPad);
    if (padSql) where.push(padSql);

    if (maxLs > 0) {
      where.push('(st.distance_ls IS NULL OR st.distance_ls <= ?)');
      params.push(maxLs);
    }

    if (faction) {
      where.push('f.name LIKE ?');
      params.push(`%${escapeLike(faction)}%`);
    }

    if (origin) {
      where.push('s.x BETWEEN ? AND ? AND s.y BETWEEN ? AND ? AND s.z BETWEEN ? AND ?');
      params.push(
        origin.x - radius,
        origin.x + radius,
        origin.y - radius,
        origin.y + radius,
        origin.z - radius,
        origin.z + radius
      );
      havingSql = 'HAVING distance_ly <= ?';
      params.push(radius);
    }

    const orderSql =
      mode === 'buy'
        ? 'ORDER BY sm.buy_price ASC, sm.stock DESC'
        : 'ORDER BY sm.sell_price DESC, sm.demand DESC';

    const sql = `SELECT sm.market_id, st.name AS station_name, st.station_type, st.is_carrier,
                        st.max_pad_size, st.distance_ls,
                        s.system_address, s.name AS system_name,
                        f.name AS controlling_faction,
                        sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at${selectDist}
                 FROM station_markets sm
                 INNER JOIN stations st ON st.market_id = sm.market_id
                 INNER JOIN systems s ON s.system_address = st.system_address
                 LEFT JOIN factions f ON f.id = st.controlling_faction_id
                 WHERE ${where.join(' AND ')}
                 ${havingSql}
                 ${orderSql}
                 LIMIT ?`;

    params.push(limit);
    const [rows] = await pool.query(sql, params);

    setPublicCache(res, 15, 30);
    res.json({
      commodity,
      mode,
      origin: origin ? { system_address: String(origin.system_address), name: origin.name } : null,
      radius: origin ? radius : null,
      data: rows.map((r) => ({
        ...r,
        is_carrier: Number(r.is_carrier ?? 0),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/markets/best error:', err.message);
    res.status(500).json({ error: 'Failed to search best market prices' });
  }
});

async function computeOneWayRoutes(opts) {
  const {
    near,
    radius,
    maxHop,
    minPad,
    minQty,
    maxLs,
    includeCarriers,
    commodityParam,
    sellFaction,
    minProfit,
    cargo,
  } = opts;

  const origin = await resolveOriginSystem(near);
  if (!origin) {
    return { origin: null, routes: [], error: `Reference system "${near}" not found` };
  }

  let commodityIdFilter = null;
  if (commodityParam) {
    const [comRows] = /^\d+$/.test(commodityParam)
      ? await pool.query('SELECT id FROM commodities WHERE id = ? LIMIT 1', [commodityParam])
      : await pool.query(
          'SELECT id FROM commodities WHERE symbol = ? OR name = ? OR name LIKE ? LIMIT 1',
          [commodityParam.toLowerCase(), commodityParam, `${escapeLike(commodityParam)}%`]
        );
    if (comRows.length === 0) {
      return {
        origin: { system_address: String(origin.system_address), name: origin.name },
        routes: [],
        error: `Commodity "${commodityParam}" not found`,
      };
    }
    commodityIdFilter = Number(comRows[0].id);
  }

  const where = [
    's.x BETWEEN ? AND ? AND s.y BETWEEN ? AND ? AND s.z BETWEEN ? AND ?',
    '((sm.buy_price > 0 AND sm.stock >= ?) OR (sm.sell_price > 0 AND sm.demand >= ?))',
  ];
  const params = [
    origin.x - radius,
    origin.x + radius,
    origin.y - radius,
    origin.y + radius,
    origin.z - radius,
    origin.z + radius,
    minQty,
    minQty,
  ];

  if (!includeCarriers) where.push('st.is_carrier = 0');
  const padSql = padFilterSql(minPad);
  if (padSql) where.push(padSql);
  if (maxLs > 0) {
    where.push('(st.distance_ls IS NULL OR st.distance_ls <= ?)');
    params.push(maxLs);
  }
  if (commodityIdFilter !== null) {
    where.push('sm.commodity_id = ?');
    params.push(commodityIdFilter);
  }

  const [rows] = await pool.query(
    `SELECT sm.market_id, sm.commodity_id, c.symbol, c.name AS commodity_name,
            sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at,
            st.name AS station_name, st.station_type, st.is_carrier,
            st.max_pad_size, st.distance_ls,
            s.system_address, s.name AS system_name, s.x, s.y, s.z,
            f.name AS controlling_faction
     FROM station_markets sm
     INNER JOIN commodities c ON c.id = sm.commodity_id
     INNER JOIN stations st ON st.market_id = sm.market_id
     INNER JOIN systems s ON s.system_address = st.system_address
     LEFT JOIN factions f ON f.id = st.controlling_faction_id
     WHERE ${where.join(' AND ')}
     LIMIT 15000`,
    params
  );

  const byCommodity = new Map();
  const sellFactionLower = sellFaction.toLowerCase();

  for (const r of rows) {
    const dx = Number(r.x) - Number(origin.x);
    const dy = Number(r.y) - Number(origin.y);
    const dz = Number(r.z) - Number(origin.z);
    if (Math.sqrt(dx * dx + dy * dy + dz * dz) > radius) continue;

    const cid = Number(r.commodity_id);
    let bucket = byCommodity.get(cid);
    if (!bucket) {
      bucket = { id: cid, symbol: r.symbol, name: r.commodity_name, buys: [], sells: [] };
      byCommodity.set(cid, bucket);
    }

    const buyPrice = Number(r.buy_price ?? 0);
    const sellPrice = Number(r.sell_price ?? 0);
    const stock = Number(r.stock ?? 0);
    const demand = Number(r.demand ?? 0);

    if (buyPrice > 0 && stock >= minQty) {
      bucket.buys.push({ ...r, buy_price: buyPrice, stock, is_carrier: Number(r.is_carrier ?? 0) });
    }
    if (sellPrice > 0 && demand >= minQty) {
      if (
        !sellFactionLower ||
        String(r.controlling_faction ?? '')
          .toLowerCase()
          .includes(sellFactionLower)
      ) {
        bucket.sells.push({
          ...r,
          sell_price: sellPrice,
          demand,
          is_carrier: Number(r.is_carrier ?? 0),
        });
      }
    }
  }

  const routes = [];
  const maxHopSq = maxHop * maxHop;

  for (const bucket of byCommodity.values()) {
    if (bucket.buys.length === 0 || bucket.sells.length === 0) continue;
    bucket.buys.sort((a, b) => a.buy_price - b.buy_price);
    bucket.sells.sort((a, b) => b.sell_price - a.sell_price);

    const topBuys = bucket.buys.slice(0, 14);
    const topSells = bucket.sells.slice(0, 14);

    for (const b of topBuys) {
      for (const s of topSells) {
        if (String(b.market_id) === String(s.market_id)) continue;
        const profitPerTon = s.sell_price - b.buy_price;
        if (profitPerTon < minProfit) break;

        const dx = Number(b.x) - Number(s.x);
        const dy = Number(b.y) - Number(s.y);
        const dz = Number(b.z) - Number(s.z);
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > maxHopSq) continue;

        const hopLy = Number(Math.sqrt(distSq).toFixed(2));
        const maxUnits = Math.min(cargo, b.stock, s.demand);
        routes.push({
          commodity_id: bucket.id,
          commodity_symbol: bucket.symbol,
          commodity_name: bucket.name,
          profit_per_ton: profitPerTon,
          total_profit: profitPerTon * maxUnits,
          units: maxUnits,
          hop_ly: hopLy,
          buy: {
            market_id: String(b.market_id),
            station_name: b.station_name,
            station_type: b.station_type,
            is_carrier: b.is_carrier,
            max_pad_size: b.max_pad_size,
            distance_ls: b.distance_ls,
            system_address: String(b.system_address),
            system_name: b.system_name,
            controlling_faction: b.controlling_faction,
            price: b.buy_price,
            stock: b.stock,
            updated_at: b.updated_at,
          },
          sell: {
            market_id: String(s.market_id),
            station_name: s.station_name,
            station_type: s.station_type,
            is_carrier: s.is_carrier,
            max_pad_size: s.max_pad_size,
            distance_ls: s.distance_ls,
            system_address: String(s.system_address),
            system_name: s.system_name,
            controlling_faction: s.controlling_faction,
            price: s.sell_price,
            demand: s.demand,
            updated_at: s.updated_at,
          },
        });
      }
    }
  }

  routes.sort((a, b) => b.profit_per_ton - a.profit_per_ton || a.hop_ly - b.hop_ly);
  return {
    origin: { system_address: String(origin.system_address), name: origin.name },
    routes,
    error: null,
  };
}

function parseRouteParams(query) {
  return {
    near: typeof query.near === 'string' && query.near.trim() ? query.near.trim() : 'Sol',
    radius: Math.min(Math.max(Number(query.radius ?? 50) || 50, 5), 150),
    maxHop: Math.min(Math.max(Number(query.maxHop ?? 40) || 40, 1), 150),
    minPad: typeof query.minPad === 'string' ? query.minPad.trim() : 'L',
    minQty: Math.max(Number(query.minQty ?? 100) || 100, 1),
    maxLs: Number(query.maxLs ?? 0) || 0,
    includeCarriers: query.includeCarriers !== 'false',
    commodityParam: typeof query.commodity === 'string' ? query.commodity.trim() : '',
    sellFaction: typeof query.sellFaction === 'string' ? query.sellFaction.trim() : '',
    minProfit: Math.max(Number(query.minProfit ?? 1000) || 1000, 1),
    cargo: Math.min(Math.max(Number(query.cargo ?? 720) || 720, 1), 2000),
    limit: Math.min(Math.max(Number(query.limit ?? 25) || 25, 1), 40),
  };
}

router.get('/api/markets/routes', async (req, res) => {
  const opts = parseRouteParams(req.query);
  try {
    const result = await computeOneWayRoutes(opts);
    if (result.error) {
      res.json({ origin: result.origin, data: [], error: result.error });
      return;
    }

    setPublicCache(res, 15, 30);
    res.json({
      origin: result.origin,
      radius: opts.radius,
      maxHop: opts.maxHop,
      cargo: opts.cargo,
      data: result.routes.slice(0, opts.limit),
    });
  } catch (err) {
    console.error('[API] /api/markets/routes error:', err.message);
    res.status(500).json({ error: 'Failed to compute trade routes' });
  }
});

router.get('/api/markets/loops', async (req, res) => {
  const opts = parseRouteParams({ ...req.query, commodity: '', sellFaction: '' });
  try {
    const result = await computeOneWayRoutes(opts);
    if (result.error) {
      res.json({ origin: result.origin, data: [], error: result.error });
      return;
    }

    // Index best one-way routes by directed market_id pair: "buyMarketId->sellMarketId"
    const byPair = new Map();
    for (const r of result.routes) {
      const key = `${r.buy.market_id}->${r.sell.market_id}`;
      if (!byPair.has(key)) byPair.set(key, r);
    }

    const loops = [];
    const seen = new Set();
    for (const leg1 of byPair.values()) {
      const revKey = `${leg1.sell.market_id}->${leg1.buy.market_id}`;
      const leg2 = byPair.get(revKey);
      if (!leg2) continue;
      const canon =
        leg1.buy.market_id < leg1.sell.market_id
          ? `${leg1.buy.market_id}:${leg1.sell.market_id}`
          : `${leg1.sell.market_id}:${leg1.buy.market_id}`;
      if (seen.has(canon)) continue;
      seen.add(canon);

      const totalProfitPerTon = leg1.profit_per_ton + leg2.profit_per_ton;
      const totalProfit = leg1.total_profit + leg2.total_profit;
      loops.push({
        hop_ly: leg1.hop_ly,
        total_profit_per_ton: totalProfitPerTon,
        total_profit: totalProfit,
        leg1,
        leg2,
      });
    }

    loops.sort((a, b) => b.total_profit_per_ton - a.total_profit_per_ton || a.hop_ly - b.hop_ly);

    setPublicCache(res, 15, 30);
    res.json({
      origin: result.origin,
      radius: opts.radius,
      maxHop: opts.maxHop,
      cargo: opts.cargo,
      data: loops.slice(0, opts.limit),
    });
  } catch (err) {
    console.error('[API] /api/markets/loops error:', err.message);
    res.status(500).json({ error: 'Failed to compute round-trip loops' });
  }
});

export default router;
