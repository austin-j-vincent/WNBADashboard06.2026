// WNBA API service — strict data validation & integrity checks
//
// Data source: RapidAPI "wnba-api" (wnba-api.p.rapidapi.com), which mirrors
// ESPN's public scoreboard JSON. The scoreboard response shape is:
//   { events: [ { date, competitions: [ { date, competitors: [...],
//                 broadcasts: [...], geoBroadcasts: [...] } ] } ] }
// Each competitor has: homeAway, team.abbreviation, team.displayName,
// and records[].summary (e.g. "12-4").
const API_HOST = import.meta.env.VITE_RAPIDAPI_HOST || 'wnba-api.p.rapidapi.com';
const API_KEY = import.meta.env.VITE_RAPIDAPI_KEY;

// Candidate scoreboard endpoints. The exact path varies by API version, so we
// try each in order and use the first that returns a valid scoreboard payload.
// {Y}/{M}/{D} are replaced with zero-padded date parts.
const ENDPOINT_CANDIDATES = [
  '/wnbascoreboard?year={Y}&month={M}&day={D}',
  '/wnbaschedule?year={Y}&month={M}&day={D}',
  '/scoreboard?year={Y}&month={M}&day={D}',
  '/schedule?year={Y}&month={M}&day={D}',
];

// Candidate standings endpoints — primary is the confirmed path, second is a
// defensive fallback. {Y} is replaced with the current season year (YYYY).
const STANDINGS_ENDPOINT_CANDIDATES = [
  '/wnbastandings?year={Y}',
  '/standings?year={Y}',
];

// The news path, confirmed against the RapidAPI dashboard. {N} is replaced with
// how many stories to pull.
//
// Deliberately a single candidate. The guessed fallbacks that used to sit here
// were insurance against an unknown path, but they created a worse failure than
// the one they guarded: extractArticles can only check that a payload is
// story-shaped, not that it is WNBA news, so any fallback returning a plausible
// array would be accepted AND cached in localStorage — and since the cached
// template is always tried first and only demoted on an error, a wrong-but-
// working endpoint would be preferred forever, surviving the real path's
// recovery. With one candidate a path change surfaces as a clear error instead.
const NEWS_ENDPOINT_CANDIDATES = ['/wnba-news?limit={N}'];

// Built once and reused. Constructing an Intl.DateTimeFormat is expensive —
// benchmarked here at ~47x the cost of formatting with an existing one — and
// this sits on a hot path: matchWnbaTeam reads the season for every team
// category across a pool of up to 50 stories, so constructing per call cost
// ~40ms of main-thread time per news load. Reusing it makes that under 1ms.
//
// Declared HERE, above every module-evaluation-time caller, on purpose.
// NEWS_TEAM_FILTERS is computed at import and reaches easternDateParts through
// hasDebuted; a `const` declared further down the file would still be in its
// temporal dead zone at that moment. That failure is not hypothetical — it was
// caught by the season-gating test showing every team's pill in every season,
// because the ReferenceError was swallowed by currentSeason's catch and became
// a fail-open NaN.
const EASTERN_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

// Once we discover which endpoint template works, remember it so future loads
// hit the API exactly once instead of re-probing every candidate. This caches
// the *endpoint path only* — never game/standings data — so integrity is kept.
// Each feed (games, standings) uses its own localStorage key.
const GAMES_ENDPOINT_KEY = 'wnba_working_endpoint';
const STANDINGS_ENDPOINT_KEY = 'wnba_working_standings_endpoint';
const NEWS_ENDPOINT_KEY = 'wnba_working_news_endpoint';

function getWorkingEndpoint(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setWorkingEndpoint(key, template) {
  try {
    localStorage.setItem(key, template);
  } catch {
    // localStorage unavailable — fall back to re-probing next time
  }
}

function clearWorkingEndpoint(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // localStorage unavailable — nothing to clear
  }
}

// ===== RapidAPI rate gate =====
// The plan allows 10 requests/second. Every request that counts against that
// quota goes through probeEndpoints, so one module-scoped token bucket in front
// of its fetch paces the whole app — including the four modules that mount in
// the same tick and the fan-out in RefreshContext.triggerRefresh.
//
// A bucket rather than a fixed delay between requests, because the warm path is
// this app's steady state: once setWorkingEndpoint has cached a working path,
// every later load is 3 requests, forever. Fixed spacing would tax that
// permanent common case to guard against a cold-start burst that happens once
// per browser profile. A bucket lets the first RATE_BURST requests through
// untouched and only starts pacing when a burst actually arrives.
//
// This shapes, it never rejects: a caller with no token waits for one. And it
// gates only the START of a request — the token is spent and never returned, so
// this caps the request RATE, not concurrency. Several slow requests may still
// be in flight at once, which costs nothing against a per-second quota.
//
// Deliberately NOT applied to fetchStatLeaders: it hits site.web.api.espn.com
// with no key and consumes zero RapidAPI quota. Because it never routes through
// probeEndpoints, that exemption is structural rather than a rule to remember.
const RATE_TOKEN_MS = 250; // one token per 250ms → 4 requests/second sustained
const RATE_BURST = 4;      // bucket capacity → up to 4 requests with no delay
// Worst case in any rolling one-second window is a full bucket spent at once
// plus everything minted during the window: RATE_BURST + 1000 / RATE_TOKEN_MS
// = 4 + 4 = 8, inside the plan's 10 with room for network jitter and for the
// fact that RapidAPI counts against fixed second boundaries, not our window.
//
// RATE_BURST matching the per-second refill is also what keeps Refresh feeling
// instant: RefreshButton is disabled while isRefreshing, and RefreshContext
// holds that for a minimum of 1000ms, so consecutive refreshes are at least a
// second apart — exactly long enough to regenerate a full bucket. A warm-cache
// refresh is 3 requests and therefore never waits.
let rateTokens = RATE_BURST;
let rateLastRefill = Date.now();
// Tail of the waiter chain, and the reason this is correct under concurrency:
// without it, the modules arriving in the same tick would all read the same
// token count, all conclude a token was free, and all fire at once. Linking
// each acquisition onto the previous one serializes the check-and-spend and
// makes the queue FIFO.
let rateChain = Promise.resolve();

