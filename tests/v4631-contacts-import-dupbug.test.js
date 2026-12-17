// v4.6.31 — Regresi: import kontak CSV selalu gagal (0 created) saat tenant
// punya kuota kontak (maxContacts != null).
//
// Bug: `seenPhones` (Set dedup) dipakai DUA loop —
//   1. loop pra-hitung kuota (hanya jalan kalau quota.max != null)
//   2. loop import sesungguhnya
// Loop #1 mengisi seenPhones dengan SEMUA phone di CSV. Lalu loop #2 melihat
// setiap phone "sudah ada" → anggap duplikat → skip + push error, break setelah
// 10 error. Hasilnya created=0, progress nyangkut di ~0%, lalu finishJob
// mengirim 100% → notifikasi "selesai" palsu.
//
// Yang dibuktikan di sini:
//   1. loop pra-hitung kuota memakai Set sendiri (bukan seenPhones).
//   2. seenPhones hanya dipakai di loop import utama.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'contacts.js'), 'utf8')

// Ambil potongan kode loop pra-hitung kuota (antara 'kuota kontak' dan
// 'for (let i = startIdx' pertama sesudahnya).
function quotaLoopBlock() {
  // pakai lastIndexOf: ada 3 komentar serupa di file ini (yang terakhir = di import,
  // dua sebelumnya di require & di POST /contacts)
  const start = SRC.lastIndexOf('// v3.4 — kuota kontak: hitung NEW rows')
  assert.ok(start >= 0, 'blok kuota kontak harus ada')
  const end = SRC.indexOf('for (let i = startIdx', start)
  assert.ok(end > start, 'loop pra-hitung harus ada')
  // sertakan awal loop-nya (sampai 'newCount++' + sedikit konteks)
  const nc = SRC.indexOf('newCount++', end)
  assert.ok(nc > end, 'newCount++ harus ada di dalam loop pra-hitung')
  return SRC.slice(start, nc + 60)
}

test('loop pra-hitung kuota TIDAK memakai seenPhones', () => {
  const block = quotaLoopBlock()
  // buang komentar baris (// ...) supaya penjelasan yang menyebut seenPhones
  // tidak dihitung sebagai pemakaian kode
  const code = block
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n')
  assert.ok(
    !/seenPhones/.test(code),
    'loop pra-hitung kuota tidak boleh memakai seenPhones (tabrakan dengan loop import)'
  )
  assert.ok(/countedPhones/.test(code), 'loop pra-hitung kuota harus memakai Set sendiri (countedPhones)')
})

test('seenPhones tetap dipakai di loop import utama (dedup CSV)', () => {
  const idx = SRC.indexOf('countedPhones')
  assert.ok(idx > 0, 'countedPhones ada')
  const after = SRC.slice(idx)
  assert.ok(/seenPhones/.test(after), 'seenPhones masih dipakai untuk dedup di loop import')
})

test('ada 2 Set dedup terpisah: countedPhones dan seenPhones', () => {
  assert.match(SRC, /const countedPhones = new Set\(\)/)
  assert.match(SRC, /const seenPhones = new Set\(\)/)
})
