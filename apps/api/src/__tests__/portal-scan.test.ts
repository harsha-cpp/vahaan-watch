import { describe, expect, it, beforeAll, afterAll } from "vitest";
import bcrypt from "bcryptjs";
import { createApp } from "../app.js";
import { prisma } from "../lib/prisma.js";
import { issueDeviceToken } from "../utils/crypto.js";

const app = createApp();

let adminCookie = "";
let scannerCookie = "";
let hitlistId = "";
let versionId = "";
const detectionIds: string[] = [];

async function req(
  method: string,
  path: string,
  body?: unknown,
  cookie?: string,
  deviceToken?: string,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers["Cookie"] = cookie;
  if (deviceToken) headers["x-device-token"] = deviceToken;

  return app.request(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

async function signIn(email: string, password: string): Promise<string> {
  const res = await req("POST", "/api/auth/sign-in/email", { email, password });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`sign-in failed (${res.status}): ${text}`);
  }
  return res.headers.getSetCookie().join("; ");
}

async function ensureScannerRole() {
  await prisma.role.upsert({
    where: { name: "scanner" },
    update: {},
    create: {
      name: "scanner",
      description: "Field scanning operators",
      permissions: ["portal:scan"] as never,
    },
  });
}

async function ensureScannerUser() {
  const email = "test-scanner@test.com";
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) return;

  const user = await prisma.user.create({
    data: {
      email,
      name: "Test Scanner",
      username: "testscanner",
      displayUsername: "testscanner",
      role: "scanner",
      emailVerified: true,
    },
  });

  await prisma.account.create({
    data: {
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: await bcrypt.hash("testscanner", 10),
    },
  });
}

beforeAll(async () => {
  adminCookie = await signIn("sibi@sibi.com", "sibi");

  await ensureScannerRole();
  await ensureScannerUser();
  scannerCookie = await signIn("test-scanner@test.com", "testscanner");

  const hitlist = await prisma.hitlist.create({
    data: {
      name: "__test_portal_scan__",
      status: "ACTIVE",
      currentVersionNumber: 2,
      versions: {
        create: [{
          versionNumber: 1,
          entries: {
            create: [{ plateOriginal: "TEST-123", plateNormalized: "TEST123" }],
          },
        }, {
          versionNumber: 2,
          entries: {
            create: [
              {
                plateOriginal: "TEST-123",
                plateNormalized: "TEST123",
                priority: "high",
                status: "active",
                reasonSummary: "Stolen vehicle",
                caseReference: "CASE-001",
                sourceAgency: "Integration Test PD",
              },
              {
                plateOriginal: "AP-39-BK-2015",
                plateNormalized: "AP39BK2015",
                priority: "medium",
                status: "active",
                reasonSummary: "Wanted suspect",
                caseReference: "CASE-002",
                sourceAgency: "Integration Test PD",
              },
              {
                plateOriginal: "EXPIRED123",
                plateNormalized: "EXPIRED123",
                validUntil: new Date("2026-04-01T00:00:00.000Z"),
              },
            ],
          },
        }],
      },
    },
    include: { versions: true },
  });

  hitlistId = hitlist.id;
  versionId = hitlist.versions[0].id;
});

