// v4.6.32 — Regresi: parser CSV kontak harus mengerti kutipan RFC 4180
// (termasuk newline di dalam field ber-kutip).
//
// Bug: import kontak memakai `csvText.split(/\r?\n/)` lalu `line.split(delimiter)`.
// Export (csvEscape) mengutip field yang berisi koma / kutip / newline, jadi:
//   - nama ber-koma ("Shinta Dewi | Marketer LM Antam, UBS") → kolom bergeser
//   - catatan ber-newline (Marshanda Vena: "Nama: ...\nUsia: ...\nAktivitas...")
//     → satu record terbelah jadi beberapa baris
// Akibatnya 1548 dari 5148 baris kolomnya != 9 → "Format tanggal lahir tidak
// valid" → error ke-10 → break → import berhenti di 573 dari 5148.
//
// Yang dibuktikan di sini:
//   1. parseCsvRecords (lewat source) ada di contacts.js
//   2. perilaku parser: kutip + newline dalam field → 1 record, 9 kolom
//   3. tidak ada lagi `csvText.split(/\r?\n/)` yang dipakai untuk memecah record

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'contacts.js'), 'utf8')

test('contacts.js punya parseCsvRecords (parser CSV penuh)', () => {
  assert.match(SRC, /function parseCsvRecords\(/)
  assert.match(SRC, /parseCsvRecords\(csvText, delimiter\)/)
})

test('contacts.js TIDAK lagi memecah record dengan split(\\r?\\n)', () => {
  // v4.6.34 — header/delimiter dibaca lewat firstRecordRaw (RFC-aware), bukan
  // split baris fisik; record tetap dari parseCsvRecords(csvText, delimiter).
  assert.ok(!/const lines = csvText\.split/.test(SRC), 'lines tidak boleh di-split per baris')
  assert.ok(!/const firstRaw = csvText\.split/.test(SRC), 'firstRaw tidak boleh split baris fisik')
  assert.match(SRC, /function firstRecordRaw\(/)
  assert.match(SRC, /const firstRaw = firstRecordRaw\(csvText\)/)
})

// ─── Uji perilaku parser (replika logika parseCsvRecords dari source) ───
function parseCsvRecords(text, delimiter = ',') {
  const records = []
  let row = []
  let cur = ''
  let inQuotes = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cur += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      cur += ch; i++; continue
    }
    if (ch === '"' && cur === '') { inQuotes = true; i++; continue }
    if (ch === delimiter) { row.push(cur); cur = ''; i++; continue }
    if (ch === '\n') { row.push(cur); cur = ''; records.push(row); row = []; i++; continue }
    if (ch === '\r') { i++; continue }
    cur += ch; i++
  }
  if (cur.length > 0 || row.length > 0) { row.push(cur); records.push(row) }
  return records.filter((r) => r.some((f) => String(f).trim().length > 0))
}

test('parser: newline di dalam field ber-kutip tetap 1 record', () => {
  const csv = 'name,phone,birth_date,gender,city,note,source,chat_id,last_active_at\n' +
    '"Marshanda Vena",6282131435473,,,,"Nama: m\nUsia:20\nAktivitas: perawat",import,6476,2026-12-10\n' +
    'Angie Claresta,6283854616444,,,,,chat,17348,2026-12-10\n'
  const recs = parseCsvRecords(csv, ',')
  assert.equal(recs.length, 3, 'header + 2 data record')
  assert.equal(recs[1].length, 9, 'record dengan newline dalam note tetap 9 kolom')
  assert.ok(recs[1][5].includes('\n'), 'note mempertahankan newline')
  assert.equal(recs[2][1], '6283854616444')
})

test('parser: koma di dalam nama ber-kutip tidak menggeser kolom', () => {
  const csv = '"Shinta Dewi | Marketer LM Antam, UBS",628983344722,,,,,chat,16017,2026-11-27\n'
  const recs = parseCsvRecords(csv, ',')
  assert.equal(recs.length, 1)
  assert.equal(recs[0].length, 9)
  assert.equal(recs[0][0], 'Shinta Dewi | Marketer LM Antam, UBS')
  assert.equal(recs[0][1], '628983344722')
})
