// v3.2 — WA connection pool per tenant (REAL implementation).
//
// Port dari wa-cs-hub-saas v2 pool.js (889 baris, sudah dipakai produksi) +
// upgrade dari baileys.js v0.15.x non-SaaS (lesson 408-loop, cleanup socket,
// pairing dual-mode). Kontrak interface fase 1 TIDAK berubah.
//
// Perubahan vs v2:
//   - Browser kanonik Browsers.ubuntu('Chrome') — lesson v0.13.8b non-SaaS:
//     nama custom ("WA CS Hub (...)") ditolak IQ 400 saat PAIRING CODE; QR aman.
//   - getMessage decrypt-aware (v3 textCrypto 'enc:v1:' — pesan lama terenkripsi).
//   - processIncomingMessage/syncContactFromChat = versi v3 fase 1 yang sudah
//     lebih kaya (CSAT consume, auto-reopen, menu gateway, auto-reply hook,
//     grup via services/groups, push, queue) — TIDAK ditimpa versi v2.
//   - WA_DISABLED=1 tetap didukung penuh (kill-switch, endpoint kembalikan
//     {disabled:true}, bootstrap no-op).
const path = require('path')
const fs = require('fs')
// v4.6.4 — SystemLog capture terstruktur (spec D2.5): error pool/koneksi WA masuk
// log superadmin module=wa (best-effort, non-fatal).
const systemLog = require('../services/systemLog')
const P = require('pino')
const QRCode = require('qrcode')
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  downloadMediaMessage,
  USyncQuery,
  USyncUser,
  buildAckStanza,
} = require('@whiskeysockets/baileys')
const { Boom } = require('@hapi/boom')

const config = require('../config')
const prisma = require('../prisma')
const broadcast = require('../socket/broadcast')
const queue = require('../socket/queue')
const push = require('../push')
const { saveMedia } = require('./media')
// v3.7 — anti-duplicate re-link kontak orphan (helper shared C1–C4)
const { relinkOrphanContact } = require('../utils/contactRelink')

// tenantId (number) → socket state object
// ═══ v3.9 — MULTI-NOMOR: key = `${tenantId}:${slot}` (slot 0..2). Slot-0 = slot
// utama (dir sesi = Tenant.waSessionDir existing — JANGAN migrasi); slot 1/2 =
// dir tenant-<id>/slot-<slot>. Semua helper lama default slot-0 → zero change
// utk tenant 1 nomor (spec §0 HARD RULE).
const pool = new Map()

// v4.6.21 — penghitung kegagalan dekripsi per (tenant, slot) untuk sesi berjalan.
// Dipakai mendeteksi sesi kripto rusak (badSession) yang tidak terlihat dari
// status connection: socket terbuka, tapi semua pesan masuk gagal dibaca.
const decryptFailureCounts = new Map()

// ═══ v4.6.22 — stream error `ack` kelas status BUKAN gangguan koneksi ═══
//
// Kasus nyata 2026-12-07 (tenant-8, tenant-10, slot-1 tenant Parahita): koneksi
// diputus server setiap ~47-50 menit, 81x per 24 jam, dengan node:
//   {"tag":"stream:error","attrs":{},"content":[{"tag":"ack","attrs":{
//      "class":"status","type":"media","id":"AC32A9..."}}]}
//
// Baileys memetakannya lewat generics.js:292
//   statusCode = +(node.attrs.code || CODE_MAP[reason] || badSession)
// 'ack' tidak ada di CODE_MAP dan node tidak membawa attrs.code, jadi hasilnya
// jatuh ke 500 (badSession) — angka yang sama dengan sesi kripto rusak.
//
// Padahal artinya lain sama sekali: server menolak SATU operasi status (upload
// media story), bukan menolak sesi. Membalasnya dengan reconnect persis yang
// membuat pesan pelanggan hilang: selama socket ditutup, pesan yang datang
// tidak pernah diterima.
//
// Jadi node seperti ini dikenali terpisah dan TIDAK dijadikan alasan disconnect.
// Tag `ack` generik (tanpa class/status) sengaja TIDAK termasuk: itu ack
// kegagalan nyata dan harus tetap memicu retry.
function isBenignStatusAckNode(node) {
  if (!node || node.tag !== 'ack') return false
  const classAttr = node.attrs && node.attrs.class
  return typeof classAttr === 'string' && classAttr.toLowerCase() === 'status'
}

const WA_NOT_CONNECTED_MSG = 'WhatsApp belum terhubung untuk tenant ini'
const WA_DISABLED_MSG = 'WhatsApp disabled (WA_DISABLED=1) — fitur WA mati di fase 1'

// v4.6.22 — jeda reconnect untuk putus karena ack status/media. Pendek, karena
// socket perlu dibuka lagi secepatnya supaya pesan pelanggan tidak menumpuk di
// antrean server. Tidak memakai RECONNECT_DELAYS_MS karena itu sengaja panjang
// untuk menahan gangguan berulang, sementara kejadian ini bukan gangguan sesi.
const BENIGN_ACK_RECONNECT_DELAY_MS = 2000

// ═══ v4.6.27 — BATAS reconnect ack-status + alarm deranya ═══════════════
//
// Kenapa ini ada. v4.6.22 memberi jalur `ack class=status` reconnect 2 detik
// TANPA hitungan dan TANPA backoff (lihat cabang `benignStatusAck` di bawah:
// `return` sebelum scheduleReconnect, jadi RECONNECT_DELAYS_MS dan
// MAX_RECONNECT_ATTEMPTS tidak berlaku). Niatnya benar saat ditulis: satu ack
// status bukan kerusakan sesi.
//
// Masalahnya terukur di produksi 2026-12-09..11: server memutus SIKLUS PENUH
// tiap ~50 menit, jadi reconnect instan terjadi 73x dalam 3 hari. Tiap
// reconnect memuat ulang state Signal dari disk; bila penulisan belum selesai,
// yang dimuat versi dengan chainKey.counter mundur -> fillMessageKeys tidak
// mengisi -> MessageCounterError 'Key used already or never filled'
// (libsignal/session_cipher.js:232-239). Karena storeRecord hanya dipanggil
// SETELAH sukses (baris 184), disk tidak pernah maju, dan reconnect berikutnya
// memutar ulang state mundur yang sama. Hasilnya: tenant-10 slot-1 tuli
// permanen 12 jam tanpa satu pun pemulihan.
//
// Jadi jumlah putus-sejenis itu SENDIRI adalah sinyal: satu-dua kali = gangguan,
// lebih dari itu = server sedang memutus siklus penuh dan reconnect instan
// memperburuk keadaan. Lewat ambang, kita pindah ke backoff biasa (yang juga
// berhenti di MAX_RECONNECT_ATTEMPTS) dan menaikkan alarm supaya admin tahu.
const BENIGN_ACK_STORM_WINDOW_MS = 60 * 60 * 1000 // 1 jam
const BENIGN_ACK_STORM_THRESHOLD = 5 // >5x dalam 1 jam = badai, bukan gangguan

// ═══ v4.6.24 — AMBANG "CONNECTED TAPI TULI" ═══════════════════════
//
// Berapa lama sesi boleh menyatakan Connected tanpa satu pun pesan masuk
// sebelum dianggap SUSPEK TULI. Dipilih 25 menit karena:
//   - Pola reconnect slot-1 adalah ~50 menit, jadi 25 menit = setengah siklus
//     (cukup awal untuk menangkap kerusakan sebelum klinik buka jam 08:00).
//   - Trafik normal tenant klinik tidak pernah 25 menit sepi pada jam kerja.
//   - TIDAK memicu auto-logout / hapus sesi. Kanaka (2026-12-09): "Kasih
//     Notifikasi kalau nomornya saat sesi terdeteksi rusak." Deteksi saja.
const DEAF_SUSPECT_MINUTES = 25
// Jangan periksa sebelum sesi sempat hidup sebentar (hindari alarm saat connect).
const DEAF_CHECK_INTERVAL_MS = 5 * 60 * 1000

// Reconnect backoff: 5s → 10s → 30s → 60s → 60s, MAX 5x lalu berhenti
// (status 'failed'). JANGAN infinite loop reconnect.
const RECONNECT_DELAYS_MS = [5000, 10000, 30000, 60000, 60000]
const MAX_RECONNECT_ATTEMPTS = RECONNECT_DELAYS_MS.length

// v3.9 — hard cap slot (spec §1: 0..2, maks 3)
const MAX_SLOT = 2

function slotKey(tenantId, slot) {
  return `${Number(tenantId)}:${Number(slot) || 0}`
}

function defaultSessionDir(tenantId, slot = 0) {
  const s = Number(slot) || 0
  const base = path.resolve(config.waSessionDir, `tenant-${Number(tenantId)}`)
  // slot-0 = dir LAMA (tenant-<id>) — kompatibilitas sesi existing (HARD RULE)
  return s === 0 ? base : path.join(base, `slot-${s}`)
}

function tenantState(tenantId, slot = 0) {
  const key = slotKey(tenantId, slot)
  let st = pool.get(key)
  if (!st) {
    st = {
      tenantId: Number(tenantId),
      slot: Number(slot) || 0,
      sock: null,
      currentQR: null,
      connectionState: 'disconnected',
      phoneNumber: null,
      baileysVersion: null,
      // v4.6.20 — alasan kegagalan terakhir, disurfacekan ke /api/wa/status
      // supaya admin tenant melihat penyebabnya, bukan hanya 'failed'.
      lastError: null,
      // v4.6.21 — penyebab disconnect spesifik ('badSession'), dipakai UI untuk
      // membedakan logout biasa dari sesi kripto rusak.
      lastDisconnectReason: null,
      // v4.6.20 — versi WA Web terakhir yang benar-benar diterima dari sumber
      // tepercaya; dipakai isVersionLikelyCurrent() untuk mengklasifikasi 405.
      knownGoodVersion: null,
      reconnectTimeoutId: null,
      reconnectAttempts: 0,
      isConnecting: false,
      manualDisconnect: false,
      saveCreds: null,
      // ═══ v4.6.24 — deteksi "Connected tapi tuli" ═══════════════════
      //
      // Kasus 2026-12-07..09 (tenant-10 Parahita SLOT-1, nomor 26888): sesi
      // melaporkan "Connected sebagai +62..." tapi TIDAK SATU PUN pesan masuk
      // selama berjam-jam. Terukur dari log produksi:
      //   - 64 siklus connect slot-1 dalam rentang 7-9 Des.
      //   - 50 dari 64 siklus: 0 pesan masuk, 0 receipts.
      //   - Setelah scan QR ulang (8 Des 12:26 WIB), inbound benar-benar mati
      //     lagi pada 8 Des 20:49 WIB — bertahan hanya 8 jam 22 menit.
      //   - Slot-0 (nomor 28880) di tenant yang sama: normal terus.
      //
      // Akar masalah: reconnect ack (~tiap 50 menit, delay 2 detik, TANPA
      // hitung attempt) memuat ulang auth state dari disk, dan saveCreds
      // bersifat fire-and-forget. Akibatnya state kripto yang lebih maju di
      // memori bisa tertimpa versi basi di disk -> Bad MAC / MessageCounterError
      // -> Baileys membuang pesan gagal-dekripsi SEBELUM messages.upsert,
      // sehingga aplikasi tidak punya jejak apa pun dan status tetap hijau.
      //
      // Perbaikan di sini bukan menyembuhkan kripto (itu wewenang Baileys),
      // tapi MEMBUAT KEADAAN TULI TERLIHAT: catat kapan pesan terakhir benar-
      // benar masuk, dan naikkan alarm bila Connected terlalu lama tanpa inbound.
      lastInboundAt: null,       // epoch ms pesan masuk terakhir (any slot)
      lastInboundCycleAt: null,  // epoch ms saat siklus connect berjalan mulai
      inboundInCycle: 0,         // jumlah pesan masuk pada siklus berjalan
      deafAlerted: false,        // sudah di-alert untuk siklus ini?
      deafTimer: null,           // timer pemeriksa tuli
      connectedAt: null,         // epoch ms saat 'Connected' terakhir
      // v3.5 — in-memory Set per socket: LID yang sudah pernah dikirim
      // requestPhoneNumber (hindari spam). Reset saat connect (reconnect baru).
      requestPhoneSentSet: new Set(),
    }
    pool.set(key, st)
  }
  return st
}

// v3.9 — logger slot-aware. Kompatibel dengan panggilan lama:
//   log(tid, 'msg')                    → [WA:tenant-<tid>]
//   log(tid, slot, 'msg')              → [WA:tenant-<tid>:slot-<n>] (slot>0) / [WA:tenant-<tid>] (slot-0)
//   log(tid, {slot:1}, 'msg')          → [WA:tenant-<tid>:slot-1]
function slotPrefix(tenantId, slot) {
  const s = Number(slot) || 0
  return `[WA:tenant-${Number(tenantId)}${s ? `:slot-${s}` : ''}]`
}

function log(tenantId, slot, ...args) {
  if (slot === undefined || (typeof slot === 'object' && slot !== null && !(('slot') in slot))) {
    console.log(slotPrefix(tenantId, 0), slot === undefined ? '' : slot, ...args)
    return
  }
  if (typeof slot === 'object' && slot !== null) { console.log(slotPrefix(tenantId, slot.slot), ...args); return }
  console.log(slotPrefix(tenantId, slot), ...args)
}

function logErr(tenantId, slot, ...args) {
  if (slot === undefined || (typeof slot === 'object' && slot !== null && !(('slot') in slot))) {
    console.error(slotPrefix(tenantId, 0), slot === undefined ? '' : slot, ...args)
    return
  }
  if (typeof slot === 'object' && slot !== null) { console.error(slotPrefix(tenantId, slot.slot), ...args); return }
  console.error(slotPrefix(tenantId, slot), ...args)
}

// ─── Broadcast helper (socket.io, room tenant:<id>) ────────────────

function broadcastWaStatus(st, extra = {}) {
  broadcast.emitToTenant(st.tenantId, 'wa_status', {
    connected: st.connectionState === 'open',
    qrNeeded: st.connectionState === 'qr',
    state: st.connectionState,
    phoneNumber: st.phoneNumber,
    // v3.9 — slot context (additive; slot-0 = compat)
    slot: st.slot || 0,
    ...extra,
  })
}

// ─── v3.9 — TenantNumber DB helpers (sumber kebenaran slot) ───────

/**
 * listTenantNumbers(tenantId) → baris TenantNumber milik tenant (asc slot).
 * Bila BELUM ADA baris sama sekali → SINTETIS slot-0 (agar tenant lama berperilaku
 * 1 slot tanpa perlu backfill — spec §0 zero change).
 */
async function listTenantNumbers(tenantId) {
  const tid = Number(tenantId)
  const rows = await prisma.tenantNumber.findMany({ where: { tenantId: tid }, orderBy: { slot: 'asc' } })
  if (rows.length === 0) {
    return [{ id: 0, tenantId: tid, slot: 0, label: null, waSessionDir: null, routeMode: 'pool', assignedAgentId: null, reassignOffline: false, _synthetic: true }]
  }
  return rows
}

/**
 * getTenantNumber(tenantId, slot) → row slot itu; fallback sintetis slot-0.
 */
async function getTenantNumber(tenantId, slot = 0) {
  const tid = Number(tenantId)
  const s = Number(slot) || 0
  const row = await prisma.tenantNumber.findUnique({ where: { tenantId_slot: { tenantId: tid, slot: s } } })
  if (row) return row
  if (s === 0) return (await listTenantNumbers(tid))[0]
  return null
}

/**
 * ensureSlot0Row — saat connect slot-0 tanpa baris DB, buat baris slot-0 (idempoten)
 * supaya kuota (baris yang ADA) selalu eksplisit. Gagal → non-fatal (sintetis tetap jalan).
 */
async function ensureSlot0Row(tenantId, sessionDir) {
  try {
    const existing = await prisma.tenantNumber.findUnique({ where: { tenantId_slot: { tenantId: Number(tenantId), slot: 0 } } })
    if (existing) return existing
    return await prisma.tenantNumber.create({ data: { tenantId: Number(tenantId), slot: 0, waSessionDir: sessionDir || null } })
  } catch (e) {
    logErr(tenantId, 0, 'ensureSlot0Row error (non-fatal):', e.message)
    return null
  }
}

/**
 * resolveRouteForSlot(tenantId, slot) → 'assigned' | 'pool' utk pesan masuk slot itu.
 * tenant.waMode = pool → 'pool' SELALU (zero change); assigned → assigned (slot apapun);
 * mix → slot.routeMode.
 * Fallback aman: gagal baca DB → 'pool' (perilaku existing).
 */
async function resolveRouteForSlot(tenantId, slot) {
  const tid = Number(tenantId)
  const s = Number(slot) || 0
  try {
    const tenant = await prisma.tenant.findUnique({ where: { id: tid }, select: { waMode: true } })
    const mode = tenant?.waMode || 'pool'
    if (mode === 'assigned') return 'assigned'
    if (mode === 'mix') {
      const row = await prisma.tenantNumber.findUnique({ where: { tenantId_slot: { tenantId: tid, slot: s } } })
      if (row && row.routeMode === 'assigned') return 'assigned'
      return 'pool'
    }
    return 'pool'
  } catch (e) {
    logErr(tid, s, 'resolveRouteForSlot error (fail-open → pool):', e.message)
    return 'pool'
  }
}

// ─── Bootstrap (dipanggil server.js via baileys.connectToWhatsApp) ──

async function connectAllTenants() {
  if (config.waDisabled) {
    console.log('[WA] WA disabled (WA_DISABLED=1) — skipping Baileys bootstrap entirely')
    return
  }
  try {
    const tenants = await prisma.tenant.findMany({ where: { status: 'active' }, orderBy: { id: 'asc' }, include: { numbers: { orderBy: { slot: 'asc' } } } })
    if (tenants.length === 0) {
      console.log('[WA] Pool: no active tenants yet')
    }
    for (const t of tenants) {
      // v3.9 — connect SEMUA slot terdaftar (baris TenantNumber). Tanpa baris → slot-0 saja.
      const slots = (t.numbers && t.numbers.length > 0) ? t.numbers.map((n) => n.slot) : [0]
      for (const slot of slots) {
        try {
          await connectTenant(t.id, { slot })
        } catch (e) {
          logErr(t.id, slot, 'connectTenant error:', e.message)
        }
      }
    }
  } catch (e) {
    console.error('[WA] Pool bootstrap error:', e.message)
    void systemLog.logError('Pool bootstrap error', { module: 'wa', err: e })
  }
}

/**
 * Connect satu tenant+SLOT: socket Baileys + auth dir milik tenant/slot itu.
 * v3.9 — slot-0 = dir lama (Tenant.waSessionDir); slot 1/2 = tenant-<id>/slot-<n>
 * (atau TenantNumber.waSessionDir eksplisit). Guard double-connect per-slot.
 * opts.slot default 0 — SEMUA caller lama tidak berubah (zero change §0).
 */
/**
 * v4.6.20 — Apakah versi WA Web yang kita pakai kemungkinan sudah mutakhir?
 *
 * Dipakai HANYA untuk mengklasifikasi HTTP 405: 405 dari WhatsApp biasanya berarti
 * "client too old", tapi proxy/gangguan layanan juga bisa memberi 405. Kalau versi
 * kita terbukti diambil dari sw.js WhatsApp yang live, kita tidak boleh langsung
 * menyerah — lebih baik retry sebagai error transien.
 *
 * @returns {boolean} true bila versi tersimpan berasal dari sumber live.
 */
function isVersionLikelyCurrent() {
  return !!(global.__waWebVersionFromLiveSource && global.__waWebVersionFetchedAt &&
    Date.now() - global.__waWebVersionFetchedAt < 24 * 60 * 60 * 1000)
}

