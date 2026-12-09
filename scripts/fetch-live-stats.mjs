#!/usr/bin/env node
// fetch-live-stats.mjs
// Build-time data fetcher. Pulls a curated handful of numbers from
// Strava and snapshots them to src/data/live-stats.json.
// The site reads that JSON statically at SSG time — no client-side
// API calls, no tokens in the browser.
//
// Failure mode is intentionally soft: if any env var is missing or
// any HTTP call fails, we DO NOT overwrite the existing JSON. The
// previous successful snapshot keeps shipping. The build never fails
// because the API was rate-limited at 04:00.

import { promises as fs } from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.cwd(), 'src/data/live-stats.json');

// ── Strava ────────────────────────────────────────────────────────────
const STRAVA_CLIENT_ID     = process.env.STRAVA_CLIENT_ID;
const STRAVA_CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET;
const STRAVA_REFRESH_TOKEN = process.env.STRAVA_REFRESH_TOKEN;

async function refreshStravaAccessToken() {
  const r = await fetch('https://www.strava.com/api/v3/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id:     STRAVA_CLIENT_ID,
      client_secret: STRAVA_CLIENT_SECRET,
      refresh_token: STRAVA_REFRESH_TOKEN,
      grant_type:    'refresh_token',
    }),
  });
  if (!r.ok) throw new Error(`Strava token refresh failed: ${r.status} ${await r.text()}`);
  const j = await r.json();
  return j.access_token;
}

async function fetchAllStravaActivities(token, afterEpoch) {
  // Strava paginates at 200 per page. Walk until we get a short page.
  const out = [];
  for (let page = 1; page < 20; page++) {
    const url = `https://www.strava.com/api/v3/athlete/activities?after=${afterEpoch}&per_page=200&page=${page}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Strava activities page ${page}: ${r.status}`);
    const arr = await r.json();
    out.push(...arr);
    if (arr.length < 200) break;
  }
  return out;
}

// Returns the count of consecutive ISO weeks ending this week that
// contain at least one activity. "Streak" in the gym-discipline sense.
function computeWeekStreak(activities) {
  const weeks = new Set();
  for (const a of activities) weeks.add(isoYearWeek(localDay(a)));
  let streak = 0;
  const cursor = berlinNow();
  for (let i = 0; i < 520; i++) {
    const wk = isoYearWeek(cursor);
    if (weeks.has(wk)) streak++;
    else if (streak > 0) break;
    cursor.setUTCDate(cursor.getUTCDate() - 7);
  }
  return streak;
}

// The day an activity happened, in the athlete's own time zone. Strava's
// start_date_local carries the local wall clock with a "Z" suffix; reading
// it as UTC keeps that wall clock. (Plain start_date is UTC: a run on
// Monday at 00:30 in Germany would land in the previous week.)
const localDay = (a) => new Date(a.start_date_local || a.start_date);

function isoYearWeek(d) {
  // Returns "YYYY-Www" — ISO 8601 week, from the UTC fields of d.
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function pickLastRun(activities) {
  const runs = activities
    .filter((a) => a.type === 'Run' || a.sport_type === 'Run' || a.sport_type === 'TrailRun')
    .sort((a, b) => new Date(b.start_date) - new Date(a.start_date));
  if (!runs.length) return null;
  const r = runs[0];
  const d = new Date(r.start_date_local || r.start_date);
  return {
    weekday: d.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }),
    km:      Math.round((r.distance / 1000) * 10) / 10,
    isoDate: d.toISOString().slice(0, 10),
  };
}

// Returns an array of 12 numbers — total km per ISO week, oldest
// first, ending in the current week. Used to draw a sparkline bar
// chart in the STATS section so the "27 weeks streak" headline has
// something to back it up visually.
function weeklyKmLast12(activities) {
  const buckets = new Map(); // "YYYY-Www" → km
  for (const a of activities) {
    if (!a.distance || !DISTANCE_SPORTS.has(sportOf(a))) continue;
    const wk = isoYearWeek(localDay(a));
    buckets.set(wk, (buckets.get(wk) || 0) + a.distance / 1000);
  }
  const cursor = berlinNow();
  const out = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(cursor);
    d.setUTCDate(d.getUTCDate() - 7 * i);
    const wk = isoYearWeek(d);
    out.push(Math.round((buckets.get(wk) || 0) * 10) / 10);
  }
  return out;
}

// The last 52 ISO weeks, oldest first, ending in the current week:
// kilometres, sessions, moving hours and sessions per sport. Powers the
// clickable week squares on On Track. No routes, no heart rate.
// Everything on foot counts towards kilometres: road, trail, track and
// treadmill runs (Strava logs all of them as Run/TrailRun/VirtualRun; a
// treadmill run is a Run with the trainer flag), hikes and snowshoe tours.
const SPORT = {
  Run: 'run', TrailRun: 'run', VirtualRun: 'run',
  Ride: 'ride', VirtualRide: 'ride', GravelRide: 'ride', MountainBikeRide: 'ride', EBikeRide: 'ride',
  Swim: 'swim',
  Hike: 'hike',
  Snowshoe: 'snowshoe',
  TableTennis: 'tabletennis',
  WeightTraining: 'strength', Workout: 'strength', Crossfit: 'strength', HighIntensityIntervalTraining: 'strength',
};
// Only these sports have kilometres that mean something; the few hundred
// metres a watch logs during table tennis or football are noise.
// "Now" as a wall clock in Germany, in the same UTC-fields convention as
// localDay(), so the current week flips at Monday 00:00 German time.
function berlinNow() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date())
      .map((x) => [x.type, x.value]),
  );
  return new Date(`${p.year}-${p.month}-${p.day}T12:00:00Z`);
}
const DISTANCE_SPORTS = new Set(['run', 'hike', 'snowshoe', 'ride', 'swim']);
const sportOf = (a) => SPORT[a.sport_type] ?? SPORT[a.type] ?? 'other';

