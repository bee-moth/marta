// MARTA Realtime — zero-dependency Node server.
// Serves the web UI and proxies the MARTA rail feed so the API key stays server-side
// (and so the browser doesn't hit CORS restrictions).

const http = require('http');
const fs = require('fs');
const path = require('path');

loadDotEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.MARTA_API_KEY || '';
const DEMO = process.env.MARTA_DEMO === '1' || !API_KEY;
const CACHE_MS = (Number(process.env.CACHE_SECONDS) || 10) * 1000;
const FEED_URL =
  'https://developerservices.itsmarta.com/mcsmrail/itsmarta/railrealtimearrivals/developerservices/traindata';

const gtfs = require('./gtfs');
const GTFS_WINDOW_SEC = (Number(process.env.GTFS_WINDOW_MINUTES) || 90) * 60;
const GTFS_PER_GROUP = 4;

let cache = { at: 0, data: null };
let inflight = null;

// Builds the merged board. Each row carries `source`:
//   'live'      realtime feed, IS_REALTIME=true  (tracked train, has a train ID)
//   'scheduled' realtime feed, IS_REALTIME=false (MARTA's own schedule-based estimate)
//   'gtfs'      our GTFS timetable, used only where the feed has nothing for that
//               station + line + direction, or when the feed is unavailable
async function getArrivals() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      let feed = [];
      let feedError = null;
      const newTrainsPromise = DEMO ? Promise.resolve(new Map()) : fetchNewTrains();
      try {
        feed = (DEMO ? require('./demo').generate() : await fetchFeed()).map(normalize);
      } catch (err) {
        feedError = err.message;
        console.error('[feed]', err.message);
      }
      const newTrains = await newTrainsPromise;
      for (const a of feed) {
        if (a.source === 'live' && a.trainId && newTrains.has(a.trainId)) a.newTrain = newTrains.get(a.trainId);
      }

      const covered = new Set(feed.map(groupKey));
      const perGroup = {};
      const fill = gtfs.upcoming(GTFS_WINDOW_SEC)
        .filter((r) => !covered.has(groupKey(r)))
        .sort((a, b) => a.waitingSeconds - b.waitingSeconds)
        .filter((r) => (perGroup[groupKey(r)] = (perGroup[groupKey(r)] || 0) + 1) <= GTFS_PER_GROUP)
        .map((r) => ({ ...r, isRealtime: false }));

      if (feedError && !fill.length) throw new Error(feedError);

      const arrivals = feed.concat(fill);
      const counts = { live: 0, scheduled: 0, gtfs: 0 };
      arrivals.forEach((a) => counts[a.source]++);

      const data = {
        fetchedAt: new Date().toISOString(),
        demo: DEMO,
        feedError,
        counts,
        schedule: gtfs.info(),
        arrivals,
        newTrains: [...newTrains].map(([trainId, t]) => ({ trainId, ...t })),
        newSets: DEMO ? [] : setList(),
      };
      cache = { at: Date.now(), data };
      return data;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function groupKey(a) {
  return `${a.station}|${a.line}|${a.direction}`;
}

