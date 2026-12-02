import { describe, expect, it } from 'vitest';
import meta from '../../../data/jobs-meta.json';
import jobsData from '../../data/jobs.json';
import type { JobsData } from '../../data/types';
import { payChangeDue } from './PayChange';

const DATA = jobsData as JobsData;
const META = meta.jobs as Record<string, { payChange?: unknown }>;

describe('announced pay changes', () => {
  const withChange = DATA.jobs.filter((j) => j.payChange);

  it('jobs.json carries every payChange from jobs-meta.json (rebuild with build_data.py if not)', () => {
    for (const [job, m] of Object.entries(META)) {
      expect(DATA.jobs.find((j) => j.job === job)?.payChange, job).toEqual(m.payChange);
    }
  });

  it.each(withChange.map((j) => [j.job, j.payChange!] as const))('%s note is well formed', (_job, c) => {
    expect(c.announced).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(c.announced))).toBe(false);
    expect(c.due.trim()).not.toBe('');
    if (c.dueBy !== undefined) {
      expect(c.dueBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(c.dueBy >= c.announced, 'dueBy is on or after the announcement').toBe(true);
    }
    expect(c.lines.length).toBeGreaterThan(0);
    for (const line of c.lines) {
      expect(line.trim()).not.toBe('');
      expect(line).not.toMatch(/[–—]/);
    }
  });
});

describe('payChangeDue', () => {
  const c = { announced: '2026-10-28', due: 'the weekend of Oct 31', dueBy: '2026-11-01', lines: ['x'] };

  it('is still coming through the whole last day (UTC)', () => {
    expect(payChangeDue(c, Date.UTC(2026, 9, 30))).toBe(false);
    expect(payChangeDue(c, Date.UTC(2026, 10, 1, 23, 59, 58))).toBe(false);
  });

  it('has passed from the day after', () => {
    expect(payChangeDue(c, Date.UTC(2026, 10, 2))).toBe(true);
    expect(payChangeDue(c, Date.UTC(2026, 11, 2))).toBe(true);
  });

  it('without a dueBy the note keeps its future wording', () => {
    expect(payChangeDue({ announced: '2026-10-28', due: 'soon', lines: ['x'] }, Date.UTC(2030, 0, 1))).toBe(false);
  });
});
