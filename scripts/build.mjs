/**
 * Turns data/raw/ into the JSON the site actually loads (data/derived/).
 *
 *   node scripts/build.mjs
 *   node scripts/build.mjs --fixtures   (build from synthetic test data instead)
 *
 * Safe to run against an empty league: it produces a valid, complete payload
 * that says "nothing has happened yet" rather than failing or inventing zeros.
 */

import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { projectRoot } from './lib/espn.mjs';
import { normalizeSeason, PHASE } from './lib/normalize.mjs';
import { resolvePosition, PRO_TEAM } from './lib/constants.mjs';
import {
  buildTeamWeeks,
  computeTeamStats,
  computeStandings,
  computePowerRankings,
  computePrizes,
  computeWeeklyHighScores,
  computePositionalStats,
} from './lib/analytics.mjs';
import { analyzeDraft, buildPlayerWeekPoints } from './lib/draft.mjs';
import { simulateLineup, calibrateProjections } from './lib/lineupsim.mjs';
import { computeLedger, computePayouts, challengePayout, splitPot, mergeMoneyConfig } from './lib/money.mjs';
import { buildChallengeSchedule, computeChallenges, challengeLeaderboard } from './lib/challenges.mjs';
import { sanitizeTeamLogo } from './lib/images.mjs';
import { buildPlayerCards, normalizeNews } from './lib/playercard.mjs';
import { recommendLineup, coachingReport, waiverTargets } from './lib/advisor.mjs';
import { buildBigBoard } from './lib/bigboard.mjs';
import { computePlayoffOdds } from './lib/odds.mjs';
import { attributeTrades } from './lib/trades.mjs';
import { buildRecaps, completedWeeks } from './lib/recap.mjs';
import { computeBracket, bestBallScore, liveRosterScore } from './lib/bracket.mjs';
import { buildHeadToHead, headToHeadFor, managerIdOf, publicManagerKey } from './lib/h2h.mjs';

const ROOT = projectRoot();
const args = process.argv.slice(2);
const USE_FIXTURES = args.includes('--fixtures');
const RAW = path.join(ROOT, 'data', USE_FIXTURES ? 'fixtures' : 'raw');
// The site is served straight out of docs/, which is what GitHub Pages
// publishes. Writing derived JSON there keeps the published site
// self-contained — no copy step, no chance of the site and its data drifting.
const DERIVED = path.join(ROOT, 'docs', 'data');

const readJson = async (file, fallback = null) => {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    console.warn(`  ! could not parse ${path.relative(ROOT, file)}: ${error.message}`);
    return fallback;
  }
};

async function writeJson(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data), 'utf8');
  const kb = (Buffer.byteLength(JSON.stringify(data)) / 1024).toFixed(1);
  console.log(`  wrote ${path.relative(ROOT, file)} (${kb} KB)`);
}

async function loadSeasonRaw(season) {
  const dir = path.join(RAW, String(season));
  if (!existsSync(dir)) return null;

  const weeksDir = path.join(dir, 'weeks');
  const weeks = [];
  if (existsSync(weeksDir)) {
    const files = (await readdir(weeksDir)).filter((f) => f.endsWith('.json'));
    for (const file of files.sort((a, b) => parseInt(a, 10) - parseInt(b, 10))) {
      const week = parseInt(file, 10);
      const data = await readJson(path.join(weeksDir, file));
      if (data) weeks.push({ week, data });
    }
  }

  // Weeks past ESPN's season, for the league's own playoff bracket.
  const extraDir = path.join(dir, 'extra-weeks');
  const extraWeeks = [];
  if (existsSync(extraDir)) {
    for (const file of (await readdir(extraDir)).filter((f) => f.endsWith('.json'))) {
      const data = await readJson(path.join(extraDir, file));
      if (data) extraWeeks.push({ week: parseInt(file, 10), data });
    }
  }

  return {
    league: await readJson(path.join(dir, 'league.json')),
    draft: await readJson(path.join(dir, 'draft.json')),
    transactions: await readJson(path.join(dir, 'transactions.json')),
    activity: await readJson(path.join(dir, 'activity.json')),
    players: await readJson(path.join(dir, 'players.json'), []),
    current: await readJson(path.join(dir, 'current.json')),
    freeAgents: await readJson(path.join(dir, 'freeagents.json')),
    draftPool: await readJson(path.join(dir, 'draftpool.json')),
    news: await readJson(path.join(dir, 'news.json')),
    schedule: await readJson(path.join(dir, 'schedule.json')),
    weeks,
    extraWeeks,
  };
}

