// Runs MediaPipe off the main thread. Messages are handled one at a time, in order; vision.ts sends at
// most one frame at a time and owns the frame's mirroring and everything after it.

import { type Delegate, type DelegateInfo, Recognition, type Recognized, type VisionAssets } from './recognizer';

export type ToWorker =
  | { kind: 'load'; assets: VisionAssets; force: Delegate | null }
  | { kind: 'frame'; id: number; frame: VideoFrame | ImageBitmap; stamp: number };

export type FromWorker =
  | { kind: 'loaded'; info: DelegateInfo }
  | { kind: 'load-failed'; message: string }
  | { kind: 'switching' }
  | { kind: 'result'; id: number; recognized: Recognized }
  | { kind: 'failed'; id: number; message: string };

const post = (m: FromWorker): void => self.postMessage(m);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

let recognition: Recognition | null = null;
let queue = Promise.resolve();

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  queue = queue.then(() => handle(m));
};

async function handle(m: ToWorker): Promise<void> {
  if (m.kind === 'load') {
    try {
      recognition = await Recognition.load(m.assets, m.force, () => post({ kind: 'switching' }));
      post({ kind: 'loaded', info: recognition.info() });
    } catch (e) {
      post({ kind: 'load-failed', message: message(e) });
    }
    return;
  }
  try {
    if (!recognition) throw new Error('The hand tracker is not loaded.');
    post({ kind: 'result', id: m.id, recognized: await recognition.recognize(m.frame, m.stamp) });
  } catch (e) {
    post({ kind: 'failed', id: m.id, message: message(e) });
  } finally {
    m.frame.close();
  }
}
