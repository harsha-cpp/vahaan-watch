import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { AppBindings } from "../types.js";
import { prisma } from "../lib/prisma.js";
import { fail, ok } from "../utils/json.js";
import { parseOptionalDateInput } from "../utils/date.js";
import { writeAuditLog } from "../lib/audit.js";
import { createLogger } from "../lib/logger.js";
import { findEligibleHitlistEntries } from "../lib/hitlist-matching.js";

export const ingestRoutes = new Hono<AppBindings>();
const logger = createLogger("ingest");

function matchIdentity(detectionId: string, hitlistEntryId: string): string {
  const hash = createHash("sha256").update(JSON.stringify([detectionId, hitlistEntryId])).digest("hex");
  return `server-match-${hash}`;
}

async function wakeOutbox(): Promise<void> {
  try {
    await prisma.$executeRaw`SELECT pg_notify('outbox_new_job', 'trigger')`;
  } catch (error) {
    logger.warn({ err: error }, "outbox notification failed; polling will retry");
  }
}

ingestRoutes.post("/api/ingest/detections", async (c) => {
  const device = c.get("device");
  const body = await c.req.json();
  const externalEventId =
    typeof body.externalEventId === "string" ? body.externalEventId : "";
  const plate = typeof body.plate === "string" ? body.plate.trim() : "";
  const occurredAt = parseOptionalDateInput(body.occurredAt);

  const workstationId = device?.token.workstationId;
  if (!workstationId) {
    return fail(c, 400, "Detection ingest requires a workstation token.");
  }

  if (!externalEventId || !plate || occurredAt === null) {
    return fail(c, 400, "externalEventId, plate, and occurredAt are required.");
  }

  if (occurredAt === undefined) {
    return fail(c, 400, "occurredAt must be a valid ISO date string.");
  }

  const PLATE_REGEX = /^[A-Z0-9]{1,20}$/;
  const normalizedPlate = plate.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!PLATE_REGEX.test(normalizedPlate)) {
    return fail(
      c,
      400,
      "plate must contain at least 1 alphanumeric character.",
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const inserted = await tx.detection.createMany({
      skipDuplicates: true,
      data: {
        externalEventId,
        workstationId,
        hitlistId: typeof body.hitlistId === "string" ? body.hitlistId : null,
        occurredAt,
        plate,
        country: typeof body.country === "string" ? body.country : null,
        make: typeof body.make === "string" ? body.make : null,
        model: typeof body.model === "string" ? body.model : null,
        color: typeof body.color === "string" ? body.color : null,
        category: typeof body.category === "string" ? body.category : null,
        confidence: typeof body.confidence === "number" ? body.confidence : null,
        snapshotUrl: typeof body.snapshotUrl === "string" ? body.snapshotUrl : null,
        rawPayload: body,
      },
    });
    const detection = await tx.detection.findUniqueOrThrow({ where: { externalEventId } });
    if (!inserted.count) return { detection, created: false } as const;

    await tx.outboxJob.create({
      data: {
        topic: "detection.created",
        aggregateType: "detection",
        aggregateId: detection.id,
        payload: body,
      },
    });

    const matchingEntries = await findEligibleHitlistEntries(tx, normalizedPlate, occurredAt, workstationId);

    const serverMatchEvents = [];
    for (const entry of matchingEntries) {
      const matchExternalId = matchIdentity(detection.id, entry.id);
      const matchEvent = await tx.matchEvent.create({
        data: {
          externalEventId: matchExternalId,
          detectionId: detection.id,
          workstationId,
          hitlistEntryId: entry.id,
          alertStatus: "PENDING",
        },
      });

      await tx.outboxJob.create({
        data: {
          topic: "match-event.created",
          aggregateType: "match_event",
          aggregateId: matchEvent.id,
          payload: {
            externalEventId: matchExternalId,
            detectionId: detection.id,
            plate,
            hitlistEntryId: entry.id,
            priority: entry.priority,
            reasonSummary: entry.reasonSummary,
          },
        },
      });

      serverMatchEvents.push({
        id: matchEvent.id,
        alertStatus: matchEvent.alertStatus,
        hitlistEntry: entry,
      });
    }

    await writeAuditLog({
      actorDevice: device,
      action: "detection.ingested",
      entityType: "detection",
      entityId: detection.id,
      metadata: { externalEventId, plate, serverMatchCount: serverMatchEvents.length },
    }, tx);
    return { detection, serverMatchEvents, created: true } as const;
  });

  if (result.detection.workstationId !== workstationId) {
    return fail(c, 409, "externalEventId is already in use.");
  }
  if (!result.created) return ok(c, result.detection);

  await wakeOutbox();
  return ok(
    c,
    {
      ...result.detection,
      serverMatches: result.serverMatchEvents,
      isHit: result.serverMatchEvents.length > 0,
    },
    201,
  );
});