async function connectTenant(tenantId, opts = {}) {
  if (config.waDisabled) {
    throw new Error(WA_DISABLED_MSG)
  }
  const tid = Number(tenantId)
  if (!Number.isFinite(tid)) throw new Error('Invalid tenant id')
  const slot = Number(opts.slot) || 0
  if (slot < 0 || slot > MAX_SLOT) throw new Error(`Slot ${slot} tidak valid (0..${MAX_SLOT})`)

  const tenant = await prisma.tenant.findUnique({ where: { id: tid }, include: { numbers: { where: { slot } } } })
  if (!tenant) throw new Error(`Tenant ${tid} not found`)
  if (tenant.status !== 'active') throw new Error(`Tenant ${tid} is ${tenant.status} — connect ditolak`)
  // v3.9 — slot 1/2 WAJIB terdaftar di TenantNumber (slot-0 boleh implisit = compat)
  if (slot !== 0 && (!tenant.numbers || tenant.numbers.length === 0)) {
    throw new Error(`Slot ${slot} belum terdaftar untuk tenant ${tid} — tambahkan via Admin/Superadmin dulu`)
  }
  const numberRow = tenant.numbers?.[0] || null

  const st = tenantState(tid, slot)
  if (st.isConnecting) {
    log(tid, slot, 'connectTenant() already in progress, skipping')
    return st
  }
  if (st.sock && ['connecting', 'qr', 'open'].includes(st.connectionState)) {
    return st // sudah hidup — jangan double-connect
  }

  // v4.6.27 — lepas intip console.error sisa socket sebelumnya. Teardown tidak
  // selalu lewat stopDeafCheck (mis. jalur reconnect sukses), jadi pembersihan
  // di sini yang menjamin tepat satu pembungkus aktif per socket.
  if (Array.isArray(st.__restoreConsoleError) && st.__restoreConsoleError.length) {
    for (const restore of st.__restoreConsoleError) {
      try {
        restore()
      } catch {
        // tidak fatal
      }
    }
    st.__restoreConsoleError = []
  }
  if (st.reconnectTimeoutId) {
    clearTimeout(st.reconnectTimeoutId)
    st.reconnectTimeoutId = null
  }

  st.isConnecting = true
  st.manualDisconnect = false
  st.currentQR = null

  // Auth dir per tenant+slot.
  // slot-0: dir lama (Tenant.waSessionDir) — SAMA dgn sebelum v3.9 (HARD RULE).
  // slot>0: TenantNumber.waSessionDir bila di-set; else default tenant-<id>/slot-<n>.
  let sessionDir
  if (slot === 0) {
    sessionDir = tenant.waSessionDir
    if (!sessionDir) {
      sessionDir = defaultSessionDir(tid, 0)
      await prisma.tenant.update({ where: { id: tid }, data: { waSessionDir: sessionDir } })
      log(tid, 0, `Session dir di-assign: ${sessionDir}`)
    }
  } else {
    sessionDir = numberRow?.waSessionDir || null
    if (!sessionDir) {
      sessionDir = defaultSessionDir(tid, slot)
      try {
        await prisma.tenantNumber.update({ where: { tenantId_slot: { tenantId: tid, slot } }, data: { waSessionDir: sessionDir } })
      } catch (e) {
        logErr(tid, slot, 'persist waSessionDir slot error (non-fatal):', e.message)
      }
      log(tid, slot, `Session dir di-assign: ${sessionDir}`)
    }
  }
  fs.mkdirSync(sessionDir, { recursive: true })
  if (slot === 0) await ensureSlot0Row(tid, sessionDir)

  // ═══ v4.6.26 — FLUSH STATE LAMA KE DISK SEBELUM MEMBACA ULANG ═══════
  //
  // useMultiFileAuthState() di bawah membaca creds.json dari DISK. Kalau
  // socket sebelumnya masih punya tulisan yang belum selesai, pembacaan ini
  // mendapat ratchet/prekey yang lebih tua dari yang sudah dipakai -> pesan
  // berikutnya gagal ('Key used already' / Bad MAC) walau koneksi terlihat
  // sehat. Jadi tunggu simpanan terakhir selesai dulu, baru buka sesi baru.
  if (typeof st.persistCreds === 'function') {
    try {
      await st.persistCreds()
    } catch (e) {
      logErr(tid, slot, '[v4.6.26] flush creds sebelum connect gagal (lanjut):', e.message)
    }
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir)
  st.saveCreds = saveCreds

  // v4.6.20 — WA Web version resolution (fix outage 2026-12-01, 405 "client too old").
  //
  // Baileys punya DUA fungsi versi, dan keduanya beda sumber:
  //   fetchLatestBaileysVersion() → baca baris ke-7 src/Defaults/index.ts di branch
  //                                 `master` repo GitHub WhiskeySockets/Baileys.
  //                                 Sumber ini BASI: terakhir diubah 2026-07-26 dan
  //                                 masih 1043857760 sampai hari ini.
  //   fetchLatestWaWebVersion()   → baca `client_revision` di
  //                                 https://web.whatsapp.com/sw.js (sumber asli WA).
  //                                 Per 2026-12-01: 1056633114.
  //
  // Versi sebelumnya memanggil fetchLatestBaileysVersion() sehingga SELALU dapat
  // angka kedaluwarsa tanpa error apa pun (tidak ada log yang muncul) — WA lalu
  // menolak semua connect dengan statusCode 405 dan retry 5x tetap gagal.
  //
  // PENTING (v4.6.20b — hasil audit): fetchLatestWaWebVersion() dan
  // fetchLatestBaileysVersion() di Baileys membungkus seluruh body-nya dengan
  // try/catch internal dan TIDAK PERNAH reject. Saat fetch gagal mereka
  // me-resolve { version: baileysVersion, isLatest: false, error } — yaitu
  // angka HARDCODED basi. Jadi `catch` di sini hanya kena timeout, dan tanpa
  // pemeriksaan isLatest kita akan menimpa st.baileysVersion yang valid dengan
  // versi basi. Karena itu setiap hasil WAJIB dicek isLatest-nya.
  let version = st.baileysVersion

  // Helper: race dengan timer yang SELALU dibersihkan (hindari timer menggantung).
  const withTimeout = (promise, ms, label) => {
    let timer
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }

  // Sumber 1 — WA Web asli (real-time). Terima hanya bila isLatest=true.
  let fromWaWeb = false
  let versionFromGithub = false
  try {
    const fetched = await withTimeout(fetchLatestWaWebVersion(), 15000, 'wa-web-version')
    if (fetched?.isLatest && fetched.version) {
      version = fetched.version
      st.baileysVersion = version
      st.knownGoodVersion = version
      fromWaWeb = true
      // v4.6.20 — penanda bahwa versi kita berasal dari sumber live WhatsApp.
      // isVersionLikelyCurrent() memakainya untuk memutuskan apakah 405 berarti
      // "client too old" (versi basi) atau gangguan transien.
      global.__waWebVersionFromLiveSource = true
      global.__waWebVersionFetchedAt = Date.now()
    } else {
      logErr(tid, slot, 'fetchLatestWaWebVersion tidak yakin versi terbaru:', fetched?.error?.message || 'unknown')
    }
  } catch (e) {
    logErr(tid, slot, 'fetchLatestWaWebVersion gagal:', e.message)
  }

  // Sumber 2 — cadangan GitHub (hanya bila sumber 1 tidak memberi hasil pasti).
  if (!fromWaWeb) {
    try {
      const fallback = await withTimeout(fetchLatestBaileysVersion(), 15000, 'baileys-version')
      if (fallback?.isLatest && fallback.version) {
        version = fallback.version
        st.baileysVersion = version
        versionFromGithub = true
        log(tid, slot, 'Versi dari cadangan GitHub:', version.join('.'))
      } else {
        logErr(tid, slot, 'fetchLatestBaileysVersion juga tidak yakin; pakai versi tersimpan:', fallback?.error?.message || 'unknown')
      }
    } catch (e2) {
      logErr(tid, slot, 'Semua sumber versi gagal; pakai versi tersimpan/default:', e2.message)
    }
  }
  // v4.6.20b (audit Haiku) — Kalau TIDAK ada sumber yang memberi versi pasti,
  // kita akan connect dengan versi tersimpan/default yang mungkin sudah basi.
  // Itu kondisi yang pada 2026-12-01 menghasilkan outage SENYAP: log bersih,
  // aplikasi mati, dan gejalanya baru terlihat sebagai 405 di lapisan bawah.
  // Karena itu kondisi ini WAJIB masuk systemLog (bukan cuma logErr) supaya
  // muncul di halaman log sistem dan bisa ditindaklanjuti sebelum user kena.
  if (!fromWaWeb && !versionFromGithub && !st.baileysVersion) {
    void systemLog.logError(
      'WA versi tidak terverifikasi — semua sumber versi gagal dan tidak ada versi tersimpan. '
        + 'Koneksi akan memakai default library yang mungkin kedaluwarsa dan berisiko HTTP 405.',
      { module: 'wa', tenantId: tid, slot }
    )
  } else if (!fromWaWeb && !versionFromGithub) {
    // Ada versi tersimpan, tapi bukan dari sumber live pada percobaan ini.
    // Tetap catat: ini peringatan dini sebelum outage berikutnya.
    logErr(tid, slot, 'Versi WA tidak dapat diverifikasi dari sumber live; memakai versi tersimpan:', (version || []).join('.'))
  }
  // v4.6.20 — SELALU log versi yang dipakai. Tanpa ini, outage seperti 2026-12-01
  // tidak terdeteksi karena log bersih padahal versi sudah kedaluwarsa.
  if (version) log(tid, slot, 'WA Web version:', version.join('.'))

  // ═══ v4.6.27 — TANGKAP KEGAGALAN DEKRIPSI DI SUMBER YANG BENAR ═══
  //
  // v4.6.22 memasang pino hook (`logMethod`) di sini dengan pola
  // /Failed to decrypt message with any known session/. Itu TIDAK PERNAH
  // terpanggil, dan audit forensik 2026-12-12 membuktikan kenapa:
  //
  //   libsignal/session_cipher.js:147  console.error("Session error:" + e)
  //   libsignal/session_cipher.js:151  console.error("Failed to decrypt message ...")
  //
  // Keduanya `console.error` LANGSUNG, bukan logger pino. pino hook hanya
  // mengintersep logger.warn/error/info yang dilewatkan Baileys; console.*
  // melewati pino sepenuhnya. Jadi 12 MessageCounterError di produksi
  // (9-11 Des) tidak menaikkan counter sama sekali -> alarm `sesi kripto
  // RUSAK` tidak pernah menyala -> kita buta selama 3 hari.
  //
  // Perbaikan: intip console.error pada jendela hidup socket ini, hitung hanya
  // pola yang memang dilempar libsignal, lalu teruskan ke console.error asli.
  // Pemasangan/pelepasan dijaga supaya tidak menumpuk saat reconnect.
  //
  // Pola sengaja mencakup tiga keluarga error yang berbeda, karena masing-masing
  // berarti hal lain: MessageCounterError (ratchet/counter), Bad MAC (kunci
  // tidak cocok), dan 'No session record' / 'No matching sessions' (sesi hilang).
  //
  // PENTING: saat libsignal melempar objek Error, `err.message` HANYA berisi teks
  // pesannya — nama kelas (MessageCounterError) tidak ikut. Jadi teks polos
  // 'Key used already or never filled' WAJIB cocok juga, kalau tidak kita
  // mengulang kesalahan v4.6.22: alarm ada, kabel tidak tersambung.
  const DECRYPT_ERR_PATTERN = /MessageCounterError|Key used already or never filled|Bad MAC|No session record|No matching sessions found/i
  const restoreConsoleError = installDecryptFailureTrap(st, DECRYPT_ERR_PATTERN)
  if (!st.__restoreConsoleError) st.__restoreConsoleError = []
  st.__restoreConsoleError.push(restoreConsoleError)

  const logger = P({
    level: 'warn',
    hooks: {
      logMethod(args, method) {
        try {
          const text = args.map((a) => (typeof a === 'string' ? a : '')).join(' ')
          // Jalur kedua: Baileys decode-wa-message.js:296 memang memanggil
          // logger.error(ctx, 'failed to decrypt message'). String-nya lowercase
          // dan TIDAK memuat nama error, jadi cocokkan dua-duanya.
          if (DECRYPT_ERR_PATTERN.test(text) || /failed to decrypt message/i.test(text)) {
            const first = args.find((a) => a && typeof a === 'object')
            const reason = first && first.message ? String(first.message) : text.slice(0, 200)
            onDecryptFailureDetected(st, reason)
          }
        } catch {
          // logging tidak boleh pernah menggagalkan jalur pesan
        }
        return method.apply(this, args)
      },
    },
  })

  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      // v4.6.26 — cache DIPERTAHANKAN lintas reconnect (lihat getSignalKeyCache).
      // Sebelumnya setiap socket membuat cache baru -> ratchet/session hilang
      // tiap ~50 menit -> 'No session record' palsu -> session dihapus -> tuli.
      keys: makeCacheableSignalKeyStore(state.keys, logger, getSignalKeyCache(tid, slot)),
    },
    logger,
    // v3.2 — browser kanonik (lesson v0.13.8b): nama custom → IQ 400 di pairing
    // CODE (QR tidak memvalidasi). Kanonik aman utk keduanya.
    browser: Browsers.ubuntu('Chrome'),
    ...(version ? { version } : {}),
    getMessage: async (key) => {
      try {
        const { decryptTextSafe } = require('../services/textCrypto')
        const msg = await prisma.message.findFirst({
          where: { waMessageId: key.id, tenantId: tid },
        })
        if (msg) return { conversation: decryptTextSafe(msg.content) || '' }
        return null
      } catch {
        return null
      }
    },
  })

  st.sock = sock
  st.connectionState = 'connecting'
  broadcastWaStatus(st)
  log(tid, slot, `Socket dibuat (attempt reconnect: ${st.reconnectAttempts})`)

  // ═══ v4.6.30 — ACK <status> STANZA (fix akar masalah tuli tiap ~50 menit) ═══
  //
  // Bug Baileys (WhiskeySockets/Baileys#2858, fixed in v7.0.1 by #2958):
  // WhatsApp sekarang mengirim update status (story) kontak sebagai stanza
  // TOP-LEVEL <status> — bukan lagi <message from="status@broadcast">.
  // Baileys 7.0.0-rc14 cuma mendaftarkan handler untuk message, call, receipt,
  // notification, ack,class:message. Stanza <status> TIDAK PERNAH di-ACK.
  //
  // ~50 menit kemudian server menutup stream dan menyebut ack yang tidak pernah
  // diterima: stream:error { ack class="status" type="media" id=... }. Itu
  // dipetakan ke statusCode 500 (badSession) karena 'ack' tidak ada di CODE_MAP.
  // Saat reconnect server mengirim ulang <status> yang sama (offline) — tidak
  // di-ACK lagi — dan siklus 50 menit berulang tanpa henti.
  //
  // Akibat lanjutan (hugoBalboni, issue yang sama): antrean offline yang belum
  // di-ack menumpuk. Setelah >100 tertunda, server hanya mengirim batch 100 dan
  // pesan masuk BERHENTI sama sekali walau socket tetap open — persis "tuli".
  //
  // Perbaikan: pasang handler CB:status pada ws, balas ack untuk stanza itu.
  // Ini persis fix PR #2958 (dan tulir/whatsmeow a2381054). Tanpa mengubah
  // Baileys: ws adalah EventEmitter, dan CB:status di-emit oleh socket.js
  // (`ws.emit('CB:' + l0, frame)`) untuk setiap frame yang tidak ditangani.
  try {
    if (sock.ws && typeof sock.ws.on === 'function' && typeof buildAckStanza === 'function') {
      sock.ws.on('CB:status', async (node) => {
        try {
          const meId = sock.user?.id ? String(sock.user.id) : null
          const stanza = buildAckStanza(node, undefined, meId)
          await sock.sendNode(stanza)
          log(tid, slot, `ack <status> id=${node?.attrs?.id || '?'} type=${node?.attrs?.type || '?'}`)
        } catch (e) {
          logErr(tid, slot, 'ack <status> gagal:', e.message)
        }
      })
    } else {
      logErr(tid, slot, '[v4.6.30] sock.ws/buildAckStanza tidak tersedia — ack <status> TIDAK terpasang')
    }
  } catch (e) {
    logErr(tid, slot, '[v4.6.30] pasang ack <status> gagal:', e.message)
  }

  // ── connection.update ────────────────────────────────────────────
  sock.ev.on('connection.update', async (update) => {
    try {
      const { connection, lastDisconnect, qr } = update

      // ═══ v4.6.24 — sesi BENAR-BENAR BARU: reset hitungan dekripsi ═══
      //
      // Hanya di sini (QR muncul = sesi lama sudah tidak dipakai) hitungan
      // kegagalan dekripsi boleh direset. Sebelum v4.6.24 reset terjadi pada
      // setiap 'open', termasuk reconnect transien tiap ~50 menit — yang
      // membuat alarm dekripsi mustahil menyala (lihat catatan di 'open').
      if (qr) {
        st.currentQR = qr
        st.connectionState = 'qr'
        st.isConnecting = false
        st.deafSuspect = false
        st.deafAlerted = false
        st.lastInboundAt = null
        resetDecryptFailures(tid, slot) // v4.6.24 — sesi baru, hitungan baru
        stopDeafCheck(st)
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 300 })
          broadcastWaStatus(st, { qrDataUrl })
        } catch {
          broadcastWaStatus(st)
        }
        log(tid, slot, 'QR diterima — menunggu scan')
      }

      if (connection === 'connecting') {
        st.connectionState = 'connecting'
        st.isConnecting = false
        broadcastWaStatus(st)
      }

      if (connection === 'open') {
        st.currentQR = null
        st.connectionState = 'open'
        st.isConnecting = false
        st.reconnectAttempts = 0
        st.lastError = null // v4.6.20 — bersihkan alasan gagal setelah pulih
        st.lastDisconnectReason = null // v4.6.21 — sesi baru, penyebab lama tidak relevan
        // ═══ v4.6.24 — JANGAN reset hitungan dekripsi di sini ══════════
        //
        // Sebelumnya (v4.6.21): resetDecryptFailures(tid, slot) dipanggil tiap
        // kali 'open'. Itu MEMATIKAN alarm yang justru dibuat untuk kasus ini:
        // reconnect ack terjadi ~tiap 50 menit, jadi hitungan tidak pernah
        // mencapai ambang 3. Bukti produksi 7-9 Des 2026 — 3 hari log:
        //   0 kemunculan "pesan masuk GAGAL didekripsi", 0 "Bad MAC",
        //   padahal inbound slot-1 mati total sejak 8 Des 20:49 WIB.
        // Komentar v4.6.22 di atas sudah mengakui: "Alarmnya ada, kabelnya
        // tidak tersambung."
        //
        // Hitungan sekarang HANYA di-reset ketika sesi benar-benar baru (pairing
        // QR berhasil), lewat resetDecryptFailures() di handler 'qr'->pairing
        // sukses. Reconnect transien TIDAK lagi menghapus bukti kerusakan.
        st.connectedAt = Date.now()
        st.lastInboundCycleAt = Date.now()
        st.inboundInCycle = 0
        st.deafAlerted = false
        scheduleDeafCheck(st)
        try {
          st.phoneNumber = sock.user?.id?.split(':')[0] || null
        } catch {
          st.phoneNumber = null
        }
        broadcastWaStatus(st)
        log(tid, slot, `Connected${st.phoneNumber ? ` sebagai +${st.phoneNumber}` : ''}`)

        // Persist nomor ke Tenant.waPhone (kalau berubah) — slot-0 SAJA (waPhone = nomor utama)
        try {
          if (slot === 0 && st.phoneNumber && tenant.waPhone !== st.phoneNumber) {
            await prisma.tenant.update({ where: { id: tid }, data: { waPhone: st.phoneNumber } })
            log(tid, slot, `waPhone persisted: ${st.phoneNumber}`)
          }
        } catch (e) {
          logErr(tid, slot, 'persist waPhone error:', e.message)
        }
      }

      if (connection === 'close') {
        st.isConnecting = false
        const statusCode = lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode
          : undefined
        const loggedOut = statusCode === DisconnectReason.loggedOut
        // v4.6.20 — 405 = WA menolak klien di level WebSocket (HTTP upgrade).
        // Penyebab paling umum: versi WA Web kedaluwarsa (klien dianggap terlalu
        // tua). Tetapi 405 juga bisa datang dari proxy/gangguan layanan, jadi
        // jangan melakukan fail-fast buta: anggap terminal HANYA bila versi yang
        // kita pakai memang lebih rendah dari versi WA Web terkini.
        //
        // v4.6.20b (audit): kalau versi kita sudah mutakhir, 405 diperlakukan
        // sebagai error transien biasa supaya retry tetap berjalan.
        const clientTooOld = statusCode === 405 && !isVersionLikelyCurrent()
        st.connectionState = 'close'
        stopDeafCheck(st) // v4.6.24 — socket tutup, timer tuli tidak relevan
        log(tid, slot, 'Connection closed, statusCode:', statusCode, 'manualDisconnect:', st.manualDisconnect)

        if (loggedOut && !st.manualDisconnect) {
          await handleLoggedOut(st)
          return
        }

        if (clientTooOld && !st.manualDisconnect) {
          st.reconnectAttempts = 0
          st.connectionState = 'failed'
          st.lastError = 'client too old (HTTP 405) — versi WA Web library kedaluwarsa'
          broadcastWaStatus(st, { clientTooOld: true, code: 405, lastError: st.lastError })
          logErr(tid, slot, 'HTTP 405 client too old — retry dihentikan. Versi WA Web harus diperbarui (v4.6.20+).')
          void systemLog.logError('WA 405 client too old — versi WA Web kedaluwarsa, retry dihentikan', { module: 'wa', tenantId: tid })
          return
        }
        if (statusCode === 405) {
          logErr(tid, slot, 'HTTP 405 tapi versi kita sudah mutakhir — diperlakukan sebagai error transien, retry dilanjutkan')
        }

        // ═══ v4.6.21 — badSession (500): sesi kripto Signal RUSAK ═══
        //
        // Kasus nyata 2026-12-01 (tenant-10 slot-1, nomor 26888): server WA
        // menutup koneksi dengan statusCode 500. Aplikasi lalu reconnect, socket
        // terbuka, status tampil "Connected" — TAPI sesi Signal di dalamnya sudah
        // rusak. Akibatnya setiap pesan masuk gagal didekripsi:
        //     Session error: Error: Bad MAC
        //     MessageCounterError: Key used already or never filled
        //     No matching sessions found for message
        // Pesan-pesan itu DIBUANG di lapisan Baileys, sebelum sempat menyentuh
        // handler kita — jadi log aplikasi tampak bersih sementara inbound mati
        // total. Outbound tetap jalan (kita punya key untuk encrypt).
        //
        // Gejalanya sangat menyesatkan: admin melihat "Connected" hijau padahal
        // pelanggan tidak bisa masuk sama sekali. Satu-satunya obat adalah
        // membangun ulang sesi dari nol (logout + scan QR), karena key yang
        // bertabrakan tidak bisa "diperbaiki" dengan reconnect.
        //
        // Karena itu badSession diperlakukan seperti loggedOut: sesi dihapus dan
        // QR diminta ulang, bukan retry 5x yang hanya menyembunyikan masalah.
        const badSession = statusCode === DisconnectReason.badSession
        // ═══ v4.6.21 — 500 TIDAK SELALU badSession ═══
        //
        // Baileys (Utils/generics.js:292) memetakan stream error ke:
        //   const statusCode = +(node.attrs.code || CODE_MAP[reason] || DisconnectReason.badSession)
        // Jadi SETIAP stream error tanpa atribut `code` yang tidak ada di CODE_MAP
        // jatuh ke 500. Diukur langsung terhadap fungsi aslinya:
        //   tag=connectionClosed tanpa kode -> 500
        //   tag tak dikenal tanpa kode      -> 500
        // 'connectionClosed' adalah disconnect normal sehari-hari. Kalau angka 500
        // dipercaya begitu saja, setiap disconnect biasa akan MENGHAPUS direktori
        // sesi dan memaksa admin scan QR ulang — jauh lebih merusak daripada bug
        // yang mau diperbaiki.
        //
        // Karena itu 500 hanya dianggap badSession bila ada bukti eksplisit dari
        // server. Boom membawa node aslinya di `data` (socket.js:795 / :800).
        const errData = lastDisconnect?.error?.data
        const rawReasonTag = errData?.tag || null
        // v4.6.22 — lihat isBenignStatusAckNode(). errData adalah reasonNode
        // (socket.js:795 mengirim `data: reasonNode`).
        const benignStatusAck = isBenignStatusAckNode(errData)
        const explicitCode = errData?.attrs?.code != null ? Number(errData.attrs.code) : null
        const rawReasonAttr = errData?.reason != null ? Number(errData.reason) : null
        // Dua jalur Baileys yang sama-sama membawa bukti eksplisit:
        //   stream:error -> data = reasonNode, node.tag === 'badSession'
        //   CB:failure   -> data = node.attrs, attrs.reason = kode numerik
        const isRealBadSession
          = statusCode === DisconnectReason.badSession
            && (rawReasonTag === 'badSession'
              || explicitCode === DisconnectReason.badSession
              || rawReasonAttr === DisconnectReason.badSession)

        // 500 tanpa bukti = kemungkinan besar fallback. Perlakukan transien.
        if (badSession && !isRealBadSession) {
          logErr(tid, slot, `statusCode 500 tanpa bukti badSession (tag=${rawReasonTag || '-'}) — dianggap transien, reconnect`)
          void systemLog.logWarn(
            `WA close 500 tanpa tag badSession di tenant ${tid} slot ${slot} (tag: ${rawReasonTag || 'null'}). `
              + 'Diperlakukan sebagai disconnect transien, sesi TIDAK dihapus.',
            { module: 'wa', tenantId: tid, meta: { slot, rawReasonTag, explicitCode } }
          )
        }

        if (isRealBadSession && !st.manualDisconnect) {
          logErr(tid, slot, 'HTTP 500 badSession — sesi kripto rusak. Reconnect tidak akan memulihkan; sesi dihapus & QR diminta ulang.')
          void systemLog.logError(
            `WA badSession (500) di tenant ${tid} slot ${slot} — sesi kripto rusak, inbound akan mati walau status tampak Connected. Sesi dihapus, perlu scan QR ulang.`,
            { module: 'wa', tenantId: tid, meta: { slot } }
          )
          st.reconnectAttempts = 0
          st.connectionState = 'failed'
          st.lastError = 'badSession (HTTP 500) — sesi kripto rusak, perlu scan QR ulang'
          // Catatan: handleLoggedOut() melakukan broadcast loggedOut di akhir,
          // jadi broadcast di sini hanya untuk memberi konteks badSession lebih
          // dulu. Flag disimpan di st supaya getStatusForTenant() tetap bisa
          // melaporkan penyebab sebenarnya setelah status berubah.
          st.lastDisconnectReason = 'badSession'
          broadcastWaStatus(st, { badSession: true, code: 500, lastError: st.lastError, qrNeeded: true })
          // handleLoggedOut() = logout + hapus direktori sesi + clear waPhone +
          // broadcast. Persis yang dibutuhkan; tidak perlu duplikasi.
          await handleLoggedOut(st)
          // handleLoggedOut menimpa state jadi 'disconnected'; kembalikan ke
          // 'failed' agar admin melihat kondisi butuh-tindakan, bukan netral.
          st.connectionState = 'failed'
          st.lastError = 'badSession (HTTP 500) — sesi kripto rusak, perlu scan QR ulang'
          broadcastWaStatus(st, { badSession: true, code: 500, qrNeeded: true, lastError: st.lastError })
          return
        }

        // ═══ v4.6.22 — putus karena status/ack: sambung lagi, tapi jangan
        // perlakukan sebagai kerusakan sesi DAN jangan buang pesan yang datang
        // selama jeda. Lihat isBenignStatusAckNode() untuk latar lengkapnya.
        //
        // Tetap reconnect (socket memang sudah ditutup server — kita tidak bisa
        // mempertahankannya), tapi tanpa alarm palsu, dengan jeda pendek, dan
        // hitungan reconnect TIDAK dipakai supaya gangguan sesekali tidak
        // mendorong tenant ke status 'failed' lalu berhenti permanen.
        if (benignStatusAck && !st.manualDisconnect) {
          // v4.6.23 — cetak tipe ASLI dari node. Label lama selalu menulis
          // "(status/media)" apa pun isinya, sehingga saat type sebenarnya
          // `text` log tetap berbunyi media — ini pernah menyesatkan analisa
          // produksi (2026-12-07, 16:08:36 tenant-8).
          const ackType = (errData && errData.attrs && errData.attrs.type) || 'unknown'
          const ackId = (errData && errData.attrs && errData.attrs.id) || null

          // ═══ v4.6.27 — hitung dulu, baru putuskan jalur recovery ═══
          // Satu-dua ack status = gangguan normal: reconnect instan 2 detik.
          // Lebih dari BENIGN_ACK_STORM_THRESHOLD dalam 1 jam = server sedang
          // memutus siklus penuh. Reconnect instan di kondisi itu justru
          // memperburuk (state Signal dimuat ulang sebelum penulisan selesai →
          // MessageCounterError → tuli permanen, lihat catatan di konstanta).
          const ackCount = noteBenignAck(st)
          const ackStorm = ackCount > BENIGN_ACK_STORM_THRESHOLD

          if (ackStorm) {
            logErr(tid, slot, `stream:error ack class=status (status/${ackType}) ke-${ackCount} dalam 1 jam — BADAI, pakai backoff bukan reconnect instan`)
            void systemLog.logError(
              `WA tenant ${tid} slot ${slot} diputus server ${ackCount}x dalam 1 jam (ack class=status type=${ackType}). `
                + 'Reconnect instan dihentikan sementara dan diganti backoff, karena reconnect berulang '
                + 'sebelum state Signal tertulis tuntas membuat pesan masuk gagal didekripsi (sesi jadi tuli). '
                + 'Kalau ini berlanjut, sesi slot ini kemungkinan perlu dibangun ulang.',
              { module: 'wa', tenantId: tid, meta: { slot, type: ackType, id: ackId, ackCountInHour: ackCount } }
            )
            st.lastDisconnectReason = null
            st.lastError = null
            if (st.reconnectTimeoutId) {
              clearTimeout(st.reconnectTimeoutId)
              st.reconnectTimeoutId = null
            }
            st.connectionState = 'reconnecting'
            broadcastWaStatus(st, { benignStatusAck: true, ackStorm: true })
            // Backoff normal + batas MAX_RECONNECT_ATTEMPTS. Sengaja TIDAK
            // instan: memberi waktu penulisan state Signal selesai dan server
            // berhenti memutus siklus.
            scheduleReconnect(st)
            return
          }

          logErr(tid, slot, `stream:error ack class=status (status/${ackType}) bukan sesi rusak — reconnect cepat tanpa hitung percobaan`)
          void systemLog.logWarn(
            `WA diputus server karena ack class=status type=${ackType} di tenant ${tid} slot ${slot}. `
              + 'Ini bukan badSession: sesi tidak dihapus, reconnect dilakukan cepat.',
            { module: 'wa', tenantId: tid, meta: { slot, type: ackType, id: ackId } }
          )
          st.lastDisconnectReason = null
          st.lastError = null
          if (st.reconnectTimeoutId) {
            clearTimeout(st.reconnectTimeoutId)
            st.reconnectTimeoutId = null
          }
          st.connectionState = 'reconnecting'
          broadcastWaStatus(st, { benignStatusAck: true })
          st.reconnectTimeoutId = setTimeout(() => {
            st.reconnectTimeoutId = null
            connectTenant(st.tenantId, { isReconnect: true, slot: st.slot }).catch((e) => {
              logErr(tid, slot, 'reconnect (ack status) gagal:', e.message)
              scheduleReconnect(st)
            })
          }, BENIGN_ACK_RECONNECT_DELAY_MS)
          return
        }

        if (st.manualDisconnect) {
          st.connectionState = 'disconnected'
          broadcastWaStatus(st)
          return
        }

        scheduleReconnect(st)
      }
    } catch (e) {
      logErr(tid, slot, 'connection.update handler error:', e)
      void systemLog.logError(`connection.update handler error (slot ${Number(slot) || 0})`, { module: 'wa', tenantId: tid, err: e })
    }
  })

  // ── creds.update ─────────────────────────────────────────────────
  sock.ev.on('creds.update', saveCreds)

  // ── v3.5 — chats.phoneNumberShare: WA share nomor asli utk kontak LID ──
  // Port dari hub non-SaaS (baileys.js v0.15.x L624-640), adaptasi tenant:
  // update chat by [tenantId, numberSlot, waJid: normalizedLid] (v3.9.2 K1-A:
  // scoped per SLOT socket ini — jangan sentuh chat slot lain), bukan by id = JID.
  sock.ev.on('chats.phoneNumberShare', async ({ lid, jid }) => {
    try {
      if (!lid || !jid) return
      const phone = String(jid).split('@')[0]
      // Normalisasi LID — strip device suffix ("260678896062673:35@lid" → "260678896062673@lid")
      const normalizedLid = String(lid).split(':')[0] + '@lid'
      // 1) Chat LID existing (slot ini) → isi contactPhone + phoneJid (display + export)
      const res = await prisma.chat.updateMany({
        where: { tenantId: tid, numberSlot: slot, waJid: normalizedLid },
        data: { contactPhone: phone, phoneJid: jid },
      })
      // 2) Chat phone JID milik nomor yang sama (slot ini) → belajar LID-nya (routing dua arah)
      const phoneJid = `${phone}@s.whatsapp.net`
      await prisma.chat.updateMany({
        where: { tenantId: tid, numberSlot: slot, phoneJid },
        data: { lidJid: normalizedLid },
      })
      if (res.count > 0) {
        broadcast.emitToTenant(tid, 'chat_update', { waJid: normalizedLid, contactPhone: phone, phoneJid })
      }
      log(tid, slot, `phoneNumberShare: LID ${normalizedLid} → phone ${phone} (chat updated: ${res.count}, slot ${slot})`)
    } catch (e) {
      logErr(tid, slot, 'phoneNumberShare error:', e.message)
    }
  })

  // ── messages.upsert → processIncomingMessage(tenantId, msg) ──────
  // v3.9 — slot penerima dibawa ke routing (Chat.numberSlot + born-assigned)
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // v4.6.10 — jalur 'notify' SAJA yang digerbangi anti-ghost; jalur 'append'
    // (replay history-sync/offline + self-upsert internal Baileys messages-send.js
    // L1137) TETAP di-drop persis perilaku prod lama: replay masal murni untuk
    // store internal Baileys — membiarkannya persist berisiko flood + efek samping
    // (unread++/push/auto-reply terpicu ulang utk pesan LAMA). Dedupe/anti-flip
    // utk replay live sudah ditutup ghost-gate di jalur notify + final race-guard
    // sebelum persist (lihat shouldPersistIncomingMessage + processIncomingMessage).
    if (type !== 'notify') return
    for (const msg of messages) {
      try {
        if (msg.key?.remoteJid === 'status@broadcast') continue
        // ═══ v4.6.24 — sinyal hidup: ada pesan nyata sampai ke handler ═══
        // Dicatat SEBELUM gerbang ghost-gate, supaya pesan yang nanti dibuang
        // (dup/protocol) tetap membuktikan inbound TIDAK tuli. Tanpa ini,
        // slot yang banyak pesan iklan/protokol akan salah dituduh tuli.
        // Yang TIDAK dihitung: status@broadcast dan fromMe (pesan kita sendiri).
        if (!msg.key?.fromMe) noteInbound(st)
        // v4.1.0 — WA Channel (@newsletter) = one-way broadcast — BUKAN percakapan
        // customer (fondasi: v4.0.0c hotfix, QA Kanaka 11:57). Ganti plain-skip →
        // JALUR ARSIP read-only (spec docs/spec-v4.1.0-channels.md §3):
        // archiveNewsletterMessage (try/catch log-only, TIDAK PERNAH throw) →
        // continue. TETAP TIDAK ke processIncomingMessage (guard defense-in-depth
        // v4.0.0c di entry tetap hidup). D3: tanpa Chat/queue/unread/metering.
        if (typeof msg.key?.remoteJid === 'string' && msg.key.remoteJid.endsWith('@newsletter')) {
          try {
            const channelArchive = require('../services/channelArchive')
            await channelArchive.archiveNewsletterMessage(tid, slot, msg, { sock })
          } catch (ae) {
            logErr(tid, slot, 'channel archive error (log-only):', ae.message)
          }
          continue
        }
        // v4.6.10 — ghost gate: protocol/empty-body/self-echo/dup/flip → skip.
        // Menggantikan guard lama `if (!msg.message) continue` yang masih membiarkan
        // protocol BER-message (EPHEMERAL_SYNC_RESPONSE dll — echo self-send upload)
        // lolos jadi row [No content].
        if (!(await shouldPersistIncomingMessage(tid, msg, slot))) continue
        await processIncomingMessage(tid, msg, { slot })
      } catch (e) {
        logErr(tid, slot, 'processIncomingMessage error:', e.message)
      }
    }
  })

  // ═══ v4.4.0 — Centang biru: messages.update → Message.status (F1 spec docs/spec-v4.4.0-blue-ticks-take-tag-exclude-resolve.md) ═══
  // Payload Baileys: array { key:{ id, remoteJid, fromMe, participant? }, update:{ status?, ... } }.
  // Status ACK Baileys: 0 pending, 1 server-ack, 2 device/pending, 3 = DELIVERED, 4 = READ, 5 = PLAYED.
  // Mapping: 3 → 'delivered', ≥4 → 'read', <3 diabaikan.
  // LINGKUP v4.4.0: key.fromMe === true DAN remoteJid BUKAN grup (@g.us) — chat 1:1
  // pelanggan (kasus utama Kanaka). TODO(v4.4.x): receipt grup (@g.us, key.participant
  // = pembaca per-anggota) → perlu mapping Message.participantJid, belum di scope ini.
  // GUARD MONOTONIC: status TIDAK PERNAH turun (sent → delivered → read).
  // Diterapkan via updateMany bertingkat (waMessageId TANPA unique constraint →
  // updateMany, bukan update) + filter status in [...] → race lintas update aman:
  //   delivered: where status in ['sent']             ; read: where status in ['sent','delivered']
  // Pesan yang sudah 'read' tidak pernah turun ke 'delivered' (filter menolak).
  sock.ev.on('messages.update', async (updates) => {
    if (!Array.isArray(updates) || updates.length === 0) return
    const deliveredIds = []
    const readIds = []
    for (const u of updates) {
      try {
        const key = u?.key
        const statusNum = u?.update?.status
        if (!key || typeof statusNum !== 'number') continue
        // v4.4.0 scope: 1:1 only — fromMe + bukan grup. Pesan grup → TODO di atas.
        if (key.fromMe !== true) continue
        if (typeof key.remoteJid !== 'string' || key.remoteJid.endsWith('@g.us')) continue
        // v4.4.0 audit L2 — defense-in-depth: newsletter/status tak pernah jadi row
        // Message (arsip channel), tapi filter eksplisit → handler tanpa query sia-sia.
        if (key.remoteJid.endsWith('@newsletter') || key.remoteJid === 'status@broadcast') continue
        if (!key.id) continue
        if (statusNum === 3) deliveredIds.push(key.id)
        else if (statusNum >= 4) readIds.push(key.id)
        // statusNum < 3 (pending/server-ack) → abaikan (tidak ada perubahan status UI)
      } catch {
        // entry payload buruk → lanjut entry berikutnya
      }
    }
    if (deliveredIds.length === 0 && readIds.length === 0) return
    try {
      // Kumpulkan tenant untuk broadcast (select SEBELUM update — chatId tetap valid
      // walau row di-purge; dedupe via Set)
      const tenantByWaId = new Map()
      const allIds = [...new Set([...deliveredIds, ...readIds])]
      const rows = await prisma.message.findMany({
        where: { waMessageId: { in: allIds }, direction: 'out', tenantId: tid },
        // v4.4.0 fix kontrak FE: handler onMessageStatus (Dashboard) match by
        // `messageId` (DB id) — pola receipts.js v0.12.9. waMessageId tetap dibawa.
        select: { id: true, waMessageId: true, tenantId: true, chatId: true, status: true },
      })
      for (const r of rows) {
        if (!r.waMessageId) continue
        if (!tenantByWaId.has(r.waMessageId)) tenantByWaId.set(r.waMessageId, { tenantId: r.tenantId, chatId: r.chatId, dbId: r.id, currentStatus: r.status })
      }
      // Monotonic dua-tahap: delivered dulu (dari 'sent'), read setelahnya (dari
      // 'sent'/'delivered') — updateMany = satu query per tahap, bukan per-baris.
      let deliveredCount = 0
      let readCount = 0
      if (deliveredIds.length > 0) {
        const res = await prisma.message.updateMany({
          where: { waMessageId: { in: deliveredIds }, direction: 'out', status: { in: ['sent'] }, tenantId: tid },
          data: { status: 'delivered' },
        })
        deliveredCount = res.count
      }
      if (readIds.length > 0) {
        const res = await prisma.message.updateMany({
          where: { waMessageId: { in: readIds }, direction: 'out', status: { in: ['sent', 'delivered'] }, tenantId: tid },
          data: { status: 'read' },
        })
        readCount = res.count
      }
      // Broadcast message_status per pasangan (tenantId, chatId ter-unik) — pola
      // emitToTenant seperti receipts.js/socket/queue.js. FE update in-place (tanpa refetch).
      const emitted = new Set()
      for (const [waId, info] of tenantByWaId) {
        const wasDelivered = deliveredIds.includes(waId)
        const wasRead = readIds.includes(waId)
        if (!wasDelivered && !wasRead) continue
        // Status final monotonic: read menang bila ada di kedua batch
        const finalStatus = wasRead ? 'read' : 'delivered'
        // v4.4.0 audit L1 — ACK duplikat (mis. DELIVERY datang lagi setelah READ):
        // DB tetap aman (filter monotonic), tapi emit jangan menurunkan tick FE —
        // skip bila status final TIDAK lebih tinggi dari status row saat pre-update.
        const STATUS_RANK = { sent: 1, delivered: 2, read: 3 }
        const finalRank = STATUS_RANK[finalStatus] || 0
        const currentRank = STATUS_RANK[info.currentStatus] || 0
        if (finalRank <= currentRank) continue
        const key = `${info.tenantId}:${info.chatId}:${waId}`
        if (emitted.has(key)) continue
        emitted.add(key)
        broadcast.emitToTenant(info.tenantId, 'message_status', {
          messageId: info.dbId,
          waMessageId: waId,
          chatId: info.chatId,
          status: finalStatus,
        })
      }
      if (deliveredCount > 0 || readCount > 0) {
        log(tid, slot, `[v4.4.0] receipts: delivered=${deliveredCount}, read=${readCount}`)
      }
    } catch (e) {
      logErr(tid, slot, 'messages.update (receipts) error:', e.message)
    }
  })

  return st
}

