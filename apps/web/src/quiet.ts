// MediaPipe's wasm prints its log to console.error, info lines included
// ("INFO: Created TensorFlow Lite XNNPACK delegate for CPU."). While MediaPipe runs, drop those
// info lines so the host's console shows only real errors. Everything else passes through.
const MEDIAPIPE_INFO = /^(INFO: |I\d{4} )/;
let quietDepth = 0;
let realError: typeof console.error = console.error;

function quietOn(): void {
  if (quietDepth++ > 0) return;
  realError = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && MEDIAPIPE_INFO.test(args[0])) return;
    realError.apply(console, args);
  };
}

function quietOff(): void {
  if (--quietDepth === 0) console.error = realError;
}

/** Runs a MediaPipe call (sync or async) with its info lines kept out of console.error. */
export function quietly<T>(fn: () => T): T {
  quietOn();
  let result: T;
  try {
    result = fn();
  } catch (e) {
    quietOff();
    throw e;
  }
  if (result instanceof Promise) {
    return result.finally(quietOff) as T;
  }
  quietOff();
  return result;
}
