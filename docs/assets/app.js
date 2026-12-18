import { createMockDraft, advanceToUser, makePick, gradeDraft, rosterNeeds } from './mock.js';
import { fetchScoreboard, attachRoster, hasLiveGames, normalizeTeam, gameRemaining } from './live.js';
import { pointsLineChart, pointDiffChart } from './charts.js';

/**
 * Fantasy Football Hub — client.
 *
 * Renders pre-computed JSON from docs/data/. No framework, no build step, no
 * network calls to ESPN (the browser cannot reach it — no CORS headers).
 *
 * Design notes:
 *   - Magnitude is drawn with a single sequential hue, never one colour per
 *     team: 12 teams exceeds any CVD-safe categorical set, and the question
 *     these tables answer is "how much", not "which one".
 *   - Every view has a real empty state. The draft is Sept 5 2026, so "nothing
 *     has happened yet" is the normal case for now and should read as
 *     deliberate rather than broken.
 *   - The Money view only exists when its data actually loaded. On the public
 *     site the ledger is never uploaded, so the tab is absent entirely rather
 *     than advertising that something is being withheld.
 */

const ALL_VIEWS = ['overview', 'matchup', 'live', 'standings', 'playoffs', 'teams', 'team', 'draft', 'board', 'mock', 'trades', 'challenges', 'prizes', 'money'];
let VIEWS = ALL_VIEWS.filter((v) => v !== 'money' && v !== 'mock' && v !== 'board');

const state = { hub: null, season: null, draft: null, money: null, teamDetail: null, draftPool: null, bigBoard: null, playerCards: null };
let countdownTimer = null;

/** Which team the visitor has claimed as theirs, remembered across visits. */
const MY_TEAM_KEY = 'ffh-my-team';
const getMyTeamId = () => {
  const raw = localStorage.getItem(MY_TEAM_KEY);
  return raw === null ? null : Number(raw);
};
const setMyTeamId = (id) => {
  if (id === null) localStorage.removeItem(MY_TEAM_KEY);
  else localStorage.setItem(MY_TEAM_KEY, String(id));
};

// --- Helpers ---------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const num = (n, digits = 2) =>
  n === null || n === undefined || Number.isNaN(n) ? '—' : Number(n).toFixed(digits);

const money = (amount, currency = 'USD') => {
  if (amount === null || amount === undefined) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `$${Number(amount).toFixed(2)}`;
  }
};

const signed = (n, digits = 2) => {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}`;
};

/** Sign lives in the text, so colour is never the only channel. */
function deltaPill(value, digits = 2) {
  if (value === null || value === undefined) return '<span class="pill pill--neutral">—</span>';
  const v = Number(value);
  const cls = v > 0.001 ? 'pill--good' : v < -0.001 ? 'pill--bad' : 'pill--neutral';
  return `<span class="pill ${cls}">${esc(signed(v, digits))}</span>`;
}

/**
 * A magnitude bar with its value beside it. The value is always shown as text,
 * so the bar is reinforcement rather than the only way to read the number.
 */
function bar(value, max, { digits = 1, suffix = '' } = {}) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return `
    <div class="bar-wrap">
      <span class="bar-track"><span class="bar-fill" style="width:${pct.toFixed(1)}%"></span></span>
      <span class="bar-value">${esc(num(value, digits))}${esc(suffix)}</span>
    </div>`;
}

/**
 * How many players actually start each week. `startingSlots` lists slot TYPES
 * with a count each, so its length is the number of distinct slots (7), not the
 * number of players you field (9).
 */
const starterCount = (league) =>
  (league.startingSlots ?? []).reduce((total, slot) => total + slot.count, 0);

/** Slot 7 is ESPN's OP slot — QB-eligible, i.e. a superflex league. */
const isSuperflex = (league) =>
  (league.startingSlots ?? []).some((slot) => slot.slotId === 7);

// --- Pictures --------------------------------------------------------------
//
// Headshots and logos are hotlinked from ESPN rather than committed, so every
// one of them can fail: ESPN has no photo for a fringe rookie, a URL shape
// changes, a manager is offline. None of that may leave a broken-image icon
// on the page.
//
// The fallback is a monogram drawn underneath the <img>. If the image loads it
// covers the monogram; if it 404s the handler below hides the <img> and the
// monogram is simply what was already there. No layout shift either way.
//
// The handler is attached once, in the capture phase, because `error` does not
// bubble from <img> — and an inline onerror= attribute would need
// script-src 'unsafe-inline', which is exactly the CSP relaxation this app
// refuses to make.

const ESPN_HEADSHOT = 'https://a.espncdn.com/i/headshots/nfl/players/full';
const ESPN_TEAM_LOGO = 'https://a.espncdn.com/i/teamlogos/nfl/500';

function initImageFallbacks() {
  document.addEventListener(
    'error',
    (event) => {
      const el = event.target;
      if (el instanceof HTMLImageElement && el.classList.contains('avatar__img')) el.hidden = true;
    },
    true
  );
}

/** Up to two letters, so a monogram stays legible at 30px. */
function initials(name) {
  const words = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/**
 * The right picture for a roster row.
 *
 * D/ST is the case worth care: a defence has a real playerId, so the headshot
 * URL builds fine and then 404s every time. Defences get their NFL team's
 * shield instead.
 */
function playerImage(player) {
  if (!player) return null;
  if (player.position === 'D/ST') {
    const team = player.proTeam;
    return team && team !== 'FA' ? `${ESPN_TEAM_LOGO}/${String(team).toLowerCase()}.png` : null;
  }
  const id = Number(player.playerId);
  return id > 0 ? `${ESPN_HEADSHOT}/${id}.png` : null;
}

/**
 * An image with a monogram behind it.
 *
 * `variant` only changes the shape: round for faces, square for team logos,
 * which reads better for a badge that is usually not circular to begin with.
 */
function avatar(src, name, { variant = 'player', size = null } = {}) {
  const style = size ? ` style="--avatar-size:${Number(size)}px"` : '';
  return `<span class="avatar avatar--${esc(variant)}"${style}>
    <span class="avatar__initials" aria-hidden="true">${esc(initials(name))}</span>
    ${src ? `<img class="avatar__img" src="${esc(src)}" alt="" loading="lazy" decoding="async">` : ''}
  </span>`;
}

/**
 * A player's picture next to their name — the shape used in every table.
 *
 * When a card exists for this player the name becomes a <button>, which is what
 * makes the card reachable by keyboard and tappable on a phone rather than
 * hover-only. Players with no card stay plain text: a control that opens
 * nothing is worse than no control.
 */
const playerCell = (player, sub = null) => {
  const tail = sub === null ? '' : `<small>${esc(sub)}</small>`;
  const name = playerNameHtml(player, player?.name ?? '—');
  return `
  <span class="named">
    ${avatar(playerImage(player), player?.name, { variant: 'player' })}
    <span class="named__text">${name}${tail}</span>
  </span>`;
};

/** A fantasy team's logo next to its name. */
const teamCell = (team, sub = null, href = null) => {
  const label = team?.teamName ?? team?.name ?? '—';
  const inner = `
    ${avatar(team?.logo ?? null, label, { variant: 'team' })}
    <span class="named__text">${
      href ? `<a href="${esc(href)}">${esc(label)}</a>` : esc(label)
    }${sub === null ? '' : `<small>${esc(sub)}</small>`}</span>`;
  return `<span class="named">${inner}</span>`;
};

// --- Player cards ----------------------------------------------------------
//
// Hover a player to see last season's production, their injury status and any
// news. Three interaction notes, none of them optional:
//
//   Hover is not enough. This site is meant to be opened on a phone — the
//   README says so — and a phone has no hover. So the same card opens on tap,
//   and closes on the next tap outside it.
//
//   Keyboard users get it too. The trigger is a <button>, so it is focusable
//   and the card opens on focus and closes on Escape. A div with a mouseover
//   handler would have shipped this feature to two-thirds of the ways people
//   read a web page.
//
//   One card element, moved and refilled. Rendering 250 popovers into the Big
//   Board and hiding them would put a quarter of a megabyte of hidden DOM on
//   the page for the one card anybody looks at.

const STAT_LINES = {
  QB: [['passingYards', 'Pass yds'], ['passingTouchdowns', 'Pass TD'], ['passingInterceptions', 'INT'],
       ['rushingYards', 'Rush yds'], ['rushingTouchdowns', 'Rush TD']],
  RB: [['rushingAttempts', 'Carries'], ['rushingYards', 'Rush yds'], ['rushingTouchdowns', 'Rush TD'],
       ['receptions', 'Rec'], ['receivingYards', 'Rec yds'], ['receivingTouchdowns', 'Rec TD']],
  WR: [['receivingTargets', 'Targets'], ['receptions', 'Rec'], ['receivingYards', 'Rec yds'],
       ['receivingTouchdowns', 'Rec TD'], ['rushingYards', 'Rush yds']],
  TE: [['receivingTargets', 'Targets'], ['receptions', 'Rec'], ['receivingYards', 'Rec yds'],
       ['receivingTouchdowns', 'Rec TD']],
  K: [['madeFieldGoalsFromUnder40', 'FG <40'], ['madeFieldGoalsFrom40To49', 'FG 40-49'],
      ['madeFieldGoalsFrom50Plus', 'FG 50+'], ['missedFieldGoals', 'Missed'], ['madeExtraPoints', 'XP']],
  'D/ST': [['defensiveSacks', 'Sacks'], ['defensiveInterceptions', 'INT'], ['defensiveFumbles', 'Fum rec'],
           ['defensivePointsAllowed', 'Pts allowed'], ['defensiveYardsAllowed', 'Yds allowed']],
};

let cardEl = null;
let cardOwner = null;

/** "3 days ago" — news that cannot say when it is from is news you cannot use. */
function timeAgo(iso) {
  if (!iso) return null;
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return null;
  const mins = Math.round((Date.now() - then.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days}d ago`;
}

function cardHtml(player, card) {
  const parts = [];

  parts.push(`<p class="pcard__name">${esc(player.name)}
    <span class="pcard__meta">${esc(player.position ?? '')}${
      player.proTeam ? ` · ${esc(player.proTeam)}` : ''
    }</span></p>`);

  if (card.injury && card.injury !== 'Active') {
    parts.push(`<p class="pcard__injury"><span class="pill pill--warn">${esc(card.injury)}</span></p>`);
  }

  const prior = card.lastSeason;
  const line = prior ? (STAT_LINES[player.position] ?? []).filter(([k]) => prior.stats[k] != null) : [];

  if (line.length) {
    parts.push(`<p class="pcard__heading">${esc(prior.season)} season${
      prior.fantasyPoints != null ? ` · ${esc(num(prior.fantasyPoints, 1))} fantasy pts` : ''
    }</p>`);
    parts.push(`<dl class="pcard__stats">${line
      .map(([key, label]) => `<div><dt>${esc(label)}</dt><dd>${esc(num(prior.stats[key], 0))}</dd></div>`)
      .join('')}</dl>`);
  } else {
    parts.push(`<p class="pcard__empty">No ${esc(state.playerCards?.priorSeason ?? 'prior')} stats — rookie, or did not play.</p>`);
  }

  if (card.news?.length) {
    parts.push('<p class="pcard__heading">Latest news</p>');
    parts.push(`<ul class="pcard__news">${card.news
      .map((item) => {
        const when = timeAgo(item.published);
        return `<li>${esc(item.headline)}${
          when ? `<small>${esc(when)}${item.source ? ` · ${esc(item.source)}` : ''}</small>` : ''
        }</li>`;
      })
      .join('')}</ul>`);
  }

  return parts.join('');
}

function positionCard(trigger) {
  const rect = trigger.getBoundingClientRect();
  const width = cardEl.offsetWidth;
  const height = cardEl.offsetHeight;
  const margin = 8;

  // Below the name by default, above it when there is no room — a card that
  // opens off the bottom of a phone screen is a card nobody reads.
  let top = rect.bottom + window.scrollY + 6;
  if (rect.bottom + height + margin > window.innerHeight && rect.top - height - margin > 0) {
    top = rect.top + window.scrollY - height - 6;
  }

  let left = rect.left + window.scrollX;
  const maxLeft = window.scrollX + document.documentElement.clientWidth - width - margin;
  left = Math.max(window.scrollX + margin, Math.min(left, maxLeft));

  cardEl.style.top = `${Math.round(top)}px`;
  cardEl.style.left = `${Math.round(left)}px`;
}

function showCard(trigger) {
  if (cardOwner === trigger && !cardEl.hidden) return;
  const id = Number(trigger.dataset.playerId);
  const card = state.playerCards?.cards?.[id];
  if (!card) return;

  const player = {
    name: trigger.dataset.playerName ?? '',
    position: trigger.dataset.playerPos ?? '',
    proTeam: trigger.dataset.playerTeam ?? '',
  };

  cardEl.innerHTML = cardHtml(player, card);
  cardEl.hidden = false;
  positionCard(trigger);
  trigger.setAttribute('aria-expanded', 'true');
  cardOwner = trigger;
}

function hideCard() {
  if (!cardEl || cardEl.hidden) return;
  cardEl.hidden = true;
  cardOwner?.setAttribute('aria-expanded', 'false');
  cardOwner = null;
}

/**
 * One set of listeners on the document, delegated, so cards keep working on
 * content rendered after boot — every view replaces its own innerHTML, and
 * per-element listeners would die with it.
 */
function initPlayerCards() {
  cardEl = document.createElement('div');
  cardEl.className = 'pcard';
  cardEl.id = 'player-card';
  cardEl.setAttribute('role', 'tooltip');
  cardEl.hidden = true;
  document.body.appendChild(cardEl);

  const triggerFor = (target) => target?.closest?.('[data-player-id]');
  const insideCard = (target) => Boolean(target?.closest?.('.pcard'));

  // Was the last thing the user did a pointer action? Focus follows a tap or a
  // click as well as a Tab key, and without knowing which, the focus handler
  // fights the click handler: the tap focuses the button (card opens), then the
  // click toggles it (card closes), and a phone user sees nothing at all.
  let pointerIntent = false;
  document.addEventListener('pointerdown', () => { pointerIntent = true; }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Tab') pointerIntent = false; }, true);

  // Enter and leave are both decided here rather than with a matching
  // pointerout handler. pointerout fires while the pointer is still logically
  // over the trigger — crossing between the button and the card counts as
  // leaving — which closed the card the instant it opened. Since every element
  // fires pointerover, "the pointer is now over something that is neither a
  // trigger nor the card" is a complete and much less fragile leave condition.
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const trigger = triggerFor(e.target);
    if (trigger) showCard(trigger);
    else if (!insideCard(e.target)) hideCard();
  });

  document.addEventListener('click', (e) => {
    const trigger = triggerFor(e.target);
    if (!trigger) {
      if (!insideCard(e.target)) hideCard();
      return;
    }
    e.preventDefault();
    // On touch this is the only way in, so it toggles. The focus that arrived
    // with the same tap has already been ignored, so `cardOwner` here really
    // does mean "this card was open before you tapped".
    if (cardOwner === trigger) hideCard();
    else showCard(trigger);
  });

  document.addEventListener('focusin', (e) => {
    if (pointerIntent) return;
    const trigger = triggerFor(e.target);
    if (trigger) showCard(trigger);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const owner = cardOwner;
      hideCard();
      owner?.focus();
    }
  });

  // No scroll handler on purpose. The card is positioned in *document*
  // coordinates (the scroll offset is baked into top/left at open time), so it
  // scrolls with its trigger and stays glued to the right name for free.
  // Closing on scroll instead looks reasonable and is not: anything that
  // scrolls the page while opening — a browser bringing a focused element into
  // view, a tap near the bottom of a phone screen — dismisses the card the
  // instant it appears.
  //
  // Resize is different: it reflows the page, so the coordinates the card was
  // given no longer point at anything.
  window.addEventListener('resize', hideCard);
}

/** Whether this player has a card worth opening. */
const hasCard = (playerId) => Boolean(state.playerCards?.cards?.[Number(playerId)]);

function emptyState(icon, title, message) {
  return `<div class="empty">
    <span class="empty__icon" aria-hidden="true">${esc(icon)}</span>
    <h3>${esc(title)}</h3><p>${esc(message)}</p>
  </div>`;
}