function scheduleReconnect(st) {
  if (st.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    st.connectionState = 'failed'
    st.reconnectAttempts = 0
    broadcastWaStatus(st)
    logErr(st.tenantId, st.slot, `Reconnect gagal ${MAX_RECONNECT_ATTEMPTS}x — berhenti (status failed). Gunakan reconnect manual.`)
    return
  }
  st.reconnectAttempts++
  const delay = RECONNECT_DELAYS_MS[Math.min(st.reconnectAttempts, RECONNECT_DELAYS_MS.length) - 1]
  st.connectionState = 'reconnecting'
  broadcastWaStatus(st, { reconnectAttempt: st.reconnectAttempts, maxReconnectAttempts: MAX_RECONNECT_ATTEMPTS })
  log(st.tenantId, st.slot, `Reconnect #${st.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS} dalam ${delay}ms`)
  st.reconnectTimeoutId = setTimeout(() => {
    st.reconnectTimeoutId = null
    connectTenant(st.tenantId, { isReconnect: true, slot: st.slot }).catch((e) => {
      logErr(st.tenantId, st.slot, 'reconnect attempt error:', e.message)
      scheduleReconnect(st)
    })
  }, delay)
}

async function handleLoggedOut(st) {
  const slot = st.slot || 0
  logErr(st.tenantId, slot, 'Logged out oleh WA — sesi dihapus, scan QR ulang diperlukan')
  st.sock = null
  st.connectionState = 'disconnected'
  st.currentQR = null
  st.phoneNumber = null
  st.isConnecting = false
  // v4.6.26 — sesi dibuang, cache signal ikut dibuang (jangan pakai ratchet lama)
  dropSignalKeyCache(st.tenantId, slot)
  // v3.9 — dir sesi per-slot; slot-0 = Tenant.waSessionDir (kompat)
  let dir
  if (slot === 0) {
    const tenant = await prisma.tenant.findUnique({ where: { id: st.tenantId }, select: { waSessionDir: true } })
    dir = tenant?.waSessionDir || defaultSessionDir(st.tenantId, 0)
  } else {
    const row = await prisma.tenantNumber.findUnique({ where: { tenantId_slot: { tenantId: st.tenantId, slot } }, select: { waSessionDir: true } })
    dir = row?.waSessionDir || defaultSessionDir(st.tenantId, slot)
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    log(st.tenantId, slot, 'Session dir dihapus:', dir)
  } catch (e) {
    logErr(st.tenantId, slot, 'Gagal hapus session dir:', e.message)
  }
  try {
    if (slot === 0) await prisma.tenant.update({ where: { id: st.tenantId }, data: { waPhone: null } })
  } catch {}
  broadcastWaStatus(st, { loggedOut: true })
}

// ─── Disconnect / Logout / Reconnect ───────────────────────────────

/**
 * Soft disconnect: end socket, SESI TETAP ada di disk (tinggal connect lagi).
 */
async function disconnectTenant(tenantId, slot = 0) {
  const tid = Number(tenantId)
  const s = Number(slot) || 0
  const st = pool.get(slotKey(tid, s))
  if (!st) return { ok: true, state: 'disconnected' }

  st.manualDisconnect = true
  if (st.reconnectTimeoutId) {
    clearTimeout(st.reconnectTimeoutId)
    st.reconnectTimeoutId = null
  }
  st.reconnectAttempts = 0
  st.currentQR = null
  const sock = st.sock
  st.sock = null
  st.connectionState = 'disconnected'
  broadcastWaStatus(st)
  log(tid, 'Soft disconnect')
  if (sock) {
    try {
      sock.end(new Error('manual disconnect'))
    } catch {}
  }
  return { ok: true, state: st.connectionState }
}

/**
 * Logout penuh: logout dari WA + hapus dir sesi + clear Tenant.waPhone.
 * waSessionDir string di DB dibiarkan (dir dibuat ulang saat connect berikutnya).
 */
