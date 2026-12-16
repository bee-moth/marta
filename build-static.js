// Builds the no-server version into ./static: copies the UI, adds board.js (which calls
// MARTA directly from the browser) and a compact rail timetable (schedule.json) made
// from the GTFS index in ./data. Run after the server has built data/gtfs-rail.json:
//   node build-static.js
const fs = require('fs');
const path = require('path');
const { STATION_ALIASES, DEST_ALIASES } = require('./gtfs');

const OUT = path.join(__dirname, 'static');
const idx = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'gtfs-rail.json'), 'utf8'));
fs.mkdirSync(OUT, { recursive: true });

// Group departures into patterns: [station, line, dir, dest, serviceId, deltaTimes[]]
const groups = new Map();
for (const [gStation, deps] of Object.entries(idx.stations)) {
  const station = STATION_ALIASES[gStation] || gStation;
  for (const [t, line, dir, gDest, svc] of deps) {
    const dest = DEST_ALIASES[gDest] || gDest;
    const k = [station, line, dir, dest, svc].join('|');
    if (!groups.has(k)) groups.set(k, { key: [station, line, dir, dest, svc], times: [] });
    groups.get(k).times.push(t);
  }
}
const patterns = [...groups.values()].map(({ key, times }) => {
  times.sort((a, b) => a - b);
  return [...key, times.map((t, i) => (i ? t - times[i - 1] : t))];
});
// Keep only services that can ever run
const services = {};
for (const [id, s] of Object.entries(idx.services)) {
  if (s.days.some(Boolean) || s.add.length) services[id] = s;
}
const ends = Object.values(services).map((s) => s.end).sort();
const schedule = {
  builtAt: idx.builtAt,
  validThrough: ends.length ? ends[ends.length - 1].replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3') : null,
  services,
  patterns: patterns.filter((p) => services[p[4]]),
};
fs.writeFileSync(path.join(OUT, 'schedule.json'), JSON.stringify(schedule));

for (const f of ['styles.css', 'app.js', 'map.js', 'map-data.json', 'new-trains.js']) fs.copyFileSync(path.join(__dirname, 'public', f), path.join(OUT, f));
// New-trains page: same data layer as the main page
let nt = fs.readFileSync(path.join(__dirname, 'public', 'new-trains.html'), 'utf8');
nt = nt.replace(/<script src="new-trains.js(\?v=\d+)?"><\/script>/, (m, v = '') => `<script src="config.js${v}"></script>\n  <script src="board.js${v}"></script>\n  <script src="new-trains.js${v}"></script>`);
fs.writeFileSync(path.join(OUT, 'new-trains.html'), nt);
let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
html = html.replace(/<script src="app.js(\?v=\d+)?"><\/script>/, (m, v = '') => `<script src="config.js${v}"></script>\n  <script src="board.js${v}"></script>\n  <script src="app.js${v}"></script>`);
fs.writeFileSync(path.join(OUT, 'index.html'), html);
if (!fs.existsSync(path.join(OUT, 'config.js'))) {
  fs.writeFileSync(path.join(OUT, 'config.js'), "window.MARTA_PROXY = 'marta-proxy.php';\nwindow.MARTA_API_KEY = '';\n");
}
const kb = (f) => (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0) + ' KB';
console.log(`static/ built: schedule.json ${kb('schedule.json')}, ${schedule.patterns.length} patterns, valid through ${schedule.validThrough}`);
