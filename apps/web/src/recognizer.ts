// MediaPipe's gesture recognizer, wherever it runs: in vision.worker.ts, or on the main thread as a
// fallback.
//
// Delegate choice: CPU when WebGL is software; otherwise a trial on the first camera frames: time
// the GPU, load the CPU in the background (the GPU keeps running meanwhile), time the CPU, keep the
// faster. Which wins depends on the browser and machine: Safari's WebGL in particular can lose to
// the CPU. A GPU that fails on a frame hands over to the CPU for good.

import { GestureRecognizer, type GestureRecognizerResult } from '@mediapipe/tasks-vision';
import { quietly } from './quiet';

export interface VisionAssets {
  /** MediaPipe's ES-module wasm loader (vision_wasm_module_internal.js). Absolute URL. */
  wasmLoader: string;
  wasmBinary: string;
  model: string;
}

export type Delegate = 'GPU' | 'CPU';

/** Why the current delegate runs. */
export type DelegateReason = 'trial' | 'faster' | 'forced' | 'software-gl' | 'gpu-failed' | 'cpu-failed';

export interface DelegateInfo {
  delegate: Delegate;
  reason: DelegateReason;
  /** Median ms per frame measured for each delegate in the trial. */
  trialMs: Partial<Record<Delegate, number>>;
}

export interface Recognized {
  /** Null: the frame was dropped (GPU failed, CPU taking over). */
  result: GestureRecognizerResult | null;
  /** Time spent in MediaPipe for this frame. */
  ms: number;
  info: DelegateInfo;
}

/** Frames run before timing a delegate (shader compiles, caches), then frames timed. */
const TRIAL_WARMUP = 5;
const TRIAL_FRAMES = 15;
/** The CPU must beat the GPU by this much to win: CPU work competes with everything else. */
const CPU_MARGIN = 0.85;
/** A CPU this many times slower than the GPU over its last 3 frames loses at once (no slow trial). */
const CPU_HOPELESS = 3;

/**
 * Loads the wasm loader ourselves instead of through MediaPipe: its own loader uses <script> on a
 * page and importScripts() in a worker, and neither works in a module worker on every browser.
 * A loaded ModuleFactory is consumed (cleared) by each create, so set it every time.
 */
async function createTask(a: VisionAssets, delegate: Delegate): Promise<GestureRecognizer> {
  const loader = (await import(/* @vite-ignore */ a.wasmLoader)) as { default: unknown };
  (globalThis as { ModuleFactory?: unknown }).ModuleFactory = loader.default;
  return quietly(() =>
    GestureRecognizer.createFromOptions(
      { wasmLoaderPath: '', wasmBinaryPath: a.wasmBinary },
      {
        baseOptions: { modelAssetPath: a.model, delegate },
        runningMode: 'VIDEO',
        numHands: 2,
      },
    ),
  );
}

/**
 * True when WebGL runs in software (no usable GPU, or a blocklisted one). MediaPipe's GPU delegate is
 * then ~15× slower than its CPU one (measured: 1100 ms vs 80 ms per frame on SwiftShader).
 */