async function logoutTenant(tenantId, slot = 0) {
  const tid = Number(tenantId)
  const s = Number(slot) || 0
  const st = pool.get(slotKey(tid, s))

  if (st) {
    st.manualDisconnect = true
    if (st.reconnectTimeoutId) {
      clearTimeout(st.reconnectTimeoutId)
      st.reconnectTimeoutId = null
    }
    st.reconnectAttempts = 0
    st.currentQR = null
    if (st.sock) {
      try {
        await st.sock.logout('ChatBareng logout')
      } catch (e) {
        // not-connected logout itu OK — tetap lanjut hapus sesi lokal
        if (!/not connected|Connection Closed|loggedOut/i.test(e.message || '')) {
          logErr(tid, 'sock.logout error:', e.message)
        }
      }
      try {
        st.sock.end(new Error('manual logout'))
      } catch {}
      st.sock = null
    }
    st.phoneNumber = null
    st.connectionState = 'disconnected'
  }

  // Hapus dir sesi slot ini SAJA (slot lain tidak tersentuh)
  let dir
  if (s === 0) {
    const tenant = await prisma.tenant.findUnique({ where: { id: tid }, select: { waSessionDir: true } })
    dir = tenant?.waSessionDir || defaultSessionDir(tid, 0)
  } else {
    const row = await prisma.tenantNumber.findUnique({ where: { tenantId_slot: { tenantId: tid, slot: s } }, select: { waSessionDir: true } })
    dir = row?.waSessionDir || defaultSessionDir(tid, s)
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    log(tid, s, 'Logout: session dir dihapus', dir)
  } catch (e) {
    logErr(tid, s, 'Logout: gagal hapus session dir:', e.message)
  }

  try {
    if (s === 0) await prisma.tenant.update({ where: { id: tid }, data: { waPhone: null } })
  } catch (e) {
    logErr(tid, s, 'Logout: gagal clear waPhone:', e.message)
  }

  if (st) broadcastWaStatus(st, { loggedOut: true })
  log(tid, s, 'Logout selesai')
  return { ok: true }
}

/**
 * Reconnect = soft disconnect + connect lagi (sesi lama dipakai kalau masih valid).
 * v3.9 — per-slot.
 */
async function reconnectTenant(tenantId, slot = 0) {
  await disconnectTenant(tenantId, slot)
  // beri jeda kecil agar socket lama benar-benar mati dulu
  await new Promise((r) => setTimeout(r, 500))
  return connectTenant(tenantId, { slot: Number(slot) || 0 })
}

// ─── Socket resolution (outgoing) ──────────────────────────────────

// v4.0.0 — E2E outbound stub (E2E_OK_SEND=1 + WA_DISABLED=1): pengiriman auto
// (auto-reply/gateway/CSAT path) "terkirim" disimulasikan TANPA Baileys —
// sendAutoText/sendAutoMessage sukses (Message row/broadcast/counter jalan utk E2E).
// Guard ganda: WA_DISABLED=1 WAJIB tetap ON (tidak pernah aktif di produksi —
// prod punya socket asli; var env ini hanya dibaca saat WA mati).
function e2eOkSendEnabled() {
  return config.waDisabled && String(process.env.E2E_OK_SEND || '') === '1'
}

function getSocketForTenant(tenantId, slot = 0) {
  if (config.waDisabled) {
    if (e2eOkSendEnabled()) return { fake: true, sendMessage: async () => ({ key: { id: 'E2E-OK-SEND-' + Date.now() } }) }
    return null
  }
  const st = pool.get(slotKey(tenantId, slot))
  return st && st.connectionState === 'open' ? st.sock : null
}

function isTenantConnected(tenantId, slot = 0) {
  return !!getSocketForTenant(tenantId, slot)
}

function getStatusForTenant(tenantId, slot = 0) {
  if (config.waDisabled) {
    return { connected: false, qrNeeded: false, state: 'disabled', phoneNumber: null, disabled: true, slot: Number(slot) || 0 }
  }
  const st = pool.get(slotKey(tenantId, slot))
  if (!st) return { connected: false, qrNeeded: false, state: 'disconnected', phoneNumber: null, disabled: false, slot: Number(slot) || 0 }
  return {
    connected: st.connectionState === 'open',
    qrNeeded: st.connectionState === 'qr',
    state: st.connectionState,
    phoneNumber: st.phoneNumber,
    baileysVersion: st.baileysVersion,
    // v4.6.20 — alasan kegagalan terakhir + penanda versi kedaluwarsa, supaya
    // admin tenant melihat penyebabnya di UI, bukan hanya badge 'failed'.
    lastError: st.lastError || null,
    // v4.6.21 — penyebab disconnect spesifik, supaya UI bisa membedakan
    // 'loggedOut' (admin logout) dari 'badSession' (sesi kripto rusak).
    badSession: st.lastDisconnectReason === 'badSession',
    clientTooOld: st.connectionState === 'failed' && /client too old/i.test(st.lastError || ''),
    disabled: false,
  }
}

// QR tersimpan sebagai string raw Baileys di st.currentQR; data URL digenerate
// on-demand saat route /api/wa/qr memintanya (per-tenant).
async function getQRDataUrl(tenantId, slot = 0) {
  const st = pool.get(slotKey(tenantId, slot))
  if (!st || st.connectionState !== 'qr' || !st.currentQR) return null
  try {
    return await QRCode.toDataURL(st.currentQR, { width: 300 })
  } catch {
    return null
  }
}

// ─── Outgoing (per tenant) ─────────────────────────────────────────

function notConnectedError(msg) {
  const err = new Error(msg)
  err.code = 'WA_NOT_CONNECTED'
  return err
}

// ═══ v3.8 — Low-level send guard (READ-ONLY enforcement) ═══
// Block SEMUA pengiriman outgoing tenant expired / not_started — SATU titik
// kontrol: scheduler pesan terjadwal, CSAT pending (self-heal), auto-reply
// greeting/outside-hours, menu gateway, blast — semuanya lewat
// sendMessageForTenant/sendMediaForTenant. Bila tenant expired → THROW
// (error tetap tercatat di logika pemanggil: scheduled error, blastLog failed,
// auto-reply revert marker — TIDAK ada pesan keluar atas nama tenant expired).
// Incoming WA tetap diterima & tampil (read-only). Guard murni per-tenant —
// jalur low-level tidak punya konteks actor (impersonate juga terblokir di
// level ini, sesuai "tidak boleh ada pesan keluar atas nama tenant expired").
const validity = require('../services/validity')
async function assertCanSendTenant(tenantId) {
  try {
    const sub = await validity.getSubscription(tenantId)
    if (sub && validity.isReadOnly(sub.state)) {
      const err = new Error(
        sub.state === 'not_started'
          ? 'Masa aktif tenant belum dimulai — pengiriman diblokir.'
          : 'Masa aktif tenant habis — pengiriman diblokir. Perbarui langganan untuk mengirim kembali.'
      )
      err.code = validity.codeFor(sub.state)
      throw err
    }
  } catch (e) {
    // Gagal membaca validity (bukan read-only rejection) → fail-open (pola
    // middleware: DB error TIDAK boleh mematikan pengiriman tenant normal).
    if (e.code === 'SUBSCRIPTION_EXPIRED' || e.code === 'SUBSCRIPTION_NOT_STARTED') throw e
    logErr(tenantId, 0, '[Validity] guard read error (fail-open):', e.message)
  }
}

// v3.9 — pesan error tidak-connected per-slot (aturan tunggal: JANGAN fallback;
// CS harus tahu nomor mana yang mati — owner 18:24 #3)
function slotNotConnectedMessage(tenantId, slot) {
  return `Nomor pengirim (slot ${Number(slot) || 0}) tidak terhubung — balas via nomor yang menerima. Nyalakan/hubungkan nomor itu dulu di Admin → WhatsApp.`
}

async function sendMessageForTenant(tenantId, waJid, text, opts = {}) {
  const slot = Number(opts.slot) || 0
  await assertCanSendTenant(tenantId)
  const sock = getSocketForTenant(tenantId, slot)
  if (!sock) {
    throw notConnectedError(config.waDisabled ? WA_DISABLED_MSG : (slot ? slotNotConnectedMessage(tenantId, slot) : WA_NOT_CONNECTED_MSG))
  }
  // v3.9.14 — quoted passthrough (WAMessage minimal dari target Message row) →
  // Baileys isi contextInfo (stanzaId + participant + quotedMessage proto).
  const result = await sock.sendMessage(waJid, { text }, opts.quoted ? { quoted: opts.quoted } : undefined)
  return result
}

async function sendMediaForTenant(tenantId, waJid, buffer, mediaType, mimetype, caption, fileName, opts = {}) {
  const slot = Number(opts.slot) || 0
  await assertCanSendTenant(tenantId)
  const sock = getSocketForTenant(tenantId, slot)
  if (!sock) {
    throw notConnectedError(config.waDisabled ? WA_DISABLED_MSG : (slot ? slotNotConnectedMessage(tenantId, slot) : WA_NOT_CONNECTED_MSG))
  }
  let content
  switch (mediaType) {
    case 'image':
      content = { image: buffer, caption: caption || undefined }
      break
    case 'video':
      content = { video: buffer, caption: caption || undefined, mimetype }
      break
    case 'audio':
      content = { audio: buffer, mimetype, ptt: false }
      break
    case 'document':
      content = { document: buffer, mimetype, fileName: fileName || 'file', caption: caption || undefined }
      break
    default:
      throw new Error(`Unsupported media type: ${mediaType}`)
  }
  const result = await sock.sendMessage(waJid, content)
  return result
}

// ─── Incoming messages (multi-tenant) — versi v3 (lebih kaya) ───────
// Port dari baileys.js v0.15.2 non-SaaS, diadaptasi v3:
//   - chat find-or-create by [tenantId, waJid] (Chat.id Int)
//   - Message.chatId Int + tenantId, konten terenkripsi textCrypto
//   - broadcast via emitToTenant (room tenant:<id>)
//   - grup @g.us via services/groups; CSAT consume; auto-reopen; menu gateway;
//     auto-reply hook; push; queue update.

const MIME_DEFAULT = 'application/octet-stream'

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'audio/mp3': 'mp3',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/aac': 'aac',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
}

function getExtFromMime(mimetype) {
  return MIME_TO_EXT[mimetype] || 'bin'
}

// ═══ v4.6.16 bug #1 (lapor Kanaka 2026-11-16, kasus NURHIDAYAH@tenant-10) —
// pesan nyata pelanggan BISA lolos dari jalur ingest krn tipe pesan yang tidak
// dikenai mapping lama (view-once/ephemeral wrapper, contact, location, reply
// tombol/list, documentWithCaption). Root cause dua lapis:
//   (1) extractText/detectMediaType hanya baca top-level keys;
//   (2) bila konten tak bisa dipetakan → ghost-guard skip → chat TIDAK naik ke
//       list (tanpa badge) → CS melewatkan pelanggan.
// Fix: (a) unwrap nesting (ephemeral/viewOnce) sebelum mapping; (b) mapping tipe
// baru; (c) safety-net "lift badge" bila skip dgn fromMe=false & chat existing
// (tanpa membuat row message — anti-ghost tetap terjaga); (d) socket emit.
function unwrapNestedMessage(m) {
  let cur = m
  let guard = 0
  // v4.6.23 — batas dinaikkan 4 → 8. Ada 8 jenis wrapper yang kini dibuka, jadi
  // 4 putaran bisa habis sebelum isi nyata tercapai (audit: 5 lapis bersarang
  // menyisakan associatedChildMessage → pesan di-skip). 8 cukup untuk semua
  // kombinasi wajar; sisa putaran tetap fail-closed (tidak pernah loop).
  while (cur && guard < 8) {
    if (cur.ephemeralMessage && typeof cur.ephemeralMessage === 'object' && cur.ephemeralMessage.message) { cur = cur.ephemeralMessage.message; guard++; continue }
    if (cur.viewOnceMessage && typeof cur.viewOnceMessage === 'object' && cur.viewOnceMessage.message) { cur = cur.viewOnceMessage.message; guard++; continue }
    if (cur.viewOnceMessageV2 && typeof cur.viewOnceMessageV2 === 'object' && cur.viewOnceMessageV2.message) { cur = cur.viewOnceMessageV2.message; guard++; continue }
    if (cur.viewOnceMessageV2Extension && typeof cur.viewOnceMessageV2Extension === 'object' && cur.viewOnceMessageV2Extension.message) { cur = cur.viewOnceMessageV2Extension.message; guard++; continue }
    // v4.6.23 — wrapper yang sebelumnya tidak dibuka. Tanpa ini, isi di dalamnya
    // tidak pernah terbaca extractText/detectMediaType → body dianggap kosong →
    // pesan pelanggan di-skip sebagai empty-body-non-media (terbukti hilang 21x
    // pada 2026-12-07: 0 dari 21 tersimpan di DB).
    if (cur.editedMessage && typeof cur.editedMessage === 'object' && cur.editedMessage.message) { cur = cur.editedMessage.message; guard++; continue }
    // v4.6.23 — bentuk proto asli: protocolMessage{type:14, editedMessage:{...}}.
    // Isi suntingan pelanggan ada di dalam, bukan event protokol murni.
    if (cur.protocolMessage && typeof cur.protocolMessage === 'object' && cur.protocolMessage.editedMessage) { cur = cur.protocolMessage.editedMessage; guard++; continue }
    if (cur.groupMentionedMessage && typeof cur.groupMentionedMessage === 'object' && cur.groupMentionedMessage.message) { cur = cur.groupMentionedMessage.message; guard++; continue }
    // Album WA: anak pesan album membawa payload nyata; induknya hanya header.
    if (cur.associatedChildMessage && typeof cur.associatedChildMessage === 'object' && cur.associatedChildMessage.message) { cur = cur.associatedChildMessage.message; guard++; continue }
    break
  }
  return cur
}

function detectMediaType(msg) {
  const m = unwrapNestedMessage(msg.message) || msg.message || {}
  if (m.imageMessage) return 'image'
  if (m.videoMessage) return 'video'
  if (m.audioMessage) return 'audio'
  if (m.stickerMessage) return 'sticker'
  if (m.documentMessage) return 'document'
  // v4.6.23 — video note (video bulat instan). Sebelumnya tidak dikenali → pesan
  // pelanggan jatuh ke empty-body-non-media dan hilang dari thread CS.
  if (m.ptvMessage) return 'video'
  // v4.6.23 — dokumen + caption yang SUDAH di-unwrap tidak lagi berbentuk
  // documentWithCaptionMessage (induk sudah dibuka), jadi cukup cek documentMessage
  // di atas. Baris lama dipertahankan untuk jalur yang tidak lewat unwrap.
  if (m.documentWithCaptionMessage) return 'document'
  return null
}

function extractText(msg) {
  const m = unwrapNestedMessage(msg.message) || msg.message || {}
  if (m.conversation) return m.conversation
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text
  // v4.6.16 — tipe nyata yang sebelumnya di-skip sbg "empty-body-non-media":
  if (m.contactMessage?.displayName) return `📇 ${m.contactMessage.displayName}` // vCard kontak
  if (m.locationMessage) {
    const l = m.locationMessage
    return `📍 ${l.name || l.address || [l.degreesLatitude, l.degreesLongitude].filter((x) => Number.isFinite(Number(x))).join(',') || 'location'}`
  }
  if (m.liveLocationMessage?.degreesLatitude != null) {
    return `📍 live location ${[m.liveLocationMessage.degreesLatitude, m.liveLocationMessage.degreesLongitude].join(',')}`
  }
  if (m.documentWithCaptionMessage?.message?.caption) return m.documentWithCaptionMessage.message.caption
  if (m.documentWithCaptionMessage?.message?.fileName) return `📎 ${m.documentWithCaptionMessage.message.fileName}`
  if (m.pollCreationMessage?.name) return `📊 ${m.pollCreationMessage.name}`
  if (m.pollCreationMessageV2?.name) return `📊 ${m.pollCreationMessageV2.name}`
  if (m.pollCreationMessageV3?.name) return `📊 ${m.pollCreationMessageV3.name}`
  if (m.templateButtonReplyMessage?.selectedDisplayText) return m.templateButtonReplyMessage.selectedDisplayText
  if (m.contactsArrayMessage?.contacts?.length) {
    const names = m.contactsArrayMessage.contacts.map((c) => c.displayName || '?').filter(Boolean)
    return `📇 ${names.length} kontak: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`
  }
  // reply tombol/list (customer mengeklik option yang CS kirim):
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText
  if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const pj = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson)
      if (pj.selectedDisplayText) return pj.selectedDisplayText
      if (pj.selectedReplyId) return `⌗ ${pj.selectedReplyId}`
    } catch { /* paramsJson bukan JSON — abaikan */ }
  }
  // ═══ v4.6.23 — tipe pesan pelanggan yang sebelumnya TIDAK dikenali ═══
  // Semua cabang di bawah ini dulu jatuh ke empty-body-non-media dan pesannya
  // hilang tanpa jejak isi (hanya badge +1). Ditambahkan supaya pesan pelanggan
  // nyata tidak pernah dibuang karena tipe yang belum dipetakan.
  if (m.interactiveResponseMessage?.body?.text) return m.interactiveResponseMessage.body.text
  if (m.listResponseMessage) {
    const lr = m.listResponseMessage
    return lr.title || lr.singleSelectReply?.selectedRowId || '📋 pilihan dari daftar'
  }
  if (m.orderMessage?.orderId) {
    const items = Array.isArray(m.orderMessage.orderDetails?.itemList) ? m.orderMessage.orderDetails.itemList.length : 0
    return `🛒 Pesanan ${m.orderMessage.orderId}${items ? ` (${items} item)` : ''}`
  }
  if (m.productMessage?.product?.title) return `🛍️ ${m.productMessage.product.title}`
  if (m.eventMessage?.name) return `📅 ${m.eventMessage.name}`
  if (m.groupInviteMessage?.groupName) return `👥 Undangan grup: ${m.groupInviteMessage.groupName}`
  // CATATAN v4.6.23: cabang editedMessage SENGAJA tidak ada di sini.
  // Wrapper-nya sudah dibuka oleh unwrapNestedMessage(), sehingga isi suntingan
  // terbaca lewat cabang biasa di atas. Cabang di level ini justru menimpa isi
  // nyata (regresi unit-v4616: documentWithCaption berisi caption 'daftar harga'
  // berubah jadi null). `✏️ pesan diedit` hanya dipakai sebagai jaring terakhir
  // di gate ingest kalau wrapper-nya benar-benar tak terbuka.
  return null
}

// ═══ v4.6.10 — [No content] ghost messages + history-sync dedupe ═══
// Origin (lapor Kanaka + investigasi SystemLog prod, 2026-10-10): agent initiate
// chat ke kontakt tersimpan → kirim 1 pesan teks ("ice cream", 1 bubble OUT) →
// SEGERA muncul bubble kedua [No content] di bawahnya (padahal TIDAK ada pesan
// lain) → chat di-close/di-buka lagi → bubble [No content] yang tadinya OUT
// berubah jadi IN + jumlahnya 1 → 2. Terjadi untuk SEMUA initiate.
//
// Root cause (verifikasi kode Baileys 7.0.0-rc14, lib/Socket/messages-send.js +
// Utils/decode-wa-message.js, dan pool.js ini):
//   (1) SELF-ECHO UPLOADED: sendMessage() mengirim konten ke diri sendiri dalam
//       wrapper { deviceSentMessage: { destinationJid, message } } (isMe path).
//       WA meng-ACK stanza ini kembali ke socket → handleUpsert → cleanMessage
//       unwrap deviceSentMessage → upsertMessage → messages.upsert type='notify'
//       key.fromMe=true TANPA body (isi pesan TIDAK dibawa balik — hanya proto
//       penanda { protocolMessage: { type: 'EPHEMERAL_SYNC_RESPONSE' } }).
//       Pool lama: msg.message ada (truthy) → lolos guard existing → Message row
//       baru direction 'out', content NULL → bubble [No content] OUT langsung
//       setelah kirim (teori (a) Kanaka: protocol event disimpan sbg row chat).
//   (2) HISTORY-SYNC REPLAY: pesan sama (key.id sama) kembali via history-sync
//       / offline replay / multi-device sync dengan fromMe=true (device echo):
//       pool lama TIDAK punya dedupe by waMessageId → row kedua muncul dobel;
//       atau dariMe=false dgn fromMe=false (participant view) → row dobel dgn
//       direction dibalik 'in' → [No content] tampak IN setelah reopen
//       (teori (b) Kanaka: re-fetch dipertahankan salah / dedupe gagal — key beda).
//
// DUA fix, satu gerbang di processIncomingMessage + satu hard-gate di handler
// messages.upsert (defense-in-depth):

// v4.6.23 — deteksi wrapper pesan diedit.
// `editedMessage` di proto WA hanya berarti suntingan bila ia membawa isi baru;
// protocolMessage lain (revoke/ACK/historySync) tetap event protokol murni.
function isEditedMessageWrapper(m) {
  const pm = m.protocolMessage
  // WAProto protocolMessage.type: REVOKE=0, MESSAGE_EDIT=14. Hanya 14 yang
  // membawa isi suntingan; guard eksplisit ini tahan bila WA menambah tipe
  // protokol baru yang kebetulan juga punya field editedMessage.
  if (pm && pm.editedMessage && (pm.type === 14 || pm.type === undefined)) return true
  // bentuk alternatif: { editedMessage: { message: {...} } }
  if (m.editedMessage && m.editedMessage.message) return true
  return false
}

// v4.6.23 — ambil ID pesan ASLI yang disunting.
// `protocolMessage.key.id` menunjuk pesan lama; `msg.key.id` adalah ID stanza
// suntingan. Tanpa memakai ID asli, dedupe tidak akan menemukan baris lama dan
// suntingan muncul sebagai bubble KEDUA (temuan audit HIGH).
function extractEditedTargetId(m) {
  // Bentuk datar: protocolMessage{type:14, key:{id}, editedMessage}
  const pm = m?.protocolMessage
  if (pm && pm.editedMessage) return pm.key?.id || null
  // v4.6.23 — bentuk BERSARANG: protocolMessage bisa berada di dalam
  // ephemeralMessage/viewOnce. Tanpa ini, unwrap sudah membuka sampai isi
  // suntingan lalu memperlakukannya sebagai teks biasa → suntingan lolos gerbang
  // tapi tak pernah menimpa baris lama → bubble kedua muncul.
  let cur = m
  let guard = 0
  while (cur && guard < 8) {
    if (cur.protocolMessage && cur.protocolMessage.editedMessage) {
      return cur.protocolMessage.key?.id || null
    }
    const next = cur.ephemeralMessage?.message
      || cur.viewOnceMessage?.message
      || cur.viewOnceMessageV2?.message
      || cur.viewOnceMessageV2Extension?.message
    if (!next) break
    cur = next
    guard++
  }
  return null
}

