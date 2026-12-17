const express = require('express')
const router = express.Router()
const multer = require('multer')
const prisma = require('../prisma')
const { requireAuth, requireAdmin, requireTenant } = require('../auth')
const broadcast = require('../socket/broadcast')
const queue = require('../socket/queue')
// v3.4 — kuota kontak per-tenant (spec §4)
const plans = require('../services/plans')
// v3.7 — anti-duplicate re-link kontak orphan (helper shared C1–C4)
const { relinkOrphanContact } = require('../utils/contactRelink')
// v4.6.28 — job progress (progress bar + minimize ke lonceng)
const importJob = require('../services/importJob')

// v3.0 — Isolasi tenant: kontak = tenant-scoped; chat find-or-create by [tenantId, waJid]
const rt = [requireAuth, requireTenant]

// Multer config for CSV uploads — in-memory, 5MB max
const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
})

// ─── Helpers ──────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * v4.6.32 — Parser satu baris CSV yang mengerti kutipan RFC 4180.
 *
 * Sebelumnya import memakai `line.split(delimiter)` — itu pecah di koma
 * di dalam field ber-kutip. Export sendiri (csvEscape) mengutip field yang
 * berisi koma/kutip/baris-baru, jadi file hasil export bisa gagal di-import:
 *   "Shinta Dewi | Marketer LM Antam, UBS",628983344722,,,...
 * split → 10 kolom (bukan 9) → gender terbaca "628983344722" sebagai
 * birth_date → "Format tanggal lahir tidak valid" → error ke-10 → break.
 * Hasil: import berhenti di 573 dari 5148 baris.
 *
 * Parser ini: kutip di awal field → kumpulkan sampai kutip penutup, "" = " .
 */
function parseCsvLine(line, delimiter = ',') {
  const out = []
  let cur = ''
  let i = 0
  let inQuotes = false
  while (i < line.length) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      cur += ch; i++; continue
    }
    if (ch === '"' && cur === '') { inQuotes = true; i++; continue }
    if (ch === delimiter) { out.push(cur); cur = ''; i++; continue }
    cur += ch; i++
  }
  out.push(cur)
  return out
}

/**
 * v4.6.32 — Parser CSV penuh (bukan per baris) untuk import kontak.
 *
 * Field yang dikutip boleh berisi newline (export csvEscape mengutip nilai
 * berisi \n). Kalau file di-split per baris dulu (`csvText.split(/\r?\n/)`),
 * satu record jadi terbelah dua → kolom bergeser → "Format tanggal lahir
 * tidak valid" → error ke-10 → import berhenti di 573 dari 5148 baris.
 * (Di file Mazaya: catatan kontak berisi baris baru → 1548 dari 5148 baris
 * terlihat punya kolom != 9.)
 *
 * @returns {string[][]} array of records (masing-masing array of field)
 */
function parseCsvRecords(text, delimiter = ',') {
  const records = []
  let row = []
  let cur = ''
  let inQuotes = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cur += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      cur += ch; i++; continue
    }
    if (ch === '"' && cur === '') { inQuotes = true; i++; continue }
    if (ch === delimiter) { row.push(cur); cur = ''; i++; continue }
    if (ch === '\n') { row.push(cur); cur = ''; records.push(row); row = []; i++; continue }
    if (ch === '\r') { i++; continue }
    cur += ch; i++
  }
  // record terakhir (tanpa newline penutup)
  if (cur.length > 0 || row.length > 0) { row.push(cur); records.push(row) }
  // buang record yang benar-benar kosong (semua field kosong)
  return records.filter((r) => r.some((f) => String(f).trim().length > 0))
}

// v4.6.35 — FIX audit r2: ambil record pertama secara RFC-aware DAN lewati
// baris kosong / newline di awal file. Dulu file yang diawali "\n" membuat
// deteksi header/delimiter membaca string kosong → 400 "CSV file is empty".
function firstRecordRaw(text) {
  let start = 0
  while (start < text.length && (text[start] === '\n' || text[start] === '\r')) start++
  let inQ = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      if (inQ && text[i + 1] === '"') { i++; continue }
      inQ = !inQ
    } else if (ch === '\n' && !inQ) {
      return text.slice(start, i)
    }
  }
  return text.slice(start)
}

function normalizePhone(raw) {
  if (!raw) return { normalized: '', valid: false, reason: 'Empty' }
  let phone = String(raw).replace(/[\s\-().]/g, '')
  if (phone.startsWith('+')) phone = phone.slice(1)
  if (phone.startsWith('0')) phone = '62' + phone.slice(1)
  if (phone.startsWith('8') && phone.length >= 8 && !phone.startsWith('62')) {
    phone = '62' + phone
  }
  if (!/^\d+$/.test(phone)) {
    return { normalized: '', valid: false, reason: 'Contains non-digit characters' }
  }
  if (!phone.startsWith('62')) {
    if (phone.length < 8) return { normalized: '', valid: false, reason: 'Too short' }
  } else {
    if (phone.length < 10) return { normalized: '', valid: false, reason: 'Too short (min 8 digits after 62)' }
  }
  if (phone.length > 15) return { normalized: '', valid: false, reason: 'Too long' }
  return { normalized: phone, valid: true, reason: '' }
}

function isLidDigits(chatId) {
  if (!chatId) return false
  return chatId.endsWith('@lid')
}

