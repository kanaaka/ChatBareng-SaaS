// v4.6.41 — Regresi: media gagal diunduh saat masuk dibedakan dari media import
// (mediaMissing) + payload (url/mediaKey/directPath) disimpan supaya retry
// download BENERAN jalan tanpa minta pengirim kirim ulang.
//
// Lapor: chat Hafran (6281395012426) 10:31 — 2 image mediaMissing=true,
// mediaPath NULL, log "Media download error (retry habis): fetch failed",
// FE menampilkan "Media tidak tersedia (tidak ikut saat import)" (label salah).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('schema: Message punya mediaDownloadFailed + mediaPayload (ADDITIVE)', () => {
  const src = read('prisma/schema.prisma')
  assert.match(src, /mediaDownloadFailed\s+Boolean\s+@default\(false\)/)
  assert.match(src, /mediaPayload\s+String\?/)
})

test('migration additive: ALTER TABLE Message ADD COLUMN 2x (tanpa destructive)', () => {
  const sql = read('prisma/migrations/2026122600000000_v4641_media_download_failed/migration.sql')
  assert.match(sql, /ADD COLUMN "mediaDownloadFailed" BOOLEAN NOT NULL DEFAULT false/)
  assert.match(sql, /ADD COLUMN "mediaPayload" TEXT/)
  assert.doesNotMatch(sql, /DROP|DELETE|TRUNCATE/i)
})

test('pool: gagal download → mediaDownloadFailed + payload; mediaMissing TIDAK di-set', () => {
  const src = read('src/wa/pool.js')
  assert.match(src, /mediaDownloadFailed = true/)
  assert.match(src, /mediaPayload = buildMediaPayload\(mediaMsg, mediaType, mediaMime\)/)
  assert.match(src, /if \(mediaDownloadFailed\) mediaMissing = false/)
  assert.match(src, /function buildMediaPayload\(/)
  assert.match(src, /out\.mediaKey = Buffer\.from\(mediaMsg\.mediaKey\)\.toString\('base64'\)/)
  // payload dienkripsi at-rest sebelum disimpan
  assert.match(src, /mediaPayload: mediaPayload \? encryptText\(mediaPayload\) : null/)
  // payload tidak pernah dikirim ke FE lewat socket
  assert.match(src, /delete payload\.mediaPayload/)
})

test('routes/media retry: download BENERAN pakai payload tersimpan (bukan 409 selalu)', () => {
  const src = read('src/routes/media.js')
  assert.match(src, /if \(!message\.mediaPayload\)/)
  assert.match(src, /payload = JSON\.parse\(decryptTextSafe\(message\.mediaPayload\)\)/)
  assert.match(src, /downloadMediaMessage\(synthetic, 'buffer'/)
  assert.match(src, /mediaMissing: false, mediaDownloadFailed: false, mediaPayload: null/)
  assert.match(src, /MEDIA_RETRY_UNAVAILABLE/)
})

test('FE: label beda utk mediaDownloadFailed + tombol retry', () => {
  const src = read('frontend/src/views/ChatDetail.vue')
  assert.match(src, /v-else-if="msg\.mediaDownloadFailed"/)
  assert.match(src, /Media gagal diunduh saat masuk/)
  assert.match(src, /retryMedia\(msg\)/)
  assert.match(src, /api\.post\(`\/api\/media\/\$\{msg\.id\}\/retry`\)/)
  // label import tetap ada utk mediaMissing
  assert.match(src, /Media tidak tersedia \(tidak ikut saat import\)/)
})

test('chats: mediaPayload tidak dikirim ke FE (detail + search)', () => {
  const src = read('src/routes/chats.js')
  assert.match(src, /delete m\.mediaPayload/)
})
