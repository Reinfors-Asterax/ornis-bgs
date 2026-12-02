import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from './db.js';

const scryptAsync = promisify(crypto.scrypt);

const SESSION_COOKIE = 'ornis_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const ASTERLYTH_BASE_URL =
  (process.env.ASTERLYTH_BASE_URL ?? 'https://asterlyth.asterax.xyz').replace(/\/+$/, '');
export const ASTERLYTH_SITE_KEY =
  process.env.ASTERLYTH_SITE_KEY ?? 'asterlyth_pk_FpBnEkex6qHp_-Zl13UZwvDD';

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !/^[a-f0-9]{128}$/i.test(keyHex)) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (keyBuf.length !== 64) return false;
  const derived = await scryptAsync(password, salt, keyBuf.length);
  return crypto.timingSafeEqual(keyBuf, derived);
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRecoveryKey() {
  const bytes = crypto.randomBytes(16);
  let raw = '';
  for (let i = 0; i < 16; i += 1) {
    raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  }
  return `ORNIS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

export function normalizeRecoveryKey(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function setSessionCookie(req, res, rawToken) {
  const isSecure =
    req.secure ||
    req.get('x-forwarded-proto') === 'https' ||
    process.env.NODE_ENV === 'production';
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req, res) {
  const isSecure =
    req.secure ||
    req.get('x-forwarded-proto') === 'https' ||
    process.env.NODE_ENV === 'production';
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export async function createSession(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
    [tokenHash, userId, expiresAt]
  );
  return rawToken;
}

export async function deleteSession(rawToken) {
  if (!rawToken) return;
  await pool.query('DELETE FROM sessions WHERE token_hash = ?', [sha256Hex(rawToken)]);
}

export async function getSessionUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return null;

  const tokenHash = sha256Hex(rawToken);
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.asterlyth_status, u.created_at
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()
     LIMIT 1`,
    [tokenHash]
  );
  if (rows.length === 0) return null;
  return {
    id: Number(rows[0].id),
    username: String(rows[0].username),
    asterlyth_status: String(rows[0].asterlyth_status),
    created_at: rows[0].created_at,
  };
}

export async function requireAuth(req, res, next) {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    req.user = user;
    next();
  } catch (err) {
    console.error('[Auth] Session lookup error:', err.message);
    res.status(500).json({ error: 'Authentication check failed' });
  }
}

export async function verifyAsterlythToken(submittedToken, username) {
  const apiKey = process.env.ASTERLYTH_API_KEY;
  if (!apiKey) {
    return {
      ok: false,
      statusCode: 503,
      error: 'ASTERLYTH_API_KEY is not configured on the server',
    };
  }

  if (!submittedToken || typeof submittedToken !== 'string' || submittedToken.trim().length < 8) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Please complete the ASTERLYTH verification widget before signing up.',
    };
  }

  const userIdHash = sha256Hex(String(username).trim().toLowerCase());

  try {
    const res = await fetch(`${ASTERLYTH_BASE_URL}/api/v1/siteverify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: submittedToken.trim(),
        userId: userIdHash,
      }),
      signal: AbortSignal.timeout(10000),
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.valid || data.status === 'blocked') {
      return {
        ok: false,
        statusCode: 403,
        status: data.status ?? 'blocked',
        error: 'Verification failed or blocked by ASTERLYTH anti-alt/bot protection.',
      };
    }

    if (data.status === 'review') {
      console.warn(`[ASTERLYTH] Signup flagged for review: username=${username}`);
      if (process.env.ASTERLYTH_ALLOW_REVIEW !== 'true') {
        return {
          ok: false,
          statusCode: 403,
          status: 'review',
          error:
            'Your connection was flagged for additional review by ASTERLYTH (VPN/proxy or suspicious network). Please disable VPN and try again.',
        };
      }
      return { ok: true, status: 'review' };
    }

    if (data.status === 'passed') {
      return { ok: true, status: 'passed' };
    }

    return {
      ok: false,
      statusCode: 403,
      error: 'Unexpected ASTERLYTH verification response.',
    };
  } catch (err) {
    console.error('[ASTERLYTH] Verification request error:', err.message);
    return {
      ok: false,
      statusCode: 502,
      error: 'Could not reach ASTERLYTH verification service. Please try again.',
    };
  }
}
