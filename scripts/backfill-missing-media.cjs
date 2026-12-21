#!/usr/bin/env node
// v4.6.40 — Backfill media yang gagal tersimpan (mediaPath NULL tapi mediaType ada)
//
// Latar: downloadMediaMessage gagal senyap (mis. fetch failed) → mediaPath NULL →
// download 404 ("File wasn't available on site"). Script ini mencoba download
// ulang dari WhatsApp pakai waMessageId (Baileys downloadMediaMessage).
//
// Pemakaian:
//   node scripts/backfill-missing-media.cjs                # dry-run (lihat kandidat)
//   node scripts/backfill-missing-media.cjs --limit=20     # coba 20 pertama
//   node scripts/backfill-missing-media.cjs --apply        # terapkan ke DB
//   node scripts/backfill-missing-media.cjs --apply --id=81302
//
// NOTE: WA harus connected (socket hidup). Jalankan di VPS saat service jalan.
const prisma = require('../src/prisma')
const fs = require('fs')
const config = require('../src/config')

const APPLY = process.argv.includes('--apply')
const idArg = process.argv.find((a) => a.startsWith('--id='))
const limitArg = process.argv.find((a) => a.startsWith('--limit='))
const ONLY_ID = idArg ? Number(idArg.split('=')[1]) : null
const LIMIT = limitArg ? Number(limitArg.split('=')[1]) : 10

const KIND_KEY = {
  document: 'documentMessage',
  image: 'imageMessage',
  video: 'videoMessage',
  audio: 'audioMessage',
  sticker: 'stickerMessage',
}

async function main() {
  const where = {
    purged: false,
    mediaType: { not: null },
    OR: [{ mediaPath: null }, { mediaPath: '' }],
    waMessageId: { not: null },
    ...(ONLY_ID ? { id: ONLY_ID } : {}),
  }
  const rows = await prisma.message.findMany({
    where,
    select: { id: true, tenantId: true, chatId: true, mediaType: true, mediaMime: true, waMessageId: true, mediaMissing: true },
    orderBy: { id: 'asc' },
    take: ONLY_ID ? 1 : LIMIT,
  })
  console.log(`[backfill-media] kandidat: ${rows.length} (apply=${APPLY}, limit=${LIMIT}, onlyId=${ONLY_ID || '-'})`)
  if (!rows.length) return

  let pool, baileys, saveMedia, getExtFromMime, pino
  try {
    pool = require('../src/wa/pool')
    baileys = require('@whiskeysockets/baileys')
    saveMedia = require('../src/wa/media').saveMedia
    getExtFromMime = pool.getExtFromMime
    pino = require('pino')
  } catch (e) {
    console.error('[backfill-media] gagal load module:', e.message)
    process.exit(1)
  }

  // v4.6.40b — script CLI TIDAK punya socket WA (socket hanya ada di proses server).
  // Mode default: pakai endpoint HTTP server (POST /api/media/:id/retry) bila
  // SERVER_TOKEN tersedia, atau minta jalankan via server. Fallback: coba socket
  // in-process (gagal → SKIP). Set BACKFILL_BASE=http://127.0.0.1:5030.
  const BASE = process.env.BACKFILL_BASE || 'http://127.0.0.1:5030'
  const TOKEN = process.env.BACKFILL_TOKEN || ''
  let httpMode = false
  try {
    if (TOKEN) {
      const r = await fetch(`${BASE}/api/health`).catch(() => null)
      httpMode = !!r && r.ok
    }
  } catch { httpMode = false }
  console.log(`[backfill-media] mode: ${httpMode ? 'HTTP ' + BASE : 'in-process socket (kemungkinan kosong — jalankan via endpoint)'}`)

  let ok = 0, fail = 0
  for (const m of rows) {
    if (httpMode) {
      const tag = `id=${m.id} tenant=${m.tenantId} ${m.mediaType}`
      try {
        const r = await fetch(`${BASE}/api/media/${m.id}/retry?tenant=${m.tenantId}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}` },
        })
        const j = await r.json().catch(() => ({}))
        if (r.ok && j.ok) { console.log(`[backfill-media] HTTP OK ${tag} → ${j.mediaPath} (${j.mediaSize} B)`); ok++ }
        else { console.log(`[backfill-media] HTTP FAIL ${tag} — ${r.status} ${j.error || ''}`); fail++ }
      } catch (e) { console.log(`[backfill-media] HTTP ERR ${tag} — ${e.message}`); fail++ }
      continue
    }
    const kindKey = KIND_KEY[m.mediaType] || 'documentMessage'
    const chat = await prisma.chat.findUnique({ where: { id: m.chatId }, select: { waJid: true, numberSlot: true } })
    const slot = Number(chat?.numberSlot) || 0
    const sock = pool.getSocketForTenant(m.tenantId, slot)
    const tag = `id=${m.id} tenant=${m.tenantId} ${m.mediaType}/${m.mediaMime || '-'} waId=${m.waMessageId}`
    if (!sock) { console.log(`[backfill-media] SKIP ${tag} — socket WA tidak tersedia (slot ${slot})`); fail++; continue }
    const synthetic = {
      key: { id: m.waMessageId, remoteJid: chat?.waJid || '', fromMe: false },
      message: { [kindKey]: { mimetype: m.mediaMime || undefined } },
    }
    try {
      const buffer = await baileys.downloadMediaMessage(synthetic, 'buffer', {}, { logger: pino({ level: 'silent' }) })
      if (!buffer || !buffer.length) throw new Error('buffer kosong')
      if (!APPLY) {
        console.log(`[backfill-media] DRY ${tag} — bisa didownload (${buffer.length} B)`)
        ok++
        continue
      }
      const ext = (getExtFromMime && getExtFromMime(m.mediaMime)) || 'bin'
      const mediaPath = await saveMedia(buffer, ext)
      await prisma.message.update({ where: { id: m.id }, data: { mediaPath, mediaSize: buffer.length, mediaMissing: false } })
      console.log(`[backfill-media] OK ${tag} → ${mediaPath} (${buffer.length} B)`)
      ok++
    } catch (e) {
      console.log(`[backfill-media] FAIL ${tag} — ${e.message}`)
      fail++
    }
  }
  console.log(`[backfill-media] selesai: ok=${ok} fail=${fail}`)
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error('[backfill-media] error:', e)
  try { await prisma.$disconnect() } catch {}
  process.exit(1)
})