function buildSeason(raw, moneyConfig, playoffsConfig = null) {
  const season = normalizeSeason(raw);

  // Fantasy team logos are URLs ESPN hands back, and ESPN lets a manager point
  // one anywhere. Filtering here — at the top, before anything copies the value
  // downstream — means every consumer sees an already-safe logo or none at all.
  // See scripts/lib/images.mjs for what this is actually protecting against.
  for (const team of season.teams) team.logo = sanitizeTeamLogo(team.logo);

  const teamWeeks = buildTeamWeeks(season);
  // Records and standings are the regular season only. ESPN keeps every team
  // in a winners' or consolation game through Week 16, and counting those
  // would reshuffle the final standings the playoff seeds come from.
  const regularWeeks = teamWeeks.filter((r) => r.week <= season.league.regularSeasonWeeks);
  const teamStats = computeTeamStats(season, regularWeeks);
  const standings = computeStandings(teamStats, season);
  const bracket = buildBracket(season, teamWeeks, standings, playoffsConfig);
  markPlayoffStatus(standings, bracket);
  const power = computePowerRankings(teamStats, teamWeeks);
  const prizes = computePrizes(season, teamStats, teamWeeks);
  const weeklyHigh = computeWeeklyHighScores(teamWeeks, teamStats);
  const positional = computePositionalStats(teamWeeks, teamStats);
  const draft = analyzeDraft(season);

  const oddsStart = performance.now();
  const playoffOdds = computePlayoffOdds(season);
  const oddsMs = Math.round(performance.now() - oddsStart);
  const trades = attributeTrades(season);

  const playerCards = buildPlayerCards({
    players: playerObjectsFor(raw),
    seasonId: season.league.season,
    news: normalizeNews(raw.news?.feeds),
  });

  const challenges = buildChallenges(season, teamStats, teamWeeks, moneyConfig);
  // The ledger needs the same week list the challenges were dealt for, so the
  // pot it splits and the pot the site pays out are the same pot.
  const ledger = moneyConfig.ledgerEnabled
    ? computeLedger(moneyConfig, season, standings.filter((t) => t.playoffStatus !== 'ineligible'), {
        challengeWeeks: challenges.schedule.weeks.map((w) => w.week),
        challenges: challenges.weeks,
        places: bracket?.places ?? null,
      })
    : null;

  // Templated "Week N in review" lines; no model, no network. See lib/recap.mjs.
  const recaps = buildRecaps(season, { teamWeeks, challengeWeeks: challenges.weeks });

  const teamDetail = buildTeamDetail(season, teamStats, teamWeeks, standings, draft, bracket);

  return {
    season, teamWeeks, teamStats, standings, power, prizes,
    weeklyHigh, positional, draft, ledger, teamDetail, challenges, playerCards,
    playoffOdds, oddsMs, trades, recaps, bracket,
  };
}

/**
 * The league's own playoff bracket (config/playoffs.json), scored off ESPN's
 * weekly team scores, or best ball for a week past ESPN's season.
 */
function buildBracket(season, teamWeeks, standings, config) {
  if (!config?.enabled || season.status.weeksPlayed < season.league.regularSeasonWeeks) return null;
  const settled = new Set(completedWeeks(season));
  const rowOf = new Map(teamWeeks.map((r) => [`${r.week}:${r.teamId}`, r]));
  const roundOf = new Map((config.rounds ?? []).map((r) => [r.week, r]));
  const slots = season.league.startingSlots;
  const now = Date.now();
  // ESPN leaves the week being played out of the box scores until it
  // finalises it (early Tuesday), so its score so far comes from the current
  // rosters, once any player's game has kicked off.
  const live = season.currentRosters ?? {};
  const liveWeek = Object.values(live).some((r) => r.some((p) => p.locked)) ? season.adviceWeek : null;

  const scoreOf = (week, teamId) => {
    const extra = season.extraRosters?.[week];
    if (week > season.status.finalScoringPeriod) {
      const roster = extra?.[teamId];
      if (!roster?.some((p) => p.points)) return null;
      const finalAfter = Date.parse(roundOf.get(week)?.finalAfter ?? '');
      return { score: bestBallScore(roster, slots), final: Number.isFinite(finalAfter) && now >= finalAfter };
    }
    const row = rowOf.get(`${week}:${teamId}`);
    if (row) return { score: row.score, final: settled.has(week) };
    if (week === liveWeek && live[teamId]) return { score: liveRosterScore(live[teamId]), final: false };
    return null;
  };

  const teamInfo = new Map(season.teams.map((t) => [t.id, { teamName: t.name, managerName: t.managerName, logo: t.logo }]));
  return computeBracket({ config, standings, scoreOf, teamInfo });
}

