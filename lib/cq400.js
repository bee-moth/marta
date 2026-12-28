// Works out which trains are MARTA's new CQ400 railcars and remembers every set seen.
// Shared by the Node server (server.js) and the Cloudflare Worker (worker/index.js);
// static/marta-proxy.php does the same in PHP.
//
// MARTA's developer feed has no car numbers, so this reads MARTA's trip-planner data (the
// source of the "New MARTA Train" icon in MARTA's app): its special-vehicle definitions
// (e.g. cars 1001-1224) and the cars in each train. It's undocumented and could change.
const VEHICLES_URL = 'https://itsmarta.com/ride/graphql';
const VEHICLES_QUERY = '{ allSpecialVehicle { vehicleRegex vehicleMode name badgeColor } vehiclePositions { vehicleId eventTime consist } }';
const LAUNCH = Date.parse('2026-12-15T05:00:00Z'); // earlier reports were test runs
const RECENT_MS = 15 * 60000;

// Returns { trains: running now, sightings: every CQ400 car reported, however old }
function findNewTrains(data, now = Date.now()) {
  const kinds = [];
  for (const s of data?.allSpecialVehicle || []) {
    if (String(s.vehicleMode).toLowerCase() !== 'subway' || !s.vehicleRegex) continue;
    try {
      kinds.push({ re: new RegExp(s.vehicleRegex), name: s.name || 'New train', color: /^#[0-9a-f]{3,8}$/i.test(s.badgeColor) ? s.badgeColor : '#C6488C' });
    } catch {}
  }
  const sightings = [];
  const reports = [];
  for (const v of data?.vehiclePositions || []) {
    const cars = (v.consist || []).map(String).filter(Boolean);
    const t = Date.parse(v.eventTime);
    if (!cars.length || !/^\d{3}$/.test(v.vehicleId) || !t) continue;
    for (const c of cars) if (kinds.some((k) => k.re.test(c))) sightings.push({ car: Number(c), t, train: v.vehicleId });
    if (now - t <= RECENT_MS) reports.push({ id: v.vehicleId, cars, t });
  }
  // The same cars can appear under old train numbers, listed in either order and either in
  // full (1009-1012) or by end cars only (1009, 1012): keep only the latest report
  reports.sort((a, b) => b.t - a.t);
  const used = new Set();
  const trains = [];
  for (const r of reports) {
    const repeat = r.cars.some((c) => used.has(c));
    r.cars.forEach((c) => used.add(c));
    const kind = !repeat && kinds.find((k) => r.cars.some((c) => k.re.test(c)));
    if (kind) trains.push({ trainId: r.id, cars: r.cars, carsLabel: carsLabel(r.cars), name: kind.name, color: kind.color, seenAt: new Date(r.t).toISOString() });
  }
  return { trains, sightings };
}

// CQ400s run as fixed sets of four cars numbered in sequence: show "1009–1012"
function carsLabel(cars) {
  const n = cars.map(Number).sort((a, b) => a - b);
  if (n[n.length - 1] - n[0] === 3 && (n.length === 4 || n.length === 2)) return `${n[0]}–${n[n.length - 1]}`;
  return cars.join(', ');
}

// The log is keyed by each set's first car (1009 = cars 1009-1012). Returns true if changed.
function logSightings(log, sightings, now = Date.now()) {
  let changed = false;
  for (const { car, t, train } of sightings) {
    if (!(t >= LAUNCH) || t > now + 300000 || !(car >= 1001)) continue;
    const k = car - ((car - 1001) % 4);
    const iso = new Date(t).toISOString();
    if (!log[k]) { log[k] = { first: iso, last: iso, train }; changed = true; continue; }
    if (t < Date.parse(log[k].first)) { log[k].first = iso; changed = true; }
    if (t > Date.parse(log[k].last)) { log[k].last = iso; log[k].train = train; changed = true; }
  }
  return changed;
}

// Adds another log (the seed file, or a saved one) to this one
function mergeLog(log, other) {
  return logSightings(log, Object.entries(other || {}).flatMap(([k, s]) => [
    { car: Number(k), t: Date.parse(s.first), train: s.train },
    { car: Number(k), t: Date.parse(s.last), train: s.train },
  ]));
}

function setList(log) {
  return Object.entries(log).map(([k, s]) => ({ cars: `${k}–${+k + 3}`, ...s }));
}

module.exports = { VEHICLES_URL, VEHICLES_QUERY, findNewTrains, logSightings, mergeLog, setList };
