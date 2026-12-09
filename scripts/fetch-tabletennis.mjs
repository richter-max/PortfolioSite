#!/usr/bin/env node
// fetch-tabletennis.mjs — the table tennis season from myTischtennis
// (click-TT), once a day (refresh-tabletennis.yml), two requests:
//  1. the team's public "Spielerbilanzen" page → own singles record, table
//     position, next match. Other players never leave the page.
//  2. Max's public player portrait → Q-TTR (the official quarterly value).
//     The day-to-day TTR is only shown after login, so it stays by hand
//     (`ttr`, optional; if set, the site shows it instead of the Q-TTR).
//
// myTT shows a "are you human?" page to busy clients and answers shared
// cloud IPs (GitHub's runners) with HTTP 429 now and then. Each request is
// retried twice, waiting as long as the server asks (Retry-After, capped);
// if it still fails, that part of the previous snapshot stays.
//
// Silent staleness is the real failure: from 9 Nov to 7 Dec 2026 every run
// got a 429, logged a warning, finished green and changed nothing. So the
// snapshot records when each part last succeeded, and `--check` (the
// workflow's last step) fails the run once the data is older than
// STALE_DAYS. A red run sends GitHub's failure e-mail.

import { promises as fs } from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.cwd(), 'src/data/tabletennis.json');
const SEASON = '2026/27';
const URL =
  'https://www.mytischtennis.de/click-tt/ByTTV/26--27/ligen/gruppe/523733/mannschaft/3115844/DJK_Seifriedsberg/spielerbilanzen/gesamt';
const LEAGUE = 'https://www.mytischtennis.de/click-tt/ByTTV/26--27/ligen/-/gruppe/523733/tabelle/gesamt';
const PORTRAIT = 'https://www.mytischtennis.de/click-tt/spieler/PD9D9D021/spielerportrait';
const ME = /Richter/i;
const HEADERS = {
  'User-Agent': 'richtermax.com season stats (2 requests a day; +https://richtermax.com)',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'de-DE,de;q=0.9',
};
const STALE_DAYS = 10;
const BLOCKED = /Gleich gehts weiter|dass du ein Mensch bist/;
const TEAM = 'DJK Seifriedsberg';

const decode = (s) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&shy;|\u00ad/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

