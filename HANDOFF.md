# Handoff

Everything a future session needs that **isn't** in the code. Read this before
changing anything; several things here look wrong until you know why they are
the way they are.

- **Full source in one file:** [`SOURCE-BUNDLE.md`](SOURCE-BUNDLE.md)
  (regenerate with `npm run bundle` — check its commit SHA before trusting it)
- **How to run it:** [`README.md`](README.md)
- **Live site:** https://fantasyfootballhub.pages.dev
- **Repo:** https://github.com/Bessv2/FantasyFootballHub

---

## Where things stand

| | |
| --- | --- |
| League | **Roe League**, ESPN id `274568741` |
| Format | **10 teams**, PPR, **superflex** (ESPN OP slot), 16-round snake |
| Lineup | 1 QB, 2 RB, 2 WR, 1 TE, **1 OP**, 1 D/ST, 1 K + 7 bench, 2 IR — **9 starters** |
| Season | 13 regular-season weeks, 8 playoff teams |
| Draft | Held Sat 5 Sept 2026 — 150 of 160 slots filled |
| Trade deadline | 2 Dec 2026 |
| Managers | 9 of 10 teams claimed; the tenth is ESPN's "CPU Team 1" placeholder |
| Buy-in | **$75** (was $50). Pot is **9 × $75 = $675**: one manager was removed and refunded, so `expectedTeams` is 9. Payouts **340 / 130 / 75** + **$130** funding weekly challenges at **$10/wk** (were 350 / 130 / 75 + $15/wk; each challenge gave up $5 and 1st gave up $10 to cover the refund). |
| Money owed | Everyone paid **$50** under the old buy-in. The ledger shows each of them **$25 short** until somebody confirms otherwise — see below. |
| Season so far | **Week 7 final** (28 Oct 2026). Challenge winners for Weeks 1–7 re-verified by an independent recount of the box scores |
| Tests | 256, all passing |
| Automation | GitHub Actions `update.yml`, every 5 min during games (Thu/Mon 8 PM–midnight, Sat 1 PM–midnight, Sun 10 AM–midnight ET), every 3 h otherwise. Publishes by direct upload to Cloudflare when `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` secrets exist (commit marked `[skip ci]`), else via Git build throttled to one per 30 min (free plan: 500 builds/month). During games the run stays on (`scripts/live-loop.mjs`): republishes about every minute, full fetch + commit every 15 min, hands over to a fresh run before the 6 h job cap. Needs the Cloudflare secrets |

Everything below about "before the draft" is history now; the gotchas still
apply.

**The settings have already changed twice** during development (14→13 weeks,
6→8 playoff teams, FLEX→superflex). Do not hardcode any of them; they all come
from `mSettings` and could change again before the draft.

---

## Architecture

```
ESPN API  ──fetch.mjs──▶  data/raw/     (gitignored, regenerable cache)
                              │
                         build.mjs      normalize → analyse → emit
                              │
                          docs/data/    (committed — this IS the published site)
                              │
                          docs/*.js     dependency-free front end
```

Four rules that shape everything:

1. **The browser never calls the *fantasy* API.** `lm-api-reads.fantasy.espn.com`
   sends no CORS headers, so it can't. All league fetching happens in Node; the
   site only reads pre-computed JSON. The single exception is the live
   scoreboard, which calls `site.api.espn.com` — a different host that *does*
   allow it — for public scores only, with no credentials. See below.
2. **All analysis happens at build time.** The front end is presentational. This
   keeps the site fast on a phone and the maths unit-testable.
3. **`docs/` is the published artefact.** Cloudflare Pages serves it directly.
   Writing derived JSON straight there means the site and its data cannot drift.
4. **Layers do not leak.** `scripts/lib/espn.mjs` + `constants.mjs` +
   `normalize.mjs` are the only files that know ESPN's shapes. Everything in
   `analytics.mjs` / `draft.mjs` / `advisor.mjs` / `lineup.mjs` is pure functions
   over the clean model, which is why they can be tested without a network.

---

## ESPN API gotchas

This API is undocumented. Everything below was discovered the hard way and cost
real debugging time. **This is the most valuable section in this file.**

### Field names that are not what you'd guess

| Expectation | Reality |
| --- | --- |
| `draftSettings.draftDate` | **`draftSettings.date`.** The `draftDate` key does not exist at all, so reading it silently yields `null` and the site shows "TBD" forever. Cost a real bug. |
| `draftSettings.availableDate` | When the draft *room opens*, usually 1h before the draft. |
| Trade deadline | `tradeSettings.deadlineDate`, not on `scheduleSettings`. |

### Two position scales that disagree

This is the single most dangerous trap in the whole API.

| Scale | Field | QB | RB | WR | TE | K |
| --- | --- | --- | --- | --- | --- | --- |
| Lineup slot | `lineupSlotId` | 0 | 2 | 4 | 6 | 17 |
| Player position | `defaultPositionId` | 1 | 2 | 3 | 4 | 5 |

