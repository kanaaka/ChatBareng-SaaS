// v4.6.36 — Regresi: Chat.waJid angka polos (import lama) mematahkan SEMUA kirim.
//
// Insiden 2026-12-17 (tenant Mazaya): import history server lama menyimpan
// waJid = id chat lama ("7458") → Baileys jidDecode(undefined) → semua balasan
// gagal "Cannot destructure property 'user' of 'jidDecode(...)'" (teks, gambar,
// dokumen). 6.571 chat tenant-2 + 5.817 chat tenant-1 kena.
//
// Fix:
//   1. src/utils/chatJid.js → resolveChatJid(chat): waJid/@lid/@s.whatsapp.net
//      → phoneJid → lidJid → contactPhone (62… @s.whatsapp.net / digit @lid).
//   2. Semua jalur kirim (chats.js reply+media, autoReply, csat, menuGateway,
//      v0100Scheduler, receipts, blast) memakai resolveChatJid.
//   3. Import: waJid ber-domain dari chatEntry.waJid / chatId; fallback
//      resolveChatJid; export history menyertakan waJid (additive).
//   4. scripts/fix-numeric-wajid.cjs: backfill DB (dry-run default, --apply).

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const { resolveChatJid, isJid } = require('../src/utils/chatJid')

test('resolveChatJid: waJid angka polos dipetakan ke JID valid', () => {
  assert.equal(
    resolveChatJid({ waJid: '7458', contactPhone: '6285816142276', phoneJid: '6285816142276@s.whatsapp.net' }),
    '6285816142276@s.whatsapp.net'
  )
  assert.equal(
    resolveChatJid({ waJid: '8711', contactPhone: '177541197348887' }),
    '177541197348887@lid'
  )
  // phoneJid menang atas lidJid, waJid valid menang atas semuanya
  assert.equal(
    resolveChatJid({ waJid: '123@lid', phoneJid: '6281111111111@s.whatsapp.net' }),
    '123@lid'
  )
  assert.equal(
    resolveChatJid({ waJid: 'x', phoneJid: '6281111111111@s.whatsapp.net', lidJid: '999@lid' }),
    '6281111111111@s.whatsapp.net'
  )
})

test('resolveChatJid: hasil SELALU JID valid (ada domain) → jidDecode Baileys tidak undefined', () => {
  let baileys = null
  try { baileys = require('@whiskeysockets/baileys') } catch {}
  const samples = [
    { waJid: '7458', contactPhone: '6285816142276', phoneJid: '6285816142276@s.whatsapp.net' },
    { waJid: '5078', contactPhone: '198844235169890' },
    { waJid: '8711', contactPhone: '177541197348887', lidJid: '177541197348887@lid' },
    { waJid: '7610', contactPhone: '081234567890' },
  ]
  for (const s of samples) {
    const jid = resolveChatJid(s)
    assert.ok(isJid(jid), `JID tidak valid: ${jid}`)
    if (baileys && baileys.jidDecode) {
      assert.ok(baileys.jidDecode(jid)?.user, `jidDecode undefined utk ${jid}`)
    }
  }
})

test('semua jalur kirim memakai resolveChatJid (bukan chat.waJid mentah)', () => {
  const files = [
    'src/routes/chats.js',
    'src/services/autoReply.js',
    'src/services/csat.js',
    'src/services/menuGateway.js',
    'src/services/v0100Scheduler.js',
    'src/services/receipts.js',
    'src/services/blast.js',
  ]
  for (const f of files) {
    const src = read(f)
    assert.match(src, /resolveChatJid/, `${f} harus memakai resolveChatJid`)
  }
  // chats.js: kedua jalur (teks + media) tidak boleh mengirim chat.waJid mentah.
  const chats = read('src/routes/chats.js')
  assert.ok(!/sendMessageForTenant\(req\.tenantId, chat\.waJid,/.test(chats), 'reply teks masih waJid mentah')
  assert.ok(!/wa\.sendMessageForTenant\(req\.tenantId, chat\.waJid,/.test(chats))
})

test('import history: waJid diselesaikan jadi JID ber-domain (tidak numeric)', () => {
  const src = read('src/services/historyImport.js')
  assert.match(src, /resolveChatJid/)
  assert.match(src, /rawWaJid\.includes\('@'\)/)
  // export menyertakan waJid (additive) supaya roundtrip mempertahankan JID asli
  const hist = read('src/routes/history.js')
  assert.match(hist, /waJid: c\.waJid/)
  // export tetap memilih username/role saja (bukan passwordHash)
  assert.ok(!/select:\s*\{[^}]*passwordHash/.test(hist), 'export tidak boleh select passwordHash')
})

test('skrip migrasi data tersedia: dry-run default + guard bentrok unique', () => {
  const src = read('scripts/fix-numeric-wajid.cjs')
  assert.match(src, /--apply/)
  assert.match(src, /resolveChatJid/)
  assert.match(src, /taken\.has\(key\)/)
  assert.match(src, /prisma\.chat\.update/)
})
