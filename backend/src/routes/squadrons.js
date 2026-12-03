import crypto from 'node:crypto';
import { Router } from 'express';
import { pool } from '../db.js';
import { requireAuth } from '../auth.js';
import {
  getPublicOrigin,
  isValidCarrierImageUrl,
  isValidDiscordWebhookUrl,
} from '../carrier-discord.js';
import {
  buildPinnedFactionAlertEmbed,
  buildPinnedSystemAlertEmbed,
  dispatchSquadronTickDigest,
  evaluateFactionBgsAlerts,
  evaluateSystemBgsAlerts,
  invalidatePinnedSystemsCache,
  sendSquadronDiscord,
} from '../squadron-alerts.js';

const router = Router();

const SHORT_TOKEN_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const SHORT_TOKEN_LEN = 5;

export const VALID_PERMISSIONS = [
  'manage_webhook',
  'manage_bio',
  'manage_avatar',
  'kick_members',
  'rotate_invite',
  'manage_ranks',
  'manage_ops',
];

const OBJECTIVE_TYPES = new Set([
  'influence',
  'conflict',
  'expansion',
  'retreat',
  'trade',
  'defense',
]);
const OP_PRIORITIES = new Set(['critical', 'high', 'normal', 'low']);
const OP_STATUSES = new Set(['active', 'completed', 'archived']);

function generateShortToken() {
  const bytes = crypto.randomBytes(SHORT_TOKEN_LEN);
  let out = '';
  for (let i = 0; i < SHORT_TOKEN_LEN; i += 1) {
    out += SHORT_TOKEN_CHARS[bytes[i] % SHORT_TOKEN_CHARS.length];
  }
  return out;
}

function parsePermissions(val) {
  let raw = val;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((p) => typeof p === 'string' && VALID_PERMISSIONS.includes(p)))];
}

function sanitizePermissions(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter((p) => typeof p === 'string' && VALID_PERMISSIONS.includes(p)))];
}

function hasPerm(ctx, perm) {
  return Boolean(ctx && (ctx.isLeader || ctx.permissions.includes(perm)));
}

