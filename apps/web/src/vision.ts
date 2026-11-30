// Webcam + hand tracking. MediaPipe runs in a worker (vision.worker.ts), so recognition never blocks
// the page, the UI or the MIDI output; where a worker can't run it (no WebGL in workers: Safari < 17)
// it runs on the main thread instead.
//
// Each new camera frame (requestVideoFrameCallback, or polled with requestAnimationFrame) is sent
// unmirrored, at most one at a time: frames arriving while one is being recognized are skipped, so
// latency never builds up, and the newest one is sent as soon as the result is back. The result is
// mirrored (selfie view) and handed to `onResult`.
// The view shows `video` itself, mirrored with CSS; when no view shows it, it sits in a hidden holder
// on the page, since WebKit may deliver frames late for a video that isn't in the document.

import type { GestureRecognizerResult } from '@mediapipe/tasks-vision';
import { mirrorResult } from './core/mirror';
import type { Delegate, DelegateInfo, Recognition, Recognized, VisionAssets } from './recognizer';
import type { FromWorker, ToWorker } from './vision.worker';

export type { Delegate, DelegateInfo, DelegateReason, VisionAssets } from './recognizer';

export type CameraState = 'off' | 'starting' | 'on' | 'error';
export interface CameraStatus {
  state: CameraState;
  message?: string;
}

/** A recognized frame, plus the time spent grabbing it for the worker (0 on the main thread). */
export interface RecognizedFrame extends Recognized {
  grabMs: number;
}

/** Where MediaPipe runs: a worker, or the main thread. */
export interface Recognizer {
  readonly where: 'worker' | 'main thread';
  readonly info: DelegateInfo;
  /** Called when a GPU that loaded fails on frames and the CPU takes over. */
  onSwitch: (() => void) | null;
  /** `result` null: the frame was dropped. Rejects when tracking failed for good. */
  recognize(video: HTMLVideoElement, stamp: number): Promise<RecognizedFrame>;
  close(): void;
}

interface Pending {
  grabMs: number;
  resolve: (r: RecognizedFrame) => void;
  reject: (e: Error) => void;
}

class WorkerRecognizer implements Recognizer {
  readonly where = 'worker';
  info: DelegateInfo;
  onSwitch: (() => void) | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private dead: Error | null = null;
  /** VideoFrame is zero-copy where it can be sent to a worker; ImageBitmap works everywhere. */
  private videoFrames = typeof VideoFrame === 'function';

  private constructor(
    private readonly worker: Worker,
    info: DelegateInfo,
  ) {
    this.info = info;
    worker.onmessage = (e: MessageEvent<FromWorker>) => this.receive(e.data);
    worker.onerror = (e) => {
      e.preventDefault();
      this.fail(new Error(e.message || 'The hand tracking worker stopped.'));
    };
  }

