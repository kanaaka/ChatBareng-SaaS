// v4.6.37 — Regresi: media hilang (import tanpa binary) → 404 ringan, bukan 500.
//
// Latar: 7.531 Message.mediaPath (tenant 1+2) menunjuk file yang tidak ada di
// data/media (import history server lama hanya bawa metadata). Tiap CS buka chat
// lama → GET /api/media/:id → fs.readFileSync melempar ENOENT → 500 + stack
// trace → SystemLog banjir.
//
// Fix:
//   1. routes/media.js: file dicek dulu → 404 `media_expired` + warn sekali per
//      message (tanpa stack). mediaMissing=true → 404 langsung tanpa baca disk.
//   2. prisma Message.mediaMissing Boolean default false (ADDITIVE) +
//      scripts/mark-missing-media.cjs (dry-run default) + import menandai.
//   3. FE ChatDetail: placeholder "Media tidak tersedia" saat mediaMissing.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('schema: Message punya kolom mediaMissing (Boolean default false, ADDITIVE)', () => {
  const src = read('prisma/schema.prisma')
  assert.match(src, /mediaMissing\s+Boolean\s+@default\(false\)/)
})

test('routes/media.js: cek file dulu → 404 media_expired, bukan throw 500', () => {
  const src = read('src/routes/media.js')
  assert.match(src, /resolveMediaFilePath/)
  assert.match(src, /fs\.existsSync/)
  assert.match(src, /MEDIA_EXPIRED/)
  assert.match(src, /status\(404\)\.json\(\{ error: 'Media tidak tersedia/)
  // warn dibatasi sekali per message (Set) — tanpa stack trace
  assert.match(src, /const missingWarned = new Set\(\)/)
  assert.match(src, /function warnMissingMediaOnce/)
  assert.match(src, /console\.warn\(`\[Media\] media hilang/)
  // tidak boleh console.error(e) dengan stack utk kasus ini (catch tetap ada utk error lain)
  assert.ok(/if \(message\.mediaMissing\)/.test(src), 'short-circuit mediaMissing')
})

test('skrip migrasi data tersedia (dry-run default, --apply)', () => {
  const src = read('scripts/mark-missing-media.cjs')
  assert.match(src, /--apply/)
  assert.match(src, /mediaMissing: true/)
  assert.match(src, /resolveMediaFilePath/)
  assert.match(src, /prisma\.message\.update/)
})

test('import menandai mediaMissing untuk media yang binary-nya tidak ada', () => {
  const src = read('src/services/historyImport.js')
  assert.match(src, /mediaMissing: \(\(\) => \{/)
  assert.match(src, /existsSync/)
})

test('FE: placeholder saat mediaMissing (tidak memicu request /api/media)', () => {
  const src = read('frontend/src/views/ChatDetail.vue')
  assert.match(src, /v-if="msg\.mediaMissing"/)
  assert.match(src, /Media tidak tersedia \(tidak ikut saat import\)/)
})