async function loadUserSquadronContext(userId) {
  const [rows] = await pool.query(
    `SELECT sq.*, sm.rank_id, sm.joined_at, sr.name AS rank_name, sr.permissions AS rank_permissions
       FROM squadron_members sm
       JOIN squadrons sq ON sq.id = sm.squadron_id
       LEFT JOIN squadron_ranks sr ON sr.id = sm.rank_id
      WHERE sm.user_id = ?
      LIMIT 1`,
    [userId]
  );
  if (!rows.length) return null;
  const row = rows[0];
  const isLeader = Number(row.leader_user_id) === Number(userId);
  const rankPermissions = parsePermissions(row.rank_permissions);
  return {
    squadron: {
      id: row.id,
      name: row.name,
      tag: row.tag || '',
      bio: row.bio || '',
      avatar_url: row.avatar_url || '',
      discord_webhook_url: row.discord_webhook_url || '',
      discord_tick_digest: Boolean(row.discord_tick_digest ?? 1),
      invite_token: row.invite_token,
      leader_user_id: row.leader_user_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    rankId: row.rank_id ?? null,
    rankName: row.rank_name ?? null,
    isLeader,
    permissions: isLeader ? [...VALID_PERMISSIONS] : rankPermissions,
  };
}

function buildBgsOpEmbed(op, squadron, commander, origin) {
  const priorityColors = {
    critical: 0xd9534f,
    high: 0xe68a2e,
    normal: 0x3b82f6,
    low: 0x6b7280,
  };
  const fields = [
    { name: 'System', value: `**${op.system_name}**`, inline: true },
    { name: 'Objective', value: op.objective_type.toUpperCase(), inline: true },
    { name: 'Priority', value: op.priority.toUpperCase(), inline: true },
  ];
  if (op.faction_name) {
    fields.push({ name: 'Target Faction', value: op.faction_name, inline: false });
  }
  if (op.notes) {
    fields.push({ name: 'Directives', value: op.notes, inline: false });
  }
  const embed = {
    title: `BGS Order — ${op.title}`,
    url: `${origin}/dashboard`,
    color: priorityColors[op.priority] ?? 0xe68a2e,
    fields,
    footer: {
      text: `${squadron.tag ? `[${squadron.tag}] ` : ''}${squadron.name}${commander ? ` · CMDR ${commander}` : ''}`,
    },
    timestamp: new Date().toISOString(),
  };
  if (isValidCarrierImageUrl(squadron.avatar_url)) {
    embed.thumbnail = { url: squadron.avatar_url.trim() };
  }
  return embed;
}

async function fetchSquadronSnapshot(ctx) {
  const sqId = ctx.squadron.id;
  const [[rankRows], [memberRows], [opRows], [pinRows], [facPinRows]] = await Promise.all([
    pool.query(
      `SELECT id, name, priority, permissions, created_at
         FROM squadron_ranks
        WHERE squadron_id = ?
        ORDER BY priority ASC, id ASC`,
      [sqId]
    ),
    pool.query(
      `SELECT sm.user_id, u.username, sm.rank_id, sr.name AS rank_name, sm.joined_at
         FROM squadron_members sm
         JOIN users u ON u.id = sm.user_id
         LEFT JOIN squadron_ranks sr ON sr.id = sm.rank_id
        WHERE sm.squadron_id = ?
        ORDER BY (sm.user_id = ?) DESC, COALESCE(sr.priority, 9999) ASC, sm.joined_at ASC`,
      [sqId, ctx.squadron.leader_user_id]
    ),
    pool.query(
      `SELECT o.id, o.title, o.system_name, o.faction_name, o.objective_type, o.priority, o.notes,
              o.status, o.created_by_user_id, u.username AS created_by_username, o.created_at, o.updated_at
         FROM squadron_bgs_ops o
         LEFT JOIN users u ON u.id = o.created_by_user_id
        WHERE o.squadron_id = ?
        ORDER BY (o.status = 'active') DESC,
                 FIELD(o.priority, 'critical', 'high', 'normal', 'low'),
                 o.created_at DESC
        LIMIT 100`,
      [sqId]
    ),
    pool.query(
      `SELECT p.*, s.updated_at AS system_updated_at
         FROM squadron_pinned_systems p
         JOIN systems s ON s.system_address = p.system_address
        WHERE p.squadron_id = ?
        ORDER BY p.system_name ASC
        LIMIT 50`,
      [sqId]
    ),
    pool.query(
      `SELECT pf.*, f.system_count, f.updated_at AS faction_updated_at
         FROM squadron_pinned_factions pf
         JOIN factions f ON f.id = pf.faction_id
        WHERE pf.squadron_id = ?
        ORDER BY pf.faction_name ASC
        LIMIT 50`,
      [sqId]
    ),
  ]);

  const [pinnedSystems, pinnedFactions] = await Promise.all([
    Promise.all(
      pinRows.map(async (pin) => {
        const evaluation = await evaluateSystemBgsAlerts(
          pin.system_address,
          pin.watched_faction,
          pin
        );
        return {
          id: pin.id,
          system_address: String(pin.system_address),
          system_name: pin.system_name,
          watched_faction: pin.watched_faction || '',
          alert_conflicts: Boolean(pin.alert_conflicts),
          alert_expansion: Boolean(pin.alert_expansion),
          alert_retreat: Boolean(pin.alert_retreat),
          last_alerted_at: pin.last_alerted_at ?? null,
          system_updated_at: pin.system_updated_at ?? null,
          alerts: evaluation ? evaluation.alerts : [],
        };
      })
    ),
    Promise.all(
      facPinRows.map(async (pin) => {
        const evaluation = await evaluateFactionBgsAlerts(pin.faction_id, pin);
        return {
          id: pin.id,
          faction_id: Number(pin.faction_id),
          faction_name: pin.faction_name,
          system_count: Number(pin.system_count ?? 0),
          alert_conflicts: Boolean(pin.alert_conflicts),
          alert_expansion: Boolean(pin.alert_expansion),
          alert_retreat: Boolean(pin.alert_retreat),
          last_alerted_at: pin.last_alerted_at ?? null,
          faction_updated_at: pin.faction_updated_at ?? null,
          alerts: evaluation ? evaluation.alerts : [],
        };
      })
    ),
  ]);

  const canManageWebhook = hasPerm(ctx, 'manage_webhook');
  const squadronOut = {
    id: ctx.squadron.id,
    name: ctx.squadron.name,
    tag: ctx.squadron.tag,
    bio: ctx.squadron.bio,
    avatar_url: ctx.squadron.avatar_url,
    has_webhook: Boolean(ctx.squadron.discord_webhook_url),
    discord_tick_digest: Boolean(ctx.squadron.discord_tick_digest),
    ...(canManageWebhook ? { discord_webhook_url: ctx.squadron.discord_webhook_url } : {}),
    invite_token: ctx.squadron.invite_token,
    leader_user_id: ctx.squadron.leader_user_id,
    created_at: ctx.squadron.created_at,
    updated_at: ctx.squadron.updated_at,
  };

  return {
    squadron: squadronOut,
    ranks: rankRows.map((r) => ({
      id: r.id,
      name: r.name,
      priority: Number(r.priority),
      permissions: parsePermissions(r.permissions),
    })),
    members: memberRows.map((m) => ({
      user_id: m.user_id,
      username: m.username,
      rank_id: m.rank_id ?? null,
      rank_name: m.rank_name ?? null,
      is_leader: Number(m.user_id) === Number(ctx.squadron.leader_user_id),
      joined_at: m.joined_at,
    })),
    ops: opRows.map((o) => ({
      id: o.id,
      title: o.title,
      system_name: o.system_name,
      faction_name: o.faction_name || '',
      objective_type: o.objective_type,
      priority: o.priority,
      notes: o.notes || '',
      status: o.status,
      created_by_user_id: o.created_by_user_id ?? null,
      created_by_username: o.created_by_username ?? null,
      created_at: o.created_at,
      updated_at: o.updated_at,
    })),
    pinnedSystems,
    pinnedFactions,
    myPermissions: ctx.permissions,
    isLeader: ctx.isLeader,
  };
}

router.get('/api/squadrons/me', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) {
      return res.json({ squadron: null });
    }
    const snapshot = await fetchSquadronSnapshot(ctx);
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons', requireAuth, async (req, res) => {
  const existing = await loadUserSquadronContext(req.user.id).catch(() => null);
  if (existing) {
    return res
      .status(409)
      .json({ error: 'You are already in a squadron. Leave it before creating another.' });
  }

  const name = String(req.body?.name || '').trim();
  const tag = String(req.body?.tag || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 8);
  const bio = String(req.body?.bio || '')
    .trim()
    .slice(0, 500);

  if (name.length < 2 || name.length > 64) {
    return res.status(400).json({ error: 'Squadron name must be between 2 and 64 characters.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let squadronId = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const token = generateShortToken();
      try {
        const [ins] = await conn.query(
          `INSERT INTO squadrons (name, tag, bio, invite_token, leader_user_id)
           VALUES (?, ?, ?, ?, ?)`,
          [name, tag, bio, token, req.user.id]
        );
        squadronId = ins.insertId;
        break;
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY' && attempt < 9) continue;
        throw err;
      }
    }

    await conn.query(
      `INSERT INTO squadron_ranks (squadron_id, name, priority, permissions) VALUES (?, ?, ?, ?)`,
      [
        squadronId,
        'Officer',
        20,
        JSON.stringify(['manage_bio', 'manage_ops', 'rotate_invite', 'kick_members']),
      ]
    );
    await conn.query(
      `INSERT INTO squadron_ranks (squadron_id, name, priority, permissions) VALUES (?, ?, ?, ?)`,
      [squadronId, 'Pilot', 100, JSON.stringify([])]
    );
    await conn.query(
      `INSERT INTO squadron_members (squadron_id, user_id, rank_id) VALUES (?, ?, NULL)`,
      [squadronId, req.user.id]
    );

    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (err?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'You are already in a squadron.' });
    }
    return res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }

  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    const snapshot = await fetchSquadronSnapshot(ctx);
    res.status(201).json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/join', requireAuth, async (req, res) => {
  try {
    const existing = await loadUserSquadronContext(req.user.id);
    if (existing) {
      return res
        .status(409)
        .json({ error: 'You are already in a squadron. Leave it before joining another.' });
    }

    const token = String(req.body?.invite_token || '')
      .trim()
      .toLowerCase();
    if (!token || token.length > 12) {
      return res.status(400).json({ error: 'Enter a valid squadron invite token.' });
    }

    const [sqRows] = await pool.query(
      `SELECT id FROM squadrons WHERE invite_token = ? LIMIT 1`,
      [token]
    );
    if (!sqRows.length) {
      return res.status(404).json({ error: 'Invalid or expired squadron invite token.' });
    }
    const squadronId = sqRows[0].id;

    const [defaultRanks] = await pool.query(
      `SELECT id FROM squadron_ranks WHERE squadron_id = ? ORDER BY priority DESC, id DESC LIMIT 1`,
      [squadronId]
    );
    const defaultRankId = defaultRanks[0]?.id ?? null;

    await pool.query(
      `INSERT INTO squadron_members (squadron_id, user_id, rank_id) VALUES (?, ?, ?)`,
      [squadronId, req.user.id, defaultRankId]
    );

    const ctx = await loadUserSquadronContext(req.user.id);
    const snapshot = await fetchSquadronSnapshot(ctx);
    res.json(snapshot);
  } catch (err) {
    if (err?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'You are already in a squadron.' });
    }
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/leave', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) {
      return res.status(404).json({ error: 'You are not in a squadron.' });
    }

    if (ctx.isLeader) {
      const [countRows] = await pool.query(
        `SELECT COUNT(*) AS cnt FROM squadron_members WHERE squadron_id = ?`,
        [ctx.squadron.id]
      );
      if (Number(countRows[0]?.cnt ?? 0) > 1) {
        return res.status(400).json({
          error: 'Transfer leadership to another member before leaving, or disband the squadron.',
        });
      }
      await pool.query(`DELETE FROM squadrons WHERE id = ?`, [ctx.squadron.id]);
      return res.json({ ok: true, disbanded: true });
    }

    await pool.query(`DELETE FROM squadron_members WHERE squadron_id = ? AND user_id = ?`, [
      ctx.squadron.id,
      req.user.id,
    ]);
    res.json({ ok: true, disbanded: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/api/squadrons/me', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });

    const body = req.body || {};
    const updates = [];
    const params = [];

    if (Object.hasOwn(body, 'name')) {
      if (!ctx.isLeader) {
        return res.status(403).json({ error: 'Only the squadron leader can rename the squadron.' });
      }
      const nextName = String(body.name || '').trim();
      if (nextName.length < 2 || nextName.length > 64) {
        return res.status(400).json({ error: 'Squadron name must be between 2 and 64 characters.' });
      }
      updates.push('name = ?');
      params.push(nextName);
    }

    if (Object.hasOwn(body, 'tag')) {
      if (!hasPerm(ctx, 'manage_bio')) {
        return res.status(403).json({ error: 'Missing permission to edit squadron bio or tag.' });
      }
      const nextTag = String(body.tag || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 8);
      updates.push('tag = ?');
      params.push(nextTag);
    }

    if (Object.hasOwn(body, 'bio')) {
      if (!hasPerm(ctx, 'manage_bio')) {
        return res.status(403).json({ error: 'Missing permission to edit squadron bio.' });
      }
      const nextBio = String(body.bio ?? '')
        .trim()
        .slice(0, 500);
      updates.push('bio = ?');
      params.push(nextBio);
    }

    if (Object.hasOwn(body, 'avatar_url')) {
      if (!hasPerm(ctx, 'manage_avatar')) {
        return res.status(403).json({ error: 'Missing permission to edit squadron avatar.' });
      }
      const nextAvatar = String(body.avatar_url ?? '').trim();
      if (nextAvatar && !isValidCarrierImageUrl(nextAvatar)) {
        return res.status(400).json({ error: 'Avatar URL must be a valid https:// image URL.' });
      }
      updates.push('avatar_url = ?');
      params.push(nextAvatar);
    }

    if (Object.hasOwn(body, 'discord_webhook_url')) {
      if (!hasPerm(ctx, 'manage_webhook')) {
        return res
          .status(403)
          .json({ error: 'Missing permission to manage the squadron Discord webhook.' });
      }
      const nextWebhook = String(body.discord_webhook_url ?? '').trim();
      if (nextWebhook && !isValidDiscordWebhookUrl(nextWebhook)) {
        return res.status(400).json({
          error:
            'Discord webhook URL must match https://discord.com/api/webhooks/<id>/<token>.',
        });
      }
      updates.push('discord_webhook_url = ?');
      params.push(nextWebhook);
    }

    if (Object.hasOwn(body, 'discord_tick_digest')) {
      if (!hasPerm(ctx, 'manage_webhook')) {
        return res
          .status(403)
          .json({ error: 'Missing permission to manage the squadron Discord webhook.' });
      }
      updates.push('discord_tick_digest = ?');
      params.push(body.discord_tick_digest ? 1 : 0);
    }

    if (updates.length > 0) {
      params.push(ctx.squadron.id);
      await pool.query(`UPDATE squadrons SET ${updates.join(', ')} WHERE id = ?`, params);
    }

    const updatedCtx = await loadUserSquadronContext(req.user.id);
    const snapshot = await fetchSquadronSnapshot(updatedCtx);
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/rotate-token', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'rotate_invite')) {
      return res.status(403).json({ error: 'Missing permission to rotate invite token.' });
    }

    let nextToken = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = generateShortToken();
      try {
        await pool.query(`UPDATE squadrons SET invite_token = ? WHERE id = ?`, [
          candidate,
          ctx.squadron.id,
        ]);
        nextToken = candidate;
        break;
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY' && attempt < 9) continue;
        throw err;
      }
    }

    res.json({ invite_token: nextToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/ranks', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ranks')) {
      return res.status(403).json({ error: 'Missing permission to manage ranks.' });
    }

    const name = String(req.body?.name || '').trim();
    if (name.length < 1 || name.length > 32) {
      return res.status(400).json({ error: 'Rank name must be between 1 and 32 characters.' });
    }
    const priority = Math.max(1, Math.min(999, Number(req.body?.priority) || 50));
    const permissions = sanitizePermissions(req.body?.permissions);

    const [ins] = await pool.query(
      `INSERT INTO squadron_ranks (squadron_id, name, priority, permissions) VALUES (?, ?, ?, ?)`,
      [ctx.squadron.id, name, priority, JSON.stringify(permissions)]
    );

    res.status(201).json({
      rank: { id: ins.insertId, name, priority, permissions },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/api/squadrons/me/ranks/:rankId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ranks')) {
      return res.status(403).json({ error: 'Missing permission to manage ranks.' });
    }

    const rankId = Number(req.params.rankId);
    const [rows] = await pool.query(
      `SELECT id, name, priority, permissions FROM squadron_ranks WHERE id = ? AND squadron_id = ?`,
      [rankId, ctx.squadron.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Rank not found.' });

    const existing = rows[0];
    const name = Object.hasOwn(req.body || {}, 'name')
      ? String(req.body.name || '').trim()
      : existing.name;
    if (name.length < 1 || name.length > 32) {
      return res.status(400).json({ error: 'Rank name must be between 1 and 32 characters.' });
    }
    const priority = Object.hasOwn(req.body || {}, 'priority')
      ? Math.max(1, Math.min(999, Number(req.body.priority) || 50))
      : Number(existing.priority);
    const permissions = Object.hasOwn(req.body || {}, 'permissions')
      ? sanitizePermissions(req.body.permissions)
      : parsePermissions(existing.permissions);

    await pool.query(
      `UPDATE squadron_ranks SET name = ?, priority = ?, permissions = ? WHERE id = ? AND squadron_id = ?`,
      [name, priority, JSON.stringify(permissions), rankId, ctx.squadron.id]
    );

    res.json({ rank: { id: rankId, name, priority, permissions } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/squadrons/me/ranks/:rankId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ranks')) {
      return res.status(403).json({ error: 'Missing permission to manage ranks.' });
    }

    const rankId = Number(req.params.rankId);
    const [del] = await pool.query(
      `DELETE FROM squadron_ranks WHERE id = ? AND squadron_id = ?`,
      [rankId, ctx.squadron.id]
    );
    if (!del.affectedRows) return res.status(404).json({ error: 'Rank not found.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/api/squadrons/me/members/:userId/rank', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ranks')) {
      return res.status(403).json({ error: 'Missing permission to assign ranks.' });
    }

    const targetUserId = Number(req.params.userId);
    const rawRankId = req.body?.rank_id;
    let rankId = null;

    if (rawRankId !== null && rawRankId !== undefined && rawRankId !== '') {
      rankId = Number(rawRankId);
      const [rankRows] = await pool.query(
        `SELECT id FROM squadron_ranks WHERE id = ? AND squadron_id = ?`,
        [rankId, ctx.squadron.id]
      );
      if (!rankRows.length) return res.status(404).json({ error: 'Rank not found.' });
    }

    const [upd] = await pool.query(
      `UPDATE squadron_members SET rank_id = ? WHERE squadron_id = ? AND user_id = ?`,
      [rankId, ctx.squadron.id, targetUserId]
    );
    if (!upd.affectedRows) return res.status(404).json({ error: 'Member not found.' });

    const updatedCtx = await loadUserSquadronContext(req.user.id);
    const snapshot = await fetchSquadronSnapshot(updatedCtx);
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/squadrons/me/members/:userId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'kick_members')) {
      return res.status(403).json({ error: 'Missing permission to kick members.' });
    }

    const targetUserId = Number(req.params.userId);
    if (targetUserId === Number(req.user.id)) {
      return res.status(400).json({ error: 'Use Leave Squadron instead of kicking yourself.' });
    }
    if (targetUserId === Number(ctx.squadron.leader_user_id)) {
      return res.status(403).json({ error: 'The squadron leader cannot be kicked.' });
    }

    const [del] = await pool.query(
      `DELETE FROM squadron_members WHERE squadron_id = ? AND user_id = ?`,
      [ctx.squadron.id, targetUserId]
    );
    if (!del.affectedRows) return res.status(404).json({ error: 'Member not found.' });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/transfer-leader', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!ctx.isLeader) {
      return res.status(403).json({ error: 'Only the squadron leader can transfer leadership.' });
    }

    const targetUserId = Number(req.body?.target_user_id);
    if (!targetUserId || targetUserId === Number(req.user.id)) {
      return res.status(400).json({ error: 'Select another squadron member to promote.' });
    }

    const [memberRows] = await pool.query(
      `SELECT user_id FROM squadron_members WHERE squadron_id = ? AND user_id = ? LIMIT 1`,
      [ctx.squadron.id, targetUserId]
    );
    if (!memberRows.length) {
      return res.status(404).json({ error: 'Target commander is not in this squadron.' });
    }

    await pool.query(`UPDATE squadrons SET leader_user_id = ? WHERE id = ?`, [
      targetUserId,
      ctx.squadron.id,
    ]);

    const updatedCtx = await loadUserSquadronContext(req.user.id);
    const snapshot = await fetchSquadronSnapshot(updatedCtx);
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/squadrons/me', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!ctx.isLeader) {
      return res.status(403).json({ error: 'Only the squadron leader can disband the squadron.' });
    }
    await pool.query(`DELETE FROM squadrons WHERE id = ?`, [ctx.squadron.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/ops', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to create BGS operations.' });
    }

    const title = String(req.body?.title || '').trim().slice(0, 120);
    const systemName = String(req.body?.system_name || '').trim().slice(0, 128);
    const factionName = String(req.body?.faction_name || '').trim().slice(0, 128);
    const objectiveType = OBJECTIVE_TYPES.has(req.body?.objective_type)
      ? req.body.objective_type
      : 'influence';
    const priority = OP_PRIORITIES.has(req.body?.priority) ? req.body.priority : 'normal';
    const notes = String(req.body?.notes || '').trim().slice(0, 500);

    if (!title || !systemName) {
      return res.status(400).json({ error: 'Title and target system name are required.' });
    }

    const [ins] = await pool.query(
      `INSERT INTO squadron_bgs_ops
         (squadron_id, title, system_name, faction_name, objective_type, priority, notes, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [ctx.squadron.id, title, systemName, factionName, objectiveType, priority, notes, req.user.id]
    );

    const [rows] = await pool.query(
      `SELECT o.*, u.username AS created_by_username
         FROM squadron_bgs_ops o
         LEFT JOIN users u ON u.id = o.created_by_user_id
        WHERE o.id = ?`,
      [ins.insertId]
    );
    const createdOp = rows[0];

    let discord = null;
    if (req.body?.notify_discord && ctx.squadron.discord_webhook_url) {
      const origin = getPublicOrigin(req);
      const embed = buildBgsOpEmbed(createdOp, ctx.squadron, req.user.username, origin);
      discord = await sendSquadronDiscord(ctx.squadron.discord_webhook_url, ctx.squadron, embed);
    }

    res.status(201).json({ data: createdOp, discord });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/api/squadrons/me/ops/:opId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to update BGS operations.' });
    }

    const opId = Number(req.params.opId);
    const [rows] = await pool.query(
      `SELECT * FROM squadron_bgs_ops WHERE id = ? AND squadron_id = ?`,
      [opId, ctx.squadron.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Operation not found.' });

    const cur = rows[0];
    const body = req.body || {};
    const status = OP_STATUSES.has(body.status) ? body.status : cur.status;
    const priority = OP_PRIORITIES.has(body.priority) ? body.priority : cur.priority;
    const title = Object.hasOwn(body, 'title')
      ? String(body.title || '').trim().slice(0, 120) || cur.title
      : cur.title;
    const notes = Object.hasOwn(body, 'notes')
      ? String(body.notes ?? '').trim().slice(0, 500)
      : cur.notes;

    await pool.query(
      `UPDATE squadron_bgs_ops SET title = ?, priority = ?, notes = ?, status = ? WHERE id = ? AND squadron_id = ?`,
      [title, priority, notes, status, opId, ctx.squadron.id]
    );

    const [updatedRows] = await pool.query(
      `SELECT o.*, u.username AS created_by_username
         FROM squadron_bgs_ops o
         LEFT JOIN users u ON u.id = o.created_by_user_id
        WHERE o.id = ?`,
      [opId]
    );
    res.json({ data: updatedRows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/ops/:opId/dispatch', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops') && !hasPerm(ctx, 'manage_webhook')) {
      return res.status(403).json({ error: 'Missing permission to dispatch BGS operations.' });
    }
    if (!ctx.squadron.discord_webhook_url) {
      return res.status(400).json({ error: 'No squadron Discord webhook is configured.' });
    }

    const opId = Number(req.params.opId);
    const [rows] = await pool.query(
      `SELECT * FROM squadron_bgs_ops WHERE id = ? AND squadron_id = ?`,
      [opId, ctx.squadron.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Operation not found.' });

    const origin = getPublicOrigin(req);
    const embed = buildBgsOpEmbed(rows[0], ctx.squadron, req.user.username, origin);
    const result = await sendSquadronDiscord(ctx.squadron.discord_webhook_url, ctx.squadron, embed);
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/squadrons/me/ops/:opId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to delete BGS operations.' });
    }

    const opId = Number(req.params.opId);
    const [del] = await pool.query(
      `DELETE FROM squadron_bgs_ops WHERE id = ? AND squadron_id = ?`,
      [opId, ctx.squadron.id]
    );
    if (!del.affectedRows) return res.status(404).json({ error: 'Operation not found.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/discord/tick-report', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops') && !hasPerm(ctx, 'manage_webhook')) {
      return res.status(403).json({ error: 'Missing permission to send the BGS tick report.' });
    }
    const origin = getPublicOrigin(req);
    const result = await dispatchSquadronTickDigest(ctx.squadron, origin, null);
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/discord/test', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_webhook')) {
      return res.status(403).json({ error: 'Missing permission to manage the Discord webhook.' });
    }
    const url = String(req.body?.webhook_url || ctx.squadron.discord_webhook_url || '').trim();
    if (!url) return res.status(400).json({ error: 'Provide a Discord webhook URL first.' });

    const origin = getPublicOrigin(req);
    const embed = {
      title: `Squadron Ops Link Verified — ${ctx.squadron.name}`,
      description: 'Discord BGS Operations dispatch is online for this squadron.',
      url: `${origin}/dashboard`,
      color: 0x22c55e,
      footer: { text: `Tested by CMDR ${req.user.username}` },
      timestamp: new Date().toISOString(),
    };
    const result = await sendSquadronDiscord(url, ctx.squadron, embed);
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/pinned-systems', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to pin BGS systems.' });
    }

    const rawAddr = req.body?.system_address ? String(req.body.system_address).trim() : '';
    const rawSystem = String(req.body?.system_name || '').trim();
    if (!rawAddr && !rawSystem) {
      return res.status(400).json({ error: 'Select or enter a star system to pin.' });
    }

    const [sysRows] = await pool.query(
      rawAddr
        ? `SELECT system_address, name FROM systems WHERE system_address = ? LIMIT 1`
        : `SELECT system_address, name FROM systems WHERE name = ? LIMIT 1`,
      [rawAddr || rawSystem]
    );
    if (!sysRows.length) {
      return res.status(404).json({
        error: `System "${rawSystem || rawAddr}" was not found in BGS telemetry yet.`,
      });
    }

    const sys = sysRows[0];
    const watchedFaction = String(req.body?.watched_faction || '').trim().slice(0, 128);
    const alertConflicts = req.body?.alert_conflicts !== false ? 1 : 0;
    const alertExpansion = req.body?.alert_expansion !== false ? 1 : 0;
    const alertRetreat = req.body?.alert_retreat !== false ? 1 : 0;

    await pool.query(
      `INSERT INTO squadron_pinned_systems
         (squadron_id, system_address, system_name, watched_faction, alert_conflicts, alert_expansion, alert_retreat, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         system_name = VALUES(system_name),
         watched_faction = VALUES(watched_faction),
         alert_conflicts = VALUES(alert_conflicts),
         alert_expansion = VALUES(alert_expansion),
         alert_retreat = VALUES(alert_retreat),
         last_alert_hash = ''`,
      [
        ctx.squadron.id,
        sys.system_address,
        sys.name,
        watchedFaction,
        alertConflicts,
        alertExpansion,
        alertRetreat,
        req.user.id,
      ]
    );

    invalidatePinnedSystemsCache();
    const snapshot = await fetchSquadronSnapshot(ctx);
    res.status(201).json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/pinned-systems/:pinId/dispatch', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops') && !hasPerm(ctx, 'manage_webhook')) {
      return res.status(403).json({ error: 'Missing permission to dispatch pinned system alerts.' });
    }
    if (!ctx.squadron.discord_webhook_url) {
      return res.status(400).json({ error: 'No squadron Discord webhook is configured.' });
    }

    const pinId = Number(req.params.pinId);
    const [pinRows] = await pool.query(
      `SELECT * FROM squadron_pinned_systems WHERE id = ? AND squadron_id = ? LIMIT 1`,
      [pinId, ctx.squadron.id]
    );
    if (!pinRows.length) return res.status(404).json({ error: 'Pinned system not found.' });

    const pin = pinRows[0];
    const evaluation = await evaluateSystemBgsAlerts(pin.system_address, pin.watched_faction, pin);
    if (!evaluation) return res.status(404).json({ error: 'System data not found.' });

    const origin = getPublicOrigin(req);
    const embed = buildPinnedSystemAlertEmbed(ctx.squadron, pin, evaluation, origin);
    const result = await sendSquadronDiscord(
      ctx.squadron.discord_webhook_url,
      ctx.squadron,
      embed
    );
    if (!result.ok) return res.status(502).json({ error: result.error });

    await pool.query(
      `UPDATE squadron_pinned_systems
          SET last_alert_hash = ?, last_alerted_at = NOW(3)
        WHERE id = ?`,
      [evaluation.alertHash, pin.id]
    );

    res.json({ ok: true, alertCount: evaluation.alerts.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/squadrons/me/pinned-systems/:pinId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to unpin systems.' });
    }

    const pinId = Number(req.params.pinId);
    const [del] = await pool.query(
      `DELETE FROM squadron_pinned_systems WHERE id = ? AND squadron_id = ?`,
      [pinId, ctx.squadron.id]
    );
    if (!del.affectedRows) return res.status(404).json({ error: 'Pinned system not found.' });
    invalidatePinnedSystemsCache();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/pinned-factions', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to pin factions.' });
    }

    const rawId = Number(req.body?.faction_id);
    const rawName = String(req.body?.faction_name || '').trim();
    if (!rawId && !rawName) {
      return res.status(400).json({ error: 'Select a minor faction to pin.' });
    }

    const [facRows] = await pool.query(
      rawId
        ? `SELECT id, name FROM factions WHERE id = ? LIMIT 1`
        : `SELECT id, name FROM factions WHERE name = ? LIMIT 1`,
      [rawId || rawName]
    );
    if (!facRows.length) {
      return res.status(404).json({ error: 'Minor faction not found in BGS telemetry yet.' });
    }

    const fac = facRows[0];
    const alertConflicts = req.body?.alert_conflicts !== false ? 1 : 0;
    const alertExpansion = req.body?.alert_expansion !== false ? 1 : 0;
    const alertRetreat = req.body?.alert_retreat !== false ? 1 : 0;

    await pool.query(
      `INSERT INTO squadron_pinned_factions
         (squadron_id, faction_id, faction_name, alert_conflicts, alert_expansion, alert_retreat, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         faction_name = VALUES(faction_name),
         alert_conflicts = VALUES(alert_conflicts),
         alert_expansion = VALUES(alert_expansion),
         alert_retreat = VALUES(alert_retreat),
         last_alert_hash = ''`,
      [ctx.squadron.id, fac.id, fac.name, alertConflicts, alertExpansion, alertRetreat, req.user.id]
    );

    invalidatePinnedSystemsCache();
    const snapshot = await fetchSquadronSnapshot(ctx);
    res.status(201).json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/squadrons/me/pinned-factions/:pinId/dispatch', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops') && !hasPerm(ctx, 'manage_webhook')) {
      return res.status(403).json({ error: 'Missing permission to dispatch pinned faction alerts.' });
    }
    if (!ctx.squadron.discord_webhook_url) {
      return res.status(400).json({ error: 'No squadron Discord webhook is configured.' });
    }

    const pinId = Number(req.params.pinId);
    const [pinRows] = await pool.query(
      `SELECT * FROM squadron_pinned_factions WHERE id = ? AND squadron_id = ? LIMIT 1`,
      [pinId, ctx.squadron.id]
    );
    if (!pinRows.length) return res.status(404).json({ error: 'Pinned faction not found.' });

    const pin = pinRows[0];
    const evaluation = await evaluateFactionBgsAlerts(pin.faction_id, pin);
    if (!evaluation) return res.status(404).json({ error: 'Faction data not found.' });

    const origin = getPublicOrigin(req);
    const embed = buildPinnedFactionAlertEmbed(ctx.squadron, pin, evaluation, origin);
    const result = await sendSquadronDiscord(
      ctx.squadron.discord_webhook_url,
      ctx.squadron,
      embed
    );
    if (!result.ok) return res.status(502).json({ error: result.error });

    await pool.query(
      `UPDATE squadron_pinned_factions
          SET last_alert_hash = ?, last_alerted_at = NOW(3)
        WHERE id = ?`,
      [evaluation.alertHash, pin.id]
    );

    res.json({ ok: true, alertCount: evaluation.alerts.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/api/squadrons/me/pinned-factions/:pinId', requireAuth, async (req, res) => {
  try {
    const ctx = await loadUserSquadronContext(req.user.id);
    if (!ctx) return res.status(404).json({ error: 'You are not in a squadron.' });
    if (!hasPerm(ctx, 'manage_ops')) {
      return res.status(403).json({ error: 'Missing permission to unpin factions.' });
    }

    const pinId = Number(req.params.pinId);
    const [del] = await pool.query(
      `DELETE FROM squadron_pinned_factions WHERE id = ? AND squadron_id = ?`,
      [pinId, ctx.squadron.id]
    );
    if (!del.affectedRows) return res.status(404).json({ error: 'Pinned faction not found.' });
    invalidatePinnedSystemsCache();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
