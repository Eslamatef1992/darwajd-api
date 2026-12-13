import { describe, expect, it } from 'vitest';
import { fromFils, percentOf, toFils } from '../src/lib/money.js';

describe('money', () => {
  it('parses KWD strings into fils exactly', () => {
    expect(toFils('2.900')).toBe(2900);
    expect(toFils('0.1')).toBe(100);
    expect(toFils(3.5)).toBe(3500);
    expect(toFils('-1.250')).toBe(-1250);
    expect(toFils(null)).toBe(0);
  });
  it('formats fils with 3 decimals', () => {
    expect(fromFils(2900)).toBe('2.900');
    expect(fromFils(5)).toBe('0.005');
    expect(fromFils(-1250)).toBe('-1.250');
  });
  it('rounds percentages to the nearest fils', () => {
    expect(percentOf(2900, 5)).toBe(145);
    expect(percentOf(1001, 50)).toBe(501);
  });
});