/** Seed, play-in, out or ineligible on each standings row. */
function markPlayoffStatus(standings, bracket) {
  if (!bracket) return;
  const seeds = new Map(bracket.seeds.map((s) => [s.teamId, s]));
  const excluded = new Set(bracket.excluded.map((e) => e.teamId));
  for (const t of standings) {
    const s = seeds.get(t.teamId);
    t.seed = s?.seed ?? null;
    t.playoffStatus = excluded.has(t.teamId) ? 'ineligible' : s?.status ?? 'out';
    t.inPlayoffs = t.playoffStatus === 'bracket' || t.playoffStatus === 'playIn';
  }
}

/**
 * The weekly challenge: deal the season's schedule, then score the weeks that
 * have actually been played.
 *
 * The per-week cash is computed here rather than read out of the ledger,
 * because the ledger is never published — the league still has to be able to
 * see what this week is worth. Both sides call splitPot() on the same payout
 * slot, so they cannot drift.
 */
function buildChallenges(season, teamStats, teamWeeks, moneyConfig) {
  const config = moneyConfig.weeklyChallenge ?? {};
  const schedule = buildChallengeSchedule({
    leagueId: season.league.id,
    season: season.league.season,
    weeks: season.league.regularSeasonWeeks,
    salt: config.salt ?? '',
    cadence: config.cadence ?? 'weekly',
    every: config.every ?? null,
    startWeek: config.startWeek ?? 1,
    overrides: config.overrides ?? {},
  });

  const weekNumbers = schedule.weeks.map((w) => w.week);

  // expectedTeams comes from the public config/pot.json. The member list is
  // private and absent from the published build, so counting it here would
  // make the published payout depend on whose machine ran the build.
  const expectedPot =
    (Number(moneyConfig.buyIn) || 0) *
    (Number(moneyConfig.expectedTeams) || moneyConfig.members?.length || season.league.size);
  const { payouts } = computePayouts(moneyConfig, expectedPot);
  const pot = Math.max(0, challengePayout(payouts, moneyConfig));
  const perWeek = new Map(splitPot(pot, weekNumbers).map((w) => [w.week, w.amount]));

  // Only final weeks are scored. A week counts as "played" from the first
  // kickoff, and scoring it then would pay out on Thursday night's partial box
  // score (and reveal next week's card early). It is shown as live until every
  // matchup has a winner, the same rule the recap uses.
  const settled = new Set(completedWeeks(season));
  const resolved = computeChallenges({
    schedule,
    teamWeeks: teamWeeks.filter((r) => settled.has(r.week)),
    teamStats,
    weeksPlayed: Math.max(0, ...settled),
    excludeTeams: config.excludeTeams ?? [],
    awards: config.awards ?? {},
    payouts: perWeek,
  });

  return {
    enabled: config.enabled !== false,
    seed: schedule.seed,
    cadence: schedule.cadence,
    every: schedule.every,
    currency: moneyConfig.currency ?? 'USD',
    pot: Number(pot.toFixed(2)),
    totalWeeks: weekNumbers.length,
    schedule,
    weeks: resolved,
    leaderboard: challengeLeaderboard(resolved, teamStats),
  };
}

/**
 * Everything a single manager wants about their own team: the season log, what
 * they got wrong, what to start next week, and who to pick up.
 *
 * Built per team at build time so the site can deep-link straight to it without
 * shipping the whole league's roster history to every visitor.
 */
