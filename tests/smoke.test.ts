import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

describe('RungScope scaffold', () => {
  it('runs deterministic unit tests', () => {
    expect(1 + 1).toBe(2);
  });

  it('runs fast-check property tests', () => {
    fc.assert(
      fc.property(fc.boolean(), (bit) => {
        return !(!bit) === bit;
      }),
    );
  });
});
