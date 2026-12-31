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

// Sessão do dono da barbearia (30 dias). Com { support: true } vira a sessão
// de suporte do administrador: curta (2h) e somente leitura no painel.
function createSession(shopId, { hours = 30 * 24, support = false } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token, shop_id, expires_at, support) VALUES (?, ?, ?, ?)')
    .run(token, shopId, expires, support ? 1 : 0);
  return token;
}

function cookieValue(req, name) {
  const match = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]+)`));
  return match ? match[1] : null;
}

function shopFromRequest(req) {
  const token = cookieValue(req, 'mh_session');
  if (!token) return null;
  const row = db.prepare(
    `SELECT s.*, se.support AS _support FROM sessions se JOIN shops s ON s.id = se.shop_id
     WHERE se.token = ? AND se.expires_at > datetime('now')`
  ).get(token);
  return row || null;
}

function destroySession(req) {
  const token = cookieValue(req, 'mh_session');
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

function sessionCookie(token, maxAgeSeconds = 30 * 24 * 3600) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `mh_session=${token}; HttpOnly; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${secure}`;
}

// ---------- administrador (dono do SaaS) ----------
// A senha vem da variável de ambiente ADMIN_PASSWORD — nunca do código.
// Sem a variável (ou com senha curta demais), o painel fica desabilitado.
const ADMIN_SESSION_HOURS = 12;
function adminEnabled() {
  const pw = process.env.ADMIN_PASSWORD || '';
  return pw.length >= 8;
}
function verifyAdminPassword(candidate) {
  if (!adminEnabled()) return false;
  // compara hashes de tamanho fixo, em tempo constante
  const a = crypto.createHash('sha256').update(String(candidate ?? '')).digest();
  const b = crypto.createHash('sha256').update(process.env.ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function createAdminSession() {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + ADMIN_SESSION_HOURS * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO admin_sessions (token, expires_at) VALUES (?, ?)').run(token, expires);
  return token;
}
function isAdminRequest(req) {
  if (!adminEnabled()) return false;
  const token = cookieValue(req, 'mh_admin');
  if (!token) return false;
  return !!db.prepare(
    "SELECT token FROM admin_sessions WHERE token = ? AND expires_at > datetime('now')"
  ).get(token);
}
function destroyAdminSession(req) {
  const token = cookieValue(req, 'mh_admin');
  if (token) db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
}
function adminCookie(token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `mh_admin=${token}; HttpOnly; Path=/; Max-Age=${ADMIN_SESSION_HOURS * 3600}; SameSite=Lax${secure}`;
}

module.exports = {
  hashPassword, verifyPassword, createSession, shopFromRequest, destroySession, sessionCookie,
  adminEnabled, verifyAdminPassword, createAdminSession, isAdminRequest,
  destroyAdminSession, adminCookie,
};
