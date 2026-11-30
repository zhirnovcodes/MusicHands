import { describe, expect, it } from 'vitest';
import { mirrorResult } from './mirror';
import { observe } from './observe';

const hand = (x: number) => Array.from({ length: 21 }, (_, i) => ({ x: x + i * 0.001, y: 0.5, z: 0 }));

describe('mirrorResult', () => {
  it('flips x and swaps handedness labels', () => {
    const r = mirrorResult({
      landmarks: [[{ x: 0.2, y: 0.3 }]],
      worldLandmarks: [[{ x: 0.05, y: 0.1 }]],
      handedness: [[{ categoryName: 'Left', displayName: 'Left', score: 0.9 }]],
    });
    expect(r.landmarks[0]?.[0]?.x).toBeCloseTo(0.8);
    expect(r.landmarks[0]?.[0]?.y).toBe(0.3);
    expect(r.worldLandmarks[0]?.[0]?.x).toBeCloseTo(-0.05);
    expect(r.handedness[0]?.[0]).toMatchObject({ categoryName: 'Right', displayName: 'Right' });
  });

  it('an unmirrored frame, once mirrored, observes like a mirrored frame', () => {
    // Player's right hand: on the right of a mirrored frame, labelled "Left" there.
    const mirrored = {
      landmarks: [hand(0.7)],
      handedness: [[{ categoryName: 'Left', score: 0.9 }]],
      gestures: [[]],
    };
    // Same hand in the raw frame: on the left, labelled "Right".
    const raw = {
      landmarks: [hand(0.7).map((p) => ({ ...p, x: 1 - p.x }))],
      handedness: [[{ categoryName: 'Right', score: 0.9 }]],
      gestures: [[]],
    };
    const a = observe(mirrored).observations;
    const b = observe(mirrorResult(raw)).observations;
    expect(b).toHaveLength(1);
    expect(b[0]?.hand).toBe('R');
    expect(b[0]?.hand).toBe(a[0]?.hand);
    expect(b[0]?.palmX).toBeCloseTo(a[0]?.palmX ?? NaN);
  });
});
