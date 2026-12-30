// v4.6.42 — Regresi: (1) race bubble "No content" saat pelanggan balas cepat
// setelah chat dibuka; (2) attach file gambar multiple.
//
// (1) Akar: selectChat() set currentChat SEBELUM fetchChat selesai → event
//     new_message yang datang di jendela itu di-push ke currentMessages lama
//     (kosong / thread chat sebelumnya) lalu array ditimpa hasil GET → pesan
//     hilang / bubble aneh. Fix: buffer pendingNewMessages selama fetch in-flight,
//     flush setelah fetch + dedupe + sort; guard event tanpa id/content/mediaType.
// (2) Input file single → multiple; preview modal daftar pendingMediaFiles;
//     Dashboard.handleFileUpload upload sequential 1 request per file.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('Dashboard: buffer new_message selama fetchChat + flush setelahnya', () => {
  const src = read('frontend/src/views/Dashboard.vue')
  // state buffer
  assert.match(src, /const pendingNewMessages = \[\]/)
  assert.match(src, /function bufferPendingNewMessage\(/)
  assert.match(src, /function flushPendingNewMessages\(/)
  // selectChat: flag in-flight + flush
  assert.match(src, /_chatFetchInFlight = true/)
  assert.match(src, /_chatFetchInFlight = false/)
  assert.match(src, /flushPendingNewMessages\(chatId\)/)
  // onNewMessage: pakai buffer saat in-flight + guard pesan kosong
  assert.match(src, /if \(_chatFetchInFlight\) \{/)
  assert.match(src, /bufferPendingNewMessage\(data\.chatId, msg\)/)
  assert.match(src, /msg\.id == null && !msg\.content && !msg\.mediaType/)
  // dedupe saat flush
  assert.match(src, /msg\.waMessageId && m\.waMessageId === msg\.waMessageId/)
})

test('ChatDetail: input file multiple + preview daftar pendingMediaFiles', () => {
  const src = read('frontend/src/views/ChatDetail.vue')
  // input multiple
  assert.match(src, /type="file"[\s\S]{0,200}multiple/)
  // state array
  assert.match(src, /const pendingMediaFiles = ref\(\[\]\)/)
  assert.match(src, /const MAX_MEDIA_FILES = 10/)
  // semua file diambil (bukan files[0])
  assert.match(src, /Array\.from\(event\.target\.files \|\| \[\]\)/)
  // preview list + remove
  assert.match(src, /v-for="\(pf, pfIdx\) in pendingMediaFiles"/)
  assert.match(src, /function removePendingMedia\(idx\)/)
  // confirm mengirim semua file
  assert.match(src, /emit\('upload-media', \{ files, file: files\[0\], caption/)
})

test('Dashboard: handleFileUpload multi-file sequential (1 request per file)', () => {
  const src = read('frontend/src/views/Dashboard.vue')
  assert.match(src, /const files = \(payload\?\.files && payload\.files\.length\)/)
  assert.match(src, /for \(let i = 0; i < files\.length; i\+\+\)/)
  assert.match(src, /await axios\.post\(\s*`\$\{API\}\/api\/chats\/\$\{chatId\}\/media`/)
  assert.match(src, /Mengirim media/)
})
