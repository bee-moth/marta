# MARTA Realtime

A MARTA rail arrivals board that combines the **live** MARTA Rail Realtime feed with the
**scheduled** MARTA GTFS timetable. Every train is labelled with where its time came from.

## Live vs scheduled

| Badge | Source | Meaning |
|---|---|---|
| **LIVE** (green, solid line bar) | Realtime feed, `IS_REALTIME: "true"` | A tracked train with a train ID. The ETA comes from its current position. |
| **SCHEDULED · MARTA FEED** (amber, dashed bar) | Realtime feed, `IS_REALTIME: "false"` | MARTA's feed is reporting the scheduled time. The train is not tracked. |
| **SCHEDULED · GTFS TIMETABLE** (amber, dashed bar) | `google_transit.zip` | The feed has nothing for this station + line + direction (or is down), so the time comes from the published timetable. |

Live and scheduled counts appear in the sidebar and on each station. A "Show scheduled" toggle
hides untracked trains. If the live feed fails, a banner says the board is showing scheduled times only.

## Features
- Every station, searchable, with line-colour dots and the next train's ETA
- Filter by line: Red, Gold, Blue, Green
- Station view grouped by direction (N/S/E/W), with live per-second countdowns
- Live and scheduled trains clearly separated (see above), with GTFS gap-filling
- Favorite stations get pinned to the top (saved in your browser)
- Refreshes every 15 s and pauses while the tab is hidden; the server caches the feed for 10 s
- Works on phones; follows your system's dark mode
- **Demo mode** with simulated data when no API key is set

## Live map
A map of tracked trains, refreshed with the arrivals board. Each live train is a dot in its
line's colour with an arrow showing its direction. Dots glide between updates and show train
numbers when you zoom in. Tap a train to see its next stops; tap a station to open its arrivals.
Scheduled trains have no position in MARTA's feed, so they aren't on the map, and the map says so.

- Wide screens (1100 px and up) show the station list, arrivals and map side by side.
- Phones and narrow windows switch between **Arrivals** and **Map** with tabs at the top.
- Track shapes and station locations come from the GTFS file (`node build-map-data.js` writes
  `public/map-data.json`). The map uses Leaflet and OpenStreetMap street tiles (no API key needed).

## New trains (CQ400)
MARTA's new Stadler CQ400 trains get a pink **★ New train** badge on their arrivals, a pink ring
and star on the map (with car numbers in the popup), and their own page, `new-trains.html`,
which lists only those trains with their line, destination and next stops.

MARTA's developer feed has no car numbers, so this comes from a second, undocumented source:
the data behind MARTA's own trip planner (`https://itsmarta.com/ride/graphql`, no key). It lists
the cars in each train (`vehiclePositions.consist`) and MARTA's definition of special trains
(`allSpecialVehicle`, e.g. "New MARTA Train" = cars 1001-1224). A train counts as new when one
of its cars matches; each set of cars is matched only to its latest report from the last 15
minutes (MARTA has listed sets both in full, 1009-1012, and by end cars only, 1009 and 1012). That endpoint doesn't allow cross-site requests, so the static site reads it through
`marta-proxy.php?feed=vehicles` (cached 30 s) and the Node server reads it directly. If MARTA
changes or removes it, the badges just stop appearing; nothing else is affected.

The page also lists every set spotted since launch, with first and last sightings. The relay keeps
this in `cq400-log.json`, which it creates next to itself (the Node server uses `data/`), starting
from `cq400-seed.json`. It updates whenever someone has the site open; MARTA also keeps the last
report for each train number, which fills some gaps. Don't delete `cq400-log.json` when re-uploading.

## Run it
Requires Node 18+. There are no dependencies to install.

```bash
cp .env.example .env      # then put your key in MARTA_API_KEY
npm start                 # http://localhost:3000
```

On first start, the server downloads the GTFS zip (about 18 MB) and builds a rail-only index in
`data/` (takes a few seconds). After that it refreshes every 24 h.

No key yet? Run `npm run demo` (or `npm start` with no key set) to use simulated data.

## API
`GET /api/arrivals` returns the normalized feed:

```json
{
  "fetchedAt": "2026-11-30T15:00:00.000Z",
  "demo": false,
  "arrivals": [
    { "station": "Airport", "line": "RED", "direction": "S", "destination": "Airport",
      "source": "live", "trainId": "401", "waitingSeconds": 107, "waitingTime": "1 min",
      "nextArrival": "11:52:49 AM", "isRealtime": true, "delay": "T582S",
      "lat": 33.660274, "lon": -84.447091, "stationRaw": "AIRPORT STATION", "eventTime": "..." }
  ]
}
```

`source` is `live`, `scheduled` or `gtfs`. The response also includes `counts`,
`feedError` (set when the live feed failed) and `schedule` (GTFS status and valid-through date).

## Notes
- GTFS station names ("Lindbergh Center", "SEC District") are mapped to the feed's names
  ("Lindbergh", "Omni Dome"). See `STATION_ALIASES` in `gtfs.js` if MARTA renames a station.
- GTFS times are only used where the feed has no rows for that station/line/direction, so the
  same trip is never listed twice.
- Behind a corporate proxy, start Node with `NODE_USE_ENV_PROXY=1` (Node 22.21+) so `fetch` uses it.

## Files
- `server.js`: HTTP server, MARTA proxy, cache, and field normalization
- `gtfs.js`: GTFS download, zip reader, rail schedule index, service-calendar logic
- `demo.js`: simulated feed in MARTA's exact response format
- `public/`: the UI (`index.html`, `styles.css`, `app.js`)

## Hosting on Cloudflare

Cloudflare's free plan runs the whole site. It serves the pages in `static/`, and `worker/index.js`
answers `/marta-proxy.php` in place of the PHP relay, so the pages are the same on either host.
A run every 5 minutes keeps the spotted-sets list going when nobody has the site open.

1. In the Cloudflare dashboard: Workers & Pages > Create application > GitHub, and pick this repo.
   Keep the name `marta` (it must match `wrangler.jsonc`), leave the build command empty and the
   deploy command as `npx wrangler deploy`.
2. In the new Worker: Settings > Variables and Secrets, add a **Secret** named `MARTA_API_KEY`.
3. Check the `workers.dev` address.
4. Settings > Domains & Routes > Add > Custom Domain. Delete the hostname's old DNS record first.

After that, every push to `main` deploys. Run `node build-static.js` before pushing changes to
`public/`. The sightings are stored in the Worker's Durable Object and survive deploys.

## Phone / no-server version (`static/`)
`static/` is a plain website: no server, no terminal. The browser calls MARTA directly
(MARTA's API allows this) and fills gaps from the bundled timetable (`schedule.json`).
Upload the folder's files to any web host (your own site, GitHub Pages, Netlify, and so on)
and open it on your phone. Use "Add to Home Screen" to get an app icon.

- **API key, hidden (default):** put your key in `marta-proxy.php`. The page asks that file for
  live data, so the key stays on the server and visitors don't enter anything. Needs a host
  that runs PHP (most cPanel hosts, including A Small Orange). It caches MARTA for 10 s.
- **API key in the page (any host, including GitHub Pages):** in `config.js`, delete the
  `MARTA_PROXY` line and set `MARTA_API_KEY`. Anyone can read it there.
- With neither, visitors can paste their own key into the "MARTA API key" box on the page.
- **New timetable:** when MARTA publishes a new GTFS file, run `npm start` once (it downloads
  and indexes it), then `node build-map-data.js` and `node build-static.js`, and re-upload
  `schedule.json` and `map-data.json`.