function isProtocolLikeMessage(msg) {
  const m = msg?.message
  if (!m) return false
  // v4.6.23 — pesan DIEDIT datang sebagai protocolMessage{type:14, editedMessage}.
  // Ia MEMBAWA teks pelanggan nyata, jadi harus dibuka dulu dan TIDAK boleh
  // ditolak sebagai event protokol. Kalau tidak, edit pesan pelanggan hilang
  // persis seperti kasus empty-body-non-media. Cek ini SEBELUM guard protocol.
  if (isEditedMessageWrapper(m)) return false
  // Semua proto penanda WA — TIDAK pernah disimpan sbg row chat (v4.6.10):
  if (m.protocolMessage) return true            // ACK/EDT/historySyncNotification/revoke (message deleted)
  if (m.senderKeyDistributionMessage) return true // sender-key E2E handshake (grup)
  if (m.reactionMessage) return true            // v4.4.9 sudah menolak; tetap sbg gerbang pusat
  // v4.6.23 — field protobuf Baileys bernama `pollUpdateMessage`; `pollUpdate`
  // tidak pernah ada di proto sehingga cabang lama selalu false (vote poll bocor
  // jadi bubble kosong / badge +1 palsu). Keduanya dipertahankan demi kompat.
  if (m.pollUpdate || m.pollUpdateMessage) return true // vote update poll
  // v4.6.23 — event protokol lain yang tidak membawa isi chat.
  if (m.pinInChatMessage || m.keepInChatMessage) return true
  if (m.ephemeralMessage?.protocolMessage) return true // ephemeral wrapper penanda
  return false
}

// v4.6.23 — `ctx` opsional membawa bentuk pesan asli (tipe protobuf) & arah.
// Tanpa ini, saat sebuah pesan di-skip kita kehilangan bukti BENTUK pesannya,
// sehingga tidak mungkin diketahui apakah yang hilang itu pesan pelanggan nyata
// atau event protokol (kejadian 2026-12-07: 21 pesan hilang, 0 bisa diidentifikasi
// tipe aslinya karena log hanya mencatat ID). Hanya NAMA KEY yang dicatat — isi
// pesan tidak pernah ditulis ke log.
function logGhostSkip(tid, slot, waId, waMessageId, reason, ctx) {
  let extra = ''
  let shape = null
  let fromMe = null
  try {
    if (ctx && ctx.message && typeof ctx.message === 'object') {
      const keys = Object.keys(ctx.message).filter((k) => k !== 'messageContextInfo')
      const deep = unwrapNestedMessage(ctx.message)
      const deepKeys = deep && deep !== ctx.message ? Object.keys(deep).filter((k) => k !== 'messageContextInfo') : []
      shape = { keys: keys.slice(0, 8), deepKeys: deepKeys.slice(0, 8) }
      extra = ` shape=${keys.slice(0, 6).join('|') || '(kosong)'}`
      if (deepKeys.length) extra += ` deep=${deepKeys.slice(0, 6).join('|')}`
    }
    if (ctx && ctx.key && typeof ctx.key.fromMe === 'boolean') {
      fromMe = ctx.key.fromMe
      extra += ` fromMe=${fromMe}`
    }
  } catch { /* logging tidak boleh menggagalkan jalur pesan */ }
  log(tid, slot, `[v4.6.10][ghost-guard] skip (reason=${reason}) chatJid=${waId} waMessageId=${waMessageId || '(kosong)'}${extra}`)
  try {
    systemLog.logInfo(`GHOST-SKIP chat=${waId} tenant=${tid} reason=${reason}`, {
      module: 'chat',
      tenantId: tid,
      meta: { waJid: waId, waMessageId: waMessageId || null, reason, shape, fromMe },
    })
  } catch { /* best-effort */ }
}

/**
 * v4.6.10 — Gerbang ingest: pesan WA ini boleh disimpan sbg row chat?
 * Return: msg yang sama bila boleh persist; null bila DI-SKIP (anti-ghost).
 * Aturan (spec v4.6.10):
 *   S1a — body kosong/null + bukan media/typed-ext (protocol event, self-echo
 *         upload ACK, dummy wrapper) → TIDAK jadi row chat. Pesan teks nyata
 *         (conversation/extendedTextMessage.text) dan media tetap lolos persis
 *         seperti jalur lama.
 *   S1b — key.id SUDAH ada di DB (tenant sama + chat sama via waJid/phoneJid/
 *         lidJid alternate) → SKIP dedupe by (waMessageId + chatId) — tidak
 *         pernah dobel.
 *   S2  — FROM-ME CONSISTENT: pesan yang lokal sudah OUT TIDAK boleh di-flip
 *         jadi IN oleh history-sync/perangkat lain; lokal menang → skip, dan
 *         row lama [No content] di-backfill bila sync membawa teks nyata.
 *   opts.historySync — baileys upsert type 'append' (replay offline/history):
 *         hanya menambah reason label; filter S1a berlaku di KEDUA jalur (notify
 *         maupun append) supaya ghost tidak pernah masuk lewat replay.
 */
// ═══ v4.6.16 bug #1 — safety-net: bila event inbound NYATA (fromMe=false) di-skip
// (body tak terpetakan), chat EXISTING tetap "terangkat": unread badge +1 dan
// (bila chat resolved) kembali open+queued. TANPA membuat row message (anti-ghost
// tetap jalan) dan TANPA bikin chat baru (chat tak ada = event murni echo ACK).
const _igdmLiftThrottle = new Map() // chatId:lastTs — audit Kimi r2: throttle burst
async function liftChatBadgeOnHiddenInbound(tid, waId, key, inboxSlot, reason) {
  // (guard protocol-deep dijalankan di CALL SITE — deepMsg tersedia di sana)
  if (!key || key.fromMe !== false) return
  if (!inboxSlot && inboxSlot !== 0) return
  // audit Gemini r2 [MEDIUM]: historySync replay = JANGAN lift (dupes)
  // (parameter historySync dilewat; guard di sini memakai _igdmLiftLastSync flag)
  const now = Date.now()
  const last = _igdmLiftThrottle.get(`${tid}:${waId}`) || 0
  if (now - last < 10_000) return // audit Kimi r2 [MED]: throttle 10s per chat
  _igdmLiftThrottle.set(`${tid}:${waId}`, now)
  try {
    // audit Gemini r2 [HIGH]: dedup — bila waMessageId SUDAH ada row (S1b akan
    // skip persist), event ini adalah replay → badge jangan dobel
    const waMessageId = key?.id
    if (waMessageId) {
      const dupRow = await prisma.message.findFirst({ where: { tenantId: tid, waMessageId }, select: { id: true } })
      if (dupRow) return
    }
    const chat = await prisma.chat.findFirst({
      where: { tenantId: tid, numberSlot: Number(inboxSlot),
        OR: [{ waJid: waId }, { phoneJid: waId }, { lidJid: waId }] },
      select: { id: true },
    })
    if (!chat) return
    const updated = await prisma.chat.update({
      where: { id: chat.id },
      data: { unreadCount: { increment: 1 } },
      select: { id: true, unreadCount: true, status: true },
    })
    let statusNote = null
    if (updated.status === 'resolved') {
      const now = new Date()
      // audit Gemini r2 [HIGH]: reopen = lepaskan binding CS lama + antrean update
      const reopened = await prisma.chat.update({
        where: { id: chat.id },
        data: { status: 'open', resolvedAt: null, queuedAt: now, assignedToId: null },
        select: { status: true, unreadCount: true },
      })
      statusNote = reopened.status
    }
    broadcast.emitToTenant(tid, 'chat_update', {
      chatId: chat.id,
      unreadCount: updated.unreadCount,
      ...(statusNote ? { status: 'open', resolvedAt: null } : {}),
      hiddenInboundLift: reason,
    })
    log(tid, inboxSlot, `[v4.6.16][ghost-guard] lift-chat badge (+1) chat=${chat.id} chatJid=${waId} reason=${reason}`)
  } catch (e) {
    logErr(tid, inboxSlot, '[v4.6.16][ghost-guard] lift error (non-fatal):', e.message)
  }
}

/**
 * v4.6.21 — Ambang jumlah kegagalan dekripsi sebelum dianggap sesi rusak.
 * Satu-dua kegagalan bisa terjadi karena pesan benar-benar rusak di jaringan;
 * tiga dalam satu sesi sudah cukup untuk menyimpulkan key tidak sinkron.
 */
const DECRYPT_FAILURE_ALERT_THRESHOLD = 3

/**
 * v4.6.21 — StubType.CIPHERTEXT dari protobuf WhatsApp (proto.WebMessageInfo).
 * Dipakai Baileys menandai pesan yang gagal didekripsi. Nilainya stabil di
 * protobuf WA; didefinisikan lokal agar tidak perlu meng-import protobuf penuh.
 */
const CIPHERTEXT_STUB_TYPE = 2

/**
 * v4.6.21 — Reason stub CIPHERTEXT untuk pesan yang datang tanpa enkripsi
 * (iklan CTWA / placeholder multi-device). Sesi Signal SEHAT; Baileys hanya
 * minta versi aslinya ke HP. Nilai diambil dari
 * node_modules/@whiskeysockets/baileys/lib/Utils/decode-wa-message.js:28.
 */
const NO_MESSAGE_FOUND_ERROR_TEXT = 'Message absent from node'

/**
 * v4.6.27 — Pasang intip pada `console.error` untuk menangkap kegagalan dekripsi
 * yang dilempar libsignal. Mengembalikan fungsi pemulih (idempoten).
 *
 * Kenapa console.error: libsignal/src/session_cipher.js:147 dan :151 memanggil
 * `console.error` langsung. Ia tidak menerima logger, tidak memakai pino, dan
 * tidak pernah melewati hook logMethod. Satu-satunya cara mengamatinya tanpa
 * mem-patch node_modules adalah membungkus console.error selama socket hidup.
 *
 * Pembungkus ini HARUS transparan: semua argumen diteruskan apa adanya ke
 * console.error asli, nilai balik dipertahankan, dan setiap error di dalam
 * penangkap ditelan (telemetri tidak boleh menggagalkan jalur pesan).
 *
 * @param {object} st state socket
 * @param {RegExp} pattern pola nama error yang dianggap kegagalan dekripsi
 * @returns {Function} restore()
 */
function installDecryptFailureTrap(st, pattern) {
  const original = console.error
  // Penanda agar pembungkus ganda tidak pernah terjadi meski fungsi ini
  // dipanggil dua kali karena bug lain di kemudian hari.
  if (original.__alitaDecryptTrap) return () => {}

  const wrapped = function (...args) {
    try {
      const text = args
        .map((a) => {
          if (typeof a === 'string') return a
          if (a && typeof a === 'object' && a.message) return String(a.message)
          return ''
        })
        .join(' ')
      if (pattern.test(text)) {
        const reason = text.replace(/\s+/g, ' ').trim().slice(0, 200)
        onDecryptFailureDetected(st, reason)
      }
    } catch {
      // abaikan: instrumentasi tidak boleh mengganggu dekripsi
    }
    return original.apply(console, args)
  }
  wrapped.__alitaDecryptTrap = true

  console.error = wrapped
  return () => {
    // Hanya pulihkan bila yang terpasang masih pembungkus ini — kalau ada
    // pembungkus lain di atasnya, jangan cabut milik orang lain.
    if (console.error === wrapped) console.error = original
  }
}

/**
 * v4.6.21 — Hitung kegagalan dekripsi per (tenant, slot) sejak connect terakhir.
 * Dipakai untuk meng-escalate ke systemLog setelah melewati ambang, supaya sesi
 * kripto yang rusak tidak lagi lolos sebagai "Connected" tanpa jejak.
 *
 * @returns {number} jumlah kumulatif kegagalan pada sesi berjalan.
 */
function noteDecryptFailure(tenantId, slot, reason) {
  const key = slotKey(tenantId, slot)
  let rec = decryptFailureCounts.get(key)
  if (!rec) {
    rec = { count: 0, firstReason: reason, firstAt: Date.now() }
    decryptFailureCounts.set(key, rec)
  }
  rec.count += 1
  return rec.count
}

/**
 * v4.6.22 — dipanggil dari logger Baileys setiap kali dekripsi gagal total.
 * 
 * Sengaja TIDAK memakai noteDecryptFailure() langsung: fungsi itu dipanggil dari
 * jalur shouldPersistIncomingMessage yang bisa melewatkan kegagalan (lihat
 * komentar di connectTenant). Di sini kita menaikkan penghitung yang sama supaya
 * ambang DECRYPT_FAILURE_ALERT_THRESHOLD tetap satu angka, dan menyimpan jejak
 * terakhir agar bisa dibaca admin.
 */
function onDecryptFailureDetected(st, reason) {
  if (!st) return
  const count = noteDecryptFailure(st.tenantId, st.slot, reason)
  st.decryptFailureCount = count
  st.decryptFailureLastReason = reason
  st.decryptFailureLastAt = Date.now()
  if (count === DECRYPT_FAILURE_ALERT_THRESHOLD) {
    void systemLog.logError(
      `WA sesi kripto kemungkinan RUSAK — ${count} pesan masuk gagal didekripsi di tenant ${st.tenantId} slot ${st.slot}. `
        + `Gejala: status Connected tapi inbound mati. Perlu scan QR ulang. Penyebab terakhir: ${reason}`,
      { module: 'wa', tenantId: st.tenantId, meta: { slot: st.slot, reason } }
    )
  }
}

// ═══ v4.6.26 — PENYEMBUH: JANGAN BUANG SESI SAAT DECRYPT GAGAL ═══════
//
// Temuan dari kode Baileys 7.0.0-rc14 (bukan dugaan):
//
// decode-wa-message.js:35 — error 'No session record' / 'Bad MAC' membuat
// Baileys MENGHAPUS/mereset session record pengirim, lalu mengirim retry
// receipt. Itu benar secara protokol, TAPI ada jebakan di sisi kita:
//
// auth-utils.js:17 — makeCacheableSignalKeyStore() membuat NodeCache BARU
// (TTL 5 menit) untuk SETIAP socket. pool.js membuat socket baru pada tiap
// reconnect. Jadi setiap ~50 menit:
//
//   reconnect -> cache kosong -> session/prekey dibaca ulang dari DISK
//   -> disk tertinggal (write async) -> 'No session record'
//   -> Baileys hapus session + minta retry ke HP
//   -> HP kirim ulang dengan prekey yang SUDAH kita pakai/hapus
//   -> 'Key used already' -> pesan dibuang -> status tetap Connected
//
// Setelah beberapa siklus, ratchet pengirim rusak permanen untuk device ini:
// semua pesan berikutnya gagal, TANPA error yang sampai ke aplikasi.
//
// PENYEMBUH yang bisa dilakukan di sisi aplikasi (tanpa fork Baileys):
//  1. Pertahankan SATU cache SignalKeyStore lintas reconnect (bukan baru tiap
//     socket), sehingga session/ratchet hasil dekripsi tidak hilang saat socket
//     diganti. Ini yang paling menentukan.
//  2. Flush creds + keys secara sinkron SEBELUM socket lama dibuang.
//  3. Backoff reconnect ack yang tumbuh (2s -> ... -> 60s) supaya siklus
//     putus-nyambung tidak berjalan ~50 menit sekali tanpa henti.

/**
 * v4.6.26 — Cache SignalKeyStore YANG DIPERTAHANKAN lintas reconnect.
 *
 * Baileys membuat NodeCache baru (TTL 5 menit) untuk setiap socket di
 * makeCacheableSignalKeyStore(). pool.js membuat socket baru tiap reconnect,
 * jadi seluruh session/ratchet hasil dekripsi HILANG dari cache dan dibaca
 * ulang dari disk — yang bisa tertinggal karena penulisan asinkron.
 *
 * Dengan satu cache per (tenant,slot) yang dipakai ulang, ratchet pengirim
 * tetap hidup walau socket diganti. Ini menghilangkan 'No session record'
 * palsu yang selama ini memicu penghapusan session + retry storm.
 */
const signalKeyCaches = new Map()

function getSignalKeyCache(tenantId, slot) {
  const key = slotKey(tenantId, slot)
  let cache = signalKeyCaches.get(key)
  if (!cache) {
    // Struktur minimal yang dipakai makeCacheableSignalKeyStore:
    // get/set/flushAll. NodeCache asli dipakai kalau tersedia.
    let NodeCache = null
    try {
      NodeCache = require('@cacheable/node-cache').default || require('@cacheable/node-cache')
    } catch {
      NodeCache = null
    }
    if (NodeCache) {
      cache = new NodeCache({ stdTTL: 30 * 60, useClones: false, deleteOnExpire: true })
    } else {
      // Fallback: Map sederhana (tanpa TTL) — tetap benar, hanya tanpa eviksi.
      // get() SINKRON, sama seperti NodeCache: makeCacheableSignalKeyStore
      // memanggil cache.get() tanpa await.
      const map = new Map()
      cache = {
        get: (k) => map.get(k),
        set: (k, v) => { map.set(k, v); return true },
        flushAll: () => { map.clear() },
      }
    }
    signalKeyCaches.set(key, cache)
  }
  return cache
}

/** Hapus cache signal (dipakai saat sesi benar-benar dibuang/logout). */
function dropSignalKeyCache(tenantId, slot) {
  const key = slotKey(tenantId, slot)
  const cache = signalKeyCaches.get(key)
  if (cache && typeof cache.flushAll === 'function') {
    try { void cache.flushAll() } catch {}
  }
  signalKeyCaches.delete(key)
}

/** Reset penghitung saat connect berhasil (sesi baru = hitungan baru). */
function resetDecryptFailures(tenantId, slot) {
  decryptFailureCounts.delete(slotKey(tenantId, slot))
}
// ═══ v4.6.24 — DETEKSI "CONNECTED TAPI TULI" ═══════════════════════
//
// Latar (2026-12-09, tenant-10 Parahita slot-1): sesi melaporkan Connected,
// outbound jalan, tapi inbound nol selama jam-jam kerja. Tidak ada error yang
// terlihat karena Baileys membuang pesan gagal-dekripsi sebelum messages.upsert.
// Akibatnya satu-satunya penanda yang tersisa adalah: TIDAK ADA pesan masuk.
//
// Fungsi di bawah mengubah "tidak ada pesan" menjadi sinyal positif:
//   - setiap pesan masuk memperbarui lastInboundAt (noteInbound)
//   - timer berkala memeriksa: Connected > DEAF_SUSPECT_MINUTES tanpa inbound
//     => catat ke systemLog + tandai st.deafSuspect = true (badge UI jadi kuning)
//
// SENGAJA TIDAK menghapus sesi dan TIDAK memaksa QR (keputusan Kanaka
// 2026-12-09: cukup notifikasi). Tim IT yang memutuskan tindakan lanjut.

/** Catat satu pesan masuk nyata pada siklus berjalan. */
function noteInbound(st) {
  if (!st) return
  st.lastInboundAt = Date.now()
  st.inboundInCycle = (st.inboundInCycle || 0) + 1
  if (st.deafSuspect) {
    st.deafSuspect = false
    st.deafAlerted = false
    log(st.tenantId, st.slot, '[v4.6.24] inbound pulih — status tuli dicabut')
    broadcastWaStatus(st)
  }
}

// ═══ v4.6.27 — penghitung badai ack-status ═════════════════════════
//
// Menyimpan stempel waktu putus-terakhir per socket (bukan per tenant), lalu
// menjawab: apakah jumlah putus ack-status dalam jendela 1 jam sudah melewati
// ambang? Dipakai cabang `benignStatusAck` untuk memilih antara reconnect instan
// (gangguan biasa) atau backoff biasa + alarm (server memutus siklus penuh).
//
// Sengaja TIDAK memakai array panjang: cukup simpan yang masih di dalam jendela.
function noteBenignAck(st) {
  if (!st) return 0
  const now = Date.now()
  if (!Array.isArray(st.benignAckAt)) st.benignAckAt = []
  st.benignAckAt.push(now)
  // buang yang sudah keluar jendela
  const cutoff = now - BENIGN_ACK_STORM_WINDOW_MS
  while (st.benignAckAt.length && st.benignAckAt[0] < cutoff) st.benignAckAt.shift()
  return st.benignAckAt.length
}

/** Jadwalkan pemeriksaan tuli berkala selama socket hidup. */
function scheduleDeafCheck(st) {
  if (!st) return
  if (st.deafTimer) {
    clearInterval(st.deafTimer)
    st.deafTimer = null
  }
  st.deafTimer = setInterval(() => {
    try {
      runDeafCheck(st)
    } catch (e) {
      logErr(st.tenantId, st.slot, '[v4.6.24] deaf check error:', e.message)
    }
  }, DEAF_CHECK_INTERVAL_MS)
  // jangan menahan proses tetap hidup hanya karena timer ini
  if (st.deafTimer && typeof st.deafTimer.unref === 'function') st.deafTimer.unref()
}

function stopDeafCheck(st) {
  if (st && st.deafTimer) {
    clearInterval(st.deafTimer)
    st.deafTimer = null
  }
  // v4.6.27 — lepas intip console.error milik socket ini. Tanpa ini pembungkus
  // akan menumpuk setiap reconnect (73x dalam 3 hari) dan tiap lapisan
  // menghitung kegagalan yang sama, sehingga counter membengkak palsu.
  if (st && Array.isArray(st.__restoreConsoleError)) {
    for (const restore of st.__restoreConsoleError) {
      try {
        restore()
      } catch {
        // tidak fatal
      }
    }
    st.__restoreConsoleError = []
  }
}

/** Inti pemeriksaan: apakah sesi Connected terlalu lama tanpa pesan masuk? */
function runDeafCheck(st) {
  if (!st || st.connectionState !== 'open') return
  const now = Date.now()
  const since = st.lastInboundAt || st.connectedAt || st.lastInboundCycleAt
  if (!since) return
  const silentMin = Math.floor((now - since) / 60000)
  if (silentMin < DEAF_SUSPECT_MINUTES) return
  if (st.deafAlerted) return

  st.deafAlerted = true
  st.deafSuspect = true
  const label = st.phoneNumber ? `+${st.phoneNumber}` : 'nomor tak dikenal'
  const msg = `WA SUSPEK TULI — tenant ${st.tenantId} slot ${st.slot} (${label}) sudah Connected `
    + `${silentMin} menit tanpa satu pun pesan masuk. Status tampak hijau tapi inbound kemungkinan mati. `
    + 'Sesi TIDAK dihapus otomatis. Tindakan: cek device tertaut, lalu logout + scan QR ulang.'
  logErr(st.tenantId, st.slot, `[v4.6.24] ${msg}`)
  void systemLog.logError(msg, {
    module: 'wa',
    tenantId: st.tenantId,
    meta: {
      slot: st.slot,
      silentMinutes: silentMin,
      lastInboundAt: st.lastInboundAt ? new Date(st.lastInboundAt).toISOString() : null,
      connectedAt: st.connectedAt ? new Date(st.connectedAt).toISOString() : null,
      suspectDeaf: true,
    },
  })
  broadcastWaStatus(st, { suspectDeaf: true, silentMinutes: silentMin })
}

