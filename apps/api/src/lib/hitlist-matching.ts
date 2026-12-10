import type { Prisma } from "@prisma/client";

export async function findEligibleHitlistEntries(
  db: Pick<Prisma.TransactionClient, "hitlistEntry">,
  plateNormalized: string,
  occurredAt: Date,
  workstationId?: string,
) {
  const candidates = await db.hitlistEntry.findMany({
    where: {
      plateNormalized,
      status: "active",
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: occurredAt } }] },
        { OR: [{ validUntil: null }, { validUntil: { gte: occurredAt } }] },
      ],
      hitlistVersion: {
        hitlist: {
          status: "ACTIVE",
          ...(workstationId ? { assignments: { some: { workstationId } } } : {}),
        },
      },
    },
    select: {
      id: true,
      plateOriginal: true,
      priority: true,
      reasonSummary: true,
      caseReference: true,
      sourceAgency: true,
      hitlistVersion: {
        select: { versionNumber: true, hitlist: { select: { currentVersionNumber: true } } },
      },
    },
  });

  return candidates
    .filter(({ hitlistVersion }) => hitlistVersion.versionNumber === hitlistVersion.hitlist.currentVersionNumber)
    .map(({ hitlistVersion: _, ...entry }) => entry);
}
