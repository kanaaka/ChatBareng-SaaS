// v4.6.40 — Regresi: media download gagal → retry + mediaMissing + endpoint retry.
//
// Lapor: PDF Titania (msg 81302) → mediaPath NULL → GET /api/media 404 →
// "File wasn't available on site". Fix: download dicoba 3× dgn backoff, gagal
// tetap → mediaMissing=true (placeholder FE), endpoint POST /api/media/:id/retry
// + script backfill-missing-media.cjs.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('pool: retry download media (3× dgn backoff) + mediaMissing saat gagal', () => {
  const src = read('src/wa/pool.js')
  assert.match(src, /const MEDIA_RETRY_MAX = 3/)
  assert.match(src, /async function downloadMediaWithRetry\(/)
  assert.match(src, /downloadMediaWithRetry\(workMsg/)
  // v4.6.41 — mediaMissing kini TIDAK di-set untuk media yang gagal diunduh
  // (mediaDownloadFailed): mediaMissing hanya untuk media import tanpa binary.
  assert.match(src, /if \(!mediaPath\) \{/)
  assert.match(src, /if \(mediaDownloadFailed\) mediaMissing = false/)
  assert.match(src, /mediaMissing,/)
  assert.match(src, /Media download error \(retry habis\):/)
})

test('routes/media: 404 MEDIA_NOT_STORED + POST /:messageId/retry (409 jujur bila payload hilang)', () => {
  const src = read('src/routes/media.js')
  assert.match(src, /code: 'MEDIA_NOT_STORED'/)
  assert.match(src, /router\.post\('\/:messageId\/retry'/)
  assert.match(src, /MEDIA_RETRY_UNAVAILABLE/)
})

test('script backfill tersedia (dry-run default, --apply, --id, --limit)', () => {
  const src = read('scripts/backfill-missing-media.cjs')
  assert.match(src, /--apply/)
  assert.match(src, /--id=/)
  assert.match(src, /--limit=/)
  assert.match(src, /mediaPath: \{ not: null \}.*|mediaPath: null/)
  assert.match(src, /mediaMissing: false/)
})

test('FE: peringatan file belum tersimpan saat mediaPath kosong', () => {
  const src = read('frontend/src/views/ChatDetail.vue')
  assert.match(src, /v-if="!msg\.mediaPath"/)
  assert.match(src, /File belum tersimpan — minta kirim ulang/)
})