describe("workstation access", () => {
  it("requires administrator access for workstation management", async () => {
    expect((await req("PUT", "/api/workstations/missing", {})).status).toBe(401);
    expect((await req("DELETE", "/api/workstations/missing", undefined, scannerCookie)).status).toBe(403);
    expect((await req("PUT", "/api/workstations/missing", {}, adminCookie)).status).toBe(404);
  });

  it("rotates browser tokens without revoking the agent or tablet pairing", async () => {
    const password = "test-workstation-password";
    const deviceId = `test-auth-${issueDeviceToken().tokenHash.slice(0, 12)}`;
    const workstation = await prisma.workstation.create({
      data: {
        deviceId,
        address: deviceId,
        passwordHash: await bcrypt.hash(password, 4),
        name: "Test Workstation",
        tokens: {
          create: ["auth", "bootstrap", "tablet-pair"].map((label) => ({
            label,
            tokenHash: issueDeviceToken().tokenHash,
            deviceType: "WORKSTATION",
          })),
        },
      },
      include: { tokens: true },
    });

    try {
      const response = await req("POST", "/api/workstations/auth", { address: deviceId, password });
      expect(response.status).toBe(200);
      const active = await prisma.deviceToken.findMany({
        where: { workstationId: workstation.id, revokedAt: null },
      });
      expect(active.map(({ label }) => label).sort()).toEqual(["auth", "bootstrap", "tablet-pair"]);
      for (const token of workstation.tokens) {
        expect(active.some(({ id }) => id === token.id)).toBe(token.label !== "auth");
      }
    } finally {
      await prisma.workstation.delete({ where: { id: workstation.id } });
    }
  });

  it("limits device reads to its workstation and reserves details for operators", async () => {
    const issued = issueDeviceToken();
    const deviceId = `test-workstation-${issued.tokenHash.slice(0, 12)}`;
    const workstation = await prisma.workstation.create({
      data: {
        deviceId,
        address: deviceId,
        passwordHash: "",
        name: "Test Workstation",
        tokens: {
          create: { label: "tablet-pair", tokenHash: issued.tokenHash, deviceType: "WORKSTATION" },
        },
      },
    });
    const detection = await prisma.detection.create({
      data: {
        externalEventId: deviceId,
        workstationId: workstation.id,
        occurredAt: new Date(),
        plate: "TESTACCESS",
      },
    });

    try {
      const list = await req("GET", "/api/detections", undefined, undefined, issued.rawToken);
      expect(list.status).toBe(200);
      expect((await list.json()).data.detections.map((row: { id: string }) => row.id)).toEqual([detection.id]);
      expect((await req("GET", "/api/detections?workstationId=other", undefined, undefined, issued.rawToken)).status).toBe(403);
      expect((await req("GET", `/api/workstations/${workstation.id}/stats`, undefined, undefined, issued.rawToken)).status).toBe(200);
      expect((await req("GET", "/api/workstations/other/stats", undefined, undefined, issued.rawToken)).status).toBe(403);
      expect((await req("GET", `/api/detections/${detection.id}`, undefined, undefined, issued.rawToken)).status).toBe(403);
      expect((await req("GET", `/api/detections/${detection.id}`, undefined, adminCookie)).status).toBe(200);
      const snapshotPath = `/api/sync/hitlists/${hitlistId}`;
      expect((await req("GET", snapshotPath, undefined, undefined, issued.rawToken)).status).toBe(404);
      await prisma.hitlistAssignment.create({ data: { hitlistId, workstationId: workstation.id } });
      const snapshot = await req("GET", snapshotPath, undefined, undefined, issued.rawToken);
      expect(snapshot.status).toBe(200);
      expect((await snapshot.json()).data.version.versionNumber).toBe(2);
    } finally {
      await prisma.workstation.delete({ where: { id: workstation.id } });
    }
  });
});

