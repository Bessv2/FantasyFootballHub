/**
 * The league-hosted playoff bracket: CPU team excluded, a play-in between the
 * two lowest eligible seeds, then an 8-team bracket decided on weekly scores.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { computeBracket, seedTeams, bestBallScore, liveRosterScore } from '../scripts/lib/bracket.mjs';

// Final 2026 regular-season order (team ids), CPU Team 1 (id 9) 4th.
const ORDER = [8, 2, 5, 9, 1, 10, 4, 7, 6, 3];
const standings = ORDER.map((teamId) => ({ teamId }));
const config = {
  enabled: true,
  excluded: [{ teamId: 9, reason: 'CPU' }],
  bracketSize: 8,
  playIn: { week: 14 },
  rounds: [
    { name: 'Quarterfinals', week: 15 },
    { name: 'Semifinals', week: 16 },
    { name: 'Final', week: 17, scoring: 'bestBall' },
  ],
};

/** Scores where the higher seed always wins, except where `upsets` says. */
const scores = (weeks, upsets = {}) => (week, teamId) => {
  if (!weeks.includes(week)) return null;
  const seed = seedTeams(standings, [9]).find((s) => s.teamId === teamId).seed;
  return { score: 200 - seed + (upsets[`${week}:${teamId}`] ?? 0), final: true };
};
const g = (b, id) => b.games.find((x) => x.id === id);

describe('seeding', () => {
  test('the CPU team is skipped and everyone below moves up', () => {
    assert.deepEqual(seedTeams(standings, [9]).map((s) => s.teamId), [8, 2, 5, 1, 10, 4, 7, 6, 3]);
  });

  test('seeds 1-7 are in, 8 and 9 meet in the play-in, the CPU team is excluded', () => {
    const b = computeBracket({ config, standings, scoreOf: () => null });
    assert.deepEqual(b.seeds.filter((s) => s.status === 'playIn').map((s) => s.teamId), [6, 3]);
    assert.equal(b.seeds.filter((s) => s.status === 'bracket').length, 7);
    assert.deepEqual(b.excluded.map((e) => e.teamId), [9]);
    assert.deepEqual([g(b, 'playin').a.teamId, g(b, 'playin').b.teamId], [6, 3]);
    assert.equal(g(b, 'playin').week, 14);
    // The 1 seed waits for the play-in winner.
    assert.equal(g(b, 'qf1').a.teamId, 8);
    assert.equal(g(b, 'qf1').b, null);
  });
});

describe('advancing', () => {
  test('the play-in winner becomes the 8 seed and meets the 1 seed', () => {
    const b = computeBracket({ config, standings, scoreOf: scores([14], { '14:3': 10 }) });
    assert.equal(g(b, 'playin').winner, 3); // the 9 seed upsets the 8
    assert.equal(g(b, 'qf1').b.teamId, 3);
    assert.equal(g(b, 'qf1').status, 'pending');
  });

  test('once the play-in is final, the winner is in and the loser is out', () => {
    // Dec 2026: Drake Maye Touch You (6) beat Old man's club (3); the site
    // still called both "Play-in" and Old man's club "In playoff spot".
    const done = computeBracket({ config, standings, scoreOf: scores([14]) });
    const status = (b, id) => b.seeds.find((s) => s.teamId === id).status;
    assert.equal(status(done, 6), 'bracket');
    assert.equal(status(done, 3), 'out');
    // Undecided or still being played: both stay in the play-in.
    for (const scoreOf of [() => null, (w) => (w === 14 ? { score: 50, final: false } : null)]) {
      const b = computeBracket({ config, standings, scoreOf });
      assert.equal(status(b, 6), 'playIn');
      assert.equal(status(b, 3), 'playIn');
    }
  });

  test('a full run to the final, champion and third place', () => {
    const b = computeBracket({ config, standings, scoreOf: scores([14, 15, 16, 17]) });
    assert.deepEqual(['qf1', 'qf2', 'qf3', 'qf4'].map((id) => g(b, id).winner), [8, 1, 2, 5]);
    assert.deepEqual([g(b, 'sf1').winner, g(b, 'sf2').winner], [8, 2]);
    assert.equal(b.places.first.teamId, 8);
    assert.equal(b.places.second.teamId, 2);
    assert.equal(b.places.third.teamId, 5); // 3 seed beats the 4 seed
  });

  test('a week still being played is live, with no winner', () => {
    const b = computeBracket({ config, standings, scoreOf: (w, t) => (w === 14 ? { score: 50, final: false } : null) });
    assert.equal(g(b, 'playin').status, 'live');
    assert.equal(g(b, 'playin').winner, null);
  });

  test('a tie goes to the higher seed', () => {
    const b = computeBracket({ config, standings, scoreOf: (w) => (w === 14 ? { score: 100, final: true } : null) });
    assert.equal(g(b, 'playin').winner, 6);
    assert.equal(g(b, 'playin').tiebreak, 'higher seed');
  });

  test('manual scores override and count as final', () => {
    const manual = { ...config, manualScores: { 14: { 3: 180, 6: 120 } } };
    const b = computeBracket({ config: manual, standings, scoreOf: () => ({ score: 1, final: false }) });
    assert.equal(g(b, 'playin').winner, 3);
  });
});

test('live score: starters only, and a starter yet to play adds nothing', () => {
  const roster = [
    { playerId: 1, started: true, points: 21.4 },
    { playerId: 2, started: true, points: null }, // game not kicked off
    { playerId: 3, started: true, points: 9.06 },
    { playerId: 4, started: false, points: 30 }, // bench
  ];
  assert.equal(liveRosterScore(roster), 30.46);
  assert.equal(liveRosterScore([]), 0);
});

test('best ball: the best legal lineup, IR left out', () => {
  const slots = [{ slotId: 0, count: 1 }, { slotId: 7, count: 1 }];
  const roster = [
    { playerId: 1, position: 'QB', points: 20, slotId: 20 },
    { playerId: 2, position: 'QB', points: 15, slotId: 20 },
    { playerId: 3, position: 'WR', points: 12, slotId: 4 },
    { playerId: 4, position: 'WR', points: 40, slotId: 21 },
  ];
  assert.equal(bestBallScore(roster, slots), 35); // QB 20 + OP 15; IR WR excluded
});
