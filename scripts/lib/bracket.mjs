/**
 * The league's own playoff bracket, run off ESPN's weekly scores.
 *
 * ESPN's bracket cannot express what the league agreed: "CPU Team 1" is an
 * ESPN-managed placeholder and is not eligible, and nine real teams do not fit
 * an 8-team bracket. So the site hosts the bracket itself:
 *
 *   seeds        the regular-season standings with excluded teams removed
 *   play-in      the two lowest eligible seeds (8 v 9); the winner is the 8 seed
 *   bracket      1v8, 4v5, 2v7, 3v6 -> semifinals -> final + 3rd-place game
 *
 * A game is decided by each team's score for that week, whoever ESPN happens to
 * pair them with — ESPN keeps every team in a winners' or consolation matchup,
 * so every team has an official score every week. ESPN's own bracket is ignored.
 *
 * A week past ESPN's final scoring period (the Week 17 final) has no ESPN
 * lineups at all, so it is scored as best ball: the best legal lineup each
 * finalist's roster could have started that week. `manualScores` in the config
 * overrides any score, for the commissioner to correct by hand.
 *
 * ESPN only fills in a week's team scores once it finalises the week, early
 * on the Tuesday. Until then the bracket shows the live score: the points the
 * team's starters have so far (liveRosterScore), never final.
 *
 * Ties go to the higher seed.
 */

import { optimalLineup } from './lineup.mjs';

const round2 = (n) => Number((n ?? 0).toFixed(2));

/**
 * The eligible seeds, in order, from final regular-season standings.
 * @param {Array} standings  computeStandings() output for the regular season
 * @param {number[]} excluded  team ids that cannot make the playoffs
 */
export function seedTeams(standings, excluded = []) {
  const out = new Set(excluded);
  return standings
    .filter((t) => !out.has(t.teamId))
    .map((t, i) => ({ seed: i + 1, teamId: t.teamId }));
}

/** A best-ball score: the best lineup the roster could start, IR excluded. */
export function bestBallScore(roster, startingSlots) {
  const active = (roster ?? []).filter((p) => p.slotId !== 21);
  if (!active.length) return null;
  return round2(optimalLineup(active, startingSlots).points);
}

/**
 * A team's score so far this week: the points of the players in its starting
 * lineup. A starter whose game has not kicked off has null points and adds 0.
 */
export function liveRosterScore(roster) {
  return round2((roster ?? []).reduce((sum, p) => sum + (p.started && Number.isFinite(p.points) ? p.points : 0), 0));
}

/**
 * @param {object}   input
 * @param {object}   input.config      config/playoffs.json
 * @param {Array}    input.standings   regular-season standings
 * @param {Function} input.scoreOf     (week, teamId) -> { score, final } | null
 * @param {Map}      [input.teamInfo]  teamId -> { teamName, managerName, logo }
 */
export function computeBracket({ config, standings, scoreOf, teamInfo = new Map() }) {
  if (!config?.enabled) return null;

  const excluded = (config.excluded ?? []).map((e) => e.teamId);
  const seeds = seedTeams(standings, excluded);
  const bracketSize = config.bracketSize ?? 8;
  const playInWeek = config.playIn?.week ?? null;
  const rounds = config.rounds ?? [];
  if (seeds.length < bracketSize || rounds.length !== 3) return null;

  const seedOf = new Map(seeds.map((s) => [s.teamId, s.seed]));
  const who = (teamId) => (teamId == null ? null : {
    teamId,
    seed: seedOf.get(teamId) ?? null,
    teamName: teamInfo.get(teamId)?.teamName ?? `Team ${teamId}`,
    managerName: teamInfo.get(teamId)?.managerName ?? null,
    logo: teamInfo.get(teamId)?.logo ?? null,
  });

  const manual = config.manualScores ?? {};
  const score = (week, teamId) => {
    const override = manual[week]?.[teamId];
    if (Number.isFinite(override)) return { score: round2(override), final: true, manual: true };
    return scoreOf(week, teamId);
  };

  /** One head-to-head game, decided on the week's scores. */
  const game = (id, label, week, aId, bId) => {
    const a = who(aId);
    const b = who(bId);
    const base = { id, label, week, a, b, scoreA: null, scoreB: null, status: 'pending', winner: null, loser: null };
    if (!a || !b) return base;
    const sa = score(week, a.teamId);
    const sb = score(week, b.teamId);
    const out = { ...base, scoreA: sa?.score ?? null, scoreB: sb?.score ?? null };
    if (!sa || !sb) return out;
    const final = sa.final && sb.final;
    out.status = final ? 'final' : 'live';
    if (!final) return out;
    // Ties go to the higher (lower-numbered) seed.
    const aWins = sa.score > sb.score || (sa.score === sb.score && a.seed < b.seed);
    out.winner = aWins ? a.teamId : b.teamId;
    out.loser = aWins ? b.teamId : a.teamId;
    out.tiebreak = sa.score === sb.score ? 'higher seed' : null;
    return out;
  };

  const bySeed = (n) => seeds.find((s) => s.seed === n)?.teamId ?? null;
  const games = [];

  // Play-in: the two lowest eligible seeds. Without one, the 8 seed is direct.
  let eighth = bySeed(bracketSize);
  let playIn = null;
  if (playInWeek && seeds.length > bracketSize) {
    playIn = game('playin', 'Play-in', playInWeek, bySeed(bracketSize), bySeed(bracketSize + 1));
    games.push(playIn);
    eighth = playIn.winner;
  }

  const [qfR, sfR, fR] = rounds;
  const qf = [
    game('qf1', `${qfR.name}: 1 v 8`, qfR.week, bySeed(1), eighth),
    game('qf2', `${qfR.name}: 4 v 5`, qfR.week, bySeed(4), bySeed(5)),
    game('qf3', `${qfR.name}: 2 v 7`, qfR.week, bySeed(2), bySeed(7)),
    game('qf4', `${qfR.name}: 3 v 6`, qfR.week, bySeed(3), bySeed(6)),
  ];
  const sf = [
    game('sf1', `${sfR.name} 1`, sfR.week, qf[0].winner, qf[1].winner),
    game('sf2', `${sfR.name} 2`, sfR.week, qf[2].winner, qf[3].winner),
  ];
  const final = game('final', fR.name, fR.week, sf[0].winner, sf[1].winner);
  const third = game('third', 'Third place', fR.week, sf[0].loser, sf[1].loser);
  games.push(...qf, ...sf, final, third);

  const place = (teamId, settled) => (teamId == null ? null : { ...who(teamId), final: settled });
  return {
    format: {
      playInWeek,
      rounds: rounds.map((r) => ({ name: r.name, week: r.week, scoring: r.scoring ?? 'espn' })),
      tiebreak: 'Higher seed advances on a tied score.',
    },
    excluded: (config.excluded ?? []).map((e) => ({ ...who(e.teamId), seed: null, reason: e.reason ?? null })),
    seeds: seeds.map((s) => {
      let status = s.seed < bracketSize ? 'bracket' : s.seed <= bracketSize + (playInWeek ? 1 : 0) ? (playInWeek ? 'playIn' : 'bracket') : 'out';
      // A decided play-in: the winner is in the bracket, the loser is out.
      if (playIn?.winner === s.teamId) status = 'bracket';
      if (playIn?.loser === s.teamId) status = 'out';
      return { ...who(s.teamId), status };
    }),
    games,
    // Paying places, once decided.
    places: {
      first: place(final.winner, true),
      second: place(final.loser, true),
      third: place(third.winner, true),
    },
  };
}
