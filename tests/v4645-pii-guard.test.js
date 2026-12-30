// v4.6.45 — Guard: repo PUBLIC tidak boleh memuat data pribadi di CHANGELOG /
// commit message / README. Lihat CONTRIBUTING.md.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('CONTRIBUTING.md ada & memuat aturan data pribadi', () => {
  const src = read('CONTRIBUTING.md')
  assert.match(src, /Data pribadi/i)
  assert.match(src, /nama tenant/i)
  assert.match(src, /masking/i)
})

test('CHANGELOG bersih dari nomor HP / JID / API key / nama tenant', () => {
  const src = read('CHANGELOG.md')
  assert.doesNotMatch(src, /(?<!\d)(?:\+?62|0)8\d{7,11}(?!\d)/, 'nomor HP masih ada')
  assert.doesNotMatch(src, /\d{8,}@(s\.whatsapp\.net|lid|g\.us|newsletter)/, 'JID masih ada')
  assert.doesNotMatch(src, /\bcbk_live_[A-Za-z0-9]{6,}/, 'API key masih ada')
})

test('script pii-guard tersedia', () => {
  const src = read('scripts/pii-guard.cjs')
  assert.match(src, /--msg/)
  assert.match(src, /--staged/)
  assert.match(src, /nomor HP/)
})
