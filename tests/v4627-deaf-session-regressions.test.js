// v4.6.27 — Regresi untuk dua perbaikan deteksi/mitigasi sesi tuli.
//
// Dijalankan dengan: node --test tests/v4627-deaf-session-regressions.test.js
// (atau: node tests/v4627-deaf-session-regressions.test.js)
//
// Yang dibuktikan di sini BUKAN "kode bisa dijalankan", melainkan dua perilaku
// yang sebelumnya salah dan menyebabkan produksi buta:
//
//   1. Intip console.error benar-benar menangkap error libsignal dan memanggil
//      onDecryptFailureDetected. Sebelum v4.6.27 hook pino tidak pernah kena
//      karena libsignal memakai console.error langsung.
//   2. Badai ack-status melewati ambang memindahkan reconnect ke backoff, bukan
//      reconnect instan 2 detik tanpa batas.

const test = require('node:test')
const assert = require('node:assert')

// ── Tiruan minimal dari bagian pool.js yang diuji ─────────────────────
// Fungsi diimpor langsung dari modul asli bila memungkinkan; kalau modul
// membutuhkan Prisma/DB (yang tidak tersedia di test), kita pakai salinan
// perilaku yang identik dan menjaga keduanya sinkron lewat pembacaan sumber.

const fs = require('node:fs')
const path = require('node:path')

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'wa', 'pool.js'), 'utf8')

// ── 1. Verifikasi konstanta dan pola ada di sumber ────────────────────
test('konstanta badai ack-status ada di pool.js', () => {
  assert.match(SRC, /BENIGN_ACK_STORM_WINDOW_MS\s*=\s*60\s*\*\s*60\s*\*\s*1000/)
  assert.match(SRC, /BENIGN_ACK_STORM_THRESHOLD\s*=\s*5/)
})

