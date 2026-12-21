const express = require('express')
const router = express.Router()
const multer = require('multer')
const path = require('path')
const fs = require('fs')
const config = require('../config')
const { requireAuth, verifyToken, verifyTokenFull, resolveTenant } = require('../auth')

// v3.0 — Isolasi tenant: media milik chat tenant. Flexible auth (header/query token)
// → tenant resolve soft; upload = tenant dari JWT.
async function requireMediaAuth(req, res, next) {
  // reuse flexible auth lalu resolveTenant
  // v4.6.34 — verifyTokenFull: token yang sudah logout / logout-all ditolak
  // (dulu sync verifyToken → jti blacklist & tokenVersion tidak dicek di sini).
  const header = req.headers.authorization
  const tryDecode = async (token) => {
    const decoded = await verifyTokenFull(token)
    if (decoded) {
      req.user = decoded
      resolveTenant(req, res, () => next())
      return true
    }
    return false
  }
  if (header && header.startsWith('Bearer ')) {
    if (await tryDecode(header.slice(7))) return
  }
  const queryToken = req.query.token
  if (queryToken) {
    if (await tryDecode(queryToken)) return
  }
  return res.status(401).json({ error: 'No valid token provided' })
}
const { saveMedia, loadMedia, resolveMediaFilePath } = require('../wa/media')
const prisma = require('../prisma')

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxMediaSizeMb * 1024 * 1024 },
})



