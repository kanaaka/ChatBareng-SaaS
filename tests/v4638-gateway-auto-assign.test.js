// v4.6.38 — Regresi: Auto-assign agent via Menu Gateway.
//
// Opsi menu punya `assignAgentId` → saat opsi dipilih (angka/alias/AI classifier),
// chat LANGSUNG dipegang agent itu (assignedToId + queuedAt=null, tidak pernah masuk
// antrean umum). Efeknya = persis assign manual CS/Admin. Role relay (Cabang) tak
// bisa Take — chat cukup muncul di tab Mine-nya. Offline TETAP di-assign.
// Fallback/timeout TIDAK lewat jalur ini → tetap antrean umum.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('schema: MenuGatewayOption punya assignAgentId Int? (ADDITIVE, default null)', () => {
  const src = read('prisma/schema.prisma')
  assert.match(src, /assignAgentId\s+Int\?/)
})

test('service: assignChatToAgent — assign + event + push + broadcast, tanpa antrean', () => {
  const src = read('src/services/menuGateway.js')
  assert.match(src, /async function assignChatToAgent\(chat, agentId\)/)
  assert.match(src, /assignedToId:\s*agent\.id/)
  assert.match(src, /queuedAt:\s*null/)
  assert.match(src, /type:\s*'assigned',\s*source:\s*'menu'/)
  assert.match(src, /type:\s*'menu_assign'/)
  // harus ada pengecekan tenant + active + bukan super_admin
  assert.match(src, /tenantId, status: 'active', role: \{ not: 'super_admin' \}/)
})

test('service: opsi assign → chat tidak masuk antrean umum (skip queueChatAfterMenu)', () => {
  const src = read('src/services/menuGateway.js')
  assert.match(src, /if \(opt\.assignAgentId\)/)
  assert.match(src, /if \(fresh && fresh\.assignedToId\)/)
  assert.match(src, /await queueChatAfterMenu\(chat\)/)
})

test('route: assignAgentId diterima + divalidasi (tenant + active), disimpan ke opsi', () => {
  const src = read('src/routes/menuGateway.js')
  assert.match(src, /'assignAgentId'/)
  assert.match(src, /async function validateAssignAgentId\(/)
  assert.match(src, /validateAssignAgentId\(o\.assignAgentId/)
  assert.match(src, /assignAgentId:\s*o\.assignAgentId \?\? null/)
  assert.match(src, /const \{ data \} = \(await validatePayload\(body, errors, req\.tenantId\)\)/)
})

test('FE: dropdown Auto-assign di Opsi Menu + payload', () => {
  const src = read('frontend/src/views/AdminMenuGateway.vue')
  assert.match(src, /Auto-assign ke agent:/)
  assert.match(src, /v-model="opt\.assignAgentId"/)
  assert.match(src, /<option :value="null">\(None\) — masuk antrean umum<\/option>/)
  assert.match(src, /assignAgentId:\s*o\.assignAgentId \?\? null/)
  assert.match(src, /roleLabel\(/)
})

test('fallback/timeout TIDAK di-assign (tetap antrean umum)', () => {
  const src = read('src/services/menuGateway.js')
  // fallbackText branch tidak memanggil assignChatToAgent
  const fb = src.slice(src.indexOf('// ── Fallback (D2)'), src.indexOf('// Queue-kan'))
  assert.ok(!/assignAgentId|assignChatToAgent/.test(fb), 'fallback tidak boleh auto-assign')
})