function softwareWebGl(): boolean {
  try {
    const canvas =
      typeof document !== 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(1, 1);
    const gl = canvas.getContext('webgl2') as WebGL2RenderingContext | null;
    if (!gl) return true;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
  } catch {
    return true;
  }
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

interface Trial {
  frames: number;
  /** Timed frames (after the warm-up). */
  samples: number[];
  /** The last few frames, warm-up included. */
  recent: number[];
}

export class Recognition {
  private closed = false;
  /** Running trial of the current delegate; null when no trial or while the CPU loads. */
  private trial: Trial | null = null;
  /** The GPU task, kept while the CPU is on trial. */
  private gpuTask: GestureRecognizer | null = null;
  /** Bumped to abandon a trial (GPU failure, close). */
  private trialToken = 0;
  private readonly trialMs: Partial<Record<Delegate, number>> = {};

  private constructor(
    private task: GestureRecognizer,
    private delegate: Delegate,
    private reason: DelegateReason,
    private readonly assets: VisionAssets,
    private readonly onSwitch: () => void,
  ) {
    if (reason === 'trial') this.trial = { frames: 0, samples: [], recent: [] };
  }

  /**
   * `force` skips the trial. `onSwitch` is called when a GPU that loaded fails on a frame and the
   * CPU takes over.
   */
  static async load(a: VisionAssets, force: Delegate | null, onSwitch: () => void): Promise<Recognition> {
    const make = async (d: Delegate, reason: DelegateReason) =>
      new Recognition(await createTask(a, d), d, reason, a, onSwitch);
    if (force === 'CPU') return make('CPU', 'forced');
    if (!force && softwareWebGl()) return make('CPU', 'software-gl');
    try {
      return await make('GPU', force ? 'forced' : 'trial');
    } catch {
      return make('CPU', 'gpu-failed');
    }
  }

  info(): DelegateInfo {
    return { delegate: this.delegate, reason: this.reason, trialMs: { ...this.trialMs } };
  }

  /** Recognizes one frame (timestamps must increase). A CPU failure throws. */
  async recognize(frame: TexImageSource, stamp: number): Promise<Recognized> {
    const t0 = performance.now();
    let result: GestureRecognizerResult;
    try {
      const task = this.task;
      result = quietly(() => task.recognizeForVideo(frame, stamp));
    } catch (e) {
      if (this.delegate === 'CPU') {
        if (!this.gpuTask) throw e;
        // The CPU on trial failed: back to the GPU.
        this.trialToken++;
        this.trial = null;
        this.task.close();
        this.task = this.gpuTask;
        this.gpuTask = null;
        this.delegate = 'GPU';
        this.reason = 'cpu-failed';
        return { result: null, ms: performance.now() - t0, info: this.info() };
      }
      await this.gpuFailed();
      return { result: null, ms: performance.now() - t0, info: this.info() };
    }
    const ms = performance.now() - t0;
    this.trialStep(ms);
    return { result, ms, info: this.info() };
  }

  private async gpuFailed(): Promise<void> {
    this.trialToken++;
    this.trial = null;
    this.delegate = 'CPU';
    this.reason = 'gpu-failed';
    this.onSwitch();
    const old = this.task;
    const task = await createTask(this.assets, 'CPU');
    old.close();
    if (this.closed) task.close();
    else this.task = task;
  }

  private trialStep(ms: number): void {
    const t = this.trial;
    if (!t) return;
    t.frames++;
    t.recent = [...t.recent.slice(-2), ms];
    const gpu = this.trialMs.GPU;
    if (this.delegate === 'CPU' && gpu !== undefined && t.recent.length === 3 && median(t.recent) > CPU_HOPELESS * gpu) {
      this.trial = null;
      this.trialMs.CPU = median(t.recent);
      this.decide();
      return;
    }
    if (t.frames <= TRIAL_WARMUP) return;
    t.samples.push(ms);
    if (t.samples.length < TRIAL_FRAMES) return;
    this.trial = null;
    this.trialMs[this.delegate] = median(t.samples);
    if (this.delegate === 'GPU') this.trialCpu();
    else this.decide();
  }

  /** GPU timed: load the CPU in the background, then put it on trial. */
  private trialCpu(): void {
    const token = this.trialToken;
    createTask(this.assets, 'CPU').then(
      (cpu) => {
        if (token !== this.trialToken || this.closed) {
          cpu.close();
          return;
        }
        this.gpuTask = this.task;
        this.task = cpu;
        this.delegate = 'CPU';
        this.trial = { frames: 0, samples: [], recent: [] };
      },
      () => {
        if (token === this.trialToken) this.reason = 'cpu-failed';
      },
    );
  }

  /** Both timed: keep the faster, with the GPU winning ties. */
  private decide(): void {
    const gpu = this.trialMs.GPU ?? Infinity;
    const cpu = this.trialMs.CPU ?? Infinity;
    const gpuTask = this.gpuTask;
    this.gpuTask = null;
    if (!gpuTask) return;
    this.reason = 'faster';
    if (cpu < gpu * CPU_MARGIN) {
      gpuTask.close();
      return;
    }
    this.task.close();
    this.task = gpuTask;
    this.delegate = 'GPU';
  }

  close(): void {
    this.closed = true;
    this.trialToken++;
    this.task.close();
    this.gpuTask?.close();
    this.gpuTask = null;
  }
}
