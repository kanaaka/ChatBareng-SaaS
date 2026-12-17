#!/usr/bin/env node
// v4.6.37 — Tandai Message.mediaMissing utk baris yang file medianya tidak ada di disk.
//
// Latar: import history dari server lama hanya membawa metadata (mediaPath),
// binary media tidak ikut. 7.531 baris menunjuk file yang tidak ada → tiap chat
// dibuka, /api/media menjawab 500 + stack trace (SystemLog banjir).
//
// Pemakaian:
//   node scripts/mark-missing-media.cjs            # dry-run
//   node scripts/mark-missing-media.cjs --apply    # tulis ke DB
const prisma = require('../src/prisma')
const fs = require('fs')
const path = require('path')
const config = require('../src/config')
const { resolveMediaFilePath } = require('../src/wa/media')

const APPLY = process.argv.includes('--apply')

async function main() {
  const mediaDir = path.resolve(config.mediaDir)
  let only = null // optional --tenant=N
  const tArg = process.argv.find((a) => a.startsWith('--tenant='))
  if (tArg) {
    const n = Number(tArg.split('=')[1])
    if (Number.isFinite(n)) only = n
  }

  const rows = await prisma.message.findMany({
    where: {
      mediaPath: { not: null },
      purged: false,
      ...(only != null ? { tenantId: only } : {}),
    },
    select: { id: true, tenantId: true, mediaPath: true, mediaMissing: true },
    orderBy: { id: 'asc' },
  })
  console.log(`[mark-missing-media] kandidat: ${rows.length} (apply=${APPLY}, mediaDir=${mediaDir})`)

  let present = 0
  let missing = 0
  let alreadyFlagged = 0
  let flaggedNow = 0
  let failed = 0
  const samples = []

  for (const r of rows) {
    let file = null
    try { file = resolveMediaFilePath(r.mediaPath) } catch {}
    const exists = !!(file && fs.existsSync(file))
    if (exists) { present++; continue }
    missing++
    if (r.mediaMissing) { alreadyFlagged++; continue }
    if (samples.length < 5) samples.push(`${r.id} [t${r.tenantId}] ${String(r.mediaPath).slice(-46)}`)
    if (APPLY) {
      try {
        await prisma.message.update({ where: { id: r.id }, data: { mediaMissing: true } })
        flaggedNow++
      } catch (e) {
        failed++
        if (failed <= 3) console.error(`  GAGAL id=${r.id}: ${e.message.split('\n')[0]}`)
      }
    }
  }

  console.log(`  file ADA: ${present}`)
  console.log(`  file HILANG: ${missing} (sudah ditandai sebelumnya: ${alreadyFlagged})`)
  if (samples.length) {
    console.log('  contoh:')
    for (const s of samples) console.log('   ', s)
  }
  if (APPLY) {
    console.log(`  APPLIED: ${flaggedNow} baris ditandai mediaMissing=true, ${failed} gagal`)
    const left = await prisma.message.count({ where: { mediaPath: { not: null }, purged: false, mediaMissing: false } })
    console.log(`  sisa mediaPath aktif belum ditandai: ${left}`)
  } else {
    console.log('  DRY-RUN — tidak ada yang ditulis. Jalankan dengan --apply untuk menerapkan.')
  }
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error('[mark-missing-media] fatal:', e.message)
  try { await prisma.$disconnect() } catch {}
  process.exit(1)
})
