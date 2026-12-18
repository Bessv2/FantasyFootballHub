#!/usr/bin/env node
/**
 * The game-time loop: the last step of the update job (.github/workflows/update.yml).
 *
 * GitHub starts scheduled runs late, or not at all, when it is busy. On recent
 * game days almost none of the 5-minute runs started (none at all during one
 * Thursday night game), so the site sat hours behind. Instead of needing a new
 * run every few minutes, a run that starts while games are on now stays on:
 *
 *   - About every minute while a game is live (every 5 minutes in the two
 *     hours before kickoff), it fetches what moves during a game
 *     (fetch.mjs --live), rebuilds, and uploads the site straight to
 *     Cloudflare Pages if anything changed.
 *   - A run that lands earlier on a game day, up to 12 hours before kickoff,
 *     waits for it rather than quitting, with a full update every 15 minutes.
 *     GitHub lands only a few scheduled runs a day, so the one that lands at
 *     noon may be the last before the game.
 *   - Every 15 minutes it does a full fetch instead and commits the data, so
 *     git keeps the record.
 *   - It picks up anything merged to main while it runs.
 *   - Jobs are stopped at 6 hours, so after 5½ it starts a fresh run of this
 *     workflow to carry on, and ends.
 *
 * Whether games are on comes from ESPN's public NFL scoreboard (see
 * lib/gamewindow.mjs). Needs the Cloudflare secrets: without a direct upload
 * every publish would be a Git build, which the free plan cannot afford.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { GRACE_AFTER_LIVE_MS, SCOREBOARD_URL, loopMode, scoreboardGames, windowMode } from './lib/gamewindow.mjs';

const env = process.env;
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
// Overridable only so the loop can be exercised end to end in a test run.
const LIVE_EVERY_MS = num(env.LOOP_LIVE_EVERY_MS, 60_000);
const PREGAME_EVERY_MS = num(env.LOOP_PREGAME_EVERY_MS, 5 * 60_000);
const WAITING_EVERY_MS = num(env.LOOP_WAITING_EVERY_MS, 15 * 60_000);
const FULL_EVERY_MS = num(env.LOOP_FULL_EVERY_MS, 15 * 60_000);
const MAX_RUN_MS = num(env.LOOP_MAX_RUN_MS, 5.5 * 3600_000);
const GRACE_MS = num(env.LOOP_GRACE_MS, GRACE_AFTER_LIVE_MS);
const MAX_FAILURES = 10;
const PROJECT = env.PAGES_PROJECT || 'fantasyfootballhub';
const BOARD_URL = env.LOOP_SCOREBOARD_URL || SCOREBOARD_URL;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

/** Runs a command; its output is shown only if it fails. */
function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) process.stdout.write(`$ ${cmd} ${args.join(' ')}\n${r.stdout ?? ''}${r.stderr ?? ''}`);
  return r.status === 0;
}
const quietly = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;

/**
 * What the visitor would see. hub.json's build time is left out: it changes on
 * every build, and uploading for it alone would make every open page reload.
 */
function siteHash(dir = 'docs') {
  const hash = createHash('sha1');
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      let body = readFileSync(p);
      if (p === path.join('docs', 'data', 'hub.json')) {
        const hub = JSON.parse(body);
        delete hub.generatedAt;
        body = Buffer.from(JSON.stringify(hub));
      }
      hash.update(p).update('\0').update(body);
    }
  };
  walk(dir);
  return hash.digest('hex');
}

async function currentMode(now, lastLiveAt) {
  try {
    const res = await fetch(BOARD_URL, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`scoreboard ${res.status}`);
    const games = scoreboardGames(await res.json());
    return { mode: loopMode(games, now, lastLiveAt, { graceMs: GRACE_MS }), live: games.some((g) => g.state === 'in') };
  } catch (error) {
    const mode = windowMode(now);
    log(`Scoreboard unavailable (${error.message}); going by the usual game windows: ${mode}.`);
    return { mode, live: mode === 'live' };
  }
}

