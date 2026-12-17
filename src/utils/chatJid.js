// v4.6.36 — resolveChatJid: JID kirim yang valid dari row Chat.
//
// Latar (insiden 2026-12-17, tenant Mazaya): import history dari server lama
// menyimpan Chat.waJid berupa angka polos (chatId lama / Int id) — tanpa "@".
// Semua jalur kirim memakai chat.waJid mentah → Baileys 7.0.0-rc14 memanggil
// jidDecode(jid) → `undefined` → throw "Cannot destructure property 'user' of
// 'jidDecode(...)' as it is undefined" → pesan tersimpan status 'failed' dan
// tidak pernah terkirim (teks, gambar, dokumen).
//
// Helper ini memilih JID yang benar dari kolom yang ada:
//   1. waJid yang sudah ber-domain (@lid/@s.whatsapp.net/@g.us) → pakai.
//   2. phoneJid (@s.whatsapp.net) → pakai.
//   3. lidJid (@lid) → pakai.
//   4. contactPhone: 62xxx → 62xxx@s.whatsapp.net; digit lain (LID) → <digits>@lid.
//   5. terakhir: <waJid>@s.whatsapp.net bila angka pendek (fallback numerik lama).

function isJid(v) {
  return typeof v === 'string' && v.includes('@') && /^[\d-]+@(?:s\.whatsapp\.net|lid|g\.us|newsletter)$/.test(v)
}

function resolveChatJid(chat) {
  if (!chat) return null
  if (isJid(chat.waJid)) return chat.waJid
  if (isJid(chat.phoneJid)) return chat.phoneJid
  if (isJid(chat.lidJid)) return chat.lidJid
  let digits = String(chat.contactPhone || chat.contactPhone === 0 ? chat.contactPhone : '').replace(/\D/g, '')
  if (!digits) digits = String(chat.waJid || '').replace(/\D/g, '')
  if (digits) {
    if (digits.startsWith('0')) digits = '62' + digits.slice(1)
    if (digits.startsWith('62')) return `${digits}@s.whatsapp.net`
    if (digits.length >= 10) return `${digits}@lid`
    return `${digits}@s.whatsapp.net`
  }
  if (chat.waJid) return `${String(chat.waJid)}@s.whatsapp.net`
  return null
}

module.exports = { resolveChatJid, isJid }
