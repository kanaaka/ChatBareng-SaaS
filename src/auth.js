const jwt = require('jsonwebtoken')
const bcrypt = require('bcryptjs')
const crypto = require('crypto')
const config = require('./config')
// v4.6.29 — token revocation (jti blacklist + tokenVersion)
const tokenRevocation = require('./services/tokenRevocation')

function signToken(payload) {
  // v4.6.29 — setiap token dapat jti unik (untuk logout per-device)
  // + tokenVersion user (untuk logout semua device).
  const withJti = {
    ...payload,
    jti: payload.jti || crypto.randomUUID(),
  }
  return jwt.sign(withJti, config.jwtSecret, { expiresIn: config.jwtExpiry })
}

// v3.0 — short-lived token (impersonate superadmin → view-as tenant)
function signShortToken(payload, expiresIn = '30m') {
  return jwt.sign(payload, config.jwtSecret, { expiresIn })
}

function verifyToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwtSecret)
    // v4.6.29 — cek blacklist jti (logout per-device). Sync, tanpa DB.
    if (decoded && decoded.jti && tokenRevocation.isTokenRevoked(decoded.jti)) {
      return null
    }
    return decoded
  } catch {
    return null
  }
}

/**
 * v4.6.29 — verifikasi penuh: jwt + jti blacklist + tokenVersion (async, DB).
 * Dipakai di requireAuth. Kalau tokenVersion user sudah naik (logout semua
 * device / ganti password), token ditolak.
 */
async function verifyTokenFull(token) {
  const decoded = verifyToken(token)
  if (!decoded) return null
  try {
    const stale = await tokenRevocation.isTokenVersionStale(require('./prisma'), decoded)
    if (stale) return null
  } catch {
    // DB error — jangan blokir login normal; fail-open hanya untuk kasus
    // DB tidak bisa dibaca (jarang). Revocation tetap jalan saat DB sehat.
  }
  return decoded
}

async function hashPassword(password) {
  return bcrypt.hash(password, 12)
}

async function comparePassword(password, hash) {
  return bcrypt.compare(password, hash)
}

// Express middleware: require auth
async function requireAuth(req, res, next) {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' })
  }
  const token = header.slice(7)
  // v4.6.29 — verifyTokenFull (jwt + jti + tokenVersion)
  const decoded = await verifyTokenFull(token)
  if (!decoded) {
    return res.status(401).json({ error: 'Invalid or expired token' })
  }
  req.user = decoded
  next()
}

// Express middleware: require admin role (super_admin tidak dianggap admin tenant)
// v3.0 — super_admin DIIZINKAN pada endpoint admin ber-scope tenant (requireTenant
// yang jalan sebelumnya sudah mem-validasi ?tenant= — mode impersonasi/debug spec §3).
function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'No token provided' })
  }
  if (req.user.role === 'super_admin') {
    if (req.user.tenantId != null) {
      return res.status(403).json({ error: 'Invalid super admin token' })
    }
    return next()
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' })
  }
  next()
}

// v3.0 — super_admin only (owner platform). Token superadmin WAJIB punya tenantId null.
function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Super admin access required' })
  }
  if (req.user.tenantId != null) {
    return res.status(403).json({ error: 'Invalid super admin token' })
  }
  next()
}

// v3.0 — Isolasi tenant (default-deny). Wajib terpasang di SEMUA route milik tenant.
//   - super_admin → butuh `?tenant=` / header `X-Tenant-Id` (mode impersonate/debug), else 400
//   - admin/cs/relay → tenantId dari JWT
// Set `req.tenantId` (number) — SEMUA query tenant-scoped WAJIB filter `tenantId: req.tenantId`.
function requireTenant(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'No token provided' })
  }
  if (req.user.role === 'super_admin') {
    const raw = req.query.tenant ?? req.headers['x-tenant-id']
    const tenantId = parseInt(raw, 10)
    if (!Number.isFinite(tenantId) || tenantId <= 0) {
      return res.status(400).json({ error: 'Super admin wajib menyertakan ?tenant=<id> untuk endpoint ber-scope tenant' })
    }
    req.tenantId = tenantId
    return next()
  }
  const tenantId = req.user.tenantId
  if (!Number.isFinite(Number(tenantId))) {
    return res.status(403).json({ error: 'Akun tidak terhubung ke tenant' })
  }
  req.tenantId = Number(tenantId)
  next()
}

