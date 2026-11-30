import { afterEach, describe, expect, it, vi } from 'vitest';
import { quietly } from './quiet';

const original = console.error;
afterEach(() => {
  console.error = original;
});

describe('quietly', () => {
  it('drops MediaPipe info lines during a sync call, keeps real errors, restores console.error', () => {
    const spy = vi.fn();
    console.error = spy;
    const r = quietly(() => {
      console.error('INFO: Created TensorFlow Lite XNNPACK delegate for CPU.');
      console.error('I0000 00:00:1 gl_context.cc:369] GL version');
      console.error('real problem', 1);
      return 7;
    });
    expect(r).toBe(7);
    expect(spy.mock.calls).toEqual([['real problem', 1]]);
    expect(console.error).toBe(spy);
  });

  it('stays quiet until an async call settles, and restores after a throw', async () => {
    const spy = vi.fn();
    console.error = spy;
    await quietly(async () => {
      await Promise.resolve();
      console.error('INFO: late');
    });
    expect(spy).not.toHaveBeenCalled();
    expect(console.error).toBe(spy);
    expect(() =>
      quietly(() => {
        throw new Error('x');
      }),
    ).toThrow('x');
    expect(console.error).toBe(spy);
  });
});
