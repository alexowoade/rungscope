import { describe, expect, it } from 'vitest';
import { defaultClock } from '../../src/verifier/clock';

describe('defaultClock', () => {
  it('returns finite, non-decreasing millisecond readings', () => {
    const a = defaultClock.now();
    const b = defaultClock.now();
    expect(Number.isFinite(a)).toBe(true);
    expect(Number.isFinite(b)).toBe(true);
    expect(b).toBeGreaterThanOrEqual(a);
  });
});
