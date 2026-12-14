#!/usr/bin/env node
/**
 * v4.6.23 — Regresi: pesan pelanggan tidak boleh hilang karena tipe belum dipetakan.
 *
 * Latar (insiden produksi 2026-12-07):
 *   21 pesan di-skip sebagai `empty-body-non-media`, dan 0 dari 21 ada di tabel
 *   Message. Pola terbukti di chat Rosa Nada Aulia (tenant-8, chat 16944):
 *   foto masuk pukul 10:31:59 TERSIMPAN, pesan kedua pukul 10:32:01 HILANG.
 *   Terulang pukul 11:33, 13:09, dan 13:14 dengan pola identik.
 *
 * Jalankan: node scripts/e2e-v4623-empty-body.cjs
 */
const path = require('path')
const src = path.join(__dirname, '..', 'src', 'wa', 'pool.js')
const pool = require(src)

const { unwrapNestedMessage, extractText, detectMediaType, isProtocolLikeMessage, extractEditedTargetId } = pool

let pass = 0
let fail = 0
const failures = []

function ok(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const msg = (m) => ({ message: m })

console.log('\n=== v4.6.23 — tipe pesan yang dulu HILANG (empty-body-non-media) ===\n')

// ─── 1. Album: anak pesan album (pola persis insiden 2026-12-07) ───
console.log('[1] Album foto — anak pesan album')
{
  const albumChild = msg({
    associatedChildMessage: {
      message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 88456 } },
    },
  })
  ok('unwrap membuka associatedChildMessage', !!(unwrapNestedMessage(albumChild.message) || {}).imageMessage)
  ok('detectMediaType → image', detectMediaType(albumChild) === 'image', String(detectMediaType(albumChild)))
  ok('tidak dianggap protocol', isProtocolLikeMessage(albumChild) === false)
}

// ─── 2. Video note (ptv) ───
console.log('\n[2] Video note (ptvMessage)')
{
  const ptv = msg({ ptvMessage: { mimetype: 'video/mp4', seconds: 8 } })
  ok('detectMediaType → video', detectMediaType(ptv) === 'video', String(detectMediaType(ptv)))
  ok('tidak dianggap protocol', isProtocolLikeMessage(ptv) === false)
}

// ─── 3. Pesan diedit ───
console.log('\n[3] Pesan diedit (editedMessage)')
{
  const edited = msg({
    editedMessage: { message: { protocolMessage: { editedMessage: { conversation: 'harga jadi 150rb' } } } },
  })
  const deep = unwrapNestedMessage(edited.message)
  ok('unwrap reaches inner text', deep && deep.conversation === 'harga jadi 150rb', JSON.stringify(deep))
  ok('extractText = isi suntingan', extractText(edited) === 'harga jadi 150rb', String(extractText(edited)))
}

// ─── 4. Respons daftar/list ───
console.log('\n[4] Respons list (listResponseMessage)')
{
  const listResp = msg({ listResponseMessage: { title: 'Konsultasi Umum', singleSelectReply: { selectedRowId: 'row-1' } } })
  ok('extractText berisi judul', (extractText(listResp) || '').includes('Konsultasi'), String(extractText(listResp)))
  ok('tidak dianggap protocol', isProtocolLikeMessage(listResp) === false)

  const listNoTitle = msg({ listResponseMessage: { singleSelectReply: { selectedRowId: 'row-9' } } })
  ok('fallback selectedRowId', (extractText(listNoTitle) || '').includes('row-9'), String(extractText(listNoTitle)))
}

// ─── 5. Interactive response dengan body.text ───
console.log('\n[5] Interactive response (body.text)')
{
  const inter = msg({ interactiveResponseMessage: { body: { text: 'Saya pilih jadwal sore' } } })
  ok('extractText mengambil body.text', (extractText(inter) || '').includes('jadwal sore'), String(extractText(inter)))
}

// ─── 6. Pesanan / produk / event / undangan grup ───
console.log('\n[6] Order / product / event / group invite')
{
  const order = msg({ orderMessage: { orderId: 'ORD-77', orderDetails: { itemList: [{}, {}] } } })
  ok('orderMessage terbaca', (extractText(order) || '').includes('ORD-77'), String(extractText(order)))

  const product = msg({ productMessage: { product: { title: 'Paket Hemat' } } })
  ok('productMessage terbaca', (extractText(product) || '').includes('Paket Hemat'))

  const event = msg({ eventMessage: { name: 'Webinar Gizi' } })
  ok('eventMessage terbaca', (extractText(event) || '').includes('Webinar'))

  const invite = msg({ groupInviteMessage: { groupName: 'Parahita CS' } })
  ok('groupInviteMessage terbaca', (extractText(invite) || '').includes('Parahita'))
}