async function shouldPersistIncomingMessage(tenantId, msg, inboxSlot, opts = {}) {
  const tid = Number(tenantId)
  const key = msg?.key
  const waId = key?.remoteJid
  if (!Number.isFinite(tid) || tid <= 0 || !waId) return msg || null
  const historySync = !!opts?.historySync

  // ═══ v4.6.21 — deteksi sesi kripto rusak dari pesan masuk ═══
  //
  // Saat dekripsi gagal, Baileys TIDAK membuang pesannya: ia menandai
  //     messageStubType = CIPHERTEXT
  //     messageStubParameters = [<pesan error>]
  // (lihat node_modules/@whiskeysockets/baileys/lib/Utils/decode-wa-message.js)
  // Lalu pesan itu tetap sampai ke messages.upsert dan — sampai sekarang —
  // diam-diam dibuang oleh gerbang body-kosong di bawah, karena stub tidak
  // punya teks maupun media.
  //
  // Akibatnya: pelanggan kirim pesan, aplikasi tidak pernah tahu, admin melihat
  // "Connected" hijau. Itu persis kejadian 2026-12-01 (tenant-10 slot-1).
  //
  // Stub CIPHERTEXT pada dasarnya adalah BUKTI bahwa ada pesan nyata masuk yang
  // tidak bisa kita baca. Kita tidak bisa menampilkannya (isinya tidak ada),
  // tetapi kita WAJIB mencatatnya supaya sesi rusak tidak lagi tak terlihat.
  const isCiphertextStub = msg?.messageStubType === CIPHERTEXT_STUB_TYPE
  if (isCiphertextStub) {
    const reason = (msg.messageStubParameters && msg.messageStubParameters[0]) || 'unknown'
    // ═══ v4.6.21 — tidak semua CIPHERTEXT berarti sesi rusak ═══
    //
    // Baileys memakai stub CIPHERTEXT untuk dua hal yang sangat berbeda:
    //
    //  a) Dekripsi GAGAL — 'Bad MAC', 'No matching sessions found for message',
    //     'No session record', 'Key used already or never filled'.
    //     Ini benar-benar tanda sesi Signal tidak sinkron.
    //
    //  b) Pesan datang TANPA enkripsi, lalu Baileys minta versi aslinya ke HP
    //     lewat placeholder resend (decode-wa-message.js:304,
    //     messages-recv.js:1304). Reason-nya 'Message absent from node' — khas
    //     pesan iklan CTWA dan placeholder multi-device. Sesi SEHAT.
    //
    // Menghitung (b) sebagai kerusakan akan memicu alarm palsu hanya karena
    // masuk 3 pesan iklan. Jadi hanya (a) yang dihitung.
    if (reason === NO_MESSAGE_FOUND_ERROR_TEXT) {
      log(tid, inboxSlot, `[v4.6.21] placeholder resend dari ${waId} (sesi sehat, bukan kerusakan) — dilewati`)
      return null
    }

    const count = noteDecryptFailure(tenantId, inboxSlot, reason)
    logErr(tid, inboxSlot, `[v4.6.21] pesan masuk GAGAL didekripsi (stub CIPHERTEXT) dari ${waId}: ${reason} — total ${count} sejak connect`)
    if (count === DECRYPT_FAILURE_ALERT_THRESHOLD) {
      void systemLog.logError(
        `WA sesi kripto kemungkinan RUSAK — ${count} pesan masuk gagal didekripsi di tenant ${tid} slot ${inboxSlot}. `
          + `Inbound akan tampak mati walau status Connected. Perlu scan QR ulang (logout sesi).`,
        { module: 'wa', tenantId: tid, meta: { slot: inboxSlot, firstReason: reason } }
      )
    }
    return null
  }
  // v4.6.16 — kaca mata utk wrapper: cek protocol/empty pada KONTEN ter-unpack
  // (ephemeral/viewOnce sering membungkus protocol event maupun teks/mEDIA nyata)
  const deepMsg = unwrapNestedMessage(msg.message)
  const deepProtocol = isProtocolLikeMessage({ message: deepMsg || {} })

  // S1a-0 — protocol events murni: TIDAK pernah bubble (protocolMessage/
  // senderKeyDistribution/reaction/pollUpdate/ephemeral-wrapper). REVOKE sengaja
  // ikut di-skip di v4.6.10: fitur delete pesan belum pernah ditangani pool (row
  // revoke kalau terlanjur lolos malah JADI bubble [No content] — root bug ini).
  // ═══ v4.6.23 — PESAN DIEDIT: timpa baris lama, JANGAN buat bubble baru ═══
  // WA mengirim suntingan sebagai protocolMessage{type:14, key:{id:ASLI}, editedMessage}.
  // Gerbang protokol di bawah akan membuangnya (sebelumnya: suntingan hilang total).
  // Tapi meloloskannya begitu saja juga salah: key.id = ID stanza suntingan,
  // sehingga baris lama tak ditemukan dan muncul bubble kedua. Jadi tangani
  // eksplisit di sini: cari baris ber-waMessageId = protocolMessage.key.id,
  // perbarui kontennya, lalu berhenti. Bila baris lama tak ada (di luar jendela
  // simpan / belum pernah masuk), JANGAN buat baris baru — cukup catat.
  const editedTargetId = extractEditedTargetId(msg.message)
  const editedBody = editedTargetId ? unwrapNestedMessage(msg.message) : null
  if (editedTargetId && editedBody) {
    const newText = extractText({ message: editedBody })
    const newMedia = detectMediaType({ message: editedBody })
    if (!newText && !newMedia) {
      logGhostSkip(tid, inboxSlot, waId, key?.id || null, 'edit-empty', msg)
      return null
    }
    try {
      const { encryptText } = require('../services/textCrypto')
      const target = await prisma.message.findFirst({
        where: { tenantId: tid, waMessageId: editedTargetId },
        select: { id: true, content: true },
      })
      if (target) {
        const data = {}
        if (newText) data.content = encryptText(newText)
        if (Object.keys(data).length) {
          await prisma.message.update({ where: { id: target.id }, data })
          log(tid, inboxSlot, `[v4.6.23] pesan diedit — baris ${target.id} diperbarui (waId=${editedTargetId})`)
          // CS yang sedang membuka chat harus melihat suntingan tanpa refresh.
          try {
            broadcast.emitToTenant(tid, 'message_updated', {
              messageId: target.id,
              chatId: meta?.chatId || null,
              content: newText || null,
            })
          } catch (_) { /* broadcast gagal tidak boleh menggagalkan ingest */ }
        } else if (newMedia) {
          // Suntingan media-saja: isi media tidak bisa diganti in-place (file sudah
          // tersimpan terenkripsi). Catat eksplisit supaya tidak "diam-diam diabaikan".
          log(tid, inboxSlot, `[v4.6.23] suntingan media-saja pada baris ${target.id} tidak didukung penuh — diabaikan`)
        }
      } else {
        log(tid, inboxSlot, `[v4.6.23] pesan diedit untuk waId=${editedTargetId} tak ditemukan — tidak membuat bubble baru`)
      }
    } catch (e) {
      logErr(tid, inboxSlot, '[v4.6.23] update pesan diedit gagal (non-fatal):', e.message)
    }
    return null
  }

  if (isProtocolLikeMessage(msg) || deepProtocol) {
    logGhostSkip(tid, inboxSlot, waId, key?.id || null,
      `protocol(${(msg.message && Object.keys(msg.message).find((k) => k !== 'messageContextInfo')) || (deepMsg && Object.keys(deepMsg).find((k) => k !== 'messageContextInfo')) || 'unknown'})`,
      msg)
    return null
  }

  // S1a-1 — payload tanpa objek pesan (self-echo ACK upload kadang datang dengan
  // message={} / tidak ada): bukan chat nyata.
  if (!msg.message || typeof msg.message !== 'object') {
    logGhostSkip(tid, inboxSlot, waId, key?.id || null, 'no-message-object', msg)
    if (!deepProtocol && !opts?.historySync) await liftChatBadgeOnHiddenInbound(tid, waId, key, inboxSlot, 'no-message-object')
    return null
  }

  // S1a-2 — body kosong AND bukan media/typed-ext → BUKAN chat nyata (echo kosong
  // / wrapper view-once / event tanpa konten). CATATAN: extractText/detectMediaType
  // menerima msg penuh (mereka baca msg.message.* di dalamnya).
  const bodyText = extractText(msg)
  const bodyMedia = detectMediaType(msg)
  if (!bodyText && !bodyMedia) {
    // v4.6.23 — ctx dikirim supaya bentuk pesan (nama key protobuf) tercatat.
    // Tanpa ini, kejadian berikutnya tetap tak bisa diaudit: kita tahu pesan
    // hilang, tapi tidak tahu tipe aslinya.
    logGhostSkip(tid, inboxSlot, waId, key?.id || null, historySync ? 'empty-body-sync' : 'empty-body-non-media', msg)
    if (!deepProtocol && !opts?.historySync) await liftChatBadgeOnHiddenInbound(tid, waId, key, inboxSlot, 'empty-body')
    return null
  }

  // S1b + S2 — DEDUPE by (tenantId + waMessageId, same-chat) + anti-flip dariMe.
  const waMessageId = key?.id
  if (!waMessageId) return msg // tanpa key.id → perilaku prod lama (tetap persist)

  let existing = null
  try {
    existing = await prisma.message.findFirst({
      where: { tenantId: tid, waMessageId },
      orderBy: { id: 'asc' },
      select: { id: true, chatId: true, direction: true, content: true, status: true },
    })
  } catch (e) {
    logErr(tid, inboxSlot, '[v4.6.10] dedupe lookup error (fail-open persist):', e.message)
    return msg // DB error → fail-open: jangan jatuhkan pesan pelanggan nyata
  }
  if (!existing) return msg // belum ada → jalur persist normal

  // waMessageId sudah ada di tenant ini — pastikan chat-nya SAMA (alternate-JID
  // mapping). Bila chat BEDA → bukan duplikat (entitas lain) → persist normal.
  let sameChat = null
  try {
    sameChat = await prisma.chat.findFirst({
      where: { tenantId: tid, id: existing.chatId, OR: [{ waJid: waId }, { phoneJid: waId }, { lidJid: waId }] },
      select: { id: true },
    })
  } catch (e) {
    logErr(tid, inboxSlot, '[v4.6.10] same-chat lookup error (fail-open persist):', e.message)
    return msg
  }
  if (!sameChat) return msg

  const syncedFromMe = msg.key.fromMe === true
  if (syncedFromMe && existing.direction === 'out') {
    // S1b — echo pesan OUT lokal kembali via WA (self-echo upload/sync/notify)
    // → lokal sudah benar → skip (TIDAK create duplikat kedua).
    logGhostSkip(tid, inboxSlot, waId, waMessageId, historySync ? 'self-sync-dup-out' : 'dup-out')
    return null
  }
  if (syncedFromMe && existing.direction !== 'out') {
    // S2 — ANTI-FLIP: row lokal dibawa WA sbg fromMe=true (history-sync/sync
    // perangkat lain) → JANGAN flip arah, JANGAN duplikat. Lokal menang: skip.
    // Bila row lokal masih [No content] (bug lama) dan sync bawa teks nyata →
    // backfill isi row (arah TIDAK diubah — konservatif, zero data mutation).
    try {
      if (!existing.content && bodyText) {
        const { encryptText } = require('../services/textCrypto')
        await prisma.message.update({ where: { id: existing.id }, data: { content: encryptText(bodyText) } })
        log(tid, inboxSlot, `[v4.6.10][ghost-guard] backfill konten flip-guard: dbMessage=${existing.id}`)
      }
    } catch (e) {
      logErr(tid, inboxSlot, '[v4.6.10] backfill konten error (non-fatal):', e.message)
    }
    logGhostSkip(tid, inboxSlot, waId, waMessageId, 'fromme-flip-synced')
    return null
  }
  if (!syncedFromMe && existing.direction === 'out') {
    // Participant-view (fromMe=false) utk pesan OUT lokal → konsisten: TIDAK flip,
    // TIDAK duplikat. Bila row lokal masih [No content] (content kosong — bug lama)
    // dan sync membawa teks nyata → backfill isi row (row lokal menang; konten
    // sync melengkapi) — perbaiki data lama pelanggan yang sudah kejadian.
    try {
      if (!existing.content && bodyText) {
        const { encryptText } = require('../services/textCrypto')
        await prisma.message.update({ where: { id: existing.id }, data: { content: encryptText(bodyText) } })
        log(tid, inboxSlot, `[v4.6.10][ghost-guard] backfill konten kosong dari sync peserta: dbMessage=${existing.id}`)
      }
    } catch (e) {
      logErr(tid, inboxSlot, '[v4.6.10] backfill konten error (non-fatal):', e.message)
    }
    logGhostSkip(tid, inboxSlot, waId, waMessageId, 'participant-view-no-flip')
    return null
  }
  // Sisa: fromMe=false + existing IN → plain duplicate (double-notify/ACK) → skip.
  logGhostSkip(tid, inboxSlot, waId, waMessageId, historySync ? 'dup-in-sync' : 'dup-in')
  return null
}

// ═══ v3.9.14 — Quote Reply (WhatsApp contextInfo) ═══
// Ekstrak contextInfo dari pesan masuk secara generik (key pertama yang membawa
// contextInfo — extendedTextMessage = kasus 99%). Return kolom quoted utk persist
// ATAU null bila bukan quote-reply.
const QUOTED_TYPE_BY_KEY = {
  conversation: 'text',
  extendedTextMessage: 'text',
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  stickerMessage: 'sticker',
  documentMessage: 'document',
}

/**
 * extractQuote(msg) → null | { quotedWaMessageId, quotedParticipantJid, quotedType, snippetPlain }
 * - snippetPlain: plaintext ≤200 char (BELUM dienkripsi — pemanggil encryptText)
 * - participant TIDAK di-resolve (@lid disimpan mentah — v3.5 LID mapping jalurnya sendiri)
 */
function extractQuote(msg) {
  try {
    const m = msg?.message
    if (!m) return null
    // key pesan pembawa contextInfo (extendedTextMessage 99%, fallback: key lain)
    const carrierKey = Object.keys(m).find((k) => m[k] && typeof m[k] === 'object' && m[k].contextInfo)
    if (!carrierKey) return null
    const ctx = m[carrierKey].contextInfo
    const stanzaId = ctx.stanzaId || null
    if (!stanzaId) return null // bukan quote-reply (mis. reply-link UI-only tanpa stanzaId)
    const quotedProto = ctx.quotedMessage || null
    if (!quotedProto) return null
    const quotedKey = Object.keys(quotedProto).find((k) => QUOTED_TYPE_BY_KEY[k])
    if (!quotedKey) return null // proto eksotis (poll/template) → P1 skip, chip fallback saja

    // Snippet plaintext: conversation / extendedTextMessage.text / media caption
    // (proto conversation = string langsung; extendedText di .text — WAJIB beda!)
    const q = quotedProto[quotedKey]
    let snippetPlain = null
    if (quotedKey === 'conversation') {
      snippetPlain = typeof q === 'string' ? q : String(q?.conversation || '')
    } else if (quotedKey === 'extendedTextMessage') {
      snippetPlain = String(q?.text || '')
    } else if (q?.caption) {
      snippetPlain = String(q.caption)
    } else if (quotedKey === 'documentMessage' && q?.fileName) {
      snippetPlain = String(q.fileName)
    }
    const type = QUOTED_TYPE_BY_KEY[quotedKey]
    snippetPlain = (snippetPlain || `[${type.charAt(0).toUpperCase() + type.slice(1)}]`).slice(0, 200)

    return {
      quotedWaMessageId: String(stanzaId),
      quotedParticipantJid: ctx.participant ? String(ctx.participant) : null,
      quotedType: type,
      snippetPlain,
    }
  } catch {
    return null // quote parsing GAK PERNAH bikin pesan masuk gagal persist
  }
}

/** Kolom quoted utk prisma.message.create (null → undefined biar Prisma default) */
function quotedColumnsFromExtract(extracted) {
  if (!extracted) return {}
  const { encryptText } = require('../services/textCrypto')
  return {
    quotedWaMessageId: extracted.quotedWaMessageId,
    quotedParticipantJid: extracted.quotedParticipantJid,
    quotedSnippet: encryptText(extracted.snippetPlain),
    quotedType: extracted.quotedType,
  }
}

/**
 * broadcast payload pesan: content plaintext + quoted shape v3.9.14 (plaintext
 * snippet dekrip on-the-fly + dbMessageId resolve same-chat via waMessageId).
 * Fire-and-forget resolve — gagal lookup → dbMessageId null (chip snippet-only).
 * Kolom quoted mentah (incl. quotedSnippet ciphertext) di-strip — cuma shape `quoted`.
 */
async function buildBroadcastPayload(dbMsg) {
  const { decryptTextSafe } = require('../services/textCrypto')
  const payload = { ...dbMsg, content: decryptTextSafe(dbMsg.content) }
  delete payload.quotedWaMessageId
  delete payload.quotedParticipantJid
  delete payload.quotedSnippet
  delete payload.quotedType
  // v4.6.41 — payload media (mediaKey) JANGAN pernah ke FE lewat socket.
  delete payload.mediaPayload
  payload.quoted = await buildQuotedShape(dbMsg)
  return payload
}

async function buildQuotedShape(dbMsg) {
  if (!dbMsg || !dbMsg.quotedWaMessageId) return null
  try {
    const { decryptTextSafe } = require('../services/textCrypto')
    let dbMessageId = null
    try {
      const orig = await prisma.message.findFirst({
        where: { chatId: dbMsg.chatId, waMessageId: dbMsg.quotedWaMessageId },
        select: { id: true, purged: true },
      })
      if (orig && !orig.purged) dbMessageId = orig.id
    } catch {}
    return {
      waMessageId: dbMsg.quotedWaMessageId,
      participantJid: dbMsg.quotedParticipantJid || null,
      snippet: dbMsg.quotedSnippet ? decryptTextSafe(dbMsg.quotedSnippet) : null,
      type: dbMsg.quotedType || 'text',
      dbMessageId,
    }
  } catch {
    return null
  }
}

// ─── v3.5 — LID ↔ Phone routing helpers ─────────────────────────────
// Port dari hub non-SaaS (baileys.js v0.15.x: resolveLidToPhone L176-218,
// inline resolve L833-857), adaptasi skema v3 (Chat Int id + tenantId).

/**
 * Resolve LID → phone JID via onWhatsApp → USyncQuery (pola hub).
 * Return phone JID ("62xxx@s.whatsapp.net") atau null.
 */
async function resolveLidToPhone(sock, lidJid) {
  if (!sock || !lidJid || !String(lidJid).endsWith('@lid')) return null
  const lidUser = String(lidJid).split('@')[0]

  // Approach 1: onWhatsApp (internally USyncQuery)
  try {
    const results = await sock.onWhatsApp(lidUser)
    if (Array.isArray(results)) {
      for (const r of results) {
        if (r?.jid && r.jid.endsWith('@s.whatsapp.net')) {
          log('resolveLidToPhone onWhatsApp:', lidJid, '→', r.jid)
          return r.jid
        }
      }
    }
  } catch (e) {
    logErr('onWhatsApp resolve failed:', e.message)
  }

  // Approach 2: direct USyncQuery dgn withId(lidJid)
  try {
    const query = new USyncQuery().withContactProtocol().withUser(new USyncUser().withId(lidJid))
    const result = await sock.executeUSyncQuery(query)
    if (result?.list?.length) {
      for (const entry of result.list) {
        if (entry?.id && entry.id.endsWith('@s.whatsapp.net')) {
          log('resolveLidToPhone USync:', lidJid, '→', entry.id)
          return entry.id
        }
      }
    }
  } catch (e) {
    logErr('USync resolve failed:', e.message)
  }

  return null
}

/**
 * v3.5 — Merge guard dua arah (§2/§4): setelah chat LID belajar phone-nya,
 * cek apakah sudah ada chat LAIN dengan waJid = phone JID itu (scope tenant + SLOT —
 * v3.9.2 K1-A: merge HANYA antar chat dalam slot yang sama, JANGAN lintas slot).
 * Kalau ada → merge ringan: pindahkan pesan chat LID → chat phone, pindahkan
 * Contact LID (delete, data diambil chat phone), pasang lidJid di chat phone,
 * hapus chat LID. Return chat phone. Gagal merge → return chat LID apa adanya
 * (routing tidak boleh gagal karena merge — non-fatal).
 */
async function mergeLidIntoPhoneChat(tid, slot, lidChat, phoneJid) {
  const s = Number(slot) || 0
  const phone = String(phoneJid).split('@')[0]
  try {
    const phoneChat = await prisma.chat.findUnique({
      where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: s, waJid: phoneJid } },
    })
    if (!phoneChat || phoneChat.id === lidChat.id) return lidChat

    const r = await prisma.$transaction(async (tx) => {
      // pesan → canonical phone chat
      const mv = await tx.message.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } })
      // Contact row yang menempel ke chat LID:
      // - phone chat SUDAH punya contact → hapus dobel (phone chat punya row-nya sendiri)
      // - phone chat BELUM punya → RELOCATE ke phone chat (v3.5.1 review Alita —
      //   jangan buang identitas kontak; kasus Kolonel: contact hanya ada di LID side)
      const phoneContact = await tx.contact.findFirst({ where: { chatId: phoneChat.id } })
      if (phoneContact) {
        await tx.contact.deleteMany({ where: { chatId: lidChat.id } })
      } else {
        await tx.contact.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } })
      }
      // pasang mapping dua arah di canonical chat
      await tx.chat.update({
        where: { id: phoneChat.id },
        data: {
          lidJid: lidChat.waJid.split(':')[0],
          phoneJid: phoneChat.phoneJid || phoneJid,
          contactPhone: phone,
          contactName: phoneChat.contactName || lidChat.contactName || null,
          lastMessageAt: lidChat.lastMessageAt && (!phoneChat.lastMessageAt || lidChat.lastMessageAt > phoneChat.lastMessageAt)
            ? lidChat.lastMessageAt : phoneChat.lastMessageAt,
        },
      })
      // tags/events/notes/csat/scheduled yang masih nempel chat LID
      await tx.chatTag.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } }).catch(() => {})
      await tx.chatEvent.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } }).catch(() => {})
      await tx.chatNote.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } }).catch(() => {})
      await tx.csatSurvey.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } }).catch(() => {})
      await tx.scheduledMessage.updateMany({ where: { chatId: lidChat.id }, data: { chatId: phoneChat.id } }).catch(() => {})
      // hapus chat LID
      await tx.chat.delete({ where: { id: lidChat.id } })
      return mv
    })
    log(tid, s, `mergeLidIntoPhoneChat: chat LID ${lidChat.waJid} (#${lidChat.id}) → chat phone #${phoneChat.id} (slot ${s}, ${r.count} pesan dipindah)`)
    broadcast.emitToTenant(tid, 'chat_update', { chatId: phoneChat.id, contactPhone: phone, phoneJid })
    return await prisma.chat.findUnique({ where: { id: phoneChat.id } })
  } catch (e) {
    logErr(tid, s, 'mergeLidIntoPhoneChat error (non-fatal):', e.message)
    return lidChat
  }
}

