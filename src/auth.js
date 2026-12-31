// Senhas com scrypt (crypto nativo) e sessões por cookie HttpOnly.
const crypto = require('node:crypto');
const db = require('./db');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored).split(':');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

function createSession(shopId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, shop_id, expires_at) VALUES (?, ?, ?)').run(token, shopId, expires);
  return token;
}

function shopFromRequest(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)mh_session=([a-f0-9]+)/);
  if (!match) return null;
  const row = db.prepare(
    `SELECT s.* FROM sessions se JOIN shops s ON s.id = se.shop_id
     WHERE se.token = ? AND se.expires_at > datetime('now')`
  ).get(match[1]);
  return row || null;
}

function destroySession(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)mh_session=([a-f0-9]+)/);
  if (match) db.prepare('DELETE FROM sessions WHERE token = ?').run(match[1]);
}

function sessionCookie(token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `mh_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax${secure}`;
}

module.exports = { hashPassword, verifyPassword, createSession, shopFromRequest, destroySession, sessionCookie };
