-- v4.6.41 — media download gagal: beda status dari mediaMissing (import) + simpan
-- payload minimal (url/mediaKey/directPath) supaya media bisa di-download ulang.
-- ADDITIVE: dua kolom nullable/default, aman untuk DB existing.
ALTER TABLE "Message" ADD COLUMN "mediaDownloadFailed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Message" ADD COLUMN "mediaPayload" TEXT;
