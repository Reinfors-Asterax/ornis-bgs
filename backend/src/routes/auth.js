import crypto from 'node:crypto';
import { Router } from 'express';
import { pool } from '../db.js';
import { setPublicCache } from '../lib/http.js';
import {
  ASTERLYTH_BASE_URL,
  ASTERLYTH_SITE_KEY,
  clearSessionCookie,
  createSession,
  deleteSession,
  generateRecoveryKey,
  getSessionUser,
  hashPassword,
  normalizeRecoveryKey,
  parseCookies,
  requireAuth,
  setSessionCookie,
  sha256Hex,
  verifyAsterlythToken,
  verifyPassword,
} from '../auth.js';

const router = Router();

const USERNAME_RE = /^[a-zA-Z0-9 _.-]{3,32}$/;

// Tighter per-IP rate limiter for credential & recovery endpoints (15 req / 15 min)
const authBuckets = new Map();
const AUTH_RATE_LIMIT = 15;
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
// Precomputed dummy scrypt hash to prevent timing-based username enumeration on login
const DUMMY_PASSWORD_HASH =
  '00000000000000000000000000000000:' + '0'.repeat(128);

function authRateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = authBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + AUTH_RATE_WINDOW_MS };
    if (authBuckets.size > 5000) authBuckets.clear();
    authBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > AUTH_RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many authentication attempts. Please wait and try again.' });
    return;
  }
  next();
}

router.get('/api/auth/config', (_req, res) => {
  setPublicCache(res, 300, 600);
  res.json({
    asterlythBaseUrl: ASTERLYTH_BASE_URL,
    asterlythSiteKey: ASTERLYTH_SITE_KEY,
  });
});

router.get('/api/auth/me', async (req, res) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.json({ user: null, claims: [] });
      return;
    }
    const [claims] = await pool.query(
      `SELECT cc.market_id, cc.callsign, cc.status, cc.verified_via, cc.challenge_commodity,
              cc.challenge_price, cc.verified_at, s.name AS system_name
       FROM carrier_claims cc
       LEFT JOIN stations st ON st.market_id = cc.market_id
       LEFT JOIN systems s ON s.system_address = st.system_address
       WHERE cc.user_id = ?
       ORDER BY cc.created_at DESC`,
      [user.id]
    );
    res.json({
      user,
      claims: claims.map((c) => ({
        ...c,
        verified_via: c.verified_via || 'legacy',
        challenge_price: Number(c.challenge_price),
      })),
    });
  } catch (err) {
    console.error('[API] /api/auth/me error:', err.message);
    res.status(500).json({ error: 'Failed to load session' });
  }
});

