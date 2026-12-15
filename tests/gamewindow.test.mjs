import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loopMode, scoreboardGames, windowMode, easternClock, GRACE_AFTER_LIVE_MS } from '../scripts/lib/gamewindow.mjs';

const at = (iso) => Date.parse(iso);
const now = at('2026-12-13T19:00:00Z'); // Sunday 2 PM Eastern
const game = (state, kickoff) => ({ state, kickoff: at(kickoff) });

describe('loopMode (should the update job stay on?)', () => {
  test('live while any game is in progress', () => {
    assert.equal(loopMode([game('post', '2026-12-13T18:00:00Z'), game('in', '2026-12-13T18:00:00Z')], now), 'live');
  });
  test('pregame when a kickoff is within two hours', () => {
    assert.equal(loopMode([game('pre', '2026-12-13T20:30:00Z')], now), 'pregame');
  });
  test('done when the next kickoff is further off', () => {
    assert.equal(loopMode([game('pre', '2026-12-14T01:20:00Z')], now), 'done');
  });
  test('done on a quiet day with every game final', () => {
    assert.equal(loopMode([game('post', '2026-12-13T18:00:00Z')], now), 'done');
    assert.equal(loopMode([], now), 'done');
  });
  test('stays live for a grace period after the last game ends', () => {
    const games = [game('post', '2026-12-13T18:00:00Z')];
    assert.equal(loopMode(games, now, now - 5 * 60_000), 'live');
    assert.equal(loopMode(games, now, now - GRACE_AFTER_LIVE_MS - 1), 'done');
  });
  test('a delayed kickoff still counts, an old "pre" game does not', () => {
    assert.equal(loopMode([game('pre', '2026-12-13T18:30:00Z')], now), 'pregame');
    assert.equal(loopMode([game('pre', '2026-12-13T12:00:00Z')], now), 'done');
  });
});

describe('scoreboardGames', () => {
  test('reads state and kickoff from ESPN events', () => {
    const json = { events: [{ date: '2026-12-13T18:00Z', status: { type: { state: 'in' } } }, {}] };
    assert.deepEqual(scoreboardGames(json), [
      { state: 'in', kickoff: at('2026-12-13T18:00Z') },
      { state: 'pre', kickoff: null },
    ]);
  });
});

describe('windowMode (fallback when the scoreboard is down)', () => {
  test('uses Eastern time, daylight saving included', () => {
    assert.deepEqual(easternClock(at('2026-12-13T19:00:00Z')), { day: 0, minutes: 14 * 60 });
    assert.deepEqual(easternClock(at('2026-10-04T18:00:00Z')), { day: 0, minutes: 14 * 60 });
  });
  test('the usual game windows', () => {
    assert.equal(windowMode(at('2026-12-13T19:00:00Z')), 'live'); // Sunday 2 PM
    assert.equal(windowMode(at('2026-12-13T14:00:00Z')), 'done'); // Sunday 9 AM
    assert.equal(windowMode(at('2026-12-18T02:00:00Z')), 'live'); // Thursday 9 PM
    assert.equal(windowMode(at('2026-12-16T02:00:00Z')), 'done'); // Tuesday 9 PM
    assert.equal(windowMode(at('2026-12-15T04:59:00Z')), 'live'); // Monday 11:59 PM
  });
});
