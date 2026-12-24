CREATE TYPE "DavStatus" AS ENUM ('open', 'closed', 'invoiced');

CREATE TABLE "Dav" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "saleId" UUID NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "customerName" TEXT,
    "customerDocument" TEXT,
    "subtotalCents" INTEGER NOT NULL,
    "discountCents" INTEGER NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "status" "DavStatus" NOT NULL DEFAULT 'open',
    "closedReason" TEXT,
    "closedAt" TIMESTAMP(3),
    "closedById" UUID,
    "invoicedAt" TIMESTAMP(3),
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Dav_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DavItem" (
    "id" UUID NOT NULL,
    "davId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "productId" UUID,
    "code" TEXT,
    "description" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "unit" TEXT,
    "unitPriceCents" INTEGER NOT NULL,
    "grossCents" INTEGER NOT NULL,
    "discountCents" INTEGER NOT NULL,
    "netCents" INTEGER NOT NULL,
    "icmsCst" TEXT,
    "icmsRateBps" INTEGER,
    "ibsCbsCst" TEXT,
    "ibsCbsClass" TEXT,
    "ibsStateRateBps" INTEGER,
    "ibsCityRateBps" INTEGER,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "addedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DavItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DavChange" (
    "id" UUID NOT NULL,
    "davId" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "code" TEXT,
    "description" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "unit" TEXT,
    "unitPriceCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DavChange_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Dav_number_key" ON "Dav"("number");

CREATE UNIQUE INDEX "Dav_saleId_key" ON "Dav"("saleId");

CREATE INDEX "DavItem_davId_idx" ON "DavItem"("davId");

CREATE INDEX "DavItem_productId_idx" ON "DavItem"("productId");

CREATE INDEX "DavChange_davId_idx" ON "DavChange"("davId");

ALTER TABLE "Dav" ADD CONSTRAINT "Dav_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DavItem" ADD CONSTRAINT "DavItem_davId_fkey" FOREIGN KEY ("davId") REFERENCES "Dav"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DavItem" ADD CONSTRAINT "DavItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "DavChange" ADD CONSTRAINT "DavChange_davId_fkey" FOREIGN KEY ("davId") REFERENCES "Dav"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