// ─── 7. Poll update harus dianggap protocol (badge palsu) ───
console.log('\n[7] Poll update — nama field protobuf yang benar')
{
  const pollUpdate = msg({ pollUpdateMessage: { pollCreationMessageKey: { id: 'x' } } })
  ok('pollUpdateMessage dianggap protocol', isProtocolLikeMessage(pollUpdate) === true)
  const legacyPoll = msg({ pollUpdate: {} })
  ok('pollUpdate lama tetap protocol (kompat)', isProtocolLikeMessage(legacyPoll) === true)
  const pin = msg({ pinInChatMessage: { type: 1 } })
  ok('pinInChatMessage dianggap protocol', isProtocolLikeMessage(pin) === true)
}

// ─── 8. Regresi: pesan normal TIDAK boleh berubah perilaku ───
console.log('\n[8] Regresi — pesan normal tetap lolos')
{
  const text = msg({ conversation: 'Halo dok, mau tanya jadwal' })
  ok('conversation tetap terbaca', extractText(text) === 'Halo dok, mau tanya jadwal')

  const ext = msg({ extendedTextMessage: { text: 'cek link ini https://contoh.id' } })
  ok('extendedTextMessage tetap terbaca', (extractText(ext) || '').includes('contoh.id'))

  const img = msg({ imageMessage: { mimetype: 'image/jpeg' } })
  ok('imageMessage tetap image', detectMediaType(img) === 'image')

  const docCap = msg({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'hasil.pdf' } } } })
  ok('documentWithCaption tetap document', detectMediaType(docCap) === 'document')

  // protocol tetap ditolak
  const proto = msg({ protocolMessage: { type: 0 } })
  ok('protocolMessage tetap ditolak', isProtocolLikeMessage(proto) === true)

  const revoke = msg({ senderKeyDistributionMessage: { groupId: 'g' } })
  ok('senderKeyDistribution tetap ditolak', isProtocolLikeMessage(revoke) === true)

  // wrapper lama tetap jalan
  const eph = msg({ ephemeralMessage: { message: { conversation: 'sekali lihat' } } })
  ok('ephemeral wrapper tetap terbuka', extractText(eph) === 'sekali lihat')
}

// ─── 9. Yang memang HARUS tetap skip (jangan over-fix) ───
console.log('\n[9] Tetap skip — bukan pesan pelanggan')
{
  const emptyCtx = msg({ messageContextInfo: {} })
  ok('messageContextInfo saja → text null', extractText(emptyCtx) === null)
  ok('messageContextInfo saja → media null', detectMediaType(emptyCtx) === null)
}

// ─── 10. Temuan audit: edit HARUS menimpa baris lama, bukan bubble baru ───
console.log('\n[10] Audit: target ID suntingan')
{
  const realEdit = msg({
    protocolMessage: {
      type: 14,
      key: { id: 'ORIG-MSG-ID-123' },
      editedMessage: { conversation: 'harga jadi 150rb' },
    },
  })
  ok(
    'extractEditedTargetId mengambil protocolMessage.key.id',
    extractEditedTargetId(realEdit.message) === 'ORIG-MSG-ID-123',
    String(extractEditedTargetId(realEdit.message))
  )
  ok('bukan ID stanza suntingan', extractEditedTargetId(realEdit.message) !== 'EDIT-STANZA-ID')

  // REVOKE (type 0) TIDAK boleh dianggap suntingan — tetap event protokol
  const revoke = msg({ protocolMessage: { type: 0, key: { id: 'X' } } })
  ok('REVOKE bukan suntingan', extractEditedTargetId(revoke.message) === null)
  ok('REVOKE tetap ditolak gate', isProtocolLikeMessage(revoke) === true)
}

// ─── 11. Temuan audit: wrapper bersarang 5 lapis ───
console.log('\n[11] Audit: nesting 5 lapis (guard 8)')
{
  const nested = msg({
    ephemeralMessage: {
      message: {
        viewOnceMessageV2: {
          message: {
            groupMentionedMessage: {
              message: {
                associatedChildMessage: {
                  message: { imageMessage: { mimetype: 'image/jpeg' } },
                },
              },
            },
          },
        },
      },
    },
  })
  ok('5 lapis terbuka penuh', detectMediaType(nested) === 'image', String(detectMediaType(nested)))

  // siklus: A -> B -> A harus berhenti (tidak infinite loop)
  const a = {}
  const b = { message: a }
  a.ephemeralMessage = b
  const cyc = unwrapNestedMessage(a)
  ok('siklus berhenti tanpa hang', cyc !== undefined)
}

console.log(`\n=== HASIL: ${pass} PASS / ${fail} FAIL ===\n`)
if (fail) {
  console.log('Kegagalan:')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
