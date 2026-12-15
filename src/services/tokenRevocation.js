// v4.6.29 — Token revocation: logout device ini (jti) + logout semua device (tokenVersion).
//
// Dua lapis:
//
// A. PER-TOKEN (jti blacklist) — "logout device ini saja".
//    Setiap token membawa `jti` (UUID). Saat logout, jti dimasukkan ke Set
//    di memori. verifyToken menolak token yang jti-nya ada di Set.
//    - O(1), tanpa DB
//    - HILANG saat restart (setelah restart, jti yang diblacklist valid lagi
//      sampai expired). Dapat diterima untuk logout: token expired 24 jam.
//
// B. PER-USER (tokenVersion) — "logout semua device".
//    Kolom `tokenVersion` (Int, default 0) di tabel User. Token membawa
//    `tokenVersion` saat login. Bila user menaikkan tokenVersion (logout
//    semua device / ganti password / admin force-logout), SEMUA token lama
//    ditolak.
//    - Perlu baca DB untuk verifikasi → kita CACHE per user di Map dengan
//      TTL pendek (5 detik) supaya tidak +1 query per request.
//    - Cache invalidated saat tokenVersion di-bump.
//
// verifyToken di auth.js akan memanggil isTokenRevoked(payload) +
// isTokenVersionStale(payload).
//
// Catatan: token yang sudah expired tetap ditolak oleh jwt.verify (exp),
// jadi jti yang expired tidak perlu dibersihkan secara khusus — tapi kita
// tetap prune secara berkala supaya Map tidak tumbuh tanpa batas.

const jwtTtlMs = 24 * 60 * 60 * 1000 // sama dengan config.jwtExpiry '24h'
const PRUNE_AFTER_MS = jwtTtlMs

/** jti -> kedaluwarsa (ms epoch). Setelah lewat, jti boleh dihapus. */
const revokedJti = new Map()

/** userId -> { version: number, at: ms } — cache tokenVersion dari DB */
const versionCache = new Map()
const VERSION_CACHE_TTL_MS = 5000

function prune() {
  const now = Date.now()
  for (const [jti, exp] of revokedJti) {
    if (exp <= now) revokedJti.delete(jti)
  }
  for (const [uid, entry] of versionCache) {
    if (now - entry.at > VERSION_CACHE_TTL_MS) versionCache.delete(uid)
  }
}

/**
 * Tandai token ini revoked (logout device ini).
 * @param {string} jti
 */
function revokeToken(jti) {
  if (!jti) return
  prune()
  revokedJti.set(String(jti), Date.now() + PRUNE_AFTER_MS)
}

/**
 * Apakah token ini revoked?
 */
function isTokenRevoked(jti) {
  if (!jti) return false
  const exp = revokedJti.get(String(jti))
  if (!exp) return false
  if (exp <= Date.now()) {
    revokedJti.delete(String(jti))
    return false
  }
  return true
}

function _resetAll() {
  revokedJti.clear()
  versionCache.clear()
}

/**
 * Naikkan tokenVersion user (logout semua device).
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {number} userId
 * @returns {Promise<number>} versi baru
 */
async function bumpTokenVersion(prisma, userId) {
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
    select: { tokenVersion: true },
  })
  versionCache.set(String(userId), { version: updated.tokenVersion, at: Date.now() })
  return updated.tokenVersion
}

/**
 * Ambil tokenVersion user dari DB (pakai cache 5 detik).
 * @returns {Promise<number|null>} null kalau user tidak ada
 */
async function getTokenVersion(prisma, userId) {
  const key = String(userId)
  const cached = versionCache.get(key)
  if (cached && Date.now() - cached.at <= VERSION_CACHE_TTL_MS) {
    return cached.version
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { tokenVersion: true },
  })
  if (!user) return null
  versionCache.set(key, { version: user.tokenVersion, at: Date.now() })
  return user.tokenVersion
}

/**
 * Apakah token membawa tokenVersion yang sudah usang?
 * @returns {Promise<boolean>} true = token harus ditolak
 */
async function isTokenVersionStale(prisma, payload) {
  if (!payload || payload.userId == null) return false
  // Token lama (sebelum v4.6.29) tidak punya tokenVersion — anggap versi 0
  // (default kolom). Setelah bump, token lama (0) jadi ditolak.
  const tokenVersion = payload.tokenVersion ?? 0
  const current = await getTokenVersion(prisma, payload.userId)
  if (current == null) return true // user sudah tidak ada
  return tokenVersion !== current
}

module.exports = {
  revokeToken,
  isTokenRevoked,
  bumpTokenVersion,
  getTokenVersion,
  isTokenVersionStale,
  _resetAll,
}
