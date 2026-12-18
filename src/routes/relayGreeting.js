/**
 * v4.6.39 — Sapaan Cabang (Relay Greeting) API.
 *
 * GET /api/my-greeting  → config milik user yang SEDANG LOGIN (role relay)
 * PUT /api/my-greeting  → simpan config milik sendiri (role relay ONLY)
 *
 * Aturan keras:
 * - Scope = req.user.id (tidak ada parameter userId — tidak bisa menyentuh akun lain).
 * - Hanya role 'relay' (Cabang). Role lain → 403.
 * - Validasi jam HH:mm + start < end + teks ≤1000 char (pola routes/autoreply.js).
 * - Admin TIDAK bisa menulis di sini (read-only via GET /api/users/:id/greeting).
 */
const express = require('express')
const router = express.Router()
const prisma = require('../prisma')
const { requireAuth, requireTenant } = require('../auth')
const rg = require('../services/relayGreeting')

const rt = [requireAuth, requireTenant]

const STR_FIELDS = ['greetText', 'outsideText']
const BOOL_FIELDS = ['enabled', 'outsideEnabled', 'monFriEnabled', 'satEnabled', 'sunEnabled']
const HOUR_PREFIX = ['monFri', 'sat', 'sun']
const ALLOWED = new Set([
  ...STR_FIELDS, ...BOOL_FIELDS,
  ...HOUR_PREFIX.flatMap(p => [`${p}Start`, `${p}End`]),
])

function validateHours(body, prefix, errors) {
  const start = body[`${prefix}Start`]
  const end = body[`${prefix}End`]
  if (start === undefined && end === undefined) return
  if (start !== undefined && (typeof start !== 'string' || !rg.TIME_RE.test(start))) {
    errors.push(`Jam mulai ${prefix} tidak valid (format HH:mm)`)
  }
  if (end !== undefined && (typeof end !== 'string' || !rg.TIME_RE.test(end))) {
    errors.push(`Jam selesai ${prefix} tidak valid (format HH:mm)`)
  }
  if (errors.length === 0 && typeof start === 'string' && typeof end === 'string') {
    const [sh, sm] = start.split(':').map(Number)
    const [eh, em] = end.split(':').map(Number)
    if (sh * 60 + sm >= eh * 60 + em) errors.push(`Jam mulai harus lebih kecil dari jam selesai (${prefix})`)
  }
}

function validatePayload(body, errors) {
  const keys = Object.keys(body || {})
  for (const k of keys) if (!ALLOWED.has(k)) errors.push(`Field tidak dikenal: ${k}`)
  if (keys.length === 0) errors.push('Tidak ada field yang valid untuk diupdate')
  const data = {}
  for (const f of BOOL_FIELDS) {
    if (body[f] !== undefined) {
      if (typeof body[f] !== 'boolean') errors.push(`${f} harus boolean`)
      else data[f] = body[f]
    }
  }
  for (const f of STR_FIELDS) {
    if (body[f] !== undefined) {
      if (typeof body[f] !== 'string') errors.push(`${f} harus berupa teks`)
      else if (body[f].length > rg.MAX_TEXT_LEN) errors.push(`${f} maksimal ${rg.MAX_TEXT_LEN} karakter`)
      else data[f] = body[f]
    }
  }
  for (const p of HOUR_PREFIX) validateHours(body, p, errors)
  for (const p of HOUR_PREFIX) {
    for (const s of [`${p}Start`, `${p}End`]) {
      if (body[s] !== undefined) data[s] = body[s]
    }
  }
  return data
}

router.get('/my-greeting', ...rt, async (req, res) => {
  try {
    if (req.user.role !== 'relay') {
      return res.status(403).json({ error: 'Sapaan Cabang hanya tersedia untuk akun Cabang (relay).' })
    }
    const cfg = await rg.getConfigEffective(req.user.id)
    res.json({ config: cfg, role: req.user.role })
  } catch (e) {
    console.error('my-greeting GET error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

router.put('/my-greeting', ...rt, async (req, res) => {
  try {
    if (req.user.role !== 'relay') {
      return res.status(403).json({ error: 'Sapaan Cabang hanya bisa diatur oleh akun Cabang (relay).' })
    }
    const errors = []
    const data = validatePayload(req.body, errors)
    if (errors.length > 0) return res.status(400).json({ error: errors[0], errors })

    const userId = req.user.id
    const tenantId = req.tenantId
    const row = await prisma.relayGreetingConfig.upsert({
      where: { userId },
      create: { userId, tenantId, ...data, updatedById: userId },
      update: { ...data, updatedById: userId },
    })
    console.log(`[RelayGreeting] config disimpan @${req.user.username} enabled=${row.enabled}`)
    res.json({ config: { ...rg.DEFAULTS, ...row, exists: true, userId }, ok: true })
  } catch (e) {
    console.error('my-greeting PUT error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

module.exports = router
