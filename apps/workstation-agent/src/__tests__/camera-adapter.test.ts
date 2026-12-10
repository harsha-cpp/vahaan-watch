import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CameraAdapter } from "../camera/adapter.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

class CameraProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killed = false;

  kill() {
    this.killed = true;
    this.emit("close", null);
  }

  frame(marker: number) {
    this.stdout.emit("data", Buffer.from([0xff, 0xd8, marker, 0xff, 0xd9]));
  }
}

const createAdapter = () => new CameraAdapter({
  cameraSource: "rtsp://example.test/lane",
  cameraFps: 2,
  rtspTransport: "tcp",
  rtspConnectTimeoutMs: 2_000,
  rtspReadTimeoutMs: 3_000,
  rtspReconnectMaxAttemptsPerSession: 5,
  rtspStreamValidationIntervalMs: 30_000,
});

describe("CameraAdapter", () => {
  let child: CameraProcess;
  let camera: CameraAdapter;

  beforeEach(async () => {
    vi.useFakeTimers();
    child = new CameraProcess();
    spawn.mockReset().mockReturnValue(child);
    camera = createAdapter();
    await camera.start();
  });

  afterEach(async () => {
    await camera.stop();
    vi.useRealTimers();
  });

  it("consumes each frame once and rejects pending reads on stop", async () => {
    child.frame(1);
    const first = await camera.grabFrame();
    const waiting = camera.grabFrame();
    child.frame(2);
    expect(first.data[2]).toBe(1);
    expect((await waiting).data[2]).toBe(2);

    const stopped = expect(camera.grabFrame()).rejects.toThrow("stopped");
    await camera.stop();
    await stopped;
  });

  it("drops cached frames and restarts when no complete frame arrives", async () => {
    child.frame(1);
    await vi.advanceTimersByTimeAsync(2_000);
    child.stdout.emit("data", Buffer.from([0xff, 0xd8, 0x33]));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.killed).toBe(true);

    const waiting = camera.grabFrame();
    const replacement = new CameraProcess();
    spawn.mockReturnValue(replacement);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    replacement.frame(2);
    expect((await waiting).data[2]).toBe(2);
  });
});
