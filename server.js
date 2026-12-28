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
const cq400 = require('./lib/cq400');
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
        newSets: DEMO ? [] : cq400.setList(setLog),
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

// New CQ400 trains (see lib/cq400.js), keyed by train ID. Any failure just means no badges.
// Every set spotted is kept in data/cq400-log.json, starting from static/cq400-seed.json.
const SET_LOG = path.join(__dirname, 'data', 'cq400-log.json');
const setLog = {};
for (const f of [path.join(__dirname, 'static', 'cq400-seed.json'), SET_LOG]) {
  try { cq400.mergeLog(setLog, JSON.parse(fs.readFileSync(f, 'utf8'))); } catch {}
}
let newTrainCache = { at: 0, data: new Map() };
async function fetchNewTrains() {
  if (Date.now() - newTrainCache.at < 30000) return newTrainCache.data;
  try {
    const res = await fetch(cq400.VEHICLES_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: cq400.VEHICLES_QUERY }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();
    const { trains, sightings } = cq400.findNewTrains(data);
    if (cq400.logSightings(setLog, sightings)) {
      try {
        fs.mkdirSync(path.dirname(SET_LOG), { recursive: true });
        fs.writeFileSync(SET_LOG, JSON.stringify(setLog));
      } catch (err) { console.error('[sets]', err.message); }
    }
    newTrainCache = { at: Date.now(), data: new Map(trains.map(({ trainId, ...t }) => [trainId, t])) };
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
