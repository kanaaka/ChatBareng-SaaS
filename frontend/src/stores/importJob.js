// v4.6.28 — store progress import (progress bar + minimize ke lonceng).
//
// Alur:
//   1. Halaman pemicu import memanggil startJob(meta) → store menyimpan job aktif.
//   2. Socket `import_progress` (dari server) meng-update progress real-time.
//   3. Kalau halaman pindah / user klik "minimize", job tetap disimpan di sini
//      (in-memory store) → progress tetap terlihat di lonceng notifikasi.
//   4. Selesai → status 'done' → toast + lonceng menampilkan ringkasan.
//
// Job store ini sengaja generik (kind: history | cekat | contacts) supaya bisa
// dipakai semua alur import.

import { defineStore } from 'pinia'
import axios from 'axios'
import { useSocketStore } from './socket'
import { useToastStore } from './toast'

const API = import.meta.env.VITE_API_URL || ''

export const useImportJobStore = defineStore('importJob', {
  state: () => ({
    /** job yang sedang/baru selesai ditampilkan (satu aktif utama) */
    active: null,
    /** riwayat job (terbaru dulu) — dipakai panel lonceng */
    jobs: [],
    /** apakah panel lonceng sedang dibuka (diatur AnnouncementBell/notif) */
    socketsReady: false,
  }),
  getters: {
    running: (s) => !!s.active && s.active.status === 'running',
    percent: (s) => {
      const j = s.active
      if (!j) return 0
      if (j.status === 'done') return 100
      return Math.min(100, Math.max(0, Math.round(j.percent || 0)))
    },
  },
  actions: {
    /** Dipanggil oleh halaman import saat mulai (sebelum/ sesudah POST). */
    startJob(meta = {}) {
      const job = {
        id: meta.id || meta.jobId || null,
        kind: meta.kind || 'history',
        status: 'running',
        totalChats: meta.totalChats || 0,
        totalMessages: meta.totalMessages || 0,
        doneChats: 0,
        doneMessages: 0,
        percent: 0,
        messagesAdded: 0,
        messagesSkipped: 0,
        chatsCreated: 0,
        chatsMerged: 0,
        contactsUpdated: 0,
        errors: 0,
        startedAt: Date.now(),
        finishedAt: null,
        minimized: !!meta.minimized,
      }
      this.active = job
      this.jobs = [job, ...this.jobs.filter((j) => j.id !== job.id)].slice(0, 10)
      return job
    },

    /** Terima event socket `import_progress` (atau hasil poll jobs/:id). */
    applyProgress(payload) {
      if (!payload) return
      const job =
        this.jobs.find((j) => j.id === payload.id) ||
        (this.active && this.active.id === payload.id ? this.active : null)
      const target = job || (() => {
        const j = {
          id: payload.id,
          kind: payload.kind || 'history',
          status: payload.status || 'running',
          totalChats: 0,
          totalMessages: 0,
          doneChats: 0,
          doneMessages: 0,
          percent: 0,
          messagesAdded: 0,
          messagesSkipped: 0,
          chatsCreated: 0,
          chatsMerged: 0,
          contactsUpdated: 0,
          errors: 0,
          startedAt: payload.startedAt || Date.now(),
          finishedAt: null,
        }
        this.jobs.push(j)
        return j
      })()
      Object.assign(target, {
        kind: payload.kind || target.kind,
        status: payload.status || target.status,
        totalChats: payload.totalChats ?? target.totalChats,
        totalMessages: payload.totalMessages ?? target.totalMessages,
        doneChats: payload.doneChats ?? target.doneChats,
        doneMessages: payload.doneMessages ?? target.doneMessages,
        percent: payload.percent ?? target.percent,
        messagesAdded: payload.messagesAdded ?? target.messagesAdded,
        messagesSkipped: payload.messagesSkipped ?? target.messagesSkipped,
        chatsCreated: payload.chatsCreated ?? target.chatsCreated,
        chatsMerged: payload.chatsMerged ?? target.chatsMerged,
        contactsUpdated: payload.contactsUpdated ?? target.contactsUpdated,
        errors: payload.errors ?? target.errors,
        errorMessage: payload.errorMessage ?? null,
        startedAt: payload.startedAt || target.startedAt,
        finishedAt: payload.finishedAt || target.finishedAt,
      })
      if (!this.active || this.active.id === target.id) this.active = target
    },

    markMinimized() {
      if (this.active) this.active.minimized = true
      const job = this.jobs.find((j) => j.id === this.active?.id)
      if (job) job.minimized = true
    },

    markOpen() {
      if (this.active) this.active.minimized = false
      const job = this.jobs.find((j) => j.id === this.active?.id)
      if (job) job.minimized = false
    },

    dismiss() {
      if (this.active?.status === 'running') return // jangan dismiss job yang jalan
      this.active = null
    },

    /** Ambil job terbaru dari server (restore setelah reload). */
    async fetchJobs() {
      try {
        const res = await axios.get(`${API}/api/history/import/jobs`)
        const list = res.data?.jobs || []
        if (!list.length) return
        this.jobs = list.map((j) => ({ ...j, minimized: true }))
        const running = list.find((j) => j.status === 'running')
        this.active = running
          ? this.jobs.find((j) => j.id === running.id)
          : this.jobs[0]
      } catch (e) {
        // diam — fitur opsional (misal plan tanpa akses)
      }
    },

    /** Pasang listener socket (dipanggil sekali di App.vue / halaman). */
    initSockets() {
      if (this.socketsReady) return
      const socket = useSocketStore()
      socket.on('import_progress', (payload) => {
        const wasRunning = this.active?.status === 'running'
        this.applyProgress(payload)
        if (payload.status === 'done' && this.active?.id === payload.id) {
          const toast = useToastStore()
          const t = this.active
          toast.show({
            icon: '✅',
            title: 'Import selesai',
            message: `${t.chatsCreated + t.chatsMerged} chat · ${t.messagesAdded} pesan`,
            timeout: 8000,
          })
        }
        if (payload.status === 'failed' && this.active?.id === payload.id) {
          const toast = useToastStore()
          toast.show({
            icon: '⚠️',
            title: 'Import gagal',
            message: payload.errorMessage || 'Lihat detail',
            timeout: 8000,
          })
        }
        void wasRunning
      })
      this.socketsReady = true
    },
  },
})