function refillRateTokens() {
  const now = Date.now();
  const elapsed = now - rateLastRefill;
  // The `> 0` test also absorbs a wall clock that steps backwards (e.g. an NTP
  // correction): tokens simply stop accruing until real time catches up,
  // rather than going negative and stalling every later caller by the jump.
  if (elapsed > 0) {
    rateTokens = Math.min(RATE_BURST, rateTokens + elapsed / RATE_TOKEN_MS);
    rateLastRefill = now;
  }
}

// Resolves when the caller may start a RapidAPI request, spending one token.
// There is no matching release — nothing is held, so nothing can leak.
function acquireRapidApiSlot() {
  const slot = rateChain.then(async () => {
    refillRateTokens();
    if (rateTokens < 1) {
      // Wait only this caller's own deficit. setTimeout never fires early, so
      // after the sleep the refill always brings the balance back to >= 1.
      const waitMs = Math.ceil((1 - rateTokens) * RATE_TOKEN_MS);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      refillRateTokens();
    }
    rateTokens -= 1;
  });
  // The chain IS the queue: a single promise reference rather than a growing
  // array, and each link becomes collectable once it settles. The catch stops a
  // hypothetical rejection from poisoning every waiter behind it.
  rateChain = slot.catch(() => {});
  return slot;
}

// Shared endpoint prober used by both the games and standings fetches. Tries the
// previously-cached endpoint first (single request on the happy path), then the
// remaining candidates. A definitive HTTP error or wrong-shape response *from
// the cached endpoint* invalidates the cache and falls through to the other
// candidates instead of failing outright — so a stale/5xx cached path can always
// recover. Rate limits (429) are always terminal (retrying just burns quota).
// Returns the value produced by `extract(data)` for the first endpoint that
// yields a non-null result.
async function probeEndpoints({ cacheKey, allCandidates, fillTemplate, extract, failPrefix }) {
  const headers = {
    'x-rapidapi-key': API_KEY,
    'x-rapidapi-host': API_HOST,
  };

  const cached = getWorkingEndpoint(cacheKey);
  const candidates = cached
    ? [cached, ...allCandidates.filter(t => t !== cached)]
    : allCandidates;

  let lastError = null;
  for (const template of candidates) {
    const isCached = template === cached;
    const path = fillTemplate(template);
    const url = `https://${API_HOST}${path}`;

    try {
      // Pace RapidAPI request starts — see the rate gate above. Inside the try
      // so it shares the fetch's error handling.
      await acquireRapidApiSlot();
      const response = await fetch(url, { method: 'GET', headers });

      if (response.status === 404) {
        // Wrong path for this API version — try the next candidate.
        lastError = new Error(`404 at ${path}`);
        if (isCached) clearWorkingEndpoint(cacheKey); // stale cache
        continue;
      }
      if (response.status === 429) {
        // Rate limited by RapidAPI — surface a clear, actionable message.
        throw new Error(
          'Rate limit reached (429). The WNBA API is temporarily throttling ' +
            'requests. Please wait a minute and try again.'
        );
      }
      if (!response.ok) {
        // Definitive HTTP error. If it came from the cached endpoint the cache
        // may be stale (e.g. a transient 5xx on the known-good path) — drop it
        // and keep probing the other candidates before giving up.
        const httpError = new Error(
          `API error: ${response.status} ${response.statusText}`
        );
        if (isCached) {
          clearWorkingEndpoint(cacheKey);
          lastError = httpError;
          continue;
        }
        throw httpError;
      }

      const data = await response.json();
      const extracted = extract(data);
      if (extracted === null) {
        // Reached an endpoint but it isn't the payload we expect — try next.
        lastError = new Error(`Unexpected response shape at ${path}`);
        if (isCached) clearWorkingEndpoint(cacheKey);
        continue;
      }

      // Remember the working endpoint so future loads make a single request.
      setWorkingEndpoint(cacheKey, template);
      return extracted;
    } catch (err) {
      lastError = err;
      // Rate limits and (non-cached) HTTP errors are definitive — stop probing.
      // Network errors and wrong-shape responses fall through to the next one.
      if (
        err.message.startsWith('Rate limit') ||
        err.message.startsWith('API error:')
      ) {
        throw err;
      }
    }
  }

  throw new Error(
    `${failPrefix} ${lastError ? lastError.message : 'No endpoint responded.'}`
  );
}

