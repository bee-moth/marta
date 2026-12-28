// No-server data layer: calls the MARTA realtime API directly from the browser
// (MARTA allows cross-origin requests) and fills gaps from the bundled GTFS timetable.
// Produces the same shape the Node server's /api/arrivals returns, so app.js is shared.
(() => {
  const FEED_URL = 'https://developerservices.itsmarta.com/mcsmrail/itsmarta/railrealtimearrivals/developerservices/traindata';
  const TZ = 'America/New_York';
  const GTFS_WINDOW_SEC = 90 * 60;
  const GTFS_PER_GROUP = 4;
  const KEY_STORE = 'marta.apiKey';

  let schedule = null;
  let scheduleError = null;
  const schedulePromise = fetch('schedule.json', { cache: 'no-cache' })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((s) => { schedule = s; })
    .catch((e) => { scheduleError = e.message; });

  function apiKey() {
    try { return localStorage.getItem(KEY_STORE) || window.MARTA_API_KEY || ''; }
    catch { return window.MARTA_API_KEY || ''; }
  }

  window.loadBoard = async function loadBoard() {
    await schedulePromise;
    let feed = [];
    let feedError = null;
    const key = apiKey();
    const newTrainsPromise = loadNewTrains();
    if (window.MARTA_PROXY) {
      // Key lives on the server (marta-proxy.php); the browser never sees it.
      try {
        const res = await fetch(window.MARTA_PROXY, { cache: 'no-store' });
        const text = await res.text();
        let body;
        try { body = JSON.parse(text); } catch {
          throw new Error(text.trimStart().startsWith('<?php')
            ? 'the live-data file isn’t running (this host may not support PHP)'
            : res.status === 404 ? 'live-data file not found on the site' : 'unexpected response from the live-data file');
        }
        if (!res.ok || !Array.isArray(body)) throw new Error(body.error || `live-data file responded ${res.status}`);
        feed = body.map(normalize);
      } catch (e) {
        feedError = e.message === 'Failed to fetch' ? 'could not reach the live-data file' : e.message;
      }
    } else if (!key) {
      feedError = 'no API key set';
    } else {
      try {
        const res = await fetch(`${FEED_URL}?apiKey=${encodeURIComponent(key)}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(res.status === 400 || res.status === 401 ? 'MARTA rejected the API key' : `MARTA responded ${res.status}`);
        const body = await res.json();
        if (!Array.isArray(body)) throw new Error('unexpected response from MARTA');
        feed = body.map(normalize);
      } catch (e) {
        feedError = e.message === 'Failed to fetch' ? 'could not reach MARTA' : e.message;
      }
    }

    const newTrains = await newTrainsPromise;
    for (const a of feed) {
      if (a.source === 'live' && a.trainId && newTrains.has(a.trainId)) a.newTrain = newTrains.get(a.trainId);
    }

    const covered = new Set(feed.map(groupKey));
    const perGroup = {};
    const fill = upcoming()
      .filter((r) => !covered.has(groupKey(r)))
      .sort((a, b) => a.waitingSeconds - b.waitingSeconds)
      .filter((r) => (perGroup[groupKey(r)] = (perGroup[groupKey(r)] || 0) + 1) <= GTFS_PER_GROUP);

    const arrivals = feed.concat(fill);
    if (feedError && !arrivals.length) throw new Error(feedError);
    const counts = { live: 0, scheduled: 0, gtfs: 0 };
    arrivals.forEach((a) => counts[a.source]++);
    return {
      fetchedAt: new Date().toISOString(),
      demo: false,
      feedError,
      counts,
      schedule: schedule
        ? { state: 'ready', validThrough: schedule.validThrough, builtAt: schedule.builtAt }
        : { state: 'error', error: scheduleError || 'not loaded' },
      arrivals,
      // Every train MARTA reports as a new CQ400, even one with no arrivals listed yet
      newTrains: [...newTrains].map(([trainId, t]) => ({ trainId, ...t })),
      newSets: newTrains.sets || [], // every CQ400 set spotted so far
    };
  };

  // Which trains are new CQ400 railcars. MARTA's developer feed has no car numbers, so
  // the relay reads them from MARTA's trip-planner data. Optional: on any failure the
  // board simply shows no "New train" badges.
  async function loadNewTrains() {
    const found = new Map();
    if (!window.MARTA_PROXY) return found;
    try {
      const sep = window.MARTA_PROXY.includes('?') ? '&' : '?';
      const res = await fetch(`${window.MARTA_PROXY}${sep}feed=vehicles`, { cache: 'no-store' });
      const body = res.ok ? await res.json() : null;
      found.sets = body?.sets || [];
      for (const t of body?.trains || []) {
        if (t && t.trainId) found.set(String(t.trainId), { name: t.name || 'New train', color: t.color, cars: t.cars || [], carsLabel: t.carsLabel || (t.cars || []).join(', '), seenAt: t.seenAt || null });
      }
    } catch {}
    return found;
  }

  function groupKey(a) { return `${a.station}|${a.line}|${a.direction}`; }

  function normalize(a) {
    const secs = parseInt(a.WAITING_SECONDS, 10);
    const isRealtime = String(a.IS_REALTIME).toLowerCase() === 'true';
    return {
      source: isRealtime ? 'live' : 'scheduled',
      station: titleStation(a.STATION),
      line: (a.LINE || '').toUpperCase(),
      direction: (a.DIRECTION || '').toUpperCase(),
      destination: a.DESTINATION,
      trainId: a.TRAIN_ID || null,
      waitingSeconds: Number.isFinite(secs) ? secs : null,
      waitingTime: a.WAITING_TIME,
      nextArrival: a.NEXT_ARR,
      isRealtime,
      lat: parseFloat(a.LATITUDE) || null,
      lon: parseFloat(a.LONGITUDE) || null,
    };
  }
  function titleStation(s = '') {
    return s.replace(/\s+STATION$/i, '').toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
  }

  // ---------- GTFS timetable ----------
  function upcoming() {
    if (!schedule) return [];
    const { ymd, dow, yesterdayYmd, yesterdayDow, secOfDay } = nowInTz();
    const today = activeServices(ymd, dow);
    const yesterday = activeServices(yesterdayYmd, yesterdayDow);
    const now = Date.now();
    const out = [];
    for (const [station, line, dir, dest, svc, deltas] of schedule.patterns) {
      const onToday = today.has(svc);
      const onYesterday = yesterday.has(svc);
      if (!onToday && !onYesterday) continue;
      let t = 0;
      for (const d of deltas) {
        t += d;
        let wait = null;
        if (onToday) wait = t - secOfDay;
        if ((wait == null || wait < 0) && onYesterday && t >= 86400) wait = t - 86400 - secOfDay;
        if (wait == null || wait < 0 || wait > GTFS_WINDOW_SEC) continue;
        out.push({
          source: 'gtfs', station, line, direction: dir, destination: dest, trainId: null,
          waitingSeconds: wait,
          waitingTime: wait < 60 ? 'Due' : `${Math.round(wait / 60)} min`,
          nextArrival: new Date(now + wait * 1000).toLocaleTimeString('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
          isRealtime: false,
        });
      }
    }
    return out;
  }
  function activeServices(ymd, dow) {
    const set = new Set();
    for (const [id, s] of Object.entries(schedule.services)) {
      if (s.remove.includes(ymd)) continue;
      if (s.add.includes(ymd) || (s.days[dow] && ymd >= s.start && ymd <= s.end)) set.add(id);
    }
    return set;
  }
  function nowInTz(date = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
    }).formatToParts(date).map((x) => [x.type, x.value]));
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
    const y = new Date(Date.UTC(+p.year, +p.month - 1, +p.day - 1));
    const pad = (n) => String(n).padStart(2, '0');
    return {
      ymd: `${p.year}${p.month}${p.day}`, dow,
      yesterdayYmd: `${y.getUTCFullYear()}${pad(y.getUTCMonth() + 1)}${pad(y.getUTCDate())}`,
      yesterdayDow: (dow + 6) % 7,
      secOfDay: +p.hour * 3600 + +p.minute * 60 + +p.second,
    };
  }

  // ---------- API key setting (saved on this device only) ----------
  document.addEventListener('DOMContentLoaded', () => {
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar || window.MARTA_PROXY) return; // key is handled by the server
    const box = document.createElement('details');
    box.className = 'key-box';
    box.innerHTML = `<summary>MARTA API key</summary>
      <form id="keyForm">
        <input id="keyInput" type="text" autocomplete="off" spellcheck="false" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" aria-label="MARTA API key">
        <button type="submit">Save</button>
      </form>
      <p class="key-note">Saved on this device only. Without a key you’ll see scheduled times only.</p>`;
    sidebar.appendChild(box);
    const input = box.querySelector('#keyInput');
    try { input.value = localStorage.getItem(KEY_STORE) || ''; } catch {}
    if (!apiKey()) box.open = true;
    box.querySelector('#keyForm').addEventListener('submit', (e) => {
      e.preventDefault();
      try {
        const v = input.value.trim();
        v ? localStorage.setItem(KEY_STORE, v) : localStorage.removeItem(KEY_STORE);
      } catch {}
      box.open = false;
      document.getElementById('refreshBtn')?.click();
    });
  });
})();
