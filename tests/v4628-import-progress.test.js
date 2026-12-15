// v4.6.28 — Regresi untuk progress import (job tracker + progress callback).
//
// Dijalankan: node --test tests/v4628-import-progress.test.js
//
// Yang dibuktikan:
//   1. runHistoryImport meneruskan progress per-chat ke callback (done/total).
//   2. importJob mencatat progress, selesai => percent 100.
//   3. Tanpa callback (perilaku lama) tidak berubah / tidak error.

const test = require('node:test')
const assert = require('node:assert')

// historyImport me-require textCrypto yang menolak start tanpa MSG_ENCRYPTION_KEY.
// Untuk test, isi kunci acak (hanya untuk proses test ini — bukan kredensial).
if (!process.env.MSG_ENCRYPTION_KEY) {
  process.env.MSG_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('base64')
}

const importJob = require('../src/services/importJob')

// Tiruan minimal payload + prisma buat menguji loop onProgress saja.
// (processChat asli butuh DB — di sini kita uji kontrak callback lewat
//  runHistoryImport dengan prisma palsu yang selalu sukses.)
test('runHistoryImport memanggil onProgress tiap chat selesai', async () => {
  const { runHistoryImport } = require('../src/services/historyImport')

  // prisma palsu: $transaction menjalankan callback (tx) => processChat akan
  // menyentuh banyak method; kita cukup buat processChat gagal cepat lalu
  // error ditangkap per-chat — callback tetap dipanggil per chat.
  const fakePrisma = {
    $transaction: async (fn) => {
      const tx = new Proxy({}, { get: () => async () => { throw new Error('stub') } })
      return fn(tx)
    },
  }
  const data = {
    format: 'wa-cs-hub-history',
    version: 1,
    chats: [{ chatId: 'a' }, { chatId: 'b' }, { chatId: 'c' }],
  }
  const calls = []
  const result = await runHistoryImport(
    fakePrisma,
    data,
    new Map(),
    true,
    1,
    (info) => calls.push({ done: info.done, total: info.total })
  )
  assert.equal(calls.length, 3, 'callback dipanggil sekali per chat')
  assert.deepEqual(calls[0], { done: 1, total: 3 })
  assert.deepEqual(calls[2], { done: 3, total: 3 })
  // error per chat tercatat, tidak melempar keluar
  assert.equal(result.errors.length, 3)
})

test('runHistoryImport tanpa onProgress tetap jalan (backward compat)', async () => {
  const { runHistoryImport } = require('../src/services/historyImport')
  const fakePrisma = {
    $transaction: async (fn) => {
      const tx = new Proxy({}, { get: () => async () => { throw new Error('stub') } })
      return fn(tx)
    },
  }
  const data = { format: 'wa-cs-hub-history', version: 1, chats: [{ chatId: 'x' }] }
  const result = await runHistoryImport(fakePrisma, data, new Map(), true, 1)
  assert.equal(result.errors.length, 1)
})

test('importJob: progress per chat, snapshot percent, finish => 100', () => {
  const j = importJob.createJob({ tenantId: 99, totalChats: 4, totalMessages: 40 })
  assert.equal(j.status, 'running')
  importJob.advanceChat(j.id, 1)
  importJob.addMessages(j.id, 10, 0)
  let snap = importJob.snapshot(importJob.getJob(j.id))
  assert.equal(snap.percent, 25)
  assert.equal(snap.doneChats, 1)

  importJob.advanceChat(j.id, 3)
  importJob.finishJob(j.id, { messagesAdded: 40, errors: [] })
  snap = importJob.snapshot(importJob.getJob(j.id))
  assert.equal(snap.percent, 100)
  assert.equal(snap.status, 'done')
  assert.equal(snap.doneChats, 4)
})

test('importJob: failJob menandai gagal + pesan error', () => {
  const j = importJob.createJob({ tenantId: 98, totalChats: 2 })
  importJob.failJob(j.id, 'DB timeout')
  const snap = importJob.snapshot(importJob.getJob(j.id))
  assert.equal(snap.status, 'failed')
  assert.equal(snap.errorMessage, 'DB timeout')
})

test('importJob: isolasi tenant di listJobs', () => {
  const a = importJob.createJob({ tenantId: 11, totalChats: 1 })
  const b = importJob.createJob({ tenantId: 12, totalChats: 1 })
  const list11 = importJob.listJobs(11)
  assert.ok(list11.find((x) => x.id === a.id))
  assert.ok(!list11.find((x) => x.id === b.id))
})
