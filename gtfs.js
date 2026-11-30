// GTFS schedule loader (zero dependencies).
// Downloads MARTA's static GTFS zip, keeps only rail (route_type 1), and answers
// "what departures are scheduled at station X in the next N minutes?".
// The processed rail index is cached in ./data so restarts are fast.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');

const GTFS_URL = process.env.GTFS_URL || 'https://itsmarta.com/google_transit_feed/google_transit.zip';
const DATA_DIR = path.join(__dirname, 'data');
const ZIP_PATH = path.join(DATA_DIR, 'google_transit.zip');
const INDEX_PATH = path.join(DATA_DIR, 'gtfs-rail.json');
const MAX_AGE_MS = (Number(process.env.GTFS_REFRESH_HOURS) || 24) * 3600 * 1000;
const TZ = 'America/New_York';

// GTFS direction_id → compass direction, per line (verified against trip_headsign)
const DIR_BY_LINE = { RED: ['N', 'S'], GOLD: ['N', 'S'], BLUE: ['E', 'W'], GREEN: ['E', 'W'] };
// Use the same destination names the realtime feed uses
const DEST_NAMES = {
  'H E HOLMES': 'Hamilton E. Holmes', 'HAMILTON E HOLMES': 'Hamilton E. Holmes',
  'CANDLER PARK': 'Edgewood Candler Park', 'EDGEWOOD CANDLER PARK': 'Edgewood Candler Park',
};

// GTFS uses current official station names; the realtime feed uses short/legacy ones.
// Map GTFS → feed so both sources land on the same station.
const STATION_ALIASES = {
  'Inman Park-Reynoldstown': 'Inman Park',
  'Edgewood-Candler Park': 'Edgewood Candler Park',
  'Lakewood-Ft Mcpherson': 'Lakewood',
  'Lindbergh Center': 'Lindbergh',
  'Brookhaven-Oglethorpe': 'Brookhaven',
  'Sec District': 'Omni Dome',
};
// Feed destination names that differ from the station name
const DEST_ALIASES = { Lindbergh: 'Lindbergh Center' };

let index = null; // { builtAt, feedVersion, services, stations }
let status = { state: 'idle', error: null };

// ---------- public API ----------

async function init(titleStation) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    if (fs.existsSync(INDEX_PATH)) {
      index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
      status = { state: 'ready', error: null };
      console.log(`[gtfs] loaded cached rail schedule (built ${index.builtAt})`);
    }
    const stale = !index || Date.now() - Date.parse(index.builtAt) > MAX_AGE_MS;
    if (stale) await rebuild(titleStation);
  } catch (err) {
    status = { state: index ? 'ready' : 'error', error: err.message };
    console.error('[gtfs]', err.message);
  }
  // Re-check daily
  setInterval(() => rebuild(titleStation).catch((e) => console.error('[gtfs]', e.message)), MAX_AGE_MS).unref();
}

function info() {
  return {
    state: status.state,
    error: status.error,
    builtAt: index?.builtAt || null,
    validThrough: index ? maxEndDate(index.services) : null,
  };
}

// Scheduled departures for every station within the next `windowSec` seconds.
// Returns rows shaped like the server's normalized realtime records.
function upcoming(windowSec = 90 * 60) {
  if (!index) return [];
  const { ymd, yesterdayYmd, dow, yesterdayDow, secOfDay } = nowInTz();
  const activeToday = activeServices(index.services, ymd, dow);
  const activeYesterday = activeServices(index.services, yesterdayYmd, yesterdayDow);
  const now = Date.now();
  const out = [];

  for (const [gtfsStation, deps] of Object.entries(index.stations)) {
    const station = STATION_ALIASES[gtfsStation] || gtfsStation;
    for (const [t, line, dir, gtfsDest, svc, trip] of deps) {
      const dest = DEST_ALIASES[gtfsDest] || gtfsDest;
      // Trips from yesterday's service day can run past midnight (times >= 24:00:00)
      let wait = null;
      if (activeToday.has(svc)) wait = t - secOfDay;
      if ((wait == null || wait < 0) && activeYesterday.has(svc) && t >= 86400) wait = t - 86400 - secOfDay;
      if (wait == null || wait < 0 || wait > windowSec) continue;
      out.push({
        station, line, direction: dir, destination: dest,
        trainId: null, tripId: trip,
        waitingSeconds: wait,
        waitingTime: wait < 60 ? 'Due' : `${Math.round(wait / 60)} min`,
        nextArrival: fmtClock(new Date(now + wait * 1000)),
        source: 'gtfs',
      });
    }
  }
  return out;
}

