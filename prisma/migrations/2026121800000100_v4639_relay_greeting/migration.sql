-- v4.6.39 — Sapaan Cabang (relay greeting) — ADDITIVE
ALTER TABLE "Chat" ADD COLUMN "relayGreetedAt" DATETIME;
CREATE TABLE "RelayGreetingConfig" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "userId" INTEGER NOT NULL,
  "tenantId" INTEGER NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "greetText" TEXT NOT NULL DEFAULT 'Halo! Ada yang bisa kami bantu? 😊',
  "outsideEnabled" BOOLEAN NOT NULL DEFAULT false,
  "outsideText" TEXT NOT NULL DEFAULT 'Halo! Mohon maaf, saat ini kami sedang tutup. Pesan Anda akan kami balas saat jam buka. Terima kasih! 🙏',
  "monFriEnabled" BOOLEAN NOT NULL DEFAULT true,
  "monFriStart" TEXT NOT NULL DEFAULT '08:00',
  "monFriEnd" TEXT NOT NULL DEFAULT '17:00',
  "satEnabled" BOOLEAN NOT NULL DEFAULT true,
  "satStart" TEXT NOT NULL DEFAULT '08:00',
  "satEnd" TEXT NOT NULL DEFAULT '17:00',
  "sunEnabled" BOOLEAN NOT NULL DEFAULT true,
  "sunStart" TEXT NOT NULL DEFAULT '08:00',
  "sunEnd" TEXT NOT NULL DEFAULT '17:00',
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedById" INTEGER
);
CREATE UNIQUE INDEX "RelayGreetingConfig_userId_key" ON "RelayGreetingConfig"("userId");
CREATE INDEX "RelayGreetingConfig_tenantId_idx" ON "RelayGreetingConfig"("tenantId");
