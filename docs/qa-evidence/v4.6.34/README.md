# Bukti QA — v4.6.28–v4.6.35

Rilis gabungan 8 patch line di atas `main` IT `v4.6.27` (5f1ba9f): v4.6.28 → v4.6.35. Semua angka di
bawah diambil dari produksi (VPS `chat.brandcommplayground.cloud` / `wa.labparahita.co.id`
setara) atau dari suite tes lokal yang dijalankan ulang sebelum commit.

## 1. Fix tuli slot-1 (v4.6.30) — terverifikasi ±27 jam di produksi

Deploy v4.6.30: 15 Des 2026 20:41 UTC (16 Des 03:41 WIB). Log diambil 17 Des 2026
06:55 WIB (23:55 UTC) — total 12.014 baris `journalctl -u chatbareng` sejak deploy.

| Metrik | Nilai |
| --- | --- |
| `stream:error` dengan `ack class=status` | **0** |
| `stream:error` total (503/515/ack class message) | 18 |
| `ack <status>` terkirim | **1.778** |
| — slot-0 tenant-1 | 8 |
| — slot-1 tenant-1 | **412** |
| — tenant-2 | 1.358 |
| `Connected sebagai` | 32 |
| `Connection closed` status 500 | 7 (semua slot-0 tenant-1; **0** untuk slot-1) |
| `Connection closed` slot-1 | 7 (3× 428, 4× 503 — bukan ack class=status) |

Sebelum patch, siklus 50 menit berulang: 335 kejadian / 16 hari (issue Baileys #2858).
Sesudah patch: nol siklus `ack class=status`.

Inbound nyata sesudah boot v4.6.33 (16 Des 03:54:28 UTC → 17 Des 06:55 WIB):

| Slot | Inbound | Waktu terakhir |
| --- | --- | --- |
| slot-0 | 131 | 17 Des 06:33 WIB |
| slot-1 | **124** | 17 Des 06:21 WIB |

## 2. Import kontak CSV (v4.6.31/32) — data tenant Mazaya (tenant 2)

- Sebelum: `created=0`, error ke-10 di baris 573, progres nyangkut 0%, lonceng 100%.
- Sesudah (pada file `/tmp/mz.csv`, 4.004 record): `created 3434, skipped 570, errors 2`.
- DB tenant 2: **5.270 kontak** (5.217 dengan phone, 5.217 distinct phone) — naik dari
  4.004 (2 import) + 10 dari chat.
- Re-run idempoten: `created 40, skipped 3964`.

## 3. Tab Resolved kedip (v4.6.33) — bukti nginx

Spike 16 Des 09:01–09:02 UTC (clear-queue 1.632 chat):

- `GET /api/chats` mencapai **1.310 request / 2 menit**, puncak **219/detik**
  (09:02:4) dari satu klien (118.99.68.131), semua 200/304.
- Sesudah deploy v4.6.33 (16 Des 03:54 UTC, 10:54 WIB): 16 Des 09:00–09:05 UTC masih
  terjadi batch `[BatchResolve]` (100 + 100 + 42) oleh user `fina`; total
  `/api/chats` 16 Des 09:xx = 1.335 (puncak 1.044 di menit 09:02). **Ini terjadi
  SEBELUM halaman itu reload** — build lama masih ter-cache di browser klien
  (`Dashboard-BC1cKLe7.js` di-serve 304). Tidak ada bukti regresi kode; UI lama
  yang belum refresh.

## 4. Suite tes

```
node --test tests/*.test.js
ℹ tests 58
ℹ pass 58
ℹ fail 0
```

Termasuk `tests/v4634-security-followups.test.js` (15 kasus: temuan audit r1 + r2).

## 5. Audit independen r1 (dua model, read-only)

| Reviewer | Model | Verdict | Temuan | Tindakan |
| --- | --- | --- | --- | --- |
| Gemini 4 Argon | `opengo/gemini-4-argon` | GO-WITH-NOTES | 5 MEDIUM/LOW (CSV header split, users PUT username, tokenVersion fallback + `?token=` routes, job fail, lockout map) | Semua diperbaiki di v4.6.34 |
| Claude Haiku 5.5 | `opengo/claude-haiku-5-5` | NO-GO | 2 HIGH (change-password `_resetAll` menghapus jti semua user; `isTokenVersionStale` return false utk token lama) + 2 MEDIUM + 1 LOW | Semua diperbaiki di v4.6.34 |
| Kimi K3.1 Pro | `ollama/kimi-k3.1-pro:cloud` | (429 saat review) | — | Diganti Haiku sesuai skill |

Temuan konvergen kedua model: `isTokenVersionStale` bypass token lama, `loginLockout`
Map tanpa sweep, job import tidak ditutup saat gagal.


## 6. Audit independen r2 (follow-up v4.6.35)

| Reviewer | Model | Verdict | Temuan | Tindakan |
| --- | --- | --- | --- | --- |
| Gemini 4 Argon | `opengo/gemini-4-argon` | GO-WITH-NOTES | 3 LOW: token impersonasi tanpa `tokenVersion`, socket `async connection` (event window), `DELETE user` tanpa invalidasi cache | Diperbaiki di v4.6.35 |
| Claude Haiku 5.5 | `opengo/claude-haiku-5-5` | NO-GO | 1 HIGH (impersonation token tanpa `tokenVersion` → ditolak bila `tokenVersion > 0`) + 2 MEDIUM (CSV diawali newline → 400; socket auth async window) + 1 LOW (tests regex) | Diperbaiki di v4.6.35 |

Perbaikan v4.6.35: payload `signShortToken` membawa `tokenVersion` superadmin (DB);
`firstRecordRaw` melewati baris kosong di awal (diekspor `_firstRecordRaw` untuk uji
perilaku); verifikasi token dipindah ke `io.use()` (handler `connection` sinkron,
`socket.data.authUser`); `DELETE /api/users/:id` memanggil `invalidateVersionCache(id)`.
