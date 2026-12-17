// v4.6.30 — Regresi: ack <status> stanza (fix akar masalah tuli tiap ~50 menit).
//
// Latar: WhiskeySockets/Baileys#2858 — WhatsApp mengirim update status kontak
// sebagai stanza TOP-LEVEL <status> (bukan <message from="status@broadcast">).
// Baileys 7.0.0-rc14 tidak punya handler untuk tag itu → stanza tidak pernah
// di-ack → server menutup stream dengan `ack class="status"` setiap ~50 menit
// dan antrean offline menumpuk sampai pesan masuk berhenti walau socket open.
//
// Yang dibuktikan di sini:
//   1. buildAckStanza menghasilkan ack class=status untuk node <status>,
//      membawa participant & type (sama seperti PR #2958).
//   2. pool.js benar-benar memasang listener CB:status pada ws socket.
//   3. Bentuk ack memakai tag 'ack' (bukan message) dan tanpa error code.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { buildAckStanza } = require('@whiskeysockets/baileys')

test('buildAckStanza untuk <status>: class=status, bawa participant & type', () => {
  const node = {
    tag: 'status',
    attrs: {
      id: 'AC28E4AEA44245B15FBAE8F77565CB1B',
      from: 'status@broadcast',
      participant: '150865189023993@lid',
      type: 'media',
    },
  }
  const ack = buildAckStanza(node, undefined, '6281133326888:20@s.whatsapp.net')
  assert.equal(ack.tag, 'ack')
  assert.equal(ack.attrs.class, 'status')
  assert.equal(ack.attrs.id, node.attrs.id)
  assert.equal(ack.attrs.to, 'status@broadcast')
  assert.equal(ack.attrs.participant, '150865189023993@lid')
  assert.equal(ack.attrs.type, 'media')
  assert.equal(ack.attrs.error, undefined, 'ack tanpa error code (kalau NACK, stanza tetap pending)')
})

test('pool.js memasang listener CB:status pada ws', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'wa', 'pool.js'), 'utf8')
  assert.match(src, /CB:status/, 'listener CB:status harus ada di pool.js')
  assert.match(src, /sock\.ws\.on\('CB:status'/, 'dipasang di sock.ws')
})

test('pool.js punya import buildAckStanza dari baileys', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'wa', 'pool.js'), 'utf8')
  assert.match(src, /buildAckStanza/)
})
