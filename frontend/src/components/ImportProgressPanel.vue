<template>
  <!-- v4.6.28 — Panel progress import (dipakai di AdminHistory + lonceng notif) -->
  <div
    v-if="job"
    class="bg-white rounded-lg shadow-sm border p-4"
    :class="compact ? '' : 'p-6'"
  >
    <div class="flex items-start justify-between gap-3 mb-2">
      <div class="flex items-center gap-2 min-w-0">
        <span v-if="job.status === 'running'" class="inline-flex shrink-0">
          <svg class="animate-spin w-4 h-4 text-wa-dark" fill="none" viewBox="0 0 24 24" aria-hidden="true">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </span>
        <span v-else-if="job.status === 'done'" class="text-green-600 shrink-0">✅</span>
        <span v-else class="text-red-600 shrink-0">⚠️</span>
        <span class="text-sm font-semibold truncate">{{ title }}</span>
      </div>
      <button
        v-if="job.status !== 'running'"
        @click="$emit('dismiss')"
        class="text-gray-400 hover:text-gray-600 text-sm leading-none shrink-0"
        aria-label="Tutup"
      >✕</button>
    </div>

    <!-- Progress bar -->
    <M3Progress :value="percent" :indeterminate="job.status === 'running' && !job.totalChats" />

    <div class="mt-2 flex items-center justify-between text-xs text-gray-600 gap-2">
      <span class="tabular-nums font-medium">{{ percent }}%</span>
      <span v-if="job.totalChats" class="tabular-nums">
        {{ fmt(job.doneChats) }} / {{ fmt(job.totalChats) }} chat
      </span>
      <span v-if="job.doneMessages || job.totalMessages" class="tabular-nums">
        {{ fmt(job.doneMessages) }} / {{ fmt(job.totalMessages) }} pesan
      </span>
    </div>

    <!-- Statistik singkat -->
    <div v-if="!compact" class="mt-3 grid grid-cols-3 sm:grid-cols-4 gap-2 text-center">
      <div class="bg-gray-50 rounded-lg p-2">
        <div class="text-sm font-bold text-green-700">{{ fmt(job.chatsCreated) }}</div>
        <div class="text-[10px] text-gray-500">chat baru</div>
      </div>
      <div class="bg-gray-50 rounded-lg p-2">
        <div class="text-sm font-bold">{{ fmt(job.messagesAdded) }}</div>
        <div class="text-[10px] text-gray-500">pesan</div>
      </div>
      <div class="bg-gray-50 rounded-lg p-2">
        <div class="text-sm font-bold text-gray-500">{{ fmt(job.messagesSkipped) }}</div>
        <div class="text-[10px] text-gray-500">skip</div>
      </div>
      <div class="bg-gray-50 rounded-lg p-2">
        <div class="text-sm font-bold" :class="job.errors ? 'text-red-600' : 'text-gray-400'">{{ fmt(job.errors) }}</div>
        <div class="text-[10px] text-gray-500">error</div>
      </div>
    </div>

    <div v-if="job.status === 'failed' && job.errorMessage" class="mt-2 text-xs text-red-600">
      {{ job.errorMessage }}
    </div>

    <!-- Aksi -->
    <div class="mt-3 flex flex-wrap gap-2">
      <button
        v-if="job.status === 'running' && !minimized"
        @click="$emit('minimize')"
        class="px-3 py-1.5 text-xs rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200"
      >🔔 Minimize ke notifikasi</button>
      <button
        v-if="job.status === 'running' && minimized"
        @click="$emit('restore')"
        class="px-3 py-1.5 text-xs rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200"
      >📊 Lihat progress</button>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import M3Progress from './M3Progress.vue'

const props = defineProps({
  job: { type: Object, default: null },
  compact: { type: Boolean, default: false },
  minimized: { type: Boolean, default: false },
})
defineEmits(['minimize', 'restore', 'dismiss'])

const percent = computed(() => {
  const j = props.job
  if (!j) return 0
  if (j.status === 'done') return 100
  if (j.percent != null) return Math.min(100, Math.max(0, Math.round(j.percent)))
  const total = j.totalChats || 0
  return total ? Math.min(100, Math.round((j.doneChats / total) * 100)) : 0
})

const title = computed(() => {
  const j = props.job
  if (!j) return ''
  if (j.status === 'done') return 'Import selesai'
  if (j.status === 'failed') return 'Import gagal'
  const kind = j.kind === 'contacts' ? 'import kontak' : j.kind === 'cekat' ? 'import Cekat' : 'import history'
  return `Mengimpor (${kind})…`
})

function fmt(n) {
  return Number(n || 0).toLocaleString('id-ID')
}
</script>