const fmtDate = (ms, opts = { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) =>
  ms ? new Date(ms).toLocaleDateString(undefined, opts) : null;

const fmtTime = (ms) =>
  ms ? new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : null;

async function loadJson(path) {
  const res = await fetch(path, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${path} → ${res.status} ${res.statusText}`);
  // Cloudflare Pages serves index.html for missing paths, so a 200 does not
  // guarantee JSON. Parsing is what actually proves the file is there.
  return res.json();
}

// --- Countdown -------------------------------------------------------------

function countdownParts(targetMs) {
  const diff = targetMs - Date.now();
  if (diff <= 0) return null;
  const s = Math.floor(diff / 1000);
  return {
    days: Math.floor(s / 86400),
    hours: Math.floor((s % 86400) / 3600),
    minutes: Math.floor((s % 3600) / 60),
    seconds: s % 60,
  };
}

function renderCountdown() {
  const el = document.getElementById('countdown');
  if (!el) return;
  const target = Number(el.dataset.target);
  const parts = countdownParts(target);

  if (!parts) {
    el.outerHTML = '<p class="pill pill--accent">Draft is underway</p>';
    if (countdownTimer) clearInterval(countdownTimer);
    return;
  }

  const units = [
    ['days', parts.days === 1 ? 'Day' : 'Days'],
    ['hours', 'Hours'],
    ['minutes', 'Minutes'],
    ['seconds', 'Seconds'],
  ];
  el.innerHTML = units
    .map(
      ([key, label]) => `<li>
        <span class="countdown__value">${String(parts[key]).padStart(2, '0')}</span>
        <span class="countdown__unit">${label}</span>
      </li>`
    )
    .join('');
}

function startCountdown() {
  if (countdownTimer) clearInterval(countdownTimer);
  if (!document.getElementById('countdown')) return;
  renderCountdown();
  countdownTimer = setInterval(renderCountdown, 1000);
}

// --- Views -----------------------------------------------------------------

const RECAP_LABELS = {
  topScore: 'Top score',
  blowout: 'Blowout',
  closest: 'Nail-biter',
  unluckiest: 'Tough luck',
  lineup: 'Bench regret',
  challenge: 'Challenge',
  powerMover: 'Mover',
};

const recapList = (recap) => `
  <ul class="recap__items">
    ${recap.items.map((item) => `
      <li><span class="recap__type">${esc(RECAP_LABELS[item.type] ?? item.type)}</span>
      <span>${esc(item.text)}</span></li>`).join('')}
  </ul>`;

/** "Week N in review", built at build time from templated lines. */
function renderRecaps(recaps) {
  if (!recaps?.length) return '';
  const [latest, ...earlier] = recaps;
  return `
    <section class="card recap" aria-labelledby="recap-h">
      <h3 id="recap-h">Week ${esc(latest.week)} in review</h3>
      ${recapList(latest)}
      ${earlier.length ? `
      <details class="recap__earlier">
        <summary>Earlier weeks (${esc(earlier.length)})</summary>
        ${earlier.map((r) => `<h4>Week ${esc(r.week)}</h4>${recapList(r)}`).join('')}
      </details>` : ''}
    </section>`;
}

function renderOverview() {
  const { hub } = state;
  const { phase, status, league, power } = hub;
  const parts = [];

  const claimed = hub.teams.filter((t) => !t.isPlaceholder).length;
  const draftMs = league.draftDate;
  const upcoming = draftMs && draftMs > Date.now();

  // --- Hero -------------------------------------------------------------
  if (upcoming) {
    // The ticking counter is hidden from assistive tech — a value announced
    // every second is unusable. The static sentence above it carries the fact.
    parts.push(`
      <section class="hero" aria-labelledby="hero-h">
        <p class="hero__eyebrow">Draft day</p>
        <h2 id="hero-h">${esc(fmtDate(draftMs))}</h2>
        <p class="hero__sub">
          ${esc(fmtTime(draftMs))} · ${esc(league.draftType ?? 'Snake')} draft ·
          ${esc(league.timePerPick ?? 90)} seconds per pick${
            league.draftRoomOpens
              ? ` · room opens ${esc(fmtTime(league.draftRoomOpens))}`
              : ''
          }
        </p>
        <p class="visually-hidden">
          The draft begins on ${esc(fmtDate(draftMs))} at ${esc(fmtTime(draftMs))}.
        </p>
        <ul class="countdown" id="countdown" data-target="${esc(draftMs)}" aria-hidden="true"></ul>
      </section>`);
  } else {
    parts.push(`
      <section class="hero" aria-labelledby="hero-h">
        <p class="hero__eyebrow">${esc(phase.nextMilestone ?? 'Season')}</p>
        <h2 id="hero-h">${esc(phase.headline)}</h2>
        <p class="hero__sub">${esc(phase.detail)}</p>
      </section>`);
  }

  if (hub.bracket) parts.push(overviewPlayoffs(hub.bracket));

  parts.push(renderRecaps(hub.recaps));

  // --- Stat tiles -------------------------------------------------------
  parts.push(`
    <ul class="stats">
      <li class="stat">
        <span class="stat__label">Managers</span>
        <span class="stat__value">${claimed}<span style="color:var(--text-dim)">/${esc(league.size)}</span></span>
        <span class="stat__note">${claimed === league.size ? 'League is full' : `${league.size - claimed} spots open`}</span>
      </li>
      <li class="stat">
        <span class="stat__label">Scoring</span>
        <span class="stat__value">${esc(league.scoringLabel ?? (league.isPPR ? 'PPR' : 'Standard'))}</span>
        <span class="stat__note">${esc(starterCount(league))} starters${isSuperflex(league) ? ' · superflex' : ''}</span>
      </li>
      <li class="stat">
        <span class="stat__label">Weeks played</span>
        <span class="stat__value">${esc(status.weeksPlayed)}</span>
        <span class="stat__note">${status.weeksPlayed > league.regularSeasonWeeks
          ? `${esc(league.regularSeasonWeeks)} regular season + ${esc(status.weeksPlayed - league.regularSeasonWeeks)} playoff`
          : `of ${esc(league.regularSeasonWeeks)} regular season`}</span>
      </li>
      <li class="stat">
        <span class="stat__label">Playoff spots</span>
        <span class="stat__value">${hub.bracket ? '8' : esc(league.playoffTeams)}</span>
        <span class="stat__note">${hub.bracket ? 'plus a play-in for the 8 seed' : `of ${esc(league.size)} teams`}</span>
      </li>
    </ul>`);

  // --- Season points chart ------------------------------------------------
  // Same gate as power rankings: nothing to plot before Week 1 finishes.
  const teamWeeks = state.season?.teamWeeks ?? [];
  if (teamWeeks.length) {
    parts.push(`
      <div class="card" style="margin-bottom:1.5rem">
        <h3>Points for, every week</h3>
        ${pointsLineChart(teamWeeks, hub.teams, league.regularSeasonWeeks)}
      </div>`);
  }

  // --- Power rankings, or the season roadmap ----------------------------
  if (power.length) {
    const maxPower = Math.max(...power.map((t) => t.powerScore), 1);
    parts.push(`
      <div class="table-scroll">
        <table>
          <caption>Power rankings — 50% all-play win rate, 30% scoring, 20% last three weeks</caption>
          <thead>
            <tr>
              <th scope="col" class="num">#</th>
              <th scope="col">Team</th>
              <th scope="col" class="bar-cell">Power</th>
              <th scope="col" class="num">Record</th>
              <th scope="col" class="num">All-play</th>
              <th scope="col" class="num">Avg pts</th>
            </tr>
          </thead>
          <tbody>
            ${power
              .map(
                (t) => `<tr>
                  <td class="num rank">${esc(t.rank)}</td>
                  <th scope="row" class="row-team">${esc(t.teamName)}<small>${esc(t.managerName ?? '')}</small></th>
                  <td class="bar-cell">${bar(t.powerScore, maxPower)}</td>
                  <td class="num">${esc(t.record)}</td>
                  <td class="num">${num(t.allPlayWinPct, 1)}%</td>
                  <td class="num">${num(t.avgScore, 1)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`);
  } else {
    parts.push(seasonRoadmap());
  }

  $('#overview-body').innerHTML = parts.join('');
  startCountdown();
}

/** What unlocks when — gives the preseason page something to say. */
function seasonRoadmap() {
  const { league, status } = state.hub;
  const now = Date.now();
  const claimed = state.hub.teams.filter((t) => !t.isPlaceholder).length;

  const milestones = [
    {
      title: 'League fills up',
      meta: `${claimed} of ${league.size} managers have joined`,
      done: claimed >= league.size,
    },
    {
      title: 'Draft',
      meta: league.draftDate ? `${fmtDate(league.draftDate)} · ${fmtTime(league.draftDate)}` : 'Not scheduled',
      done: state.draft?.held ?? false,
    },
    {
      title: 'Week 1 kicks off',
      meta: 'Standings, power rankings, luck and prizes all unlock',
      done: status.weeksPlayed > 0,
    },
    {
      title: 'Trade deadline',
      meta: league.tradeDeadline ? fmtDate(league.tradeDeadline) : 'Not set',
      done: league.tradeDeadline ? now > league.tradeDeadline : false,
    },
    {
      title: 'Playoffs',
      meta: `Top ${league.playoffTeams} teams after ${league.regularSeasonWeeks} weeks`,
      done: false,
    },
  ];

  const firstPending = milestones.findIndex((m) => !m.done);

  return `
    <div class="card">
      <h3>Season roadmap</h3>
      <ol class="timeline">
        ${milestones
          .map(
            (m, i) => `<li class="${m.done ? 'is-done' : i === firstPending ? 'is-next' : ''}">
              <span class="timeline__title">${esc(m.title)}${
                m.done ? ' <span class="pill pill--good">Done</span>' : i === firstPending ? ' <span class="pill pill--accent">Next</span>' : ''
              }</span>
              <span class="timeline__meta">${esc(m.meta)}</span>
            </li>`
          )
          .join('')}
      </ol>
    </div>`;
}

/** 1 -> "1st", 2 -> "2nd". */
const ordinalText = (n) => {
  const v = n % 100;
  return `${n}${['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th'}`;
};

/** A probability as text. The build caps unproven certainties at 99.9 / 0.1. */
const oddsPct = (p) => (p === 100 || p === 0 ? `${p}%` : `${Number(p).toFixed(1)}%`);

const WORD_COUNTS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six'];

/**
 * A folded section: a plain-English title and a one-line summary are always
 * visible; the detail opens on tap. Used on the Standings and team pages so the
 * answer comes first and the working is there for anyone who wants it.
 */
function fold(title, summary, body, { open = false } = {}) {
  return `
    <details class="fold"${open ? ' open' : ''}>
      <summary>
        <span class="fold__title">${esc(title)}</span>
        ${summary ? `<span class="fold__sub">${summary}</span>` : ''}
      </summary>
      <div class="fold__body">${body}</div>
    </details>`;
}

/** "What does this mean?" — term / plain-English pairs. */
const glossary = (items) => `
  <dl class="glossary">
    ${items.map(([term, meaning]) => `<div><dt>${esc(term)}</dt><dd>${meaning}</dd></div>`).join('')}
  </dl>`;

/** The detailed playoff-odds table, for the fold under the main standings. */
function renderPlayoffOddsDetail(odds, teams) {
  const logoOf = new Map((teams ?? []).map((t) => [t.id, t.logo ?? null]));
  const seeds = odds.teams.length;

  const strip = (t) => {
    const probs = Array.from({ length: seeds }, (_, i) => t.seedPct[i + 1] ?? 0);
    const likeliest = probs.indexOf(Math.max(...probs)) + 1;
    const label = `Most likely seed ${likeliest} (${oddsPct(probs[likeliest - 1])}). ` +
      probs.map((p, i) => `Seed ${i + 1}: ${oddsPct(p)}`).join(', ');
    return `
      <span class="seedstrip" role="img" aria-label="${esc(label)}" title="${esc(label)}"
            style="grid-template-columns:repeat(${seeds},1fr)">
        ${probs.map((p, i) => `<span class="${i < odds.playoffTeams ? '' : 'is-out'}"
            style="opacity:${(0.12 + 0.88 * (p / 100)).toFixed(3)}"></span>`).join('')}
      </span>
      <small class="seedstrip__note">most likely #${esc(likeliest)}</small>`;
  };

  const rows = odds.teams.map((t) => `
      <tr class="${t.currentRank === odds.playoffTeams ? 'playoff-cut' : ''}">
        <td class="num rank">${esc(t.currentRank)}</td>
        <th scope="row" class="row-team">${teamCell({ teamName: t.teamName, logo: logoOf.get(t.teamId) }, t.managerName ?? '')}</th>
        <td class="num">${esc(oddsPct(t.makePlayoffsPct))}</td>
        <td class="num">${esc(oddsPct(t.topSeedPct))}</td>
        <td class="num">${num(t.projectedWins, 1)}</td>
        <td>${strip(t)}</td>
      </tr>`).join('');

  const g = odds.generatedFrom ?? {};
  return `
    <div class="table-scroll">
      <table>
        <caption>Chances for every team, sorted by current rank</caption>
        <thead>
          <tr>
            <th scope="col" class="num">#</th>
            <th scope="col">Team</th>
            <th scope="col" class="num">Playoffs</th>
            <th scope="col" class="num">#1 seed</th>
            <th scope="col" class="num">Final wins</th>
            <th scope="col">Where they finish</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${glossary([
      ['Playoffs', `How often the team finished in the top ${esc(odds.playoffTeams)} across ${esc(Number(odds.simulations).toLocaleString())} simulated versions of the rest of the season.`],
      ['#1 seed', 'How often they finished first.'],
      ['Final wins', 'Their average win total at the end of the regular season.'],
      ['Where they finish', 'One box per finishing spot, 1st on the left. The darker the box, the more likely. Blue spots make the playoffs; red spots miss.'],
      ['How it works', `Every one of the ${esc(g.remainingGames)} games left is played out using each team's scoring so far (through Week ${esc(g.throughWeek)}). Early in the season scores are pulled toward the league average, so one big week doesn't look like a lock.`],
    ])}`;
}

function renderStandings() {
  const { standings, league } = state.hub;
  if (!standings.length || standings.every((t) => t.gamesPlayed === 0)) {
    $('#standings-body').innerHTML = emptyState(
      '📊',
      'Standings start after Week 1',
      'Records, points and playoff chances all fill in once games are played.'
    );
    return;
  }

  const odds = state.hub.playoffOdds;
  const oddsById = new Map((odds?.teams ?? []).map((t) => [t.teamId, t]));
  const maxPF = Math.max(...standings.map((t) => t.pointsFor), 1);
  const parts = [];

  // --- The one callout worth reading first -------------------------------
  const watch = (odds?.bottomWatch ?? []).map((id) => oddsById.get(id)).filter(Boolean);
  if (watch.length) {
    parts.push(`
      <div class="odds-watch">
        <span class="pill pill--warn">Bottom ${esc(WORD_COUNTS[watch.length] ?? watch.length)} Watch</span>
        <p>Most likely to miss the playoffs: ${watch.map((t) =>
          `<strong>${esc(t.teamName)}</strong> (${esc(oddsPct(t.missPlayoffsPct))} chance of missing)`).join(' and ')}.</p>
      </div>`);
  }

  // --- Main table: only what everyone needs ------------------------------
  const rows = standings.map((t) => {
    const o = oddsById.get(t.teamId);
    return `
      <tr class="${!state.hub.bracket && t.rank === league.playoffTeams ? 'playoff-cut' : ''}">
        <td class="num rank">${esc(t.rank)}</td>
        <th scope="row" class="row-team">${teamCell(t, t.managerName ?? '')}</th>
        <td class="num">${esc(t.wins)}-${esc(t.losses)}${t.ties ? `-${esc(t.ties)}` : ''}</td>
        <td class="num">${num(t.pointsFor, 1)}</td>
        ${odds ? `<td class="bar-cell">${o ? bar(o.makePlayoffsPct, 100, { digits: 0, suffix: '%' }) : '—'}</td>` : ''}
        <td>${playoffPill(t)}</td>
      </tr>`;
  }).join('');

  parts.push(`
    <div class="table-scroll">
      <table>
        <caption>${state.hub.bracket
          ? 'Final regular-season standings. CPU Team 1 is not eligible: seeds 1–7 are in, 8 and 9 play in.'
          : `Top ${esc(league.playoffTeams)} make the playoffs — the line marks the cut`}</caption>
        <thead>
          <tr>
            <th scope="col" class="num">#</th>
            <th scope="col">Team</th>
            <th scope="col" class="num">Record</th>
            <th scope="col" class="num">Points</th>
            ${odds ? '<th scope="col" class="bar-cell">Playoff chance</th>' : ''}
            <th scope="col">If it ended today</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="stat__note table-note">
      Ranked by record; ties go to whoever scored more points, the same as ESPN.
      ${odds ? 'Playoff chance comes from simulating the rest of the season — open "Playoff odds in detail" below for how.' : ''}
    </p>`);

  // --- The detail, folded ------------------------------------------------
  if (odds) {
    parts.push(fold(
      'Playoff odds in detail',
      'Chances of the #1 seed, projected final wins, and where each team is likely to finish',
      renderPlayoffOddsDetail(odds, state.hub.teams)
    ));
  }

  const advancedRows = standings.map((t) => `
      <tr>
        <td class="num rank">${esc(t.rank)}</td>
        <th scope="row" class="row-team">${esc(t.teamName)}</th>
        <td class="bar-cell">${bar(t.pointsFor, maxPF, { digits: 0 })}</td>
        <td class="num">${num(t.pointsAgainst, 1)}</td>
        <td class="num">${esc(t.allPlayWins)}-${esc(t.allPlayLosses)}</td>
        <td class="num">${deltaPill(t.luck, 1)}</td>
        <td class="num">${t.efficiency === null ? '—' : `${num(t.efficiency, 0)}%`}</td>
        <td class="num">${t.streakType ? `${esc(t.streakType[0])}${esc(t.streakLength)}` : '—'}</td>
      </tr>`).join('');

  parts.push(fold(
    'Advanced stats',
    'Who has been lucky, who sets good lineups, and who would win if everyone played everyone',
    `<div class="table-scroll">
      <table>
        <caption>Season to date</caption>
        <thead>
          <tr>
            <th scope="col" class="num">#</th>
            <th scope="col">Team</th>
            <th scope="col" class="bar-cell">Points for</th>
            <th scope="col" class="num">Against</th>
            <th scope="col" class="num">All-play</th>
            <th scope="col" class="num">Luck</th>
            <th scope="col" class="num">Lineups</th>
            <th scope="col" class="num">Streak</th>
          </tr>
        </thead>
        <tbody>${advancedRows}</tbody>
      </table>
    </div>
    ${glossary([
      ['Points for / against', 'Total points the team has scored, and total points scored against it.'],
      ['All-play', "The record the team would have if it played every other team every week. It strips out schedule luck: a 1-1 team with a 16-2 all-play has just faced tough opponents."],
      ['Luck', 'Actual wins minus the wins the scores deserved. <strong>+1.0</strong> means one more win than their scores earned (lucky); <strong>−1.0</strong> means one fewer (unlucky).'],
      ['Lineups', 'Lineup efficiency: the share of the best possible points the manager actually started. 100% means they never left a better player on the bench.'],
      ['Streak', 'Current run of wins (W) or losses (L).'],
    ])}`
  ));

  const diffChart = pointDiffChart(standings);
  if (diffChart) {
    parts.push(fold(
      'Points scored minus points allowed',
      'Green teams outscore their opponents; red teams get outscored',
      `${diffChart}
      <p class="stat__note">A team can lose games and still be green — that usually means it has been unlucky rather than bad.</p>`
    ));
  }

  $('#standings-body').innerHTML = parts.join('');
}

function renderTeams() {
  const { hub } = state;
  const stats = state.season?.teamStats ?? [];

  if (!stats.length || stats.every((t) => t.gamesPlayed === 0)) {
    const roster = hub.teams
      .map(
        (t) => `<a class="card" href="#team/${esc(t.id)}" style="text-decoration:none;color:inherit;display:block">
          <h3 class="named">
            ${avatar(t.logo ?? null, t.name, { variant: 'team', size: 40 })}
            <span class="named__text">${esc(t.name)}</span>
          </h3>
          <p>${
            t.isPlaceholder
              ? '<span class="pill pill--warn">Open spot</span>'
              : `<span class="pill pill--good">Claimed</span> ${esc(t.managerName ?? '')}`
          }</p>
        </a>`
      )
      .join('');
    $('#teams-body').innerHTML = `
      ${emptyState('🏟️', 'Team stats start after Week 1', 'Pick your team below to open its own page — it will be remembered on this device.')}
      <div class="grid" style="margin-top:1.5rem">${roster}</div>`;
    return;
  }

  const cards = [...stats]
    .sort((a, b) => b.pointsFor - a.pointsFor)
    .map(
      (t) => `<div class="card">
        <h3 class="named">
          ${avatar(t.logo ?? null, t.teamName, { variant: 'team', size: 40 })}
          <span class="named__text"><a href="#team/${esc(t.teamId)}">${esc(t.teamName)}</a></span>
        </h3>
        <p class="stat__note">${esc(t.managerName ?? '')}</p>
        <ul class="stats" style="margin:0.75rem 0 0">
          <li class="stat"><span class="stat__label">Record</span>
            <span class="stat__value">${esc(t.wins)}-${esc(t.losses)}</span></li>
          <li class="stat"><span class="stat__label">Points</span>
            <span class="stat__value">${num(t.pointsFor, 0)}</span>
            <span class="stat__note">${num(t.avgScore, 1)} per week</span></li>
          <li class="stat"><span class="stat__label">Efficiency</span>
            <span class="stat__value">${t.efficiency === null ? '—' : `${num(t.efficiency, 0)}%`}</span>
            <span class="stat__note">${num(t.benchPoints, 0)} left benched</span></li>
          <li class="stat"><span class="stat__label">Luck</span>
            <span class="stat__value">${esc(signed(t.luck, 1))}</span>
            <span class="stat__note">${num(t.expectedWins, 1)} expected wins</span></li>
        </ul>
      </div>`
    )
    .join('');

  $('#teams-body').innerHTML = `<div class="grid">${cards}</div>`;
}

/**
 * One manager's own page: their season, what they got wrong, what to do next.
 *
 * Reachable at #team/3, so everyone can bookmark their own. There is no login —
 * a static site has nothing to authenticate against — so these pages are
 * readable by anyone in the league. For a fantasy league that is arguably the
 * point; nothing here is more private than what ESPN already shows.
 */
// --- My-team roster, laid out like ESPN's own roster page ------------------

/** ESPN's order for the starting slots; anything unknown sorts after. */
const SLOT_ORDER = { QB: 0, RB: 1, 'RB/WR': 2, WR: 3, 'WR/TE': 4, TE: 5, FLEX: 6, OP: 7, 'D/ST': 8, K: 9 };
const POS_ORDER = { QB: 0, RB: 1, WR: 2, TE: 3, 'D/ST': 4, K: 5 };
/** ESPN labels the OP slot "SFLEX" in a superflex league. */
const slotLabel = (slot) => (slot === 'OP' ? 'SFLEX' : slot);

/**
 * Position colour key. One colour per position, used for the chips, dots and
 * draft-board edges, so a QB reads as a QB at a glance on every page.
 */
const POS_KEY = {
  QB: 'qb', RB: 'rb', WR: 'wr', TE: 'te', K: 'k', 'D/ST': 'def', DST: 'def', DEF: 'def',
  FLEX: 'flex', 'RB/WR': 'flex', 'WR/TE': 'flex', 'RB/WR/TE': 'flex', OP: 'sflex', SFLEX: 'sflex',
  BE: 'bench', IR: 'ir',
};
const posKey = (pos) => POS_KEY[String(pos ?? '').toUpperCase()] ?? 'other';
/** A filled position chip: "QB", or "RB12" with a rank. */
const posChip = (pos, label = pos) => (pos ? `<span class="pos-chip pos--${posKey(pos)}">${esc(label)}</span>` : '');
/** A small coloured dot before inline position text. */
const posDot = (pos) => (pos ? `<span class="pos-dot pos--${posKey(pos)}" aria-hidden="true"></span>` : '');

const OUT_STATUSES = new Set(['OUT', 'INJURY_RESERVE', 'SUSPENSION', 'IR']);
const isHurt = (p) => p.injuryStatus && p.injuryStatus !== 'ACTIVE' && p.injuryStatus !== 'NORMAL';
const INJURY_TAG = { QUESTIONABLE: 'Q', DOUBTFUL: 'D', OUT: 'O', INJURY_RESERVE: 'IR', SUSPENSION: 'SSPD' };

/** "Amon-Ra St. Brown" → "A. St. Brown", the way ESPN fits names on a phone. */
function shortName(name) {
  const words = String(name ?? '').trim().split(/\s+/);
  if (words.length < 2 || /D\/ST$/.test(name)) return name ?? '—';
  return `${words[0][0]}. ${words.slice(1).join(' ')}`;
}

/**
 * One plain-English start/sit call per player.
 *
 * The simulation's start rate and the moves against the current ESPN lineup
 * are boiled down to a verdict and a few words — the working stays available
 * in the "How the picks work" fold for anyone who wants it.
 */
function startSitCalls(team) {
  const sim = team.lineupSim?.available ? team.lineupSim : null;
  const advice = team.lineupAdvice?.available ? team.lineupAdvice : null;
  const moves = sim
    ? sim.fromCurrent ?? { start: advice?.toStart ?? [], sit: advice?.toSit ?? [] }
    : { start: advice?.toStart ?? [], sit: advice?.toSit ?? [] };
  const recommended = new Set(
    (sim?.recommended?.starters ?? advice?.recommended ?? []).map((p) => p.playerId)
  );
  const simById = new Map((sim?.players ?? []).map((p) => [p.playerId, p]));
  const projOf = new Map(team.roster.map((p) => [p.playerId, p.projected ?? 0]));

  // Pair each "put in" with the "take out" it replaces, so the reason can name
  // the other player. Moves are listed in the same order on both sides.
  const swapFor = new Map();
  moves.start.forEach((p, i) => {
    const other = moves.sit[i];
    if (!other) return;
    swapFor.set(p.playerId, other);
    swapFor.set(other.playerId, p);
  });
  const startIds = new Set(moves.start.map((p) => p.playerId));
  const sitIds = new Set(moves.sit.map((p) => p.playerId));
  const hasAdvice = Boolean(sim || advice);
  const irGain = new Map((sim?.irActivations ?? []).map((a) => [a.playerId, a]));

  const calls = new Map();
  for (const p of team.roster) {
    const s = simById.get(p.playerId);
    const out = s?.out || OUT_STATUSES.has(p.injuryStatus);
    const other = swapFor.get(p.playerId);
    const gap = other ? Math.abs((projOf.get(p.playerId) ?? 0) - (projOf.get(other.playerId) ?? 0)) : null;
    const rate = s?.startPct ?? null;
    // No projection and no injury: almost always a bye week.
    const onBye = !isHurt(p) && !p.projected;
    const outText = onBye ? 'On bye — take him out' : 'Ruled out — take him out';
    let call;

    if (!hasAdvice) call = null;
    else if (p.locked) {
      call = { tone: 'neutral', label: 'Locked', text: p.started ? 'Game started — he stays in' : 'Game started — can\'t come in' };
    } else if (startIds.has(p.playerId)) {
      const lead = p.slot === 'IR' ? 'Move off IR and start' : 'Start';
      call = { tone: 'start', label: 'Start', text: other
        ? `${lead} over ${shortName(other.name)} (+${num(gap, 1)} pts)`
        : `${lead} him` };
    } else if (sitIds.has(p.playerId)) {
      call = { tone: 'sit', label: 'Sit', text: out
        ? outText
        : other ? `${shortName(other.name)} projects ${num(gap, 1)} more` : 'Better options on your bench' };
    } else if (p.started) {
      call = out
        ? { tone: 'sit', label: 'Sit', text: outText }
        : rate === null || rate >= 70
          ? { tone: 'start', label: 'Start', text: 'Must start' }
          : rate >= 40
            ? { tone: 'start', label: 'Start', text: 'Good start' }
            : { tone: 'close', label: 'Start', text: 'Close call — best you have' };
      // A shaky status is worth a second look even when he is the right start.
      if (call.tone === 'start' && (s?.playChance ?? 1) < 1) {
        call = { tone: 'close', label: 'Start', text: `${p.injuryStatus === 'DOUBTFUL' ? 'Doubtful' : 'Questionable'} — check before kickoff` };
      }
    } else if (irGain.has(p.playerId)) {
      const a = irGain.get(p.playerId);
      call = { tone: 'close', label: 'IR', text: `Would start — activate if you free a roster spot (+${num(a.winGain ?? a.pointsGain, 1)}${a.winGain !== null ? '% win' : ' pts'})` };
    } else if (p.slot === 'IR') {
      call = { tone: 'neutral', label: 'Out', text: 'On IR' };
    } else if (onBye) {
      call = { tone: 'neutral', label: 'Bye', text: 'Not playing this week' };
    } else if (out) {
      call = { tone: 'neutral', label: 'Out', text: 'Not playing' };
    } else if (recommended.has(p.playerId)) {
      call = { tone: 'start', label: 'Start', text: 'Start him' };
    } else {
      call = rate !== null && rate >= 30
        ? { tone: 'close', label: 'Sit', text: 'Close call — fine on the bench' }
        : { tone: 'neutral', label: 'Sit', text: 'Bench' };
    }
    calls.set(p.playerId, call);
  }
  return { calls, moves, swapFor };
}

/**
 * The first thing on a team page: chance of winning and the moves to make, in
 * one short card. Each player's own call sits on his roster row below.
 */
function renderThisWeek(team, { moves, swapFor, playoffGame = null }) {
  const sim = team.lineupSim?.available ? team.lineupSim : null;
  const advice = team.lineupAdvice?.available ? team.lineupAdvice : null;
  if (!sim && !advice) return '';
  const week = state.teamDetail.adviceWeek;
  const pct = (p) => `${num(p, 0)}%`;
  const rec = sim?.recommended;

  // In the playoffs ESPN's pairing isn't the real game (the bracket card above
  // is), so its opponent and win chance stay out of this card.
  const espnOpponent = !playoffGame && sim?.opponentName;
  const headline = espnOpponent && sim?.opponent && rec?.winPct !== null
    ? `<p class="this-week__odds"><span class="this-week__big">${pct(rec.winPct)}</span> to win</p>
       <p class="stat__note">Projected: you ${num(rec.mean, 0)}, ${esc(sim.opponentName ?? 'them')} ${num(sim.opponent.mean, 0)}</p>`
    : rec
      ? `<p class="this-week__odds">Projected: <strong>${num(rec.mean, 0)}</strong> points</p>`
      : `<p class="this-week__odds">Projected: <strong>${num(advice.projectedTotal, 0)}</strong> points</p>`;

  const swaps = moves.start.map((p) => {
    const other = swapFor.get(p.playerId);
    return `<li><span class="pill pill--good">In</span> <strong>${esc(shortName(p.name))}</strong>
      ${other ? `<span class="pill pill--neutral">Out</span> ${esc(shortName(other.name))}` : ''}</li>`;
  });
  // A sit with nobody paired (rare: the slot just empties) still gets a line.
  for (const p of moves.sit) {
    if (!swapFor.has(p.playerId)) swaps.push(`<li><span class="pill pill--neutral">Out</span> ${esc(shortName(p.name))}</li>`);
  }

  const action = swaps.length
    ? `<p class="this-week__lead"><strong>${swaps.length === 1 ? '1 change' : `${swaps.length} changes`} to make in ESPN</strong></p>
       <ul class="swaps">${swaps.join('')}</ul>`
    : '<p class="this-week__lead"><span class="pill pill--good">Lineup set</span> No changes needed.</p>';

  // Roster moves beyond the lineup, priced in the same simulated weeks.
  const gainText = (a) => (a.winGain !== null && a.winGain !== undefined
    ? `+${num(a.winGain, 1)}% to win` : `+${num(a.pointsGain, 1)} pts`);
  const extraMoves = [
    ...(sim?.irActivations ?? []).slice(0, 2).map((a) => `<li><span class="pill pill--warn">IR</span>
      Activate <strong>${esc(shortName(a.name))}</strong> — needs a roster spot <small>${esc(gainText(a))}</small></li>`),
    ...(sim?.pickups ?? []).slice(0, 3).map((a) => `<li><span class="pill pill--accent">Add</span>
      <strong>${esc(shortName(a.name))}</strong> <small>${esc(a.position)}${a.proTeam ? ` · ${esc(a.proTeam)}` : ''}</small>
      ${a.replaces?.length ? `over ${esc(a.replaces.map((r) => shortName(r.name)).join(', '))}` : ''}
      <small>${esc(gainText(a))}</small></li>`),
  ];
  const extra = extraMoves.length
    ? `<p class="this-week__lead"><strong>Worth a roster move</strong></p><ul class="swaps">${extraMoves.join('')}</ul>`
    : '';

  return `<div class="card this-week">
    <h3>Week ${esc(week)}${espnOpponent ? ` vs ${esc(sim.opponentName)}` : ' lineup'}</h3>
    ${headline}
    ${action}
    ${extra}
  </div>`;
}

/** Name that opens the player card when one exists — shared with playerCell. */
function playerNameHtml(player, label) {
  return hasCard(player?.playerId)
    ? `<button type="button" class="pcard-trigger"
         data-player-id="${esc(player.playerId)}"
         data-player-name="${esc(player.name ?? '')}"
         data-player-pos="${esc(player.position ?? '')}"
         data-player-team="${esc(player.proTeam ?? '')}"
         aria-describedby="player-card" aria-expanded="false">${esc(label)}</button>`
    : esc(label);
}

function rosterRow(p, call) {
  const pctLine = [
    p.percentOwned !== null && p.percentOwned !== undefined ? `${num(p.percentOwned, 0)}% Rost` : null,
    p.percentStarted !== null && p.percentStarted !== undefined ? `${num(p.percentStarted, 0)}% Start` : null,
  ].filter(Boolean).join(' <span aria-hidden="true">|</span> ');
  const tag = isHurt(p) ? INJURY_TAG[p.injuryStatus] ?? p.injuryStatus : null;
  const slot = slotLabel(p.slot);

  return `<li class="ros-row${p.started ? ' is-starter' : ''}">
    <span class="ros-slot pos--${posKey(p.slot)}${p.slot === 'IR' ? ' ros-slot--ir' : ''}">${esc(slot)}</span>
    <span class="ros-face">
      ${avatar(playerImage(p), p.name, { variant: p.position === 'D/ST' ? 'team' : 'player', size: 44 })}
      ${tag ? `<span class="ros-tag">${esc(tag)}</span>` : ''}
    </span>
    <span class="ros-info">
      <span class="ros-name">${playerNameHtml(p, shortName(p.name))}
        <small>${posDot(p.position)}${esc(p.position)} · ${esc(p.proTeam && p.proTeam !== 'FA' ? p.proTeam : 'FA')}</small></span>
      ${pctLine ? `<span class="ros-meta">${pctLine}</span>` : ''}
      <span class="ros-game" data-pro-team="${esc(p.proTeam ?? '')}"></span>
      ${call ? `<span class="ros-call ros-call--${esc(call.tone)}"><strong>${esc(call.label)}</strong> ${esc(call.text)}</span>` : ''}
    </span>
    ${p.locked && p.points !== null && p.points !== undefined
      ? `<span class="ros-proj"><span class="ros-proj__num">${num(p.points, 1)}</span><small>${num(p.projected, 1)} proj</small></span>`
      : `<span class="ros-proj"><span class="ros-proj__num">${num(p.projected, 1)}</span><small>proj</small></span>`}
  </li>`;
}

/** Starters in ESPN's slot order, then the bench, then IR. */
function renderRosterList(team, calls) {
  const bySlot = (a, b) => (SLOT_ORDER[a.slot] ?? 99) - (SLOT_ORDER[b.slot] ?? 99);
  const byPos = (a, b) =>
    Number(a.slot === 'IR') - Number(b.slot === 'IR') ||
    (POS_ORDER[a.position] ?? 99) - (POS_ORDER[b.position] ?? 99) ||
    (b.projected ?? 0) - (a.projected ?? 0);
  const starters = team.roster.filter((p) => p.started).sort(bySlot);
  const bench = team.roster.filter((p) => !p.started).sort(byPos);
  // Actual points once a game has started, the projection until then.
  const total = starters.reduce((sum, p) => sum + ((p.locked ? p.points : null) ?? p.projected ?? 0), 0);
  const list = (rows) => `<ul class="ros-list">${rows.map((p) => rosterRow(p, calls.get(p.playerId))).join('')}</ul>`;

  return `<section class="card ros" aria-label="Roster">
    <div class="ros-head"><h3>Starters</h3><span>${num(total, 1)} <small>proj</small></span></div>
    ${list(starters)}
    ${bench.length ? `<div class="ros-head"><h3>Bench</h3><span><small>proj</small></span></div>${list(bench)}` : ''}
    <p class="stat__note ros-note">As set in ESPN, with Week ${esc(state.teamDetail.adviceWeek)} projections.</p>
  </section>`;
}

/**
 * Fills each row's game line from ESPN's public scoreboard — kickoff, opponent,
 * live score or final — like ESPN's "Sun 1:00 PM @MIA". Skipped when the
 * scoreboard is on a different week from the advice, so a stale line never
 * claims the wrong game.
 */
let teamScoreboard = null;
async function fillRosterGames(container) {
  try {
    if (!teamScoreboard || Date.now() - teamScoreboard.at > 5 * 60_000) {
      teamScoreboard = { at: Date.now(), data: fetchScoreboard() };
    }
    const data = await teamScoreboard.data;
    if (data.week !== state.teamDetail?.adviceWeek) return;

    const byTeam = new Map();
    for (const g of data.games) {
      byTeam.set(g.home.abbrev, { g, me: g.home, them: g.away, home: true });
      byTeam.set(g.away.abbrev, { g, me: g.away, them: g.home, home: false });
    }
    const timeFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

    for (const el of container.querySelectorAll('.ros-game')) {
      const team = normalizeTeam(el.dataset.proTeam);
      if (!team || team === 'FA') continue;
      const m = byTeam.get(team);
      if (!m) {
        el.innerHTML = '<span class="ros-bye">BYE</span>';
        continue;
      }
      const opp = `${m.home ? '' : '@'}${esc(m.them.abbrev)}`;
      if (m.g.isLive) {
        el.innerHTML = `<span class="ros-live">LIVE</span> ${esc(m.me.score)}-${esc(m.them.score)} ${opp} · ${esc(m.g.statusDetail)}`;
      } else if (m.g.isFinal) {
        const res = m.me.score > m.them.score ? 'W' : m.me.score < m.them.score ? 'L' : 'T';
        el.textContent = `${res} ${m.me.score}-${m.them.score} Final ${m.home ? '' : '@'}${m.them.abbrev}`;
      } else {
        el.textContent = `${timeFmt.format(new Date(m.g.date))} ${m.home ? '' : '@'}${m.them.abbrev}`;
      }
    }
  } catch {
    // The game line is a nicety; the roster reads fine without it.
    teamScoreboard = null;
  }
}

function renderTeam(teamId) {
  const body = $('#team-body');
  const all = state.teamDetail?.teams ?? [];

  if (!all.length) {
    body.innerHTML = emptyState(
      '👤',
      'No teams yet',
      'Once managers claim their spots, each gets their own page here.'
    );
    return;
  }

  const id = teamId ?? getMyTeamId();
  const team = all.find((t) => t.teamId === id);

  if (!team) {
    body.innerHTML = `
      ${emptyState('👋', 'Pick your team', 'Choose which team is yours. It will be remembered on this device.')}
      <div class="grid" style="margin-top:1.5rem">
        ${all
          .map(
            (t) => `<a class="card" href="#team/${esc(t.teamId)}" style="text-decoration:none;color:inherit;display:block">
              <h3>${esc(t.teamName)}</h3>
              <p class="stat__note">${esc(t.managerName ?? 'Unclaimed')}</p>
            </a>`
          )
          .join('')}
      </div>`;
    return;
  }

  const isMine = getMyTeamId() === team.teamId;
  $('#h-team').textContent = team.teamName;

  const parts = [];

  // --- Header -----------------------------------------------------------
  // Compact: the page title above already names the team, so this row only
  // adds who runs it, where they stand, and the "this is my team" switch.
  parts.push(`
    <section class="team-head" aria-label="Team summary">
      ${avatar(team.logo ?? null, team.teamName, { variant: 'team', size: 48 })}
      <div class="team-head__text">
        <p class="team-head__manager">${esc(team.managerName ?? 'Unclaimed')}</p>
        <p class="team-head__rank">
          ${team.rank ? `${esc(ordinalText(team.rank))} of ${esc(state.hub.league.size)}` : 'Season has not started'}
          ${team.stats?.gamesPlayed ? ` · ${esc(team.stats.wins)}-${esc(team.stats.losses)}` : ''}
          ${team.rank ? (team.inPlayoffs ? ' · <span class="pill pill--good">In playoff spot</span>' : ' · <span class="pill pill--neutral">Outside playoffs</span>') : ''}
        </p>
      </div>
      <button type="button" class="theme-toggle" id="claim-team" aria-pressed="${isMine}">
        ${isMine ? '★ My team' : '☆ Set as my team'}
      </button>
    </section>`);

  // --- This week: the answer first, then the roster the way ESPN shows it --
  const startSit = startSitCalls(team);
  const playoffGame = currentBracketGame(team.teamId);
  if (playoffGame) {
    parts.push(`<h3 class="section-title">This week's playoff game</h3>
      <div class="matchup-hero">${bracketGame(playoffGame)}</div>`);
  }
  const thisWeek = renderThisWeek(team, { ...startSit, playoffGame });
  if (thisWeek) parts.push(thisWeek);
  if (team.roster.length) parts.push(renderRosterList(team, startSit.calls));

  // --- Season so far, in plain words ------------------------------------
  const s = team.stats;
  if (s && s.gamesPlayed > 0) {
    const luck = Number(s.luck);
    parts.push(`
      <h3 class="section-title">Season so far</h3>
      <ul class="stats">
        <li class="stat"><span class="stat__label">Record</span>
          <span class="stat__value">${esc(s.wins)}-${esc(s.losses)}</span>
          <span class="stat__note">${team.rank ? `${esc(ordinalText(team.rank))} of ${esc(state.hub.league.size)}` : ''}</span></li>
        <li class="stat"><span class="stat__label">Points per week</span>
          <span class="stat__value">${num(s.avgScore, 1)}</span>
          <span class="stat__note">${num(s.pointsFor, 0)} in total</span></li>
        <li class="stat"><span class="stat__label">Lineup choices</span>
          <span class="stat__value">${s.efficiency === null ? '—' : `${num(s.efficiency, 0)}%`}</span>
          <span class="stat__note">of the best possible points started · ${num(s.benchPoints, 0)} left on the bench</span></li>
        <li class="stat"><span class="stat__label">Luck</span>
          <span class="stat__value">${esc(signed(luck, 1))}</span>
          <span class="stat__note">${luck > 0.25 ? 'more wins than your scores deserved'
            : luck < -0.25 ? 'fewer wins than your scores deserved' : 'wins match your scores'}</span></li>
      </ul>`);
  }

  // --- Everything else, folded -------------------------------------------
  const waivers = team.waivers;
  if (waivers?.available && (waivers.targets.length || waivers.injuryGaps.length)) {
    const summary = [
      waivers.injuryGaps.length ? `${waivers.injuryGaps.length} injured starter${waivers.injuryGaps.length === 1 ? '' : 's'}` : null,
      waivers.targets.length ? `${waivers.targets.length} free agent${waivers.targets.length === 1 ? '' : 's'} projected to beat one of your starters` : null,
    ].filter(Boolean).join(' · ');
    parts.push(fold('Waiver wire', esc(summary), `
      ${waivers.injuryGaps.length
        ? `<p><span class="pill pill--bad">Injured starters</span>
           ${waivers.injuryGaps.map((g) => `${esc(g.name)} (${esc(g.position)}, ${esc(g.injuryStatus)})`).join(', ')}</p>`
        : ''}
      ${waivers.targets.length
        ? `<div class="table-scroll">
            <table>
              <caption>Available now, projected above your weakest starter at the same position</caption>
              <thead><tr>
                <th scope="col">Player</th><th scope="col">Pos</th>
                <th scope="col" class="num">Projected</th><th scope="col" class="num">Better by</th>
                <th scope="col" class="num">Rostered in</th>
              </tr></thead>
              <tbody>
                ${waivers.targets.map((t) => `<tr>
                  <th scope="row" class="row-team">${esc(t.name)}<small>${esc(t.proTeam)}</small></th>
                  <td>${esc(t.position)}</td>
                  <td class="num">${num(t.projected, 1)}</td>
                  <td class="num">${deltaPill(t.gain, 1)}</td>
                  <td class="num">${t.percentOwned === null ? '—' : `${num(t.percentOwned, 0)}% of leagues`}</td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>`
        : ''}`));
  }

  const coaching = team.coaching;
  if (coaching?.available && coaching.worstCalls.length) {
    const cost = coaching.gamesCostByBadLineups;
    parts.push(fold(
      'Lineup mistakes so far',
      `${esc(num(coaching.totalBenched, 0))} points left on the bench${cost > 0 ? ` · cost you ${esc(cost)} game${cost === 1 ? '' : 's'}` : ' · none of it changed a result'}`,
      `<div class="table-scroll">
        <table>
          <caption>The biggest start/sit calls that went wrong — actual points, not projections</caption>
          <thead><tr>
            <th scope="col" class="num">Week</th><th scope="col">Should have started</th>
            <th scope="col">Started instead</th><th scope="col" class="num">Points lost</th>
          </tr></thead>
          <tbody>
            ${coaching.worstCalls.map((c) => `<tr>
              <td class="num rank">${esc(c.week)}</td>
              <td>${esc(c.benched.name)} <small>(${esc(c.benched.position)}, ${num(c.benched.points, 1)})</small></td>
              <td>${esc(c.started.name)} <small>(${esc(c.started.position)}, ${num(c.started.points, 1)})</small></td>
              <td class="num">${num(c.cost, 1)}${c.changedResult ? ' <span class="pill pill--bad">Cost the game</span>' : ''}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>`
    ));
  }

  if (team.weekLog.length) {
    const maxScore = Math.max(...team.weekLog.map((w) => w.score), 1);
    const wins = team.weekLog.filter((w) => w.result === 'WIN').length;
    parts.push(fold(
      'Week by week',
      `${esc(team.weekLog.length)} game${team.weekLog.length === 1 ? '' : 's'} played · ${esc(wins)} won`,
      `<div class="table-scroll">
        <table>
          <caption>Every game this season</caption>
          <thead><tr>
            <th scope="col" class="num">Week</th><th scope="col">Result</th>
            <th scope="col" class="bar-cell">You scored</th>
            <th scope="col" class="num">They scored</th>
            <th scope="col" class="num">Your best possible</th>
          </tr></thead>
          <tbody>
            ${team.weekLog.map((w) => `<tr>
              <td class="num rank">${esc(w.week)}</td>
              <td><span class="pill ${w.result === 'WIN' ? 'pill--good' : w.result === 'LOSS' ? 'pill--bad' : 'pill--neutral'}">${esc(w.result === 'WIN' ? 'Won' : w.result === 'LOSS' ? 'Lost' : w.result)}</span></td>
              <td class="bar-cell">${bar(w.score, maxScore)}</td>
              <td class="num">${num(w.opponentScore, 1)}</td>
              <td class="num">${num(w.optimalScore, 1)}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <p class="stat__note">"Your best possible" is what you would have scored with the perfect lineup from the same roster.</p>`
    ));
  }

  if (team.headToHead?.length) {
    const rec = (r) => (r.games ? `${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ''}` : '—');
    const last = (m) => (m
      ? `${m.result === 'WIN' ? 'Won' : m.result === 'LOSS' ? 'Lost' : 'Tied'} ${num(m.pointsFor, 1)}–${num(m.pointsAgainst, 1)}` +
        ` (${m.season}, Wk ${m.week}${m.isPlayoff ? ', playoffs' : ''})`
      : '—');
    const r = team.rivalry;
    const rivalrySummary = r
      ? `Rivalry: ${esc(r.opponentTeamName ?? 'Unknown')}, ${esc(r.games)} meetings`
      : `Your record against each manager you've played`;
    parts.push(fold('Head to head', rivalrySummary, `
      <div class="table-scroll">
        <table>
          <caption>All-time, by manager — records follow people even if they rename their team</caption>
          <thead><tr>
            <th scope="col">Opponent</th>
            <th scope="col" class="num">Regular season</th>
            <th scope="col" class="num">Playoffs</th>
            <th scope="col">Last meeting</th>
          </tr></thead>
          <tbody>
            ${team.headToHead.map((h) => `<tr>
              <th scope="row" class="row-team">${esc(h.opponentTeamName ?? 'Unknown')}${h.opponentName ? `<small>${esc(h.opponentName)}</small>` : ''}</th>
              <td class="num">${esc(rec(h.regular))}</td>
              <td class="num">${esc(rec(h.playoffs))}</td>
              <td>${esc(last(h.lastMeeting))}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      ${r ? `<p class="stat__note">Your rivalry is the matchup you've played most (closest record breaks ties) — ${esc(r.games)} meetings with ${esc(r.opponentTeamName ?? 'them')}, averaging ${esc(signed(r.avgMargin, 1))} points a game for you.</p>` : ''}`));
  }

  if (team.lineupSim?.available) {
    const sim = team.lineupSim;
    parts.push(fold('How the picks work', 'Where the Start / Sit calls come from', glossary([
      ['The short version', `Each call is the site's pick for Week ${esc(sim.week ?? state.teamDetail.adviceWeek)}: your week is played out ${esc(sim.simulations)} times from ESPN projections, how up-and-down each player has been this season, injury status, and which players share an NFL team.`],
      ['Must start / Good start', 'Starts in nearly every version of the week the site played out.'],
      ['Close call', 'Could go either way — starting or benching him are both fine.'],
      ['Start over …', 'A move worth making in ESPN: the player in projects more than the one he replaces.'],
      ['Questionable', 'Counted as missing about 1 week in 7 (Doubtful: 3 in 4), so a healthy player of the same projection is the safer start.'],
      ['Locked', "His game has started, so ESPN won't let him move — the site uses his actual points."],
      ['Add / IR', 'A free agent, or a player stuck on IR with no open roster spot, who would start for you — with how much he raises your chance of winning.'],
      ['Win chance', `Your Week ${esc(sim.week ?? state.teamDetail.adviceWeek)} was played out ${esc(sim.simulations)} times${sim.opponent ? ' against your opponent' : ''}; this is how often you won with the recommended lineup.`],
    ])));
  }

  // Nothing above had anything to say yet.
  if (parts.length <= 1) {
    parts.push(
      emptyState(
        '📅',
        'Nothing to report yet',
        'Once the draft happens and Week 1 is played, this page fills with your roster, lineup advice, waiver targets and a breakdown of every start/sit call.'
      )
    );
  }

  body.innerHTML = parts.join('');
  if (team.roster.length) fillRosterGames(body);

  $('#claim-team')?.addEventListener('click', () => {
    const nowMine = getMyTeamId() === team.teamId;
    setMyTeamId(nowMine ? null : team.teamId);
    syncMyTeamNav();
    renderTeam(team.teamId);
  });
}

/** Shows the "My Team" nav shortcut once a team has been claimed. */
function syncMyTeamNav() {
  const item = document.querySelector('[data-nav="myteam"]');
  if (!item) return;
  const id = getMyTeamId();
  item.hidden = id === null;
  const link = item.querySelector('a');
  if (link && id !== null) link.href = `#team/${id}`;
}

// --- Player board ----------------------------------------------------------

const boardState = { position: 'ALL', sort: 'valueRank', dir: 'asc', search: '', freeAgentsOnly: false };

function sortBoard(players) {
  const { sort, dir } = boardState;
  const mult = dir === 'asc' ? 1 : -1;
  return [...players].sort((a, b) => {
    if (sort === 'name') return mult * a.name.localeCompare(b.name);
    if (sort === 'rosteredBy') {
      // Free agents sort last regardless of direction.
      if (!a.rosteredBy) return b.rosteredBy ? 1 : 0;
      if (!b.rosteredBy) return -1;
      return mult * a.rosteredBy.teamName.localeCompare(b.rosteredBy.teamName);
    }
    const av = a[sort];
    const bv = b[sort];
    // Missing values sort last regardless of direction.
    if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1;
    if (bv === null || bv === undefined) return -1;
    return mult * (av - bv);
  });
}

function renderBoard() {
  const body = $('#board-body');
  const board = state.bigBoard;

  if (!board?.available) {
    body.innerHTML = emptyState(
      '📖',
      'Board not available',
      'Run npm run fetch to pull the ranked player pool from ESPN, then npm run build.'
    );
    return;
  }

  const parts = [];

  // --- Controls ----------------------------------------------------------
  const positions = ['ALL', ...POSITIONS_ORDER];
  parts.push(`
    <div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:flex-end;margin-bottom:0.85rem">
      <div>
        <label for="board-search" class="stat__label">Search</label>
        <input type="search" id="board-search" value="${esc(boardState.search)}"
          placeholder="Player, NFL team or manager…"
          style="font:inherit;padding:0.45rem 0.7rem;border-radius:var(--radius-sm);
                 border:1px solid var(--border);background:var(--bg-sunken);color:var(--text);min-width:14rem">
      </div>
      <div role="group" aria-label="Filter by position" style="display:flex;flex-wrap:wrap;gap:0.25rem">
        ${positions
          .map(
            (pos) => `<button type="button" class="theme-toggle board-pos" data-pos="${esc(pos)}"
              aria-pressed="${boardState.position === pos}">${esc(pos)}</button>`
          )
          .join('')}
      </div>
      <button type="button" class="theme-toggle" id="board-free-agents"
        aria-pressed="${boardState.freeAgentsOnly}">
        ${boardState.freeAgentsOnly ? 'Showing free agents only' : 'Free agents only'}
      </button>
    </div>`);

  // --- The board ---------------------------------------------------------
  let rows = board.players;
  if (boardState.position !== 'ALL') rows = rows.filter((p) => p.position === boardState.position);
  if (boardState.search) {
    const q = boardState.search.toLowerCase();
    rows = rows.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.proTeam.toLowerCase().includes(q) ||
        (p.rosteredBy?.teamName ?? '').toLowerCase().includes(q) ||
        (p.rosteredBy?.managerName ?? '').toLowerCase().includes(q)
    );
  }
  if (boardState.freeAgentsOnly) rows = rows.filter((p) => !p.rosteredBy);
  rows = sortBoard(rows);

  const maxVorp = Math.max(...board.players.map((p) => p.vorp ?? 0), 1);

  const sortable = (key, label, hint, cls = 'num') => {
    const active = boardState.sort === key;
    const arrow = active ? (boardState.dir === 'asc' ? ' ▲' : ' ▼') : '';
    return `<th scope="col" class="${cls}" aria-sort="${active ? (boardState.dir === 'asc' ? 'ascending' : 'descending') : 'none'}">
      <button type="button" class="board-sort sort-btn" data-key="${esc(key)}"
        ${hint ? `title="${esc(hint)}"` : ''}>${esc(label)}${arrow}</button></th>`;
  };

  parts.push(`
    <div class="table-scroll">
      <table>
        <caption>
          ${esc(rows.length)} of ${esc(board.players.length)} players ·
          ranked by value over replacement · rosters as of the last data refresh
        </caption>
        <thead>
          <tr>
            ${sortable('valueRank', '#', 'Rank by value over replacement')}
            ${sortable('name', 'Player', null, '')}
            <th scope="col">Pos</th>
            <th scope="col" class="num">Tier</th>
            ${sortable('projected', 'Proj', 'ESPN season projection')}
            ${sortable('lastSeason', 'Last yr', 'Fantasy points last season')}
            ${sortable('vorp', 'VORP', 'Points above the worst starter at this position')}
            ${sortable('rosteredBy', 'Rostered by', null, '')}
          </tr>
        </thead>
        <tbody>
          ${rows
            .map(
              (p) => `<tr>
                <td class="num rank">${p.valueRank === null ? '—' : esc(p.valueRank)}</td>
                <th scope="row" class="row-team">
                  ${playerCell(
                    p,
                    `${p.proTeam}${
                      p.injuryStatus && !['ACTIVE', 'NORMAL'].includes(p.injuryStatus)
                        ? ` · ${p.injuryStatus}`
                        : ''
                    }`
                  )}
                </th>
                <td>${posChip(p.position, `${p.position}${p.positionRank === null ? '' : p.positionRank}`)}</td>
                <td class="num">${p.tier === null ? '—' : esc(p.tier)}</td>
                <td class="num">${p.projected === null ? '—' : num(p.projected, 0)}</td>
                <td class="num">${p.lastSeason === null ? '—' : num(p.lastSeason, 0)}</td>
                <td class="bar-cell">${p.vorp === null ? '—' : bar(p.vorp, maxVorp, { digits: 0 })}</td>
                <td>${
                  p.rosteredBy
                    ? `<a href="#team/${esc(p.rosteredBy.teamId)}">${esc(p.rosteredBy.teamName)}</a>`
                    : '<span class="pill pill--good">Free agent</span>'
                }</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`);

  if (!rows.length) {
    parts.push(emptyState('🔍', 'No players match', 'Try clearing the search or position filter.'));
  }

  body.innerHTML = parts.join('');

  // --- Wiring ------------------------------------------------------------
  for (const btn of body.querySelectorAll('.board-pos')) {
    btn.addEventListener('click', () => {
      boardState.position = btn.dataset.pos;
      renderBoard();
    });
  }
  for (const btn of body.querySelectorAll('.board-sort')) {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      if (boardState.sort === key) {
        boardState.dir = boardState.dir === 'asc' ? 'desc' : 'asc';
      } else {
        boardState.sort = key;
        // Rank and text columns read best ascending; magnitudes descending.
        const ascending = ['valueRank', 'name', 'rosteredBy'];
        boardState.dir = ascending.includes(key) ? 'asc' : 'desc';
      }
      renderBoard();
    });
  }
  $('#board-free-agents')?.addEventListener('click', () => {
    boardState.freeAgentsOnly = !boardState.freeAgentsOnly;
    renderBoard();
  });

  const search = $('#board-search');
  if (search) {
    search.addEventListener('input', () => {
      boardState.search = search.value;
      renderBoard();
      // Re-rendering blows away focus; put it back where the user was typing.
      const next = $('#board-search');
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    });
  }
}

// --- Mock draft ------------------------------------------------------------

let mock = null;
let mockFilter = 'ALL';

function renderMock() {
  const body = $('#mock-body');
  const pool = state.draftPool;

  if (!pool?.players?.length) {
    body.innerHTML = emptyState(
      '🎲',
      'Draft board not available',
      'Run npm run fetch to pull the ranked player pool from ESPN.'
    );
    return;
  }

  // --- Setup ------------------------------------------------------------
  if (!mock) {
    body.innerHTML = `
      <div class="card">
        <h3>Pick your draft slot</h3>
        <p class="stat__note">
          ${esc(pool.teams)} teams · ${esc(pool.rounds)} rounds · snake ·
          ${esc(pool.players.length)} players ranked for ${esc(pool.rankType)}
        </p>
        <div class="draft-picks" style="margin-top:0.9rem">
          ${Array.from({ length: pool.teams }, (_, i) => i + 1)
            .map(
              (slot) => `<button type="button" class="theme-toggle mock-slot" data-slot="${slot}"
                style="width:100%">Slot ${slot}</button>`
            )
            .join('')}
        </div>
        <p style="margin-top:0.9rem">
          <button type="button" class="theme-toggle" id="mock-random">Random slot</button>
        </p>
      </div>

      <div class="card" style="margin-top:1.25rem">
        <h3>Why superflex changes everything</h3>
        <p class="stat__note">
          Your league starts an OP slot, so a second quarterback can be started every week.
          ESPN ranks the board accordingly — these are the same players, ranked two ways:
        </p>
        <div class="table-scroll" style="margin-top:0.6rem">
          <table>
            <caption>Superflex rank vs standard PPR rank</caption>
            <thead><tr>
              <th scope="col">Player</th><th scope="col">Pos</th>
              <th scope="col" class="num">Superflex</th><th scope="col" class="num">PPR</th>
              <th scope="col" class="num">Moves</th>
            </tr></thead>
            <tbody>
              ${pool.players
                .filter((p) => p.pprRank !== null)
                .slice(0, 10)
                .map(
                  (p) => `<tr>
                    <th scope="row" class="row-team">${esc(p.name)}<small>${esc(p.proTeam)}</small></th>
                    <td>${posChip(p.position)}</td>
                    <td class="num">${esc(p.rank)}</td>
                    <td class="num">${esc(p.pprRank)}</td>
                    <td class="num">${deltaPill(p.pprRank - p.rank, 0)}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>`;

    for (const btn of body.querySelectorAll('.mock-slot')) {
      btn.addEventListener('click', () => startMock(Number(btn.dataset.slot)));
    }
    $('#mock-random')?.addEventListener('click', () =>
      startMock(1 + Math.floor(Math.random() * pool.teams))
    );
    return;
  }

  // --- Results ----------------------------------------------------------
  if (mock.isComplete) {
    const grades = gradeDraft(mock, pool.startingSlots);
    const you = grades.find((g) => g.isUser);

    body.innerHTML = `
      <section class="hero">
        <p class="hero__eyebrow">Draft complete</p>
        <h2>You finished ${esc(you.rank)} of ${esc(grades.length)} — grade ${esc(you.grade)}</h2>
        <p class="hero__sub">
          Your starting lineup projects <strong>${num(you.startingPoints, 1)}</strong> points,
          with ${num(you.benchPoints, 1)} on the bench.
          ${you.incompleteLineup ? '<span class="pill pill--bad">Cannot field a legal lineup</span>' : ''}
        </p>
        <p style="margin:0.9rem 0 0">
          <button type="button" class="theme-toggle" id="mock-restart">Draft again</button>
        </p>
      </section>

      <div class="table-scroll" style="margin-bottom:1.5rem">
        <table>
          <caption>Every roster, scored on the lineup it can actually start</caption>
          <thead><tr>
            <th scope="col" class="num">#</th><th scope="col">Manager</th>
            <th scope="col">Grade</th><th scope="col" class="bar-cell">Starting projection</th>
            <th scope="col" class="num">Bench</th><th scope="col">Roster</th>
          </tr></thead>
          <tbody>
            ${grades
              .map(
                (g) => `<tr>
                  <td class="num rank">${esc(g.rank)}</td>
                  <th scope="row" class="row-team">${esc(g.name)}${g.isUser ? ' <span class="pill pill--accent">You</span>' : ''}</th>
                  <td><span class="pill pill--neutral">${esc(g.grade)}</span></td>
                  <td class="bar-cell">${bar(g.startingPoints, grades[0].startingPoints, { digits: 0 })}</td>
                  <td class="num">${num(g.benchPoints, 0)}</td>
                  <td><small>${POSITIONS_ORDER.filter((p) => g.byPosition[p])
                    .map((p) => `${g.byPosition[p]}${p}`)
                    .join(' · ')}</small></td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>

      <div class="table-scroll">
        <table>
          <caption>Your picks</caption>
          <thead><tr>
            <th scope="col" class="num">Rd</th><th scope="col" class="num">Pick</th>
            <th scope="col">Player</th><th scope="col">Pos</th>
            <th scope="col" class="num">Board rank</th><th scope="col" class="num">Value</th>
          </tr></thead>
          <tbody>
            ${mock.picks
              .filter((p) => p.isUser)
              .map(
                (p) => `<tr>
                  <td class="num rank">${esc(p.round)}</td>
                  <td class="num rank">${esc(p.overall)}</td>
                  <th scope="row" class="row-team">${esc(p.player.name)}<small>${esc(p.player.proTeam)}</small></th>
                  <td>${esc(p.player.position)}</td>
                  <td class="num">${esc(p.player.rank)}</td>
                  <td class="num">${deltaPill(p.overall - p.player.rank, 0)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`;

    $('#mock-restart')?.addEventListener('click', () => {
      mock = null;
      renderMock();
    });
    return;
  }

  // --- Draft in progress -------------------------------------------------
  const you = mock.teams.find((t) => t.isUser);
  const onClock = mock.onTheClock;
  const recent = [...mock.picks].slice(-6).reverse();

  const filtered =
    mockFilter === 'ALL'
      ? mock.available
      : mock.available.filter((p) => p.position === mockFilter);

  body.innerHTML = `
    <section class="hero" style="margin-bottom:1.25rem">
      <p class="hero__eyebrow">Round ${esc(mock.current.round)} · Pick ${esc(mock.pickIndex + 1)} of ${esc(mock.order.length)}</p>
      <h2>${onClock.isUser ? 'You are on the clock' : `${esc(onClock.name)} is picking…`}</h2>
      <p class="hero__sub">You are drafting from slot ${esc(you.slot)} · ${esc(you.roster.length)} players so far</p>
    </section>

    <div class="grid" style="grid-template-columns:minmax(0,2fr) minmax(0,1fr)">
      <div>
        <div style="display:flex;flex-wrap:wrap;gap:0.3rem;margin-bottom:0.75rem">
          ${['ALL', ...POSITIONS_ORDER]
            .map(
              (pos) => `<button type="button" class="theme-toggle mock-filter"
                data-pos="${esc(pos)}" aria-pressed="${mockFilter === pos}">${esc(pos)}</button>`
            )
            .join('')}
        </div>
        <div class="table-scroll" style="max-height:26rem;overflow-y:auto">
          <table>
            <caption>Best available — ${esc(filtered.length)} players</caption>
            <thead><tr>
              <th scope="col" class="num">#</th><th scope="col">Player</th>
              <th scope="col">Pos</th><th scope="col" class="num">Proj</th>
              <th scope="col" class="num">ADP</th><th scope="col"></th>
            </tr></thead>
            <tbody>
              ${filtered
                .slice(0, 60)
                .map(
                  (p) => `<tr>
                    <td class="num rank">${esc(p.rank)}</td>
                    <th scope="row" class="row-team">${playerCell(p, p.proTeam)}</th>
                    <td>${posChip(p.position)}</td>
                    <td class="num">${p.projected === null ? '—' : num(p.projected, 0)}</td>
                    <td class="num">${p.adp === null ? '—' : num(p.adp, 1)}</td>
                    <td>${
                      onClock.isUser
                        ? `<button type="button" class="theme-toggle mock-pick" data-id="${esc(p.playerId)}">Draft</button>`
                        : ''
                    }</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <div class="card" style="margin-bottom:1rem">
          <h3>Your roster</h3>
          ${(() => {
            const needs = rosterNeeds(you.roster, state.draftPool.startingSlots);
            const picksLeft = Math.ceil((mock.order.length - mock.pickIndex) / mock.teamCount);
            if (!needs.length) {
              return '<p><span class="pill pill--good">Legal lineup</span> Every starting slot is covered.</p>';
            }
            const urgent = needs.length >= picksLeft;
            return `<p><span class="pill ${urgent ? 'pill--bad' : 'pill--warn'}">
              Still need ${esc(needs.join(', '))}</span>
              ${urgent ? ` — only ${esc(picksLeft)} pick${picksLeft === 1 ? '' : 's'} left` : ''}</p>`;
          })()}
          ${
            you.roster.length
              ? `<ul style="margin:0;padding-left:1.1rem">
                  ${you.roster
                    .map((p) => `<li>${posChip(p.position)} ${esc(p.name)} <small>${esc(p.proTeam)}</small></li>`)
                    .join('')}
                </ul>`
              : '<p class="stat__note">Nothing yet.</p>'
          }
        </div>
        <div class="card">
          <h3>Recent picks</h3>
          ${
            recent.length
              ? `<ul style="margin:0;padding-left:1.1rem">
                  ${recent
                    .map(
                      (p) => `<li>${esc(p.overall)}. ${esc(p.teamName)} — ${esc(p.player.name)}
                        <small>(${esc(p.player.position)})</small></li>`
                    )
                    .join('')}
                </ul>`
              : '<p class="stat__note">Draft has not started.</p>'
          }
        </div>
      </div>
    </div>`;

  for (const btn of body.querySelectorAll('.mock-filter')) {
    btn.addEventListener('click', () => {
      mockFilter = btn.dataset.pos;
      renderMock();
    });
  }
  for (const btn of body.querySelectorAll('.mock-pick')) {
    btn.addEventListener('click', () => {
      const player = mock.available.find((p) => p.playerId === Number(btn.dataset.id));
      makePick(mock, player);
      advanceToUser(mock);
      $('#route-status').textContent = `Drafted ${player.name}. ${
        mock.isComplete ? 'Draft complete.' : `Round ${mock.current.round}, your pick.`
      }`;
      renderMock();
    });
  }
}

const POSITIONS_ORDER = ['QB', 'RB', 'WR', 'TE', 'D/ST', 'K'];

function startMock(slot) {
  mock = createMockDraft(state.draftPool, { userSlot: slot });
  advanceToUser(mock);
  renderMock();
}

function renderDraft() {
  const draft = state.draft;
  const league = state.hub.league;

  if (!draft || !draft.held) {
    const when = league.draftDate
      ? `${fmtDate(league.draftDate)} at ${fmtTime(league.draftDate)}`
      : 'a date not yet set in ESPN';
    $('#draft-body').innerHTML = `
      ${emptyState(
        '📋',
        'The board is set, the picks are not',
        `${draft?.totalSlots ?? 0} slots across ${draft?.rounds ?? 0} rounds, ${when}. ` +
          'The full board, per-manager grades, steals and reaches all appear here the moment picks are made.'
      )}
      <div class="card" style="margin-top:1.5rem">
        <h3>Draft settings</h3>
        <ul class="stats" style="margin:0.5rem 0 0">
          <li class="stat"><span class="stat__label">Format</span>
            <span class="stat__value">${esc(league.draftType ?? '—')}</span></li>
          <li class="stat"><span class="stat__label">Rounds</span>
            <span class="stat__value">${esc(draft?.rounds ?? '—')}</span></li>
          <li class="stat"><span class="stat__label">Per pick</span>
            <span class="stat__value">${esc(league.timePerPick ?? '—')}s</span></li>
          <li class="stat"><span class="stat__label">Total picks</span>
            <span class="stat__value">${esc(draft?.totalSlots ?? '—')}</span></li>
        </ul>
      </div>`;
    return;
  }

  const parts = [];

  if (draft.hasResults) {
    parts.push(`
      <div class="table-scroll" style="margin-bottom:1.5rem">
        <table>
          <caption>Draft grades — value gained or lost against where each pick was spent</caption>
          <thead>
            <tr>
              <th scope="col" class="num">#</th><th scope="col">Manager</th>
              <th scope="col">Grade</th><th scope="col" class="num">Value</th>
              <th scope="col" class="num">Points</th>
              <th scope="col">Best pick</th><th scope="col">Worst pick</th>
            </tr>
          </thead>
          <tbody>
            ${draft.teamGrades
              .map(
                (t) => `<tr>
                  <td class="num rank">${esc(t.rank)}</td>
                  <th scope="row" class="row-team">${esc(t.teamName)}<small>${esc(t.managerName ?? '')}</small></th>
                  <td><span class="pill pill--accent">${esc(t.grade)}</span></td>
                  <td class="num">${deltaPill(t.totalValue, 0)}</td>
                  <td class="num">${num(t.totalPoints, 0)}</td>
                  <td>${t.bestPick ? `${esc(t.bestPick.playerName)} <small>(R${esc(t.bestPick.round)})</small>` : '—'}</td>
                  <td>${t.worstPick ? `${esc(t.worstPick.playerName)} <small>(R${esc(t.worstPick.round)})</small>` : '—'}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`);

    const list = (title, picks) => `
      <div class="card">
        <h3>${esc(title)}</h3>
        <ol style="margin:0;padding-left:1.2rem">
          ${picks
            .slice(0, 5)
            .map(
              (p) => `<li>${esc(p.playerName)}
                <small>${esc(p.position)} · pick ${esc(p.overall)} · ${esc(p.teamName)}</small>
                ${deltaPill(p.valueDelta, 0)}</li>`
            )
            .join('')}
        </ol>
      </div>`;
    parts.push(`<div class="grid" style="margin-bottom:1.5rem">
      ${list('Biggest steals', draft.steals)}
      ${list('Biggest reaches', draft.reaches)}
    </div>`);
  }

  parts.push('<h3>Full draft board</h3>');
  for (const round of draft.board) {
    parts.push(`
      <div class="draft-round">
        <h3>Round ${esc(round.round)}</h3>
        <ol class="draft-picks">
          ${round.picks
            .map(
              (p) => `<li class="pick pos--${posKey(p.position)}">
                <span class="pick__num">${esc(p.overall)}.</span>
                ${avatar(
                  playerImage({ playerId: p.playerId, position: p.position, proTeam: p.proTeam }),
                  p.playerName,
                  { variant: 'player', size: 44 }
                )}
                <span class="pick__player">${
                  hasCard(p.playerId)
                    ? `<button type="button" class="pcard-trigger"
                         data-player-id="${esc(p.playerId)}"
                         data-player-name="${esc(p.playerName)}"
                         data-player-pos="${esc(p.position)}"
                         data-player-team="${esc(p.proTeam)}"
                         aria-describedby="player-card" aria-expanded="false">${esc(p.playerName)}</button>`
                    : esc(p.playerName)
                }</span>
                <span class="pick__meta">${posChip(p.position)} ${esc(p.proTeam)}</span><br>
                <span class="pick__meta">${esc(p.teamName)}</span>
                ${draft.hasResults ? `<br>${deltaPill(p.valueDelta, 0)}` : ''}
              </li>`
            )
            .join('')}
        </ol>
      </div>`);
  }

  $('#draft-body').innerHTML = parts.join('');
}

/** Who is ahead on a trade, stated in words so colour is never the only cue. */
function tradeVerdict(t) {
  if (t.tooEarly) return '<span class="pill pill--neutral">Too early</span>';
  if (t.leaderTeamId === null || t.leaderTeamId === undefined) {
    return '<span class="pill pill--neutral">Even so far</span>';
  }
  const leader = t.sides.find((s) => s.teamId === t.leaderTeamId);
  const margin = t.netStarted === null ? null : Math.abs(t.netStarted);
  return `<span class="pill pill--good">${esc(leader?.teamName ?? 'Leader')} ahead${
    margin === null ? '' : ` by ${esc(num(margin, 1))}`}</span>`;
}

function renderTradeCard(t) {
  const when = [
    t.date ? new Date(t.date).toLocaleDateString() : null,
    t.effectiveWeek ? `from Week ${t.effectiveWeek}` : null,
  ].filter(Boolean).join(' · ');

  const sides = t.sides.map((s) => {
    const isLeader = !t.tooEarly && s.teamId === t.leaderTeamId;
    const players = (s.players ?? s.received.map((p) => ({ name: p.name, position: p.position })))
      .map((p) => `<li>${esc(p.name)} <small>(${esc(p.position)})</small>${
        t.tooEarly || p.pointsStarted === undefined ? ''
          : ` <small class="trade__pts">${esc(num(p.pointsStarted, 1))} started · ${esc(num(p.pointsTotal, 1))} total</small>`
      }</li>`).join('');
    return `
      <div class="trade__side${isLeader ? ' is-leader' : ''}">
        <p class="trade__team"><strong>${esc(s.teamName)}</strong> received${isLeader ? ' <span class="visually-hidden">(leading)</span>' : ''}</p>
        <ul class="trade__players">${players || '<li><em>nothing recorded</em></li>'}</ul>
        ${t.tooEarly ? '' : `
        <p class="trade__score">
          <span class="trade__started">${esc(num(s.pointsStarted, 1))}</span>
          <small>started pts · ${esc(num(s.pointsTotal, 1))} total over ${esc(s.weeksSince)} wk${s.weeksSince === 1 ? '' : 's'}</small>
        </p>`}
      </div>`;
  }).join('');

  return `<div class="card trade">
    <h3>${when ? esc(when) : 'Trade'}</h3>
    <p>${tradeVerdict(t)}</p>
    ${sides}
    ${t.tooEarly ? '<p class="trade__note">No box score since this trade yet — check back after the next week is played.</p>' : ''}
  </div>`;
}

/** How the moves table is laid out; kept across re-renders. */
const txState = { view: 'week', dir: 'desc' };

function renderTrades() {
  const trades = state.season?.trades ?? [];
  const transactions = state.season?.transactions ?? [];
  const parts = [];

  if (!trades.length) {
    parts.push(
      emptyState(
        '🤝',
        'No trades yet',
        'Every completed trade shows up here with both sides laid out, once the season is underway.'
      )
    );
  } else {
    parts.push(`
      <p class="view__intro">
        Each side's number is what the players it received have scored <em>for it</em>
        since the trade. The big figure counts only weeks they were in the starting
        lineup — the points that decided matchups. The smaller one includes the bench.
      </p>
      <div class="grid">${[...trades]
        .sort((a, b) => (txState.dir === 'asc' ? 1 : -1) * ((a.date ?? 0) - (b.date ?? 0)))
        .map(renderTradeCard).join('')}</div>`);
  }

  if (transactions.length) {
    // Two ways to read the moves: grouped by the week ESPN filed each one
    // under (the week it counted for), or one list in date order. Either way
    // the viewer picks newest or oldest first.
    const { view, dir } = txState;
    const sign = dir === 'asc' ? 1 : -1;
    const txDate = (tx) => tx.date ?? tx.proposedDate ?? 0;
    const sorted = [...transactions].sort((a, b) => sign * (txDate(a) - txDate(b)));
    const TX_TYPE = { WAIVER: 'Waiver', FREEAGENT: 'Free agent' };
    const ITEM_TYPE = { ADD: 'Added', DROP: 'Dropped' };
    const fmtTxDate = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : '—');
    const row = (tx, showWeek) => `<tr>
                  ${showWeek ? `<td class="num">${esc(tx.scoringPeriodId ?? '—')}</td>` : ''}
                  <td>${esc(fmtTxDate(txDate(tx)))}</td>
                  <th scope="row" class="row-team">${esc(tx.teamName)}</th>
                  <td>${esc(TX_TYPE[tx.type] ?? tx.type)}</td>
                  <td>${tx.items.map((i) => `${esc(ITEM_TYPE[i.type] ?? i.type)} ${esc(i.playerName)}${i.position ? ` <small>(${esc(i.position)})</small>` : ''}`).join('<br>')}</td>
                  <td class="num">${tx.bidAmount ? `$${esc(tx.bidAmount)}` : '—'}</td>
                </tr>`;
    const table = (caption, rows, showWeek) => `
      <div class="table-scroll">
        <table>
          <caption>${caption}</caption>
          <thead><tr>
            ${showWeek ? '<th scope="col" class="num">Week</th>' : ''}
            <th scope="col">Date</th><th scope="col">Team</th>
            <th scope="col">Type</th><th scope="col">Players</th><th scope="col" class="num">Bid</th>
          </tr></thead>
          <tbody>${rows.map((tx) => row(tx, showWeek)).join('')}</tbody>
        </table>
      </div>`;

    let tables;
    if (view === 'date') {
      tables = table(`${sorted.length} move(s), ${dir === 'asc' ? 'oldest' : 'newest'} first`, sorted, true);
    } else {
      const byWeek = new Map();
      for (const tx of sorted) {
        const week = tx.scoringPeriodId ?? 0;
        if (!byWeek.has(week)) byWeek.set(week, []);
        byWeek.get(week).push(tx);
      }
      tables = [...byWeek.keys()]
        .sort((a, b) => sign * (a - b))
        .map((week) => {
          const rows = byWeek.get(week);
          return table(`${week ? `Week ${esc(week)}` : 'Week unknown'} · ${rows.length} move(s)`, rows, false);
        })
        .join('');
    }

    const toggle = (cls, key, value, label) =>
      `<button type="button" class="theme-toggle ${cls}" data-${key}="${value}" aria-pressed="${txState[key] === value}">${label}</button>`;

    parts.push(`
      <h3 style="margin-top:2rem">Waiver &amp; free agent moves</h3>
      <p class="view__intro">${transactions.length} move(s) this season. Week is the week each move counted for.</p>
      <div style="display:flex;flex-wrap:wrap;gap:0.75rem;margin-bottom:1rem">
        <div role="group" aria-label="Group moves" style="display:flex;gap:0.25rem">
          ${toggle('tx-view', 'view', 'week', 'By week')}
          ${toggle('tx-view', 'view', 'date', 'By date')}
        </div>
        <div role="group" aria-label="Sort by date" style="display:flex;gap:0.25rem">
          ${toggle('tx-dir', 'dir', 'desc', 'Newest first')}
          ${toggle('tx-dir', 'dir', 'asc', 'Oldest first')}
        </div>
      </div>
      ${tables}`);
  }

  const body = $('#trades-body');
  body.innerHTML = parts.join('');
  for (const btn of body.querySelectorAll('.tx-view, .tx-dir')) {
    btn.addEventListener('click', () => {
      if (btn.dataset.view) txState.view = btn.dataset.view;
      if (btn.dataset.dir) txState.dir = btn.dataset.dir;
      renderTrades();
    });
  }
}

/** Shown before any results exist, so the league can agree rules early. */
const PRIZE_CATALOGUE = [
  ['Highest Single Week', 'Most points scored by anyone in one week'],
  ['Lowest Single Week', 'Fewest points scored by anyone in one week'],
  ['Tough Luck Award', 'Highest score that still lost'],
  ['Stole One', 'Lowest score that still won'],
  ['Biggest Blowout', 'Largest margin of victory'],
  ['Photo Finish', 'Narrowest margin of victory'],
  ['Bench Warmer', 'Most points left on the bench in one week'],
  ['Player of the Year', 'Best single game by a started player'],
  ['Why Did You Start Him', 'Worst single game by a started player'],
  ['Best Manager', 'Highest lineup efficiency across the season'],
  ['Room For Improvement', 'Lowest lineup efficiency'],
  ['Horseshoe Award', 'Won the most games above what the scores deserved'],
  ['Snakebit', 'Won the fewest games relative to how well they scored'],
  ['Old Reliable', 'Smallest week-to-week swing'],
  ['Boom or Bust', 'Largest week-to-week swing'],
  ['True Champion', 'Best record if everyone played everyone every week'],
  ['Season-Long Bench Warmer', 'Most total points benched all season'],
  ['Lineup Savant', 'Most weeks with a perfect lineup'],
];

function renderPrizes() {
  const prizes = state.season?.prizes ?? [];
  const weeklyHigh = state.hub.weeklyHigh ?? [];

  if (!prizes.length) {
    $('#prizes-body').innerHTML = `
      ${emptyState(
        '🏆',
        `${PRIZE_CATALOGUE.length} prizes waiting to be won`,
        'These are computed automatically from the box scores once games are played. Worth agreeing which ones pay out before the draft.'
      )}
      <div class="grid" style="margin-top:1.5rem">
        ${PRIZE_CATALOGUE.map(
          ([label, desc]) => `<div class="prize prize--pending">
            <p class="prize__label">${esc(label)}</p>
            <p class="prize__desc">${esc(desc)}</p>
            <p class="prize__detail"><em>Awaiting results</em></p>
          </div>`
        ).join('')}
      </div>`;
    return;
  }

  const cards = prizes
    .map(
      (p) => `<div class="prize">
        <p class="prize__label">${esc(p.label)}</p>
        <p class="prize__desc">${esc(p.description)}</p>
        <p class="prize__winner">${teamCell(p.winner)}</p>
        <p class="prize__detail">${esc(p.winner.detail ?? '')}</p>
      </div>`
    )
    .join('');

  const weekly = weeklyHigh.length
    ? `<h3 style="margin-top:2rem">Weekly high scores</h3>
       <div class="table-scroll">
         <table>
           <caption>Top scorer each week — often its own small pot</caption>
           <thead><tr><th scope="col" class="num">Week</th><th scope="col">Team</th><th scope="col" class="num">Points</th></tr></thead>
           <tbody>${weeklyHigh
             .map(
               (w) => `<tr><td class="num rank">${esc(w.week)}</td>
                 <th scope="row" class="row-team">${teamCell(w)}</th>
                 <td class="num">${num(w.score, 2)}</td></tr>`
             )
             .join('')}</tbody>
         </table>
       </div>`
    : '';

  $('#prizes-body').innerHTML = `<div class="grid">${cards}</div>${weekly}`;
}

function renderMoney() {
  const m = state.money;
  if (!m) return; // View is not registered at all without data.

  const parts = [];

  if (m.warnings.length) {
    parts.push(`<div class="error" role="alert" style="margin-bottom:1.5rem">
      <strong>Check the ledger config</strong>
      <ul style="margin:0.5rem 0 0;padding-left:1.2rem">
        ${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}
      </ul>
    </div>`);
  }

  parts.push(`
    <ul class="stats">
      <li class="stat"><span class="stat__label">Buy-in</span>
        <span class="stat__value">${esc(money(m.buyIn, m.currency))}</span>
        <span class="stat__note">per team</span></li>
      <li class="stat"><span class="stat__label">Total pot</span>
        <span class="stat__value">${esc(money(m.expectedPot, m.currency))}</span>
        <span class="stat__note">${esc(m.expectedTeams)} teams</span></li>
      <li class="stat"><span class="stat__label">Collected</span>
        <span class="stat__value">${esc(money(m.collected, m.currency))}</span>
        <span class="stat__note">${num(m.collectionPct, 0)}% in</span></li>
      <li class="stat"><span class="stat__label">Outstanding</span>
        <span class="stat__value">${esc(money(m.outstanding, m.currency))}</span>
        <span class="stat__note">${esc(m.unpaid.length)} still to pay</span></li>
    </ul>
    <div class="progress"><div class="progress__fill" style="width:${Math.min(100, m.collectionPct)}%"></div></div>
    <p class="stat__note" style="margin-bottom:1.5rem">
      ${esc(money(m.collected, m.currency))} of ${esc(money(m.expectedPot, m.currency))} collected.
    </p>`);

  parts.push(`
    <div class="table-scroll" style="margin-bottom:1.5rem">
      <table>
        <caption>
          Payout structure. "Currently" shows who occupies each paying place right now.
        </caption>
        <thead><tr><th scope="col">Place</th><th scope="col" class="num">Share</th>
          <th scope="col" class="num">Amount</th><th scope="col">Currently</th></tr></thead>
        <tbody>
          ${m.payouts
            .map(
              (p) => `<tr>
                <th scope="row">${esc(p.label)}${
                  p.isRemainder ? ' <span class="pill pill--neutral">Remainder</span>' : ''
                }</th>
                <td class="num">${esc(p.pct)}%</td>
                <td class="num">${esc(money(p.amount, m.currency))}</td>
                <td>${p.teamName ? esc(p.teamName) : '<span class="stat__note">—</span>'}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`);

  if (m.members.length) {
    parts.push(`
      <div class="table-scroll">
        <table>
          <caption>Who has paid</caption>
          <thead><tr><th scope="col">Manager</th><th scope="col">Team</th>
            <th scope="col" class="num">Paid</th><th scope="col" class="num">Balance</th>
            <th scope="col">Status</th></tr></thead>
          <tbody>
            ${m.members
              .map(
                (mem) => `<tr>
                  <th scope="row">${esc(mem.managerName ?? '—')}</th>
                  <td>${
                    mem.awaitingTeam
                      ? '<span class="pill pill--warn">No ESPN team yet</span>'
                      : esc(mem.teamName)
                  }</td>
                  <td class="num">${esc(money(mem.amountPaid, m.currency))}</td>
                  <td class="num">${esc(money(mem.balance, m.currency))}</td>
                  <td>${
                    mem.paid
                      ? '<span class="pill pill--good">Paid</span>'
                      : mem.partial
                        ? '<span class="pill pill--warn">Partial</span>'
                        : '<span class="pill pill--bad">Unpaid</span>'
                  }</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`);
  }

  if (m.challengePayouts?.length) {
    parts.push(`
      <div class="table-scroll" style="margin-top:1.5rem">
        <table>
          <caption>
            Weekly challenge payouts — ${esc(money(m.challengeUnpaid ?? 0, m.currency))} still to pay.
            Mark one paid with a <code>payoutsPaid</code> entry naming its challengeId in config/money.json.
          </caption>
          <thead><tr><th scope="col" class="num">Week</th><th scope="col">Challenge</th>
            <th scope="col">Winner</th><th scope="col" class="num">Amount</th><th scope="col">Status</th></tr></thead>
          <tbody>
            ${m.challengePayouts
              .flatMap((c) => c.winners.map((w) => `<tr>
                <td class="num">${esc(c.week)}</td>
                <td>${esc(c.label)} <small class="stat__note">${esc(c.challengeId)}</small></td>
                <th scope="row">${esc(w.teamName)}</th>
                <td class="num">${esc(money(w.amount, m.currency))}</td>
                <td>${w.paid
                  ? `<span class="pill pill--good">Paid</span>${w.paidDate ? ` <small class="stat__note">${esc(w.paidDate)}</small>` : ''}`
                  : '<span class="pill pill--bad">Unpaid</span>'}</td>
              </tr>`))
              .join('')}
          </tbody>
        </table>
      </div>`);
  }

  $('#money-body').innerHTML = parts.join('');
}

// --- Playoffs --------------------------------------------------------------

/** Where a standings row stands in the league's own bracket. */
function playoffPill(t) {
  switch (t.playoffStatus) {
    case 'bracket': return `<span class="pill pill--good">Seed ${esc(t.seed)}</span>`;
    case 'playIn': return `<span class="pill pill--warn">Play-in (${esc(t.seed)})</span>`;
    case 'ineligible': return '<span class="pill pill--neutral">Ineligible</span>';
    case 'out': return '<span class="pill pill--neutral">Out</span>';
    default:
      return t.inPlayoffs ? '<span class="pill pill--good">In</span>' : '<span class="pill pill--neutral">Out</span>';
  }
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26), good to ~1e-7. */
function normCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * A team's projected score for `week` from the lineup simulation: the lineup
 * it actually has set, with the spread read off its 10th–90th percentiles.
 * Null outside the simulated week.
 */
function weekProjection(teamId, week) {
  const sim = state.teamDetail?.teams?.find((t) => t.teamId === teamId)?.lineupSim;
  if (!sim?.available || sim.week !== week) return null;
  const line = sim.currentLineup ?? sim.recommended;
  if (line?.mean === null || line?.mean === undefined) return null;
  const sd = line.p10 !== null && line.p90 !== null ? (line.p90 - line.p10) / 2.5631 : null;
  return { mean: line.mean, sd };
}

/** This week's bracket game for a team, if it has one. */
function currentBracketGame(teamId) {
  const b = state.hub?.bracket;
  const week = state.teamDetail?.adviceWeek;
  if (!b || !week) return null;
  return b.games.find((g) => g.week === week && (g.a?.teamId === teamId || g.b?.teamId === teamId)) ?? null;
}

/**
 * One bracket game, face to face: each team's logo, name and score, with the
 * projection underneath, and before kickoff a win-chance bar built from the
 * two projected score distributions.
 */
function bracketGame(g) {
  const projA = g.a && g.status !== 'final' ? weekProjection(g.a.teamId, g.week) : null;
  const projB = g.b && g.status !== 'final' ? weekProjection(g.b.teamId, g.week) : null;
  const pA = g.status === 'pending' && projA?.sd && projB?.sd
    ? normCdf((projA.mean - projB.mean) / Math.hypot(projA.sd, projB.sd))
    : null;
  const has = (v) => v !== null && v !== undefined;

  const side = (team, score, proj, isWinner, end) => {
    if (!team) return `<div class="h2h__side h2h__side--${end} is-tbd"><span class="h2h__name">To be decided</span></div>`;
    const big = has(score)
      ? `<span class="h2h__pts">${esc(num(score, 2))}</span>`
      : proj ? `<span class="h2h__pts h2h__pts--proj">${esc(num(proj.mean, 1))}</span>` : '';
    const small = has(score) ? (proj ? `${num(proj.mean, 1)} proj` : '') : proj ? 'projected' : '';
    return `<div class="h2h__side h2h__side--${end}${isWinner ? ' is-winner' : g.winner ? ' is-out' : ''}">
      <div class="h2h__who">
        ${avatar(team.logo, team.teamName, { variant: 'team', size: 40 })}
        <span class="h2h__name"><a href="#team/${esc(team.teamId)}">${esc(team.teamName)}</a>
          <small>Seed ${esc(team.seed)}${team.managerName ? ` · ${esc(team.managerName)}` : ''}</small></span>
      </div>
      <div class="h2h__score">${big}<small>${esc(small)}</small></div>
    </div>`;
  };

  const status = g.status === 'final'
    ? `Final${g.tiebreak ? ' · tie, higher seed advances' : ''}`
    : g.status === 'live' ? '<span class="live-tag">Live</span>' : `Week ${esc(g.week)}`;
  const pct = (p) => `${Math.round(p * 100)}%`;
  const odds = pA === null ? '' : `
    <div class="h2h__odds" role="img" aria-label="Win chance: ${esc(g.a.teamName)} ${pct(pA)}, ${esc(g.b.teamName)} ${pct(1 - pA)}">
      <span class="h2h__pct h2h__pct--a">${pct(pA)}</span>
      <span class="h2h__bar"><span style="width:${(pA * 100).toFixed(1)}%"></span></span>
      <span class="h2h__pct h2h__pct--b">${pct(1 - pA)}</span>
    </div>
    <p class="h2h__note">Win chance from each team's projected lineup</p>`;

  return `<div class="bgame bgame--${esc(g.status)}">
    <p class="bgame__label"><span>${esc(g.label)} · Week ${esc(g.week)}</span><span>${status}</span></p>
    <div class="h2h">
      ${side(g.a, g.scoreA, projA, g.winner != null && g.winner === g.a?.teamId, 'a')}
      <span class="h2h__vs" aria-hidden="true">vs</span>
      ${side(g.b, g.scoreB, projB, g.winner != null && g.winner === g.b?.teamId, 'b')}
    </div>
    ${odds}
    ${g.a && g.b && g.week === state.teamDetail?.adviceWeek
      ? `<p class="bgame__more"><a href="#matchup/${esc(g.a.teamId)}-${esc(g.b.teamId)}">Roster vs roster &rarr;</a></p>`
      : ''}
  </div>`;
}

function renderPlayoffs() {
  const b = state.hub?.bracket;
  const body = $('#playoffs-body');
  if (!b) {
    body.innerHTML = emptyState('🏆', 'The bracket is set after Week 13', 'Seeds come from the final regular-season standings.');
    return;
  }
  const games = (ids) => b.games.filter((g) => ids.includes(g.id)).map(bracketGame).join('');
  const champ = b.places.first;
  const roundWeek = (name) => b.format.rounds.find((r) => r.name === name);
  const finalRound = b.format.rounds[b.format.rounds.length - 1];

  body.innerHTML = `
    ${champ ? `<section class="hero"><p class="hero__eyebrow">Champion</p><h2>🏆 ${esc(champ.teamName)}</h2>
      <p class="hero__sub">Runner-up ${esc(b.places.second?.teamName ?? '—')} · Third ${esc(b.places.third?.teamName ?? '—')}</p></section>` : ''}
    <h3>Play-in · Week ${esc(b.format.playInWeek)}</h3>
    <div class="bracket-round">${games(['playin'])}</div>
    <h3>Quarterfinals · Week ${esc(roundWeek('Quarterfinals')?.week ?? '')}</h3>
    <div class="bracket-round">${games(['qf1', 'qf2', 'qf3', 'qf4'])}</div>
    <h3>Semifinals · Week ${esc(roundWeek('Semifinals')?.week ?? '')}</h3>
    <div class="bracket-round">${games(['sf1', 'sf2'])}</div>
    <h3>Final and third place · Week ${esc(finalRound.week)}</h3>
    <div class="bracket-round">${games(['final', 'third'])}</div>
    ${playoffRules(b)}`;
}

/** Which round is being played now: the first with a game still to finish. */
function currentRound(b) {
  const order = [['Play-in', ['playin']], ['Quarterfinals', ['qf1', 'qf2', 'qf3', 'qf4']],
    ['Semifinals', ['sf1', 'sf2']], ['Final and third place', ['final', 'third']]];
  for (const [name, ids] of order) {
    const gs = b.games.filter((g) => ids.includes(g.id));
    if (gs.some((g) => g.status !== 'final')) return { name, games: gs };
  }
  return null;
}

/** The plain-language rules, always on show: people check them mid-week. */
function playoffRules(b) {
  const r = (n) => b.format.rounds.find((x) => x.name === n)?.week ?? '';
  const finalRound = b.format.rounds[b.format.rounds.length - 1];
  const seedRows = b.seeds.map((s) => `<tr><td class="num">${esc(s.seed)}</td><td>${esc(s.teamName)}</td>
    <td>${s.status === 'bracket' ? 'In' : s.status === 'playIn' ? 'Play-in' : 'Out'}</td></tr>`).join('');
  return `
    <div class="card" style="margin-top:1.5rem">
      <h3>How the playoffs work</h3>
      <ol>
        <li><strong>Who's in.</strong> Seeds come from the final Week 13 standings (record, then points for).
          ${b.excluded.map((e) => `${esc(e.teamName)} is not eligible, so everyone below it moves up a seed.`).join(' ')}</li>
        <li><strong>Play-in, Week ${esc(b.format.playInWeek)}.</strong> Seeds 1–7 are in. Seeds 8 and 9 play each other; the winner becomes the 8 seed.</li>
        <li><strong>Quarterfinals, Week ${esc(r('Quarterfinals'))}.</strong> 1 vs play-in winner, 4 vs 5, 2 vs 7, 3 vs 6.</li>
        <li><strong>Semifinals, Week ${esc(r('Semifinals'))}.</strong> Winners of 1/8 vs 4/5, and 2/7 vs 3/6. No reseeding.</li>
        <li><strong>Final and third-place game, Week ${esc(finalRound.week)}.</strong> Semifinal losers play for third.</li>
      </ol>
      <ul>
        <li><strong>Scoring:</strong> each game is your ESPN score for that week. Set your lineup in ESPN as usual.
          ESPN's own bracket and pairings don't count here — only the points do.</li>
        <li><strong>Ties:</strong> ${esc(b.format.tiebreak)}</li>
        <li><strong>Prize money:</strong> 1st, 2nd and 3rd are paid from this bracket.</li>
      </ul>
      <div class="table-scroll"><table><caption>Seeds</caption><thead><tr><th scope="col" class="num">Seed</th><th scope="col">Team</th><th scope="col">Status</th></tr></thead><tbody>${seedRows}</tbody></table></div>
    </div>`;
}

/** Overview card: the round in play and a way into the full bracket. */
function overviewPlayoffs(b) {
  const champ = b.places.first;
  if (champ) return `<div class="card" style="margin-bottom:1.5rem"><h3>Playoffs</h3>
    <p>🏆 <strong>${esc(champ.teamName)}</strong> are league champions. <a href="#playoffs">See the bracket</a></p></div>`;
  const cur = currentRound(b);
  return `<div class="card" style="margin-bottom:1.5rem">
    <h3>Playoffs · ${esc(cur?.name ?? '')}</h3>
    <p>${b.excluded.map((e) => esc(e.teamName)).join(', ')} ${b.excluded.length === 1 ? 'is' : 'are'} not eligible; seeds 8 and 9 meet in a Week ${esc(b.format.playInWeek)} play-in, then an 8-team bracket through Week ${esc(b.format.rounds.at(-1).week)}.
      <a href="#playoffs">Full bracket and rules</a></p>
    <div class="bracket-round">${(cur?.games ?? []).map(bracketGame).join('')}</div>
  </div>`;
}

// --- Weekly challenge ------------------------------------------------------

/**
 * The weekly challenge board.
 *
 * Three states share this view and each needs to read as deliberate:
 *
 *   settled   played, scored, somebody got paid
 *   live      announced, not yet played — this is the one people came to see
 *   sealed    dealt but face-down, because revealing Week 9 in Week 2 turns a
 *             season of small surprises into a spoiler
 *
 * The seed is printed at the bottom on purpose. It is the only thing that makes
 * "the draw was random" checkable rather than merely claimed: anyone can take
 * that string, run the same shuffle, and confirm the deck was never restacked
 * after the games were played.
 */
/** "Every week", "Every other week", "Every 3rd week". */
function cadenceLabel(c) {
  const every = c.every ?? (c.cadence === 'biweekly' ? 2 : 1);
  if (every === 1) return 'Every week';
  if (every === 2) return 'Every other week';
  const suffix = every % 10 === 3 && every % 100 !== 13 ? 'rd' : 'th';
  return `Every ${every}${suffix} week`;
}

function renderChallenges() {
  const c = state.hub?.challenges;
  const body = $('#challenges-body');

  if (!c || !c.enabled || !c.weeks.length) {
    body.innerHTML = emptyState(
      '🎲',
      'No weekly challenge configured',
      'Set weeklyChallenge.enabled in config/pot.json to turn this on.'
    );
    return;
  }

  const currency = c.currency ?? 'USD';
  const settled = c.weeks.filter((w) => w.winner);
  const live = c.weeks.find((w) => !w.sealed && !w.played);
  const parts = [];

  // --- What is on right now ---------------------------------------------
  parts.push(`
    <section class="hero">
      <p class="hero__eyebrow">${esc(cadenceLabel(c))} · ${esc(money(c.pot, currency))} in play</p>
      <h2>${live ? `Week ${esc(live.week)}: ${esc(live.label)}` : 'Weekly challenge'}</h2>
      <p class="hero__sub">${
        live
          ? `${esc(live.rule)} <strong>${esc(money(live.amount, currency))}</strong> to the winner.`
          : settled.length === c.weeks.length
            ? 'Every challenge has been settled for the season.'
            : 'The first challenge is revealed once the season is underway.'
      }</p>
    </section>`);

  // --- Money won so far ---------------------------------------------------
  if (c.leaderboard.length) {
    parts.push(`
      <div class="table-scroll">
        <table>
          <caption>Challenge winnings so far</caption>
          <thead><tr>
            <th scope="col" class="num">#</th><th scope="col">Team</th>
            <th scope="col" class="num">Won</th><th scope="col" class="num">Cash</th>
          </tr></thead>
          <tbody>
            ${c.leaderboard
              .map(
                (t, i) => `<tr>
                  <td class="num rank">${esc(i + 1)}</td>
                  <th scope="row" class="row-team">${teamCell(t, t.managerName ?? '', `#team/${t.teamId}`)}</th>
                  <td class="num">${esc(t.challengesWon)}</td>
                  <td class="num">${esc(money(t.amountWon, currency))}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`);
  }

  // --- Every week ---------------------------------------------------------
  const cards = c.weeks
    .map((w) => {
      if (w.sealed) {
        return `<div class="challenge challenge--sealed">
          <p class="challenge__week">Week ${esc(w.week)} · ${esc(money(w.amount, currency))}</p>
          <p class="challenge__label"><span aria-hidden="true">🔒</span> Sealed</p>
          <p class="challenge__rule">Revealed the week it is played.</p>
        </div>`;
      }

      const status = w.winner ? 'won' : w.noWinner ? 'void' : 'live';
      const outcome = w.winner
        ? `<p class="challenge__winner">${teamCell(w.winner, null, `#team/${w.winner.teamId}`)}</p>
           <p class="challenge__detail">${esc(w.winner.detail ?? '')}</p>
           <p class="challenge__payout">${esc(money(w.winner.amount, currency))}${
             (w.tiedWith ?? []).length
               ? ` each — tied with ${esc(w.tiedWith.map((t) => t.teamName).join(', '))}`
               : ''
           }</p>`
        : w.noWinner
          ? '<p class="challenge__detail"><em>Nobody qualified. The pot rolls into the season awards.</em></p>'
          : `<p class="challenge__detail"><em>${w.week <= (state.hub?.status?.weeksPlayed ?? 0) ? 'In progress — scored once every matchup is final.' : 'Not played yet.'}</em></p>`;

      return `<div class="challenge challenge--${esc(status)}">
        <p class="challenge__week">Week ${esc(w.week)} · ${esc(money(w.amount, currency))}</p>
        <p class="challenge__label">${esc(w.label)}</p>
        <p class="challenge__rule">${esc(w.rule)}</p>
        ${outcome}
      </div>`;
    })
    .join('');

  parts.push(`<h3 style="margin-top:2rem">Every week</h3><div class="grid">${cards}</div>`);

  parts.push(`
    <p class="view__intro" style="margin-top:2rem">
      The schedule is a seeded shuffle, dealt once and fixed for the season — no
      challenge repeats, and none of them can change after the games are played.
      Verify it yourself against the seed
      <code>${esc(c.seed)}</code>.
    </p>`);

  body.innerHTML = parts.join('');
}

// --- Live scoreboard -------------------------------------------------------

let liveTimer = null;
let liveAbort = null;
let liveCache = null;

/** How often to re-poll while games are running. */
const LIVE_REFRESH_MS = 45_000;

function stopLivePolling() {
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = null;
  liveAbort?.abort();
  liveAbort = null;
}

function gameCard(game) {
  // ESPN reports 0–0 before kickoff; a score only means something once it starts.
  const started = game.isLive || game.isFinal;
  const row = (side) => `
    <div class="gcard__row${side.winner ? ' is-winner' : ''}">
      ${side.logo ? `<img class="gcard__logo" src="${esc(side.logo)}" alt="" width="24" height="24" loading="lazy">` : '<span class="gcard__logo"></span>'}
      <span class="gcard__name">${esc(side.name)}</span>
      ${side.record ? `<small class="gcard__rec">${esc(side.record)}</small>` : ''}
      <span class="gcard__score">${!started || side.score === null ? '' : esc(side.score)}</span>
    </div>`;

  const statusHtml = game.isLive
    ? `<span class="live-tag">Live</span> ${esc(game.statusDetail)}`
    : game.isFinal ? `<strong>Final</strong>` : esc(game.statusDetail);

  return `
    <div class="card gcard${game.isLive ? ' is-live' : ''}">
      <div class="gcard__teams">${row(game.away)}${row(game.home)}</div>
      <div class="gcard__status">
        <p class="gcard__state">${statusHtml}</p>
        ${game.networks.length ? `<p class="gcard__net">${esc(game.networks.join(', '))}</p>` : ''}
        ${game.situation ? `<p class="gcard__sit">${esc(game.situation)}${game.possession ? ` · ${esc(game.possession)} ball` : ''}</p>` : ''}
      </div>
      ${
        game.myPlayers?.length
          ? `<div class="gcard__mine">
              <span class="pill pill--accent">${esc(game.myPlayers.length)} of yours</span>
              <span class="stat__note">
                ${game.myPlayers
                  .map((p) => `${posDot(p.position)}${p.started ? '<strong>' : ''}${esc(p.name)}${p.started ? '</strong>' : ''}${p.started ? '' : ' <small>(bench)</small>'}`)
                  .join(' · ')}
              </span>
            </div>`
          : ''
      }
      ${game.gamecast ? `<p class="gcard__link"><a href="${esc(game.gamecast)}" target="_blank" rel="noopener noreferrer">ESPN Gamecast &rarr;</a></p>` : ''}
    </div>`;
}

async function renderLive({ silent = false } = {}) {
  const body = $('#live-body');
  if (!silent && !liveCache) {
    body.innerHTML = '<div class="loading">Loading today&rsquo;s games…</div>';
  }

  // Cross-reference against whichever team the visitor claimed as theirs.
  const myTeamId = getMyTeamId();
  const myTeam = state.teamDetail?.teams?.find((t) => t.teamId === myTeamId) ?? null;

  try {
    liveAbort?.abort();
    liveAbort = new AbortController();
    const data = await fetchScoreboard({ signal: liveAbort.signal });
    liveCache = data;

    const games = attachRoster(data.games, myTeam?.roster ?? []);
    const live = games.filter((g) => g.isLive);

    if (!games.length) {
      body.innerHTML = emptyState(
        '🏈',
        'No games scheduled',
        'ESPN has nothing on the board right now. Check back on game day.'
      );
      stopLivePolling();
      return;
    }

    const mineInPlay = games.reduce((a, g) => a + (g.myStarters ?? 0), 0);

    body.innerHTML = `
      <ul class="stats">
        <li class="stat">
          <span class="stat__label">Week</span>
          <span class="stat__value">${esc(data.week ?? '—')}</span>
          <span class="stat__note">${esc(games.length)} games</span>
        </li>
        <li class="stat">
          <span class="stat__label">In progress</span>
          <span class="stat__value">${esc(live.length)}</span>
          <span class="stat__note">${live.length ? 'refreshing automatically' : 'nothing live'}</span>
        </li>
        <li class="stat">
          <span class="stat__label">Your starters playing</span>
          <span class="stat__value">${myTeam ? esc(mineInPlay) : '—'}</span>
          <span class="stat__note">${
            myTeam ? esc(myTeam.teamName) : '<a href="#teams">pick your team</a>'
          }</span>
        </li>
      </ul>

      <div class="grid">${games.map(gameCard).join('')}</div>

      <p class="stat__note" style="margin-top:1.25rem">
        Scores from ESPN, fetched in your browser. The network column tells you where the
        game is being broadcast — this hub links to official coverage only.
        <span id="live-updated">Updated ${esc(new Date(data.fetchedAt).toLocaleTimeString())}.</span>
      </p>`;

    // Only poll while something is actually running.
    stopLivePolling();
    if (hasLiveGames(games)) {
      liveTimer = setInterval(() => {
        // Pointless to poll a tab nobody is looking at.
        if (document.visibilityState === 'visible' && currentRoute?.startsWith('live')) {
          renderLive({ silent: true });
        }
      }, LIVE_REFRESH_MS);
    }
  } catch (error) {
    if (error.name === 'AbortError') return;
    body.innerHTML = `
      <div class="error" role="alert">
        <strong>Could not load the scoreboard.</strong>
        <p>${esc(error.message)}</p>
        <p>This panel calls ESPN directly from your browser, so an ad blocker or a
        network that blocks <code>site.api.espn.com</code> will stop it. Everything else
        on the hub is unaffected.</p>
      </div>`;
    stopLivePolling();
  }
}

// --- Matchup: roster vs roster, live ----------------------------------------

/**
 * Two rosters side by side, slot against slot, with the points each player has
 * scored so far, like ESPN's and Sleeper's matchup screens. While games are on
 * it refreshes every 30 seconds from /api/live (a Cloudflare Pages Function
 * that reads ESPN for the page, see functions/api/live.js). Where that is not
 * available it follows the published data, which moves with each build.
 */
const MATCHUP_LIVE_MS = 30_000;
const MATCHUP_IDLE_MS = 2 * 60_000;

const mx = {
  timer: null,
  abort: null,
  pair: null, // [teamId on the left, teamId on the right]
  live: null, // {at, map} from /api/live
  liveApi: true, // false once /api/live turns out not to be set up on this host
  site: null, // {generatedAt, map} from the published data
  board: null, // NFL scoreboard
  prev: new Map(), // playerId -> points last shown, to flash what changed
  lastParam: undefined, // the matchup those points belong to
  visibilityHooked: false,
};

function stopMatchupPolling() {
  if (mx.timer) clearTimeout(mx.timer);
  mx.timer = null;
  mx.abort?.abort();
  mx.abort = null;
}

const matchupWeek = () => state.teamDetail?.adviceWeek ?? null;
const mxTeam = (teamId) => state.teamDetail?.teams?.find((t) => t.teamId === teamId) ?? null;

/** This week's games: the league's own bracket in the playoffs, ESPN's pairings otherwise. */
function matchupGames(week) {
  const b = state.hub?.bracket;
  if (b?.games?.some((g) => g.week === week)) {
    return b.games
      .filter((g) => g.week === week && g.a && g.b)
      .map((g) => ({ a: g.a.teamId, b: g.b.teamId, label: g.label, bracket: g }));
  }
  const seen = new Set();
  const games = [];
  for (const t of state.teamDetail?.teams ?? []) {
    const sim = t.lineupSim;
    if (!sim?.available || sim.week !== week || sim.opponentTeamId == null) continue;
    const key = [t.teamId, sim.opponentTeamId].sort((x, y) => x - y).join('-');
    if (seen.has(key)) continue;
    seen.add(key);
    games.push({ a: t.teamId, b: sim.opponentTeamId, label: `Week ${week}`, bracket: null });
  }
  return games;
}

/** "#matchup/6-3" if valid, else the visitor's own game, else the first game. */
function matchupPair(param, games) {
  const ids = (state.teamDetail?.teams ?? []).map((t) => t.teamId);
  const m = /^(\d+)-(\d+)$/.exec(param ?? '');
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a !== b && ids.includes(a) && ids.includes(b)) return [a, b];
  }
  const mine = getMyTeamId();
  const g = games.find((x) => x.a === mine || x.b === mine) ?? games[0];
  if (g) return g.b === mine ? [g.b, g.a] : [g.a, g.b];
  if (ids.includes(mine)) return [mine, ids.find((i) => i !== mine)];
  return ids.length > 1 ? [ids[0], ids[1]] : null;
}

/** The rosters to show: live from ESPN when we have them, else the published data. */
function matchupRosters() {
  if (mx.live) return { source: 'live', at: mx.live.at, map: mx.live.map };
  if (mx.site) return { source: 'site', at: mx.site.generatedAt, map: mx.site.map };
  const map = new Map((state.teamDetail?.teams ?? []).map((t) => [t.teamId, t.roster ?? []]));
  return { source: 'site', at: state.hub?.generatedAt, map };
}

/** NFL team -> its game this week, from the scoreboard (null if not this week's). */
function boardIndex(week) {
  if (!mx.board || mx.board.week !== week) return null;
  const byTeam = new Map();
  for (const g of mx.board.games) {
    byTeam.set(g.home.abbrev, { g, me: g.home, them: g.away, home: true });
    byTeam.set(g.away.abbrev, { g, me: g.away, them: g.home, home: false });
  }
  return byTeam;
}

/**
 * Where a player's game stands. `remaining` is the share of it still to play.
 * Without a scoreboard, a player whose game has kicked off counts as done, so
 * the live projection never claims points nobody can see yet.
 */
function playerGame(p, idx) {
  const scored = p.locked && p.points !== null && p.points !== undefined;
  const team = normalizeTeam(p.proTeam);
  if (!idx || !team || team === 'FA') return { m: null, bye: false, remaining: scored ? 0 : 1 };
  const m = idx.get(team);
  if (!m) return { m: null, bye: true, remaining: 0 };
  return { m, bye: false, remaining: gameRemaining(m.g) };
}

function matchupSide(teamId, roster, idx, week) {
  const starters = (roster ?? []).filter((p) => p.started);
  let score = 0;
  let proj = 0;
  let projAll = 0;
  let projLeft = 0;
  let playing = 0;
  let toPlay = 0;
  for (const p of starters) {
    const g = playerGame(p, idx);
    const scored = p.locked && p.points !== null && p.points !== undefined;
    const pts = scored ? p.points : 0;
    const pr = p.projected ?? 0;
    // No points for him yet (his game has not started, or the data has not
    // caught up with the kickoff): his whole projection is still to come.
    const left = scored || g.bye ? g.remaining : 1;
    score += pts;
    proj += pts + pr * left;
    projAll += pr;
    projLeft += pr * left;
    if (g.m?.g.isLive) playing += 1;
    else if (g.remaining === 1) toPlay += 1;
  }
  // Spread of the final score: the simulation's for the full week, shrunk to
  // the share of the projection still to be played.
  const full = weekProjection(teamId, week)?.sd ?? 0.25 * projAll;
  const sd = projAll > 0 ? full * Math.sqrt(projLeft / projAll) : 0;
  return { score, proj, sd, playing, toPlay, done: projLeft === 0 && idx !== null, starters };
}

const gameTimeFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** "Q3 4:12", "Half", "OT 2:30": shorter than ESPN's "4:12 - 3rd" for a phone row. */
function gameClock(game) {
  if (/half/i.test(game.statusDetail ?? '')) return 'Half';
  if (!game.period || game.clock === null) return game.statusDetail;
  const t = Math.max(0, Math.round(game.clock));
  const mmss = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  return `${game.period > 4 ? 'OT' : `Q${game.period}`} ${mmss}`;
}

/** "J. Milton", "Jaguars": the position and team are on the next line. */
const matchupName = (p) =>
  p.position === 'D/ST'
    ? String(p.name ?? '').replace(/\s*D\/ST$/, '')
    : shortName(String(p.name ?? '').replace(/\s+(Jr\.?|Sr\.?|II|III|IV|V)$/i, ''));

function playerGameLine(g) {
  if (g.bye) return '<span class="mx-bye">BYE</span>';
  if (!g.m) return '';
  const { g: game, me, them, home } = g.m;
  const opp = `${home ? 'vs' : '@'} ${esc(them.abbrev)}`;
  if (game.isLive) return `<span class="mx-live">${esc(gameClock(game))}</span> ${opp}`;
  if (game.isFinal) {
    const res = me.score > them.score ? 'W' : me.score < them.score ? 'L' : 'T';
    return `${res} ${esc(me.score)}-${esc(them.score)} ${opp}`;
  }
  return `${esc(gameTimeFmt.format(new Date(game.date)))} ${opp}`;
}

function mxPlayer(p, idx, end) {
  if (!p) return `<div class="mx-p mx-p--${end} is-empty"><span class="mx-p__info"><span class="mx-p__name">Empty</span></span></div>`;
  const g = playerGame(p, idx);
  const scored = p.locked && p.points !== null && p.points !== undefined;
  const before = mx.prev.get(p.playerId);
  const bumped = scored && before !== undefined && before !== p.points;
  const tag = isHurt(p) ? INJURY_TAG[p.injuryStatus] ?? p.injuryStatus : null;
  const live = g.m?.g.isLive;
  const note = !scored ? 'proj' : live ? `${num((p.points ?? 0) + (p.projected ?? 0) * g.remaining, 1)} proj` : g.m?.g.isFinal || g.bye ? '' : `${num(p.projected ?? 0, 1)} proj`;
  return `<div class="mx-p mx-p--${end}${live ? ' is-playing' : ''}">
    <span class="mx-p__face">${avatar(playerImage(p), p.name, { variant: p.position === 'D/ST' ? 'team' : 'player', size: 36 })}</span>
    <span class="mx-p__info">
      <span class="mx-p__name">${playerNameHtml(p, matchupName(p))}${tag ? ` <span class="mx-p__tag">${esc(tag)}</span>` : ''}</span>
      <small>${posDot(p.position)}${esc(p.position)} · ${esc(p.proTeam && p.proTeam !== 'FA' ? p.proTeam : 'FA')}${p.slot === 'IR' ? ' · IR' : ''}</small>
      <small class="mx-p__game">${playerGameLine(g)}</small>
    </span>
    <span class="mx-p__pts">
      <span class="mx-pts${scored ? '' : ' mx-pts--proj'}${bumped ? ' is-bumped' : ''}">${num(scored ? p.points : p.projected ?? 0, 1)}</span>
      ${note ? `<small>${esc(note)}</small>` : ''}
    </span>
  </div>`;
}

/** Starters paired slot by slot (QB vs QB, RB vs RB...), in ESPN's slot order. */
function pairStarters(a, b) {
  const order = (s) => SLOT_ORDER[s] ?? 99;
  const slots = [...new Set([...a, ...b].map((p) => p.slot))].sort((x, y) => order(x) - order(y));
  const rows = [];
  for (const slot of slots) {
    const as = a.filter((p) => p.slot === slot);
    const bs = b.filter((p) => p.slot === slot);
    for (let i = 0; i < Math.max(as.length, bs.length); i += 1) rows.push({ slot, a: as[i] ?? null, b: bs[i] ?? null });
  }
  return rows;
}

function benchList(roster) {
  return (roster ?? [])
    .filter((p) => !p.started)
    .sort(
      (x, y) =>
        Number(x.slot === 'IR') - Number(y.slot === 'IR') ||
        (POS_ORDER[x.position] ?? 99) - (POS_ORDER[y.position] ?? 99) ||
        (y.projected ?? 0) - (x.projected ?? 0)
    );
}

function mxRow(row, idx, label) {
  return `<li class="mx-row">
    ${mxPlayer(row.a, idx, 'a')}
    <span class="mx-slot pos-chip pos--${posKey(row.slot)}">${esc(label)}</span>
    ${mxPlayer(row.b, idx, 'b')}
  </li>`;
}

function matchupHeader(A, B, teamA, teamB, game, status) {
  const pA = Math.hypot(A.sd, B.sd) > 0.05
    ? normCdf((A.proj - B.proj) / Math.hypot(A.sd, B.sd))
    : A.score > B.score ? 1 : A.score < B.score ? 0 : 0.5;
  const seedOf = (id) => (game?.bracket ? (game.bracket.a?.teamId === id ? game.bracket.a : game.bracket.b)?.seed : null);
  const sub = (t) => {
    const s = state.hub?.standings?.find((x) => x.teamId === t.teamId);
    const seed = seedOf(t.teamId);
    const rec = s ? `${s.wins}-${s.losses}${s.ties ? `-${s.ties}` : ''}` : null;
    return [seed ? `Seed ${seed}` : rec, t.managerName].filter(Boolean).join(' · ');
  };
  const final = status === 'final';
  const side = (t, S, other, end) => `
    <div class="h2h__side h2h__side--${end}${final && S.score > other.score ? ' is-winner' : ''}">
      <div class="h2h__who">
        ${avatar(t.logo, t.teamName, { variant: 'team', size: 44 })}
        <span class="h2h__name"><a href="#team/${esc(t.teamId)}">${esc(t.teamName)}</a><small>${esc(sub(t))}</small>
          ${final ? '' : `<small class="mx-count">${S.playing ? `<strong>${esc(S.playing)} playing</strong> · ` : ''}${esc(S.toPlay)} to play</small>`}</span>
      </div>
      <div class="h2h__score">
        <span class="h2h__pts">${esc(num(S.score, 2))}</span>
        <small>${final ? 'final' : `${num(S.proj, 1)} proj`}</small>
      </div>
    </div>`;
  const pct = (p) => `${Math.round(p * 100)}%`;
  const label = status === 'live' ? '<span class="live-tag">Live</span>' : status === 'final' ? 'Final' : status === 'between' ? 'In progress' : 'Not started';
  return `
    <p class="bgame__label"><span>${esc(game?.label ?? 'Head to head')} · Week ${esc(matchupWeek())}</span><span>${label}</span></p>
    <div class="h2h">
      ${side(teamA, A, B, 'a')}
      <span class="h2h__vs" aria-hidden="true">vs</span>
      ${side(teamB, B, A, 'b')}
    </div>
    ${final ? '' : `
    <div class="h2h__odds" role="img" aria-label="Win chance: ${esc(teamA.teamName)} ${pct(pA)}, ${esc(teamB.teamName)} ${pct(1 - pA)}">
      <span class="h2h__pct h2h__pct--a">${pct(pA)}</span>
      <span class="h2h__bar"><span style="width:${(pA * 100).toFixed(1)}%"></span></span>
      <span class="h2h__pct h2h__pct--b">${pct(1 - pA)}</span>
    </div>
    <p class="h2h__note">Win chance from points so far plus each lineup's projection for what is left</p>`}`;
}

function matchupPicker(games, pair, rosters, idx, week) {
  const teams = [...(state.teamDetail?.teams ?? [])].sort((x, y) => x.teamName.localeCompare(y.teamName));
  const opts = (sel) => teams.map((t) => `<option value="${esc(t.teamId)}"${t.teamId === sel ? ' selected' : ''}>${esc(t.teamName)}</option>`).join('');
  const chip = (g) => {
    const on = (g.a === pair[0] && g.b === pair[1]) || (g.a === pair[1] && g.b === pair[0]);
    const line = (id) => {
      const t = mxTeam(id);
      const S = matchupSide(id, rosters.map.get(id), idx, week);
      return `<span class="mx-game__team">${esc(t?.teamName ?? id)}</span><span class="mx-game__pts">${esc(num(S.score, 1))}</span>`;
    };
    return `<a class="mx-game" href="#matchup/${esc(g.a)}-${esc(g.b)}"${on ? ' aria-current="true"' : ''}>
      <small>${esc(g.label)}</small>${line(g.a)}${line(g.b)}</a>`;
  };
  return `
    ${games.length ? `<nav class="mx-games" aria-label="This week's games">${games.map(chip).join('')}</nav>` : ''}
    <form class="mx-pick" aria-label="Compare any two teams">
      <label><span class="visually-hidden">Left team</span><select data-side="0">${opts(pair[0])}</select></label>
      <span aria-hidden="true">vs</span>
      <label><span class="visually-hidden">Right team</span><select data-side="1">${opts(pair[1])}</select></label>
    </form>`;
}

function drawMatchup() {
  const body = $('#matchup-body');
  const week = matchupWeek();
  const games = matchupGames(week);
  const pair = mx.pair;
  const teamA = pair && mxTeam(pair[0]);
  const teamB = pair && mxTeam(pair[1]);
  if (!week || !teamA || !teamB) {
    body.innerHTML = emptyState('🏈', 'No matchups yet', 'Rosters show up here once the season is under way.');
    return;
  }

  const rosters = matchupRosters();
  const idx = boardIndex(week);
  const rA = rosters.map.get(teamA.teamId) ?? [];
  const rB = rosters.map.get(teamB.teamId) ?? [];
  const A = matchupSide(teamA.teamId, rA, idx, week);
  const B = matchupSide(teamB.teamId, rB, idx, week);
  const anyScored = [...A.starters, ...B.starters].some((p) => p.locked);
  const status = A.playing + B.playing > 0 ? 'live' : A.done && B.done ? 'final' : anyScored ? 'between' : 'pre';
  const game = games.find((g) => (g.a === pair[0] && g.b === pair[1]) || (g.a === pair[1] && g.b === pair[0])) ?? null;

  const starterRows = pairStarters(A.starters, B.starters);
  const benchA = benchList(rA);
  const benchB = benchList(rB);
  const benchRows = Array.from({ length: Math.max(benchA.length, benchB.length) }, (_, i) => ({ slot: 'BE', a: benchA[i] ?? null, b: benchB[i] ?? null }));
  const benchPts = (list) => list.reduce((s, p) => s + (p.locked ? p.points ?? 0 : 0), 0);
  const updated = rosters.at ? new Date(rosters.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: rosters.source === 'live' ? '2-digit' : undefined }) : '—';

  body.innerHTML = `
    ${matchupPicker(games, pair, rosters, idx, week)}
    <section class="card mx${status === 'live' ? ' is-live' : ''}" aria-label="${esc(teamA.teamName)} versus ${esc(teamB.teamName)}">
      <div class="mx-head">${matchupHeader(A, B, teamA, teamB, game, status)}</div>
      <div class="mx-sec"><h3>Starters</h3></div>
      <ol class="mx-rows">${starterRows.map((r) => mxRow(r, idx, slotLabel(r.slot))).join('')}</ol>
      <div class="mx-total">
        <span>${esc(num(A.score, 2))}</span><span>Total</span><span>${esc(num(B.score, 2))}</span>
      </div>
      ${benchRows.length ? `<details class="mx-bench">
        <summary><span class="mx-sec__h">Bench</span> <small>${esc(num(benchPts(benchA), 1))} – ${esc(num(benchPts(benchB), 1))} left on the bench</small></summary>
        <ol class="mx-rows">${benchRows.map((r) => mxRow(r, idx, 'BN')).join('')}</ol>
      </details>` : ''}
    </section>
    <p class="stat__note mx-src" aria-live="off">${
      rosters.source === 'live'
        ? `<span class="live-tag">Live</span> Fantasy points from ESPN, updated ${esc(updated)}. Refreshes every 30 seconds while games are on.`
        : `Fantasy points from the site's last update at ${esc(updated)}. On game days that is every 5 minutes, and this page picks each one up by itself.`
    } NFL clocks from ESPN's scoreboard. Gray numbers are projections for players whose games have not started.</p>`;

  // Remember what was shown so the next refresh can flash what moved.
  for (const p of [...rA, ...rB]) if (p.locked && p.points !== null && p.points !== undefined) mx.prev.set(p.playerId, p.points);

  for (const sel of body.querySelectorAll('.mx-pick select')) {
    sel.addEventListener('change', () => {
      const [s0, s1] = body.querySelectorAll('.mx-pick select');
      let a = Number(s0.value);
      let b = Number(s1.value);
      // Picking the same team on both sides swaps them instead.
      if (a === b) [a, b] = sel.dataset.side === '0' ? [a, pair[0]] : [pair[1], b];
      location.hash = `#matchup/${a}-${b}`;
    });
  }
}

/** Reads /api/live, or failing that, a newer published build if one is out. */
async function refreshMatchupData(week, signal) {
  if (mx.liveApi) {
    try {
      const res = await fetch(`api/live?week=${encodeURIComponent(week)}`, { signal, cache: 'no-store' });
      const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
      if (res.ok && isJson) {
        const body = await res.json();
        if (body.week === week && body.teams?.length) {
          mx.live = { at: body.fetchedAt, map: new Map(body.teams.map((t) => [t.teamId, t.roster])) };
          return;
        }
      } else if (!isJson || [400, 404, 503].includes(res.status)) {
        // Not deployed here (a local server, a preview without the secrets):
        // stop asking and follow the published data.
        mx.liveApi = false;
      }
    } catch (error) {
      if (error.name === 'AbortError') throw error;
    }
  }
  const { generatedAt } = await loadJson('data/hub.json');
  if (!generatedAt || generatedAt === (mx.site?.generatedAt ?? state.hub?.generatedAt)) return;
  const year = state.hub.league.season;
  const detail = await loadJson(`data/teams-${year}.json`);
  if (detail?.adviceWeek !== week) return;
  mx.live = null;
  mx.site = { generatedAt, map: new Map(detail.teams.map((t) => [t.teamId, t.roster ?? []])) };
}

async function matchupTick() {
  mx.timer = null;
  if (!(currentRoute ?? '').startsWith('matchup/')) return;
  if (document.visibilityState !== 'visible') {
    // Pointless to poll a tab nobody is looking at; catch up when it is shown.
    mx.timer = setTimeout(matchupTick, MATCHUP_IDLE_MS);
    return;
  }
  const week = matchupWeek();
  mx.abort?.abort();
  mx.abort = new AbortController();
  const { signal } = mx.abort;
  try {
    const [board] = await Promise.all([
      fetchScoreboard({ signal }).catch((e) => {
        if (e.name === 'AbortError') throw e;
        return mx.board;
      }),
      refreshMatchupData(week, signal).catch((e) => {
        if (e.name === 'AbortError') throw e;
      }),
    ]);
    mx.board = board;
  } catch (error) {
    if (error.name === 'AbortError') return;
  }
  if (!(currentRoute ?? '').startsWith('matchup/')) return;
  drawMatchup();
  const live = mx.board?.games?.some((g) => g.isLive);
  mx.timer = setTimeout(matchupTick, live ? MATCHUP_LIVE_MS : MATCHUP_IDLE_MS);
}

function renderMatchup(param) {
  stopMatchupPolling();
  const week = matchupWeek();
  mx.pair = matchupPair(param, matchupGames(week));
  // Rows flash only for changes seen while watching one matchup.
  if (param !== mx.lastParam) mx.prev.clear();
  mx.lastParam = param;
  drawMatchup();
  if (!mx.visibilityHooked) {
    mx.visibilityHooked = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (currentRoute ?? '').startsWith('matchup/')) {
        stopMatchupPolling();
        matchupTick();
      }
    });
  }
  // After show() has recorded this route, which matchupTick checks.
  if (week && mx.pair) mx.timer = setTimeout(matchupTick, 0);
}

const RENDERERS = {
  overview: renderOverview,
  matchup: renderMatchup,
  live: renderLive,
  standings: renderStandings,
  teams: renderTeams,
  team: renderTeam,
  draft: renderDraft,
  board: renderBoard,
  mock: renderMock,
  trades: renderTrades,
  prizes: renderPrizes,
  challenges: renderChallenges,
  playoffs: renderPlayoffs,
  money: renderMoney,
};

// --- Routing ---------------------------------------------------------------

// Keyed by view AND parameter, so navigating team/1 -> team/2 re-renders
// instead of being treated as "already on the team view".
let currentRoute = null;

function show(view, { focus = false, param = null } = {}) {
  if (!VIEWS.includes(view)) view = 'overview';

  for (const v of ALL_VIEWS) {
    const el = $(`#view-${v}`);
    if (el) el.hidden = v !== view;
  }
  for (const link of document.querySelectorAll('.site-nav a')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

  const routeKey = `${view}/${param ?? ''}`;

  // The scoreboard polls ESPN on a timer. Leaving the view must stop it —
  // otherwise it keeps firing forever against a hidden panel.
  if (view !== 'live' && currentRoute?.startsWith('live')) stopLivePolling();
  if (view !== 'matchup' && currentRoute?.startsWith('matchup')) stopMatchupPolling();

  if (routeKey !== currentRoute) {
    try {
      // Matchup routes carry two teams ("#matchup/6-3"); the rest one number.
      RENDERERS[view](param === null ? undefined : view === 'matchup' ? param : Number(param));
    } catch (error) {
      const body = $(`#view-${view}`)?.querySelector('div[id$="-body"]');
      if (body) {
        body.innerHTML = `<div class="error" role="alert"><strong>Could not render this view.</strong><p>${esc(error.message)}</p></div>`;
      }
      console.error(error);
    }
    currentRoute = routeKey;
  }

  const heading = $(`#view-${view} h2`);
  $('#route-status').textContent = `${heading.textContent} section loaded`;
  if (focus) $('#main').focus({ preventScroll: false });
}

function onHashChange(isInitial = false) {
  // Routes are either "#standings" or "#team/3".
  const raw = (location.hash || '#overview').slice(1);
  const slash = raw.indexOf('/');
  const view = slash === -1 ? raw : raw.slice(0, slash);
  const param = slash === -1 ? null : raw.slice(slash + 1);
  show(view, { focus: !isInitial, param });
}

// --- Theme -----------------------------------------------------------------

const THEMES = ['dark', 'light', 'midnight'];

/** The theme in effect: a saved choice, else whatever the OS prefers. */
function currentTheme() {
  const set = document.documentElement.dataset.theme;
  if (THEMES.includes(set)) return set;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function initTheme() {
  const select = $('#theme-select');
  let stored = null;
  try { stored = localStorage.getItem('ffh-theme'); } catch { /* private mode */ }
  if (THEMES.includes(stored)) document.documentElement.dataset.theme = stored;
  select.value = currentTheme();

  select.addEventListener('change', () => {
    const next = THEMES.includes(select.value) ? select.value : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('ffh-theme', next); } catch { /* private mode */ }
  });
}

// --- New data --------------------------------------------------------------

/** How often a visible tab asks whether a newer build has been published. */
const NEW_DATA_CHECK_MS = 2 * 60 * 1000;

/** Views where a reload would throw away something the visitor is doing. */
const NO_AUTO_RELOAD = new Set(['mock', 'board']);
/** Views that keep their own data current, so a reload would only interrupt. */
const SELF_REFRESHING = new Set(['matchup']);

/**
 * On game days the data is republished every few minutes, and people leave the
 * hub open to follow their matchup. While the tab is visible, re-read
 * hub.json's build time every NEW_DATA_CHECK_MS (and whenever the tab comes
 * back into view). When it has moved, reload in place so scores keep up, except
 * on the mock draft and big board, where a reload would wipe work in progress;
 * there, show the Reload button instead.
 */
function watchForNewData(loadedAt) {
  let lastCheck = Date.now();
  const check = async () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastCheck < NEW_DATA_CHECK_MS - 1000) return;
    lastCheck = Date.now();
    try {
      const { generatedAt } = await loadJson('data/hub.json');
      if (!generatedAt || generatedAt === loadedAt) return;
      const view = (currentRoute ?? '').split('/')[0];
      if (SELF_REFRESHING.has(view)) return;
      if (NO_AUTO_RELOAD.has(view)) $('#update-notice').hidden = false;
      else location.reload();
    } catch {
      // Offline or mid-deploy: try again on the next check.
    }
  };
  setInterval(check, NEW_DATA_CHECK_MS);
  document.addEventListener('visibilitychange', check);
  $('#update-reload').addEventListener('click', () => location.reload());
}

// --- Boot ------------------------------------------------------------------

async function boot() {
  initTheme();
  initImageFallbacks();
  initPlayerCards();

  try {
    const hub = await loadJson('data/hub.json');
    state.hub = hub;

    const year = hub.league.season ?? hub.seasons?.[hub.seasons.length - 1];
    const [season, draft, teamDetail, draftPool, bigBoard, ledger, playerCards] = await Promise.all([
      loadJson(`data/season-${year}.json`).catch(() => null),
      loadJson(`data/draft-${year}.json`).catch(() => null),
      loadJson(`data/teams-${year}.json`).catch(() => null),
      loadJson(`data/draftpool-${year}.json`).catch(() => null),
      loadJson(`data/bigboard-${year}.json`).catch(() => null),
      // Absent on the published site by design — the ledger is never uploaded.
      loadJson('data/money.json').catch(() => null),
      // Hover cards. Optional: an older build has no such file, and every
      // player name simply stays plain text.
      loadJson(`data/players-${year}.json`).catch(() => null),
    ]);
    state.season = season;
    state.draft = draft;
    state.teamDetail = teamDetail;
    state.draftPool = draftPool;
    state.bigBoard = bigBoard;
    state.money = ledger;
    state.playerCards = playerCards;
    syncMyTeamNav();

    if (hub.bracket) {
      VIEWS = [...VIEWS, 'playoffs'];
      const navItem = document.querySelector('[data-nav="playoffs"]');
      if (navItem) navItem.hidden = false;
    }

    if (bigBoard?.available) {
      VIEWS = [...VIEWS, 'board'];
      const navItem = document.querySelector('[data-nav="board"]');
      if (navItem) navItem.hidden = false;
    }

    // The mock draft needs a ranked board; without one there is nothing to
    // draft from, so the tab stays hidden rather than opening onto an error.
    if (draftPool?.players?.length) {
      VIEWS = [...VIEWS, 'mock'];
      const navItem = document.querySelector('[data-nav="mock"]');
      if (navItem) navItem.hidden = false;
    }

    // Register the Money view only when its data is actually present, so the
    // public site has no Money tab at all rather than an empty one.
    if (ledger) {
      VIEWS = [...ALL_VIEWS];
      const navItem = document.querySelector('[data-nav="money"]');
      if (navItem) navItem.hidden = false;
    }

    $('#league-name').textContent = hub.league.displayName ?? hub.league.name;
    $('#league-sub').textContent =
      `${hub.league.season} · ${hub.league.size} teams · ${hub.league.scoringLabel ?? (hub.league.isPPR ? 'PPR' : 'Standard')}`;
    document.title = `${hub.league.displayName ?? hub.league.name} — Fantasy Football Hub`;

    const timeEl = $('#generated-at');
    timeEl.textContent = new Date(hub.generatedAt).toLocaleString();
    timeEl.dateTime = hub.generatedAt;

    if (hub.synthetic) $('#fixture-warning').hidden = false;

    watchForNewData(hub.generatedAt);

    $('#boot').hidden = true;
    onHashChange(true);
    window.addEventListener('hashchange', () => onHashChange(false));
  } catch (error) {
    const boot = $('#boot');
    boot.className = 'error';
    boot.setAttribute('role', 'alert');
    boot.innerHTML = `
      <strong>Could not load league data.</strong>
      <p>${esc(error.message)}</p>
      <p>If you are opening this file directly, the browser blocks local
      <code>fetch</code>. Run <code>npm run serve</code> and open the address it prints.</p>
      <p>If the data files are missing, run <code>npm run fetch</code> then <code>npm run build</code>.</p>`;
    console.error(error);
  }
}

boot();
