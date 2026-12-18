-- v4.6.38 — Auto-assign agent via Menu Gateway (ADDITIVE nullable)
ALTER TABLE "MenuGatewayOption" ADD COLUMN "assignAgentId" INTEGER;