describe("device ingest retries", () => {
  it("creates one record and outbox job per event on concurrent submissions", async () => {
    const issued = issueDeviceToken();
    const deviceId = `test-ingest-${issued.tokenHash.slice(0, 12)}`;
    const workstation = await prisma.workstation.create({
      data: {
        deviceId,
        address: deviceId,
        passwordHash: "",
        name: "Ingest Test Workstation",
        tokens: {
          create: { label: "bootstrap", tokenHash: issued.tokenHash, deviceType: "WORKSTATION" },
        },
      },
    });
    const detectionExternalId = `${deviceId}-detection`;
    const matchExternalId = `${deviceId}-match`;
    await prisma.hitlistAssignment.create({ data: { hitlistId, workstationId: workstation.id } });

    async function submitTwice(path: string, body: object) {
      const responses = await Promise.all([
        req("POST", path, body, undefined, issued.rawToken),
        req("POST", path, body, undefined, issued.rawToken),
      ]);
      expect(responses.map((res) => res.status).sort()).toEqual([200, 201]);
      const [first, second] = await Promise.all(responses.map((res) => res.json()));
      expect(first.data.id).toBe(second.data.id);
      return first.data.id as string;
    }

    try {
      const detectionId = await submitTwice("/api/ingest/detections", {
        externalEventId: detectionExternalId,
        occurredAt: new Date().toISOString(),
        plate: "TEST123",
      });
      const centralMatch = await prisma.matchEvent.findFirstOrThrow({ where: { detectionId } });
      const linkedMatch = await req("POST", "/api/ingest/match-events", {
        externalEventId: `${deviceId}-edge-match`,
        detectionExternalEventId: detectionExternalId,
        hitlistEntryId: centralMatch.hitlistEntryId,
      }, undefined, issued.rawToken);
      expect(linkedMatch.status).toBe(200);
      expect((await linkedMatch.json()).data.id).toBe(centralMatch.id);
      expect(await prisma.matchEvent.count({ where: { detectionId } })).toBe(1);

      const matchId = await submitTwice("/api/ingest/match-events", {
        externalEventId: matchExternalId,
      });
      const jobs = await prisma.outboxJob.findMany({
        where: { aggregateId: { in: [detectionId, centralMatch.id, matchId] } },
        select: { topic: true },
      });
      expect(jobs.map((job) => job.topic).sort()).toEqual([
        "detection.created",
        "match-event.created",
        "match-event.created",
      ]);
    } finally {
      const matches = await prisma.matchEvent.findMany({
        where: { workstationId: workstation.id },
        select: { id: true },
      });
      await prisma.outboxJob.deleteMany({
        where: { OR: [
          { aggregateId: { in: matches.map((match) => match.id) } },
          { payload: { path: ["externalEventId"], equals: detectionExternalId } },
        ] },
      });
      await prisma.auditLog.deleteMany({ where: { actorDeviceId: deviceId } });
      await prisma.workstation.delete({ where: { id: workstation.id } });
    }
  });
});

afterAll(async () => {
  if (detectionIds.length) {
    await prisma.outboxJob.deleteMany({
      where: { aggregateId: { in: detectionIds }, aggregateType: "detection" },
    });
    await prisma.matchEvent.deleteMany({
      where: { detectionId: { in: detectionIds } },
    });
    await prisma.outboxJob.deleteMany({
      where: {
        aggregateType: "match_event",
        payload: { path: ["detectionId"], string_contains: detectionIds[0] ?? "__none__" },
      },
    });
    await prisma.detection.deleteMany({
      where: { id: { in: detectionIds } },
    });
  }

  if (hitlistId) {
    await prisma.hitlistEntry.deleteMany({ where: { hitlistVersionId: versionId } });
    await prisma.hitlistVersion.deleteMany({ where: { hitlistId } });
    await prisma.hitlist.delete({ where: { id: hitlistId } });
  }

  await prisma.$disconnect();
});