ingestRoutes.post("/api/ingest/match-events", async (c) => {
  const device = c.get("device");
  const body = await c.req.json();
  const externalEventId =
    typeof body.externalEventId === "string" ? body.externalEventId : "";

  const workstationId = device?.token.workstationId;
  if (!workstationId) {
    return fail(c, 400, "Match ingest requires a workstation token.");
  }

  if (!externalEventId) {
    return fail(c, 400, "externalEventId is required.");
  }

  const parentId = typeof body.detectionId === "string" ? body.detectionId : null;
  const parentExternalId = typeof body.detectionExternalEventId === "string" ? body.detectionExternalEventId : null;
  const hitlistEntryId = typeof body.hitlistEntryId === "string" ? body.hitlistEntryId : null;

  const result = await prisma.$transaction(async (tx) => {
    let detectionId = parentId;
    if (parentId !== null || parentExternalId !== null) {
      const detection = await tx.detection.findFirst({
        where: {
          workstationId,
          ...(parentId !== null ? { id: parentId } : {}),
          ...(parentExternalId !== null ? { externalEventId: parentExternalId } : {}),
        },
        select: { id: true },
      });
      if (!detection) return null;
      detectionId = detection.id;
    }

    let canonicalId = externalEventId;
    if (detectionId && hitlistEntryId) {
      const existing = await tx.matchEvent.findFirst({
        where: { detectionId, hitlistEntryId, workstationId },
        orderBy: { createdAt: "asc" },
      });
      if (existing) return { event: existing, created: false };
      canonicalId = matchIdentity(detectionId, hitlistEntryId);
    }
    const inserted = await tx.matchEvent.createMany({
      skipDuplicates: true,
      data: {
        externalEventId: canonicalId,
        detectionId,
        workstationId,
        hitlistEntryId,
        alertStatus:
          body.alertStatus === "ACKNOWLEDGED" ||
          body.alertStatus === "ESCALATED" ||
          body.alertStatus === "FALSE_POSITIVE" ||
          body.alertStatus === "RESOLVED"
            ? body.alertStatus
            : "PENDING",
        note: typeof body.note === "string" ? body.note : null,
      },
    });
    const event = await tx.matchEvent.findUniqueOrThrow({ where: { externalEventId: canonicalId } });
    if (!inserted.count) return { event, created: false };

    await tx.outboxJob.create({
      data: {
        topic: "match-event.created",
        aggregateType: "match_event",
        aggregateId: event.id,
        payload: { ...body, detectionId },
      },
    });
    await writeAuditLog({
      actorDevice: device,
      action: "match-event.ingested",
      entityType: "match_event",
      entityId: event.id,
      metadata: { externalEventId },
    }, tx);
    return { event, created: true };
  });

  if (!result) return fail(c, 404, "Detection not found.");
  if (result.event.workstationId !== workstationId) {
    return fail(c, 409, "externalEventId is already in use.");
  }
  if (!result.created) return ok(c, result.event);

  await wakeOutbox();
  return ok(c, result.event, 201);
});