// v3.0 — guard kombinasi: super_admin tidak boleh memakai endpoint dashboard CS
// tanpa impersonasi eksplisit (?tenant= dipakai via requireTenant di route tsb).
function forbidSuperAdmin(req, res, next) {
  if (req.user && req.user.role === 'super_admin') {
    return res.status(403).json({ error: 'Super admin tidak dapat mengakses dashboard CS' })
  }
  next()
}

// v3.0 — resolve tenant LUNAK (optional): set req.tenantId kalau bisa ditentukan,
// TIDAK menolak kalau tidak ada (untuk endpoint yang boleh lintas — mis. theme.css).
function resolveTenant(req, res, next) {
  if (!req.user) return next()
  if (req.user.role === 'super_admin') {
    const raw = req.query.tenant ?? req.headers['x-tenant-id']
    const tenantId = parseInt(raw, 10)
    if (Number.isFinite(tenantId) && tenantId > 0) req.tenantId = tenantId
    return next()
  }
  if (Number.isFinite(Number(req.user.tenantId))) req.tenantId = Number(req.user.tenantId)
  next()
}

// ═══ v3.8 — Guard masa aktif tenant (READ-ONLY enforcement, keputusan owner 15:30) ═══
// Pasang SETELAH requireTenant (butuh req.tenantId) pada SEMUA route NON-GET tenant.
// - Expired / not_started → 403 SUBSCRIPTION_EXPIRED / SUBSCRIPTION_NOT_STARTED.
// - super_admin via impersonate (?tenant=) TIDAK kena — SA harus tetap bisa
//   support tenant (perbarui validity, pakai app). Sumber kebenaran: role token.
// - Lifetime (validUntil null) + active/expiring → lanjut normal (zero change).
// - GET/read TIDAK dipasangi guard ini (lihat chat/kontak/statistik/export bebas).
// Cache subscription per-request: pool low-level guard baca DB sendiri (satu
// query per call — scheduler tick jarang, aman).
const validityService = require('./services/validity')
const prisma = require('./prisma')
function requireActiveSubscription(req, res, next) {
  try {
    // super_admin (termasuk impersonate) → bebas (spec v3.8 §B enforcement)
    if (req.user && req.user.role === 'super_admin') return next()
    const tid = Number(req.tenantId)
    if (!Number.isFinite(tid) || tid <= 0) return next() // bukan tenant-scope → di luar scope guard ini
    prisma.tenant
      .findUnique({ where: { id: tid }, select: { validFrom: true, validUntil: true } })
      .then((tenant) => {
        if (!tenant) return next() // tenant hilang → jalur lain yang 404/403
        const state = validityService.validityState(tenant)
        if (validityService.isReadOnly(state)) {
          return res.status(403).json({
            error:
              state === 'not_started'
                ? 'Masa aktif tenant belum dimulai. Menunggu tanggal mulai langganan.'
                : 'Masa aktif tenant habis. Perbarui langganan untuk menggunakan kembali.',
            code: validityService.codeFor(state),
          })
        }
        return next()
      })
      .catch((e) => {
        console.error('[Validity] middleware error (fail-open):', e.message)
        return next()
      })
  } catch (e) {
    console.error('[Validity] middleware error (fail-open):', e.message)
    next()
  }
}

module.exports = {
  signToken,
  signShortToken,
  verifyToken,
  verifyTokenFull,
  hashPassword,
  comparePassword,
  requireAuth,
  requireAdmin,
  requireSuperAdmin,
  requireTenant,
  forbidSuperAdmin,
  resolveTenant,
  requireActiveSubscription,
}