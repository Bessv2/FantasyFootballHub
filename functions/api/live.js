/**
 * GET /api/live?week=14
 *
 * Every team's roster with live fantasy points for one week, read from ESPN
 * on the visitor's behalf. The Matchup page polls this every 30 seconds while
 * games are on; the published data only moves with each build (every 5
 * minutes at best), which is too slow to follow a game.
 *
 * The league is private, so ESPN wants the league's cookies. They live in the
 * Pages project's own secrets (ESPN_S2, ESPN_SWID), copied there by the update
 * workflow, and never leave this function. The logic, and its tests, live in
 * scripts/lib/liverosters.mjs.
 */

import league from '../../config/league.json';
import { createLiveHandler } from '../../scripts/lib/liverosters.mjs';

const handle = createLiveHandler({ leagueId: league.leagueId, season: league.currentSeason });

export const onRequestGet = ({ request, env, waitUntil }) => handle(request, env, waitUntil);