Using the slot map on `defaultPositionId` mislabels WR as "RB/WR" and TE as
"WR", which then silently corrupts every draft grade and positional prize.
`constants.mjs` keeps them strictly separate with an `eligibleSlots` fallback.
**There are tests pinning this — do not "simplify" them away.**

Slot IDs worth knowing: `20` bench, `21` IR, `23` FLEX (RB/WR/TE), **`7` OP
(QB/RB/WR/TE — superflex)**. This league uses 7, not 23.

### A pre-built draft board is not a draft

ESPN creates all 192 pick slots the moment the league exists, with
`playerId: -1` and `drafted: false`. A non-empty `picks` array does **not** mean
the draft happened. Count picks where `playerId > 0`. There is a test for this.

### Endpoint quirks

- **Activity feed** lives at `.../leagues/{id}/communication/?view=kona_league_communication`.
  Requesting that view on the league root returns 200 with a completely
  different, useless payload. The `/communication/` path is load-bearing.
- **Trades are only in the activity feed.** `mTransactions2` rejects any
  `TRADE_*` value in its filter with a bare 400. Only `FREEAGENT`, `WAIVER`,
  `WAIVER_ERROR` are accepted.
- **`mTransactions2` returns one week at a time.** Without a
  `scoringPeriodId` param it returns only the current scoring period, so a
  single call silently loses every earlier week (the site once showed 27 of
  ~94 moves, all labelled the current week). `fetch.mjs` asks for every week
  from `firstScoringPeriod` to the current one and merges by id. Each move's
  `scoringPeriodId` is the week it *counted for*: a Wednesday waiver run after
  Week 4 is filed under Week 5. Only `EXECUTED` moves are published — failed
  claims never moved anyone, and pending ones are a manager's private plan.
- **Player pool filters must nest under `players`.** A flat
  `{limit, offset}` X-Fantasy-Filter gets a 400 with no explanation.
- **`players_wl` has no ranks, projections or ownership** — it is a bare name
  lookup (11,600 players). Rankings and projections come from
  `kona_player_info`.

### Stats are keyed four ways

Every entry in `player.stats[]` carries `seasonId`, `scoringPeriodId`,
`statSourceId` and `statSplitTypeId`. Mixing them up is the classic fantasy
data bug.

- `statSourceId`: **0 = actual, 1 = projected**
- `scoringPeriodId > 0` + `statSplitTypeId 1` = that week
- `scoringPeriodId 0` + `statSplitTypeId 0` = **season total**

So a season-long projection is `seasonId: 2026, statSourceId: 1,
statSplitTypeId: 0` — and last year's actual production is the same with
`seasonId: 2025, statSourceId: 0`.

### `statSplitTypeId` reads backwards, and `STAT_SPLIT` was wrong

**0 is the season total. 1 is a single week.** That is the opposite of what the
name suggests, and `constants.mjs` had it defined the wrong way round
(`{ WEEK: 0, SEASON: 1 }`) from the start.

It never caused a bug only because nothing imported it — `build.mjs` hardcodes
`statSplitTypeId === 0` for season totals and is correct. The constant was a
loaded gun for the first person to reach for it, which is exactly what happened
when the player cards were built. Fixed, and pinned by a test that asserts
`STAT_SPLIT.SEASON === 0` against what `buildDraftPool()` actually uses.

Reversing this pair does not throw. It returns real numbers of the wrong kind —
a single week presented as a season — so every downstream figure is quietly
wrong and nothing announces it.

### `playerRankType` is not the scoring format

`scoringSettings.playerRankType` is only the default ranking list ESPN shows in
the draft room. It does not reflect custom scoring, and for this league it does
not say `PPR` even though receptions score a point. `receptionScoring()` in
`normalize.mjs` reads `scoringItems` instead — **statId 53 is receptions** — and
emits `isPPR`, `pointsPerReception` and `scoringLabel`. statId 53 is modelled on
the documented API; confirm it against `data/raw/` after the next real fetch
(the site header should say PPR).

### Manager names are ESPN display names only

`normalizeTeams()` uses the member's ESPN `displayName` and never
`firstName`/`lastName`: the site is public and the league never agreed to
publish real names. With no display name it falls back to the team name.

### Superflex rankings exist and matter enormously

`draftRanksByRankType` has `STANDARD`, `PPR`, `ELIMINATION` **and `SUPERFLEX`**.
For this league SUPERFLEX is the only correct one:

| Player | SUPERFLEX | PPR | Moves |
| --- | --- | --- | --- |
| Josh Allen | 1 | 36 | +35 |
| Jayden Daniels | 3 | 56 | +53 |
| Drake Maye | 13 | 60 | +47 |

`fetch.mjs` picks the rank type by checking whether lineup slot 7 exists. If the
league ever leaves superflex that switches back to PPR automatically.

