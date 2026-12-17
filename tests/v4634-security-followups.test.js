// v4.6.34 — Regresi temuan audit r1 (Kimi 429, Gemini Argon GO-WITH-NOTES,
// Claude Haiku NO-GO). Dua HIGH dari Haiku + MEDIUM konvergen Argon/Haiku.
//
// Yang dibuktikan:
//   1. isTokenVersionStale: token lama (hanya `id`, tanpa `userId`) tetap dicek
//      versinya (dulu `userId == null` → return false → logout-all tidak berlaku).
//   2. invalidateVersionCache(userId): TIDAK menghapus revokedJti milik user lain
//      (dulu change-password memanggil _resetAll() → token yang sudah logout hidup lagi).
//   3. users.js PUT: validasi password pakai username TARGET (bukan req.body.username),
//      dan reset password / nonaktifkan user menaikkan tokenVersion.
//   4. contacts import: job ditutup 'failed' saat kuota 403 dan saat catch error.
//   5. contacts import: deteksi delimiter & header tidak lagi split baris fisik.
//   6. loginLockout.sweep(): membuang entri kedaluwarsa.
//   7. Socket/media/tanganKanan/branding memakai verifyTokenFull (revocation dicek).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const tokenRevocation = require('../src/services/tokenRevocation')
const loginLockout = require('../src/services/loginLockout')

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('isTokenVersionStale: token pra-v4.6.29 (id tanpa userId) dicek versinya', async () => {
  tokenRevocation._resetAll()
  const fakePrisma = { user: { findUnique: async () => ({ tokenVersion: 4 }) } }
  // token lama: tidak punya userId, punya id; versi dianggap 0 → stale karena DB=4
  assert.equal(await tokenRevocation.isTokenVersionStale(fakePrisma, { id: 7 }), true)
  // token impersonasi (signShortToken) kini membawa tokenVersion superadmin;
  // tanpa tokenVersion ia dianggap versi 0 → stale bila DB > 0 (perilaku disengaja
  // untuk token lama pre-v4.6.29).
  assert.equal(await tokenRevocation.isTokenVersionStale(fakePrisma, { id: 7, role: 'admin', tenantId: 2 }), true)
  assert.equal(
    await tokenRevocation.isTokenVersionStale(fakePrisma, { id: 7, role: 'admin', tenantId: 2, impersonatedBy: 'sa', tokenVersion: 4 }),
    false
  )
  // token baru dari login membawa userId + tokenVersion
  assert.equal(
    await tokenRevocation.isTokenVersionStale(fakePrisma, { id: 7, userId: 7, tokenVersion: 4 }),
    false
  )
})

test('invalidateVersionCache(userId) tidak mencabut jti yang sudah diblacklist', () => {
  tokenRevocation._resetAll()
  tokenRevocation.revokeToken('jti-sudah-logout')
  tokenRevocation.invalidateVersionCache(42)
  assert.equal(tokenRevocation.isTokenRevoked('jti-sudah-logout'), true, 'jti lobby tidak boleh hidup lagi')
})

test('change-password memakai invalidateVersionCache, bukan _resetAll()', () => {
  const src = read('src/routes/auth.js')
  const i = src.indexOf("router.post('/change-password'")
  assert.ok(i > 0)
  const block = src.slice(i, i + 2500)
  assert.match(block, /tokenRevocation\.invalidateVersionCache\(user\.id\)/)
  assert.ok(!/tokenRevocation\._resetAll\(\)/.test(block), 'change-password tidak boleh _resetAll()')
})

