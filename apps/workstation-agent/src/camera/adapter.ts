import { spawn, type ChildProcess } from "node:child_process";
import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import type { CameraFrame, ComponentHealth, WorkstationConfig } from "../types.js";

type CameraAdapterConfig = Pick<WorkstationConfig, "cameraSource" | "cameraFps" | "rtspTransport" | "rtspConnectTimeoutMs" | "rtspReadTimeoutMs" | "rtspReconnectMaxAttemptsPerSession" | "rtspStreamValidationIntervalMs">;
type FrameHandler = (frame: CameraFrame) => void | Promise<void>;
const logger = createLogger("camera-adapter");

const JPEG_SOI = 0xff;
const JPEG_SOF_MARKER = 0xd8;
const JPEG_EOI_MARKER = 0xd9;
const RESTART_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MAX_JPEG_BYTES = 16 * 1024 * 1024;

function ffmpegStreamArgs(source: string, fps: number): string[] {
  const isRtsp = source.startsWith("rtsp://") || source.startsWith("rtsps://");
  const isFile = !isRtsp && !source.startsWith("http");
  return [
    "-hide_banner", "-loglevel", "error",
    ...(isRtsp ? ["-rtsp_transport", "tcp"] : []),
    ...(isFile ? ["-stream_loop", "-1"] : []),
    "-i", source,
    "-an", "-vf", `fps=${fps}`,
    "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ];
}

export class CameraAdapter {
  private readonly config: CameraAdapterConfig;
  private process: ChildProcess | null = null;
  private started = false;
  private connected = false;
  private lastFrameAt: Date | null = null;
  private lastError: string | null = null;
  private processRestarts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private frameDeadline: NodeJS.Timeout | null = null;
  private frameBuffer = Buffer.alloc(0);
  private latestFrame: CameraFrame | null = null;
  private frameWaiters: Array<{ resolve: (frame: CameraFrame) => void; reject: (error: Error) => void }> = [];
  private onFrameHandler: FrameHandler | null = null;

  public constructor(config: CameraAdapterConfig = loadConfig()) {
    this.config = config;
  }

  public async start(onFrame?: FrameHandler): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.onFrameHandler = onFrame ?? null;
    this.spawn(0);
    logger.info("camera adapter started", { source: this.config.cameraSource, fps: this.config.cameraFps });
  }

  public async stop(): Promise<void> {
    this.started = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.clearFrameDeadline();
    if (this.process && !this.process.killed) this.process.kill("SIGKILL");
    this.process = null;
    this.connected = false;
    this.invalidateFrames(new Error("Camera adapter stopped."));
    logger.info("camera adapter stopped", { source: this.config.cameraSource });
  }

  public async grabFrame(): Promise<CameraFrame> {
    if (!this.started) throw new Error("Camera adapter is stopped.");
    if (this.latestFrame) {
      const frame = this.latestFrame;
      this.latestFrame = null;
      return frame;
    }
    return new Promise((resolve, reject) => {
      this.frameWaiters.push({ resolve, reject });
    });
  }

  public async captureFrame(): Promise<CameraFrame> {
    return this.grabFrame();
  }

  public async healthCheck(): Promise<ComponentHealth> {
    const now = new Date();
    const staleMs = Math.max(5_000, Math.round(3000 / Math.max(this.config.cameraFps, 1)));
    const isFresh = this.lastFrameAt !== null && now.getTime() - this.lastFrameAt.getTime() <= staleMs;
    const status = !this.started ? "degraded" : this.connected && isFresh ? "healthy" : "unhealthy";
    
    let message = !this.started
      ? "camera adapter is stopped"
      : this.connected && isFresh
        ? "camera frames are flowing"
        : this.lastError ?? "camera capture is stale";

    return { component: "camera", status, message, lastCheckedAt: now.toISOString() };
  }

  private invalidateFrames(error: Error): void {
    this.latestFrame = null;
    this.frameBuffer = Buffer.alloc(0);
    for (const { reject } of this.frameWaiters.splice(0)) reject(error);
  }

  private clearFrameDeadline(): void {
    if (this.frameDeadline) clearTimeout(this.frameDeadline);
    this.frameDeadline = null;
  }

  private spawn(restartCount: number): void {
    if (!this.started) return;
    const child = spawn("ffmpeg", ffmpegStreamArgs(this.config.cameraSource, this.config.cameraFps), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process = child;
    this.frameBuffer = Buffer.alloc(0);

    const setFrameDeadline = (configuredTimeoutMs: number) => {
      this.clearFrameDeadline();
      const timeoutMs = Math.max(configuredTimeoutMs, 3000 / Math.max(this.config.cameraFps, 1));
      this.frameDeadline = setTimeout(() => {
        if (this.process !== child) return;
        this.lastError = "FFmpeg stopped delivering camera frames.";
        this.connected = false;
        this.invalidateFrames(new Error(this.lastError));
        child.kill("SIGKILL");
      }, timeoutMs);
    };
    setFrameDeadline(this.config.rtspConnectTimeoutMs);

    let receivedFrame = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.process !== child || child.killed) return;
      if (this.handleData(chunk)) {
        if (!receivedFrame) {
          setFrameDeadline(this.config.rtspReadTimeoutMs);
          receivedFrame = true;
        } else {
          this.frameDeadline?.refresh();
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) logger.debug("ffmpeg stderr", { msg });
    });
    child.once("error", (err) => {
      if (this.process !== child) return;
      this.lastError = err.message;
      this.connected = false;
      this.invalidateFrames(err);
      logger.error("ffmpeg process error", { error: err.message });
    });
    child.once("close", (code) => {
      if (!this.started || this.process !== child) return;
      this.clearFrameDeadline();
      this.process = null;
      this.connected = false;
      this.invalidateFrames(new Error(this.lastError ?? "FFmpeg camera stream closed."));
      this.processRestarts += 1;
      const failures = receivedFrame ? 0 : restartCount;
      const backoff = RESTART_BACKOFF_MS[Math.min(failures, RESTART_BACKOFF_MS.length - 1)];
      logger.warn("camera restarting", { code, restarts: this.processRestarts, backoffMs: backoff });
      this.restartTimer = setTimeout(() => this.spawn(failures + 1), backoff);
    });

    logger.debug("ffmpeg stream spawned", { source: this.config.cameraSource });
  }

  private handleData(chunk: Buffer): boolean {
    this.frameBuffer = Buffer.concat([this.frameBuffer, chunk]);
    return this.extractFrames();
  }

  private extractFrames(): boolean {
    // Scan for JPEG boundaries: SOI = FF D8, EOI = FF D9
    let start = -1;
    let emitted = false;
    for (let i = 0; i < this.frameBuffer.length - 1; i++) {
      if (this.frameBuffer[i] === JPEG_SOI && this.frameBuffer[i + 1] === JPEG_SOF_MARKER) {
        start = i;
      }
      if (start !== -1 && this.frameBuffer[i] === JPEG_SOI && this.frameBuffer[i + 1] === JPEG_EOI_MARKER) {
        const frameData = i + 2 - start <= MAX_JPEG_BYTES ? Buffer.from(this.frameBuffer.slice(start, i + 2)) : null;
        this.frameBuffer = Buffer.from(this.frameBuffer.slice(i + 2));
        if (frameData) {
          this.emitFrame(frameData);
          emitted = true;
        }
        start = -1;
        i = -1; // restart scan on remaining buffer
      }
    }
    if (this.frameBuffer.length > MAX_JPEG_BYTES) {
      this.frameBuffer = Buffer.from(this.frameBuffer.subarray(-1));
    }
    return emitted;
  }

  private emitFrame(data: Buffer): void {
    this.connected = true;
    this.lastError = null;
    const frame: CameraFrame = { data, timestamp: new Date(), source: this.config.cameraSource };
    this.lastFrameAt = frame.timestamp;
    const waiter = this.frameWaiters.shift();
    if (waiter) {
      waiter.resolve(frame);
    } else {
      this.latestFrame = frame;
    }
    // Push mode handler
    if (this.onFrameHandler) {
      void Promise.resolve(this.onFrameHandler(frame)).catch((err: unknown) => {
        logger.error("frame handler error", { error: err instanceof Error ? err.message : String(err) });
      });
    }
  }
}

export { CameraAdapter as FfmpegCameraAdapter };

export function createCameraAdapter(config: CameraAdapterConfig = loadConfig()): CameraAdapter {
  return new CameraAdapter(config);
}