// Canonical team registry — the single source of truth for how every team is
// displayed. `acronym` and `emoji` follow the official 2026 naming conventions.
// `location` + `name` give the full display name (e.g. "Las Vegas" + "Aces").
// `aliases` lists the abbreviations the API may send (e.g. ESPN sends "NY",
// "LA", "CONN"); `match` lets us resolve a team by name if the abbreviation is
// unfamiliar, so a team can never display with the wrong code.
// `debutSeason` is the first season the franchise plays under THIS identity —
// so Connecticut is 2003 (its move from the Orlando Miracle), not 1999, and
// Portland is 2026 (the revival), not the 2000-2002 original. Teams whose debut
// is still in the future are registered here ahead of time but are treated as
// not-yet-existing: see hasDebuted, which keeps them out of news matching
// and out of the filter pills until their season arrives.
const TEAMS = [
  { acronym: 'ATL', emoji: '💭', location: 'Atlanta', name: 'Dream', aliases: ['ATL'], match: ['atlanta', 'dream'], debutSeason: 2008 },
  { acronym: 'CHI', emoji: '🌃', location: 'Chicago', name: 'Sky', aliases: ['CHI'], match: ['chicago', 'sky'], debutSeason: 2006 },
  { acronym: 'CON', emoji: '🌞', location: 'Connecticut', name: 'Sun', aliases: ['CON', 'CONN'], match: ['connecticut', 'sun'], debutSeason: 2003 },
  { acronym: 'IND', emoji: '🌡️', location: 'Indiana', name: 'Fever', aliases: ['IND'], match: ['indiana', 'fever'], debutSeason: 2000 },
  { acronym: 'NYL', emoji: '🗽', location: 'New York', name: 'Liberty', aliases: ['NYL', 'NY'], match: ['new york', 'liberty'], debutSeason: 1997 },
  { acronym: 'TOR', emoji: '🎵', location: 'Toronto', name: 'Tempo', aliases: ['TOR'], match: ['toronto', 'tempo'], debutSeason: 2026 },
  { acronym: 'DAL', emoji: '🪽', location: 'Dallas', name: 'Wings', aliases: ['DAL'], match: ['dallas', 'wings'], debutSeason: 2016 },
  { acronym: 'LAS', emoji: '✨', location: 'Los Angeles', name: 'Sparks', aliases: ['LAS', 'LA'], match: ['los angeles', 'sparks'], debutSeason: 1997 },
  { acronym: 'GSV', emoji: '⚔️', location: 'Golden State', name: 'Valkyries', aliases: ['GSV', 'GS', 'GV'], match: ['golden state', 'valkyries'], debutSeason: 2025 },
  { acronym: 'MIN', emoji: '😼', location: 'Minnesota', name: 'Lynx', aliases: ['MIN'], match: ['minnesota', 'lynx'], debutSeason: 1999 },
  { acronym: 'SEA', emoji: '⛈️', location: 'Seattle', name: 'Storm', aliases: ['SEA'], match: ['seattle', 'storm'], debutSeason: 2000 },
  { acronym: 'PHX', emoji: '🪐', location: 'Phoenix', name: 'Mercury', aliases: ['PHX', 'PHO'], match: ['phoenix', 'mercury'], debutSeason: 1997 },
  { acronym: 'PDX', emoji: '🔥', location: 'Portland', name: 'Fire', aliases: ['PDX', 'POR'], match: ['portland', 'fire'], debutSeason: 2026 },
  { acronym: 'LVA', emoji: '♦️', location: 'Las Vegas', name: 'Aces', aliases: ['LVA', 'LV'], match: ['las vegas', 'aces'], debutSeason: 2018 },
  { acronym: 'WAS', emoji: '🔮', location: 'Washington', name: 'Mystics', aliases: ['WAS', 'WSH'], match: ['washington', 'mystics'], debutSeason: 1998 },

  // ===== Future expansion, registered ahead of their debut =====
  // Each `aliases` list leads with the team's own acronym, as every entry above
  // does. That is load-bearing, not decoration: resolveTeam's first pass is an
  // exact alias lookup, and a standings entry can arrive carrying an
  // abbreviation and no usable name at all. Without the acronym in its own
  // alias list such an entry falls past every pass to the '???'/🏀 fallback.
  // Appended rather than interleaved: resolveTeam returns the FIRST match across
  // its three passes, so keeping these last guarantees resolution of the teams
  // above is unchanged. Pill order is unaffected either way — NEWS_TEAM_FILTERS
  // sorts by acronym. None of these carries a TEAM_COLORS entry yet, so they
  // render with DEFAULT_COLORS until colors are added in a later pass.
  //
  // Houston is the Connecticut Sun relocating. Both entries deliberately coexist
  // until the move completes; they share no alias and no match keyword, so
  // neither can shadow the other.
  { acronym: 'HOU', emoji: '☄️', location: 'Houston', name: 'Comets', aliases: ['HOU', 'HSC', 'HTN', 'HSN', 'COM'], match: ['houston', 'comets'], debutSeason: 2027 },
  { acronym: 'CLE', emoji: '🧜🏾‍♀️', location: 'Cleveland', name: 'Sirens', aliases: ['CLE', 'CLS', 'CVD'], match: ['cleveland', 'sirens'], debutSeason: 2028 },
  // Detroit and Philadelphia have no OFFICIALLY announced name yet — Shock (a
  // revival of the 1998-2009 franchise) and Belles are the working assumptions,
  // and both should be reconfirmed before their debut.
  //
  // The names still earn their place in `match` today, because a city on its own
  // cannot identify a WNBA team: a one-element list makes `every` a bare
  // substring test, so ['detroit'] would tag "Detroit Pistons" and
  // ['philadelphia'] would tag "Philadelphia 76ers" — the exact NBA crossover
  // case matchWnbaTeam exists to reject. Two keywords close that for the news
  // matcher in any season.
  //
  // It does NOT close it for resolveTeam, whose first pass is an exact alias
  // lookup and whose third uses `some`, so one keyword is enough there. PHI is
  // both an alias here and the 76ers' code, so an NBA payload reaching
  // resolveTeam would resolve to this entry. That stays latent only because all
  // three of its callers are fed WNBA-scoped endpoints — it is not gated, and
  // should not be mistaken for gated.
  { acronym: 'DET', emoji: '⚡️', location: 'Detroit', name: 'Shock', aliases: ['DET', 'DTR', 'DRT'], match: ['detroit', 'shock'], debutSeason: 2029 },
  { acronym: 'PHL', emoji: '🔔', location: 'Philadelphia', name: 'Belles', aliases: ['PHL', 'PHILLY', 'PHI'], match: ['philadelphia', 'belles'], debutSeason: 2030 },
];

