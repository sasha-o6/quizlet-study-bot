-- Replace the implicit m2m "_UserSavedSets" (A = Set.id, B = User.id) with an explicit
-- "SavedSet" table that records when the user added the set (addedAt).

-- CreateTable
CREATE TABLE "SavedSet" (
    "userId" INTEGER NOT NULL,
    "setId" INTEGER NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavedSet_pkey" PRIMARY KEY ("userId","setId")
);

-- CreateIndex
CREATE INDEX "SavedSet_setId_idx" ON "SavedSet"("setId");

-- AddForeignKey
ALTER TABLE "SavedSet" ADD CONSTRAINT "SavedSet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedSet" ADD CONSTRAINT "SavedSet_setId_fkey" FOREIGN KEY ("setId") REFERENCES "Set"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Copy existing links. The real add date was never stored, so use the set's createdAt
-- (the earliest moment it could have been added) — old links don't get a "new" boost.
INSERT INTO "SavedSet" ("userId", "setId", "addedAt")
SELECT us."B", us."A", s."createdAt"
FROM "_UserSavedSets" us
JOIN "Set" s ON s."id" = us."A"
ON CONFLICT DO NOTHING;

-- DropForeignKey
ALTER TABLE "_UserSavedSets" DROP CONSTRAINT "_UserSavedSets_A_fkey";

-- DropForeignKey
ALTER TABLE "_UserSavedSets" DROP CONSTRAINT "_UserSavedSets_B_fkey";

-- DropTable
DROP TABLE "_UserSavedSets";
