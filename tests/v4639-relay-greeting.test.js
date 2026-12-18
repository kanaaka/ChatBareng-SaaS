// v4.6.39 — Regresi: Sapaan Cabang (relay greeting).
//
// Config greeting PER AKUN RELAY (RelayGreetingConfig userId @unique).
// Hanya dikirim saat assign OTOMATIS via Menu Gateway (assignChatToAgent) —
// transfer/assign manual tidak lewat jalur itu (bypass). Default OFF.
// Satu chat = satu greeting (marker Chat.relayGreetedAt).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('schema: RelayGreetingConfig (userId unique) + Chat.relayGreetedAt', () => {
  const src = read('prisma/schema.prisma')
  assert.match(src, /model RelayGreetingConfig \{/)
  assert.match(src, /userId\s+Int\s+@unique/)
  assert.match(src, /greetText\s+String/)
  assert.match(src, /outsideEnabled\s+Boolean/)
  assert.match(src, /monFriStart\s+String/)
  assert.match(src, /relayGreetedAt\s+DateTime\?/)
})

test('migration additive tersedia', () => {
  const src = read('prisma/migrations/2026121800000100_v4639_relay_greeting/migration.sql')
  assert.match(src, /CREATE TABLE "RelayGreetingConfig"/)
  assert.match(src, /ALTER TABLE "Chat" ADD COLUMN "relayGreetedAt"/)
})

test('service relayGreeting: relay-only, default OFF, marker satu kali, in/out hours', () => {
  const src = read('src/services/relayGreeting.js')
  assert.match(src, /if \(user\.role !== 'relay'\) return \{ sent: false, reason: 'not_relay' \}/)
  assert.match(src, /if \(!cfg \|\| !cfg\.enabled\) return \{ sent: false, reason: 'disabled' \}/)
  assert.match(src, /relayGreetedAt: null/)
  assert.match(src, /already_greeted/)
  assert.match(src, /isOutsideCfg\(cfg, now\)/)
  assert.match(src, /cfg\.outsideEnabled/)
  assert.match(src, /isAuto: true/)
  assert.match(src, /senderId: null/)
  // gagal kirim → revert marker
  assert.match(src, /relayGreetedAt: null \} \}\)\.catch/)
})

test('hook: hanya dipanggil di assignChatToAgent (auto-assign gateway), relay saja', () => {
  const src = read('src/services/menuGateway.js')
  assert.match(src, /if \(agent\.role === 'relay'\) \{/)
  assert.match(src, /require\('\.\/relayGreeting'\)/)
  assert.match(src, /maybeSendRelayGreeting\(/)
  // transfer/assign manual (routes/chats.js) TIDAK memanggil relayGreeting
  const chats = read('src/routes/chats.js')
  assert.ok(!/relayGreeting|maybeSendRelayGreeting/.test(chats))
})

test('route: /api/my-greeting relay-only (GET+PUT 403 utk role lain), scope req.user.id', () => {
  const src = read('src/routes/relayGreeting.js')
  assert.match(src, /req\.user\.role !== 'relay'/)
  assert.match(src, /const userId = req\.user\.id/)
  assert.match(src, /relayGreetingConfig\.upsert/)
  assert.match(src, /Field tidak dikenal/)
  assert.match(src, /Jam mulai harus lebih kecil dari jam selesai/)
  // tidak ada parameter userId dari client
  assert.ok(!/req\.body\.userId|req\.query\.userId/.test(src))
  // server.js mount
  assert.match(read('src/server.js'), /app\.use\('\/api', relayGreetingRoutes\)/)
})

test('admin read-only: GET /api/users/:id/greeting (tanpa endpoint tulis admin)', () => {
  const src = read('src/routes/users.js')
  assert.match(src, /router\.get\('\/:id\/greeting', \.\.\.rt, requireAdmin/)
  assert.match(src, /role !== 'relay'/)
  assert.ok(!/router\.put\('\/:id\/greeting'/.test(src))
  assert.ok(!/router\.post\('\/:id\/greeting'/.test(src))
})

test('FE: Settings (relay only) + AdminUsers tombol Greeting read-only', () => {
  const st = read('frontend/src/views/Settings.vue')
  assert.match(st, /auth\.user\?\.role === 'relay'/)
  assert.match(st, /Sapaan Cabang/)
  assert.match(st, /\/api\/my-greeting/)
  const au = read('frontend/src/views/AdminUsers.vue')
  assert.match(au, /openGreeting\(user\)/)
  assert.match(au, /\/api\/users\/\$\{user\.id\}\/greeting/)
  assert.match(au, /Hanya bisa dilihat/)
})
