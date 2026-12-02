import { describe, expect, it } from 'vitest';
import eventLive from '../../data/event-live.json';
import { EVENT, fmtDate, GAME_COUNT, META, NEW_GAMES, possessive, PREVIEW, VISIBLE_GAMES, whenKind } from './common';

describe('event games', () => {
  it('possessive drops the extra s after a name ending in s', () => {
    expect(possessive('Luma Nightmares')).toBe("Luma Nightmares'");
    expect(possessive('Lumarine 2026')).toBe("Lumarine 2026's");
  });

  it('once live, shows only the active games', () => {
    if (PREVIEW) return;
    expect(VISIBLE_GAMES.map((g) => g.key)).toEqual(EVENT.minigames.filter((g) => META.activeGames.includes(g.key)).map((g) => g.key));
  });

  it('counts new games without a guide alongside the guided ones, each with a summary', () => {
    expect(GAME_COUNT).toBe(VISIBLE_GAMES.length + NEW_GAMES.length);
    expect(NEW_GAMES).toEqual(PREVIEW ? [] : META.newGames);
    for (const n of NEW_GAMES) expect(n.summary.length, n.name).toBeGreaterThan(10);
  });
});

describe('event state', () => {
  it('the nav switch follows event.json: an ended event is never listed', () => {
    expect(eventLive.listed).toBe(!META.ended && (META.listed || META.live));
    expect(eventLive.name).toBe(META.name);
    if (META.ended) expect(eventLive.listed).toBe(false);
  });

  it('an ended event is worded in the past, with or without an end date', () => {
    const now = Date.UTC(2026, 11, 2);
    expect(whenKind({ start: '2026-10-15', end: '2026-11-08' }, true, now)).toBe('ran');
    expect(whenKind({ start: '2026-10-15', end: null }, true, now)).toBe('started-ended');
    expect(whenKind({ start: null, end: '2026-11-08' }, true, now)).toBe('ended-on');
    expect(whenKind({ start: null, end: null }, true, now)).toBe('ended');
  });

  it('a running or coming event goes by its start date, in UTC', () => {
    expect(whenKind({ start: '2026-10-15', end: '2026-10-29' }, false)).toBe('range');
    expect(whenKind({ start: null, end: null }, false)).toBe('unknown');
    expect(whenKind({ start: '2026-10-15', end: null }, false, Date.UTC(2026, 9, 14, 23, 59))).toBe('starts');
    expect(whenKind({ start: '2026-10-15', end: null }, false, Date.UTC(2026, 9, 15))).toBe('started');
  });

  it('dates read the same in every time zone', () => {
    expect(fmtDate('2026-10-15')).toBe('October 15, 2026');
    expect(fmtDate(null)).toBeNull();
  });
});
