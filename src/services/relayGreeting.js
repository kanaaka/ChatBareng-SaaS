/**
 * v4.6.39 — Sapaan Cabang (Relay Greeting).
 *
 * Config greeting PER AKUN RELAY (RelayGreetingConfig.userId @unique).
 * Hanya dikirim saat chat di-assign OTOMATIS via Menu Gateway (assignChatToAgent) —
 * transfer/assign manual TIDAK memanggil fungsi di sini (otomatis bypass).
 * Default OFF (enabled=false) → zero behavior change.
 *
 * Aturan:
 * - Hanya role 'relay' (Cabang) yang punya config ini (route PUT menolak role lain).
 * - Satu chat = satu greeting (marker Chat.relayGreetedAt, tidak berbagi kuota dengan
 *   lastAutoGreetDate / lastAutoOutDate milik tenant-level AutoReply).
 * - Dalam jam kerja cabang → greetText; luar jam + outsideEnabled → outsideText.
 * - Outbox dikirim lewat sendAutoMessage pola menuGateway (senderId=null, isAuto=true).
 */
const prisma = require('../prisma')
const broadcast = require('../socket/broadcast')
const { encryptText, decryptTextSafe } = require('./textCrypto')
const { isOutsideHours: isOutsideCfg, wibDateString } = require('./autoReply')

const SENDER_NAME = 'Auto Reply'
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_TEXT_LEN = 1000

const DEFAULTS = {
  enabled: false,
  greetText: 'Halo! Ada yang bisa kami bantu? 😊',
  outsideEnabled: false,
  outsideText: 'Halo! Mohon maaf, saat ini kami sedang tutup. Pesan Anda akan kami balas saat jam buka. Terima kasih! 🙏',
  monFriEnabled: true, monFriStart: '08:00', monFriEnd: '17:00',
  satEnabled: true, satStart: '08:00', satEnd: '17:00',
  sunEnabled: true, sunStart: '08:00', sunEnd: '17:00',
}

/** Ambil config greeting milik satu user (tanpa create — null = belum pernah disimpan). */
async function getConfig(userId) {
  const row = await prisma.relayGreetingConfig.findUnique({ where: { userId: Number(userId) } })
  return row || null
}

/** Config efektif (row + default) untuk dikirim ke frontend. */
async function getConfigEffective(userId) {
  const row = await getConfig(userId)
  return { ...DEFAULTS, ...(row || {}), exists: !!row, userId: Number(userId) }
}

function personalize(text, contactName) {
  if (contactName && String(contactName).trim()) return String(text).replace(/\{name\}/g, contactName)
  return String(text).replace(/\{name\}/g, '')
}

/**
 * Kirim satu pesan auto (pola menuGateway.sendAutoMessage: senderId=null, isAuto=true,
 * tidak dihitung first-response CS).
 */
async function sendAuto(chat, text) {
  const chatId = chat.id
  const tenantId = chat.tenantId
  const finalText = personalize(text, chat.contactName)
  if (!String(finalText || '').trim()) return false
  try {
    const wa = require('../wa/pool')
    await wa.sendMessageForTenant(tenantId, require('../utils/chatJid').resolveChatJid(chat) || chat.waJid, finalText, { slot: Number(chat.numberSlot) || 0 })
  } catch (sendErr) {
    console.error(`[RelayGreeting] send gagal chat=${chatId} (tenant ${tenantId}):`, sendErr.message)
    return false
  }
  const dbMsg = await prisma.message.create({
    data: {
      tenantId, chatId, direction: 'out',
      content: encryptText(finalText),
      senderName: SENDER_NAME, senderId: null, isAuto: true,
      timestamp: new Date(), status: 'sent',
    },
  })
  broadcast.emitToTenant(tenantId, 'new_message', { chatId, assignedToId: chat.assignedToId || null, status: 'open', message: { ...dbMsg, content: decryptTextSafe(dbMsg.content) } })
  broadcast.emitToTenant(tenantId, 'chat_update', { chatId, lastMessage: finalText, lastMessageAt: dbMsg.timestamp })
  return true
}

/**
 * Dipanggil SETELAH assign otomatis via Menu Gateway. Non-fatal — kegagalan apa pun
 * tidak boleh menggagalkan assign (trade-off: greeting cuma "nice to have").
 *
 * @param {object} chat  - row Chat (minimal id, tenantId, numberSlot, waJid, contactName, assignedToId)
 * @param {number} userId - agent tujuan assign (relay)
 * @returns {Promise<{sent:boolean, reason?:string}>}
 */
async function maybeSendRelayGreeting(chat, userId) {
  try {
    if (!chat || !chat.id) return { sent: false, reason: 'no_chat' }
    const user = await prisma.user.findFirst({
      where: { id: Number(userId), tenantId: chat.tenantId, status: 'active' },
      select: { id: true, role: true, username: true },
    })
    if (!user) return { sent: false, reason: 'user_not_found' }
    if (user.role !== 'relay') return { sent: false, reason: 'not_relay' } // hanya Cabang

    const cfg = await getConfig(user.id)
    if (!cfg || !cfg.enabled) return { sent: false, reason: 'disabled' }

    // Satu chat = satu greeting (klaim atomik marker)
    const claim = await prisma.chat.updateMany({
      where: { id: chat.id, tenantId: chat.tenantId, relayGreetedAt: null },
      data: { relayGreetedAt: new Date() },
    })
    if (claim.count === 0) return { sent: false, reason: 'already_greeted' }

    const now = new Date()
    const outside = isOutsideCfg(cfg, now)
    let text = cfg.greetText
    if (outside && cfg.outsideEnabled && String(cfg.outsideText || '').trim()) text = cfg.outsideText

    const sent = await sendAuto(chat, text)
    if (!sent) {
      // gagal kirim → revert marker supaya bisa dicoba chat berikutnya
      await prisma.chat.updateMany({ where: { id: chat.id, tenantId: chat.tenantId }, data: { relayGreetedAt: null } }).catch(() => {})
      return { sent: false, reason: 'send_failed' }
    }
    console.log(`[RelayGreeting] terkirim chat=${chat.id} → @${user.username} (${outside ? 'outside-hours' : 'in-hours'})`)
    return { sent: true, outside }
  } catch (e) {
    console.error('[RelayGreeting] maybeSendRelayGreeting error (non-fatal):', e.message)
    return { sent: false, reason: 'error' }
  }
}

module.exports = { getConfig, getConfigEffective, maybeSendRelayGreeting, DEFAULTS, TIME_RE, MAX_TEXT_LEN }