let recoveryTablesReady = false;
async function ensureRecoveryTables() {
  if (recoveryTablesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_recovery_keys (
      user_id INT UNSIGNED NOT NULL,
      key_hash CHAR(64) NOT NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (user_id),
      UNIQUE KEY uq_recovery_key_hash (key_hash),
      CONSTRAINT fk_recovery_keys_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carrier_recovery_challenges (
      id CHAR(32) NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      market_id BIGINT UNSIGNED NOT NULL,
      callsign VARCHAR(128) NOT NULL,
      challenge_commodity VARCHAR(64) NOT NULL,
      challenge_price INT UNSIGNED NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      KEY idx_carrier_recovery_expires (expires_at),
      CONSTRAINT fk_carrier_recovery_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE,
      CONSTRAINT fk_carrier_recovery_station
        FOREIGN KEY (market_id) REFERENCES stations (market_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  recoveryTablesReady = true;
}

async function issueRecoveryKey(userId) {
  await ensureRecoveryTables();
  const recoveryKey = generateRecoveryKey();
  const keyHash = sha256Hex(normalizeRecoveryKey(recoveryKey));
  await pool.query(
    `INSERT INTO user_recovery_keys (user_id, key_hash)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE key_hash = VALUES(key_hash), updated_at = UTC_TIMESTAMP(3)`,
    [userId, keyHash]
  );
  return recoveryKey;
}

router.post('/api/auth/signup', async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const asterlythToken =
    typeof req.body?.asterlythToken === 'string' ? req.body.asterlythToken.trim() : '';
  const acceptedTerms = req.body?.acceptedTerms === true;

  if (!acceptedTerms) {
    res.status(400).json({ error: 'You must accept the Terms of Use and Privacy Policy.' });
    return;
  }

  if (!USERNAME_RE.test(username)) {
    res.status(400).json({
      error: 'CMDR name must be 3–32 characters (letters, numbers, spaces, _, ., -).',
    });
    return;
  }
  if (password.length < 8 || password.length > 128) {
    res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
    return;
  }

  try {
    const [existing] = await pool.query('SELECT 1 FROM users WHERE username = ? LIMIT 1', [
      username,
    ]);
    if (existing.length > 0) {
      res.status(409).json({
        error: 'That CMDR name is already registered. Please switch to Sign in instead.',
      });
      return;
    }

    const check = await verifyAsterlythToken(asterlythToken, username);
    if (!check.ok) {
      res.status(check.statusCode ?? 403).json({ error: check.error, status: check.status });
      return;
    }

    const passwordHash = await hashPassword(password);
    const [result] = await pool.query(
      'INSERT INTO users (username, password_hash, asterlyth_status) VALUES (?, ?, ?)',
      [username, passwordHash, check.status ?? 'passed']
    );
    const userId = Number(result.insertId);
    const [rawToken, recoveryKey] = await Promise.all([
      createSession(userId),
      issueRecoveryKey(userId),
    ]);
    setSessionCookie(req, res, rawToken);
    res.status(201).json({
      user: { id: userId, username, asterlyth_status: check.status ?? 'passed' },
      recoveryKey,
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      res.status(409).json({ error: 'That CMDR name is already registered.' });
      return;
    }
    console.error('[API] /api/auth/signup error:', err.message);
    res.status(500).json({ error: 'Failed to create account' });
  }
});

router.post('/api/auth/recovery-key/regenerate', requireAuth, async (req, res) => {
  try {
    const recoveryKey = await issueRecoveryKey(req.user.id);
    res.json({ recoveryKey });
  } catch (err) {
    console.error('[API] /api/auth/recovery-key/regenerate error:', err.message);
    res.status(500).json({ error: 'Failed to generate recovery key' });
  }
});

router.post('/api/auth/recover/key', authRateLimit, async (req, res) => {
  const rawKey = typeof req.body?.recoveryKey === 'string' ? req.body.recoveryKey.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const normalized = normalizeRecoveryKey(rawKey);

  if (normalized.length < 16) {
    res.status(400).json({ error: 'Enter a valid Ornis Recovery Key (e.g. ORNIS-XXXX-XXXX-XXXX-XXXX).' });
    return;
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    res.status(400).json({ error: 'New password must be between 8 and 128 characters.' });
    return;
  }

  try {
    await ensureRecoveryTables();
    const keyHash = sha256Hex(normalized);
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.asterlyth_status
       FROM user_recovery_keys rk
       INNER JOIN users u ON u.id = rk.user_id
       WHERE rk.key_hash = ?
       LIMIT 1`,
      [keyHash]
    );
    if (rows.length === 0) {
      res.status(401).json({ error: 'Invalid or already used Recovery Key.' });
      return;
    }

    const user = rows[0];
    const userId = Number(user.id);
    const newHash = await hashPassword(newPassword);

    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
    await pool.query('DELETE FROM sessions WHERE user_id = ?', [userId]);

    const [rawToken, nextRecoveryKey] = await Promise.all([
      createSession(userId),
      issueRecoveryKey(userId),
    ]);
    setSessionCookie(req, res, rawToken);

    res.json({
      user: {
        id: userId,
        username: String(user.username),
        asterlyth_status: String(user.asterlyth_status),
      },
      recoveryKey: nextRecoveryKey,
    });
  } catch (err) {
    console.error('[API] /api/auth/recover/key error:', err.message);
    res.status(500).json({ error: 'Account recovery failed' });
  }
});

router.post('/api/auth/recover/carrier/start', authRateLimit, async (req, res) => {
  const callsign = typeof req.body?.callsign === 'string' ? req.body.callsign.trim().toUpperCase() : '';
  if (!callsign || callsign.length < 3 || callsign.length > 32) {
    res.status(400).json({ error: 'Enter your Fleet Carrier callsign (e.g. K4V-91B).' });
    return;
  }

  try {
    await ensureRecoveryTables();
    const [rows] = await pool.query(
      `SELECT cc.market_id, cc.user_id, COALESCE(st.name, cc.callsign) AS callsign
       FROM carrier_claims cc
       LEFT JOIN stations st ON st.market_id = cc.market_id
       WHERE cc.status = 'verified' AND cc.verified_via = 'edmc'
         AND (UPPER(cc.callsign) = ? OR UPPER(st.name) = ?)
       LIMIT 1`,
      [callsign, callsign]
    );
    if (rows.length === 0) {
      res.status(404).json({
        error: 'No verified Fleet Carrier account found for that callsign.',
      });
      return;
    }

    const claim = rows[0];
    const recoveryId = crypto.randomBytes(16).toString('hex');
    const challengeCommodity = 'biowaste';
    const challengePrice = 2101 + Math.floor(Math.random() * 799);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    await pool.query(
      'DELETE FROM carrier_recovery_challenges WHERE expires_at <= UTC_TIMESTAMP() OR market_id = ?',
      [String(claim.market_id)]
    );
    await pool.query(
      `INSERT INTO carrier_recovery_challenges
         (id, user_id, market_id, callsign, challenge_commodity, challenge_price, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        recoveryId,
        Number(claim.user_id),
        String(claim.market_id),
        claim.callsign,
        challengeCommodity,
        challengePrice,
        expiresAt,
      ]
    );

    res.status(201).json({
      recoveryId,
      callsign: claim.callsign,
      challenge_commodity: challengeCommodity,
      challenge_price: challengePrice,
      expires_at: expiresAt,
    });
  } catch (err) {
    console.error('[API] /api/auth/recover/carrier/start error:', err.message);
    res.status(500).json({ error: 'Failed to start carrier recovery challenge' });
  }
});

router.post('/api/auth/recover/carrier/complete', authRateLimit, async (req, res) => {
  const recoveryId = typeof req.body?.recoveryId === 'string' ? req.body.recoveryId.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!/^[a-f0-9]{32}$/i.test(recoveryId)) {
    res.status(400).json({ error: 'Invalid recovery challenge ID.' });
    return;
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    res.status(400).json({ error: 'New password must be between 8 and 128 characters.' });
    return;
  }

  try {
    await ensureRecoveryTables();
    const [challenges] = await pool.query(
      `SELECT crc.*, u.username, u.asterlyth_status
       FROM carrier_recovery_challenges crc
       INNER JOIN users u ON u.id = crc.user_id
       WHERE crc.id = ? AND crc.expires_at > UTC_TIMESTAMP()
       LIMIT 1`,
      [recoveryId]
    );
    if (challenges.length === 0) {
      res.status(404).json({ error: 'Recovery challenge expired or not found. Start a new one.' });
      return;
    }

    const ch = challenges[0];
    const [match] = await pool.query(
      `SELECT 1
       FROM station_markets sm
       INNER JOIN commodities c ON c.id = sm.commodity_id
       WHERE sm.market_id = ?
         AND c.symbol = ?
         AND (sm.buy_price = ? OR sm.sell_price = ?)
       LIMIT 1`,
      [ch.market_id, ch.challenge_commodity, ch.challenge_price, ch.challenge_price]
    );

    if (match.length === 0) {
      res.status(400).json({
        error: `EDDN hasn't reported ${ch.challenge_commodity} at ${ch.challenge_price} Cr on ${ch.callsign} yet. Open your carrier market in-game with EDMC/EDDiscovery running, then try again.`,
      });
      return;
    }

    const userId = Number(ch.user_id);
    const newHash = await hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
    await pool.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM carrier_recovery_challenges WHERE id = ?', [recoveryId]);

    const [rawToken, nextRecoveryKey] = await Promise.all([
      createSession(userId),
      issueRecoveryKey(userId),
    ]);
    setSessionCookie(req, res, rawToken);

    res.json({
      user: {
        id: userId,
        username: String(ch.username),
        asterlyth_status: String(ch.asterlyth_status),
      },
      recoveryKey: nextRecoveryKey,
    });
  } catch (err) {
    console.error('[API] /api/auth/recover/carrier/complete error:', err.message);
    res.status(500).json({ error: 'Carrier recovery verification failed' });
  }
});

router.post('/api/auth/login', authRateLimit, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  try {
    const [rows] = await pool.query(
      'SELECT id, username, password_hash, asterlyth_status FROM users WHERE username = ? LIMIT 1',
      [username]
    );
    if (rows.length === 0) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH).catch(() => {});
      res.status(401).json({ error: 'Invalid CMDR name or password.' });
      return;
    }
    const user = rows[0];
    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      res.status(401).json({ error: 'Invalid CMDR name or password.' });
      return;
    }

    const rawToken = await createSession(Number(user.id));
    setSessionCookie(req, res, rawToken);
    res.json({
      user: {
        id: Number(user.id),
        username: String(user.username),
        asterlyth_status: String(user.asterlyth_status),
      },
    });
  } catch (err) {
    console.error('[API] /api/auth/login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

router.post('/api/auth/logout', async (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    await deleteSession(cookies.ornis_session);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] /api/auth/logout error:', err.message);
    res.status(500).json({ error: 'Logout failed' });
  }
});

router.delete('/api/auth/account', requireAuth, async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) {
    res.status(400).json({ error: 'Password confirmation is required to delete your account.' });
    return;
  }

  try {
    const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ? LIMIT 1', [
      req.user.id,
    ]);
    if (rows.length === 0) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    const ok = await verifyPassword(password, rows[0].password_hash);
    if (!ok) {
      res.status(401).json({ error: 'Incorrect password.' });
      return;
    }

    await pool.query('DELETE FROM users WHERE id = ?', [req.user.id]);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] /api/auth/account DELETE error:', err.message);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

export default router;
