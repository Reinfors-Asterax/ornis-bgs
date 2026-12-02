import { Router } from 'express';
import { pool } from '../db.js';
import { requireAuth } from '../auth.js';
import { escapeLike, setPublicCache } from '../lib/http.js';
import {
  buildPromotionEmbed,
  getPublicOrigin,
  parseDiscordAlerts,
  sendDiscordEmbed,
} from '../carrier-discord.js';

const router = Router();
const getRequestOrigin = (req) => getPublicOrigin(req);

router.get('/api/promotions', async (req, res) => {
  const orderType = typeof req.query.order_type === 'string' ? req.query.order_type.trim() : '';
  const commodity = typeof req.query.commodity === 'string' ? req.query.commodity.trim() : '';
  const verifiedOnly = req.query.verified === 'true' || req.query.verified === '1';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 24) || 24, 1), 100);

  try {
    const where = ['cp.expires_at > UTC_TIMESTAMP()'];
    const params = [];

    if (orderType === 'loading' || orderType === 'unloading') {
      where.push('cp.order_type = ?');
      params.push(orderType);
    }
    if (commodity) {
      where.push('(c.symbol = ? OR c.name LIKE ?)');
      params.push(commodity.toLowerCase(), `%${escapeLike(commodity)}%`);
    }
    if (verifiedOnly) {
      where.push("(cc.status = 'verified' AND cc.verified_via = 'edmc' AND cc.user_id = cp.user_id)");
    }
    params.push(limit);

    const [rows] = await pool.query(
      `SELECT cp.id, cp.user_id, u.username, cp.market_id, cp.commodity_id,
              cp.order_type, cp.note, cp.expires_at, cp.created_at,
              st.name AS carrier_name, st.max_pad_size, st.distance_ls,
              s.system_address, s.name AS system_name,
              c.symbol AS commodity_symbol, c.name AS commodity_name,
              sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at AS market_updated_at,
              (cc.status = 'verified' AND cc.verified_via = 'edmc' AND cc.user_id = cp.user_id) AS owner_verified
       FROM carrier_promotions cp
       INNER JOIN users u ON u.id = cp.user_id
       INNER JOIN stations st ON st.market_id = cp.market_id
       INNER JOIN systems s ON s.system_address = st.system_address
       INNER JOIN commodities c ON c.id = cp.commodity_id
       LEFT JOIN station_markets sm ON sm.market_id = cp.market_id AND sm.commodity_id = cp.commodity_id
       LEFT JOIN carrier_claims cc ON cc.market_id = cp.market_id
       WHERE ${where.join(' AND ')}
       ORDER BY owner_verified DESC, cp.created_at DESC
       LIMIT ?`,
      params
    );

    setPublicCache(res, 10, 15);
    res.json({
      data: rows.map((r) => ({
        ...r,
        id: Number(r.id),
        user_id: Number(r.user_id),
        market_id: String(r.market_id),
        system_address: String(r.system_address),
        commodity_id: Number(r.commodity_id),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
        owner_verified: Number(r.owner_verified ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/promotions error:', err.message);
    res.status(500).json({ error: 'Failed to load carrier promotions' });
  }
});

router.post('/api/promotions', requireAuth, async (req, res) => {
  const marketId = String(req.body?.market_id ?? '').trim();
  const commodityId = Number(req.body?.commodity_id ?? 0);
  const orderType = req.body?.order_type === 'unloading' ? 'unloading' : 'loading';
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 240) : '';
  const hours = Math.min(Math.max(Number(req.body?.hours ?? 24) || 24, 1), 72);

  if (!/^\d+$/.test(marketId) || !Number.isInteger(commodityId) || commodityId <= 0) {
    res.status(400).json({ error: 'Valid Fleet Carrier and EDDN commodity are required.' });
    return;
  }

  try {
    const [stRows] = await pool.query(
      'SELECT market_id, is_carrier FROM stations WHERE market_id = ? LIMIT 1',
      [marketId]
    );
    if (stRows.length === 0 || Number(stRows[0].is_carrier) !== 1) {
      res.status(404).json({ error: 'Fleet Carrier not found in EDDN data.' });
      return;
    }

    // Only EDMC-verified Fleet Carrier owners may promote orders
    const [claimRows] = await pool.query(
      "SELECT user_id FROM carrier_claims WHERE market_id = ? AND status = 'verified' AND verified_via = 'edmc' LIMIT 1",
      [marketId]
    );
    if (claimRows.length === 0 || Number(claimRows[0].user_id) !== req.user.id) {
      res.status(403).json({
        error:
          'Only owners verified via the Ornis EDMC Sync plugin can publish orders. Sync your carrier with OrnisSync in EDMC first.',
      });
      return;
    }

    const [mktRows] = await pool.query(
      'SELECT 1 FROM station_markets WHERE market_id = ? AND commodity_id = ? LIMIT 1',
      [marketId, commodityId]
    );
    if (mktRows.length === 0) {
      res.status(400).json({
        error: 'That commodity is not currently listed in this carrier’s live EDDN market.',
      });
      return;
    }

    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000);
    const [result] = await pool.query(
      `INSERT INTO carrier_promotions (user_id, market_id, commodity_id, order_type, note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.user.id, marketId, commodityId, orderType, note, expiresAt]
    );

    const promoId = Number(result.insertId);
    let discordSent = false;

    if (req.body?.notify_discord === true) {
      const [hookRows] = await pool.query(
        `SELECT cs.discord_webhook_url, cs.discord_notify_jumps, cs.discord_alerts,
                cs.carrier_image_url, cs.display_name,
                st.name AS carrier_name, s.name AS system_name,
                c.name AS commodity_name, sm.buy_price, sm.sell_price, sm.stock, sm.demand
         FROM carrier_settings cs
         INNER JOIN stations st ON st.market_id = cs.market_id
         INNER JOIN systems s ON s.system_address = st.system_address
         INNER JOIN commodities c ON c.id = ?
         LEFT JOIN station_markets sm ON sm.market_id = cs.market_id AND sm.commodity_id = ?
         WHERE cs.market_id = ? AND cs.user_id = ? AND cs.discord_webhook_url <> ''
         LIMIT 1`,
        [commodityId, commodityId, marketId, req.user.id]
      );
      if (
        hookRows.length > 0 &&
        parseDiscordAlerts(hookRows[0].discord_alerts, hookRows[0].discord_notify_jumps).promotions
      ) {
        const h = hookRows[0];
        const embed = buildPromotionEmbed(
          {
            order_type: orderType,
            note,
            username: req.user.username,
            carrier_name: h.carrier_name,
            system_name: h.system_name,
            commodity_name: h.commodity_name,
            buy_price: Number(h.buy_price ?? 0),
            sell_price: Number(h.sell_price ?? 0),
            stock: Number(h.stock ?? 0),
            demand: Number(h.demand ?? 0),
          },
          h.display_name || '',
          getRequestOrigin(req),
          h.carrier_image_url || ''
        );
        const hookRes = await sendDiscordEmbed(h.discord_webhook_url, embed);
        discordSent = hookRes.ok;
      }
    }

    res.status(201).json({ id: promoId, expires_at: expiresAt, discord_sent: discordSent });
  } catch (err) {
    console.error('[API] /api/promotions POST error:', err.message);
    res.status(500).json({ error: 'Failed to publish promotion' });
  }
});

router.delete('/api/promotions/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ error: 'Invalid promotion ID' });
    return;
  }

  try {
    const [result] = await pool.query(
      'DELETE FROM carrier_promotions WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (Number(result.affectedRows ?? 0) === 0) {
      res.status(404).json({ error: 'Promotion not found or not owned by you' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] /api/promotions DELETE error:', err.message);
    res.status(500).json({ error: 'Failed to delete promotion' });
  }
});

export default router;
