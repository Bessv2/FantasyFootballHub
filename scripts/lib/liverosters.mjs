/**
 * Live rosters for the Matchup page.
 *
 * Shared by the build and by the Cloudflare Pages Function at
 * functions/api/live.js, which calls ESPN on the visitor's behalf during games
 * so the Matchup page can update every 30 seconds instead of waiting for the
 * next build. Pure: no Node or Workers APIs, so both runtimes can import it.
 */

import { normalizeCurrentRosters } from './normalize.mjs';

/** The ESPN URL for every team's roster, with live stats, in one week. */
export function liveRostersUrl(leagueId, season, week) {
  return (
    `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}` +
    `/segments/0/leagues/${leagueId}?view=mRoster&scoringPeriodId=${week}`
  );
}

/**
 * Only what the Matchup page shows. The rest of a roster entry (ownership,
 * touchdowns for the challenges) stays with the build.
 */
const keep = (p) => ({
  playerId: p.playerId,
  name: p.name,
  position: p.position,
  proTeam: p.proTeam,
  slot: p.slot,
  slotId: p.slotId,
  started: p.started,
  injuryStatus: p.injuryStatus ?? null,
  locked: p.locked,
  points: p.points,
  projected: p.projected,
});

/**
 * Turns ESPN's mRoster payload into [{teamId, roster}] in the same shape the
 * build writes to teams-<year>.json, so the page can swap one for the other.
 * Points are null until a player's game has kicked off, as in the build.
 */
export function liveRosters(raw, week) {
  const byTeam = normalizeCurrentRosters(raw, new Map(), week);
  return [...byTeam].map(([teamId, roster]) => ({ teamId, roster: roster.map(keep) }));
}

/** ESPN is asked at most this often per week, however many people watch. */
export const LIVE_FRESH_MS = 20_000;

const json = (body, status = 200, maxAge = 0) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });

/**
 * The request handler behind GET /api/live?week=N, built here rather than in
 * functions/ so the tests can drive it with a stand-in for ESPN.
 *
 * It answers for one league and a week number only, and returns nothing the
 * published site does not already show. Without the cookies it answers 503,
 * and the page falls back to the published data.
 */
export function createLiveHandler({ leagueId, season, fetchImpl = (...a) => fetch(...a), freshMs = LIVE_FRESH_MS }) {
  // Per-isolate copy. Cloudflare keeps an isolate warm between requests, so
  // this absorbs most of the polling even where the Cache API does nothing.
  const memo = new Map();

  return async function handle(request, env = {}, waitUntil = null) {
    const url = new URL(request.url);
    const week = Number(url.searchParams.get('week'));
    if (!Number.isInteger(week) || week < 1 || week > 18) return json({ error: 'bad-week' }, 400);
    if (!env.ESPN_S2 || !env.ESPN_SWID) return json({ error: 'not-configured' }, 503);

    const year = Number(env.SEASON) || season;
    const key = `${year}/${week}`;
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < freshMs) return json(hit.body, 200, 10);

    const cache = globalThis.caches?.default;
    const cacheKey = cache ? new Request(`https://live-cache.invalid/v1/${key}`) : null;
    try {
      const cached = await cache?.match(cacheKey);
      if (cached) return cached;
    } catch {
      // No Cache API on this host; the memo still helps.
    }

    let res;
    try {
      res = await fetchImpl(liveRostersUrl(leagueId, year, week), {
        headers: {
          cookie: `espn_s2=${env.ESPN_S2}; SWID=${env.ESPN_SWID}`,
          accept: 'application/json',
          // ESPN refuses requests that do not look like a browser.
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        },
      });
    } catch {
      return json({ error: 'espn-unreachable' }, 502);
    }
    if (!res.ok) return json({ error: 'espn', status: res.status }, 502);

    let raw;
    try {
      raw = await res.json();
    } catch {
      return json({ error: 'espn-bad-json' }, 502);
    }

    const body = { season: year, week, fetchedAt: new Date().toISOString(), teams: liveRosters(raw, week) };
    memo.set(key, { at: Date.now(), body });
    if (cache && waitUntil) {
      // Best effort only: where the Cache API is a no-op this changes nothing.
      waitUntil(cache.put(cacheKey, json(body, 200, freshMs / 1000)).catch(() => {}));
    }
    return json(body, 200, 10);
  };
}
