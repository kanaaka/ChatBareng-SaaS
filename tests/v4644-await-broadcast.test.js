// v4.6.44 — Regresi akar: `buildBroadcastPayload` ASYNC dipanggil tanpa `await`
// → socket.io menerima Promise → terserialisasi jadi `{}` → FE onNewMessage
// menerima message kosong (dulu bubble "No content" di kanan; setelah guard
// v4.6.42 diabaikan total → pesan tidak muncul sampai pindah chat).
// Chat list tetap benar karena memakai `chat_update` (lastMessage string).
//
// Asal: v3.9.14 (Quote Reply, 25 Sep 2026) mengubah payload inline menjadi
// helper async buildBroadcastPayload tanpa menambah await.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const src = fs.readFileSync(path.join(ROOT, 'src/wa/pool.js'), 'utf8')

test('buildBroadcastPayload di-await sebelum emit new_message', () => {
  assert.match(src, /async function buildBroadcastPayload\(dbMsg\)/)
  // pemanggilan harus ber-await
  assert.match(src, /const newMessagePayload = await buildBroadcastPayload\(dbMsg\)/)
  // tidak boleh ada pemanggilan tanpa await langsung di emit
  assert.doesNotMatch(src, /message: buildBroadcastPayload\(dbMsg\)(?!\s*\))/)
})

test('emit new_message memakai payload hasil await (bukan Promise)', () => {
  const i = src.indexOf("broadcast.emitToTenant(tid, 'new_message'")
  assert.ok(i > 0)
  const line = src.slice(i, src.indexOf('\n', i))
  assert.match(line, /message: newMessagePayload/)
  assert.doesNotMatch(line, /buildBroadcastPayload/)
})
