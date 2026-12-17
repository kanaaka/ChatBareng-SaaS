#!/usr/bin/env node
// v4.6.36 — Perbaikan data: Chat.waJid angka polos (tanpa @) hasil import lama.
//
// Insiden 2026-12-17 (tenant Mazaya): import history dari server lama menyimpan
// waJid = id chat lama ("7458") → Baileys jidDecode(undefined) → SEMUA balasan
// (teks/gambar/dokumen) gagal "Cannot destructure property 'user' of
// 'jidDecode(...)'". Total: tenant-2 6.571 chat, tenant-1 5.817 chat.
//
// Skrip ini menulis ulang waJid → JID valid memakai resolveChatJid():
//   phoneJid → lidJid → contactPhone (62… → @s.whatsapp.net, digit LID → @lid).
// Baris yang target-nya SUDAH dipakai chat lain di (tenant, slot) yang sama
// DILEWATI (tidak digabung) — runtime sudah memakai resolveChatJid saat kirim,
// jadi tidak perlu menggabungkan chat duplikat yang berisiko.
//
// Pemakaian:
//   node scripts/fix-numeric-wajid.cjs            # dry-run (default)
//   node scripts/fix-numeric-wajid.cjs --apply    # tulis ke DB
const prisma = require('../src/prisma')
const { resolveChatJid } = require('../src/utils/chatJid')

const APPLY = process.argv.includes('--apply')

async function main() {
  const rows = await prisma.chat.findMany({
    where: { NOT: { waJid: { contains: '@' } } },
    select: { id: true, tenantId: true, numberSlot: true, waJid: true, contactPhone: true, phoneJid: true, lidJid: true },
    orderBy: { id: 'asc' },
  })
  console.log(`[fix-numeric-wajid] kandidat numeric: ${rows.length} (apply=${APPLY})`)

  const byTenant = new Map()
  for (const r of rows) byTenant.set(r.tenantId, (byTenant.get(r.tenantId) || 0) + 1)
  console.log('  per tenant:', Object.fromEntries(byTenant))

  // Set waJid yang sudah terpakai per (tenant, slot) — supaya tidak menabrak unique index
  const taken = new Set()
  const existing = await prisma.chat.findMany({
    where: { waJid: { contains: '@' } },
    select: { tenantId: true, numberSlot: true, waJid: true },
  })
  for (const e of existing) taken.add(`${e.tenantId}:${e.numberSlot}:${e.waJid}`)

  let fixedCandidates = 0
  let conflicts = 0
  let noTarget = 0
  let applied = 0
  let failed = 0
  const samples = []

  for (const r of rows) {
    const target = resolveChatJid(r)
    if (!target || !target.includes('@')) { noTarget++; continue }
    const key = `${r.tenantId}:${r.numberSlot}:${target}`
    if (taken.has(key) || target === r.waJid) { conflicts++; continue }
    fixedCandidates++
    if (samples.length < 10) samples.push(`${r.id} [t${r.tenantId}] ${JSON.stringify(r.waJid)} -> ${target}`)
    if (APPLY) {
      try {
        await prisma.chat.update({ where: { id: r.id }, data: { waJid: target } })
        applied++
        taken.add(key)
      } catch (e) {
        // P2002 = balapan dengan proses lain / target terpakai → biarkan numeric
        failed++
        if (failed <= 5) console.error(`  GAGAL id=${r.id} → ${target}: ${e.message.split('\n')[0]}`)
      }
    }
  }

  console.log(`  layak diperbaiki: ${fixedCandidates}`)
  console.log(`  dilewati (target sudah terpakai): ${conflicts}`)
  console.log(`  tanpa target valid: ${noTarget}`)
  if (samples.length) {
    console.log('  contoh:')
    for (const s of samples) console.log('   ', s)
  }
  if (APPLY) {
    console.log(`  APPLIED: ${applied} diperbarui, ${failed} gagal`)
    const left = await prisma.chat.count({ where: { NOT: { waJid: { contains: '@' } } } })
    console.log(`  sisa numeric di DB: ${left}`)
  } else {
    console.log('  DRY-RUN — tidak ada yang ditulis. Jalankan dengan --apply untuk menerapkan.')
  }
  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error('[fix-numeric-wajid] fatal:', e.message)
  try { await prisma.$disconnect() } catch {}
  process.exit(1)
})