  static load(assets: VisionAssets, force: Delegate | null): Promise<WorkerRecognizer> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' });
      worker.onerror = (e) => {
        e.preventDefault();
        worker.terminate();
        reject(new Error(e.message || 'The hand tracking worker did not start.'));
      };
      worker.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        if (m.kind === 'loaded') resolve(new WorkerRecognizer(worker, m.info));
        else if (m.kind === 'load-failed') {
          worker.terminate();
          reject(new Error(m.message));
        }
      };
      worker.postMessage({ kind: 'load', assets, force } satisfies ToWorker);
    });
  }

  async recognize(video: HTMLVideoElement, stamp: number): Promise<RecognizedFrame> {
    if (this.dead) throw this.dead;
    const id = this.nextId++;
    const entry: Pending = { grabMs: 0, resolve: () => {}, reject: () => {} };
    const done = new Promise<RecognizedFrame>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    this.pending.set(id, entry);
    const t0 = performance.now();
    try {
      await this.send(video, id, stamp);
    } catch (e) {
      this.pending.delete(id);
      throw e;
    }
    entry.grabMs = performance.now() - t0;
    return done;
  }

  private async send(video: HTMLVideoElement, id: number, stamp: number): Promise<void> {
    if (this.videoFrames) {
      let frame: VideoFrame | null = null;
      try {
        frame = new VideoFrame(video, { timestamp: stamp * 1000 });
        this.worker.postMessage({ kind: 'frame', id, frame, stamp } satisfies ToWorker, [frame]);
        return;
      } catch {
        // VideoFrame can't be made from a video, or sent to a worker, here: use ImageBitmap from now on.
        frame?.close();
        this.videoFrames = false;
      }
    }
    const frame = await createImageBitmap(video);
    this.worker.postMessage({ kind: 'frame', id, frame, stamp } satisfies ToWorker, [frame]);
  }

  private receive(m: FromWorker): void {
    if (m.kind === 'switching') {
      this.info = { ...this.info, delegate: 'CPU', reason: 'gpu-failed' };
      this.onSwitch?.();
      return;
    }
    if (m.kind !== 'result' && m.kind !== 'failed') return;
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.kind === 'failed') {
      p.reject(new Error(m.message));
      return;
    }
    this.info = m.recognized.info;
    p.resolve({ ...m.recognized, grabMs: p.grabMs });
  }

  private fail(e: Error): void {
    this.dead = e;
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  close(): void {
    this.fail(new Error('The hand tracker was closed.'));
  }
}

class MainThreadRecognizer implements Recognizer {
  readonly where = 'main thread';
  onSwitch: (() => void) | null = null;
  private recognition!: Recognition;

  get info(): DelegateInfo {
    return this.recognition.info();
  }

  static async load(assets: VisionAssets, force: Delegate | null): Promise<MainThreadRecognizer> {
    // Loaded only when needed, so MediaPipe stays out of the main bundle.
    const { Recognition } = await import('./recognizer');
    const r = new MainThreadRecognizer();
    r.recognition = await Recognition.load(assets, force, () => r.onSwitch?.());
    return r;
  }

  async recognize(video: HTMLVideoElement, stamp: number): Promise<RecognizedFrame> {
    return { ...(await this.recognition.recognize(video, stamp)), grabMs: 0 };
  }

  close(): void {
    this.recognition.close();
  }
}

/** `?mh-delegate=cpu|gpu` in the page URL skips the trial (testing). */
function forcedDelegate(): Delegate | null {
  const v = new URLSearchParams(location.search).get('mh-delegate')?.toUpperCase();
  return v === 'CPU' || v === 'GPU' ? v : null;
}

/** Loads the model in a worker; on the main thread when the worker can't run it. */
export async function loadRecognizer(a: VisionAssets): Promise<Recognizer> {
  const abs = (u: string): string => new URL(u, location.href).href;
  const assets = { wasmLoader: abs(a.wasmLoader), wasmBinary: abs(a.wasmBinary), model: abs(a.model) };
  const force = forcedDelegate();
  try {
    return await WorkerRecognizer.load(assets, force);
  } catch (e) {
    console.warn('MusicHands: hand tracking runs on the main thread (no worker):', e);
    return MainThreadRecognizer.load(assets, force);
  }
}

/** Live numbers for the debug overlay. Times in ms: the median of the last 20 frames. */
export interface TrackingStats {
  where: Recognizer['where'];
  info: DelegateInfo;
  fps: number;
  /** In MediaPipe. */
  recognizeMs: number;
  /** Frame sent → result back on the page (includes recognizeMs). */
  roundTripMs: number;
  /** Turning the video frame into something a worker can take. */
  grabMs: number;
  width: number;
  height: number;
}

export async function listCameras(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === 'videoinput');
}

function describe(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError') return 'Camera access was blocked. Allow it in the browser.';
  if (name === 'NotFoundError') return 'No camera found.';
  if (name === 'NotReadableError') return 'The camera is busy in another app.';
  return e instanceof Error ? e.message : String(e);
}