// Whether a team is playing yet.
//
// Both guards are Number.isFinite rather than typeof, and that distinction is
// the whole point: typeof NaN === 'number', so a typeof test let NaN fall
// through to `NaN <= season`, which is false, hiding the team forever with no
// error — precisely the silent disappearance this default exists to prevent.
// The mirror-image failure is a string: '2027' is not typeof 'number', so a
// typeof test would read it as already active.
//
// Both unusable-value cases fail OPEN. An entry with no usable debutSeason, or
// an unreadable clock, shows the team — the behaviour before this field
// existed. Failing closed would silently empty the whole filter menu instead.
function hasDebuted(team, season = currentSeason()) {
  if (!Number.isFinite(team.debutSeason)) return true;
  if (!Number.isFinite(season)) return true;
  return team.debutSeason <= season;
}

// The calendar year in US Eastern time — the same clock the games and standings
// fetches key off, so a gate opens on Jan 1 rather than at tip-off. That is a
// few months early for a WNBA season, and deliberately consistent with the rest
// of this file rather than a second notion of "current season".
//
// Guarded because this is now called during module evaluation (NEWS_TEAM_FILTERS
// below), not only inside async fetches wrapped by a component's error state.
// Intl.DateTimeFormat throws on a runtime without IANA tz data, and an
// unguarded throw here would take down the entire app rather than one module.
function currentSeason() {
  try {
    return Number(easternDateParts().Y);
  } catch (err) {
    // Fails open via hasDebuted, but never silently: a swallowed error here is
    // indistinguishable from correct behaviour except that every gate opens.
    console.warn('Could not read the current season; showing all teams.', err);
    return NaN;
  }
}

// Resolve an API team object to its canonical registry entry
// ({ acronym, emoji, location, name, ... }). Order: exact abbreviation alias ->
// all name keywords -> any name keyword -> safe fallback (show the raw
// abbreviation rather than break; location/name absent on the fallback).
function resolveTeam(apiTeam) {
  const rawAbbr = (apiTeam?.abbreviation || '').toUpperCase();
  const name = (apiTeam?.displayName || apiTeam?.shortDisplayName || apiTeam?.name || apiTeam?.location || '').toLowerCase();

  const byAlias = TEAMS.find(t => t.aliases.includes(rawAbbr));
  if (byAlias) return byAlias;

  const byFullName = TEAMS.find(t => t.match.every(kw => name.includes(kw)));
  if (byFullName) return byFullName;

  const byAnyName = TEAMS.find(t => t.match.some(kw => name.includes(kw)));
  if (byAnyName) return byAnyName;

  return { acronym: rawAbbr || '???', emoji: '🏀' };
}

// Per-team colors: acronym -> { primary, secondary }. Single source of truth
// for game-cell tints — change any team's colors with a one-line edit here.
const TEAM_COLORS = {
  ATL: { primary: '#E03A3E', secondary: '#001A57' }, // Atlanta Dream
  CHI: { primary: '#418FDE', secondary: '#FFD100' }, // Chicago Sky
  CON: { primary: '#0A2240', secondary: '#FF6900' }, // Connecticut Sun
  IND: { primary: '#002D62', secondary: '#E03A3E' }, // Indiana Fever
  NYL: { primary: '#6ECEB2', secondary: '#000000' }, // New York Liberty
  TOR: { primary: '#4D2357', secondary: '#B0CDE9' }, // Toronto Tempo
  DAL: { primary: '#002B5C', secondary: '#C4D600' }, // Dallas Wings
  LAS: { primary: '#552583', secondary: '#FDB927' }, // Los Angeles Sparks
  GSV: { primary: '#5A1E96', secondary: '#000000' }, // Golden State Valkyries
  MIN: { primary: '#236192', secondary: '#78BE21' }, // Minnesota Lynx
  SEA: { primary: '#2C5234', secondary: '#FEE11A' }, // Seattle Storm
  PHX: { primary: '#201747', secondary: '#E56020' }, // Phoenix Mercury
  PDX: { primary: '#E5ACB6', secondary: '#E5E5E5' }, // Portland Fire
  LVA: { primary: '#000000', secondary: '#C8102E' }, // Las Vegas Aces
  WAS: { primary: '#002B5C', secondary: '#E03A3E' }, // Washington Mystics
};

const DEFAULT_COLORS = { primary: '#6b6375', secondary: '#c4ced3' };

export async function fetchTodaysGames() {
  if (!API_KEY) {
    throw new Error('RapidAPI key not configured. Add VITE_RAPIDAPI_KEY.');
  }

  // Compute "today" in US Eastern time, since WNBA scheduling is ET-based.
  const { Y, M, D } = easternDateParts();

  const events = await probeEndpoints({
    cacheKey: GAMES_ENDPOINT_KEY,
    allCandidates: ENDPOINT_CANDIDATES,
    fillTemplate: t => t.replace('{Y}', Y).replace('{M}', M).replace('{D}', D),
    extract: extractEvents,
    failPrefix: 'Could not load games.',
  });

  const games = events
    .map(normalizeGame)
    .filter(Boolean)
    .sort((a, b) => new Date(a.tipOffTime) - new Date(b.tipOffTime));

  return {
    games,
    fetchedAt: new Date().toISOString(),
    source: 'wnba-api (ESPN)',
  };
}