/**
 * v3.5 — Inline LID resolve (port hub L833-857, tenant-scoped + SLOT-scoped v3.9.2):
 * pesan 1:1 dari LID yang phoneJid-nya masih null → fire-and-forget resolve
 * (tidak memblokir persist pesan). Dapat phone → update chat LID (SLOT INI SAJA —
 * K1-A: JANGAN menyentuh chat slot lain) + merge guard dalam-slot;
 * gagal → kirim requestPhoneNumber SEKALI per LID (Set per socket, reset saat reconnect).
 */
function maybeResolveLidChat(tid, chat, sock, slot = 0) {
  const s = Number(slot) || 0
  try {
    if (!chat.waJid.endsWith('@lid') || chat.phoneJid) return
    const st = pool.get(slotKey(tid, s))
    if (!sock || !st) return
    resolveLidToPhone(sock, chat.waJid)
      .then(async (phoneJid) => {
        if (!phoneJid) {
          // USync gagal → requestPhoneNumber ONCE per LID (jangan spam tiap pesan)
          const set = st.requestPhoneSentSet || (st.requestPhoneSentSet = new Set())
          if (!set.has(chat.waJid)) {
            set.add(chat.waJid)
            try {
              await sock.sendMessage(chat.waJid, { requestPhoneNumber: true })
              log(tid, s, `requestPhoneNumber terkirim ke ${chat.waJid} (inline fallback)`)
            } catch (e) {
              logErr(tid, s, `inline requestPhoneNumber error ${chat.waJid}:`, e.message)
            }
          }
          return
        }
        const phone = phoneJid.split('@')[0]
        // v3.9.2 K1-A — scoped per slot: update chat LID di slot INI saja.
        await prisma.chat.updateMany({
          where: { tenantId: tid, numberSlot: s, waJid: chat.waJid },
          data: { contactPhone: phone, phoneJid },
        })
        // Merge guard: bila chat phone dgn JID sama sudah ada (SLOT SAMA) → gabungkan
        const fresh = await prisma.chat.findUnique({ where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: s, waJid: chat.waJid } } })
        if (fresh) await mergeLidIntoPhoneChat(tid, s, fresh, phoneJid)
      })
      .catch((e) => logErr(tid, s, 'Inline LID resolve error:', e.message))
  } catch (e) {
    logErr(tid, s, 'maybeResolveLidChat error (non-fatal):', e.message)
  }
}

/**
 * Process one incoming WA message for a specific tenant (+SLOT, v3.9).
 * v3.9.2 K1-A — Chat find-or-create by [tenantId, numberSlot, waJid]: kontak sama
 * via nomor beda = chat TERPISAH beneran per slot (owner locked 20:27). Semua
 * routing LID↔phone di-scope per slot — merge inline hanya antar chat DALAM slot
 * yang sama, JANGAN pernah menyentuh chat slot lain (unread/queue state).
 * Mode assigned/mix → born-assigned ke agent slot (pola PIC grup).
 * Return { chat, message } | null.
 */
async function processIncomingMessage(tenantId, msg, meta = {}) {
  const tid = Number(tenantId)
  const rawJid = msg?.key?.remoteJid
  if (!Number.isFinite(tid) || tid <= 0 || !rawJid) return null
  if (rawJid === 'status@broadcast') return null
  if (rawJid.endsWith('@newsletter')) return null // v4.0.0c — Channel bukan chat customer (defense-in-depth)
  const inboxSlot = Number(meta?.slot) || 0

  // ═══ v4.6.10 — GHOST GATE (ingest filter) ═══
  // Protocol events / body kosong non-media / echo-self-send / dup by waMessageId /
  // flip dariMe → TIDAK pernah jadi row chat (aturan detail: shouldPersistIncoming-
  // Message). Gate SEBELUM chat find-or-create — ghost TIDAK boleh bikin chat baru /
  // naikkan unread. Gagal internal guard → fail-open di dalam ( pesan pelanggan nyata
  // tidak pernah hilang karena guard ).
  if (!(await shouldPersistIncomingMessage(tid, msg, inboxSlot, { historySync: !!meta?.historySync }))) {
    return null
  }

  // v3.9.2 — true bila chat dibuat BARU oleh pesan ini (unread=1 sudah dihitung
  // di create — update final tidak increment lagi, cegah double-increment).
  let firstMessageCounted = false

  // v3.5 §1 — resolveEffectiveJid: match chat existing dua arah sebelum create.
  // 1:1 saja (@lid / @s.whatsapp.net); grup (@g.us) dan status lewat jalur lama.
  // v3.9.2 K1-A — SEMUA lookup di-scope per SLOT (numberSlot = inboxSlot):
  // pesan masuk slot N tidak pernah menyentuh chat milik slot lain.
  const altJid = msg?.key?.remoteJidAlt || null
  let routeMode = 'exact' // exact | lid-to-phone | phone-to-lid
  let routedChat = null

  if (rawJid.endsWith('@lid') || rawJid.endsWith('@s.whatsapp.net')) {
    // (1) status quo: chat by [tenantId, numberSlot, waJid: rawJid]
    routedChat = await prisma.chat.findUnique({
      where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: inboxSlot, waJid: rawJid } },
    })
    // v3.5.1 — PESAN LID yang membawa altJid phone (remoteJidAlt): chat PHONE
    // menang atas exact LID chat. Kasus 02:27 (Kanaka): chat LID lama exist dari
    // test sebelumnya → exact match menang → balasan nyasar + greeting. Kalau
    // chat phone utk nomor yang sama ada → itu canonical; kalau chat LID lama
    // JUGA ada (beda row) → merge inline LID → phone, route ke phone.
    // v3.9.2 K1-A: scoped ke inboxSlot — merge hanya antar chat dalam slot sama.
    if (rawJid.endsWith('@lid')) {
      const altPhonePref = altJid && String(altJid).endsWith('@s.whatsapp.net') ? altJid : null
      if (altPhonePref) {
        const altPhoneChat = await prisma.chat.findUnique({
          where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: inboxSlot, waJid: altPhonePref } },
        })
        if (altPhoneChat && (!routedChat || routedChat.id !== altPhoneChat.id)) {
          if (routedChat) {
            const merged = await mergeLidIntoPhoneChat(tid, inboxSlot, routedChat, altPhonePref)
            routedChat = merged && merged.waJid === altPhonePref ? merged : altPhoneChat
            log(tid, inboxSlot, `routing v3.5.1: pesan LID ${rawJid} diarahkan ke chat phone #${routedChat.id}${merged && merged.waJid === altPhonePref ? ' (chat LID lama di-merge, slot sama)' : ''}`)
          } else {
            routedChat = altPhoneChat
          }
          routeMode = 'lid-to-phone'
        }
      }
    }
    if (!routedChat && rawJid.endsWith('@lid')) {
      // (2) LID baru → chat phone-JID milik nomor yang sama (SLOT INI SAJA)
      const altPhone = altJid && altJid.endsWith('@s.whatsapp.net') ? altJid : null
      if (altPhone) {
        const byAlt = await prisma.chat.findUnique({
          where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: inboxSlot, waJid: altPhone } },
        })
        if (byAlt) {
          routedChat = byAlt
          routeMode = 'lid-to-phone'
        }
      }
      if (!routedChat) {
        const byLidField = await prisma.chat.findFirst({
          where: { tenantId: tid, numberSlot: inboxSlot, lidJid: rawJid },
          orderBy: { id: 'asc' },
        })
        if (byLidField) {
          routedChat = byLidField
          routeMode = 'lid-to-phone'
        }
      }
      if (!routedChat) {
        // (2b) LID baru tanpa lidJid tercatat → chat phone via phoneJid (mapping
        // kolom, chat LID lama yang sudah resolved ke nomor itu — slot ini).
        const altPhone2 = altJid && altJid.endsWith('@s.whatsapp.net') ? altJid : null
        if (altPhone2) {
          const byPhoneField = await prisma.chat.findFirst({
            where: { tenantId: tid, numberSlot: inboxSlot, phoneJid: altPhone2, waJid: { not: rawJid } },
            orderBy: { id: 'asc' },
          })
          if (byPhoneField) {
            routedChat = byPhoneField
            routeMode = 'lid-to-phone'
          }
        }
      }
    } else if (!routedChat && rawJid.endsWith('@s.whatsapp.net')) {
      // (3) phone JID → chat LID yang mapping-nya sudah tersimpan (SLOT INI):
      //     altJid LID (v3.5.1) → kolom lidJid ATAU kolom phoneJid (chat LID yang
      //     sudah belajar nomor ini).
      const altLid = altJid && String(altJid).endsWith('@lid') ? String(altJid).split(':')[0] + '@lid' : null
      if (altLid) {
        const byAltLid = await prisma.chat.findUnique({
          where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: inboxSlot, waJid: altLid } },
        })
        if (byAltLid) {
          routedChat = byAltLid
          routeMode = 'phone-to-lid'
        }
      }
      if (!routedChat) {
      const byLidField = await prisma.chat.findFirst({
        where: { tenantId: tid, numberSlot: inboxSlot, lidJid: rawJid },
        orderBy: { id: 'asc' },
      })
      if (byLidField) {
        routedChat = byLidField
        routeMode = 'phone-to-lid'
      } else {
        const byPhoneField = await prisma.chat.findFirst({
          where: { tenantId: tid, numberSlot: inboxSlot, phoneJid: rawJid, waJid: { endsWith: '@lid' } },
          orderBy: { id: 'asc' },
        })
        if (byPhoneField) {
          routedChat = byPhoneField
          routeMode = 'phone-to-lid'
        }
      }
      }
    }
  }

  const chatId = rawJid
  const isLid = chatId.endsWith('@lid')
  const phone = chatId.split('@')[0]

  // (5) Tidak ada match → create chat baru (status quo) TAPI bawa info mapping:
  //   - chat LID + altJid phone → phoneJid = altJid
  //   - chat phone + altJid LID → lidJid = altJid (1:1; participantAlt grup TIDAK berlaku di sini)
  const mappingPhoneJid = isLid ? altJid || null : chatId
  const mappingLidJid = !isLid && altJid && String(altJid).endsWith('@lid') ? String(altJid).split(':')[0] + '@lid' : null

  const effectiveChat = routedChat

  const { encryptText, decryptTextSafe } = require('../services/textCrypto')

  const text = extractText(msg)
  const mediaType = detectMediaType(msg)
  // audit Gemini r1 v4.7: media metadata/download ikut konten ter-unwrapped
  // (viewOnce/ephemeral wrapper → msg.message top-level gak punya imageMessage)
  const deepMsg = unwrapNestedMessage(msg.message)
  const workMsg = deepMsg && deepMsg !== msg.message ? { ...msg, message: deepMsg } : msg
  let mediaPath = null
  let mediaMime = null
  let mediaSize = null
  let mediaMissing = false
  // v4.6.41 — beda dari mediaMissing: media masuk tapi download gagal → simpan
  // payload minimal (url/mediaKey/directPath) supaya bisa di-download ulang
  // belakangan tanpa minta pengirim kirim ulang.
  let mediaDownloadFailed = false
  let mediaPayload = null
  let effectiveText = text
  if (mediaType) {
    // v4.6.23 — video note (ptv) tidak bisa ditemukan lewat template
    // `${mediaType}Message` karena key-nya `ptvMessage`, bukan `videoMessage`.
    // Tanpa alias ini mime jatuh ke octet-stream, ekstensi jadi .bin, dan
    // caption video note hilang.
    const deepForMedia = unwrapNestedMessage(msg.message) || {}
    const mediaMsg = (mediaType === 'video' && (deepForMedia.ptvMessage || msg.message.ptvMessage))
      || deepForMedia[`${mediaType}Message`]
      || msg.message[`${mediaType}Message`]
    mediaMime = mediaMsg?.mimetype || MIME_DEFAULT
    if (mediaMsg?.caption) effectiveText = mediaMsg.caption
    else if (mediaType === 'document' && mediaMsg?.fileName) effectiveText = mediaMsg.fileName
    // Media nyata: download + encrypt + save (paritas dgn v2 pool)
    // v3.9.2 — socket slot penerima (bukan selalu slot-0)
    const sock = getSocketForTenant(tid, inboxSlot)
    if (sock) {
      try {
        // v4.6.40 — retry ringan (3×) + log jelas bila tetap gagal (dulu gagal
        // sekali → mediaPath NULL selamanya → download 404).
        const dl = await downloadMediaWithRetry(workMsg, mediaMime, P({ level: 'silent' }))
        mediaPath = await saveMedia(dl.buffer, getExtFromMime(mediaMime))
        mediaSize = dl.buffer.length
        if (dl.attempt > 1) log(tid, inboxSlot, `[v4.6.40] media download berhasil setelah ${dl.attempt} percobaan (chat=${chatId})`)
      } catch (e) {
        logErr(tid, inboxSlot, 'Media download error (retry habis):', e.message)
        // v4.6.41 — tandai BEDA dari mediaMissing (import): ini media yang
        // MASUK normal tapi gagal diunduh. Simpan payload minimal supaya bisa
        // di-retry tanpa minta pengirim kirim ulang.
        mediaDownloadFailed = true
        mediaPayload = buildMediaPayload(mediaMsg, mediaType, mediaMime)
        if (!effectiveText) effectiveText = '[Media download failed]'
      }
    } else {
      logErr(tid, inboxSlot, 'Media masuk tapi socket tidak tersedia — media dilewati')
      mediaDownloadFailed = true
      mediaPayload = buildMediaPayload(mediaMsg, mediaType, mediaMime)
    }
    // v4.6.40 — mediaType ada tapi file tidak tersimpan → tandai mediaMissing
    // supaya FE menampilkan placeholder (bukan link download yang 404).
    // v4.6.41 — media yang GAGAL DIUNDUH ditandai terpisah (mediaDownloadFailed),
    // BUKAN mediaMissing: label FE beda dan bisa ditawarkan "Coba download ulang".
    if (!mediaPath) {
      if (mediaDownloadFailed) mediaMissing = false
      else mediaMissing = true
    }
    if (!effectiveText) effectiveText = '[Media]'
  }

  const senderName = msg.key.fromMe ? 'me' : (msg.pushName || 'Unknown')
  const dbTimestamp = msg.messageTimestamp ? new Date(msg.messageTimestamp * 1000) : new Date()

  // v3.9.14 — quote-reply masuk: ekstrak contextInfo SEKALI di sini (dipakai jalur
  // 1:1 maupun grup via ctx.quoteCols).
  const quoteCols = quotedColumnsFromExtract(extractQuote(msg))

  // ── Grup: jalur terpisah (@g.us) — persist pesan grup via services/groups ──
  if (chatId.endsWith('@g.us')) {
    try {
      const groupsSvc = require('../services/groups')
      await groupsSvc.handleIncomingGroupMessage(tid, msg, { waJid: chatId, text: effectiveText || null, mediaType, mediaPath, mediaMime, mediaSize, mediaMissing, mediaDownloadFailed, mediaPayload, dbTimestamp, senderName, numberSlot: inboxSlot, quoteCols })
    } catch (e) {
      console.error('[WA] Group message handler error (non-fatal):', e.message)
    }
    return null
  }

  // (7) chat hasil routing dipakai utk SEMUA downstream; kalau tidak ada match
  //     → find-or-create seperti biasa (dengan mapping bila ada).
  //     v3.9.2 K1-A — find-or-create by [tenantId, numberSlot, waJid]: kontak
  //     sama via nomor beda = 2 baris Chat berbeda (masing-masing slot tetap;
  //     TIDAK toggle numberSlot mengikuti pesan terakhir — owner 20:27 A.3).
  let chat
  if (effectiveChat) {
    chat = effectiveChat
    // (6) Pasang mapping dua arah saat match (fire-and-forget tidak — harus konsisten
    //     sebelum downstream yang membaca mapping; tapi ringan: 1 update kondisional)
    try {
      if (routeMode === 'lid-to-phone') {
        // chat phone belajar LID-nya; phoneJid chat phone biarkan tetap
        await prisma.chat.update({ where: { id: chat.id }, data: { lidJid: chatId } })
        chat = { ...chat, lidJid: chatId }
      } else if (routeMode === 'phone-to-lid') {
        // chat LID belajar phone-nya (bila masih null)
        if (!chat.phoneJid) {
          await prisma.chat.update({ where: { id: chat.id }, data: { phoneJid: chatId, contactPhone: phone } })
          chat = { ...chat, phoneJid: chatId, contactPhone: phone }
        }
      }
    } catch (e) {
      logErr(tid, 'pasang mapping dua arah error (non-fatal):', e.message)
    }
  } else {
    chat = await prisma.chat.findUnique({
      where: { tenantId_numberSlot_waJid: { tenantId: tid, numberSlot: inboxSlot, waJid: chatId } },
    })
    if (!chat) {
      chat = await prisma.chat.create({
        data: {
          tenantId: tid,
          waJid: chatId,
          contactPhone: phone,
          contactName: msg.key.fromMe ? null : (msg.pushName || null), // v3.9.10 — pushName di pesan keluar = NAMA OWNER sendiri; jangan dipakai sbg nama kontak (kasus Nurhayati)
          phoneJid: mappingPhoneJid,
          lidJid: mappingLidJid,
          numberSlot: inboxSlot, // v3.9.2 K1-A — slot asal pesan masuk (reply via nomor yang sama; chat per-slot)
          unreadCount: msg.key.fromMe ? 0 : 1,
          status: 'open',
          queuedAt: dbTimestamp,
          firstIncomingAt: msg.key.fromMe ? null : dbTimestamp,
        },
      })
      firstMessageCounted = true
      if (mappingLidJid || (isLid && mappingPhoneJid)) {
        log(tid, inboxSlot, `chat baru ${chatId} dibuat dgn mapping (phoneJid=${mappingPhoneJid}, lidJid=${mappingLidJid}, slot=${inboxSlot})`)
      }
    }
  }

  // ═══ v3.9 — numberSlot + born-assigned routing (owner 18:24 #1/#2) ═══
  // Pesan masuk (bukan fromMe): routing mode:
  //   pool → antrean existing TANPA perubahan (multi-nomor transparan utk CS)
  //   assigned → born-assigned ke agent slot (gak masuk antrean umum) + notif
  //   mix → per-slot (slot dgn assignedAgentId = assigned, sisanya pool)
  // v3.9.2 K1-A ATURAN TUNGGU: kontak sama via nomor beda = chat terpisah per
  // slot; numberSlot chat TIDAK pernah ditoggle mengikuti pesan terakhir (chat
  // sudah unik per slot — pesan masuk slot N gak nyentuh chat slot lain).
  // Reply tetap ikut numberSlot chat (tidak pernah fallback — owner 18:24 #3).
  if (!msg.key.fromMe) {
    // v3.9.10b (audit LOW-1) — backfill SEBELUM routing born-assigned: push
    // pertama ke agent sudah pakai nama kontak (pushName pelanggan), bukan
    // fallback nomor/JID. Kondisional contactName:null — anti timpa rename CS.
    if (msg.pushName && !chat.contactName) {
      try {
        const bf = await prisma.chat.updateMany({ where: { id: chat.id, contactName: null }, data: { contactName: String(msg.pushName) } })
        if (bf.count) chat = { ...chat, contactName: String(msg.pushName) }
      } catch (e) {
        logErr(tid, inboxSlot, 'backfill contactName error (non-fatal):', e.message)
      }
    }
    try {
      const route = await resolveRouteForSlot(tid, inboxSlot)
      // v3.9.2 K1-A: chat sudah di-scope ke inboxSlot (find-or-create by slot) —
      // numberSlot TIDAK pernah diubah lagi di sini (chat slot N tetap slot N).
      if (route === 'assigned' && chat.assignedToId == null) {
        const numRow = await prisma.tenantNumber.findUnique({
          where: { tenantId_slot: { tenantId: tid, slot: inboxSlot } },
          select: { assignedAgentId: true, reassignOffline: true, label: true },
        })
        let targetAgentId = numRow?.assignedAgentId || null
        // Opsi reassign-offline (default OFF): agent assigned offline → pindah ke
        // CS/admin tenant lain yang online. OFF → personal queue (gak di-reassign).
        if (targetAgentId) {
          const agent = await prisma.user.findFirst({ where: { id: targetAgentId, tenantId: tid }, select: { id: true, status: true } })
          if (!agent || agent.status !== 'active') targetAgentId = null // agent hilang/nonaktif → jangan assign ke hantu
          else if (numRow?.reassignOffline) {
            const presence = require('../socket/presence')
            if (!presence.isOnline(tid, targetAgentId)) {
              const fallback = await prisma.user.findFirst({
                where: { tenantId: tid, role: { in: ['cs', 'admin'] }, status: 'active', id: { not: targetAgentId } },
                orderBy: { id: 'asc' },
                select: { id: true },
              })
              const fallbackId = fallback?.id || null
              log(tid, inboxSlot, `[v3.9] agent assigned offline + reassignOffline=ON → pindah ke ${fallbackId || 'tidak ada kandidat (tetap personal queue)'}`)
              targetAgentId = fallbackId // null → tetap personal queue
            }
          }
        }
        if (targetAgentId && targetAgentId !== chat.assignedToId) {
          const nowTs = dbTimestamp
          await prisma.chat.update({
            where: { id: chat.id },
            data: {
              assignedToId: targetAgentId,
              status: 'open',
              queuedAt: null, // born-assigned = BUKAN antrean umum
              firstAssignedAt: chat.firstAssignedAt || nowTs,
              lastAssignedAt: nowTs,
            },
          })
          await prisma.chatEvent.create({
            data: { tenantId: tid, chatId: chat.id, userId: null, type: 'assigned', createdAt: nowTs },
          })
          chat = { ...chat, assignedToId: targetAgentId, queuedAt: null, status: 'open' }
          broadcast.emitToTenant(tid, 'chat_update', { chatId: chat.id, assignedTo: targetAgentId, queuedAt: null, numberSlot: inboxSlot, bornAssigned: true })
          queue.emitQueueUpdate(tid)
          log(tid, inboxSlot, `[v3.9] born-assigned chat=${chat.id} → agent=${targetAgentId} (slot ${inboxSlot}, gak lewat antrean umum)`)
          // Notif ke agent tsb (pola push PIC)
          try {
            push.sendToUser(targetAgentId, {
              kind: 'message',
              chatId: chat.id,
              title: chat.contactName || chat.contactPhone || chat.waJid,
              body: push.truncate(previewTextForPush(effectiveText, mediaType)),
              url: `/?chat=${chat.id}`,
            })
          } catch {}
        }
      }
    } catch (e) {
      logErr(tid, inboxSlot, '[v3.9] numberSlot/born-assigned routing error (non-fatal):', e.message)
    }
  }

  // v3.5 §2 — inline LID resolve (fire-and-forget; tidak memblokir persist)
  if (!msg.key.fromMe) {
    maybeResolveLidChat(tid, chat, getSocketForTenant(tid, inboxSlot), inboxSlot)
  }

  if (!msg.key.fromMe) {
    // First incoming
    if (!chat.firstIncomingAt) {
      await prisma.chat.update({ where: { id: chat.id }, data: { firstIncomingAt: dbTimestamp } })
      await prisma.chatEvent.create({
        data: { tenantId: tid, chatId: chat.id, userId: null, type: 'first_incoming', createdAt: dbTimestamp },
      })
    }

    // CSAT silent-consume: jawaban rating murni → chat tetap resolved
    let consumedAsRating = false
    if (chat.status === 'resolved' && effectiveText) {
      try {
        const csatSvc = require('../services/csat')
        consumedAsRating = await csatSvc.consumePendingRating(chat.id, effectiveText)
        if (consumedAsRating) log(tid, `[CSAT] rating consumed — chat tetap resolved: chat=${chat.id}`)
      } catch (e) {
        console.error('[WA] csat consume error (non-fatal):', e.message)
      }
    }

    // Auto-reopen
    if (chat.status === 'resolved' && !consumedAsRating) {
      const newReopenedCount = (chat.reopenedCount || 0) + 1
      await prisma.chat.update({
        where: { id: chat.id },
        data: { status: 'open', resolvedAt: null, reopenedCount: newReopenedCount, assignedToId: null, queuedAt: dbTimestamp },
      })
      await prisma.chatEvent.create({
        data: { tenantId: tid, chatId: chat.id, userId: null, type: 'reopened_unassigned', createdAt: dbTimestamp },
      })
      broadcast.emitToTenant(tid, 'chat_update', { chatId: chat.id, status: 'open', resolvedAt: null, assignedTo: null, queuedAt: dbTimestamp })
      log(tid, `Auto-reopened resolved chat (unbind → queue): chat=${chat.id}`)
    }

    // Auto-queue fallback (chat lama tanpa queuedAt)
    if (chat.status === 'open' && chat.assignedToId === null && !chat.queuedAt) {
      await prisma.chat.update({ where: { id: chat.id }, data: { queuedAt: dbTimestamp } })
    }

    // Menu Gateway: chat awaiting → jawaban menentukan pilihan
    if (chat.menuState === 'awaiting') {
      try {
        const menuGateway = require('../services/menuGateway')
        const handled = await menuGateway.handleChoiceWithText(chat.id, effectiveText || '', effectiveText || '')
        if (handled) {
          log(tid, `[MenuGateway] pilihan diproses utk chat=${chat.id}`)
          return { chat, message: null }
        }
      } catch (e) {
        console.error('[WA] menuGateway.handleChoice error (non-fatal):', e.message)
      }
    }
  }

  // Save message (content terenkripsi at-rest)
  // v3.9.14 — quote-reply masuk: persist 4 kolom quoted (+ snippet terenkripsi)
  // v4.6.10 — FINAL RACE-GUARD: antara kirim agent (route persist OUT) dan echo
  // upload masuk (upsert → jalur ini), row dgn waMessageId sama bisa dibuat siapa
  // duluan. Dedupe sini menutup race itu — max 1 row per (chat, waMessageId).
  if (msg.key?.id) {
    const dupe = await prisma.message.findFirst({
      where: { tenantId: tid, chatId: chat.id, waMessageId: msg.key.id },
      select: { id: true },
    })
    if (dupe) {
      log(tid, inboxSlot, `[v4.6.10][ghost-guard] final race-guard: waMessageId sudah ada (dbMessage=${dupe.id}) — skip persist kedua`)
      return { chat, message: null }
    }
  }
  const dbMsg = await prisma.message.create({
    data: {
      tenantId: tid,
      chatId: chat.id,
      direction: msg.key.fromMe ? 'out' : 'in',
      content: encryptText(effectiveText),
      mediaPath,
      mediaType,
      mediaMime,
      mediaSize,
      mediaMissing,
      mediaDownloadFailed,
      // v4.6.41 — payload dikosongkan setelah sukses; kalau gagal, simpan
      // terenkripsi at-rest (berisi mediaKey — kunci dekripsi media WA).
      mediaPayload: mediaPayload ? encryptText(mediaPayload) : null,
      senderName,
      waMessageId: msg.key.id,
      timestamp: dbTimestamp,
      status: msg.key.fromMe ? 'sent' : 'delivered',
      ...quoteCols,
    },
  })

  // v4.6.4-log (spec docs/spec-log-coverage-upgrade.md §B1) — breadcrumbs: 1 titik
  // pusat pesan WA masuk (setelah persist, sebelum downstream). Privacy by design:
  // isi pesan TIDAK dilog sama sekali — hanya chat id + tenant + JID (digit run ≥8
  // ter-redaksi saat ingest via redactText) + fromMe. Best-effort, flood guard
  // logInfo (±300/menit) tetap jalan di service.
  try {
    systemLog.logInfo(`MSG-IN chat=${chat.id} tenant=${tid}`, {
      module: 'chat',
      tenantId: tid,
      meta: { chatId: chat.id, waJid: chatId, fromMe: !!msg.key.fromMe },
    })
  } catch { /* best-effort */ }

  // Sync contact (Contact.chatId Int + tenantId)
  // v3.5 §2 — sync contactPhone yang baru di-resolve (LID→phone) ke Contact row
  try {
    await syncContactFromChat(tid, chat.id)
    if (!msg.key.fromMe && isLid && chat.phoneJid) {
      const freshAfterResolve = await prisma.chat.findUnique({ where: { id: chat.id }, include: { contact: true } })
      if (freshAfterResolve?.contact && !freshAfterResolve.contact.phone && freshAfterResolve.phoneJid) {
        const normPhone = normalizePhoneForContact(String(freshAfterResolve.phoneJid).split('@')[0])
        if (normPhone) {
          await prisma.contact.update({ where: { id: freshAfterResolve.contact.id }, data: { phone: normPhone } })
          log(tid, `Contact.phone terisi dari LID resolve: contact #${freshAfterResolve.contact.id} → ${normPhone}`)
        }
      }
    }
  } catch (e) {
    console.error('[WA] syncContactFromChat error:', e)
  }

  // Update chat last message + unread (rating consumed tidak menaikkan unread)
  // v3.9.2 — fix double-increment chat BARU: pesan pertama sudah dihitung di create
  // (unread=1). ATOMIC increment hanya bila chat existing / pesan lanjutan.
  const preview = effectiveText || (mediaType ? `[${mediaType.charAt(0).toUpperCase() + mediaType.slice(1)}]` : '[Media]')
  const chatUpdateFinal = {
    lastMessageAt: dbMsg.timestamp,
    lastMessagePreview: encryptText(preview),
  }
  if (!msg.key.fromMe && !firstMessageCounted) chatUpdateFinal.unreadCount = { increment: 1 }
  await prisma.chat.update({
    where: { id: chat.id },
    data: chatUpdateFinal,
  })
  const newUnread = msg.key.fromMe
    ? (chat.unreadCount || 0)
    : (firstMessageCounted ? (chat.unreadCount || 0) : ((chat.unreadCount || 0) + 1))

  // Broadcast scoped ke room tenant (plaintext utk UI)
  // v3.9.14 — payload bawa quoted shape konsisten dgn REST (§6 spec)
  // v4.6.44 — FIX: buildBroadcastPayload ASYNC → WAJIB di-await. Tanpa await,
  // yang dikirim ke socket.io adalah Promise → terserialisasi jadi `{}` →
  // FE onNewMessage menerima message kosong (dulu jadi bubble "No content" di
  // kanan; setelah guard v4.6.42 jadi diabaikan total → pesan tidak muncul
  // sampai pindah chat / refetch). Chat list tetap benar karena pakai chat_update.
  const newMessagePayload = await buildBroadcastPayload(dbMsg)
  broadcast.emitToTenant(tid, 'new_message', { chatId: chat.id, message: newMessagePayload })
  broadcast.emitToTenant(tid, 'chat_update', {
    chatId: chat.id,
    lastMessage: preview,
    lastMessageAt: dbMsg.timestamp,
    unreadCount: newUnread,
  })

  // Push + queue update (fire-and-forget, pesan masuk saja)
  if (!msg.key.fromMe) {
    try {
      const chatTitle = chat.contactName || chat.contactPhone || chat.waJid
      const pushBody = push.truncate(preview)
      if (chat.assignedToId) {
        push.sendToUser(chat.assignedToId, {
          kind: 'message',
          chatId: chat.id,
          title: chatTitle,
          body: pushBody,
          url: `/?chat=${chat.id}`,
        })
      } else if (chat.status === 'open') {
        const queuePayload = {
          kind: 'message',
          chatId: chat.id,
          title: 'Chat baru di antrean',
          body: 'Ada chat baru menunggu di antrean',
          url: `/?chat=${chat.id}`,
        }
        push.sendToTenantActive(tid, queuePayload, 'cs')
        push.sendToTenantActive(tid, queuePayload, 'admin')
      }
    } catch (e) {
      log(tid, inboxSlot, 'push trigger error (non-fatal):', e.message)
    }
    queue.emitQueueUpdate(tid)

    // Auto greeting + CSAT reply hook (fire-and-forget)
    try {
      const freshChat = await prisma.chat.findUnique({ where: { id: chat.id }, include: { contact: true } })
      if (freshChat && freshChat.menuState == null && freshChat.assignedToId == null && freshChat.status === 'open') {
        const autoReply = require('../services/autoReply')
        autoReply.maybeAutoReply(freshChat, msg).catch((e) =>
          console.error('[WA] autoReply error (non-fatal):', e.message)
        )
        const csat = require('../services/csat')
        csat.maybeHandleCsatReply(freshChat, effectiveText).catch((e) =>
          console.error('[WA] csat reply error (non-fatal):', e.message)
        )
      }
    } catch (e) {
      console.error('[WA] autoReply hook error (non-fatal):', e.message)
    }
  }

  return { chat, message: dbMsg }
}

