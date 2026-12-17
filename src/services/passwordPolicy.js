// v4.6.29 — Password policy (paritas standar desain-app / audit David).
//
// Sebelumnya ChatBareng cuma pakai `isLength({ min: 6 })`. Sekarang:
//   - minimal 10 karakter (PASSWORD_MIN_LENGTH)
//   - maksimal 72 byte (batas keras bcrypt; bcrypt 5.x melempar kalau lebih)
//   - harus 3 dari 4 kelas: huruf kecil, huruf besar, angka, simbol
//   - blokir password umum (PASSWORD_BLOCKLIST)
//   - larang password mengandung username (minimal 4 char username)
//   - tolak 4 karakter sama berturut-turut (mis. "aaaa")
//
// Dipakai di SEMUA jalur yang bisa men-set password:
//   - POST /api/users (buat user tenant)
//   - PUT /api/users/:id (admin reset password)
//   - POST /api/auth/change-password (self-service)
//   - POST /api/sa/tenants/:id/admins (superadmin buat admin tenant)
//   - POST /api/sa/tenants (buat admin awal tenant)

const BCRYPT_MAX_BYTES = 72

const PASSWORD_MIN_LENGTH = 10

// Sama dengan blocklist desain-app (config.PASSWORD_BLOCKLIST) + tambahan umum.
const PASSWORD_BLOCKLIST = new Set([
  'parahita123', 'parahita', 'password', 'password123', '12345678',
  '123456789', '1234567890', 'qwerty123', 'admin123', 'administrator',
  'desain2026', 'parahita2026', 'kantorpusat',
  // Tambahan umum yang sering dipakai di Indonesia / bot
  'qwerty1234', 'password1', 'admin1234', 'bismillah', 'indonesia',
  'rahasia', '12345678910', 'iloveyou', 'abc12345', 'monkey123',
])

function byteLength(s) {
  return Buffer.byteLength(String(s || ''), 'utf8')
}

/**
 * Validasi kekuatan password.
 * @param {string} password
 * @param {string} [username] — untuk cek "password mengandung username"
 * @returns {string[]} daftar pelanggaran (kosong = OK)
 */
function validatePassword(password, username = '') {
  const errors = []
  if (!password) return ['Password wajib diisi.']

  const p = String(password)

  if (p.length < PASSWORD_MIN_LENGTH) {
    errors.push(`Password minimal ${PASSWORD_MIN_LENGTH} karakter.`)
  }

  // batas keras bcrypt
  if (byteLength(p) > BCRYPT_MAX_BYTES) {
    errors.push(`Password maksimal ${BCRYPT_MAX_BYTES} byte (input Anda ${byteLength(p)} byte).`)
  }

  if (PASSWORD_BLOCKLIST.has(p.toLowerCase())) {
    errors.push('Password terlalu umum atau pernah dipublikasikan. Pilih password lain.')
  }

  const u = String(username || '').trim().toLowerCase()
  if (u.length >= 4 && p.toLowerCase().includes(u)) {
    errors.push('Password tidak boleh mengandung username.')
  }

  const hasLower = /[a-z]/.test(p)
  const hasUpper = /[A-Z]/.test(p)
  const hasDigit = /\d/.test(p)
  const hasSymbol = /[^A-Za-z0-9]/.test(p)
  const variety = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length
  if (variety < 3) {
    errors.push('Password harus menggabungkan minimal 3 dari: huruf kecil, huruf besar, angka, simbol.')
  }

  if (/(.)\1{3,}/.test(p)) {
    errors.push('Password tidak boleh berisi 4 karakter sama berturut-turut.')
  }

  return errors
}

/**
 * Helper untuk express-validator: validasi lalu kembalikan array error.
 * Pemakai: route memanggil di handler, lalu balas 400 { errors }.
 */
function passwordPolicyErrors(password, username) {
  return validatePassword(password, username)
}

module.exports = {
  BCRYPT_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  PASSWORD_BLOCKLIST,
  validatePassword,
  passwordPolicyErrors,
}
