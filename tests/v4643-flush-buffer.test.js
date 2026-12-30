// v4.6.43 — Regresi: buffer new_message (v4.6.42) tidak pernah di-flush saat
// onAppResumeSync (focus/visibility/reconnect) kalau panjang array sama →
// pesan masuk tetap tidak muncul sampai pindah chat.
//
// Akar: onAppResumeSync set _chatFetchInFlight=true → fetchChat → .then hanya
// reassign + flush DI DALAM `if (chats.currentMessages.length !== currentMessages.value.length)`.
// Kalau GET sudah memuat pesan (length sama) → flush terlewat → pesan di buffer
// tidak pernah tampil.
// Fix: selalu reassign currentMessages + flushPendingNewMessages(chatId)
// setelah fetchChot selesai di onAppResumeSync; flush juga di onChatUpdate
// (hanya bila tidak in-flight).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const src = fs.readFileSync(path.join(ROOT, 'frontend/src/views/Dashboard.vue'), 'utf8')

test('onAppResumeSync: flush buffer TANPA syarat length beda', () => {
  // cari blok onAppResumeSync
  const i = src.indexOf('function onAppResumeSync()')
  assert.ok(i > 0, 'onAppResumeSync ada')
  const block = src.slice(i, i + 2500)
  assert.match(block, /currentMessages\.value = chats\.currentMessages/)
  assert.match(block, /flushPendingNewMessages\(chatId\)/)
  assert.doesNotMatch(block, /if \(chats\.currentMessages\.length !== currentMessages\.value\.length\) \{\s*\n\s*currentMessages\.value = chats\.currentMessages/)
})

test('onChatUpdate: flush buffer chat aktif hanya bila tidak fetch in-flight', () => {
  assert.match(src, /if \(!_chatFetchInFlight && pendingNewMessages\.length\) flushPendingNewMessages\(data\.chatId\)/)
})

test('flushPendingNewMessages tetap dedupe + sort', () => {
  assert.match(src, /m\.id === msg\.id \|\|\s*\n\s*\(msg\.waMessageId && m\.waMessageId === msg\.waMessageId\)/)
  assert.match(src, /currentMessages\.value\.sort\(/)
})