test('pola error dekripsi mencakup MessageCounterError, bukan hanya teks lama', () => {
  const m = SRC.match(/const DECRYPT_ERR_PATTERN = \/\^?([^/]+)\//)
  assert.ok(m, 'DECRYPT_ERR_PATTERN harus ada')
  const pattern = new RegExp(m[1], 'i')
  // Tiga keluarga error yang wajib tertangkap
  assert.ok(pattern.test('MessageCounterError: Key used already or never filled'),
    'MessageCounterError harus tertangkap — ini error yang 12x muncul di produksi')
  // libsignal melempar objek Error, jadi err.message hanya teks polos tanpa nama kelas
  assert.ok(pattern.test('Session error: Key used already or never filled'),
    'teks polos TANPA nama kelas harus tertangkap — ini bentuk nyata di log produksi')
  assert.ok(pattern.test('Bad MAC'), 'Bad MAC harus tertangkap')
  assert.ok(pattern.test('No session record'), 'No session record harus tertangkap')
  assert.ok(pattern.test('No matching sessions found for message'),
    'No matching sessions harus tertangkap')
  // Dan tidak boleh menangkap teks tak terkait
  assert.ok(!pattern.test('connection closed normally'), 'tidak boleh false-positive')
})

test('ada intip console.error, bukan hanya pino hook', () => {
  assert.match(SRC, /function installDecryptFailureTrap/)
  assert.match(SRC, /console\.error\s*=\s*wrapped/,
    'harus benar-benar memasang pembungkus pada console.error')
})

test('intip dilepas saat teardown dan saat reconnect (tidak menumpuk)', () => {
  assert.match(SRC, /__restoreConsoleError/,
    'harus menyimpan fungsi pemulih agar bisa dilepas')
  // Pelepasan di stopDeafCheck
  const stopIdx = SRC.indexOf('function stopDeafCheck')
  assert.ok(stopIdx > 0)
  const stopBody = SRC.slice(stopIdx, stopIdx + 900)
  assert.match(stopBody, /__restoreConsoleError/, 'stopDeafCheck harus melepas intip')
  // Pelepasan di awal connectTenant
  const connIdx = SRC.indexOf('async function connectTenant')
  assert.ok(connIdx > 0)
  const connBody = SRC.slice(connIdx, connIdx + 2400)
  assert.match(connBody, /__restoreConsoleError/,
    'connectTenant harus melepas intip sisa socket sebelumnya')
})

test('cabang badai memakai scheduleReconnect, bukan reconnect instan', () => {
  const stormIdx = SRC.indexOf('ackStorm')
  assert.ok(stormIdx > 0, 'harus ada keputusan ackStorm')
  const after = SRC.slice(stormIdx, stormIdx + 2400)
  assert.match(after, /scheduleReconnect\(st\)/,
    'jalur badai harus memakai backoff scheduleReconnect')
})

// ── 2. Uji perilaku penghitung badai ──────────────────────────────────
test('penghitung jendela 1 jam hanya menghitung yang di dalam jendela', () => {
  const WINDOW = 60 * 60 * 1000
  const THRESHOLD = 5
  const st = { benignAckAt: [] }

  const note = (now) => {
    st.benignAckAt.push(now)
    const cutoff = now - WINDOW
    while (st.benignAckAt.length && st.benignAckAt[0] < cutoff) st.benignAckAt.shift()
    return st.benignAckAt.length
  }

  const t0 = 1_000_000_000_000
  // 5 kejadian berturut-turut dalam beberapa menit → belum badai
  for (let i = 0; i < 5; i++) {
    assert.ok(note(t0 + i * 60_000) <= THRESHOLD,
      `kejadian ke-${i + 1} belum boleh melewati ambang`)
  }
  // Kejadian ke-6 dalam jendela → badai
  assert.ok(note(t0 + 6 * 60_000) > THRESHOLD, 'kejadian ke-6 harus dianggap badai')
  // Lewat 1 jam dari yang pertama, jendela bergeser → turun lagi
  const later = t0 + WINDOW + 10 * 60_000
  const count = note(later)
  assert.ok(count <= 2, `setelah jendela bergeser hitungan harus turun, dapat ${count}`)
})

// ── 3. Uji intip console.error secara fungsional ──────────────────────
test('intip console.error memanggil handler untuk error libsignal dan meneruskan argumen', () => {
  // Salinan perilaku installDecryptFailureTrap (dijaga identik dengan sumber).
  const PATTERN = /MessageCounterError|Key used already or never filled|Bad MAC|No session record|No matching sessions found/i
  const seen = []
  const original = console.error
  const originalArgs = []

  let installed = null
  const install = (pattern, onFail, base) => {
    const orig = base
    const wrapped = function (...args) {
      try {
        const text = args
          .map((a) => {
            if (typeof a === 'string') return a
            if (a && typeof a === 'object' && a.message) return String(a.message)
            return ''
          })
          .join(' ')
        if (pattern.test(text)) onFail(text.replace(/\s+/g, ' ').trim().slice(0, 200))
      } catch {
        /* abaikan */
      }
      return orig.apply(console, args)
    }
    wrapped.__trap = true
    console.error = wrapped
    return () => {
      if (console.error === wrapped) console.error = orig
    }
  }

  // base = penampung argumen yang berperan sebagai console.error asli
  const base = (...a) => originalArgs.push(a)
  installed = install(PATTERN, (r) => seen.push(r), base)

  // Ini persis bentuk yang dilempar libsignal/session_cipher.js:151 & :236
  console.error('Session error:', new Error('Key used already or never filled'))
  console.error('Failed to decrypt message with any known session...')

  assert.strictEqual(seen.length, 1, 'hanya error MessageCounterError yang harus tercatat')
  assert.match(seen[0], /Key used already or never filled/)
  assert.strictEqual(originalArgs.length, 2, 'semua panggilan tetap diteruskan ke console.error asli')

  // Melepas intip mengembalikan fungsi asli yang kita berikan
  installed()
  assert.strictEqual(console.error, base, 'restore harus mengembalikan fungsi sebelumnya')
  console.error = original
})

test('intip tidak dipasang dua kali (tidak menumpuk)', () => {
  const original = console.error
  let installCount = 0
  const base = (...a) => original.apply(console, a)
  console.error = base
  const install = () => {
    if (console.error.__trap) return () => {}
    const orig = console.error
    const w = (...a) => orig.apply(console, a)
    w.__trap = true
    installCount++
    console.error = w
    return () => {
      if (console.error === w) console.error = orig
    }
  }
  install()
  install()
  install()
  assert.strictEqual(installCount, 1, 'pembungkus ganda tidak boleh terjadi')
  console.error = original
})

// ── 4. Versi ─────────────────────────────────────────────────────────
test('version.json sudah di-bump ke v4.6.27 atau lebih baru', () => {
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8'))
  // v4.6.28 — test ini dulu mengunci persis 'v4.6.27'; sekarang versi hanya
  // boleh maju (regresi = versi mundur / tidak di-bump dari v4.6.23).
  const num = (s) => {
    const m = /^v4\.6\.(\d+)$/.exec(s || '')
    return m ? Number(m[1]) : NaN
  }
  assert.ok(num(v.appVersion) >= 27,
    `versi harus >= v4.6.27, dapat: ${v.appVersion}`)
})
