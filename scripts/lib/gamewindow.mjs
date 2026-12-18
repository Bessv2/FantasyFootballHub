/**
 * Is an NFL game on right now? Decides whether the update job keeps running
 * (scripts/live-loop.mjs) and how often it republishes.
 *
 * The answer comes from ESPN's public NFL scoreboard, so it follows the real
 * schedule: Thursday, Saturday, Sunday and Monday games, Christmas, London and
 * flexed kickoffs. The fixed Eastern-time windows below are only the fallback
 * for when the scoreboard cannot be reached.
 */

export const SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';

/** Keep going this long after the last live game, for final stat updates. */
export const GRACE_AFTER_LIVE_MS = 20 * 60_000;
/** A kickoff this close: update every few minutes until it starts. */
export const PREGAME_LEAD_MS = 2 * 3600_000;
/**
 * A kickoff this close: stay on and wait for it, updating now and then.
 *
 * GitHub lands only three to five scheduled runs a day, at random, whatever
 * the cron says. On Thursday Dec 17 they came at 4:12 AM, 12:35 PM and
 * 4:44 PM; the last two saw the 8:15 PM kickoff more than two hours off, quit,
 * and nothing ran during the game. Waiting from up to 12 hours out means any
 * run that lands on a game day carries through to kickoff (handing over to a
 * fresh run every 5½ hours, which starts right away, unlike a scheduled one).
 */
export const WAITING_LEAD_MS = 12 * 3600_000;
/** A game still marked "pre" this long after kickoff is a delayed start. */
const LATE_START_MS = 3 * 3600_000;

/** The scoreboard's games, reduced to what the decision needs. */
export function scoreboardGames(json) {
  return (json?.events ?? []).map((e) => ({
    state: e?.status?.type?.state ?? 'pre', // pre | in | post
    kickoff: Date.parse(e?.date ?? '') || null,
  }));
}

/**
 * 'live' while a game is in progress (and for a short grace period after the
 * last one ends), 'pregame' when one kicks off within two hours, 'waiting'
 * when one kicks off within twelve, else 'done'.
 */
export function loopMode(games, now, lastLiveAt = null, { graceMs = GRACE_AFTER_LIVE_MS } = {}) {
  if (games.some((g) => g.state === 'in')) return 'live';
  if (lastLiveAt !== null && now - lastLiveAt < graceMs) return 'live';
  const ahead = games
    .filter((g) => g.state === 'pre' && g.kickoff !== null && now - g.kickoff < LATE_START_MS)
    .map((g) => g.kickoff - now);
  if (ahead.some((ms) => ms <= PREGAME_LEAD_MS)) return 'pregame';
  if (ahead.some((ms) => ms <= WAITING_LEAD_MS)) return 'waiting';
  return 'done';
}

/**
 * Fallback when the scoreboard is down: the usual game windows, Eastern time
 * (so daylight saving is handled). Day 0 is Sunday; minutes from midnight.
 */
export const GAME_WINDOWS_ET = [
  { day: 4, from: 20 * 60, to: 24 * 60 }, // Thursday night
  { day: 6, from: 13 * 60, to: 24 * 60 }, // Saturday (late season)
  { day: 0, from: 10 * 60, to: 24 * 60 }, // Sunday
  { day: 1, from: 20 * 60, to: 24 * 60 }, // Monday night
];

const DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const etFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Weekday and minute of the day in Eastern time. */
export function easternClock(now) {
  const parts = Object.fromEntries(etFormat.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return { day: DAYS[parts.weekday], minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function windowMode(now) {
  const { day, minutes } = easternClock(now);
  return GAME_WINDOWS_ET.some((w) => w.day === day && minutes >= w.from && minutes < w.to) ? 'live' : 'done';
}
