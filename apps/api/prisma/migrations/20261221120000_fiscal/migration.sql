ALTER TABLE "Product" ADD COLUMN "cfop" TEXT;
ALTER TABLE "Product" ADD COLUMN "unit" TEXT;

ALTER TABLE "Sale" ADD COLUMN "requestId" UUID;
CREATE UNIQUE INDEX "Sale_requestId_key" ON "Sale"("requestId");

CREATE TABLE "FiscalConfig" (
    "id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "environment" TEXT NOT NULL DEFAULT 'homologacao',
    "cnpj" TEXT,
    "issuer" JSONB,
    "nfceSeries" INTEGER,
    "nfeSeries" INTEGER,
    "pisCofinsCst" TEXT,
    "companyId" TEXT,
    "apiKeyEnc" TEXT,
    "webhookSecretEnc" TEXT,
    "linkedAt" TIMESTAMP(3),
    "pausedReason" TEXT,
    "pausedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FiscalConfig_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FiscalEmission" (
    "id" UUID NOT NULL,
    "saleId" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "model" INTEGER NOT NULL,
    "environment" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "error" TEXT,
    "sentAt" TIMESTAMP(3),
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FiscalEmission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FiscalEmission_saleId_attempt_key" ON "FiscalEmission"("saleId", "attempt");

ALTER TABLE "FiscalEmission" ADD CONSTRAINT "FiscalEmission_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "FiscalDocument" (
    "id" UUID NOT NULL,
    "emissionId" UUID NOT NULL,
    "motorId" TEXT NOT NULL,
    "model" INTEGER NOT NULL,
    "series" INTEGER NOT NULL,
    "number" INTEGER NOT NULL,
    "accessKey" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "contingency" BOOLEAN NOT NULL DEFAULT false,
    "sefazCode" TEXT,
    "reason" TEXT,
    "protocol" TEXT,
    "receivedAt" TIMESTAMP(3),
    "substitutedBy" TEXT,
    "motorUpdatedAt" TIMESTAMP(3) NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FiscalDocument_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FiscalDocument_motorId_key" ON "FiscalDocument"("motorId");
CREATE INDEX "FiscalDocument_emissionId_idx" ON "FiscalDocument"("emissionId");

ALTER TABLE "FiscalDocument" ADD CONSTRAINT "FiscalDocument_emissionId_fkey" FOREIGN KEY ("emissionId") REFERENCES "FiscalEmission"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "FiscalWebhookEvent" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "motorId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FiscalWebhookEvent_pkey" PRIMARY KEY ("id")
);
