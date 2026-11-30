// One Euro filter (Casiez, Roussel, Vogel 2012): a low-pass filter whose cutoff rises with speed.
// A still hand is smoothed hard (no jitter); a moving hand is followed closely (little lag).
// Unlike a per-frame average, it uses real time, so it behaves the same at any frame rate.

const D_CUTOFF = 1; // Hz, for the speed estimate

function alpha(cutoff: number, dt: number): number {
  if (!Number.isFinite(cutoff)) return 1;
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
}

export class OneEuro {
  private x: number | undefined;
  private dx = 0;
  private t = 0;

  /**
   * Filters `value` measured at `t` (seconds). `minCutoff` (Hz) is the smoothing of a still value
   * (Infinity: none); `beta` raises the cutoff by that much per unit/second of speed.
   */
  filter(value: number, t: number, minCutoff: number, beta: number): number {
    if (this.x === undefined) {
      this.x = value;
      this.t = t;
      return value;
    }
    const dt = t - this.t;
    if (dt <= 0) return this.x;
    this.t = t;
    this.dx += alpha(D_CUTOFF, dt) * ((value - this.x) / dt - this.dx);
    const cutoff = minCutoff + beta * Math.abs(this.dx);
    this.x += alpha(cutoff, dt) * (value - this.x);
    return this.x;
  }
}