/** v3.9 — preview push aman (dipakai born-assigned sebelum preview penuh dihitung). */
// ═══ v4.6.40 — retry download media (lapor Kanaka: PDF Titania 81302 mediaPath NULL) ═══
// Dulu: downloadMediaMessage gagal sekali → mediaPath NULL selamanya (404 saat
// download). Sekarang: dicoba ulang maks MEDIA_RETRY_MAX kali dgn backoff ringan;
// kalau tetap gagal → catat log jelas (logErr) + mediaMissing=true agar FE
// menampilkan placeholder, bukan link mati.
const MEDIA_RETRY_MAX = 3
const MEDIA_RETRY_DELAY_MS = [1500, 4000]

// v4.6.41 — payload minimal media untuk retry download (url + mediaKey +
// directPath + mimetype). JSON string; disimpan di Message.mediaPayload HANYA
// saat download gagal. Nilai ini kunci dekripsi media WA — dienkripsi at-rest
// oleh encryptText sebelum masuk DB (lihat persist di bawah).
function buildMediaPayload(mediaMsg, mediaType, mediaMime) {
  try {
    if (!mediaMsg || typeof mediaMsg !== 'object') return null
    const out = {}
    if (mediaMsg.url) out.url = String(mediaMsg.url)
    if (mediaMsg.mediaKey) out.mediaKey = Buffer.from(mediaMsg.mediaKey).toString('base64')
    if (mediaMsg.directPath) out.directPath = String(mediaMsg.directPath)
    if (mediaMime) out.mimetype = String(mediaMime)
    if (mediaType) out.mediaType = String(mediaType)
    if (mediaMsg.fileName) out.fileName = String(mediaMsg.fileName)
    if (mediaMsg.fileLength) out.fileLength = Number(mediaMsg.fileLength)
    if (!out.url && !out.directPath) return null
    return JSON.stringify(out)
  } catch { return null }
}

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function downloadMediaWithRetry(workMsg, mediaMime, logger) {
  let lastErr = null
  for (let attempt = 1; attempt <= MEDIA_RETRY_MAX; attempt++) {
    try {
      const buffer = await downloadMediaMessage(workMsg, 'buffer', {}, { logger })
      if (buffer && buffer.length > 0) return { buffer, attempt }
      lastErr = new Error('empty media buffer')
    } catch (e) {
      lastErr = e
    }
    if (attempt < MEDIA_RETRY_MAX) await sleepMs(MEDIA_RETRY_DELAY_MS[attempt - 1] || 4000)
  }
  throw lastErr || new Error('media download failed')
}

function previewTextForPush(effectiveText, mediaType) {
  return effectiveText || (mediaType ? `[${mediaType.charAt(0).toUpperCase() + mediaType.slice(1)}]` : '[Media]')
}

/**
 * Sync Contact row utk satu chat (idempoten, fill-empty-only) — Contact.chatId Int.
 */
async function syncContactFromChat(tenantId, chatIdInt) {
  const tid = Number(tenantId)
  const chat = await prisma.chat.findFirst({
    where: { id: Number(chatIdInt), tenantId: tid },
    include: { contact: true },
  })
  if (!chat) return

  const phoneRaw = chat.contactPhone || chat.waJid.split('@')[0]
  const isLid = chat.waJid.endsWith('@lid')
  let phone
  if (isLid) {
    phone =
      chat.contactPhone && /^\d+$/.test(chat.contactPhone) && chat.contactPhone !== chat.waJid.split('@')[0]
        ? normalizePhoneForContact(chat.contactPhone)
        : null
  } else {
    phone = normalizePhoneForContact(phoneRaw)
  }
  const hasComplete = chat.contact && chat.contact.phone && chat.contact.name
  // v3.9.2 K1-A — Contact.chatId = PRIMARY chat (chat terakhir aktif kontak itu).
  // Chat 1:1 LAIN dgn nomor sama (slot beda) tetap sync kontak; bila kontak sudah
  // lengkap → HANYA pindahkan primary (chatId) ke chat yang baru aktif ini.
  if (chat.contact && (!phone || chat.contact.phone === phone)) {
    if (!chat.contact.chatId || chat.contact.chatId !== chat.id) {
      // Primary pindah ke chat yang baru masuk pesan (race-safe: bila kontak
      // sudah di-claim chat lain di antara baca & update → biarkan; C1 pola v3.7).
      await prisma.contact.updateMany({ where: { id: chat.contact.id }, data: { chatId: chat.id } }).catch((e) => {
        if (!String(e?.message || '').includes('Unique constraint')) console.error('[Pool] primary chat move error (non-fatal):', e.message)
      })
    }
  }
  if (hasComplete && (!phone || chat.contact.phone === phone)) return

  const updateData = {}
  const createData = {
    tenantId: tid,
    chatId: chat.id,
    source: 'chat',
  }

  if (phone) {
    if (!chat.contact || !chat.contact.phone) {
      updateData.phone = phone
      createData.phone = phone
    }
  }
  if (chat.contactName) {
    if (!chat.contact || !chat.contact.name) {
      updateData.name = chat.contactName
      createData.name = chat.contactName
    }
  }

  if (Object.keys(updateData).length === 0) return

  if (chat.contact) {
    await prisma.contact.update({ where: { id: chat.contact.id }, data: updateData })
  } else {
    // Guard duplikat phone/chatId races (scope tenant)
    const existingPhone = phone ? await prisma.contact.findFirst({ where: { tenantId: tid, phone } }) : null
    const existingChatId = await prisma.contact.findUnique({ where: { chatId: chat.id } })
    if (existingPhone || existingChatId) {
      const existing = existingChatId || existingPhone
      const patch = {}
      if (phone && !existing.phone) patch.phone = phone
      if (chat.contactName && !existing.name) patch.name = chat.contactName
      // v3.9.2 K1-A — kontak existing (nomor sama, slot lain) + chat baru ini aktif
      // → PRIMARY pindah ke chat ini (Contact.chatId = chat terakhir aktif).
      // 1 kontak per orang tetap (identity per phone); JANGAN bikin kontak dobel.
      if (existing.chatId !== chat.id) patch.chatId = chat.id
      if (Object.keys(patch).length > 0) {
        try {
          await prisma.contact.update({ where: { id: existing.id }, data: patch })
        } catch (e) {
          if (!String(e?.message || '').includes('Unique constraint')) throw e
          // Unique chatId = kontak lain sudah nge-claim chat ini (race) — skip.
        }
      }
      return
    }
    // v3.7 — ANTI-DOBEL: sebelum create, coba re-link kontak orphan (chatId=null,
    // data utuh — mis. hasil "Hapus Chat" mode keep) dengan nomor yang sama.
    // Gagal/null → jatuh ke create baru (logic lama di bawah tetap jalan).
    if (phone && (await relinkOrphanContact(tid, phone, chat.id, chat.contactName || null))) return
    // v3.4 — kuota kontak (spec §4): WA masuk TIDAK PERNAH diblokir. Kuota penuh →
    // SKIP pembuatan Contact secara diam; chat & pesan tetap diproses normal.
    // Log sekali per tenant per jam biar tidak spam.
    try {
      const plans = require('../services/plans')
      const quota = await plans.checkContactQuota(tid)
      if (!quota.ok) {
        const key = `contact_quota_${tid}`
        const now = Date.now()
        const last = contactQuotaLogAt.get(key) || 0
        if (now - last > 60 * 60 * 1000) {
          contactQuotaLogAt.set(key, now)
          console.warn(`[Plan] Tenant #${tid} kuota kontak penuh (${quota.count}/${quota.max}) — auto-create kontak dari WA masuk di-skip (chat tetap diproses)`)
        }
        return
      }
    } catch (e) {
      console.error('[Plan] checkContactQuota error (fail-open):', e.message)
    }
    await prisma.contact.create({ data: createData })
  }
}

// v3.4 — log throttling: key=contact_quota_<tid> → timestamp log terakhir (jam-an)
const contactQuotaLogAt = new Map()

function normalizePhoneForContact(raw) {
  if (!raw) return null
  let phone = String(raw).replace(/[\s\-().]/g, '')
  if (phone.startsWith('+')) phone = phone.slice(1)
  if (phone.startsWith('0')) phone = '62' + phone.slice(1)
  if (phone.startsWith('8') && phone.length >= 8 && !phone.startsWith('62')) {
    phone = '62' + phone
  }
  if (!/^\d+$/.test(phone)) return null
  if (!phone.startsWith('62') && phone.length < 8) return null
  if (phone.startsWith('62') && phone.length < 10) return null
  if (phone.length > 15) return null
  return phone
}

// ─── Legacy/global (tanpa tenant) — netral/error jelas ─────────────

function getStatus() {
  if (config.waDisabled) {
    return { connected: false, qrNeeded: false, state: 'disabled', phoneNumber: null, baileysVersion: null, disabled: true }
  }
  return { connected: false, qrNeeded: false, state: 'disconnected', phoneNumber: null, baileysVersion: null, disabled: false }
}

function getSocket() {
  return pool.get(null) // selalu undefined — API legacy dihapus v3
}

async function getQRDataUrlLegacy() {
  return null
}

async function reconnect() {
  throw new Error('reconnect() global tidak ada lagi — gunakan reconnectTenant(tenantId)')
}

async function logout() {
  throw new Error('logout() global tidak ada lagi — gunakan logoutTenant(tenantId)')
}

function formatPairingCode(rawCode) {
  const compact = String(rawCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  if (compact.length !== 8) return compact
  return compact.slice(0, 4) + '-' + compact.slice(4)
}

module.exports = {
  // v4.6.16 — buka utk unit-test (read-only util; tidak menyentuh socket session)
  unwrapNestedMessage,
  extractText,
  extractEditedTargetId,
  detectMediaType,
  isProtocolLikeMessage,
  connectAllTenants,
  connectTenant,
  disconnectTenant,
  logoutTenant,
  reconnectTenant,
  tenantState,
  formatPairingCode,
  getSocketForTenant,
  isTenantConnected,
  getStatusForTenant,
  getQRDataUrl,
  getWaHealthSummary: async () => [], // v3.2: belum dipakai (health page = fase 3)
  processIncomingMessage,
  // v4.6.10 — gerbang anti-ghost diexport utk e2e unit-level (filter upsert)
  shouldPersistIncomingMessage,
  syncContactFromChat,
  normalizePhoneForContact,
  sendMessageForTenant,
  sendMediaForTenant,
  // v3.9.14 — Quote Reply
  extractQuote,
  quotedColumnsFromExtract,
  buildQuotedShape,
  // v4.1.0 — Channels: helper media utk services/channelArchive (metadata → ext)
  getExtFromMime,
  WA_NOT_CONNECTED_MSG,
  WA_DISABLED_MSG,
  // v3.9 — multi-nomor per-slot
  MAX_SLOT,
  slotKey,
  defaultSessionDir,
  listTenantNumbers,
  getTenantNumber,
  ensureSlot0Row,
  resolveRouteForSlot,
  // legacy/global (tanpa tenant) — netral/error jelas
  getStatus,
  getSocket,
  getQRDataUrlLegacy,
  reconnect,
  logout,
}
