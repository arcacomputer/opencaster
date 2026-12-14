import { describe, expect, it } from 'vitest';
import { postTime, socialCount } from './presentation';

describe('timeline labels', () => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  it('uses compact relative dates and rejects invalid timestamps', () => {
    expect(postTime('2026-11-04T11:59:59Z', now)).toBe('now');
    expect(postTime('2026-11-04T11:55:00Z', now)).toBe('5m');
    expect(postTime('2026-11-04T09:00:00Z', now)).toBe('3h');
    expect(postTime('2026-11-02T12:00:00Z', now)).toBe('2d');
    expect(postTime('invalid', now)).toBeNull();
  });
  it('switches units at each boundary and formats calendar dates in the device locale', () => {
    const at = (offset: number) => new Date(now + offset).toISOString();
    expect(postTime(at(-60_000), now)).toBe('1m');
    expect(postTime(at(-3_600_000), now)).toBe('1h');
    expect(postTime(at(-86_400_000), now)).toBe('1d');
    for (const offset of [-604_800_000, 86_400_000]) {
      const expected = new Date(now + offset).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      expect(postTime(at(offset), now)).toBe(expected);
    }
  });
  it('keeps invalid counts off the timeline and abbreviates large counts', () => {
    expect(socialCount(NaN)).toBe('');
    expect(socialCount(-1)).toBe('');
    expect(socialCount(0)).toBe('');
    expect(socialCount(42)).toBe('42');
    expect(socialCount(1200)).toBe(new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(1200));
  });
});