async function fetchFeed() {
  const url = `${FEED_URL}?apiKey=${encodeURIComponent(API_KEY)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`MARTA responded ${res.status} ${res.statusText}`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('Unexpected MARTA response shape');
  return body;
}

// Every CQ400 set seen since launch, keyed by first car (1009 = cars 1009-1012). Kept in
// data/cq400-log.json, starting from the sightings in static/cq400-seed.json.
const SET_LOG = path.join(__dirname, 'data', 'cq400-log.json');
const LAUNCH = Date.parse('2026-12-15T05:00:00Z'); // earlier reports were test runs
const setLog = {};
for (const f of [path.join(__dirname, 'static', 'cq400-seed.json'), SET_LOG]) {
  try {
    for (const [k, s] of Object.entries(JSON.parse(fs.readFileSync(f, 'utf8')))) {
      logSighting(Number(k), Date.parse(s.first), s.train);
      logSighting(Number(k), Date.parse(s.last), s.train);
    }
  } catch {}
}
function logSighting(car, t, train) {
  if (!(t >= LAUNCH) || t > Date.now() + 300000 || car < 1001) return;
  const k = car - ((car - 1001) % 4);
  const iso = new Date(t).toISOString();
  const s = (setLog[k] ||= { first: iso, last: iso, train });
  if (t < Date.parse(s.first)) s.first = iso;
  if (t > Date.parse(s.last)) { s.last = iso; s.train = train; }
}
function saveSetLog() {
  try {
    fs.mkdirSync(path.dirname(SET_LOG), { recursive: true });
    fs.writeFileSync(SET_LOG, JSON.stringify(setLog));
  } catch (err) { console.error('[sets]', err.message); }
}
function setList() {
  return Object.entries(setLog).map(([k, s]) => ({ cars: `${k}–${+k + 3}`, ...s }));
}

// CQ400s run as fixed sets of four cars numbered in sequence: show "1009–1012"
function carsLabel(cars) {
  const n = cars.map(Number).sort((a, b) => a - b);
  if (n[n.length - 1] - n[0] === 3 && (n.length === 4 || n.length === 2)) return `${n[0]}–${n[n.length - 1]}`;
  return cars.join(', ');
}

// Which trains are new CQ400 railcars, keyed by train ID. MARTA's developer feed has no
// car numbers, so this reads MARTA's trip-planner data (the source of the "New MARTA
// Train" icon in MARTA's app): its special-vehicle definitions (e.g. cars 1001-1224)
// and the cars in each train. Undocumented, so any failure just means no badges.
const VEHICLES_URL = 'https://itsmarta.com/ride/graphql';
let newTrainCache = { at: 0, data: new Map() };
async function fetchNewTrains() {
  if (Date.now() - newTrainCache.at < 30000) return newTrainCache.data;
  try {
    const query = '{ allSpecialVehicle { vehicleRegex vehicleMode name badgeColor } vehiclePositions { vehicleId eventTime consist } }';
    const res = await fetch(VEHICLES_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();
    const kinds = [];
    for (const s of data?.allSpecialVehicle || []) {
      if (String(s.vehicleMode).toLowerCase() !== 'subway' || !s.vehicleRegex) continue;
      try {
        kinds.push({ re: new RegExp(s.vehicleRegex), name: s.name || 'New train', color: /^#[0-9a-f]{3,8}$/i.test(s.badgeColor) ? s.badgeColor : '#C6488C' });
      } catch {}
    }
    // The same cars can appear under old train numbers, listed in either order and either in
    // full (1009-1012) or by end cars only (1009, 1012): keep only the latest recent report
    const reports = [];
    for (const v of data?.vehiclePositions || []) {
      const cars = (v.consist || []).map(String).filter(Boolean);
      const t = Date.parse(v.eventTime);
      if (!cars.length || !/^\d{3}$/.test(v.vehicleId) || !t) continue;
      // Older reports still count as sightings for the "sets spotted so far" list
      for (const c of cars) if (kinds.some((kd) => kd.re.test(c))) logSighting(Number(c), t, v.vehicleId);
      if (Date.now() - t > 15 * 60000) continue;
      reports.push({ id: v.vehicleId, cars, t });
    }
    reports.sort((a, b) => b.t - a.t);
    const used = new Set();
    const latest = reports.filter((r) => {
      const fresh = !r.cars.some((c) => used.has(c));
      r.cars.forEach((c) => used.add(c));
      return fresh;
    });
    const found = new Map();
    for (const x of latest) {
      const kind = kinds.find((kd) => x.cars.some((c) => kd.re.test(c)));
      if (kind) found.set(x.id, { name: kind.name, color: kind.color, cars: x.cars, carsLabel: carsLabel(x.cars), seenAt: new Date(x.t).toISOString() });
    }
    saveSetLog();
    newTrainCache = { at: Date.now(), data: found };
  } catch (err) {
    console.error('[vehicles]', err.message);
    if (Date.now() - newTrainCache.at > 10 * 60000) newTrainCache.data = new Map();
    newTrainCache.at = Date.now() - 20000; // retry in ~10 s
  }
  return newTrainCache.data;
}

// The feed returns every field as a string; convert to useful types.
function normalize(a) {
  const secs = parseInt(a.WAITING_SECONDS, 10);
  const isRealtime = String(a.IS_REALTIME).toLowerCase() === 'true';
  return {
    source: isRealtime ? 'live' : 'scheduled',
    station: titleStation(a.STATION),
    stationRaw: a.STATION,
    line: (a.LINE || '').toUpperCase(),
    direction: (a.DIRECTION || '').toUpperCase(),
    destination: a.DESTINATION,
    trainId: a.TRAIN_ID || null,
    waitingSeconds: Number.isFinite(secs) ? secs : null,
    waitingTime: a.WAITING_TIME,
    nextArrival: a.NEXT_ARR,
    eventTime: a.EVENT_TIME,
    isRealtime,
    delay: a.DELAY,
    lat: parseFloat(a.LATITUDE) || null,
    lon: parseFloat(a.LONGITUDE) || null,
  };
}

function titleStation(s = '') {
  return s
    .replace(/\s+STATION$/i, '')
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\bGwcc\b/, 'GWCC')
    .replace(/\bCnn\b/, 'CNN')
    .replace(/\bH\.? E\.?\b/, 'H.E.');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');

  if (pathname === '/api/arrivals') {
    try {
      const data = await getArrivals();
      return send(res, 200, JSON.stringify(data), 'application/json', { 'Cache-Control': 'no-store' });
    } catch (err) {
      console.error('[arrivals]', err.message);
      return send(res, 502, JSON.stringify({ error: err.message }), 'application/json');
    }
  }

  // Static files from /public
  const file = path.join(__dirname, 'public', pathname === '/' ? 'index.html' : pathname);
  if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream');
  });
});

function send(res, status, body, type = 'text/plain', headers = {}) {
  res.writeHead(status, { 'Content-Type': type, ...headers });
  res.end(body);
}

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

gtfs.init(titleStation); // loads cached schedule, downloads/refreshes in background

server.listen(PORT, () => {
  console.log(`MARTA Realtime running at http://localhost:${PORT}`);
  if (DEMO) console.log('  DEMO MODE: simulated data (set MARTA_API_KEY in .env for live data)');
});
