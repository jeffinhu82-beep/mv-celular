CREATE TABLE "FiscalEvent" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "motorEventId" TEXT,
    "status" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "sequence" INTEGER,
    "sefazCode" TEXT,
    "result" TEXT,
    "protocol" TEXT,
    "registeredAt" TIMESTAMP(3),
    "requestedById" UUID,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FiscalEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FiscalEvent_motorEventId_key" ON "FiscalEvent"("motorEventId");
CREATE INDEX "FiscalEvent_documentId_idx" ON "FiscalEvent"("documentId");

ALTER TABLE "FiscalEvent" ADD CONSTRAINT "FiscalEvent_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "FiscalDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "RolePermission" ("roleId", "permissionKey") SELECT "id", 'fiscal.manage' FROM "Role" WHERE "slug" = 'admin' ON CONFLICT DO NOTHING;