function mondayOf(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() || 7) - 1));
  return t.toISOString().slice(0, 10);
}
// Training time of one session. Moving time is right outdoors with GPS
// (it leaves out the stop at a red light). Indoors it is guesswork: a
// treadmill run with a bad pod logs 10 of 29 minutes as "moving", so for
// treadmill, indoor and GPS-less sessions the elapsed time counts.
function hoursOf(a) {
  const indoor = a.trainer || !a.start_latlng || a.start_latlng.length === 0;
  const secs = indoor ? a.elapsed_time || a.moving_time || 0 : a.moving_time || a.elapsed_time || 0;
  return secs / 3600;
}

function weeks52(activities) {
  const buckets = new Map();
  for (const a of activities) {
    const wk = isoYearWeek(localDay(a));
    const b = buckets.get(wk) ?? { km: 0, sessions: 0, hours: 0, sports: {}, kmBy: {} };
    const sp = sportOf(a);
    if (DISTANCE_SPORTS.has(sp)) {
      b.km += (a.distance || 0) / 1000;
      b.kmBy[sp] = (b.kmBy[sp] || 0) + (a.distance || 0) / 1000;
    }
    b.sessions += 1;
    b.hours += hoursOf(a);
    b.sports[sp] = (b.sports[sp] || 0) + 1;
    buckets.set(wk, b);
  }
  const out = [];
  const now = berlinNow();
  for (let i = 51; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - 7 * i);
    const wk = isoYearWeek(d);
    const b = buckets.get(wk) ?? { km: 0, sessions: 0, hours: 0, sports: {}, kmBy: {} };
    const kmBy = Object.fromEntries(Object.entries(b.kmBy).map(([k, v]) => [k, Math.round(v * 10) / 10]));
    out.push({
      week: wk,
      start: mondayOf(d),
      km: Math.round(b.km * 10) / 10,
      sessions: b.sessions,
      hours: Math.round(b.hours * 10) / 10,
      sports: b.sports,
      kmBy,
    });
  }
  return out;
}

async function fetchStrava() {
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET || !STRAVA_REFRESH_TOKEN) {
    throw new Error('Strava env vars missing — keeping previous snapshot.');
  }
  const token = await refreshStravaAccessToken();
  // 18 months back covers any reasonable streak window.
  const after = Math.floor(Date.now() / 1000) - 60 * 60 * 24 * 550;
  const acts = await fetchAllStravaActivities(token, after);

  const year = berlinNow().getUTCFullYear();
  const sessionsThisYear = acts.filter((a) => localDay(a).getUTCFullYear() === year).length;

  return {
    streakWeeks:     computeWeekStreak(acts),
    sessionsThisYear,
    lastRun:         pickLastRun(acts),
    weeklyKmLast12:  weeklyKmLast12(acts),
    weeks:           weeks52(acts),
  };
}

async function main() {
  // Read existing snapshot — used as the persistent fallback if anything
  // fetched here fails. Never overwrite with partial data.
  let snapshot;
  try {
    snapshot = JSON.parse(await fs.readFile(OUT, 'utf8'));
  } catch {
    snapshot = {
      strava: { streakWeeks: 0, sessionsThisYear: 0, lastRun: null },
    };
  }
  delete snapshot._note;
  delete snapshot.github; // no longer collected (nothing on the site read it)

  const errors = [];

  try {
    snapshot.strava = await fetchStrava();
    console.log(`✓ Strava: streak=${snapshot.strava.streakWeeks}w, sessions=${snapshot.strava.sessionsThisYear}, lastRun=${snapshot.strava.lastRun?.weekday} ${snapshot.strava.lastRun?.km}km`);
  } catch (e) {
    errors.push(`Strava: ${e.message}`);
  }

  snapshot.updatedAt = new Date().toISOString();

  await fs.writeFile(
    OUT,
    JSON.stringify(snapshot, null, 2) + '\n',
    'utf8',
  );

  if (errors.length) {
    console.warn('⚠ Some fetches failed — keeping previous values for those:');
    for (const e of errors) console.warn('  ·', e);
  }

  // Exit 0 even on partial failure — the build must never fail because
  // an external API was slow. The site keeps shipping the last good
  // snapshot for any source we couldn't reach.
}

main().catch((e) => {
  console.error('fetch-live-stats: unexpected fatal error —', e);
  // Still exit 0 so build proceeds with prior snapshot.
  process.exit(0);
});