/** All tables as { head: string[], rows: string[][] }. */
function tables(html) {
  return [...html.matchAll(/<table[\s\S]*?<\/table>/g)].map(([t]) => ({
    head: [...t.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => decode(m[1])),
    rows: [...t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
      .map((m) => [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => decode(c[1])))
      .filter((r) => r.length),
  }));
}

/** Summary cards: role="group" aria-label="Tabellenplatz 10" → { Tabellenplatz: 10 } */
function cards(html) {
  const out = {};
  for (const m of html.matchAll(/role="group" aria-label="([^"]*?)\s(\d+)"/g)) out[m[1]] = Number(m[2]);
  return out;
}

function parse(html) {
  const t = tables(html);
  const c = cards(html);

  // Player records: the table with a "Name" column. Headers can carry
  // soft hyphens ("E­insätze" decodes to "E insätze"), so compare squashed.
  const bil = t.find((x) => x.head.includes('Name'));
  let me = null;
  if (bil) {
    const sq = (v) => v.replace(/[\s\u00ad]/g, '').toLowerCase();
    const head = bil.head.map(sq);
    const col = (...names) => names.map((n) => head.indexOf(sq(n))).find((i) => i >= 0) ?? -1;
    const tidy = (v) => (v ?? '').replace(/\s*:\s*/, ':').trim() || null;
    // Singles: the row whose name cell is me alone. Doubles rows read
    // "Max Richter / Partner" and are summed separately.
    const nameAt = col('Name');
    const single = bil.rows.find((r) => r.length === bil.head.length && ME.test(r[nameAt] ?? '') && !(r[nameAt] ?? '').includes('/'));
    if (single) {
      const get = (...names) => (col(...names) >= 0 ? single[col(...names)] : null);
      let dw = 0;
      let dl = 0;
      for (const r of bil.rows) {
        if (!r.some((c) => c.includes('/') && ME.test(c))) continue;
        const m = r[r.length - 1]?.match(/(\d+)\s*:\s*(\d+)/);
        if (m) {
          dw += Number(m[1]);
          dl += Number(m[2]);
        }
      }
      me = {
        position: get('Rang'),
        matches: Number(get('Einsätze', 'E')) || 0,
        singles: tidy(get('Gesamt')),
        doubles: dw + dl ? `${dw}:${dl}` : null,
      };
    }
  }

  // The whole schedule, not just the next match: the site picks the next
  // one itself at build time and in the browser, so a match day that
  // passes while myTT is unreachable never shows as "next".
  const plan = t.find((x) => x.head.includes('Heimmannschaft'));
  const fixtures = [];
  if (plan) {
    const h = plan.head;
    for (const r of plan.rows) {
      const date = (r[h.indexOf('Datum')] ?? '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
      if (!date) continue;
      const home = r[h.indexOf('Heimmannschaft')] ?? '';
      const away = r[h.indexOf('Gastmannschaft')] ?? '';
      const isHome = home.includes(TEAM);
      // "20:00 v" → "20:00" (click-TT appends flags like "v" for a moved date)
      const time = (r[h.indexOf('Zeit')] ?? '').match(/\d{1,2}:\d{2}/)?.[0] ?? null;
      const result = (r[h.indexOf('Spiele')] ?? '').match(/\d+\s*:\s*\d+/)?.[0]?.replace(/\s/g, '') ?? null;
      fixtures.push({ date: `${date[3]}-${date[2]}-${date[1]}`, time, home: isHome, opponent: isHome ? away : home, result });
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  const next = fixtures.find((f) => f.date >= today && !f.result) ?? null;

  if (!bil && !plan) throw new Error('No tables found — page layout changed?');
  return {
    tablePlace: c['Tabellenplatz'] ?? null,
    teamWins: c['Siege gesamt'] ?? null,
    me,
    next,
    fixtures: fixtures.length ? fixtures : undefined,
  };
}

/** Portrait text: "… Q-TTR-Wert 1757 TTR-Wert 1234 …" — the second number is a
 *  placeholder for logged-out visitors, so only the Q-TTR is read. */
function parseQttr(html) {
  const text = decode(html.replace(/<script[\s\S]*?<\/script>/g, ''));
  const m = text.match(/Q-TTR-Wert\s+(\d{3,4})\b/);
  if (!m) throw new Error('no Q-TTR on the portrait');
  return Number(m[1]);
}

// In Actions, show results as annotations on the run page (no log digging).
const GH = process.env.GITHUB_ACTIONS === 'true';
const ok = (...a) => console.log((GH ? '::notice::' : '') + a.join(' '));
const warn = (...a) => console.warn((GH ? '::warning::' : '') + a.join(' '));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GET with up to two retries on 429/5xx, honouring Retry-After (≤ 3 min). */
async function page(url, tries = 3) {
  for (let i = 1; ; i++) {
    const r = await fetch(url, { headers: HEADERS });
    if (r.ok) {
      const html = await r.text();
      if (BLOCKED.test(html)) throw new Error('myTT bot check');
      return html;
    }
    const retryable = r.status === 429 || r.status >= 500;
    if (!retryable || i >= tries) throw new Error(`HTTP ${r.status} after ${i} attempt${i === 1 ? '' : 's'}`);
    const ra = Number(r.headers.get('retry-after'));
    const wait = Math.min(180, Number.isFinite(ra) && ra > 0 ? ra : 45 * i) * 1000 + Math.random() * 5000;
    console.log(`  ${r.status} on attempt ${i}, waiting ${Math.round(wait / 1000)} s`);
    await sleep(wait);
  }
}

async function main() {
  let snap = {};
  try {
    snap = JSON.parse(await fs.readFile(OUT, 'utf8'));
  } catch {}
  const base = {
    season: SEASON,
    league: 'Landesliga Westsüdwest',
    team: TEAM,
    source: URL,
    leagueUrl: LEAGUE,
    // hand-kept (myTT shows the live TTR only after login); never overwritten
    ttr: snap.ttr ?? null,
    ttrAsOf: snap.ttrAsOf ?? null,
  };
  let changed = false;
  const now = new Date().toISOString();
  try {
    const data = parse(await page(URL));
    if (!data.fixtures) delete snap.fixtures;
    Object.assign(snap, base, data, { teamPageAt: now });
    changed = true;
    ok('✓ Table tennis, team page:', JSON.stringify(data));
  } catch (e) {
    warn('⚠ Table tennis, team page: keeping previous —', e.message);
  }
  await new Promise((r) => setTimeout(r, 15_000));
  try {
    const qttr = parseQttr(await page(PORTRAIT));
    if (qttr !== snap.qttr) snap.qttrAsOf = new Date().toISOString().slice(0, 10);
    Object.assign(snap, base, { qttr, portraitAt: now });
    changed = true;
    ok('✓ Table tennis, Q-TTR:', qttr);
  } catch (e) {
    warn('⚠ Table tennis, portrait: keeping previous —', e.message);
  }
  if (!changed) return;
  snap.updatedAt = now;
  await fs.writeFile(OUT, JSON.stringify(snap, null, 2) + '\n');
}

/** Exit 1 (red run, GitHub e-mail) once the record is older than STALE_DAYS. */
async function check() {
  const snap = JSON.parse(await fs.readFile(OUT, 'utf8'));
  // A hand update (manualAt) counts as fresh data too.
  const at = [snap.teamPageAt, snap.manualAt, snap.updatedAt].filter(Boolean).sort().at(-1);
  const days = at ? (Date.now() - Date.parse(at)) / 864e5 : Infinity;
  if (days > STALE_DAYS) {
    console.error(
      `${GH ? '::error::' : ''}Table tennis data is ${Math.floor(days)} days old (last success ${at?.slice(0, 10) ?? 'never'}). ` +
        'myTT keeps refusing the runner; see the warnings above.',
    );
    process.exit(1);
  }
  ok(`Table tennis data is ${days.toFixed(1)} days old, fine.`);
}

// `--test file.html` parses a saved page; `--check` only checks freshness.
if (process.argv[2] === '--check') {
  await check();
} else if (process.argv[2] === '--test') {
  const html = await fs.readFile(process.argv[3], 'utf8');
  console.log(JSON.stringify(/Q-TTR-Wert/.test(html) ? { qttr: parseQttr(html) } : parse(html), null, 2));
} else {
  await main();
}