export class HandCamera {
  /** The live camera, unmirrored. Shown by the view (which mirrors it); results are already mirrored. */
  readonly video: HTMLVideoElement = document.createElement('video');
  status: CameraStatus = { state: 'off' };
  /** The camera actually open (may differ from the one asked for). */
  deviceId: string | undefined;
  fps = 0;

  /** Keeps `video` in the document, invisible, while no view shows it. */
  private readonly holder: HTMLDivElement = document.createElement('div');
  private readonly frameCallbacks = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  private stream: MediaStream | null = null;
  private generation = 0;
  private handle = 0;
  private busy = false;
  /** A new frame arrived while busy: recognize the newest frame as soon as the result is back. */
  private waiting = false;
  private lastVideoTime = -1;
  private lastStamp = 0;
  private frames = 0;
  private fpsSince = 0;
  private closed = false;
  /** The last frames' times, for `stats`. */
  private readonly times = { recognizeMs: [] as number[], roundTripMs: [] as number[], grabMs: [] as number[] };

  constructor(
    private readonly recognizer: Recognizer,
    /** `capturedAt`: when the frame was taken, in performance.now() milliseconds. */
    private readonly onResult: (r: GestureRecognizerResult, capturedAt: number) => void,
    private readonly onStatus: (s: CameraStatus) => void,
  ) {
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    // Taking the video out of the page pauses it. Keep it playing so tracking never stops.
    this.video.addEventListener('pause', () => {
      if (this.stream) this.video.play().catch(() => {});
    });
    this.holder.setAttribute('aria-hidden', 'true');
    // Not display:none: WebKit may stop decoding a video that isn't rendered.
    this.holder.style.cssText =
      'position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;';
    recognizer.onSwitch = () => {
      if (this.status.state === 'on') {
        this.setStatus({ state: 'starting', message: 'Switching hand tracking to the CPU…' });
      }
    };
  }

  get stats(): TrackingStats {
    return {
      where: this.recognizer.where,
      info: this.recognizer.info,
      fps: this.fps,
      recognizeMs: median(this.times.recognizeMs),
      roundTripMs: median(this.times.roundTripMs),
      grabMs: median(this.times.grabMs),
      width: this.video.videoWidth,
      height: this.video.videoHeight,
    };
  }

  /** Puts `video` back in its hidden holder. Call when the view that showed it goes away. */
  park(): void {
    if (this.closed) return;
    if (!this.holder.isConnected) document.body.append(this.holder);
    if (this.video.parentNode !== this.holder) this.holder.append(this.video);
  }

  async start(deviceId?: string): Promise<void> {
    this.stop();
    const gen = this.generation;
    this.setStatus({ state: 'starting' });
    if (!navigator.mediaDevices?.getUserMedia) {
      this.setStatus({ state: 'error', message: 'This browser has no camera access (needs https or localhost).' });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await open(deviceId);
    } catch (e) {
      if (gen === this.generation) this.setStatus({ state: 'error', message: describe(e) });
      return;
    }
    if (gen !== this.generation) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    this.stream = stream;
    const track = stream.getVideoTracks()[0];
    this.deviceId = track?.getSettings().deviceId;
    if (track) {
      track.onended = () => {
        if (gen === this.generation) {
          this.halt();
          this.setStatus({ state: 'error', message: 'The camera was disconnected.' });
        }
      };
    }
    if (!this.video.isConnected) this.park();
    this.video.srcObject = stream;
    try {
      await this.video.play();
    } catch (e) {
      if (gen === this.generation) {
        this.halt();
        this.setStatus({ state: 'error', message: describe(e) });
      }
      return;
    }
    if (gen !== this.generation) return;
    this.lastVideoTime = -1;
    this.fpsSince = performance.now();
    this.frames = 0;
    this.setStatus({ state: 'on' });
    this.schedule(gen);
  }