### Finding a user's leagues

`npm run myleagues` hits `fan.api.espn.com/apis/v2/fans/{SWID}` and lists every
league on the account. This is how we discovered the originally-supplied league
ID was an empty shell and the account had three others.

---

## The live scoreboard is the one client-side fetch

Everything else in this project is computed at build time and served as static
JSON. `#live` is the exception: it calls
`site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard` from the
browser, because scores move by the minute and the site republishes about
once a minute at best. (The Matchup page's `/api/live` is the other exception; see
below.)

Things to know before touching it:

- **That endpoint sends `Access-Control-Allow-Origin: *`** — it is a different
  host from the fantasy API (`lm-api-reads.fantasy.espn.com`), which does NOT,
  and that is the whole reason the rest of the project fetches server-side.
- **`docs/_headers` must keep `site.api.espn.com` in `connect-src`.** Remove it
  and the panel dies silently with a CSP violation while the rest of the site
  keeps working.
- **No credentials are ever sent to it.** The league cookies live only in the
  Node fetcher. Never move them into the page to "simplify" this.
- **Polling is guarded three ways**: only while a game is in progress, only
  while the tab is visible, and stopped on navigating away (`stopLivePolling`
  is called from the router). A leaked timer here hammers ESPN from every open
  tab in the league.
- **Scoreboard and fantasy APIs disagree on team abbreviations** (WAS/WSH,
  LA/LAR, JAC/JAX and others). `TEAM_ALIASES` in `docs/assets/live.js`
  reconciles them; without it, rosters silently fail to match games for those
  teams — silently, because a player simply does not appear rather than
  throwing.

### `/api/live`, the Matchup page's live points

`functions/api/live.js` is a Cloudflare Pages Function (the only server-side
code on the site). The logic, and its tests, are in `scripts/lib/liverosters.mjs`.

- It calls ESPN's `mRoster` view for one scoring period with the league cookies,
  which it reads from the **Pages project's own secrets** (`ESPN_S2`,
  `ESPN_SWID`, added by hand in the Cloudflare dashboard; see the README). They
  never reach the browser, and the response is only what `teams-<year>.json`
  already publishes.
- It only takes a week number (1–18) and only for the league in
  `config/league.json`. Do not turn it into a general ESPN proxy.
- ESPN is asked at most once per 20 seconds per week (an in-isolate memo plus
  the Cache API where Cloudflare provides it).
- No secrets, or any failure: 503/502, and the page silently follows the
  published data. A 404 or an HTML answer (local `npm run serve`, a host
  without Functions) does the same.
- Both deploy paths ship it: `wrangler pages deploy docs` run from the repo root
  picks up `./functions`, and Cloudflare's Git builds compile it too. Branch
  previews have no secrets, so they always show the fallback.
- The page polls it every 30 s while an NFL game is live and every 2 min
  otherwise, only while the tab is visible, stopped on leaving the view
  (`stopMatchupPolling`). The 2-minute new-build check skips its reload on this
  view, since the view refreshes itself.

**Game video is deliberately not embedded.** A request to wire in a "free NFL
streams" API was declined: those are unauthorised rebroadcasts of exclusively
licensed feeds, and hosting one on a public Cloudflare Pages project under a
real GitHub account invites takedowns and account termination. The broadcast
network per game is shown instead, which is the legitimate version of the same
question. If this comes up again, the answer has not changed.

---

## Non-ESPN gotchas

- **Cloudflare Pages serves `index.html` for missing paths** — a 200 with
  `Content-Type: text/html`, not a 404. So `res.ok` is not proof a JSON file
  exists; only parsing is. `loadJson()` relies on `res.json()` throwing. This is
  deliberate and load-bearing for the money-ledger privacy behaviour.
- **Windows PowerShell 5.1 has no `&&`.** It is a parse error, and PowerShell
  parses the whole line before running any of it — so `a && b` runs *neither*.
  Use `;`, or `npm run ship`. Documented in the README because it bit us.