function buildTeamDetail(season, teamStats, teamWeeks, standings, draft, bracket = null) {
  const slots = season.league.startingSlots;

  // Each player's scored weeks this season, which set how widely the lineup
  // simulation lets him swing. Zero-point weeks are left out: mostly byes and
  // inactives, which would read as volatility he doesn't have.
  const history = new Map();
  for (const [playerId, weeks] of buildPlayerWeekPoints(season)) {
    history.set(playerId, [...weeks.values()].map((w) => w.points).filter((pts) => pts !== 0));
  }
  // How ESPN's projections have held up in this league's superflex PPR
  // scoring, by position, over every final week. Steers the lineup simulation.
  const final = new Set(completedWeeks(season));
  const calibration = calibrateProjections(
    season.weeks
      .filter((w) => final.has(w.week))
      .flatMap((w) => w.matchups.flatMap((m) => [m.home, m.away]))
      .flatMap((side) => side?.roster ?? [])
  );

  // Who each team plays in the week being advised on: the league's own bracket
  // game in the playoffs (ESPN's pairings then are not league games),
  // otherwise ESPN's schedule.
  const opponentOf = new Map();
  const pair = (a, b) => {
    opponentOf.set(a, b);
    opponentOf.set(b, a);
  };
  const bracketGames = (bracket?.games ?? []).filter((g) => g.week === season.adviceWeek);
  if (bracketGames.length) {
    for (const g of bracketGames) if (g.a && g.b) pair(g.a.teamId, g.b.teamId);
  } else {
    for (const g of season.schedule ?? []) {
      if (g.week !== season.adviceWeek || g.homeTeamId == null || g.awayTeamId == null) continue;
      pair(g.homeTeamId, g.awayTeamId);
    }
  }

  return season.teams
    .filter((t) => !t.isPlaceholder || teamWeeks.some((r) => r.teamId === t.id))
    .map((team) => {
      const stats = teamStats.find((s) => s.teamId === team.id) ?? null;
      const rows = teamWeeks.filter((r) => r.teamId === team.id).sort((a, b) => a.week - b.week);
      const standing = standings.find((s) => s.teamId === team.id) ?? null;
      const roster = season.currentRosters?.[team.id] ?? [];

      return {
        teamId: team.id,
        teamName: team.name,
        abbrev: team.abbrev,
        managerName: team.managerName,
        logo: team.logo,
        isPlaceholder: team.isPlaceholder,
        rank: standing?.rank ?? null,
        inPlayoffs: standing?.inPlayoffs ?? false,
        stats: stats ? (({ weeks, ...rest }) => rest)(stats) : null,

        weekLog: rows.map(({ starters, benchPlayers, ...rest }) => rest),

        roster: roster.map((p) => ({
          playerId: p.playerId, name: p.name, position: p.position,
          proTeam: p.proTeam, slot: p.slot, slotId: p.slotId,
          started: p.started, projected: p.projected, injuryStatus: p.injuryStatus,
          percentOwned: p.percentOwned ?? null, percentStarted: p.percentStarted ?? null,
          locked: p.locked ?? false, points: p.points ?? null,
        })),

        lineupAdvice: recommendLineup(roster, slots),
        lineupSim: (() => {
          const opponentId = opponentOf.get(team.id) ?? null;
          const sim = simulateLineup({
            roster,
            startingSlots: slots,
            benchSlots: season.league.benchSlots,
            freeAgents: season.freeAgents,
            opponentRoster: opponentId !== null ? season.currentRosters?.[opponentId] ?? null : null,
            history,
            calibration,
            seed: `roe-lineup:${season.league.season}:${season.adviceWeek}:${team.id}`,
          });
          if (!sim.available) return sim;
          const opp = season.teams.find((t) => t.id === opponentId);
          return { ...sim, week: season.adviceWeek, opponentTeamId: opponentId, opponentName: opp?.name ?? null };
        })(),
        coaching: coachingReport(rows, slots),
        waivers: waiverTargets(season.freeAgents, roster, slots),

        draftPicks: draft.held
          ? draft.picks.filter((p) => p.teamId === team.id).map((p) => ({
              overall: p.overall, round: p.round, playerName: p.playerName,
              position: p.position, proTeam: p.proTeam,
              seasonPoints: p.seasonPoints, valueDelta: p.valueDelta,
            }))
          : [],

        transactions: season.transactions.filter((t) => t.teamId === team.id).length,

        // All-time, by manager: filled in by main() once every season is built.
        headToHead: [],
        rivalry: null,
      };
    });
}

/**
 * teamStats carries every week's full roster so the analytics can reach it.
 * That must not reach the wire — it inflates the landing payload roughly 50x.
 */
const slim = (rows) => rows.map(({ weeks, ...rest }) => rest);

/**
 * Strips ESPN SWIDs before anything is written to docs/.
 *
 * `ownerIds` holds each manager's SWID — a permanent ESPN account identifier.
 * It cannot authenticate on its own (that needs espn_s2 as well), but docs/ is
 * published to a public GitHub Pages site and the front end only ever reads
 * `managerName`. There is no reason to broadcast every league member's account
 * ID, so it is dropped at the publish boundary rather than carried along.
 */
