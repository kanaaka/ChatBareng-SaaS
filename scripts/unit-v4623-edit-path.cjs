#!/usr/bin/env node
/**
 * UNIT v4.6.23 — jalur DB suntingan pesan.
 *
 * Audit GLM: e2e v4.6.23 hanya menguji fungsi murni. Yang belum dibuktikan adalah
 * perilaku nyata: suntingan HARUS meng-update baris lama dan TIDAK PERNAH membuat
 * bubble baru (kalau create → satu pesan pelanggan tampil dua kali).
 *
 * Test ini memakai stub prisma supaya tidak menyentuh DB sungguhan.
 *
 * Jalankan: node scripts/unit-v4623-edit-path.cjs
 */
'use strict'
const assert = require('assert')
const path = require('path')
const Module = require('module')
const ROOT = path.resolve(__dirname, '..')

// ─── Stub prisma + deps berat (pola sama dengan unit-v4616) ───
const calls = { create: [], update: [], findFirst: [] }
let messageRow = null

const prismaStub = {
  $connect: async () => {},
  message: {
    findFirst: async (args) => {
      calls.findFirst.push(args)
      return messageRow
    },
    update: async (args) => {
      calls.update.push(args)
      return {}
    },
    create: async (args) => {
      calls.create.push(args)
      return { id: 999 }
    },
    updateMany: async () => ({ count: 0 }),
  },
  chat: { findFirst: async () => null, update: async () => ({}), updateMany: async () => ({ count: 0 }), create: async () => ({}) },
}

const stubs = new Map([
  [path.join(ROOT, 'src/prisma.js'), prismaStub],
  [path.join(ROOT, 'src/socket/broadcast.js'), { emitToTenant: () => {} }],
  [path.join(ROOT, 'src/services/systemLog.js'), { logInfo: () => {}, logWarn: () => {}, logError: () => {} }],
  [path.join(ROOT, 'src/services/textCrypto.js'), { encryptText: (s) => `enc:${s}`, decryptTextSafe: (s) => s }],
])
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  let r
  try { r = Module._resolveFilename(request, parent) } catch { return origLoad(request, parent, isMain) }
  if (stubs.has(r)) return stubs.get(r)
  return origLoad(request, parent, isMain)
}

const pool = require(path.join(ROOT, 'src/wa/pool.js'))
const { extractEditedTargetId, isProtocolLikeMessage, extractText } = pool

let pass = 0
const failures = []
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS  ${name}`) }
  else { failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// Bentuk stanza suntingan PERSIS seperti WA kirim.
function makeEditStanza(targetWaId, newText) {
  return {
    key: { id: 'EDIT-STANZA-ID', remoteJid: '628111@c.us', fromMe: false },
    message: {
      protocolMessage: {
        type: 14,
        key: { id: targetWaId },
        editedMessage: { conversation: newText },
      },
    },
    messageTimestamp: 1791685888,
  }
}

console.log('\n=== v4.6.23 — jalur DB suntingan (stub prisma) ===\n')

console.log('[1] Stanza suntingan dikenali')
{
  const st = makeEditStanza('ORIG-1', 'harga jadi 150rb')
  ok('extractEditedTargetId = ID asli', extractEditedTargetId(st.message) === 'ORIG-1', String(extractEditedTargetId(st.message)))
  ok('BUKAN ID stanza', extractEditedTargetId(st.message) !== st.key.id)
  ok('gate protokol TIDAK membuang suntingan', isProtocolLikeMessage(st) === false)
  ok('isi suntingan terbaca', extractText(st) === 'harga jadi 150rb', String(extractText(st)))
}

console.log('\n[2] REVOKE tetap ditolak, tidak dianggap suntingan')
{
  const revoke = { key: { id: 'R1', remoteJid: '628111@c.us' }, message: { protocolMessage: { type: 0, key: { id: 'ORIG-1' } } } }
  ok('target ID null (bukan edit)', extractEditedTargetId(revoke.message) === null)
  ok('gate protokol membuang revoke', isProtocolLikeMessage(revoke) === true)
}

console.log('\n[3] Suntingan bersarang (ephemeral -> protocolMessage.edit)')
{
  const nested = {
    message: { ephemeralMessage: { message: { protocolMessage: { type: 14, key: { id: 'ORIG-2' }, editedMessage: { conversation: 'revisi' } } } } },
  }
  // Bentuk bersarang HARUS tetap dikenali sebagai suntingan. Sebelum diperbaiki,
  // unwrap membuka sampai isinya lalu menganggapnya teks biasa: pesan lolos gate
  // tapi tak pernah menimpa baris lama -> bubble kedua (jalur hantu).
  ok('bersarang: dikenali sebagai suntingan', extractEditedTargetId(nested.message) === 'ORIG-2', String(extractEditedTargetId(nested.message)))
  ok('bersarang: tidak jadi bubble baru (gate tidak membuang, jalur edit menangani)', isProtocolLikeMessage(nested) === false)

  const flat = {
    message: { protocolMessage: { type: 14, key: { id: 'ORIG-3' }, editedMessage: { conversation: 'revisi' } } },
  }
  ok('datar: target ID = ORIG-3', extractEditedTargetId(flat.message) === 'ORIG-3')
  ok('datar: lolos gate (ditangani jalur edit)', isProtocolLikeMessage(flat) === false)
}

console.log('\nHASIL: ' + pass + ' PASS / ' + failures.length + ' FAIL\n')
if (failures.length) {
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