- **`git rebase` has no `--allow-unrelated-histories`** (that's a merge flag).
  To reparent onto an unrelated history: `git reset --soft <target>` then commit.
- **The automation pushes commits every 15 minutes during games (from the game-time loop), every 3 hours otherwise.** Expect to need `git pull --rebase`
  before pushing. Conflicts will be in `docs/data/*.json`, which are build
  artefacts — resolve by running `node scripts/build.mjs`, never by hand-merging
  minified JSON.

---

## Decisions that look odd but aren't

**The money ledger is generated but never published.** `docs/data/money.json` is
gitignored. It renders locally via `npm run serve`; on the public site the Money
tab is absent entirely rather than showing a "kept private" placeholder — the
owner asked for that explicitly. To publish it: delete that line from
`.gitignore` and set `site.showMoney: true`.

**The money config is split, and the private half is not in the repo.**
`config/pot.json` (committed) holds the buy-in, `expectedTeams`, the payout
structure and the weekly challenge settings; `config/money.json` (gitignored,
template in `config/money.example.json`) holds members, payments and payouts
paid. The split is load-bearing: the challenge draw and the published payout
amounts are computed from these settings on every build, and the GitHub Actions
build never has `money.json` — so anything the public payload depends on has to
be in `pot.json`, and `mergeMoneyConfig()` lets the public file win any key both
define. Without `money.json` the build logs one line and skips the ledger.

**Git history still contains the old `config/money.json`**, real names and
amounts included — it was committed before the split. It was deliberately not
rewritten; purging it (`git filter-repo`) is the owner's call, and would force
every clone to re-clone. Note also that pulling the commit that untracked the
file **deletes the local copy** on an existing checkout: restore it with
`git show 0229666:config/money.json > config/money.json` (the last `main`
commit before the split).

**Playoff odds are a seeded Monte Carlo, and the seeding is load-bearing.**
`scripts/lib/odds.mjs` plays out every remaining regular-season game 10,000
times (≈0.1 s) with each team's score drawn from a normal fitted to its decided
games, shrunk toward the league mean with `SHRINK_K = 4` (equal weight after
four weeks; the comment explains why). Seeds are ranked with
`compareStandings()` — the same comparator `computeStandings()` uses, extracted
rather than copied, and a test pins that zero remaining games reproduces the
real standings exactly. The generator is the challenges' mulberry32, seeded on
`roe-playoff-odds:{season}:{weeksPlayed}`, so repeated builds on the same data
publish the same numbers instead of jittering by a tenth on every run.
Percentages are capped at 99.9 / 0.1 unless *every* run agreed: 9,996 of
10,000 is not a clinch.

- The remaining schedule comes from a new `schedule.json` (`mMatchupScore`,
  whole season) — box scores only exist for played weeks. **That payload shape is
  modelled, not observed**; if `schedule.json` is missing or incomplete,
  `computePlayoffOdds()` returns null rather than simulating half a season.
- The newest week counts only once ESPN names a winner. While it is UNDECIDED
  (Thursday to Monday) it is simulated from scratch, not half-counted.
- `playoffOdds` is null before Week 1 and after the regular season; the card
  renders nothing then.
- `node scripts/fixtures.mjs --played=6 && node scripts/build.mjs --fixtures`
  builds a mid-season state so the card has something to show (not
  `npm run fixtures -- --played=6`: npm hands the flag to the build, not the
  generator). Restore `docs/data` afterwards.

**A trade's week is read off the box scores, not its date.** The activity
feed dates a trade but carries no scoring period, and there is no calendar in
the payload to map a date to a fantasy week. `tradeEffectiveWeek()` in
`scripts/lib/trades.mjs` uses the first week any received player appears on his
new team's roster instead — and a trade with no such week yet is "too early",
which is the honest answer (never 0–0). Each side's `pointsStarted` (the
headline) and `pointsTotal` count only weeks the player was on *that* team, so a
player flipped on again stops counting for the original trade. One known blind
spot: a player traded back to a team he was on earlier in the season would
date the trade to his first stint. If ESPN is ever seen to put
`scoringPeriodId` on a topic, map it in `normalizeTrades()` and it is used as-is.

**The weekly recap is templated text, deliberately.** `scripts/lib/recap.mjs`
builds "Week N in review" from analytics that already exist — top score,
blowout, closest game, unluckiest loss, bench regret, challenge winner, biggest
power-ranking move — with 2–3 phrasings per line chosen by an FNV hash of
`week:type`. No model and no network: the build runs unattended every three
hours, and a recap that could reword last week's news on every run (or fail
when an API is down) would be worse than a plain one. A line whose data is
missing is dropped, not zero-filled. The newest week is left out while any of
its matchups is UNDECIDED. Adding a line type means adding to `PHRASES` and one
block in `buildWeeklyRecap()`; `tests/recap.test.mjs` pins exact text, so a
reworded phrase fails exactly one expectation.

**Head-to-head is keyed by manager, and the key is published hashed.**
`scripts/lib/h2h.mjs` matches games across every season in `config.seasons`
on each team's primary ESPN owner id, so a renamed team — or one ESPN gives a
new id — keeps its owner's record, and adding 2027 to the config needs no code.
Owner ids are SWIDs, so `build.mjs` swaps each for `publicManagerKey()` (a
league-salted SHA-256 prefix) before anything reaches `teams-{year}.json`.
Regular season and playoffs are separate buckets; the newest week is skipped
while UNDECIDED. The "Rivalry" callout needs two meetings and prefers the
most-played matchup, then the closest. Co-owned teams count for the first
listed owner only.

