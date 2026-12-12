import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { liveRosters, liveRostersUrl, createLiveHandler } from '../scripts/lib/liverosters.mjs';

const stats = (week, actual, projected) => [
  { scoringPeriodId: week, statSourceId: 0, appliedTotal: actual },
  { scoringPeriodId: week, statSourceId: 1, appliedTotal: projected },
];
const entry = (id, name, slotId, locked, actual, projected) => ({
  playerId: id,
  lineupSlotId: slotId,
  playerPoolEntry: {
    lineupLocked: locked,
    player: { id, fullName: name, defaultPositionId: 1, proTeamId: 21, injuryStatus: 'ACTIVE', stats: stats(14, actual, projected) },
  },
});
const raw = {
  teams: [
    { id: 6, roster: { entries: [entry(1, 'Kicked Off', 0, true, 12.345, 17.5), entry(2, 'Not Yet', 20, false, 0, 9)] } },
    { id: 3, roster: { entries: [entry(3, 'Other Team', 7, true, 4, 15)] } },
  ],
};

describe('liveRosters', () => {
  test('keeps points only once a game has kicked off, like the build', () => {
    const teams = liveRosters(raw, 14);
    assert.deepEqual(teams.map((t) => t.teamId), [6, 3]);
    const [kicked, notYet] = teams[0].roster;
    assert.equal(kicked.points, 12.35);
    assert.equal(kicked.projected, 17.5);
    assert.equal(kicked.slot, 'QB');
    assert.equal(kicked.started, true);
    assert.equal(notYet.points, null);
    assert.equal(notYet.started, false);
    assert.equal(teams[1].roster[0].slot, 'OP');
  });

  test('sends only the fields the Matchup page shows', () => {
    const [p] = liveRosters(raw, 14)[0].roster;
    assert.deepEqual(Object.keys(p).sort(), [
      'injuryStatus', 'locked', 'name', 'playerId', 'points', 'position', 'proTeam', 'projected', 'slot', 'slotId', 'started',
    ]);
  });

  test('URL asks for one league and one week', () => {
    assert.equal(
      liveRostersUrl(274568741, 2026, 14),
      'https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/2026/segments/0/leagues/274568741?view=mRoster&scoringPeriodId=14'
    );
  });
});

describe('GET /api/live', () => {
  const env = { ESPN_S2: 's2-value', ESPN_SWID: '{SWID}' };
  const espn = (body, status = 200) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    };
    return { calls, fetchImpl };
  };
  const get = (handle, qs, e = env) => handle(new Request(`https://hub.example/api/live${qs}`), e);

  test('rejects a missing or out-of-range week without calling ESPN', async () => {
    const { calls, fetchImpl } = espn(raw);
    const handle = createLiveHandler({ leagueId: 1, season: 2026, fetchImpl });
    for (const qs of ['', '?week=0', '?week=19', '?week=1.5', '?week=abc']) {
      assert.equal((await get(handle, qs)).status, 400, qs);
    }
    assert.equal(calls.length, 0);
  });

  test('answers 503 when the cookies are not set, so the page falls back', async () => {
    const { calls, fetchImpl } = espn(raw);
    const handle = createLiveHandler({ leagueId: 1, season: 2026, fetchImpl });
    const res = await get(handle, '?week=14', {});
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'not-configured' });
    assert.equal(calls.length, 0);
  });

  test('sends the cookies to ESPN and never back to the browser', async () => {
    const { calls, fetchImpl } = espn(raw);
    const handle = createLiveHandler({ leagueId: 274568741, season: 2026, fetchImpl });
    const res = await get(handle, '?week=14');
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /leagues\/274568741\?view=mRoster&scoringPeriodId=14$/);
    assert.equal(calls[0].init.headers.cookie, 'espn_s2=s2-value; SWID={SWID}');
    const text = await res.text();
    assert.ok(!text.includes('s2-value') && !text.includes('{SWID}'));
    const body = JSON.parse(text);
    assert.equal(body.week, 14);
    assert.equal(body.teams.length, 2);
  });

  test('asks ESPN once per window however many people poll', async () => {
    const { calls, fetchImpl } = espn(raw);
    const handle = createLiveHandler({ leagueId: 1, season: 2026, fetchImpl });
    await get(handle, '?week=14');
    await get(handle, '?week=14');
    await get(handle, '?week=14');
    assert.equal(calls.length, 1);
    await get(handle, '?week=15');
    assert.equal(calls.length, 2);
  });

  test('reports an ESPN failure as 502 instead of passing it through', async () => {
    const { fetchImpl } = espn({ messages: ['nope'] }, 401);
    const handle = createLiveHandler({ leagueId: 1, season: 2026, fetchImpl });
    const res = await get(handle, '?week=14');
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'espn', status: 401 });
  });

  test('a network error is a 502 too', async () => {
    const handle = createLiveHandler({
      leagueId: 1, season: 2026, fetchImpl: async () => { throw new Error('down'); },
    });
    assert.equal((await get(handle, '?week=14')).status, 502);
  });
});

describe('gameRemaining (Matchup live projection)', async () => {
  const { gameRemaining } = await import('../docs/assets/live.js');
  test('whole game before kickoff, none once final', () => {
    assert.equal(gameRemaining({ isLive: false, isFinal: false }), 1);
    assert.equal(gameRemaining({ isLive: false, isFinal: true }), 0);
  });
  test('share of regulation left from quarter and clock', () => {
    assert.equal(gameRemaining({ isLive: true, period: 1, clock: 900 }), 1);
    assert.equal(gameRemaining({ isLive: true, period: 2, clock: 0 }), 0.5);
    assert.equal(gameRemaining({ isLive: true, period: 3, clock: 450 }), 0.375);
    assert.equal(gameRemaining({ isLive: true, period: 4, clock: 0 }), 0);
  });
  test('overtime counts as almost done', () => {
    assert.ok(gameRemaining({ isLive: true, period: 5, clock: 300 }) < 0.05);
  });
});
