// Observations → control values. Port of ControlTracker in reader/musichands_reader/features.py.
//
// Sliders are 0..255 integers, smoothed with a One Euro filter (the Python reader uses a per-frame
// average instead). Triggers are 0 / 1 with hysteresis on the gesture score, so a wobbling score
// does not retrigger the note.

import { type ControlKey, HANDS, SLIDERS, type SliderId, TRIGGERS } from './catalog';
import type { HandObservation } from './observe';
import { OneEuro } from './oneeuro';
import { normalizeX, normalizeY, type Rects } from './rectangles';

/** Wrist-to-middle-knuckle length, as a fraction of the frame, for Z = 0 (far) and Z = 255 (near). */
export const PALM_Z_FAR = 0.08;
export const PALM_Z_NEAR = 0.28;

export const GESTURE_ON = 0.65;
export const GESTURE_OFF = 0.45;

const clamp255 = (v: number): number => Math.min(255, Math.max(0, v));

/**
 * The smoothing setting (0..0.9) → the filter's cutoff for a still hand, in Hz. Chosen so that at
 * 30 fps a still or slow hand is smoothed exactly like the old per-frame average
 * (`next = prev + (1 - smoothing) * (target - prev)`); 0 = no smoothing.
 */
export function smoothingCutoff(smoothing: number): number {
  if (smoothing <= 0) return Infinity;
  const s = Math.min(0.99, smoothing);
  return (30 / (2 * Math.PI)) * ((1 - s) / s);
}

/**
 * How much faster the filter follows a moving hand: +1 Hz of cutoff per 20 units/s (of 0..255).
 * A brisk sweep across the frame (~500 units/s) is followed at ~25 Hz on top: almost no lag.
 */
export const SPEED_BOOST = 0.05;

export function spanToZ(span: number): number {
  return clamp255(((span - PALM_Z_FAR) / (PALM_Z_NEAR - PALM_Z_FAR)) * 255);
}

export class ControlTracker {
  private filters = new Map<ControlKey, OneEuro>();
  private triggerOn = new Map<ControlKey, boolean>();

  /**
   * One camera frame, captured at `t` (seconds). `smoothing` is 0 (none) to 0.9.
   * Returns every control measured this frame:
   * - sliders of a hand in view (a hand out of view leaves its sliders out: they hold);
   * - triggers of both hands (0 for a hand out of view).
   */
  step(observations: HandObservation[], rects: Rects, smoothing: number, t: number): Map<ControlKey, number> {
    const out = new Map<ControlKey, number>();
    const minCutoff = smoothingCutoff(smoothing);
    for (const hand of HANDS) {
      const o = observations.find((x) => x.hand === hand);
      if (!o) {
        for (const id of TRIGGERS) {
          this.triggerOn.set(`${hand}:${id}`, false);
          out.set(`${hand}:${id}`, 0);
        }
        // Coming back into view jumps straight to the new position.
        for (const id of SLIDERS) this.filters.delete(`${hand}:${id}`);
        continue;
      }
      const rect = rects[hand];
      const x = rect ? normalizeX(rect, o.palmX) : Math.min(1, Math.max(0, o.palmX));
      const y = rect ? normalizeY(rect, o.palmY) : Math.min(1, Math.max(0, 1 - o.palmY));
      const target: Record<SliderId, number> = {
        palm_x: x * 255,
        palm_y: y * 255,
        palm_z: spanToZ(o.span),
      };
      for (const id of SLIDERS) {
        const key: ControlKey = `${hand}:${id}`;
        let f = this.filters.get(key);
        if (!f) this.filters.set(key, (f = new OneEuro()));
        out.set(key, Math.round(clamp255(f.filter(target[id], t, minCutoff, SPEED_BOOST))));
      }
      for (const id of TRIGGERS) {
        const key: ControlKey = `${hand}:${id}`;
        const score = o.gestureId === id ? o.gestureScore : 0;
        const was = this.triggerOn.get(key) ?? false;
        const on = was ? score >= GESTURE_OFF : score >= GESTURE_ON;
        this.triggerOn.set(key, on);
        out.set(key, on ? 1 : 0);
      }
    }
    return out;
  }

  reset(): void {
    this.filters.clear();
    this.triggerOn.clear();
  }
}