**Player news is cached per player for 6 hours.** `data/raw/news-cache.json`
holds each player's last response (including "no news") with its fetch time;
`fetch.mjs` only re-requests entries older than the TTL (`NEWS_TTL_HOURS` env
var, `--force` ignores it), and `news.json`'s `fetchedAt` is the *oldest* entry
used so the site never overstates freshness. The Actions runner starts clean, so
`update.yml` restores the file with `actions/cache` — keyed per run with a
`news-cache-` restore prefix rather than by date, because a cache key is
immutable and a date key would freeze on the day's first run.

**Challenge payouts are marked paid by challengeId.** A `payoutsPaid` entry in
the local `config/money.json` with a `challengeId` (plus an optional `teamId`
for one half of a split pot) settles that challenge; the local Money tab lists
every winner as Paid/Unpaid. Challenge ids are unique within a season because
the deck is dealt without replacement. `weeklyChallenge.every: N` (in
`config/pot.json`) deals every Nth week and wins over `cadence`; like `salt`,
only change it before Week 1.

**The team page runs 1,000 simulated weeks for lineup advice.**
`scripts/lib/lineupsim.mjs` draws every rostered player's score 1,000 times
around his ESPN projection, with a spread blending his own weekly swings this
season (weight n − 1) and a positional default (weight `SPREAD_K = 4`). The
positional default and the projection itself are **calibrated on this league's
superflex PPR results**: `calibrateProjections()` measures, per position over
every final week, ESPN's bias (actual ÷ projected, shrunk toward 1 with 150
player-weeks of prior and clamped ±10%) and the spread of the misses
(√(Σmiss²/Σproj²), shrunk toward `DEFAULT_CV` with 50). After Week 7 that was
QB 0.41 / RB 0.52 / WR 0.58 / TE 0.64 / K 0.53 / D/ST 0.76 against the old
assumed 0.35 / 0.50 / 0.55 / 0.60 / 0.45 / 0.65 — the assumptions were too
narrow, most of all for kickers, defences and the quarterbacks the OP slot
turns on — and biases between 0.97 and 1.00. The simulation centres on the
corrected projection; the page still shows ESPN's number. The draw is **lognormal** (skewed, mean exactly the
projection; a clipped normal used to inflate low projections), D/ST excepted
(normal, floor −5). **Questionable/Doubtful** players sit out a share of draws
(`PLAY_CHANCE` 0.85 / 0.25 — assumptions). Players on the same **NFL team share
a weekly factor** (`TEAM_CORRELATION = 0.2`, QB/RB/WR/TE/K, both rosters).
OUT/IR/suspended players and zero projections (byes) score 0. Players whose
game has started (`lineupLocked` on the ESPN roster entry) are fixed at their
actual points and pinned where they are. A player in an **IR slot** can only be
started if the active roster (starters + `benchSlots`) has an open spot;
otherwise he is reported in `irActivations` with the win chance he would add.
Each draw is solved for the best lineup, giving each player's **start rate**.
Then four lineups — projected (on expected value, injury risk included),
most-started, upside (80th percentile) and safe-floor (20th) — are scored across
the same weeks against the opponent's projected-best lineup (opponent from
`season.schedule`). The projection lineup always has the best *average*, so an
alternative replaces it only by adding ≥3 points of win chance — below that is
noise. Contenders are defined *before* scoring so the pick is not just whichever
lineup got lucky. The best two free agents per position are also tested on the
same draws (`pickups`, listed when they add ≥1 point of win chance). Seeded on
`season:week:team`. No opponent (bye, or no schedule.json) → no win odds, and
the projected lineup stands. All ten teams take well under a second.

**Advice targets the week being played.** `adviceWeekFor()` in `normalize.mjs`
returns ESPN's `latestScoringPeriod` — the week in progress, until ESPN rolls
over early the following week. It used to be `latestScoringPeriod + 1`, which on
a Sunday advised on next week. Mid-week, players whose game has already kicked
off are read from ESPN's `lineupLocked` flag and fixed at their actual points.
Not yet verified against a live mid-week fetch: if ESPN ever omits the flag,
those players fall back to being simulated from their projection, as before.