  stop(): void {
    this.halt();
    if (this.status.state !== 'off') this.setStatus({ state: 'off' });
  }

  close(): void {
    this.stop();
    this.closed = true;
    this.recognizer.close();
    this.video.remove();
    this.holder.remove();
  }

  /** Stops the loop and releases the camera, without a status change. */
  private halt(): void {
    this.generation++;
    if (this.frameCallbacks) this.video.cancelVideoFrameCallback(this.handle);
    else cancelAnimationFrame(this.handle);
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
    this.video.srcObject = null;
    this.fps = 0;
    this.waiting = false;
  }

  private setStatus(s: CameraStatus): void {
    this.status = s;
    this.onStatus(s);
  }

  private schedule(gen: number): void {
    this.handle = this.frameCallbacks
      ? this.video.requestVideoFrameCallback(() => this.tick(gen))
      : requestAnimationFrame(() => this.tick(gen));
  }

  private tick(gen: number): void {
    if (gen !== this.generation) return;
    const v = this.video;
    // A video frame callback means a new frame; requestAnimationFrame needs to check.
    const fresh = this.frameCallbacks || v.currentTime !== this.lastVideoTime;
    if (fresh && this.ready()) {
      this.lastVideoTime = v.currentTime;
      if (this.busy) this.waiting = true;
      else this.process(gen);
    }
    this.schedule(gen);
  }

  private ready(): boolean {
    return this.stream !== null && this.video.readyState >= 2 && this.video.videoWidth > 0;
  }

  /** The result is back: if a frame came in meanwhile, start on it now rather than on the next one. */
  private next(gen: number): void {
    this.busy = false;
    if (!this.waiting || gen !== this.generation || !this.ready()) return;
    this.waiting = false;
    this.process(gen);
  }

  private process(gen: number): void {
    const stamp = Math.max(this.lastStamp + 1, Math.round(performance.now()));
    this.lastStamp = stamp;
    this.busy = true;
    this.waiting = false;
    const t0 = performance.now();
    this.recognizer.recognize(this.video, stamp).then(
      ({ result, ms, grabMs }) => {
        this.record('recognizeMs', ms);
        this.record('roundTripMs', performance.now() - t0);
        this.record('grabMs', grabMs);
        if (gen !== this.generation || !result) {
          this.next(gen);
          return;
        }
        if (this.status.state === 'starting') this.setStatus({ state: 'on' });
        this.frames++;
        const now = performance.now();
        if (now - this.fpsSince >= 1000) {
          this.fps = Math.round((this.frames * 1000) / (now - this.fpsSince));
          this.frames = 0;
          this.fpsSince = now;
        }
        this.onResult(mirrorResult(result), stamp);
        this.next(gen);
      },
      (e: unknown) => {
        this.busy = false;
        if (gen !== this.generation) return;
        this.halt();
        this.setStatus({ state: 'error', message: `Hand tracking failed: ${describe(e)}` });
      },
    );
  }

  private record(key: keyof HandCamera['times'], v: number): void {
    const xs = this.times[key];
    xs.push(v);
    if (xs.length > 20) xs.shift();
  }
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

async function open(deviceId: string | undefined): Promise<MediaStream> {
  // The model works on ~192–224 px crops, so 480×360 loses little tracking while decoding, copying and
  // uploading ~44% fewer pixels than 640×480 each frame. 30 fps: no frames we would only drop.
  const size = { width: { ideal: 480 }, height: { ideal: 360 }, frameRate: { ideal: 30 } };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { ...size, deviceId: { exact: deviceId } },
        audio: false,
      });
    } catch (e) {
      // The saved camera is gone (another PC, unplugged): use the default one.
      if (!(e instanceof DOMException) || e.name === 'NotAllowedError') throw e;
    }
  }
  return navigator.mediaDevices.getUserMedia({ video: size, audio: false });
}