const stripOwnerIds = (teams) => teams.map(({ ownerIds, ...rest }) => rest);

/**
 * The draft board for the mock draft: one row per draftable player, ranked for
 * this league's actual format.
 */
function buildDraftPool(raw) {
  const rankType = raw.draftPool?.rankType ?? 'PPR';
  const players = (raw.draftPool?.players ?? [])
    .map((entry) => {
      const p = entry?.player;
      if (!p) return null;

      const ranks = p.draftRanksByRankType ?? {};
      const rank = ranks[rankType]?.rank ?? null;
      const stats = p.stats ?? [];
      // splitTypeId 0 + scoringPeriodId 0 is the season total, not a week.
      const seasonProjection = stats.find(
        (s) => s.seasonId === raw.league?.seasonId && s.statSourceId === 1 && s.statSplitTypeId === 0
      )?.appliedTotal;
      const lastSeason = stats.find(
        (s) => s.seasonId === (raw.league?.seasonId ?? 0) - 1 && s.statSourceId === 0 && s.statSplitTypeId === 0
      )?.appliedTotal;

      return {
        playerId: p.id,
        name: p.fullName ?? `Player ${p.id}`,
        position: resolvePosition(p),
        proTeam: PRO_TEAM[p.proTeamId] ?? 'FA',
        rank,
        pprRank: ranks.PPR?.rank ?? null,
        adp: p.ownership?.averageDraftPosition != null
          ? Number(p.ownership.averageDraftPosition.toFixed(1))
          : null,
        auctionValue: ranks[rankType]?.auctionValue ?? null,
        projected: seasonProjection != null ? Number(seasonProjection.toFixed(1)) : null,
        lastSeason: lastSeason != null ? Number(lastSeason.toFixed(1)) : null,
        injuryStatus: p.injuryStatus ?? null,
      };
    })
    .filter((p) => p && p.rank !== null)
    .sort((a, b) => a.rank - b.rank);

  return { rankType, players };
}

/**
 * Every full player object the raw payloads carry, for the card index.
 *
 * Three sources, in priority order — the draft pool is richest (it has the
 * per-stat breakdown), current rosters cover anyone drafted, and the weekly box
 * scores catch players who were rostered earlier and since dropped. First one
 * to claim an id wins, so the richest source is walked first.
 */
function playerObjectsFor(raw) {
  const out = [];

  for (const entry of raw.draftPool?.players ?? []) {
    if (entry?.player) out.push(entry.player);
  }
  for (const team of raw.current?.teams ?? []) {
    for (const entry of team?.roster?.entries ?? []) {
      if (entry?.playerPoolEntry?.player) out.push(entry.playerPoolEntry.player);
    }
  }
  for (const { data } of raw.weeks ?? []) {
    for (const game of data?.schedule ?? []) {
      for (const side of [game?.home, game?.away]) {
        for (const entry of side?.rosterForCurrentScoringPeriod?.entries ?? []) {
          if (entry?.playerPoolEntry?.player) out.push(entry.playerPoolEntry.player);
        }
      }
    }
  }

  return out;
}