describe("POST /api/portal/scan", () => {
  it("returns 401 without auth", async () => {
    const res = await req("POST", "/api/portal/scan", { plate: "ABC123" });
    expect(res.status).toBe(401);
  });

  it("returns 400 when plate is missing", async () => {
    const res = await req("POST", "/api/portal/scan", {}, adminCookie);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.success).toBe(false);
  });

  it("scan with no hitlist match returns isHit=false", async () => {
    const res = await req(
      "POST",
      "/api/portal/scan",
      { plate: "NOMATCH999", country: "IN" },
      adminCookie,
    );
    expect(res.status).toBe(201);

    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.isHit).toBe(false);
    expect(json.data.matchCount).toBe(0);
    expect(json.data.matches).toHaveLength(0);
    expect(json.data.detection.plate).toBe("NOMATCH999");

    detectionIds.push(json.data.detection.id);
  });

  it("scan with hitlist match returns isHit=true with match details", async () => {
    const res = await req(
      "POST",
      "/api/portal/scan",
      { plate: "TEST-123", country: "IN", confidence: 0.95 },
      adminCookie,
    );
    expect(res.status).toBe(201);

    const json = await res.json();
    expect(json.data.isHit).toBe(true);
    expect(json.data.matchCount).toBe(1);

    const match = json.data.matches[0];
    expect(match.alertStatus).toBe("PENDING");
    expect(match.hitlistEntry.plateOriginal).toBe("TEST-123");
    expect(match.hitlistEntry.priority).toBe("high");
    expect(match.hitlistEntry.reasonSummary).toBe("Stolen vehicle");
    expect(match.hitlistEntry.caseReference).toBe("CASE-001");

    expect(json.data.detection.plate).toBe("TEST-123");
    expect(json.data.detection.confidence).toBe(0.95);

    detectionIds.push(json.data.detection.id);
  });

  it("excludes entries that expired before the capture", async () => {
    const res = await req(
      "POST",
      "/api/portal/scan",
      { plate: "EXPIRED123", occurredAt: "2026-04-02T00:00:00.000Z" },
      adminCookie,
    );
    expect(res.status).toBe(201);
    const { data } = await res.json();
    detectionIds.push(data.detection.id);
    expect(data.matches).toEqual([]);
  });

  it("scan creates Detection and OutboxJob in DB", async () => {
    const res = await req(
      "POST",
      "/api/portal/scan",
      { plate: "AP-39 BK 2015", country: "IN" },
      adminCookie,
    );
    expect(res.status).toBe(201);

    const json = await res.json();
    const detId = json.data.detection.id;
    detectionIds.push(detId);

    const detection = await prisma.detection.findUnique({ where: { id: detId } });
    expect(detection).not.toBeNull();
    expect(detection!.plate).toBe("AP-39 BK 2015");

    const outboxJobs = await prisma.outboxJob.findMany({
      where: { aggregateId: detId, aggregateType: "detection" },
    });
    expect(outboxJobs.length).toBeGreaterThanOrEqual(1);
    expect(outboxJobs[0].topic).toBe("detection.created");

    expect(json.data.isHit).toBe(true);
    expect(json.data.matchCount).toBeGreaterThanOrEqual(1);

    const matchOutbox = await prisma.outboxJob.findMany({
      where: { aggregateType: "match_event", topic: "match-event.created" },
      orderBy: { createdAt: "desc" },
      take: 1,
    });
    expect(matchOutbox.length).toBeGreaterThanOrEqual(1);
  });

  it("normalized plate matching works across formats", async () => {
    const res = await req(
      "POST",
      "/api/portal/scan",
      { plate: "test 123" },
      adminCookie,
    );
    expect(res.status).toBe(201);

    const json = await res.json();
    expect(json.data.isHit).toBe(true);
    expect(json.data.detection.plate).toBe("test 123");

    detectionIds.push(json.data.detection.id);
  });

  it("scanner role can access /api/portal/scan", async () => {
    const res = await req(
      "POST",
      "/api/portal/scan",
      { plate: "SCANNER-TEST-001", country: "IN" },
      scannerCookie,
    );
    expect(res.status).toBe(201);

    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.detection.plate).toBe("SCANNER-TEST-001");

    detectionIds.push(json.data.detection.id);
  });

  it("scanner role cannot access admin-only routes", async () => {
    const res = await req("GET", "/api/devices", undefined, scannerCookie);
    expect(res.status).toBe(403);
  });

  it("scanner role cannot access hitlist management", async () => {
    const res = await req("GET", "/api/hitlists", undefined, scannerCookie);
    expect(res.status).toBe(403);
  });

  it("scanner role can read session", async () => {
    const res = await req("GET", "/api/session", undefined, scannerCookie);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.data.user.role).toBe("scanner");
  });
});
