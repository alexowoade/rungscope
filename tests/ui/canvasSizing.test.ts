import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { backingStoreSize } from '../../src/ui/canvasSizing';

/** Fixed seed so any failure reproduces identically (rerun with the printed path to shrink). */
const SEED = 35;

const cssSize = fc.double({ min: 0.01, max: 10_000, noNaN: true });
const dpr = fc.double({ min: 0.25, max: 8, noNaN: true });

describe('backingStoreSize', () => {
  // Feature: instrument-ui, Property 35: Canvas backing-store sizing formula
  it('Property 35: equals Math.round(css * dpr) per axis, as whole pixels', () => {
    // **Validates: Requirements 6.12, 9.1**
    fc.assert(
      fc.property(cssSize, cssSize, dpr, (w, h, ratio) => {
        const size = backingStoreSize(w, h, ratio);
        expect(size.widthPx).toBe(Math.round(w * ratio));
        expect(size.heightPx).toBe(Math.round(h * ratio));
        expect(Number.isInteger(size.widthPx)).toBe(true);
        expect(Number.isInteger(size.heightPx)).toBe(true);
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  it('computes known examples (DPR 1, 1.5, 2 and fractional rounding)', () => {
    expect(backingStoreSize(640, 360, 1)).toEqual({ widthPx: 640, heightPx: 360 });
    expect(backingStoreSize(641, 361, 1.5)).toEqual({ widthPx: 962, heightPx: 542 });
    expect(backingStoreSize(640, 360, 2)).toEqual({ widthPx: 1280, heightPx: 720 });
    expect(backingStoreSize(100.4, 100.6, 1)).toEqual({ widthPx: 100, heightPx: 101 });
  });
});
