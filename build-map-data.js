// Builds public/map-data.json: the four rail lines' track shapes and station locations,
// taken from MARTA's GTFS file (data/google_transit.zip, downloaded by the server).
//   node build-map-data.js
const fs = require('fs');
const path = require('path');
const { openZip, readCsv, streamCsv, STATION_ALIASES } = require('./gtfs');

const LINE_ORDER = ['RED', 'GOLD', 'BLUE', 'GREEN'];

function titleStation(s = '') {
  const t = s.replace(/\s+STATION$/i, '').toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
  return STATION_ALIASES[t] || t;
}

// Drop points closer than ~25 m to the last kept one, round to ~1 m.
function simplify(pts) {
  const out = [];
  for (const p of pts) {
    const q = [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5];
    const last = out[out.length - 1];
    if (!last || Math.hypot((q[0] - last[0]) * 111000, (q[1] - last[1]) * 92000) > 25) out.push(q);
  }
  const end = pts[pts.length - 1];
  if (end) out[out.length - 1] = [Math.round(end[0] * 1e5) / 1e5, Math.round(end[1] * 1e5) / 1e5];
  return out;
}

(async () => {
  const zip = openZip(path.join(__dirname, 'data', 'google_transit.zip'));

  const railRoutes = {};
  for (const r of await readCsv(zip, 'routes.txt')) {
    if (r.route_type === '1') railRoutes[r.route_id] = r.route_short_name.toUpperCase();
  }

  // Count trips per (line, shape) so we can pick each line's full-length patterns
  const shapeLine = {};
  const shapeTrips = {};
  const railTrips = new Set();
  for (const t of await readCsv(zip, 'trips.txt')) {
    const line = railRoutes[t.route_id];
    if (!line) continue;
    railTrips.add(t.trip_id);
    if (!t.shape_id) continue;
    shapeLine[t.shape_id] = line;
    shapeTrips[t.shape_id] = (shapeTrips[t.shape_id] || 0) + 1;
  }

  const shapes = {};
  await streamCsv(zip, 'shapes.txt', (r) => {
    if (!shapeLine[r.shape_id]) return;
    (shapes[r.shape_id] ||= []).push([Number(r.shape_pt_sequence), Number(r.shape_pt_lat), Number(r.shape_pt_lon)]);
  });

  // For each line keep the longest shape: it covers the whole line end to end
  const lines = {};
  for (const [id, pts] of Object.entries(shapes)) {
    const line = shapeLine[id];
    pts.sort((a, b) => a[0] - b[0]);
    if (!lines[line] || pts.length > lines[line].raw.length) lines[line] = { raw: pts };
  }

  // Stations: parent stations of the platforms rail trips stop at
  const stopsRaw = await readCsv(zip, 'stops.txt');
  const byId = Object.fromEntries(stopsRaw.map((s) => [s.stop_id, s]));
  const railStops = new Set();
  await streamCsv(zip, 'stop_times.txt', (r) => { if (railTrips.has(r.trip_id)) railStops.add(r.stop_id); });
  const stations = {};
  for (const id of railStops) {
    const s = byId[id];
    if (!s) continue;
    const parent = (s.parent_station && byId[s.parent_station]) || s;
    const name = titleStation(parent.stop_name);
    if (!stations[name]) stations[name] = [Number(parent.stop_lat), Number(parent.stop_lon)];
  }

  const out = {
    builtAt: new Date().toISOString(),
    lines: LINE_ORDER.filter((l) => lines[l]).map((l) => ({ line: l, path: simplify(lines[l].raw.map((p) => [p[1], p[2]])) })),
    stations: Object.entries(stations).sort(([a], [b]) => a.localeCompare(b)).map(([name, [lat, lon]]) => ({ name, lat, lon })),
  };
  const file = path.join(__dirname, 'public', 'map-data.json');
  fs.writeFileSync(file, JSON.stringify(out));
  console.log(`map-data.json: ${out.lines.map((l) => `${l.line} ${l.path.length} pts`).join(', ')}; ${out.stations.length} stations; ${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
})();