/** Human-readable summary of what the league is currently doing. */
function describePhase(season, bracket = null) {
  // The league's own bracket outlives ESPN's season (the Week 17 final), so
  // once it exists it is the phase, whatever ESPN says.
  if (bracket) {
    const open = bracket.games.find((g) => g.status !== 'final' && g.a && g.b);
    const champ = bracket.places.first;
    if (champ) {
      return { headline: 'Season complete', detail: `${champ.teamName} won the championship.`, nextMilestone: null };
    }
    const label = open ? (open.id === 'playin' ? 'Play-in' : open.label.split(':')[0].replace(/ \d$/, '')) : 'Playoffs';
    return {
      headline: `Playoffs: ${label}`,
      detail: open ? `Week ${open.week}. See the Playoffs tab for the bracket.` : 'See the Playoffs tab for the bracket.',
      nextMilestone: open ? `Week ${open.week}` : null,
    };
  }

  const { phase, teamsJoined, weeksPlayed } = season.status;
  const size = season.league.size;
  const draftDate = season.league.draftDate ? new Date(season.league.draftDate) : null;

  switch (phase) {
    case PHASE.EMPTY:
      return {
        headline: 'Waiting on managers',
        detail: `${teamsJoined} of ${size} teams have joined. Send the rest of your invites.`,
        nextMilestone: draftDate ? `Draft: ${draftDate.toDateString()}` : 'Draft date not set yet',
      };
    case PHASE.PRE_DRAFT:
      return {
        headline: 'League is full — draft is next',
        detail: `All ${size} teams claimed. Nothing to analyze until picks are made.`,
        nextMilestone: draftDate ? `Draft: ${draftDate.toDateString()}` : 'Draft date not set yet',
      };
    case PHASE.DRAFTED:
      return {
        headline: 'Drafted — waiting on kickoff',
        detail: 'Draft analysis is live. Standings and prizes unlock after Week 1.',
        nextMilestone: 'Week 1',
      };
    case PHASE.IN_SEASON:
      return {
        headline: `Week ${weeksPlayed} complete`,
        detail: `${weeksPlayed} of ${season.league.regularSeasonWeeks} regular season weeks played.`,
        nextMilestone: `Week ${weeksPlayed + 1}`,
      };
    case PHASE.COMPLETE:
      return {
        headline: 'Season complete',
        detail: 'Final standings and all prizes are settled.',
        nextMilestone: null,
      };
    default:
      return { headline: 'Unknown', detail: '', nextMilestone: null };
  }
}