const tests = () =>
  run('node', ['--test', ...readdirSync('tests').filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`)]);

/** Moves onto main if something was merged meanwhile. False if that broke the tests. */
function followMain() {
  if (!quietly('git', ['fetch', '-q', 'origin', 'main'])) return true; // offline: carry on as we are
  if (quietly('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'])) return true;
  log('main moved: switching to it (the data is rebuilt next).');
  run('git', ['reset', '-q', '--hard', 'origin/main']);
  return tests();
}

function weeksPlayed() {
  try {
    return JSON.parse(readFileSync('docs/data/hub.json', 'utf8')).status?.weeksPlayed ?? 0;
  } catch {
    return 0;
  }
}

function commit() {
  run('git', ['add', '-A']);
  if (quietly('git', ['diff', '--cached', '--quiet'])) return false;
  const week = weeksPlayed();
  run('git', ['commit', '-q', '-m', `${week > 0 ? `Week ${week}` : 'Update'} [automated] [skip ci]`]);
  if (quietly('git', ['push', '-q'])) return true;
  // main moved under us (a merge). The site already has this data; the next
  // commit carries it, so drop this one rather than fight over it.
  log('Push refused (main moved); the next commit will carry this data.');
  quietly('git', ['fetch', '-q', 'origin', 'main']);
  run('git', ['reset', '-q', '--hard', 'origin/main']);
  return false;
}

const deploy = () =>
  run('npx', ['--yes', 'wrangler@3', 'pages', 'deploy', 'docs', `--project-name=${PROJECT}`, '--branch=main', '--commit-dirty=true']);

function summary(lines) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `\n${lines.join('\n')}\n`);
}

async function main() {
  if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
    log('No Cloudflare secrets, so no game-time loop: Git builds cannot run this often.');
    return;
  }
  const started = Date.now();
  let lastLiveAt = null;
  let { mode, live } = await currentMode(started, lastLiveAt);
  if (live) lastLiveAt = started;
  if (mode === 'done') {
    log('No NFL game on or due within 12 hours: one update was enough.');
    return;
  }
  const why = { live: 'Games in progress', pregame: 'Kickoff within two hours', waiting: 'Kickoff later today' }[mode];
  log(`${why}: staying on to keep the site current.`);

  let deployed = siteHash();
  let committed = deployed;
  let lastFull = started;
  let lastTick = started;
  let failures = 0;
  let uploads = 0;
  let ticks = 0;
  let handover = false;

  for (;;) {
    const every = { live: LIVE_EVERY_MS, pregame: PREGAME_EVERY_MS }[mode] ?? WAITING_EVERY_MS;
    await sleep(lastTick + every - Date.now());
    lastTick = Date.now();
    if (lastTick - started >= MAX_RUN_MS) {
      handover = true;
      break;
    }
    ({ mode, live } = await currentMode(lastTick, lastLiveAt));
    if (live) lastLiveAt = lastTick;
    if (mode === 'done') {
      log('Games are over.');
      break;
    }
    if (!followMain()) {
      log('::error::Tests fail on the new main; stopping the game-time loop.');
      process.exitCode = 1;
      break;
    }

    ticks += 1;
    const full = lastTick - lastFull >= FULL_EVERY_MS;
    const ok = run('node', ['scripts/fetch.mjs', ...(full ? [] : ['--live'])]) && run('node', ['scripts/build.mjs']);
    if (!ok) {
      failures += 1;
      log(`Update failed (${failures} in a row).`);
      if (failures >= MAX_FAILURES) {
        log('::error::ESPN keeps failing; stopping the game-time loop.');
        process.exitCode = 1;
        break;
      }
      continue;
    }
    failures = 0;

    const site = siteHash();
    if (site !== deployed) {
      if (deploy()) {
        deployed = site;
        uploads += 1;
        log(`Published (${full ? 'full' : 'live'} update).`);
      } else {
        log('::warning::Upload to Cloudflare failed; trying again next time.');
      }
    }
    if (full) {
      lastFull = lastTick;
      if (site !== committed && commit()) committed = site;
    }
  }

  // Leave git with the latest data, whichever way the loop ended.
  if (deployed !== committed) commit();
  if (handover) {
    const ok = run('gh', ['api', '-X', 'POST', `repos/${env.GITHUB_REPOSITORY}/actions/workflows/update.yml/dispatches`, '-f', 'ref=main']);
    log(ok ? 'Started a fresh run to carry on (jobs stop at 6 hours).' : '::warning::Could not start a fresh run; the schedule will pick up.');
  }
  const minutes = Math.round((Date.now() - started) / 60_000);
  log(`Stayed on ${minutes} min: ${ticks} updates, ${uploads} published.`);
  summary([`Stayed on ${minutes} min while games were on: ${ticks} updates, ${uploads} published to Cloudflare.`]);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
