// v4.6.28 — Tracker job import in-memory (progress bar + minimize to background).
//
// Kenapa perlu: import history chat besar (mis. 5.800 chat / 38 ribu pesan)
// memakan waktu menit-an. Sebelumnya klien hanya menunggu satu respons HTTP —
// kalau lewat ~60 detik, nginx menyerah (504) dan UI tampil "Import gagal"
// PADAHAL import di server tetap jalan sampai selesai. Job tracker ini:
//
//   1. Bikin jobId saat import dimulai -> klien langsung dapat balasan cepat.
//   2. Progress di-emit lewat socket `import_progress` (tenant-scoped) saat
//      tiap chat selesai diproses — dipakai progress bar real-time.
//   3. Status bisa di-poll lewat GET /api/import/jobs/:id (kalau socket
//      putus / halaman di-reload — job tetap terlihat).
//   4. Job selesai -> emit `import_progress` status 'done' + simpan hasil.
//
// Job disimpan in-memory (Map) — cukup karena import bersifat ad-hoc &
// selesai dalam sekali duduk; tidak perlu tabel DB. Dibersihkan otomatis
// setelah RETENTION_MS (1 jam) supaya Map tidak tumbuh terus.
//
// PENTING: job ini TIDAK mengubah perilaku engine import (APPEND + dedup,
// transaksi per-chat) — hanya membungkus loop-nya dengan progress callback.

const RETENTION_MS = 60 * 60 * 1000 // 1 jam
const MAX_JOBS = 50 // batas atas supaya memory aman

/** @type {Map<string, object>} */
const jobs = new Map()

function now() {
  return Date.now()
}

function prune() {
  const cutoff = now() - RETENTION_MS
  for (const [id, job] of jobs) {
    if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id)
  }
  // kalau masih kelebihan, buang yang paling lama selesai/berumur
  if (jobs.size > MAX_JOBS) {
    const sorted = [...jobs.entries()].sort(
      (a, b) => (a[1].finishedAt || a[1].startedAt) - (b[1].finishedAt || b[1].startedAt)
    )
    while (jobs.size > MAX_JOBS) {
      jobs.delete(sorted.shift()[0])
    }
  }
}

/**
 * Buat job baru.
 * @param {{ tenantId: number, userId?: number, kind?: string, totalChats?: number, totalMessages?: number }} opts
 */
function createJob(opts = {}) {
  prune()
  const id = require('crypto').randomUUID()
  const job = {
    id,
    kind: opts.kind || 'history', // 'history' | 'cekat' | 'contacts'
    tenantId: opts.tenantId ?? null,
    userId: opts.userId ?? null,
    status: 'running', // running | done | failed
    startedAt: now(),
    finishedAt: null,
    totalChats: Number(opts.totalChats) || 0,
    doneChats: 0,
    totalMessages: Number(opts.totalMessages) || 0,
    doneMessages: 0,
    chatsCreated: 0,
    chatsMerged: 0,
    messagesAdded: 0,
    messagesSkipped: 0,
    contactsUpdated: 0,
    chatsRestoredState: 0,
    errors: 0,
    errorMessage: null,
  }
  jobs.set(id, job)
  return job
}

function getJob(id) {
  return jobs.get(String(id)) || null
}

function listJobs(tenantId) {
  prune()
  return [...jobs.values()]
    .filter((j) => j.tenantId === tenantId)
    .sort((a, b) => b.startedAt - a.startedAt)
}

/** Update field job secara parsial (tanpa emit). */
function updateJob(id, patch) {
  const job = jobs.get(String(id))
  if (!job) return null
  Object.assign(job, patch)
  return job
}

/** Tambah progress per-chat dan emit ke klien. */
function advanceChat(id, inc = 1) {
  const job = jobs.get(String(id))
  if (!job) return null
  job.doneChats += inc
  return job
}

function addMessages(id, added = 0, skipped = 0) {
  const job = jobs.get(String(id))
  if (!job) return null
  job.messagesAdded += added
  job.messagesSkipped += skipped
  job.doneMessages = job.messagesAdded + job.messagesSkipped
  return job
}

/** Bentuk payload ringkas untuk socket / API. */
function snapshot(job) {
  if (!job) return null
  const total = job.totalChats || 0
  const done = job.doneChats || 0
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    totalChats: total,
    doneChats: done,
    totalMessages: job.totalMessages,
    doneMessages: job.doneMessages,
    percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0,
    chatsCreated: job.chatsCreated,
    chatsMerged: job.chatsMerged,
    messagesAdded: job.messagesAdded,
    messagesSkipped: job.messagesSkipped,
    contactsUpdated: job.contactsUpdated,
    chatsRestoredState: job.chatsRestoredState,
    errors: job.errors,
    errorMessage: job.errorMessage,
  }
}

function finishJob(id, result = {}) {
  const job = jobs.get(String(id))
  if (!job) return null
  Object.assign(job, {
    status: 'done',
    finishedAt: now(),
    chatsCreated: result.chatsCreated ?? job.chatsCreated,
    chatsMerged: result.chatsMerged ?? job.chatsMerged,
    messagesAdded: result.messagesAdded ?? job.messagesAdded,
    messagesSkipped: result.messagesSkipped ?? job.messagesSkipped,
    contactsUpdated: result.contactsUpdated ?? job.contactsUpdated,
    chatsRestoredState: result.chatsRestoredState ?? job.chatsRestoredState,
    errors: Array.isArray(result.errors) ? result.errors.length : (result.errors ?? job.errors),
    doneChats: result.doneChats ?? job.totalChats ?? job.doneChats,
    doneMessages: result.doneMessages ?? job.doneMessages,
  })
  return job
}

function failJob(id, message) {
  const job = jobs.get(String(id))
  if (!job) return null
  job.status = 'failed'
  job.finishedAt = now()
  job.errorMessage = String(message || 'Gagal').slice(0, 500)
  return job
}

module.exports = {
  createJob,
  getJob,
  listJobs,
  updateJob,
  advanceChat,
  addMessages,
  finishJob,
  failJob,
  snapshot,
  RETENTION_MS,
}
