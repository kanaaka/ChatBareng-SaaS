// v4.6.29 — Login lockout per username + timing-safe helper.
//
// Kenapa per-username (bukan cuma per-IP):
//   loginLimiter di routes/auth.js cuma menghitung per-IP (15/menit). Attacker
//   yang punya banyak IP (botnet / rotasi proxy) bisa coba banyak password ke
//   satu akun tanpa pernah kena limiter. Counter per-username menutup celah
//   itu: setelah 5 gagal dalam 15 menit, username itu dikunci 15 menit —
//   dari IP mana pun.
//
// State disimpan in-memory Map (pola sama dengan desain-app rate_limit.py).
// Restart server = semua lockout hilang. Dapat diterima: lockout hanya
// lapisan tambahan di atas loginLimiter per-IP yang sudah persistent-by-time.
//
// Juga menyediakan DUMMY_HASH untuk timing-safe: saat username tidak ada,
// login tetap menjalankan bcrypt.compare terhadap hash dummy supaya waktu
// respons tidak membocorkan apakah username ada atau tidak.

const bcrypt = require('bcryptjs')

const MAX_ATTEMPTS = 5
const WINDOW_MS = 15 * 60 * 1000 // 15 menit
const LOCKOUT_MS = 15 * 60 * 1000 // 15 menit

/** @type {Map<string, {times: number[], lockedUntil: number|null}>} */
const state = new Map()

// Hash dummy (bcrypt cost 12 — sama dengan hashPassword) untuk timing-safe.
// Di-generate sekali saat module dimuat; password-nya tidak penting karena
// hasil compare selalu false (hash dibandingkan dengan password attacker).
let DUMMY_HASH = null
function getDummyHash() {
  if (!DUMMY_HASH) {
    // bcrypt.hashSync dengan cost 12 ~100ms sekali saat startup — tidak apa-apa.
    DUMMY_HASH = bcrypt.hashSync('timing-safe-dummy-' + Math.random().toString(36), 12)
  }
  return DUMMY_HASH
}

function keyOf(username) {
  return String(username || '').trim().toLowerCase()
}

/**
 * Cek apakah username sedang dikunci.
 * @returns {{ locked: boolean, retryAfterSeconds: number }}
 */
function checkLockout(username) {
  const key = keyOf(username)
  const entry = state.get(key)
  if (!entry) return { locked: false, retryAfterSeconds: 0 }

  const now = Date.now()
  if (entry.lockedUntil && entry.lockedUntil > now) {
    return { locked: true, retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000) }
  }
  if (entry.lockedUntil && entry.lockedUntil <= now) {
    // lockout kadaluarsa — reset
    state.delete(key)
    return { locked: false, retryAfterSeconds: 0 }
  }
  // prune attempts lama
  entry.times = entry.times.filter((t) => now - t <= WINDOW_MS)
  if (entry.times.length === 0) state.delete(key)
  return { locked: false, retryAfterSeconds: 0 }
}

/**
 * Catat satu percobaan gagal. Kalau sudah MAX_ATTEMPTS dalam WINDOW_MS,
 * username dikunci LOCKOUT_MS.
 * @returns {{ locked: boolean, retryAfterSeconds: number, attemptsLeft: number }}
 */
// v4.6.34 — sweep entri kedaluwarsa supaya Map tidak tumbuh tanpa batas
// (sebelumnya tiap username acak dari IP mana pun meninggalkan entri selamanya).
function sweep(now = Date.now()) {
  for (const [k, e] of state) {
    const expiredLock = e.lockedUntil && e.lockedUntil <= now
    const staleAttempts = e.times.length === 0 || (now - e.times[e.times.length - 1] > WINDOW_MS && (!e.lockedUntil || e.lockedUntil <= now))
    if (expiredLock || staleAttempts) state.delete(k)
  }
}

function recordFailure(username) {
  const key = keyOf(username)
  const now = Date.now()
  if (state.size > 5000) sweep(now)
  let entry = state.get(key)
  if (!entry) {
    entry = { times: [], lockedUntil: null }
    state.set(key, entry)
  }
  entry.times = entry.times.filter((t) => now - t <= WINDOW_MS)
  entry.times.push(now)

  if (entry.times.length >= MAX_ATTEMPTS) {
    entry.lockedUntil = now + LOCKOUT_MS
    return { locked: true, retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000), attemptsLeft: 0 }
  }
  return {
    locked: false,
    retryAfterSeconds: 0,
    attemptsLeft: MAX_ATTEMPTS - entry.times.length,
  }
}

/** Login sukses — bersihkan counter. */
function reset(username) {
  state.delete(keyOf(username))
}

/** Untuk test / debug: kosongkan semua state. */
function _resetAll() {
  state.clear()
}

/** Info lockout untuk diagnosa (tidak dipakai di route). */
function _debugState() {
  return Object.fromEntries(state)
}

module.exports = {
  MAX_ATTEMPTS,
  WINDOW_MS,
  LOCKOUT_MS,
  checkLockout,
  recordFailure,
  reset,
  getDummyHash,
  _resetAll,
  _debugState,
  sweep,
}
