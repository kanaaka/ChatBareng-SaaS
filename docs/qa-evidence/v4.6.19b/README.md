# Bukti QA — v4.6.19b

Tangkapan layar dari build lokal yang bersih dari `main` (setelah merge #22),
dijalankan di browser sungguhan lewat CDP, **tanpa login dan tanpa token** —
persis kondisi yang akan dialami reviewer Meta.

Semua gambar diambil dari `http://127.0.0.1:5212` (server SPA lokal yang menyajikan
`frontend/public/` hasil `npm run build`).

## `BUG-tag-strong-bocor.png`

Kondisi SEBELUM perbaikan. Paragraf dirender dengan `{{ p }}` (interpolasi teks)
padahal isinya mengandung `<strong>`, sehingga tag muncul sebagai teks mentah:

```
leaksRawStrong: true
leakSample: "In line with Meta Developer Policies, we do <strong>not</strong> use ..."
```

Reviewer Meta akan melihat `<strong>not</strong>` tercetak apa adanya di halaman.

## `privacy-lulus-lokal.png`

Sesudah perbaikan. `/privacy` — 13 seksi, 4.941 karakter teks, 8 `<strong>` ter-render,
tidak ada tag mentah, tidak ada form login, URL tidak redirect.

## `data-deletion-lulus-lokal.png`

Sesudah perbaikan. `/data-deletion` — 6 seksi, 2.392 karakter teks, 3 `<strong>` ter-render,
tombol kontak aktif.

## Ringkasan assertion — 22/22 PASS

| Assertion | /privacy | /data-deletion |
|---|---|---|
| tidak ada tag HTML mentah di teks | PASS | PASS |
| konten penuh | 4.941 char | 2.392 char |
| `<strong>` ter-render | 8 | 3 |
| tanpa form login | PASS | PASS |
| URL tidak redirect | PASS | PASS |
| entitas `PT Cita Mulia` | PASS | PASS |
| email `medical@labparahita.com` | PASS | PASS |
| pernyataan larangan iklan/profiling | PASS | PASS |
| judul ikut toggle EN→ID | PASS | PASS |
| `documentElement.lang` ikut toggle | PASS | PASS |
| versi bahasa lain juga bersih | PASS | PASS |

## Catatan produksi (BUKAN bug kode)

Saat PR ini dibuat, produksi `https://wa.labparahita.co.id` masih menyajikan build lama:
`index-BUPLwenj.js` tidak memuat string `privacy` maupun `data-deletion`, dan
`/privacy` merender `body.innerText` kosong.

Hati-hati: nginx di sana memakai SPA-fallback, sehingga **setiap** path menjawab
`200` dengan `index.html` 4.032 byte — termasuk nama file yang pasti tidak ada.
Chunk yang benar berukuran ±13 KB dengan `content-type: application/javascript`.
