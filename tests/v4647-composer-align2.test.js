// v4.6.47 — Fix lanjutan composer mobile: textarea inline-block menambah 7px
// descender gap di wrapper → textarea 7px lebih tinggi dari tombol + / send
// (bottom 57 vs 64) → kelihatan tidak sejajar. Fix: textarea `block`
// (menghapus baseline gap), tombol + pakai flex center 44px (w-11 h-11).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const src = fs.readFileSync(path.join(ROOT, 'frontend/src/views/ChatDetail.vue'), 'utf8')

test('textarea composer pakai `block` (hilangkan gap inline-block)', () => {
  assert.match(src, /class="block w-full px-4 py-2\.5 border/)
  assert.doesNotMatch(src, /class="w-full px-4 py-2\.5 border/)
})

test('tombol + mobile 44px flex center (ikon benar-benar tengah)', () => {
  assert.match(src, /class="w-11 h-11 rounded-full text-gray-500 hover:text-wa-green hover:bg-gray-100 disabled:opacity-50 flex items-center justify-center flex-shrink-0"/)
})

test('tombol send tetap 44px', () => {
  assert.match(src, /bg-wa-green text-white rounded-full w-11 h-11/)
})
