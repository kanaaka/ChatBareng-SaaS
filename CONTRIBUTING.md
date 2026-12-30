# Contributing — aturan wajib (khususnya: data pribadi)

Repo ini **publik**. Semua yang ditulis di commit message, CHANGELOG, release notes,
nama branch, nama file, komentar kode, dan issue/PR akan terlihat siapa pun (dan
terindeks mesin pencari / arscive git selamanya).

## 🚫 Data pribadi — JANGAN pernah ditulis

Dilarang keras memasukkan ke repo (termasuk commit message, CHANGELOG, release
notes, nama branch, nama file, komentar, test fixture):

| Jenis | Contoh terlarang | Ganti dengan |
|---|---|---|
| Nama tenant / klien | 「nama klinik」, 「nama perusahaan」 | `tenant A`, `tenant B`, atau "sebuah tenant" |
| Nama pelanggan / kontak | 「nama orang」 | `pelanggan` / "satu pelanggan" |
| Nama CS / staf | 「nama staf」 | `CS` / `agent` |
| Nomor telepon / WA | `6281234567890` | masking: `6281****890` (atau hilangkan) |
| JID WhatsApp | `6281234...@s.whatsapp.net`, `...@lid`, `...@g.us`, `...@newsletter` | `****@s.whatsapp.net` (prefix 4 digit + `****`) |
| Message id / waMessageId | `3EB0...`, panjang hex | `***` |
| API key / token / password | `cbk_live_...`, `sk-...` | `cbk_live_***` |
| Alamat / lokasi spesifik | 「nama jalan / cabang」 | `cabang-tujuan` / "cabang X" |

### Cara menulis yang benar

```
❌  Lapor Kanaka: chat Budi (6281395012426, tenant Klinik Sehat) 10:31 —
    2 gambar gagal diunduh
✅  Lapor Kanaka: chat pelanggan (6281****426, tenant A) 10:31 —
    2 gambar gagal diunduh
```

```
❌  PDF Titania (msg 81302) gagal di-download
✅  PDF pelanggan (msg 81302) gagal di-download
```

Kalau butuh menyebut konteks "tenant yang mana": pakai label netral (`tenant A`)
konsisten di satu entri — **jangan** nama aslinya. Lebih baik lagi tanpa nama sama
sekali: "laporan user: …".

## ✅ Yang boleh ditulis

- Versi, nomor rilis, tanggal, hash commit, nama file/fungsi/endpoint.
- ID internal non-pribadi: `chatId`, `messageId` numerik, `tenantId` numerik
  (bukan nama tenant).
- Ringkasan gejala teknis: "media gagal diunduh (fetch failed)", log error generik.
- Angka agregat: "39 dari 8.132 media".

## Sebelum commit / push (checklist)

1. `git diff` → cek tidak ada nama tenant/pelanggan/nomor/JID/key yang baru masuk.
2. Commit message + CHANGELOG: pakai bahasa netral; kalau menyebut laporan,
   tulis "laporan user" / "tenant A" — bukan nama.
3. Test fixture: pakai nomor dummy (`6280000000000`), nama dummy (`Pelanggan 1`).
4. Screenshot QA: jangan commit tangkapan layar berisi nomor/nama asli.
5. Kalau tidak sengaja masuk → **perbaiki sebelum push** (rebase/amend lokal);
   kalau sudah ter-push, beri tahu owner — redaksi di commit baru **tidak**
   menghapusnya dari history (butuh rewrite history).

## Kenapa aturan ini ada

Repo ini public dan pernah (2026-12-30) memuat data pribadi di CHANGELOG
(nama pelanggan, nomor HP, nama tenant). Itu tidak boleh terulang. Aturan ini
berlaku untuk manusia maupun agen/AI yang membantu commit ke repo ini.
