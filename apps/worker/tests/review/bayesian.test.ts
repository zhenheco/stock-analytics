import { describe, it, expect } from 'vitest';
import { bayesianUpdate } from '../../src/review/bayesian';

describe('bayesianUpdate', () => {
  it('returns current weight when no data (hits + misses === 0)', () => {
    expect(bayesianUpdate(1.5, 0, 0, 0, 5)).toBe(1.5);
  });

  it('increases weight when all hits', () => {
    // hitRate = 1.0, adjustment = (1.0 - 0.5) * 0.2 = 0.1
    // proposed = 1.0 + 0.1 * 1.0 = 1.1
    const result = bayesianUpdate(1.0, 10, 0, 0, 5);
    expect(result).toBe(1.1);
  });

  it('decreases weight when all misses', () => {
    // hitRate = 0.0, adjustment = (0.0 - 0.5) * 0.2 = -0.1
    // proposed = 1.0 + (-0.1) * 1.0 = 0.9
    const result = bayesianUpdate(1.0, 0, 10, 0, 5);
    expect(result).toBe(0.9);
  });

  it('no change when hit rate is exactly 50%', () => {
    // hitRate = 0.5, adjustment = 0
    const result = bayesianUpdate(1.0, 5, 5, 0, 5);
    expect(result).toBe(1.0);
  });

  it('clamps to upper bound', () => {
    // With a very high weight near bound
    const result = bayesianUpdate(4.95, 10, 0, 0, 5);
    expect(result).toBeLessThanOrEqual(5);
  });

  it('clamps to lower bound', () => {
    // With a very low weight near bound
    const result = bayesianUpdate(0.05, 0, 10, 0, 5);
    expect(result).toBeGreaterThanOrEqual(0);
  });

  it('uses base of 1 when currentWeight is 0', () => {
    // hitRate = 1.0, adjustment = 0.1, base = 1 (since |0| = 0)
    // proposed = 0 + 0.1 * 1 = 0.1
    const result = bayesianUpdate(0, 10, 0, -5, 5);
    expect(result).toBe(0.1);
  });

  it('small sample does not cause large swings', () => {
    // 1 hit, 0 misses: hitRate = 1.0, adjustment = 0.1
    // proposed = 2.0 + 0.1 * 2.0 = 2.2
    const result = bayesianUpdate(2.0, 1, 0, 0, 5);
    expect(result).toBe(2.2);
    // Only 10% change even with 100% hit rate
    expect(Math.abs(result - 2.0) / 2.0).toBeLessThan(0.15);
  });

  it('rounds to 2 decimal places', () => {
    // 3 hits, 1 miss: hitRate = 0.75, adjustment = (0.75-0.5)*0.2 = 0.05
    // proposed = 1.33 + 0.05 * 1.33 = 1.33 + 0.0665 = 1.3965 -> 1.4
    const result = bayesianUpdate(1.33, 3, 1, 0, 5);
    const decimalPlaces = result.toString().split('.')[1]?.length ?? 0;
    expect(decimalPlaces).toBeLessThanOrEqual(2);
  });

  it('handles negative weights correctly', () => {
    // currentWeight = -1.0, all hits: adjustment = 0.1, base = |-1.0| = 1.0
    // proposed = -1.0 + 0.1 * 1.0 = -0.9
    const result = bayesianUpdate(-1.0, 10, 0, -5, 5);
    expect(result).toBe(-0.9);
  });
});
