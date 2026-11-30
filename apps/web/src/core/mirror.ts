// MediaPipe gets the raw (unmirrored) camera frame: copying it into a mirrored canvas first costs a
// GPU→CPU readback per frame on Safari. Mirroring the result instead gives exactly what a mirrored
// frame would have produced: x flipped, and the handedness label swapped (MediaPipe's label depends
// on the image's orientation).

interface MirrorableResult {
  landmarks: { x: number }[][];
  worldLandmarks?: { x: number }[][];
  handedness: { categoryName: string; displayName?: string }[][];
}

const SWAP: Record<string, string> = { Left: 'Right', Right: 'Left' };

/** Mirrors a result in place, as if the frame had been flipped horizontally. Returns it. */
export function mirrorResult<T extends MirrorableResult>(result: T): T {
  for (const hand of result.landmarks) for (const p of hand) p.x = 1 - p.x;
  for (const hand of result.worldLandmarks ?? []) for (const p of hand) p.x = -p.x;
  for (const cats of result.handedness) {
    for (const c of cats) {
      c.categoryName = SWAP[c.categoryName] ?? c.categoryName;
      if (c.displayName) c.displayName = SWAP[c.displayName] ?? c.displayName;
    }
  }
  return result;
}
