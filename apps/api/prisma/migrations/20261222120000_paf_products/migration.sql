CREATE SEQUENCE "Product_code_seq";

ALTER TABLE "Product" ADD COLUMN "code" INTEGER,
ADD COLUMN "ippt" TEXT,
ADD COLUMN "icmsCst" TEXT,
ADD COLUMN "icmsRateBps" INTEGER,
ADD COLUMN "ibsCbsCst" TEXT,
ADD COLUMN "ibsCbsClass" TEXT,
ADD COLUMN "ibsStateRateBps" INTEGER,
ADD COLUMN "ibsCityRateBps" INTEGER;

UPDATE "Product" AS p SET "code" = o.n FROM (SELECT "id", row_number() OVER (ORDER BY "createdAt", "id") AS n FROM "Product") AS o WHERE p."id" = o."id";

SELECT setval('"Product_code_seq"', COALESCE((SELECT max("code") FROM "Product"), 0) + 1, false);

ALTER TABLE "Product" ALTER COLUMN "code" SET DEFAULT nextval('"Product_code_seq"'), ALTER COLUMN "code" SET NOT NULL;

ALTER SEQUENCE "Product_code_seq" OWNED BY "Product"."code";

CREATE UNIQUE INDEX "Product_code_key" ON "Product"("code");