test('users.js PUT: password policy pakai username target & reset menaikkan tokenVersion', () => {
  const src = read('src/routes/users.js')
  const i = src.indexOf("router.put('/:id'")
  const block = src.slice(i, i + 4200)
  assert.ok(!/validatePassword\(password, req\.body\.username/.test(block), 'tidak boleh req.body.username')
  assert.match(block, /validatePassword\(password, target\.username\)/)
  assert.match(block, /tokenVersion = \{ increment: 1 \}/)
})

test('contacts import: job ditutup failed saat kuota 403 dan saat catch', () => {
  const src = read('src/routes/contacts.js')
  const i = src.indexOf("router.post('/import'")
  const block = src.slice(i, i + 20000)
  assert.match(block, /importJob\.failJob\(job\.id, quotaMsg\)/)
  assert.match(block, /status: 'failed'/)
  assert.match(block, /if \(importJobRef\)/) 
  assert.match(block, /importJob\.failJob\(importJobRef\.id, e\.message\)/)
})

test('contacts import: delimiter/header tidak split baris fisik (firstRecordRaw)', () => {
  const src = read('src/routes/contacts.js')
  assert.match(src, /function firstRecordRaw\(/)
  assert.ok(!/const firstRaw = csvText\.split/.test(src))
  assert.match(src, /const delimiter = semi > comma \? ';' : ','/)
})

test('loginLockout.sweep membuang entri kedaluwarsa', () => {
  loginLockout._resetAll()
  loginLockout.recordFailure('user-expired-x')
  const before = Object.keys(loginLockout._debugState()).length
  assert.ok(before >= 1)
  // paksa umur entri lewat: set times ke masa lalu
  const st = loginLockout._debugState()
  loginLockout.sweep(Date.now() + loginLockout.WINDOW_MS + 1000)
  const after = Object.keys(loginLockout._debugState()).length
  assert.equal(after, 0, 'semua entri basi terbuang')
})

test('socket handshake memakai verifyTokenFull (tokenVersion dicek) di io.use()', () => {
  const src = read('src/socket/handler.js')
  assert.match(src, /verifyTokenFull/)
  assert.match(src, /await verifyTokenFull\(handshakeToken\)/)
  // auth tidak boleh di dalam handler connection (listener harus terpasang sinkron)
  assert.match(src, /io\.use\(async \(socket, next\) =>/)
  assert.ok(!/io\.on\('connection', async/.test(src), 'connection handler tidak boleh async')
  assert.match(src, /const authUser = socket\.data\?\.authUser \|\| null/)
})

test('impersonation token membawa tokenVersion superadmin (audit r2 HIGH)', () => {
  const src = read('src/routes/superadmin.js')
  const i = src.indexOf("router.post('/impersonate/:tenantId'")
  const block = src.slice(i, i + 2500)
  assert.match(block, /tokenVersion: saRow\?\.tokenVersion \?\? 0/)
  assert.match(block, /prisma\.user\.findUnique\(\{\s*where: \{ id: req\.user\.id \},\s*select: \{ tokenVersion: true \}/)
})

test('DELETE user membuang cache tokenVersion (audit r2 LOW)', () => {
  const src = read('src/routes/users.js')
  const i = src.indexOf("router.delete('/:id'")
  const block = src.slice(i)
  assert.match(block, /invalidateVersionCache\(id\)/)
})

test('firstRecordRaw melewati baris kosong di awal file (audit r2 MEDIUM)', () => {
  const { _firstRecordRaw } = require('../src/routes/contacts.js')
  assert.equal(_firstRecordRaw('\nnama,phone\nA,62'), 'nama,phone')
  assert.equal(_firstRecordRaw('\r\n\r\nname,phone\nA,62'), 'name,phone')
  assert.equal(_firstRecordRaw('name,phone\n"catatan\nbaris2",62'), 'name,phone')
  assert.equal(_firstRecordRaw('"A, B",62\nC,63'), '"A, B",62')
  assert.equal(_firstRecordRaw(''), '')
})

test('route dengan ?token= memakai verifyTokenFull', () => {
  for (const f of ['src/routes/media.js', 'src/routes/tanganKanan.js', 'src/routes/branding.js']) {
    const src = read(f)
    assert.match(src, /verifyTokenFull/, `${f} harus import verifyTokenFull`)
    assert.match(src, /await verifyTokenFull\(/, `${f} harus await verifyTokenFull`)
  }
})

test('importJob.failJob: job berubah failed + errorMessage tersimpan', () => {
  const importJob = require('../src/services/importJob')
  const job = importJob.createJob({ tenantId: 2, userId: 1, kind: 'contacts', totalChats: 5 })
  assert.equal(job.status, 'running')
  const failed = importJob.failJob(job.id, 'Kuota kontak tidak cukup')
  assert.equal(failed.status, 'failed')
  assert.match(failed.errorMessage, /Kuota kontak/)
  assert.equal(importJob.snapshot(job).status, 'failed')
})

test('users PUT: password policy memakai username target (perilaku validatePassword)', () => {
  const { validatePassword } = require('../src/services/passwordPolicy')
  // password memuat username target → ditolak walau req.body.username kosong
  const errs = validatePassword('SuperKanaka99!', 'kanaka')
  assert.ok(errs.some((e) => /username/i.test(e)))
})

test('socket handler: io.use middleware memanggil next() selalu', () => {
  const src = read('src/socket/handler.js')
  const i = src.indexOf('io.use(async (socket, next) => {')
  const j = src.indexOf('})', src.indexOf('next()', i))
  const block = src.slice(i, j + 2)
  assert.match(block, /next\(\)/)
  assert.match(block, /catch/)
})