// POST /api/media/upload
router.post('/upload', requireAuth, resolveTenant, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' })
    
    const allowedTypes = [
      'image/jpeg', 'image/png', 'image/webp',
      'video/mp4', 'audio/mp3', 'application/pdf',
    ]
    if (!allowedTypes.includes(req.file.mimetype)) {
      return res.status(400).json({ error: 'File type not allowed' })
    }
    
    const ext = req.file.originalname.split('.').pop() || 'bin'
    const filepath = await saveMedia(req.file.buffer, ext)
    
    res.json({
      mediaId: filepath,
      mediaType: req.file.mimetype.split('/')[0],
      mediaMime: req.file.mimetype,
      mediaSize: req.file.size,
    })
  } catch (e) {
    console.error('Upload error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})


// v4.6.37 — warn sekali per (messageId, tenant) utk media hilang (anti-flood SystemLog).
const missingWarned = new Set()
function warnMissingMediaOnce(messageId, tenantId) {
  const key = `${tenantId}:${messageId}`
  if (missingWarned.has(key)) return
  missingWarned.add(key)
  if (missingWarned.size > 5000) missingWarned.clear()
  console.warn(`[Media] media hilang (404 media_expired) message=${messageId} tenant=${tenantId} — file tidak ada di disk`)
}

// ═══ v4.6.40 — POST /api/media/:messageId/retry — coba download ulang media ═══
// Untuk Message yang mediaPath-nya NULL (download gagal saat masuk, mis. fetch
// failed). Catatan: Baileys downloadMediaMessage butuh `url` + `mediaKey` dari
// payload pesan asli — payload itu TIDAK disimpan di DB (Message hanya simpan
// metadata). Jadi retry penuh butuh ambil ulang pesan dari WA via
// `sock.fetchMessage`/`loadMessages` (best-effort): coba resolve message asli
// dulu; kalau tidak ada → 409 dengan pesan jelas (bukan 500).
router.post('/:messageId/retry', requireMediaAuth, async (req, res) => {
  try {
    const messageId = parseInt(req.params.messageId, 10)
    const tid = req.user.role === 'super_admin'
      ? parseInt(req.query.tenant ?? req.headers['x-tenant-id'], 10)
      : Number(req.user.tenantId)
    if (!Number.isFinite(tid)) return res.status(400).json({ error: 'tenant tidak valid' })
    const message = await prisma.message.findFirst({ where: { id: messageId, tenantId: tid } })
    if (!message) return res.status(404).json({ error: 'Pesan tidak ditemukan' })
    if (message.mediaPath) return res.json({ ok: true, already: true, mediaPath: message.mediaPath })
    if (!message.mediaType || !message.waMessageId) {
      return res.status(400).json({ error: 'Pesan ini bukan media / tidak punya waMessageId — tidak bisa di-download ulang' })
    }
    const chat = await prisma.chat.findFirst({ where: { id: message.chatId, tenantId: tid }, select: { id: true, waJid: true, numberSlot: true } })
    if (!chat) return res.status(404).json({ error: 'Chat tidak ditemukan' })

    let pool, baileys, pino
    try {
      pool = require('../wa/pool')
      baileys = require('@whiskeysockets/baileys')
      pino = require('pino')
    } catch (e) {
      return res.status(500).json({ error: 'Modul WA tidak tersedia' })
    }
    const slot = Number(chat.numberSlot) || 0
    const sock = pool.getSocketForTenant ? pool.getSocketForTenant(tid, slot) : null
    if (!sock) return res.status(409).json({ error: 'Socket WA tidak tersedia untuk slot ini' })

    // v4.6.40c — Baileys downloadMediaMessage butuh field `url` + `mediaKey` dari
    // payload asli (tidak disimpan di DB — Message hanya simpan metadata). Tanpa
    // payload itu, WhatsApp tidak bisa memberi ulang media lama. Endpoint ini
    // mengembalikan 409 jujur (bukan 500) — retry penuh untuk pesan BARU tetap
    // jalan di pool.js (retry 3× saat masuk).
    return res.status(409).json({
      error: 'File belum tersimpan saat masuk dan WhatsApp tidak bisa memberi ulang media lama tanpa payload asli. Minta pengirim mengirim ulang file.',
      code: 'MEDIA_RETRY_UNAVAILABLE',
    })
    /* eslint-disable no-unreachable */
    let mediaPath = null, mediaSize = null
    try {
      const buffer = await baileys.downloadMediaMessage(rawMsg, 'buffer', {}, { logger: pino({ level: 'silent' }) })
      const { saveMedia } = require('../wa/media')
      const { getExtFromMime } = pool
      const ext = (getExtFromMime && getExtFromMime(message.mediaMime)) || 'bin'
      mediaPath = await saveMedia(buffer, ext)
      mediaSize = buffer.length
    } catch (e) {
      console.error('[Media retry] download gagal:', e.message)
      return res.status(502).json({ error: 'Gagal download ulang dari WhatsApp: ' + (e.message || 'unknown') })
    }
    if (!mediaPath) return res.status(502).json({ error: 'Download ulang menghasilkan file kosong' })
    await prisma.message.update({
      where: { id: message.id },
      data: { mediaPath, mediaSize, mediaMissing: false },
    })
    console.log(`[Media retry] message=${message.id} → ${mediaPath} (${mediaSize} B)`)
    return res.json({ ok: true, mediaPath, mediaSize })
  } catch (e) {
    console.error('Media retry error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// GET /api/media/:messageId — serve decrypted media
router.get('/:messageId', requireMediaAuth, async (req, res) => {
  try {
    const messageId = parseInt(req.params.messageId, 10)
    // v3 — tenant-scoped: user tenant → tenant JWT; super_admin → ?tenant= wajib
    const tid = req.user.role === 'super_admin'
      ? parseInt(req.query.tenant ?? req.headers['x-tenant-id'], 10)
      : Number(req.user.tenantId)
    if (!Number.isFinite(tid)) return res.status(400).json({ error: 'tenant tidak valid' })
    const message = await prisma.message.findFirst({ where: { id: messageId, tenantId: tid } })

    if (!message) {
      return res.status(404).json({ error: 'Media not found' })
    }
    if (!message.mediaPath) {
      // v4.6.40 — mediaType ada tapi file belum tersimpan (download gagal) →
      // kode MEDIA_NOT_STORED supaya FE bisa menampilkan tombol "Coba download ulang".
      return res.status(404).json({ error: 'Media belum tersimpan', code: 'MEDIA_NOT_STORED' })
    }

    // v4.6.37 — FIX: media hasil import lama tidak ikut binary (metadata saja) →
    // dulu fs.readFileSync melempar ENOENT → 500 + stack trace tiap kali chat dibuka
    // (SystemLog banjir). Sekarang: file dicek dulu → 404 ringan `media_expired`,
    // satu baris warn (dedup per message id), tanpa stack.
    if (message.mediaMissing) {
      return res.status(404).json({ error: 'Media tidak tersedia (tidak ikut saat import)', code: 'MEDIA_EXPIRED' })
    }
    try {
      const resolved = resolveMediaFilePath(message.mediaPath)
      if (!resolved || !fs.existsSync(resolved)) {
        warnMissingMediaOnce(messageId, tid)
        return res.status(404).json({ error: 'Media tidak tersedia (tidak ikut saat import)', code: 'MEDIA_EXPIRED' })
      }
    } catch {
      warnMissingMediaOnce(messageId, tid)
      return res.status(404).json({ error: 'Media tidak tersedia', code: 'MEDIA_EXPIRED' })
    }

    // v0.1.21 — Isolasi: CS hanya boleh akses media chat yang bisa diaksesnya
    if (req.user.role !== 'admin') {
      const chat = await prisma.chat.findFirst({ where: { id: message.chatId, tenantId: tid } })
      const allowed = chat && (
        (chat.assignedToId === req.user.id && chat.status === 'open') ||
        chat.resolvedById === req.user.id
      )
      if (!allowed) {
        return res.status(403).json({ error: 'Anda tidak memiliki akses ke media ini' })
      }
    }
    
    const buffer = loadMedia(message.mediaPath)
    
    res.setHeader('Content-Type', message.mediaMime || 'application/octet-stream')
    res.setHeader('Content-Length', buffer.length)
    res.send(buffer)
  } catch (e) {
    console.error('Media serve error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

module.exports = router