function csvEscape(value) {
  if (value === null || value === undefined) return ''
  const str = String(value)
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function formatDateLocal(d) {
  if (!d) return ''
  const date = new Date(d)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseDateInput(value) {
  if (!value) return null
  if (!DATE_RE.test(value)) return null
  const d = new Date(value + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return null
  return d
}

function normalizeGender(value) {
  if (!value) return null
  const v = String(value).trim().toLowerCase()
  if (['male', 'm', 'laki-laki', 'laki', 'l'].includes(v)) return 'male'
  if (['female', 'f', 'perempuan', 'p', 'wanita'].includes(v)) return 'female'
  return null
}

function chatInclude() {
  return {
    select: {
      id: true,
      numberSlot: true, // v4.1.12 — nomor WA asal (0..2) utk display + filter slot
      status: true,
      lastMessageAt: true,
      unreadCount: true,
      reopenedCount: true, // v0.15.2 — dipakai hitung reopen di /open (linked branch)
      assignedTo: { select: { id: true, username: true } },
      tags: { include: { tag: true } },
    },
  }
}

// v0.15.2 — include-shape untuk re-fetch chat (response /open + findChatByPhone).
// SEBELUMNYA BUG SILENT: `include: chatInclude().include` = undefined (chatInclude
// berbentuk {select}) → prisma mengembalikan chat TANPA relasi → response /open
// tidak pernah memuat assignedTo/tags sejak perubahan bentuk chatInclude.
// CHAT_FETCH_INCLUDE = relasi yang dibutuhkan response (semua scalar tetap ikut,
// karena include semantics).
const CHAT_FETCH_INCLUDE = {
  assignedTo: { select: { id: true, username: true } },
  tags: { include: { tag: true } },
}

// ─── v3.5 — Helper lookup dua arah (spec §4) ─────────────────────────
/**
 * Cari chat existing by waJid → phoneJid → lidJid (urut id asc utk deterministik).
 * Return row Chat pertama yang cocok, atau null. Semua tenant-scoped.
 * v3.9.2 K1-A — unik sekarang per (tenantId, numberSlot, waJid) → lookup by waJid
 * pakai findFirst (bisa multiple baris per JID, 1 per slot). Opsi `slot` menyempitkan
 * ke slot itu; null = slot apapun (urut id asc = paling lama, deterministik).
 */
async function findChatByAnyJid(tenantId, phoneJidOrLid, slot = null) {
  const jid = String(phoneJidOrLid || '')
  if (!jid) return null
  const slotWhere = (slot === null || slot === undefined) ? {} : { numberSlot: Number(slot) || 0 }
  return (
    (await prisma.chat.findFirst({ where: { tenantId, ...slotWhere, waJid: jid }, orderBy: { id: 'asc' } })) ||
    (await prisma.chat.findFirst({ where: { tenantId, ...slotWhere, phoneJid: jid }, orderBy: { id: 'asc' } })) ||
    (await prisma.chat.findFirst({ where: { tenantId, ...slotWhere, lidJid: jid }, orderBy: { id: 'asc' } })) ||
    null
  )
}

function contactToJson(contact) {
  return {
    id: contact.id,
    name: contact.name,
    phone: contact.phone,
    chatId: contact.chatId,
    birthDate: contact.birthDate,
    gender: contact.gender,
    city: contact.city,
    note: contact.note,
    source: contact.source,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt,
    chat: contact.chat
      ? {
          id: contact.chat.id,
          numberSlot: contact.chat.numberSlot ?? 0, // v4.1.12
          status: contact.chat.status,
          lastMessageAt: contact.chat.lastMessageAt,
          unreadCount: contact.chat.unreadCount,
          assignedTo: contact.chat.assignedTo,
          tags: contact.chat.tags,
        }
      : null,
  }
}

// Find existing contact by phone or chatId (used by import + open) — tenant-scoped
async function findExistingContactByPhone(tenantId, phone) {
  if (!phone) return null
  return prisma.contact.findFirst({
    where: { tenantId, phone },
    include: { chat: chatInclude() },
  })
}

async function findChatByPhone(tenantId, phone, slot = 0) {
  if (!phone) return null
  const jid = `${phone}@s.whatsapp.net`
  // v3.9.2 K1-A — unik per (tenantId, numberSlot, waJid) → findFirst by slot
  // (default slot-0 = perilaku lama; start-chat dari kontak default slot-0).
  const chat = await prisma.chat.findFirst({
    where: { tenantId, numberSlot: Number(slot) || 0, waJid: jid },
    orderBy: { id: 'asc' },
    include: CHAT_FETCH_INCLUDE,
  })
  return chat
}

async function buildChatFromContact(contact) {
  if (contact.chat) {
    return {
      id: contact.chat.id,
      status: contact.chat.status,
      lastMessageAt: contact.chat.lastMessageAt,
      unreadCount: contact.chat.unreadCount,
      assignedTo: contact.chat.assignedTo,
      tags: contact.chat.tags,
    }
  }
  return null
}

async function autoLinkContactChatByPhone(contact) {
  if (contact.chatId) return contact
  if (!contact.phone) return contact
  const chat = await findChatByPhone(contact.tenantId, contact.phone)
  if (!chat) return contact
  const linked = await prisma.contact.update({
    where: { id: contact.id },
    data: { chatId: chat.id },
    include: { chat: chatInclude() },
  })
  // v0.14.6 — nama manual menang di display (chatlist/header) setelah link:
  // chat.contactName = nama kontak (fix "edit nama gak ke-refleksi", lapor 15:27)
  if (linked.name) {
    await prisma.chat.updateMany({
      where: { id: chat.id },
      data: { contactName: linked.name },
    })
    broadcast.emitToTenant(contact.tenantId, 'chat_update', { chatId: chat.id, contactName: linked.name })
  }
  return linked
}

// ─── GET /api/contacts — list + search + pagination ────────────────────
router.get('/', ...rt, async (req, res) => {
  try {
    const q = (req.query.q || '').trim()
    const page = Math.max(1, parseInt(req.query.page || '1', 10))
    const pageSize = 20

    const where = { tenantId: req.tenantId }
    // v0.13.4 HOTFIX (Alita review) — list endpoint WAJIB honor tagId: frontend chip
    // filter kirim ?tagId= ke endpoint ini, tapi sebelumnya hanya /export yang
    // memfilter → chip filter tidak berfungsi (silent ignore). Chip filter = semua
    // role (spec §B), jadi TIDAK admin-only (beda dgn export).
    if (req.query.tagId !== undefined && req.query.tagId !== '') {
      const tagId = parseInt(req.query.tagId, 10)
      if (!Number.isInteger(tagId) || tagId <= 0) {
        return res.status(400).json({ error: 'tagId tidak valid' })
      }
      const tag = await prisma.tag.findFirst({ where: { id: tagId, tenantId: req.tenantId } })
      if (!tag) {
        return res.status(404).json({ error: 'Tag tidak ditemukan' })
      }
      where.tags = { some: { tagId } }
    }
    if (q) {
      // SQLite (Prisma 5.10) gak support mode: 'insensitive' — pakai LOWER-based raw OR buat case-insensitive search
      const qLower = q.toLowerCase()
      where.OR = [
        { name: { contains: q } },
        { name: { contains: qLower } },
        { name: { contains: q.toUpperCase() } },
        { phone: { contains: q } },
        { phone: { contains: qLower } },
        { city: { contains: q } },
        { city: { contains: qLower } },
        { note: { contains: q } },
        { note: { contains: qLower } },
      ]
    }
    // v4.1.12 — filter nomor WA asal kontak: ?numberSlot=N (0..2) | 'all' (default).
    // Kontak 1-1 dgn chat (chatId unique) → filter via chat.numberSlot. 'all' = tanpa filter
    // (kontak tanpa chat — import/manual — tetap tampil). Param selain all/int 0..2 → 400.
    const slotParam = req.query.numberSlot
    if (slotParam !== undefined && slotParam !== '' && slotParam !== 'all') {
      const slotNum = parseInt(slotParam, 10)
      if (!Number.isInteger(slotNum) || slotNum < 0 || slotNum > 2) {
        return res.status(400).json({ error: 'numberSlot tidak valid (0..2)' })
      }
      where.chat = { numberSlot: slotNum }
    }

    const [contacts, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { chat: chatInclude() },
      }),
      prisma.contact.count({ where }),
    ])

    res.json({
      contacts: contacts.map(contactToJson),
      total,
      page,
    })
  } catch (e) {
    console.error('List contacts error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── POST /api/contacts — manual create ────────────────────────────────
router.post('/', ...rt, async (req, res) => {
  try {
    const { name, phone, note, birthDate, gender, city } = req.body

    let normalized = null
    if (phone) {
      const norm = normalizePhone(phone)
      if (!norm.valid) {
        return res.status(400).json({ error: `Nomor tidak valid: ${norm.reason}` })
      }
      normalized = norm.normalized
      const existing = await prisma.contact.findFirst({ where: { tenantId: req.tenantId, phone: normalized } })
      if (existing) {
        return res.status(409).json({ error: 'Kontak dengan nomor ini sudah ada' })
      }
    }

    // v3.4 — kuota kontak per-tenant (spec §4): cek SEBELUM create
    const quota = await plans.checkContactQuota(req.tenantId)
    if (!quota.ok) {
      return res.status(403).json({ error: plans.contactQuotaMessage(quota.count, quota.max) })
    }

    const parsedBirth = parseDateInput(birthDate)
    const validGender = normalizeGender(gender)
    if (gender !== undefined && gender !== null && gender !== '' && validGender === null) {
      return res.status(400).json({ error: 'Gender harus male/female' })
    }
    if (birthDate !== undefined && birthDate !== null && birthDate !== '' && parsedBirth === null) {
      return res.status(400).json({ error: 'Format tanggal lahir harus YYYY-MM-DD' })
    }

    const contact = await prisma.contact.create({
      data: {
        tenantId: req.tenantId,
        name: name || null,
        phone: normalized,
        note: note || null,
        birthDate: parsedBirth,
        gender: validGender,
        city: city || null,
        source: 'manual',
      },
      include: { chat: chatInclude() },
    })

    res.status(201).json({ contact: contactToJson(contact) })
  } catch (e) {
    console.error('Create contact error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── GET /api/contacts/by-chat/:chatId — get or create by chat ─────────
// v3.9.2 K1-A (C.7): lookup by-chat → tidak ketemu → fallback BY PHONE chat itu
// (lintas slot OK — 1 identity kontak per orang). Hasil fallback TIDAK di-relink
// otomatis ke chat ini (primary tetap chat aktif kontak) — cuma untuk tampilan.
router.get('/by-chat/:chatId', ...rt, async (req, res) => {
  try {
    const chat = await prisma.chat.findFirst({ where: { id: Number(req.params.chatId), tenantId: req.tenantId } })
    if (!chat) {
      return res.status(404).json({ error: 'Chat not found' })
    }

    let contact = await prisma.contact.findUnique({
      where: { chatId: chat.id },
      include: { chat: chatInclude() },
    })

    if (!contact) {
      // Fallback by-phone (K1-A C.7): kontak dengan nomor yang sama — 1 identity per orang
      const phoneNorm = normalizePhone(chat.contactPhone)
      const phone = phoneNorm.valid && !isLidDigits(chat.waJid) ? phoneNorm.normalized : null
      if (phone) {
        contact = await prisma.contact.findFirst({
          where: { tenantId: req.tenantId, phone },
          include: { chat: chatInclude() },
        })
        if (contact) {
          return res.json({ contact: contactToJson(contact), linkedViaPhone: true })
        }
      }
      // v3.7 — ANTI-DOBEL: sebelum create, re-link kontak orphan (chatId=null,
      // data utuh — mis. hasil "Hapus Chat" mode keep) dgn nomor yang sama.
      const relinked = phone ? await relinkOrphanContact(req.tenantId, phone, chat.id, chat.contactName || null) : null
      if (relinked) {
        contact = await prisma.contact.findUnique({
          where: { chatId: chat.id },
          include: { chat: chatInclude() },
        })
      }
      if (!contact) {
        contact = await prisma.contact.create({
          data: {
            tenantId: req.tenantId,
            chatId: chat.id,
            phone,
            name: chat.contactName || null,
            source: 'chat',
          },
          include: { chat: chatInclude() },
        })
      }
    }

    res.json({ contact: contactToJson(contact) })
  } catch (e) {
    console.error('Get or create contact by chat error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── PUT /api/contacts/:id — edit all fields ───────────────────────────
router.put('/:id', ...rt, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10)
    if (Number.isNaN(id)) {
      return res.status(400).json({ error: 'Invalid contact ID' })
    }

    const existing = await prisma.contact.findFirst({ where: { id, tenantId: req.tenantId } })
    if (!existing) {
      return res.status(404).json({ error: 'Contact not found' })
    }

    const { name, phone, note, birthDate, gender, city } = req.body

    let normalized = existing.phone
    if (phone !== undefined && phone !== existing.phone) {
      if (phone) {
        const norm = normalizePhone(phone)
        if (!norm.valid) {
          return res.status(400).json({ error: `Nomor tidak valid: ${norm.reason}` })
        }
        normalized = norm.normalized
      } else {
        normalized = null
      }
    }

    const parsedBirth = birthDate === '' || birthDate === null || birthDate === undefined
      ? null
      : parseDateInput(birthDate)
    if (birthDate && parsedBirth === null) {
      return res.status(400).json({ error: 'Format tanggal lahir harus YYYY-MM-DD' })
    }
    const validGender = gender === undefined ? existing.gender : normalizeGender(gender)
    if (gender !== undefined && gender !== null && gender !== '' && validGender === null) {
      return res.status(400).json({ error: 'Gender harus male/female' })
    }

    const data = {
      name: name !== undefined ? (name || null) : existing.name,
      phone: normalized,
      note: note !== undefined ? (note || null) : existing.note,
      birthDate: birthDate === undefined ? existing.birthDate : parsedBirth,
      gender: validGender,
      city: city !== undefined ? (city || null) : existing.city,
    }

    const updated = await prisma.contact.update({
      where: { id },
      data,
      include: { chat: chatInclude() },
    })

    // v0.14.6 — sync nama manual ke display cache: chatlist & chat header baca
    // chat.contactName (denormalized). Tanpa ini edit nama gak pernah kelihatan
    // (lapor Kanaka 15:27). Nama manual = override otoritatif; null = kosongkan
    // (WA notify boleh isi ulang lewat guard contacts.upsert).
    if (updated.chatId) {
      await prisma.chat.updateMany({
        where: { id: updated.chatId },
        data: { contactName: updated.name },
      })
      broadcast.emitToTenant(req.tenantId, 'chat_update', { chatId: updated.chatId, contactName: updated.name })
    }

    // If phone was added/changed and there is no linked chat, try to link
    if (!updated.chatId && updated.phone) {
      const linked = await autoLinkContactChatByPhone(updated)
      return res.json({ contact: contactToJson(linked) })
    }

    res.json({ contact: contactToJson(updated) })
  } catch (e) {
    console.error('Update contact error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── DELETE /api/contacts/:id — admin only ─────────────────────────────
router.delete('/:id', ...rt, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10)
    if (Number.isNaN(id)) {
      return res.status(400).json({ error: 'Invalid contact ID' })
    }

    const existing = await prisma.contact.findFirst({ where: { id, tenantId: req.tenantId } })
    if (!existing) {
      return res.status(404).json({ error: 'Contact not found' })
    }

    await prisma.contact.delete({ where: { id } })
    res.json({ success: true })
  } catch (e) {
    console.error('Delete contact error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── GET /api/contacts/export — CSV download ──────────────────────────
// v0.13.4 — param tagId (ADMIN ONLY): filter kontak by tag (via ContactTag).
// Tanpa param → perilaku existing utuh (semua role, tanpa filter).
router.get('/export', ...rt, async (req, res) => {
  try {
    const where = { tenantId: req.tenantId }
    if (req.query.tagId !== undefined && req.query.tagId !== '') {
      if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin only' })
      }
      const tagId = parseInt(req.query.tagId, 10)
      if (!Number.isInteger(tagId) || tagId <= 0) {
        return res.status(400).json({ error: 'tagId tidak valid' })
      }
      const tag = await prisma.tag.findFirst({ where: { id: tagId, tenantId: req.tenantId } })
      if (!tag) {
        return res.status(404).json({ error: 'Tag tidak ditemukan' })
      }
      where.tags = { some: { tagId } }
    }
    const contacts = await prisma.contact.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: { chat: chatInclude() },
    })

    const header = 'name,phone,birth_date,gender,city,note,source,chat_id,last_active_at\n'
    const rows = contacts.map((c) => {
      const name = csvEscape(c.name || '')
      const phone = csvEscape(c.phone || '')
      const birth = csvEscape(formatDateLocal(c.birthDate))
      const gender = csvEscape(c.gender || '')
      const city = csvEscape(c.city || '')
      const note = csvEscape(c.note || '')
      const source = csvEscape(c.source || '')
      const chatId = csvEscape(c.chatId || '')
      const lastActive = csvEscape(formatDateLocal(c.chat?.lastMessageAt || null))
      return `${name},${phone},${birth},${gender},${city},${note},${source},${chatId},${lastActive}`
    })

    const csv = header + rows.join('\n')

    const filename = (req.query.tagId !== undefined && req.query.tagId !== '')
      ? `contacts-tag-${req.query.tagId}.csv`
      : 'contacts.csv'
    res.setHeader('Content-Type', 'text/csv')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.send(csv)
  } catch (e) {
    console.error('Contact export error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── POST /api/contacts/import — CSV upload ───────────────────────────
router.post('/import', ...rt, csvUpload.single('file'), async (req, res) => {
  let importJobRef = null
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No CSV file uploaded' })
    }

    const ext = req.file.originalname.split('.').pop().toLowerCase()
    if (ext !== 'csv' && !req.file.mimetype.includes('csv') && !req.file.mimetype.includes('text')) {
      return res.status(400).json({ error: 'File must be a CSV' })
    }

    const csvText = req.file.buffer.toString('utf-8')

    // v4.6.32 — parser CSV penuh (newline di dalam field ber-kutip).
    // v4.6.34 — FIX audit: deteksi delimiter & header TIDAK LAGI split baris
    // fisik lebih dulu. CSV tanpa header yang field pertamanya berisi newline
    // dalam kutip tadinya terbaca sebagai baris terpotong (jumlah kolom salah /
    // baris pertama salah dikira header karena kata "nama" di dalam catatan).
    // Sekarang: ambil record pertama secara RFC-aware → hitung delimiter di
    // luar kutip → parse penuh dengan delimiter itu.
    const firstRaw = firstRecordRaw(csvText)
    if (!firstRaw.trim()) {
      return res.status(400).json({ error: 'CSV file is empty' })
    }
    let semi = 0
    let comma = 0
    {
      let inQ = false
      for (let i = 0; i < firstRaw.length; i++) {
        const ch = firstRaw[i]
        if (ch === '"') {
          if (inQ && firstRaw[i + 1] === '"') { i++; continue }
          inQ = !inQ
        } else if (!inQ && ch === ';') semi++
        else if (!inQ && ch === ',') comma++
      }
    }
    const delimiter = semi > comma ? ';' : ','

    const records = parseCsvRecords(csvText, delimiter)
    if (records.length === 0) {
      return res.status(400).json({ error: 'CSV file is empty' })
    }
    // Header = record pertama hasil parser (bukan potongan baris fisik).
    // v4.6.34 — data-row guard: baris data yang kebetulan memuat kata "nama"
    // di kolom catatan TIDAK boleh dikira header (dulu ikut ter-skip).
    const records0 = records[0].map((h) => String(h).trim().toLowerCase())
    const firstLine = records0.join(delimiter)
    const hasHeaderName = records0.some((h) =>
      h === 'name' || h === 'phone' || h === 'nomor' || h === 'nama' ||
      h === 'nama lengkap' || h === 'no hp' || h === 'no. hp' || h === 'nomor hp' ||
      h === 'tanggal lahir' || h === 'birth_date' || h === 'birthdate')
    const looksLikePhoneRow = records0.some((f) => /^[+]?[0-9][0-9\s\-().]{7,}$/.test(f) && f.replace(/\D/g, '').length >= 8)
    let startIdx = 0
    let headers = []
    if (hasHeaderName || (!looksLikePhoneRow && (firstLine.includes('name') || firstLine.includes('phone') || firstLine.includes('nomor') || firstLine.includes('nama')))) {
      startIdx = 1
      headers = records0
    }
    // v4.6.32 — baris data = record CSV (bukan baris teks)
    const lines = records // array of array of field (record CSV penuh)

    const colIndex = (names) => {
      for (const name of names) {
        const idx = headers.findIndex((h) => h === name)
        if (idx >= 0) return idx
      }
      return -1
    }

    const nameCol = colIndex(['name', 'nama', 'full_name'])
    const phoneCol = colIndex(['phone', 'telepon', 'nomor', 'no', 'number', 'hp', 'wa', 'mobile'])
    const birthCol = colIndex(['birth_date', 'birthdate', 'dob', 'tanggal_lahir'])
    const genderCol = colIndex(['gender', 'sex', 'jenis_kelamin'])
    const cityCol = colIndex(['city', 'kota'])
    const noteCol = colIndex(['note', 'notes', 'catatan'])

    const errors = []
    let created = 0
    let updated = 0
    let skipped = 0
    const total = lines.length - startIdx
    const seenPhones = new Set()

    // v4.6.28 — job tracker: progress bar untuk import kontak
    const job = importJob.createJob({
      tenantId: req.tenantId,
      userId: req.user?.id || null,
      kind: 'contacts',
      totalChats: total,
      totalMessages: 0,
    })
    importJobRef = job
    const emitProgress = (snap) => broadcast.emitToTenant(req.tenantId, 'import_progress', snap)
    emitProgress(importJob.snapshot(job))
    let _lastEmit = 0
    let _rowsDone = 0
    // v4.6.28 — progress per baris (throttle 500ms), dipanggil juga di jalur skip
    const progressRow = (rowsDone) => {
      const t = Date.now()
      if (t - _lastEmit >= 500) {
        _lastEmit = t
        emitProgress({
          ...importJob.snapshot(job),
          doneChats: rowsDone,
          totalChats: total,
          percent: total ? Math.min(100, Math.round((rowsDone / total) * 100)) : 0,
          chatsCreated: created,
          messagesAdded: updated,
          messagesSkipped: skipped,
          errors: errors.length,
        })
      }
    }

    // v3.4 — kuota kontak: hitung NEW rows yang akan dibuat vs sisa kuota SEBELUM commit
    // (dedup: baris baru = nama/phone valid, belum ada di DB, belum duplikat dalam CSV)
    const quota = await plans.checkContactQuota(req.tenantId)
    if (quota.max != null) {
      const existingPhones = new Set(
        (await prisma.contact.findMany({ where: { tenantId: req.tenantId }, select: { phone: true } }))
          .map((c) => c.phone)
          .filter(Boolean)
      )
      let newCount = 0
      // v4.6.31 — FIX: loop pra-hitung kuota memakai Set SENDIRI.
      // Sebelumnya ia memakai `seenPhones` yang juga dipakai loop import di bawah
      // → setiap phone masuk ke seenPhones di sini, lalu loop import menganggap
      // SEMUA baris sebagai "Duplikat nomor dalam file" → created=0, break setelah
      // 10 error, progress 0% lalu lonceng bilang 100% (selesai).
      const countedPhones = new Set()
      for (let i = startIdx; i < lines.length; i++) {
        const cols = lines[i].map((c) => String(c).trim())
        const name = nameCol >= 0 ? (cols[nameCol] || '') : ''
        const phoneRaw = phoneCol >= 0 ? (cols[phoneCol] || '') : ''
        const phoneNorm = normalizePhone(phoneRaw)
        const phone = phoneNorm.valid ? phoneNorm.normalized : null
        if (!name && !phone) continue
        if (phone && (countedPhones.has(phone) || existingPhones.has(phone))) continue
        if (phone) countedPhones.add(phone)
        newCount++
      }
      if (quota.count + newCount > quota.max) {
        const sisa = Math.max(0, quota.max - quota.count)
        const quotaMsg = `Kuota kontak tidak cukup: import ini butuh ${Number(newCount).toLocaleString('id-ID')} kontak baru, sisa kuota ${Number(sisa).toLocaleString('id-ID')} (${Number(quota.count).toLocaleString('id-ID')}/${Number(quota.max).toLocaleString('id-ID')}). Hubungi admin platform untuk upgrade paket.`
        // v4.6.34 — job yang sudah dibuat harus DITUTUP gagal; dulu 403
        // meninggalkan job 'running' selamanya (panel progres & lonceng nyangkut).
        importJob.failJob(job.id, quotaMsg)
        emitProgress({ ...importJob.snapshot(job), status: 'failed', errorMessage: quotaMsg })
        return res.status(403).json({ error: quotaMsg })
      }
    }

    for (let i = startIdx; i < lines.length; i++) {
      const lineNo = i + 1
      const cols = lines[i].map((c) => String(c).trim())
      const name = nameCol >= 0 ? (cols[nameCol] || '') : ''
      const phoneRaw = phoneCol >= 0 ? (cols[phoneCol] || '') : ''
      const phoneNorm = normalizePhone(phoneRaw)
      const phone = phoneNorm.valid ? phoneNorm.normalized : null

      if (!name && !phone) {
        skipped++
        progressRow(i - startIdx + 1)
        continue
      }

      // Duplicate phone within the CSV
      if (phone && seenPhones.has(phone)) {
        skipped++
        errors.push({ line: lineNo, message: `Duplikat nomor dalam file: ${phoneRaw}` })
        if (errors.length >= 10) break
        progressRow(i - startIdx + 1)
        continue
      }
      if (phone) seenPhones.add(phone)

      // Validate optional fields
      const birthInput = birthCol >= 0 ? cols[birthCol] : ''
      const birthDate = birthInput ? parseDateInput(birthInput) : null
      if (birthInput && birthDate === null) {
        errors.push({ line: lineNo, message: `Format tanggal lahir tidak valid: ${birthInput}` })
        skipped++
        if (errors.length >= 10) break
        progressRow(i - startIdx + 1)
        continue
      }

      const genderInput = genderCol >= 0 ? cols[genderCol] : ''
      const gender = normalizeGender(genderInput)
      if (genderInput && !gender) {
        errors.push({ line: lineNo, message: `Gender tidak valid: ${genderInput}` })
        skipped++
        if (errors.length >= 10) break
        progressRow(i - startIdx + 1)
        continue
      }

      const city = cityCol >= 0 ? (cols[cityCol] || null) : null
      const note = noteCol >= 0 ? (cols[noteCol] || null) : null

      // Try update by existing phone (tenant-scoped)
      const existing = phone ? await findExistingContactByPhone(req.tenantId, phone) : null
      if (existing) {
        const data = {}
        if (name && !existing.name) data.name = name
        if (birthDate && !existing.birthDate) data.birthDate = birthDate
        if (gender && !existing.gender) data.gender = gender
        if (city && !existing.city) data.city = city
        if (note && !existing.note) data.note = note

        if (Object.keys(data).length === 0) {
          skipped++
        } else {
          await prisma.contact.update({ where: { id: existing.id }, data })
          updated++
        }
        progressRow(i - startIdx + 1)
        continue
      }

      // Try link to existing chat by phone (tenant-scoped)
      let chatId = null
      if (phone) {
        const chat = await findChatByPhone(req.tenantId, phone)
        if (chat) chatId = chat.id
      }

      await prisma.contact.create({
        data: {
          tenantId: req.tenantId,
          name: name || null,
          phone,
          chatId,
          birthDate,
          gender,
          city,
          note,
          source: 'import',
        },
      })
      created++
      progressRow(i - startIdx + 1)
    }

    // v4.6.28 — job selesai
    importJob.finishJob(job.id, {})
    emitProgress({ ...importJob.snapshot(job), status: 'done', percent: 100, doneChats: total, totalChats: total,
      chatsCreated: created, messagesAdded: updated, messagesSkipped: skipped, errors: errors.length })

    res.json({ created, updated, skipped, total, errors, jobId: job.id })
  } catch (e) {
    console.error('Import contacts error:', e)
    // v4.6.34 — jangan tinggalkan job 'running' kalau import meledak di tengah.
    if (importJobRef) {
      try {
        importJob.failJob(importJobRef.id, e.message)
        broadcast.emitToTenant(req.tenantId, 'import_progress', {
          ...importJob.snapshot(importJobRef),
          status: 'failed',
          errorMessage: String(e.message || 'Gagal').slice(0, 500),
        })
      } catch (_) {}
    }
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ─── POST /api/contacts/:id/open — chat again ────────────────────────
// v3.9.2 K1-A (D.10): default slot-0; UI boleh kirim body { numberSlot } utk
// start chat via slot lain (chat terpisah per slot — cari slot itu dulu).──
router.post('/:id/open', ...rt, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10)
    if (Number.isNaN(id)) {
      return res.status(400).json({ error: 'Invalid contact ID' })
    }

    const contact = await prisma.contact.findFirst({
      where: { id, tenantId: req.tenantId },
      include: { chat: chatInclude() },
    })
    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' })
    }

    // v0.1.25 — CS klik "Chat" di Kontak = klaim eksplisit chat open+unassigned.
    // Tanpa ini, GET /api/chats/:id menolak CS utk chat unassigned (isolasi v0.1.21)
    // → detail gak kebuka. Semantik sama dengan take-next, tapi inisiatif dari Kontak.
    // v0.5.0 — auto-claim HANYA untuk role cs. Admin manual via Take; relay
    // tidak boleh klaim sama sekali (chat relay hanya lewat transfer).
    // v0.15.2 — admin kini ikut auto-claim (permintaan owner: klik Chat dari
    // halaman Kontak harus langsung jadi chat-nya, konsisten dgn CS — aneh
    // kalau chat yang dia inisiasi malah masuk Unassigned). Relay TETAP
    // tidak boleh klaim (chat relay hanya lewat transfer).
    const claimIfUnassigned = async (ch) => {
      if ((req.user.role !== 'cs' && req.user.role !== 'admin') || ch.assignedToId) return ch
      const claimed = await prisma.chat.updateMany({
        where: { id: ch.id, tenantId: req.tenantId, assignedToId: null, status: 'open' },
        data: {
          assignedToId: req.user.id,
          lastAssignedAt: new Date(),
          queuedAt: null,
          ...(ch.firstAssignedAt ? {} : { firstAssignedAt: new Date() }),
        },
      })
      if (claimed.count === 1) {
        await prisma.chatEvent.create({ data: { tenantId: req.tenantId, chatId: ch.id, userId: req.user.id, type: 'assigned' } })
        broadcast.emitToTenant(req.tenantId, 'chat_update', { chatId: ch.id, assignedTo: { id: req.user.id, username: req.user.username } })
        queue.emitQueueUpdate(req.tenantId)
        console.log(`[Contacts] ${req.user.username} mengklaim chat dari Kontak: chat=${ch.id} (tenant ${req.tenantId})`)
      }
      return prisma.chat.findFirst({ where: { id: ch.id, tenantId: req.tenantId }, include: CHAT_FETCH_INCLUDE })
    }

    // v3.9.2 K1-A (D.10) — target slot: body.numberSlot (0..2) atau default slot-0.
    // v3.9.3 fix LOW-1 — numberSlot invalid eksplisit → 400 (bukan silent-fallback slot-0).
    const reqSlotRaw = Number(req.body?.numberSlot)
    if (req.body?.numberSlot !== undefined && req.body?.numberSlot !== null && (!Number.isFinite(reqSlotRaw) || reqSlotRaw < 0 || reqSlotRaw > 2)) {
      return res.status(400).json({ error: 'numberSlot harus 0..2 (atau kosong utk default slot-0)' })
    }
    const openSlot = Number.isFinite(reqSlotRaw) && reqSlotRaw >= 0 && reqSlotRaw <= 2 ? Math.trunc(reqSlotRaw) : 0

    // Existing linked chat
    // v3.9.2 K1-A — bila caller minta slot LAIN dari primary: cari/create chat di
    // slot itu (chat terpisah per slot), JANGAN selalu balikin chat primary.
    if (contact.chatId && contact.chat && openSlot === (Number(contact.chat.numberSlot) || 0)) {
      let chat = contact.chat
      if (chat.status === 'resolved') {
        // v4.6.12 pending (reopen consistency fix, spec §4): sebelum reopen
        // lepas dulu assignment lama — konsisten dengan auto-reopen inbound
        // (src/wa/pool.js ~1758: resolved → open + assignedToId:null + queue).
        // "resolved = chat bebas, initiate = pindah agent": tanpa unbind,
        // claimIfUnassigned di bawah tidak meng-claim (assignedTo lama nyangkut)
        // → corner case "open tapi label CS lama". Meta jejak: previousAssigneeId.
        const previousAssigneeId = chat.assignedToId || null
        const reopenedCount = (chat.reopenedCount || 0) + 1
        chat = await prisma.chat.update({
          where: { id: chat.id },
          data: { status: 'open', resolvedAt: null, reopenedCount, assignedToId: null },
          include: CHAT_FETCH_INCLUDE,
        })
        await prisma.chatEvent.create({
          data: { tenantId: req.tenantId, chatId: chat.id, userId: req.user.id, type: 'reopened' },
        })
        if (previousAssigneeId) {
          // Audit trail (§4 — "meta previousAssigneeId untuk jejak audit"):
          // SystemLog module 'chat' — ChatEvent model tak punya kolom meta JSON.
          systemLog.logInfo(`[Contacts] reopen start-chat unbind assignment lama: chat=${chat.id} previousAssigneeId=${previousAssigneeId} by @${req.user.username}`, {
            tenantId: req.tenantId,
            module: 'chat',
            meta: { chatId: chat.id, previousAssigneeId, reopenedCount, initiatedBy: req.user.id },
          })
        }
        broadcast.emitToTenant(req.tenantId, 'chat_update', { chatId: chat.id, status: 'open', resolvedAt: null, assignedTo: null })
      }
      // v0.1.25 — klaim bila CS + masih unassigned
      chat = await claimIfUnassigned(chat)
      return res.json({ chat: {
        id: chat.id,
        status: chat.status,
        lastMessageAt: chat.lastMessageAt,
        unreadCount: chat.unreadCount,
        assignedTo: chat.assignedTo,
        tags: chat.tags,
        numberSlot: chat.numberSlot || 0, // v3.9.2 K1-A — slot chat primary
        contactName: contact.name,
        contactPhone: contact.phone,
      } })
    }

    if (!contact.phone) {
      return res.status(400).json({ error: 'Nomor kontak tidak diketahui (LID belum resolved)' })
    }

    const phoneNorm = normalizePhone(contact.phone)
    if (!phoneNorm.valid) {
      return res.status(400).json({ error: 'Nomor kontak tidak valid' })
    }

    const jid = `${phoneNorm.normalized}@s.whatsapp.net`
    // v3.5 §4 — cek dua arah sebelum create: waJid → phoneJid → lidJid
    // (chat LID yang mapping-nya sudah ke nomor ini = chat yang sama, bukan duplikat).
    // v3.9.2 K1-A — scoped ke slot target: slot beda = chat beda.
    let chat = await findChatByAnyJid(req.tenantId, jid, openSlot)
    if (chat) {
      chat = await prisma.chat.findFirst({ where: { id: chat.id, tenantId: req.tenantId }, include: CHAT_FETCH_INCLUDE })
    }

    if (!chat) {
      chat = await prisma.chat.create({
        data: {
          tenantId: req.tenantId,
          waJid: jid,
          contactPhone: phoneNorm.normalized,
          contactName: contact.name || null,
          phoneJid: jid,
          numberSlot: openSlot, // v3.9.2 K1-A — chat start-chat milik slot target
          lastMessageAt: new Date(),
        },
        include: CHAT_FETCH_INCLUDE,
      })
    }

    if (!contact.chatId || contact.chatId !== chat.id) {
      // v3.7 — ANTI-DOBEL: kontak orphan (mis. hasil "Hapus Chat" mode keep)
      // yang di-start chat lagi → re-link ke chat existing/baru by phone,
      // BUKAN biarkan orphan + bikin kontak dobel di jalur WA masuk nanti.
      // v3.9.2 K1-A (C.8) — kontak existing dgn chat lain (slot lain) juga ikut:
      // chat yang dibuka sekarang = PRIMARY (terakhir aktif). relinkOrphanContact
      // cuma pegang orphan (chatId=null); kontak ber-owner lewat fallback updateMany
      // race-safe by id (chatId sudah null/kontak ini → aman ditimpa; unique chatId
      // milik kontak lain → race → biarkan orphan, log).
      const relinked = await relinkOrphanContact(req.tenantId, contact.phone, chat.id, contact.name)
      if (!relinked) {
        try {
          await prisma.contact.updateMany({ where: { id: contact.id, tenantId: req.tenantId }, data: { chatId: chat.id } })
        } catch (e) {
          // Unique chatId milik kontak lain (race) — JANGAN 500;
          // kontak biarkan orphan, chat tetap dibuka (log utk observer).
          console.error('[Contacts] re-link fallback chatId dilewati (unique):', e.message)
        }
      }
    }

    if (chat.status === 'resolved') {
      // v4.6.12 pending (reopen consistency fix, spec §4) — branch findChatByAnyJid:
      // SAMA pattern dengan branch linked-chat di atas — UNBIND dulu
      // (assignedToId:null, resolvedAt:null, reopenedCount+1, event 'reopened'
      // + meta previousAssigneeId) → barulah claimIfUnassigned meng-claim ke
      // initiator (bila CS/admin → net effect: open milik initiator B).
      const previousAssigneeId = chat.assignedToId || null
      const reopenedCount = (chat.reopenedCount || 0) + 1
      chat = await prisma.chat.update({
        where: { id: chat.id },
        data: { status: 'open', resolvedAt: null, reopenedCount, assignedToId: null },
        include: CHAT_FETCH_INCLUDE,
      })
      await prisma.chatEvent.create({
        data: { tenantId: req.tenantId, chatId: chat.id, userId: req.user.id, type: 'reopened' },
      })
      if (previousAssigneeId) {
        systemLog.logInfo(`[Contacts] reopen start-chat unbind assignment lama: chat=${chat.id} previousAssigneeId=${previousAssigneeId} by @${req.user.username}`, {
          tenantId: req.tenantId,
          module: 'chat',
          meta: { chatId: chat.id, previousAssigneeId, reopenedCount, initiatedBy: req.user.id },
        })
      }
      broadcast.emitToTenant(req.tenantId, 'chat_update', { chatId: chat.id, status: 'open', resolvedAt: null, assignedTo: null })
    }

    // v0.1.25 — klaim bila CS + masih unassigned
    chat = await claimIfUnassigned(chat)

    res.json({ chat: {
      id: chat.id,
      status: chat.status,
      lastMessageAt: chat.lastMessageAt,
      unreadCount: chat.unreadCount,
      assignedTo: chat.assignedTo,
      tags: chat.tags,
      numberSlot: chat.numberSlot || 0, // v3.9.2 K1-A — slot chat start-chat
      contactName: contact.name,
      contactPhone: contact.phone,
    } })
  } catch (e) {
    console.error('Open chat from contact error:', e)
    res.status(500).json({ error: 'Internal server error' })
  }
})

module.exports = { router, normalizePhone, _firstRecordRaw: firstRecordRaw }
