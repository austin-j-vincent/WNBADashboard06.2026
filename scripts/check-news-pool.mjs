#!/usr/bin/env node
//
// Answers one question the mocked test harnesses can't: what does the live
// RapidAPI news feed actually return for `limit=150`, and is the module's
// 60-story ceiling (MAX_VISIBLE in src/components/LeagueNews.jsx) reachable?
//
// Standalone on purpose — it does NOT import src/services/wnbaApi.js, because
// that module reads import.meta.env and won't run outside Vite. The counting
// below mirrors that file's logic; where it does, the source is cited.
//
// Costs exactly ONE request against your monthly quota.
//
//   node scripts/check-news-pool.mjs          # limit=150, matching NEWS_POOL_SIZE
//   node scripts/check-news-pool.mjs 250      # try a different limit
//
import { readFileSync } from 'node:fs';

const LIMIT = Number(process.argv[2] ?? 150);
if (!Number.isFinite(LIMIT) || LIMIT < 1) {
  console.error(`Not a usable limit: ${process.argv[2]}`);
  process.exit(1);
}

// Prefer a real environment variable; otherwise read .env, which is gitignored.
function readEnv(name) {
  if (process.env[name]) return process.env[name];
  try {
    for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m && m[1] === name) return m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // no .env file — fall through to the error below
  }
  return null;
}

const key = readEnv('VITE_RAPIDAPI_KEY');
const host = readEnv('VITE_RAPIDAPI_HOST') || 'wnba-api.p.rapidapi.com';

if (!key || key === 'your_rapidapi_key_here') {
  console.error(
    'No API key found.\n\n' +
    '  cp .env.example .env\n' +
    '  # then put your RapidAPI key in VITE_RAPIDAPI_KEY\n'
  );
  process.exit(1);
}

const url = `https://${host}/wnba-news?limit=${LIMIT}`;
console.log(`GET ${url}\n`);

let res;
try {
  res = await fetch(url, {
    headers: { 'x-rapidapi-key': key, 'x-rapidapi-host': host },
  });
} catch (err) {
  console.error(`Request failed before reaching the API: ${err.message}`);
  process.exit(1);
}

if (!res.ok) {
  console.error(`HTTP ${res.status} ${res.statusText}`);
  if (res.status === 429) console.error('Rate limited or monthly quota exhausted.');
  console.error((await res.text()).slice(0, 400));
  process.exit(1);
}

const data = await res.json();

// Shape check mirrors extractArticles (wnbaApi.js): a bare array, with
// { articles: [...] } accepted as a defensive variant.
const shape = Array.isArray(data)
  ? 'bare array'
  : Array.isArray(data?.articles)
    ? '{ articles: [...] }'
    : 'UNRECOGNISED';
const list = Array.isArray(data) ? data : Array.isArray(data?.articles) ? data.articles : null;

if (!list) {
  console.error(`Unrecognised payload shape. Top-level keys: ${Object.keys(data ?? {}).join(', ')}`);
  process.exit(1);
}

// normalizeStory drops anything without BOTH a headline and a link.
const usable = list.filter(i => typeof i?.headline === 'string' && i.headline.trim() &&
                                typeof i?.link === 'string' && i.link.trim());
// The link doubles as the React key and the de-dupe identity. Sort newest-first
// BEFORE de-duping, as fetchLeagueNews does: the feed repeats a link now and
// then and isn't in chronological order, so de-duping first would keep whichever
// copy happened to be listed first rather than the most recent one.
const ts = i => { const t = Date.parse(i.published || i.lastModified || ''); return Number.isFinite(t) ? t : -Infinity; };
const unique = [...new Map(
  [...usable].sort((a, b) => ts(b) - ts(a)).map(i => [i.link.trim(), i])
).values()];

const videos = unique.filter(i => i.link.includes('/video/')).length;
const withImage = unique.filter(i => Array.isArray(i.images) && i.images.length > 0).length;
const withDesc = unique.filter(i => typeof i.description === 'string' && i.description.trim()).length;

const dates = unique
  .map(i => Date.parse(i.published || i.lastModified || ''))
  .filter(Number.isFinite)
  .sort((a, b) => a - b);
const span = dates.length
  ? `${new Date(dates[0]).toISOString().slice(0, 16)}Z .. ${new Date(dates.at(-1)).toISOString().slice(0, 16)}Z`
  : 'no parseable dates';
const days = dates.length ? ((dates.at(-1) - dates[0]) / 86_400_000).toFixed(1) : '?';

const MAX_VISIBLE = 60;
const PAGE_SIZE = 20;
const reachable = Math.min(unique.length, MAX_VISIBLE);
const pages = Math.ceil(reachable / PAGE_SIZE);

console.log('--- paste everything below this line back to Claude ---');
console.log(`requested limit      : ${LIMIT}`);
console.log(`http status          : ${res.status}`);
console.log(`payload shape        : ${shape}`);
console.log(`raw items returned   : ${list.length}${list.length < LIMIT ? `  (API capped below the requested ${LIMIT})` : ''}`);
console.log(`usable (headline+link): ${usable.length}`);
console.log(`unique by link       : ${unique.length}`);
console.log(`  with a description : ${withDesc}`);
console.log(`  with image data    : ${withImage}`);
console.log(`  videos / articles  : ${videos} / ${unique.length - videos}`);
console.log(`published range      : ${span}  (${days} days)`);
console.log(`--`);
console.log(`stories the UI can show : ${reachable} (ceiling is MAX_VISIBLE=${MAX_VISIBLE})`);
console.log(`"Load More" presses     : ${Math.max(0, pages - 1)}`);
console.log(`60-story ceiling reached: ${unique.length >= MAX_VISIBLE ? 'YES' : `NO — only ${unique.length} available`}`);
console.log('--- end ---');
