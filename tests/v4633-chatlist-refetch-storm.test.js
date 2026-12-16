// v4.6.33 — Regresi: chat list tidak boleh kedip saat clear-queue.
//
// Bug: clear-queue mengemit `chat_update` status='resolved' PER CHAT (1632 di
// tenant Mazaya). onChatUpdate memanggil chats.fetchChats() tanpa debounce
// untuk tiap event → 1468 request GET /api/chats (puncak 269/detik), tiap
// fetch mengubah loadingChats true→false → template v-if loadingChats
// mengganti list dengan "Loading chats..." lalu kosong → tab Resolved kedip.
//
// Perbaikan:
//   1. stores/chats.js: fetchChats coalesce (satu in-flight) + sequence
//      guard (response basi tidak menimpa yang baru) + loadingChats hanya
//      true saat list masih kosong (first load).
//   2. Dashboard.vue: refetch untuk status='resolved' di-debounce 300ms.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const STORE = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'stores', 'chats.js'), 'utf8')
const DASH = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'views', 'Dashboard.vue'), 'utf8')

test('store fetchChats: punya guard in-flight (coalesce)', () => {
  assert.match(STORE, /_fetchInFlight/)
  assert.match(STORE, /if \(this\._fetchInFlight\)\s*\{/)
  assert.match(STORE, /_fetchPending = true/)
})

test('store fetchChats: sequence guard menolak response basi', () => {
  assert.match(STORE, /_fetchSeq/)
  assert.match(STORE, /if \(seq !== this\._fetchSeq\) return/)
})

test('store fetchChats: loadingChats hanya true saat list kosong (first load)', () => {
  assert.match(STORE, /const firstLoad = !this\.chats \|\| this\.chats\.length === 0/)
  assert.match(STORE, /if \(firstLoad\) this\.loadingChats = true/)
})

test('Dashboard: refetch karena status=resolved di-debounce (scheduleResolvedRefetch)', () => {
  assert.match(DASH, /function scheduleResolvedRefetch\(\)/)
  assert.match(DASH, /resolvedRefetchTimer = setTimeout\(/)
  assert.match(DASH, /scheduleResolvedRefetch\(\)/)
})

test('Dashboard: tidak ada fetchChats langsung di cabang status resolved', () => {
  const i = DASH.indexOf("if (data.status === 'resolved') {")
  assert.ok(i > 0, 'cabang status resolved harus ada')
  const block = DASH.slice(i, i + 400)
  assert.ok(!/chats\.fetchChats\(/.test(block), 'cabang resolved harus lewat debounce, bukan fetch langsung')
})
