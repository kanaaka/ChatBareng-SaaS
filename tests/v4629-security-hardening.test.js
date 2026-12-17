// v4.6.29 — Regresi security hardening: password policy, login lockout,
// timing-safe, token revocation.
//
// Dijalankan: node --test tests/v4629-security-hardening.test.js
//
// Yang dibuktikan:
//   1. validatePassword menolak password lemah (paritas desain-app).
//   2. loginLockout: 5 gagal → terkunci 15 menit, reset saat sukses.
//   3. getDummyHash menghasilkan hash bcrypt valid (untuk timing-safe).
//   4. token revocation: jti blacklist + tokenVersion stale.

const test = require('node:test')
const assert = require('node:assert')

const { validatePassword, PASSWORD_MIN_LENGTH } = require('../src/services/passwordPolicy')
const loginLockout = require('../src/services/loginLockout')
const tokenRevocation = require('../src/services/tokenRevocation')

// ─── 1. Password policy ────────────────────────────────────────────────
test('password policy: pendek (<10) ditolak', () => {
  const errs = validatePassword('Abc123', 'someone')
  assert.ok(errs.some((e) => /minimal/i.test(e)), 'harus menolak < 10')
})

test('password policy: password kuat lolos', () => {
  const errs = validatePassword('KuatSekali#2026', 'someone')
  assert.deepEqual(errs, [])
})

test('password policy: 3 dari 4 kelas karakter wajib', () => {
  // hanya huruf kecil + angka = 2 kelas → ditolak
  const errs = validatePassword('abcdefgh1234', 'someone')
  assert.ok(errs.some((e) => /3 dari/i.test(e)), 'harus menolak < 3 kelas')
})

test('password policy: blocklist ditolak', () => {
  const errs = validatePassword('Password123', 'someone')
  assert.ok(errs.some((e) => /umum|publikasi/i.test(e)), 'Password123 ada di blocklist')
})

test('password policy: mengandung username ditolak', () => {
  const errs = validatePassword('SuperKanaka99!', 'kanaka')
  assert.ok(errs.some((e) => /username/i.test(e)), 'password mengandung username')
})

test('password policy: 4 karakter sama berturut-turut ditolak', () => {
  const errs = validatePassword('Abcd0000xyz!', 'someone')
  assert.ok(errs.some((e) => /berturut/i.test(e)), 'aaaa ditolak')
})

test('password policy: > 72 byte ditolak', () => {
  const errs = validatePassword('A'.repeat(60) + '1a!b', 'someone') // 64 char, < 72
  assert.ok(Array.isArray(errs))
  const errsLong = validatePassword('Abcdefgh1!'.repeat(8), 'someone') // 88 char
  assert.ok(errsLong.some((e) => /72 byte/i.test(e)), 'batas bcrypt 72 byte')
})

// ─── 2. Login lockout ─────────────────────────────────────────────────
test('loginLockout: 5 gagal → lockout 15 menit', () => {
  loginLockout._resetAll()
  const uname = 'test-user-lockout'
  assert.equal(loginLockout.checkLockout(uname).locked, false)

  for (let i = 0; i < 4; i++) {
    const r = loginLockout.recordFailure(uname)
    assert.equal(r.locked, false, `gagal ke-${i + 1} belum lock`)
  }
  const r5 = loginLockout.recordFailure(uname)
  assert.equal(r5.locked, true, 'gagal ke-5 memicu lock')
  assert.ok(r5.retryAfterSeconds > 0)

  const chk = loginLockout.checkLockout(uname)
  assert.equal(chk.locked, true)
  assert.ok(chk.retryAfterSeconds > 0)
})

test('loginLockout: reset saat login sukses', () => {
  loginLockout._resetAll()
  const uname = 'test-user-reset'
  loginLockout.recordFailure(uname)
  loginLockout.recordFailure(uname)
  loginLockout.reset(uname)
  assert.equal(loginLockout.checkLockout(uname).locked, false)
  // setelah reset, 1 gagal lagi belum lock
  const r = loginLockout.recordFailure(uname)
  assert.equal(r.locked, false)
})

test('loginLockout: user berbeda tidak saling mempengaruhi', () => {
  loginLockout._resetAll()
  for (let i = 0; i < 5; i++) loginLockout.recordFailure('userA-x')
  assert.equal(loginLockout.checkLockout('userA-x').locked, true)
  assert.equal(loginLockout.checkLockout('userB-y').locked, false)
})

test('loginLockout: getDummyHash menghasilkan hash bcrypt valid', () => {
  const h = loginLockout.getDummyHash()
  assert.ok(typeof h === 'string' && h.startsWith('$2'), 'hash bcrypt harus diawali $2')
  const bcrypt = require('bcryptjs')
  assert.equal(bcrypt.compareSync('apa-saja', h), false, 'compare harus false')
})

// ─── 3. Token revocation ───────────────────────────────────────────────
test('token revocation: revokeToken → isTokenRevoked true', () => {
  tokenRevocation._resetAll()
  const jti = 'test-jti-' + Date.now()
  assert.equal(tokenRevocation.isTokenRevoked(jti), false)
  tokenRevocation.revokeToken(jti)
  assert.equal(tokenRevocation.isTokenRevoked(jti), true)
})

test('token revocation: jti berbeda tidak saling mempengaruhi', () => {
  tokenRevocation._resetAll()
  tokenRevocation.revokeToken('jti-a')
  assert.equal(tokenRevocation.isTokenRevoked('jti-b'), false)
})

test('token revocation: isTokenVersionStale dengan prisma palsu', async () => {
  tokenRevocation._resetAll()
  const fakePrisma = {
    user: {
      findUnique: async ({ where }) => ({ tokenVersion: 3 }),
    },
  }
  // token membawa versi 3 (terbaru) → tidak stale
  assert.equal(
    await tokenRevocation.isTokenVersionStale(fakePrisma, { userId: 1, tokenVersion: 3 }),
    false
  )
  // token membawa versi 2 (lama) → stale
  assert.equal(
    await tokenRevocation.isTokenVersionStale(fakePrisma, { userId: 1, tokenVersion: 2 }),
    true
  )
  // token lama tanpa field tokenVersion (anggaplah 0) → stale (karena DB=3)
  assert.equal(
    await tokenRevocation.isTokenVersionStale(fakePrisma, { userId: 1 }),
    true
  )
})
