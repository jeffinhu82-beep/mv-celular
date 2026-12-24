-- AlterTable
ALTER TABLE "Dav" ALTER COLUMN "saleId" DROP NOT NULL,
ADD COLUMN     "serviceOrderId" UUID,
ADD COLUMN     "holdCode" TEXT,
ADD COLUMN     "holdReason" TEXT,
ADD COLUMN     "heldAt" TIMESTAMP(3),
ADD COLUMN     "autoEmittedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "DavItem" ADD COLUMN     "kind" "OsItemKind";

-- CreateIndex
CREATE UNIQUE INDEX "Dav_serviceOrderId_key" ON "Dav"("serviceOrderId");

-- AddForeignKey
ALTER TABLE "Dav" ADD CONSTRAINT "Dav_serviceOrderId_fkey" FOREIGN KEY ("serviceOrderId") REFERENCES "ServiceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
