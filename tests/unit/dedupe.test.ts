import { describe, expect, it } from 'vitest';
import { dedupeKey, normalizeCompany } from '../../src/discovery/dedupe.ts';

describe('normalizeCompany', () => {
  it.each([
    ['JPMorgan Chase & Co.', 'jpmorganchase'],
    ['JPMorganChase', 'jpmorganchase'],
    ['Capital One', 'capitalone'],
    ['Tyler Technologies, Inc.', 'tylertechnologies'],
    ['The Toyota Group', 'toyota'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeCompany(input)).toBe(expected);
  });
});

describe('dedupeKey', () => {
  it('matches the same job reported by an ATS board and by Google Jobs', () => {
    const fromBoard = dedupeKey('JPMorgan Chase', 'Sr. QA Engineer - R123456', 'plano');
    const fromGoogle = dedupeKey('JPMorgan Chase & Co.', 'Senior QA Engineer', 'plano');
    expect(fromGoogle).toBe(fromBoard);
  });

  it('keeps the same title in two different cities apart', () => {
    expect(dedupeKey('Capital One', 'QA Engineer', 'plano')).not.toBe(dedupeKey('Capital One', 'QA Engineer', 'remote'));
  });
});