async function main() {
  console.log(`\nBuilding from ${path.relative(ROOT, RAW)}\n`);

  const config = await readJson(path.join(ROOT, 'config', 'league.json'), {});
  const playoffsConfig = await readJson(path.join(ROOT, 'config', 'playoffs.json'), null);
  // config/money.json holds real names and amounts, so it is gitignored and
  // the automated build never has it. That is a supported state: the public
  // settings in config/pot.json still deal the challenges; only the ledger goes.
  const moneyConfig = mergeMoneyConfig(
    await readJson(path.join(ROOT, 'config', 'pot.json'), {}),
    await readJson(path.join(ROOT, 'config', 'money.json'), null),
  );
  if (!moneyConfig.ledgerEnabled) {
    console.log('  config/money.json not found — Money tab disabled (copy config/money.example.json to enable).');
  }
  const seasons = config.seasons ?? [];

  if (!seasons.length) {
    console.error('config/league.json has no seasons listed. Run: node scripts/check.mjs');
    process.exitCode = 1;
    return;
  }

  const built = [];
  for (const year of seasons) {
    const raw = await loadSeasonRaw(year);
    if (!raw?.league) {
      console.log(`  season ${year}: no raw data (run npm run fetch)`);
      continue;
    }
    console.log(`  season ${year}: normalizing...`);
    built.push({ year, raw, ...buildSeason(raw, moneyConfig, year === config.currentSeason ? playoffsConfig : null) });
  }

  if (!built.length) {
    console.error('\nNothing to build. Run: npm run fetch');
    process.exitCode = 1;
    return;
  }

  const current = built[built.length - 1];
  const phase = describePhase(current.season, current.bracket);

  // ---- All-time head-to-head, by manager ---------------------------------
  // Matched on ESPN owner ids (SWIDs), which must never be published — so each
  // id is swapped for an opaque, league-salted key right here, before anything
  // reaches a team page. The SWID scan below would fail the build otherwise.
  // A season whose playoffs the site hosts (b.bracket) keeps only its regular
  // season here: ESPN's own playoff pairings that year are not league games.
  const h2h = buildHeadToHead(
    built.map((b) => ({
      year: b.year,
      season: b.season,
      teamWeeks: b.bracket ? b.teamWeeks.filter((r) => r.week <= b.season.league.regularSeasonWeeks) : b.teamWeeks,
    }))
  );
  const keyOf = (managerId) => publicManagerKey(managerId, String(config.leagueId ?? current.season.league.id));
  for (const b of built) {
    for (const detail of b.teamDetail) {
      const team = b.season.teams.find((t) => t.id === detail.teamId);
      const { rows, rivalry } = headToHeadFor(h2h, managerIdOf(team, b.year));
      const publicRow = ({ opponentId, winGap, ...row }) => ({ opponentKey: keyOf(opponentId), ...row });
      detail.managerKey = keyOf(managerIdOf(team, b.year));
      detail.headToHead = rows.map(publicRow);
      detail.rivalry = rivalry
        ? { ...publicRow(rows.find((r) => r.opponentId === rivalry.opponentId)), avgMargin: rivalry.avgMargin }
        : null;
    }
  }

  console.log('');

  // ---- hub.json: everything the landing view needs -----------------------
  await writeJson(path.join(DERIVED, 'hub.json'), {
    generatedAt: new Date().toISOString(),
    league: {
      ...current.season.league,
      displayName: config.leagueName ?? current.season.league.name,
      tagline: config.tagline ?? '',
    },
    status: current.season.status,
    phase,
    seasons: built.map((b) => b.year),
    // Flags a build made from synthetic fixtures so the site can say so.
    synthetic: USE_FIXTURES,
    teams: stripOwnerIds(current.season.teams),
    standings: slim(current.standings),
    power: current.power,
    weeklyHigh: current.weeklyHigh,
    positional: current.positional,
    challenges: current.challenges,
    // The league's own bracket (config/playoffs.json); null until the regular
    // season is over.
    bracket: current.bracket,
    // null before Week 1 and after the regular season; see lib/odds.mjs.
    playoffOdds: current.playoffOdds,
    // Newest first, one per completed week.
    recaps: current.recaps,
    site: config.site ?? {},
  });

  // ---- Per-season detail -------------------------------------------------
  for (const b of built) {
    await writeJson(path.join(DERIVED, `season-${b.year}.json`), {
      year: b.year,
      league: b.season.league,
      status: b.season.status,
      teams: stripOwnerIds(b.season.teams),
      standings: slim(b.standings),
      power: b.power,
      teamStats: slim(b.teamStats),
      teamWeeks: b.teamWeeks.map(({ starters, benchPlayers, ...rest }) => rest),
      weeklyHigh: b.weeklyHigh,
      positional: b.positional,
      prizes: b.prizes,
      challenges: b.challenges,
      transactions: b.season.transactions,
      trades: b.trades,
    });

    await writeJson(path.join(DERIVED, `draft-${b.year}.json`), b.draft);

    // Draft board for the mock draft, ranked for this league's format.
    const pool = buildDraftPool(b.raw);
    if (pool.players.length) {
      const poolPayload = {
        year: b.year,
        rankType: pool.rankType,
        rounds: b.season.draft.rounds || 16,
        teams: b.season.league.size,
        startingSlots: b.season.league.startingSlots,
        benchSlots: b.season.league.benchSlots,
        players: pool.players,
      };
      await writeJson(path.join(DERIVED, `draftpool-${b.year}.json`), poolPayload);

      // The big board: every player in the pool, graded against replacement
      // level and annotated with whoever rosters him today, so it works as a
      // season-long player lookup rather than only a draft tool.
      const teamById = new Map(b.season.teams.map((t) => [t.id, t]));
      const owners = new Map();
      // Rostered players ESPN no longer ranks (a long-term injury, say) are
      // not in the pool at all, but someone searching a roster expects them.
      const inPool = new Set(poolPayload.players.map((p) => p.playerId));
      const rosteredOutsidePool = [];
      for (const [teamId, roster] of Object.entries(b.season.currentRosters ?? {})) {
        const team = teamById.get(Number(teamId));
        for (const entry of roster) {
          owners.set(entry.playerId, {
            teamId: Number(teamId),
            teamName: team?.name ?? `Team ${teamId}`,
            managerName: team?.managerName ?? null,
          });
          if (!inPool.has(entry.playerId)) {
            rosteredOutsidePool.push({
              playerId: entry.playerId, name: entry.name, position: entry.position,
              proTeam: entry.proTeam, injuryStatus: entry.injuryStatus,
              rank: null, pprRank: null, adp: null, auctionValue: null,
              projected: null, lastSeason: null,
            });
          }
        }
      }
      const board = buildBigBoard(
        { ...poolPayload, players: [...poolPayload.players, ...rosteredOutsidePool] },
        b.draft,
        Infinity,
        { owners, includeUngraded: true }
      );
      await writeJson(path.join(DERIVED, `bigboard-${b.year}.json`), {
        year: b.year,
        draftHeld: b.draft.held,
        ...board,
      });
    }

    // Player cards: last season's real production, injury status and news,
    // keyed by player id. Its own file because the same player shows up on the
    // board, a roster, the draft board and the mock draft — inlining the card
    // in each would multiply the payload, and the landing page would pay for
    // data most visitors never hover.
    await writeJson(path.join(DERIVED, `players-${b.year}.json`), {
      year: b.year,
      priorSeason: b.year - 1,
      // When the news was pulled, so the front end can say how old it is
      // rather than presenting day-old injury notes as current.
      newsFetchedAt: b.raw.news?.fetchedAt ?? null,
      count: Object.keys(b.playerCards).length,
      cards: b.playerCards,
    });

    // Per-team detail: the personal view each manager lands on.
    await writeJson(path.join(DERIVED, `teams-${b.year}.json`), {
      year: b.year,
      adviceWeek: b.season.adviceWeek,
      freeAgentCount: b.season.freeAgents.length,
      teams: b.teamDetail,
    });

    // Full weekly rosters are the heaviest payload — kept separate so the
    // landing page does not pay for them.
    await writeJson(path.join(DERIVED, `weeks-${b.year}.json`), {
      year: b.year,
      weeks: b.season.weeks,
    });
  }

  // Always written so `npm run serve` shows the full ledger locally. When
  // site.showMoney is false it is gitignored, so it never reaches the public
  // site — local visibility without publishing who owes what.
  // With no ledger, a leftover file from an earlier local build would show a
  // stale Money tab, so it goes too — it is generated output, never a source.
  const ledgerFile = path.join(DERIVED, 'money.json');
  if (current.ledger) {
    await writeJson(ledgerFile, current.ledger);
    if (config.site?.showMoney === false) {
      console.log('       (money.json is gitignored — local only, not published)');
    }
  } else if (existsSync(ledgerFile)) {
    await rm(ledgerFile);
  }

  // ---- Publish-boundary safety net --------------------------------------
  // docs/ goes to a public GitHub Pages site. Scan everything just written for
  // ESPN account IDs and session cookies. A future change to the normalizer
  // could reintroduce them without anyone noticing, so this fails the build
  // rather than trusting that stripOwnerIds() was remembered.
  const SWID_RE = /\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}/;
  const leaks = [];
  for (const file of await readdir(DERIVED)) {
    if (!file.endsWith('.json')) continue;
    const text = await readFile(path.join(DERIVED, file), 'utf8');
    if (SWID_RE.test(text)) leaks.push(`${file}: contains an ESPN SWID`);
    if (/espn_s2/i.test(text)) leaks.push(`${file}: mentions espn_s2`);
  }
  if (leaks.length) {
    console.error('\nBuild aborted — private identifiers found in publishable output:');
    for (const leak of leaks) console.error(`  ${leak}`);
    console.error('\ndocs/ is published publicly. Fix the build before committing.');
    process.exitCode = 1;
    return;
  }

  // ---- Console summary ---------------------------------------------------
  console.log(`\n${phase.headline}`);
  console.log(`  ${phase.detail}`);
  if (phase.nextMilestone) console.log(`  Next: ${phase.nextMilestone}`);

  const s = current.season;
  console.log('\nWhat is populated:');
  console.log(`  teams claimed     ${s.teams.filter((t) => !t.isPlaceholder).length}/${s.teams.length}`);
  console.log(`  draft picks       ${s.draft.picksMade}/${s.draft.totalSlots}`);
  console.log(`  weeks played      ${s.status.weeksPlayed}`);
  console.log(`  trades            ${s.trades.length}`);
  console.log(`  transactions      ${s.transactions.length}`);
  console.log(`  prizes computable ${current.prizes.length}`);
  console.log(
    `  player cards      ${Object.keys(current.playerCards).length}` +
      `${current.raw.news ? '' : ' (no news fetched)'}`
  );
  console.log(
    `  playoff odds      ${current.playoffOdds
      ? `${current.playoffOdds.simulations} sims, ${current.playoffOdds.generatedFrom.remainingGames} games left (${current.oddsMs} ms)`
      : 'none (no games yet, season over, or schedule unknown)'}`
  );
  const settled = current.challenges.weeks.filter((w) => w.winner).length;
  console.log(
    `  challenges        ${settled}/${current.challenges.totalWeeks} settled ` +
      `(${current.challenges.cadence}, ${current.challenges.currency} ${current.challenges.pot} pot)`
  );
  if (current.ledger?.warnings.length) {
    console.log('\nMoney ledger notes:');
    for (const w of current.ledger.warnings) console.log(`  - ${w}`);
  }
  console.log('\nDone. Open the site with: npm run serve\n');
}

main().catch((error) => {
  console.error(`\nBuild failed: ${error.message}`);
  if (process.env.DEBUG) console.error(error.stack);
  process.exitCode = 1;
});
