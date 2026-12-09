// ttnext.js — re-picks the next table tennis match in the browser, so the
// "Next" line is right between builds and disappears once the last known
// match day has passed. The server renders the same pick at build time.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Today as YYYY-MM-DD in Germany, where the matches are.
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());

for (const el of document.querySelectorAll('[data-tt-next]')) {
  let list = [];
  try {
    list = JSON.parse(el.dataset.fixtures || '[]');
  } catch {}
  const next = list.find((f) => f.date >= today);
  if (!next) {
    el.hidden = true;
    continue;
  }
  const d = new Date(`${next.date}T12:00:00Z`);
  el.querySelector('[data-tt-when]').textContent =
    `Next · ${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}${next.time ? `, ${next.time}` : ''}`;
  el.querySelector('[data-tt-who]').textContent = `${next.home ? 'Home vs' : 'Away at'} ${next.opponent}`;
  el.hidden = false;
}
