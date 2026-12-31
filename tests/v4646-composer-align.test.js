// v4.6.46 — Regresi UX mobile: tombol send (w-10 h-10 = 40px) tidak sejajar
// dengan tombol "+" (min 44px) & textarea (≈44px) di composer (flex items-end).
// Fix: tombol send/sending jadi w-11 h-11 (44px) = sama dengan + dan textarea.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const src = fs.readFileSync(path.join(ROOT, 'frontend/src/views/ChatDetail.vue'), 'utf8')

test('tombol send & sending 44px (w-11 h-11), bukan w-10 h-10', () => {
  const i = src.indexOf("bg-wa-green text-white rounded-full")
  assert.ok(i > 0)
  assert.match(src.slice(i - 200, i + 200), /w-11 h-11/)
  const j = src.indexOf("bg-gray-400 text-white rounded-full")
  assert.match(src.slice(j - 200, j + 200), /w-11 h-11/)
  // tidak boleh masih ada tombol send ukuran 40
  assert.doesNotMatch(src, /bg-wa-green text-white rounded-full w-10 h-10/)
})

test('tombol + mobile tetap 44px (min-width/min-height) & composer items-end', () => {
  assert.match(src, /style="min-width: 44px; min-height: 44px;"/)
  assert.match(src, /p-3 flex items-end gap-2 flex-shrink-0 relative/)
})