// ===== Standings =====
// Fetches the league standings (single table; top 8 make the playoffs). Mirrors
// the games fetch: probes candidate endpoints, caches the working path, and
// reads every displayed value straight from the API — nothing is computed.
export async function fetchStandings() {
  if (!API_KEY) {
    throw new Error('RapidAPI key not configured. Add VITE_RAPIDAPI_KEY.');
  }

  // Standings are keyed by season year; use the current US Eastern year.
  const { Y } = easternDateParts();

  const entries = await probeEndpoints({
    cacheKey: STANDINGS_ENDPOINT_KEY,
    allCandidates: STANDINGS_ENDPOINT_CANDIDATES,
    fillTemplate: t => t.replace('{Y}', Y),
    extract: extractStandingsEntries,
    failPrefix: 'Could not load standings.',
  });

  // Order by the API's playoff seed (defensive — the API already returns this
  // order), keeping any seedless entries last in their original order. Then the
  // displayed rank is assigned by final position, so ranks are always a
  // contiguous 1..N with no duplicates or gaps even if seeds tie or are missing.
  const standings = entries.map(normalizeStanding).filter(Boolean);
  standings.sort(bySeed);
  standings.forEach((row, i) => {
    row.rank = i + 1;
    row.isPlayoff = i < 8; // top 8 qualify for the playoffs
    delete row.seed;
  });

  return {
    standings,
    fetchedAt: new Date().toISOString(),
    source: 'wnba-api (ESPN)',
  };
}

// Sort comparator by playoff seed ascending; entries without a seed sort last.
function bySeed(a, b) {
  if (a.seed == null && b.seed == null) return 0;
  if (a.seed == null) return 1;
  if (b.seed == null) return -1;
  return a.seed - b.seed;
}

// Returns the standings entries array, or null if the response isn't standings.
function extractStandingsEntries(data) {
  if (!data || typeof data !== 'object') return null;
  const entries = data.standings?.entries;
  return Array.isArray(entries) ? entries : null;
}

// Find a stat object in an entry's stats array by its ESPN `type`.
function getStat(stats, type) {
  if (!Array.isArray(stats)) return null;
  return stats.find(s => s?.type === type) || null;
}

// Normalize one standings entry. Every value is read from the API; a missing
// stat becomes null (rendered as "—" by the UI) — never computed locally. The
// raw playoff `seed` is returned for ordering; the displayed `rank`/`isPlayoff`
// are assigned by final sorted position in fetchStandings.
function normalizeStanding(entry) {
  if (!entry?.team?.abbreviation) return null;
  const stats = entry.stats;

  const seedStat = getStat(stats, 'playoffseed');
  const winsStat = getStat(stats, 'wins');
  const lossesStat = getStat(stats, 'losses');
  const pctStat = getStat(stats, 'winpercent');
  const gbStat = getStat(stats, 'gamesbehind');
  const streakStat = getStat(stats, 'streak');

  return {
    seed: Number.isFinite(seedStat?.value) ? seedStat.value : null,
    team: buildStandingTeam(entry.team),
    wins: statText(winsStat),
    losses: statText(lossesStat),
    // Format the API's win% to the conventional .XXX (3 decimals, no leading
    // zero); a perfect 1.000 keeps its leading digit. Fall back to the API's
    // own displayValue if a numeric value isn't present.
    pct: Number.isFinite(pctStat?.value)
      ? pctStat.value.toFixed(3).replace(/^0\./, '.')
      : (pctStat?.displayValue ?? null),
    gamesBehind: statText(gbStat),
    streak: statText(streakStat),
  };
}

// A stat's text: prefer the API's displayValue, fall back to its numeric value,
// else null (rendered as "—"). Keeps every field's fallback logic consistent.
function statText(stat) {
  if (!stat) return null;
  if (stat.displayValue != null) return stat.displayValue;
  if (stat.value != null) return String(stat.value);
  return null;
}

// Build a standings team object (canonical acronym + emoji + colors), reusing
// the same resolution + color map as the games module.
function buildStandingTeam(apiTeam) {
  const { acronym, emoji } = resolveTeam(apiTeam);
  return {
    abbreviation: acronym,
    emoji,
    colors: TEAM_COLORS[acronym] || DEFAULT_COLORS,
  };
}

// ===== Stat Leaders =====
// Fetches the per-game statistical leaders (top players) for a stat. Data comes
// from ESPN's public `statistics/byathlete` feed — a key-less GET on a second
// host, so it consumes ZERO RapidAPI quota. The feed returns athletes already
// ranked by the requested stat, so we read every value straight from the API and
// simply slice the top three — nothing is computed locally.
const ESPN_STATS_HOST = 'site.web.api.espn.com';

// Each leaderboard is defined by which ESPN category/stat it reads and the label
// we show. `sort` is the feed's sort param. Only `points` is surfaced in the UI
// this release; the other four are ready for the upcoming tabs (RPG/APG/SPG/BPG).
const LEADER_STATS = {
  points: { sort: 'offensive.avgPoints', category: 'offensive', stat: 'avgPoints', label: 'PPG' },
  rebounds: { sort: 'general.avgRebounds', category: 'general', stat: 'avgRebounds', label: 'RPG' },
  assists: { sort: 'offensive.avgAssists', category: 'offensive', stat: 'avgAssists', label: 'APG' },
  steals: { sort: 'defensive.avgSteals', category: 'defensive', stat: 'avgSteals', label: 'SPG' },
  blocks: { sort: 'defensive.avgBlocks', category: 'defensive', stat: 'avgBlocks', label: 'BPG' },
};

// Ordered tab list for the Stats Leaders switcher — the single source of truth
// for tab order + labels. Each key maps into LEADER_STATS above.
export const STAT_LEADER_TABS = [
  { key: 'points', label: 'PPG' },
  { key: 'rebounds', label: 'RPG' },
  { key: 'assists', label: 'APG' },
  { key: 'steals', label: 'SPG' },
  { key: 'blocks', label: 'BPG' },
];