**Standings and team pages lead with the answer; detail is folded.** Each
page shows one plain-English answer first (standings table with playoff chance;
"Week N vs X — Y% to win, make these changes in ESPN"), then `fold()` sections
whose always-visible summary line says what is inside, each ending in a
`glossary()` of plain definitions. The team page's moves are computed against
the lineup *currently set in ESPN* (`lineupSim.fromCurrent`, with the current
lineup's own win chance in `lineupSim.currentLineup`) — comparing two
hypothetical lineups had read as the two cards disagreeing. Keep new stats
behind a fold with a glossary line rather than adding columns to the main table.

**The link-preview image is a static PNG, not generated per build.**
`docs/assets/og.png` (1200×630) is referenced by absolute URL from the Open
Graph tags in `docs/index.html` — chat apps will not resolve a relative one.
Its source is `scripts/og-card.html`, screenshotted once by hand; rendering it
in the build would need a headless browser or image library, and the project
has no dependencies. If the league name or format changes, regenerate it.

**SWIDs are stripped at the publish boundary.** `build.mjs` drops
`teams[].ownerIds` (each manager's permanent ESPN account ID) before writing
`docs/`, and **fails the build** if a SWID or `espn_s2` string appears in the
output. That guard exists because the strip is easy to forget when adding a new
output file.

**Lineup advice is two lists, not paired swaps.** It is tempting to zip
"start X" against "sit Y" so each row reads as one decision. That quietly lies
whenever they occupy different slots — pairing a bench QB against a starting TE
produces "start the QB instead of the TE", which is not a legal move. There is a
test (`never pairs players across incompatible slots`) preventing a regression.

**Waiver thresholds come from the solved optimal lineup, not a per-position slot
count.** Counting slots per position double-counts every flex: with 2 RB + 2 WR
+ 1 FLEX, each of RB, WR and TE separately believes it needs three starters, so
any roster with a filled flex reads as "short everywhere", the bar collapses to
zero, and every warm body clears it.

**Mock draft grades score the startable lineup, not all 16 players.** A fourth
quarterback scores nothing on a Sunday; a grade that rewarded roster hoarding
would teach the wrong lesson.

**Big board replacement level is derived, not hardcoded** — see
`computeReplacementLevels()`. It greedily fills all twelve starting lineups and
reads off the worst starter per position. Hardcoding "QB12" would misprice every
quarterback in this league, where the OP slot pushes QB replacement to **QB24**.
Two tests pin this: superflex → 24, standard flex → 12.

**Big board tiers are per position, not global.** Two failed attempts got here.
Tiering the whole board by absolute VORP gap puts every break in the top ten —
elite gaps are enormous, mid-board gaps are fractions of a point — leaving 240
of 250 players in one bucket. And a global tier answers a question `valueRank`
already answers. Per-position tiers answer the one drafters actually have: how
far does it fall if I miss this group?

**Big board grades are banded in standard deviations, not fixed thresholds.**
Fixed ±40 place bands were calibrated on a short board; across 250 players,
where deltas routinely exceed 100, they put 54% of the league at A+ or F. A
delta of zero still lands at B-, so the absolute anchor survives.

**K and D/ST are flagged `streamable` rather than corrected.** VORP genuinely
rates them well — a kicker 26 points above replacement beats the 150th wide
receiver. But they are replaceable off waivers most weeks, so that edge does not
need a draft pick. Week-to-week volatility is not in ESPN's payload, so the
model cannot measure it. Inventing a positional fudge factor would have been
dishonest; the flag says what is known and what is not.

**The countdown is `aria-hidden` with a static sentence behind it.** A value
announced every second is unusable with a screen reader.

**The playoffs are hosted on the site, not ESPN's bracket.** "CPU Team 1"
(team 9) is an ESPN-managed placeholder and the league ruled it ineligible, and
nine real teams do not fit ESPN's 8-team bracket. `config/playoffs.json` +
`scripts/lib/bracket.mjs`: seeds are the final regular-season standings minus
`excluded`; seeds 8 and 9 play in Week 14, then quarterfinals Week 15 (1v8,
4v5, 2v7, 3v6), semifinals Week 16, final and 3rd place Week 17. Each game is
decided by the two teams' ESPN scores that week, whoever ESPN pairs them with
(ESPN keeps all ten teams in a winners' or consolation game through Week 16).
Ties go to the higher seed. Once the play-in is final its winner's seed
status becomes `bracket` and the loser's `out`, so the loser stops showing as
in a playoff spot. The commissioner moved ESPN's playoffs to Weeks
14–17 (9 teams, CPU still in it, so ESPN's bracket is ignored), so every round is
an ordinary ESPN week. A round placed after ESPN's final scoring period would be
scored as **best ball** instead (`"scoring": "bestBall"`, `finalAfter`):
`fetch.mjs` pulls that week's rosters into `extra-weeks/` — unverified against
ESPN, kept as a fallback. `manualScores` overrides any score and counts as final.
Standings and team records now cover the regular season only, so the
consolation games do not reshuffle the seeds. The private ledger takes 1st–3rd
from the bracket once decided.

**A challenge week is scored only once it is final.** ESPN fills in matchup
scores as games are played, and a week counts as `played` from its first
kickoff. `buildChallenges()` therefore scores only `completedWeeks()` (the same
rule as the recap: every matchup has a winner) and reveals through the last
*final* week + 1. Without that, Thursday night's partial box score would name a
winner, the leaderboard and the private ledger would pay it, and next week's
card would unseal early.

**The weekly challenge draw is seeded, and that is load-bearing.** The schedule
is a Fisher-Yates shuffle over `CHALLENGE_DECK` driven by mulberry32 seeded on
`roe-challenge:{leagueId}:{season}{:salt}`. `Math.random()` here would not be a
style problem — the build runs every few hours, repeatedly *after* the games
too, so a non-reproducible draw would silently re-pick Week 4's challenge with
Week 4's results already known, and could re-pick it differently on every run.
That is indistinguishable from rigging it. `tests/challenges.test.mjs`
pins reproducibility; do not "simplify" those tests away, and do not swap the
generator for something whose output varies across Node versions.

**Challenges are dealt without replacement, in packs.** Nothing repeats inside a
season. If a season ever ran longer than the 23-card deck, the deck reshuffles
and deals again — with a *different* shuffle, so the second pass is not a rerun
of the first in the same order.

**Future challenges are sealed, and a sealed week emits `label: null`.** Not
hidden with CSS — the payload genuinely does not contain the answer, because
"hidden" in a static site means "in the JSON anyone can open". The current week
is always revealed: you cannot play for a target you don't know.

**The challenge payout is computed twice, from one function.** `docs/data/money.json`
is gitignored, so the ledger never reaches the public site — but the league still
has to see what this week is worth. So `build.mjs` computes the amounts for the
public payload and `computeLedger` computes them for the private one, both via
`computePayouts()` + `splitPot()` in `money.mjs`. Two implementations would
eventually disagree, and the week they disagreed would be the week somebody got
paid the wrong number.

**`splitPot` works in whole cents.** $195 over 13 weeks is a clean $15, but the
remainder slot moves whenever the league size changes — $200 over 13 rounds to
$15.38, which totals $199.94. The leftover cents go to the earliest weeks so the
parts always add back up to the whole.

**Photos are hotlinked, and `sanitizeTeamLogo()` is a security control, not
tidiness.** Headshots come from `a.espncdn.com/i/headshots/nfl/players/full/{id}.png`
and D/ST gets its NFL team's shield instead, because a defence has a real
`playerId` whose headshot URL builds fine and then 404s forever. Fantasy team
logos are different: `team.logo` is a URL ESPN hands back, and ESPN's classic UI
lets a manager paste in *any* URL. Rendering it unchecked would let one manager
point every visitor's browser at a server of their choosing and harvest the IP
and user-agent of everyone in the league. So logos are filtered against
`ESPN_IMAGE_HOSTS` at build time, `docs/_headers` names the same hosts in
`img-src`, and a test asserts the two lists match — widening one without the
other either breaks every image or removes the guard, and neither announces
itself.

**Player cards are keyed by id in their own file, not inlined per view.** The
same player shows up on the big board, a roster, the draft board and the mock
draft. Inlining the card four times would multiply every payload that carries a
player list, and the landing page would pay for data most visitors never hover.
`docs/data/players-{year}.json` is loaded separately and its absence is a
supported state — an older build has no such file and every name stays plain
text.

**The card is one element, moved and refilled.** Rendering 250 popovers into the
Big Board and hiding them would put a quarter of a megabyte of hidden DOM on the
page for the one card anybody looks at.

**Cards open on hover, tap AND keyboard focus, and getting that right took three
fixes.** All three were caught by driving a real browser; none would have shown
up in a unit test:

1. *Hover opened the card and it closed instantly.* The `pointerout` handler
   fired while the pointer was still logically over the trigger (crossing
   between the button and the card counts as leaving). Deleted it — since every
   element fires `pointerover`, "the pointer is now over something that is
   neither a trigger nor the card" is a complete and far less fragile leave
   condition.
2. *Tap did nothing on a phone.* The tap focused the button (card opens), then
   the click toggled it (card closes). Fixed with a `pointerIntent` flag: focus
   only opens the card when focus did **not** arrive from a pointer.
3. *Any scroll dismissed the card.* There was a `scroll` → hide handler. The
   card is positioned in **document** coordinates, so it already scrolls with
   its trigger; closing on scroll only meant that anything scrolling the page
   while opening — a browser bringing a focused element into view, a tap near
   the bottom of a phone screen — killed the card the instant it appeared.
   `resize` still hides, because that reflows the page and the coordinates stop
   pointing at anything.

**News carries its own age on every item, deliberately.** The site rebuilds
every few hours, so a headline can still be stale between runs. Last season's stat line does not decay;
an injury note is the most perishable thing in fantasy football. Showing "3h
ago" next to each headline is what keeps a stale note from reading as current —
somebody starting a player who was ruled out that morning is the failure mode
this is guarding against. The README says plainly that the card is background,
not a start/sit source.

**The news endpoint is off the fantasy API entirely** — `site.api.espn.com`,
no auth, one request per player. Scoped to the top 300 of the draft pool plus
everyone rostered; the full 11,600-player pool would be 11,600 requests for data
nobody reads. `getPlayerNews()` swallows every error and returns null, because
"no news for this player" and "the endpoint moved" have to look identical to the
card.

**The image error handler is a single capture-phase listener, not `onerror=`.**
An inline `onerror` attribute needs `script-src 'unsafe-inline'`, which is the
one CSP relaxation this app refuses to make. `error` does not bubble from
`<img>`, hence capture phase. The monogram underneath is always rendered, so a
404 hides the `<img>` and reveals what was already there — no layout shift, no
broken-image icon.

**Draft value is measured inside the draft itself** — rank every drafted player
by points actually scored, compare to where they were taken. No external ADP
feed needed, self-normalising, and it answers the question people actually argue
about. It needs real results, so it stays quiet until games are played.

---

## Verified vs assumed

Be honest about this line; it is where the risk lives.

**Verified against the live API:** auth, all endpoint shapes for an *empty*
league, the player pool, free agents with projections, the superflex-ranked
draft board, league settings, phase detection.

**Verified only against synthetic fixtures** (`npm run fixtures`): every
analytics engine, the advisor, draft grading, prizes, the money ledger, and
every one of the 23 weekly challenges — a fixtures build settles all of them and
each was checked to produce a sane winner and detail line.
`fixtures.mjs` generates a deterministic full 12-team season — draft, 14 weeks
of box scores, deliberately imperfect lineups, trades, waivers — and runs it
through the real pipeline.

**Not verified at all:** the player-news endpoint. `site.api.espn.com/apis/
fantasy/v2/games/ffl/news/players` is modelled on ESPN's public site API and has
never been called from here — the sandbox this was built in cannot reach ESPN.
It is written to fail soft, so the worst case is cards with no news on them, but
the response shape `normalizeNews()` expects (`feed[].items[].headline`) is an
assumption until someone runs `npm run fetch` and looks at `data/raw/2026/news.json`.

Also **not verified at all:** the exact shape of ESPN's payloads once real picks and
box scores exist for *this* league. Populated shapes are modelled on the
documented API and on `espn-api`'s behaviour, not observed here.

> **The single most important thing for draft day:** run `npm run ship`
> immediately after the draft finishes, not the following week. If a field name
> differs from what's modelled, that gives days of slack instead of discovering
> it mid-Week-1.

---

## Draft day runbook — 5 Sept 2026

**Before:**
- Confirm all 10 managers have joined (`npm run check`, or the Overview page)
- Collect the **$25 difference** from the buy-in going $50 -> $75, then update
  `config/money.json`
- Agree the weekly challenge rules — the deck, the $15/week, and that the draw
  is fixed once the season starts. Change `weeklyChallenge.salt` now if anyone
  wants a reshuffle; **never** after Week 1
- Agree which of the 18 season prizes actually pay out (they are bragging
  rights now that the cash funds the weekly challenges)
- Run a few reps of `#mock` — the board auto-refreshes every few hours, so it
  tracks the real market as the date approaches

**Immediately after the draft:**
```bash
npm run ship
```
Then check the Draft tab. Expect: 192 picks, per-manager positional breakdowns,
and the full board. **Grades stay absent until games are played** — that is
correct, not a bug; value is measured against actual production.

If something looks wrong, `data/raw/2026/draft.json` holds the raw payload —
diff it against what `normalizeDraft()` expects.

**After Week 1:** standings, power rankings, luck, efficiency, prize winners,
and the coaching report all light up on their own.

---

## Known gaps / next steps

- **The $25 buy-in difference is unreconciled.** The buy-in went from $50 to
  $75 after all ten managers had already paid $50. `config/money.json` records
  what is actually known — `amountPaid: 50` each — so the ledger shows $250
  outstanding. If everyone has since settled up, change those to
  `"paid": true` and the ledger balances. **Do not mark them paid to make the
  warning go away**; the whole point of the ledger is that it says what is true.
- **Nothing verifies an ESPN headshot exists** before rendering it. The fallback
  handles it, but a player ESPN has no photo of shows initials with no
  indication of why. That is the right behaviour; it is only worth noting so a
  future session does not treat it as a bug.
- **Projections are calibrated by position, not by matchup.** The lineup
  simulation corrects ESPN's per-position bias and spread from this league's
  results (see `calibrateProjections()`), and Questionable/Doubtful players
  already sit out a share of draws. What is still missing is the opponent: no
  points-allowed adjustment, no matchup weighting. Planned as "Phase 8" and
  deliberately not built yet: points-allowed-by-defense needs each player's NFL
  opponent for every past week, and the adjustment needs next week's — the
  normalized model only carries a player's `proTeam`, and nothing fetches the
  NFL schedule. Start with a pro-schedule fetch (ESPN's `proTeamSchedules`
  view, unverified here), normalize it to `{ week, proTeam -> opponent }`, then
  the rest is pure: shrink positional points-allowed toward the average as
  `odds.mjs` does, clamp the multiplier (±15%), apply a fixed documented
  show "ESPN proj → adj" side by side. The waiver list (`waiverTargets()`)
  still ranks on raw ESPN projections.
- **Historical seasons are unsupported in practice.** The code handles the
  pre-2018 `leagueHistory` endpoint, but this league has no history so that path
  has never executed.