// ---------- build ----------

let building = null;
function rebuild(titleStation) {
  if (building) return building;
  building = (async () => {
    status = { state: index ? 'ready' : 'loading', error: null };
    const t0 = Date.now();
    console.log(`[gtfs] downloading ${GTFS_URL}`);
    await download(GTFS_URL, ZIP_PATH);
    const built = await buildIndex(ZIP_PATH, titleStation);
    fs.writeFileSync(INDEX_PATH, JSON.stringify(built));
    index = built;
    status = { state: 'ready', error: null };
    const n = Object.values(built.stations).reduce((s, d) => s + d.length, 0);
    console.log(`[gtfs] rail schedule ready: ${Object.keys(built.stations).length} stations, ${n} departures (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  })().catch((err) => {
    status = { state: index ? 'ready' : 'error', error: err.message };
    throw err;
  }).finally(() => { building = null; });
  return building;
}

async function download(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`GTFS download failed: ${res.status} ${res.statusText}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest + '.tmp', buf);
  fs.renameSync(dest + '.tmp', dest);
}

async function buildIndex(zipPath, titleStation) {
  const zip = openZip(zipPath);

  // routes: rail only
  const railRoutes = {}; // route_id -> LINE
  for (const r of await readCsv(zip, 'routes.txt')) {
    if (r.route_type === '1') railRoutes[r.route_id] = r.route_short_name.toUpperCase();
  }

  // stops: map platform stop_id -> parent station name
  const stopsRaw = await readCsv(zip, 'stops.txt');
  const byId = Object.fromEntries(stopsRaw.map((s) => [s.stop_id, s]));
  const stationOf = {};
  for (const s of stopsRaw) {
    const parent = s.parent_station && byId[s.parent_station];
    stationOf[s.stop_id] = titleStation((parent || s).stop_name);
  }

  // trips on rail routes
  const trips = {}; // trip_id -> { line, dir, svc, headsign }
  for (const t of await readCsv(zip, 'trips.txt')) {
    const line = railRoutes[t.route_id];
    if (!line) continue;
    const dir = DIR_BY_LINE[line]?.[Number(t.direction_id)] || headsignDir(t.trip_headsign);
    trips[t.trip_id] = { line, dir, svc: t.service_id, headsign: t.trip_headsign };
  }

  // stop_times (large): stream and keep rail only
  const perTrip = {}; // trip_id -> [[seq, sec, stop_id, pickup_type]]
  await streamCsv(zip, 'stop_times.txt', (r) => {
    if (!trips[r.trip_id]) return;
    (perTrip[r.trip_id] ||= []).push([Number(r.stop_sequence), toSec(r.departure_time), r.stop_id, r.pickup_type]);
  });

  const stations = {};
  for (const [tripId, stops] of Object.entries(perTrip)) {
    stops.sort((a, b) => a[0] - b[0]);
    const trip = trips[tripId];
    const last = stops[stops.length - 1];
    const dest = destName(trip.headsign, byId[last[2]] && stationOf[last[2]]);
    stops.forEach(([, sec, stopId, pickup], i) => {
      if (i === stops.length - 1 || pickup === '1' || sec == null) return; // no boarding here
      const st = stationOf[stopId];
      if (!st) return;
      (stations[st] ||= []).push([sec, trip.line, trip.dir, dest, trip.svc, tripId]);
    });
  }
  for (const deps of Object.values(stations)) deps.sort((a, b) => a[0] - b[0]);

  // calendar + exceptions
  const services = {};
  for (const c of await readCsv(zip, 'calendar.txt')) {
    services[c.service_id] = {
      days: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((d) => c[d] === '1'),
      start: c.start_date, end: c.end_date, add: [], remove: [],
    };
  }
  if (zip.entries['calendar_dates.txt']) {
    for (const d of await readCsv(zip, 'calendar_dates.txt')) {
      const s = (services[d.service_id] ||= { days: Array(7).fill(false), start: '0', end: '0', add: [], remove: [] });
      (d.exception_type === '1' ? s.add : s.remove).push(d.date);
    }
  }

  return { builtAt: new Date().toISOString(), source: GTFS_URL, services, stations };
}

function headsignDir(h = '') {
  const m = h.match(/\b(NORTH|SOUTH|EAST|WEST)BOUND\b/i);
  return m ? m[1][0].toUpperCase() : '';
}
function destName(headsign, lastStation) {
  const m = (headsign || '').match(/\bTO\s+(.+?)(?:\s+STATION)?$/i);
  const raw = (m ? m[1] : lastStation || '').toUpperCase().trim();
  return DEST_NAMES[raw] || raw.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase());
}
function toSec(t) {
  const m = (t || '').trim().match(/^(\d+):(\d\d):(\d\d)$/);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
}

// ---------- calendar / time ----------

function activeServices(services, ymd, dow) {
  const set = new Set();
  for (const [id, s] of Object.entries(services)) {
    if (s.remove.includes(ymd)) continue;
    if (s.add.includes(ymd) || (s.days[dow] && ymd >= s.start && ymd <= s.end)) set.add(id);
  }
  return set;
}
function maxEndDate(services) {
  const ends = Object.values(services).map((s) => s.end).filter((e) => e && e !== '0').sort();
  const e = ends[ends.length - 1];
  return e ? `${e.slice(0, 4)}-${e.slice(4, 6)}-${e.slice(6, 8)}` : null;
}
function nowInTz(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const ymd = `${p.year}${p.month}${p.day}`;
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  const y = new Date(Date.UTC(+p.year, +p.month - 1, +p.day - 1));
  const yesterdayYmd = `${y.getUTCFullYear()}${String(y.getUTCMonth() + 1).padStart(2, '0')}${String(y.getUTCDate()).padStart(2, '0')}`;
  return { ymd, dow, yesterdayYmd, yesterdayDow: (dow + 6) % 7, secOfDay: +p.hour * 3600 + +p.minute * 60 + +p.second };
}
function fmtClock(d) {
  return d.toLocaleTimeString('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
}

// ---------- minimal zip reader ----------

function openZip(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const tailLen = Math.min(size, 65557);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, size - tailLen);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('GTFS zip: end of central directory not found');
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOffset);

  const entries = {};
  for (let i = 0, p = 0; i < count; i++) {
    const method = cd.readUInt16LE(p + 10);
    const compSize = cd.readUInt32LE(p + 20);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const localOffset = cd.readUInt32LE(p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    entries[path.basename(name)] = { method, compSize, localOffset };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { fd, file, entries };
}

function entryStream(zip, name) {
  const e = zip.entries[name];
  if (!e) throw new Error(`GTFS zip is missing ${name}`);
  const lh = Buffer.alloc(30);
  fs.readSync(zip.fd, lh, 0, 30, e.localOffset);
  const start = e.localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  const raw = fs.createReadStream(zip.file, { start, end: start + e.compSize - 1 });
  if (e.method === 0) return raw;
  if (e.method === 8) return raw.pipe(zlib.createInflateRaw());
  throw new Error(`GTFS zip: unsupported compression for ${name}`);
}

async function streamCsv(zip, name, onRow) {
  const rl = readline.createInterface({ input: entryStream(zip, name), crlfDelay: Infinity });
  let header = null;
  for await (let line of rl) {
    if (!header) { header = parseCsvLine(line.replace(/^﻿/, '')).map((h) => h.trim()); continue; }
    if (!line) continue;
    const vals = parseCsvLine(line);
    const row = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = (vals[i] ?? '').trim();
    onRow(row);
  }
}
async function readCsv(zip, name) {
  const rows = [];
  await streamCsv(zip, name, (r) => rows.push(r));
  return rows;
}
function parseCsvLine(line) {
  if (!line.includes('"')) return line.split(',');
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

module.exports = { init, upcoming, info, STATION_ALIASES, DEST_ALIASES, openZip, readCsv, streamCsv, _nowInTz: nowInTz };