// Fetch the top-3 leaders for a stat (defaults to points → PPG).
export async function fetchStatLeaders(statKey = 'points') {
  const config = LEADER_STATS[statKey];
  if (!config) throw new Error(`Unknown stat leaderboard: ${statKey}`);

  // Season year in US Eastern time (matches the standings/games season logic).
  const { Y } = easternDateParts();
  const url =
    `https://${ESPN_STATS_HOST}/apis/common/v3/sports/basketball/wnba/statistics/byathlete` +
    `?sort=${config.sort}:desc&limit=10&season=${Y}&seasontype=2`;

  let response;
  try {
    response = await fetch(url, { method: 'GET' });
  } catch {
    // Network error or CORS block — surface an actionable message.
    throw new Error('Could not reach the stats service. Check your connection and try again.');
  }
  if (!response.ok) {
    throw new Error(`Could not load stat leaders. API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const athletes = Array.isArray(data?.athletes) ? data.athletes : null;
  if (!athletes) {
    throw new Error('Could not load stat leaders. Unexpected response shape.');
  }

  // Resolve the stat's column index once from the response's category metadata
  // (read by name, never hardcoded), then normalize each athlete against it.
  const statIndex = findStatIndex(data.categories, config);
  const leaders = athletes
    .map(entry => normalizeLeader(entry, config, statIndex))
    .filter(Boolean)
    .slice(0, 3);
  // Assign rank AFTER filtering/slicing so a dropped athlete (missing id) can't
  // leave a gap in the 1..3 ranks that drive the medal emojis.
  leaders.forEach((row, i) => {
    row.rank = i + 1;
  });

  return {
    leaders,
    statKey,
    statLabel: config.label,
    fetchedAt: new Date().toISOString(),
    source: 'ESPN',
  };
}

// Find a stat's position within its category using the response's top-level
// `categories` metadata (each category lists its stats in `names`). Returns -1
// if the metadata is missing the stat.
function findStatIndex(metaCategories, config) {
  if (!Array.isArray(metaCategories)) return -1;
  const cat = metaCategories.find(c => c?.name === config.category);
  if (!cat || !Array.isArray(cat.names)) return -1;
  return cat.names.indexOf(config.stat);
}

// Normalize one ranked athlete entry. Every value is read from the API; the stat
// value comes from the athlete's matching category totals/values at `statIndex`.
function normalizeLeader(entry, config, statIndex) {
  const a = entry?.athlete;
  if (!a?.id) return null;

  const cat = Array.isArray(entry.categories)
    ? entry.categories.find(c => c?.name === config.category)
    : null;
  const statDisplay =
    statIndex >= 0 && cat && Array.isArray(cat.totals) ? cat.totals[statIndex] ?? null : null;

  return {
    // rank is assigned by fetchStatLeaders after filtering/slicing.
    player: {
      name: a.displayName || [a.firstName, a.lastName].filter(Boolean).join(' ') || 'Unknown',
      // ESPN's WNBA positions are coarse (G/F/C), shown verbatim; null hides it.
      position: a.position?.abbreviation || null,
      athleteId: a.id,
      headshotUrl: a.headshot?.href || null,
    },
    statDisplay,
    team: buildLeaderTeam(a),
  };
}

// Build a leader's team object (emoji + full location/name + colors) from the
// athlete's ESPN team fields, reusing the canonical registry via resolveTeam.
function buildLeaderTeam(athlete) {
  const abbreviation = athlete?.teamShortName || athlete?.teams?.[0]?.abbreviation || '';
  const espnName = athlete?.teamName || athlete?.teams?.[0]?.name || '';
  const resolved = resolveTeam({ abbreviation, displayName: espnName });
  return {
    abbreviation: resolved.acronym,
    emoji: resolved.emoji,
    location: resolved.location || '',
    name: resolved.name || espnName || '',
    colors: TEAM_COLORS[resolved.acronym] || DEFAULT_COLORS,
  };
}

// ===== League News =====
// Fetches recent WNBA stories. The feed is a rolling window of recent news, so
// we pull one deep pool per load and let the UI page (20 at a time) and filter
// by team entirely client-side — that keeps the module to a single RapidAPI
// request per load/refresh no matter how many times "Load More" is pressed.
//
// How much we ASK for, which is not how much we get. Measured against the live
// API on 2026-08-23: `limit` is honoured below the server's own ceiling of 50
// (limit=25 returned exactly 25) and clamped to 50 above it (limit=150 returned
// 50). So this is deliberately set past that ceiling — we take everything on
// offer, and if the ceiling is ever raised the extra arrives without a code
// change. Requesting more costs nothing: it's the same single request either way.
//
// 50 stories is roughly the last four days of coverage (~13/day), which is why
// LeagueNews's MAX_VISIBLE of 60 never binds in practice. That's intentional:
// MAX_VISIBLE bounds how many rows we'll render, the cap bounds how many exist,
// and the UI already handles supply < ceiling by hiding "Load More" once
// everything is shown.
const NEWS_POOL_REQUEST = 150;

// ESPN serves its images from this CDN, which also hosts a resize service.
const ESPN_CDN_ORIGIN = 'https://a.espncdn.com';
// Thumbnails render at 72x48 CSS px; 200 covers high-DPI displays.
const THUMB_WIDTH = 200;

export async function fetchLeagueNews() {
  if (!API_KEY) {
    throw new Error('RapidAPI key not configured. Add VITE_RAPIDAPI_KEY.');
  }

  const articles = await probeEndpoints({
    cacheKey: NEWS_ENDPOINT_KEY,
    allCandidates: NEWS_ENDPOINT_CANDIDATES,
    fillTemplate: t => t.replace('{N}', String(NEWS_POOL_REQUEST)),
    extract: extractArticles,
    failPrefix: 'Could not load league news.',
  });

  // Normalize and drop unusable items. Ordering newest-first is the only thing
  // computed here — every displayed value is read straight from the API.
  const normalized = articles.map(normalizeStory).filter(Boolean);

  // Sort BEFORE de-duping: the feed occasionally repeats a link, and its order
  // isn't chronological, so de-duping first would keep whichever copy happened
  // to be listed first rather than the most recently updated one.
  normalized.sort(byPublishedDesc);

  const seen = new Set();
  const stories = normalized.filter(story => {
    if (seen.has(story.id)) return false;
    seen.add(story.id);
    return true;
  });

  return {
    stories,
    fetchedAt: new Date().toISOString(),
    source: 'wnba-api (ESPN)',
  };
}

// Newest first; entries with a missing/unparseable date sort last rather than
// jumping to the top of the list.
function byPublishedDesc(a, b) {
  const ta = Date.parse(a.published);
  const tb = Date.parse(b.published);
  if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
  if (Number.isNaN(ta)) return 1;
  if (Number.isNaN(tb)) return -1;
  return tb - ta;
}

// Returns the story array from a news payload, or null if the response doesn't
// look like news. The API returns a bare array; `{ articles: [...] }` is
// accepted as a defensive variant. Requiring at least one recognizable story
// means a wrong-but-valid endpoint (e.g. a scoreboard) is rejected so probing
// continues to the next candidate.
function extractArticles(data) {
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.articles)
      ? data.articles
      : null;
  if (!list) return null;
  // An empty feed is a valid answer on a quiet news day, not a wrong endpoint.
  // Rejecting it would make probeEndpoints clear the cached path and surface an
  // error, when the module has a "No stories available" state for exactly this.
  if (list.length === 0) return list;
  return list.some(item => item?.headline && item?.link) ? list : null;
}

// Normalize one story. Returns null unless it has the two fields the row can't
// render without (a headline to show and a link to open).
function normalizeStory(item) {
  const headline = typeof item?.headline === 'string' ? item.headline.trim() : '';
  const link = typeof item?.link === 'string' ? item.link.trim() : '';
  if (!headline || !link) return null;

  const description = typeof item.description === 'string' ? item.description.trim() : '';

  return {
    // The link is unique per story, so it doubles as the React key.
    id: link,
    headline,
    // Video clips routinely repeat the headline verbatim as the description.
    // Printing the same sentence twice in a row reads as a rendering bug, so the
    // duplicate is dropped and the row shows the headline alone.
    description: isSameText(description, headline) ? '' : description,
    link,
    published: item.published || item.lastModified || null,
    // Video clips live under /video/ on espn.com; everything else (feature
    // stories, game recaps) is an article.
    isVideo: link.includes('/video/'),
    thumbnailUrl: buildThumbnailUrl(item.images),
    teams: extractStoryTeams(item.categories),
  };
}

// Compare two strings ignoring case and trailing punctuation, so a description
// that only differs from the headline by a full stop still counts as a repeat.
function isSameText(a, b) {
  const norm = s => s.toLowerCase().replace(/[.\s]+$/, '');
  return Boolean(a) && norm(a) === norm(b);
}

// Pick a thumbnail and normalize its size. The feed's raw photos arrive in
// several native sizes (600x400 3:2, 1296x729 16:9, ...), so rather than pick
// between them we route the path through ESPN's own resize service to get a
// consistent width regardless of the source image.
function buildThumbnailUrl(images) {
  if (!Array.isArray(images)) return null;

  const urls = images
    .map(img => (typeof img === 'string' ? img : img?.url || img?.href))
    .filter(url => typeof url === 'string' && url);
  if (urls.length === 0) return null;

  const chosen = pickImageUrl(urls);

  // Already a resize-service URL — don't double-wrap it, but do re-assert our
  // width, since these arrive carrying the source's own (e.g. &w=1296).
  if (chosen.includes('/combiner/i?')) return `${chosen}&w=${THUMB_WIDTH}`;

  const path = cdnPath(chosen);
  if (path) return `${ESPN_CDN_ORIGIN}/combiner/i?img=${encodeImgPath(path)}&w=${THUMB_WIDTH}`;
  return chosen;
}

// The path of a photo-CDN URL, or null if it isn't on that host. Matched by
// pattern rather than a plain prefix test because the feed is inconsistent about
// protocol — both game-recap links in the sample are plain http:// — and
// protocol-relative URLs are common on ESPN. Missing those meant skipping the
// resize service, and on an https:// dashboard an http:// image is blocked
// outright as mixed content.
function cdnPath(url) {
  const match = url.match(/^(?:https?:)?\/\/a\.espncdn\.com(\/.*)$/);
  return match ? match[1] : null;
}

// Escape only what would break the query string. `/` is deliberately left raw:
// that's the form ESPN's own combiner URLs use. Stitcher paths carry a
// `?templateId=...` which would otherwise split the img param in two and yield
// a request the combiner can't resolve.
function encodeImgPath(path) {
  return path.replace(/[?#&%\s]/g, char => encodeURIComponent(char));
}

// Choose which of a story's images to show. Items carry very different image
// sets: features have an editorial photo, video clips only a motion still, and
// game recaps only ESPN's "stitcher" template art in a dozen variants — the
// first of which is an Apple Watch face that reads as a tiny crop in a list row.
function pickImageUrl(urls) {
  // Drop watch faces up front so no later branch can select one. This filter
  // used to sit in the last branch, where the photo-CDN check short-circuited
  // past it — so a story whose template art happened to be CDN-hosted would
  // pick the Apple Watch crop the guard exists to avoid.
  const withoutWatch = urls.filter(url => !url.includes('applewatch'));
  const candidates = withoutWatch.length ? withoutWatch : urls;

  // A real editorial photo is always the best thumbnail.
  const photo = candidates.find(url => url.includes('/photo/'));
  if (photo) return photo;

  // Anything else on the photo CDN (the video/motion still) can still go
  // through the resize service, so prefer it over templated art.
  const onPhotoCdn = candidates.find(url => cdnPath(url));
  if (onPhotoCdn) return onPhotoCdn;

  // Template art only: take the standard 16x9 variant.
  return candidates.find(url => url.includes('16x9')) || candidates[0];
}

// Canonical acronyms of every WNBA team the story is tagged with, in the order
// the API lists them. Drives the team filter.
function extractStoryTeams(categories) {
  if (!Array.isArray(categories)) return [];

  const acronyms = [];
  for (const cat of categories) {
    if (cat?.type !== 'team') continue;
    const team = matchWnbaTeam(cat.description);
    if (team && !acronyms.includes(team.acronym)) acronyms.push(team.acronym);
  }
  return acronyms;
}

// Strict team lookup by full display name (e.g. "Dallas Wings"). Requires EVERY
// registry keyword to be present and returns null when nothing matches —
// deliberately unlike resolveTeam, whose any-keyword and '???' fallbacks exist
// so a game cell always renders something. News categories include non-WNBA
// teams (the sample feed carried "Philadelphia 76ers" from an NBA crossover
// clip), and a loose match would file stories under a team never mentioned.
function matchWnbaTeam(description) {
  const name = String(description || '').toLowerCase();
  if (!name) return null;
  // Teams that haven't debuted are skipped: they cannot legitimately appear in
  // the feed yet, so any match against one would be a false positive by
  // definition.
  const season = currentSeason();
  return TEAMS.find(t => hasDebuted(t, season) && t.match.every(kw => name.includes(kw))) || null;
}

// Team filter chips for the League News module — derived from the canonical
// registry (never retyped) and ordered alphabetically by acronym so the grid is
// predictable to scan. `.filter()` copies first, so TEAMS itself is never sorted.
//
// Teams that haven't debuted are left out: their pill could only ever return
// "No stories match this filter" until the team exists. Each appears on its own
// schedule with no code change.
//
// Evaluated once at module load, unlike matchWnbaTeam which re-reads the clock
// per call. The two can therefore disagree for one page-session if a tab is
// left open across New Year into a debut year: stories would be tagged for the
// new team while its pill is still absent. Nothing renders story.teams directly
// — it is only a filter predicate — so the visible effect is a missing pill
// until reload, once a year, and not worth engineering around.
export const NEWS_TEAM_FILTERS = TEAMS.filter(t => hasDebuted(t))
  .map(({ acronym, emoji }) => ({ acronym, emoji }))
  .sort((a, b) => a.acronym.localeCompare(b.acronym));

// Returns the events array from a scoreboard payload, or null if the response
// doesn't look like a scoreboard.
function extractEvents(data) {
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data.events)) return data.events;
  // Some variants nest the payload one level deeper.
  if (data.scoreboard && Array.isArray(data.scoreboard.events)) {
    return data.scoreboard.events;
  }
  return null;
}

function normalizeGame(event) {
  const competition = event?.competitions?.[0];
  const competitors = competition?.competitors;
  if (!Array.isArray(competitors) || competitors.length < 2) return null;

  const home = competitors.find(c => c.homeAway === 'home') || competitors[0];
  const away = competitors.find(c => c.homeAway === 'away') || competitors[1];
  if (!home?.team?.abbreviation || !away?.team?.abbreviation) return null;

  const tipOffTime = competition.date || event.date;
  if (!tipOffTime) return null;

  return {
    id: event.id || `${tipOffTime}-${away.team.abbreviation}-${home.team.abbreviation}`,
    homeTeam: buildTeam(home),
    awayTeam: buildTeam(away),
    tipOffTime,
    broadcastChannel: extractBroadcast(competition),
    status: competition.status?.type?.shortDetail || event.status?.type?.shortDetail || 'Scheduled',
  };
}

function buildTeam(competitor) {
  const { acronym, emoji } = resolveTeam(competitor.team);
  return {
    abbreviation: acronym,
    name: competitor.team.displayName || competitor.team.name || acronym,
    emoji,
    record: extractRecord(competitor),
    colors: TEAM_COLORS[acronym] || DEFAULT_COLORS,
  };
}

// Season record — prefer the overall ("total") record, e.g. "12-4".
function extractRecord(competitor) {
  const records = competitor.records;
  if (!Array.isArray(records) || records.length === 0) return null;
  const total =
    records.find(r => r.type === 'total' || r.name === 'overall') || records[0];
  return total?.summary || null;
}

// TV network — national broadcast preferred, then geo broadcast.
function extractBroadcast(competition) {
  const broadcasts = competition.broadcasts;
  if (Array.isArray(broadcasts) && broadcasts.length > 0) {
    const names = broadcasts[0].names || broadcasts[0].media?.shortName;
    if (Array.isArray(names) && names.length > 0) return names.join('/');
    if (typeof names === 'string') return names;
  }
  const geo = competition.geoBroadcasts;
  if (Array.isArray(geo) && geo.length > 0) {
    const name = geo[0].media?.shortName || geo[0].media?.callLetters;
    if (name) return name;
  }
  return 'TBD';
}

// Date parts (zero-padded) for "today" in US Eastern time.
//
function easternDateParts() {
  const parts = Object.fromEntries(
    EASTERN_DATE_FORMAT.formatToParts(new Date()).map(p => [p.type, p.value])
  );
  return { Y: parts.year, M: parts.month, D: parts.day };
}

export function formatTimeEDT(isoString) {
  const date = new Date(isoString);
  if (isNaN(date)) return 'TBD';
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/New_York',
    hour12: true,
  });
}

export function formatLastUpdated(isoString) {
  const date = new Date(isoString);
  const diffMins = Math.floor((Date.now() - date.getTime()) / 60000);

  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
