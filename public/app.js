(() => {
  const REFRESH_MS = 30000; // trains' countdowns still tick every second between refreshes
  const LINE_ORDER = ['RED', 'GOLD', 'BLUE', 'GREEN'];
  const DIR_NAMES = { N: 'Northbound', S: 'Southbound', E: 'Eastbound', W: 'Westbound' };

  const $ = (id) => document.getElementById(id);
  const state = {
    arrivals: [],
    fetchedAt: 0,
    lastOk: 0,
    error: null,
    line: 'ALL',
    showScheduled: load('marta.showScheduled', true),
    counts: null,
    feedError: null,
    schedule: null,
    query: '',
    selected: load('marta.selected', null),
    favs: new Set(load('marta.favs', [])),
  };

  // ---------- data ----------
  async function refresh() {
    $('refreshBtn').classList.add('spin');
    try {
      // Static (no-server) build defines window.loadBoard; the server build uses the API.
      const body = window.loadBoard ? await window.loadBoard() : await (async () => {
        const res = await fetch('/api/arrivals', { cache: 'no-store' });
        const b = await res.json();
        if (!res.ok) throw new Error(b.error || `HTTP ${res.status}`);
        return b;
      })();
      state.arrivals = body.arrivals;
      state.fetchedAt = Date.parse(body.fetchedAt) || Date.now();
      // Absolute arrival time so countdowns keep ticking between refreshes
      for (const a of state.arrivals) {
        a.arriveAt = a.waitingSeconds == null ? null : state.fetchedAt + a.waitingSeconds * 1000;
      }
      state.lastOk = Date.now();
      state.error = null;
      state.counts = body.counts;
      state.feedError = body.feedError;
      state.schedule = body.schedule;
      $('demoBadge').hidden = !body.demo;
    } catch (err) {
      state.error = err.message;
    } finally {
      $('refreshBtn').classList.remove('spin');
      render();
    }
  }

  // ---------- helpers ----------
  function secsLeft(a) {
    return a.arriveAt == null ? Infinity : Math.round((a.arriveAt - Date.now()) / 1000);
  }
  const isLive = (a) => a.source === 'live';
  const SOURCE_LABEL = {
    live: 'Live',
    scheduled: 'Scheduled · MARTA feed',
    gtfs: 'Scheduled · GTFS timetable',
  };
  const SOURCE_HELP = {
    live: 'Real-time: this train is being tracked right now',
    scheduled: 'Not tracked: MARTA’s feed is reporting the scheduled time for this trip',
    gtfs: 'Not tracked: no feed data for this line/direction, so this comes from the published GTFS timetable',
  };
  function etaLabel(a) {
    const s = secsLeft(a);
    if (!Number.isFinite(s)) return a.waitingTime || '—';
    if (!isLive(a)) return s < 60 ? 'Due' : `${Math.floor(s / 60)} min`;
    if (s <= 0) return /arriv|board/i.test(a.waitingTime) ? a.waitingTime : 'Now';
    if (s < 60) return 'Arriving';
    return `${Math.floor(s / 60)} min`;
  }
  // New CQ400 railcars (MARTA calls them "New MARTA Train"); colour comes from MARTA
  const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : '');
  function newTrainBadge(a) {
    const n = a.newTrain;
    if (!n) return '';
    const cars = n.cars?.length ? ` · cars ${n.cars.join(', ')}` : '';
    const color = safeColor(n.color);
    return `<span class="new-badge"${color ? ` style="--new:${color}"` : ''} title="${esc(`${n.name || 'New train'} (CQ400)${cars}`)}">★ New train</span>`;
  }
  function visible(list) {
    return list.filter((a) =>
      (state.line === 'ALL' || a.line === state.line) && (state.showScheduled || isLive(a)));
  }
  function byStation() {
    const map = new Map();
    for (const a of state.arrivals) {
      if (!map.has(a.station)) map.set(a.station, []);
      map.get(a.station).push(a);
    }
    return map;
  }
  function linesOf(list) {
    return LINE_ORDER.filter((l) => list.some((a) => a.line === l));
  }
  function shortTime(t) {
    return String(t || '').replace(/^0/, '').replace(/:(\d\d):\d\d\s/, ':$1 ');
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function load(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }

  // ---------- render ----------
  function render() {
    renderStatus();
    renderList();
    renderDetail();
    window.dispatchEvent(new Event('marta:render')); // lets the map follow along
  }

  function renderStatus() {
    const dot = $('statusDot');
    const txt = $('statusText');
    if (state.error) {
      dot.className = 'dot err';
      txt.textContent = state.lastOk ? `Error: ${state.error} (showing last data)` : `Error: ${state.error}`;
    } else if (state.lastOk) {
      dot.className = state.feedError ? 'dot warn' : 'dot ok';
      const ago = Math.round((Date.now() - state.lastOk) / 1000);
      txt.textContent = ago < 5 ? 'Updated just now' : `Updated ${ago}s ago`;
    }
    const banner = $('feedBanner');
    banner.hidden = !state.feedError;
    if (state.feedError) banner.textContent = `Live feed unavailable: ${state.feedError}. Showing scheduled times only. These trains are not being tracked.`;
    const c = state.counts;
    $('sourceSummary').innerHTML = c
      ? `<span class="src-dot live"></span>${c.live} live <span class="sep">·</span> <span class="src-dot sched"></span>${c.scheduled + c.gtfs} scheduled`
      : '';
    const sch = state.schedule;
    $('scheduleInfo').textContent = !sch ? '' :
      sch.state === 'ready' ? `GTFS timetable loaded${sch.validThrough ? `, valid through ${sch.validThrough}` : ''}` :
      sch.state === 'loading' ? 'Loading GTFS timetable…' :
      sch.error ? `GTFS timetable unavailable: ${sch.error}` : '';
  }

  let lastListSig = null;
  function renderList() {
    const stations = byStation();
    const q = state.query.trim().toLowerCase();
    const rows = [...stations.entries()]
      .filter(([name, list]) =>
        (!q || name.toLowerCase().includes(q)) &&
        (state.line === 'ALL' || list.some((a) => a.line === state.line)))
      .sort(([a], [b]) => a.localeCompare(b));

    const favRows = rows.filter(([n]) => state.favs.has(n));
    const otherRows = rows.filter(([n]) => !state.favs.has(n));

    const soonestHtml = (list) => {
      const relevant = visible(list);
      const soonest = relevant.reduce((m, a) => (secsLeft(a) < secsLeft(m) ? a : m), relevant[0]);
      if (!soonest) return { cls: 'soonest', title: '', html: '' };
      return {
        cls: `soonest${isLive(soonest) ? '' : ' sched'}`,
        title: SOURCE_LABEL[soonest.source],
        html: (isLive(soonest) ? '' : '<i class="clock-ic" aria-label="Scheduled"></i>') + esc(etaLabel(soonest)),
      };
    };

    // If the same stations are listed, only update the times in place. Rebuilding the
    // list every second would reset scrolling and interrupt touch scrolling on phones.
    const listEl = $('stationList');
    const sig = JSON.stringify([favRows.map(([n]) => n), otherRows.map(([n]) => n), state.selected,
      rows.map(([, l]) => linesOf(l).join('')), rows.length ? '' : state.arrivals.length]);
    if (sig === lastListSig) {
      for (const li of listEl.querySelectorAll('.station-item')) {
        const el = li.querySelector('.soonest');
        const s = soonestHtml(stations.get(li.dataset.station) || []);
        if (el.innerHTML !== s.html) el.innerHTML = s.html;
        if (el.className !== s.cls) el.className = s.cls;
        if (el.title !== s.title) el.title = s.title;
      }
      return;
    }
    lastListSig = sig;

    const item = ([name, list]) => {
      const s = soonestHtml(list);
      return `<li class="station-item${name === state.selected ? ' selected' : ''}" data-station="${esc(name)}" tabindex="0">
        <span class="name">${state.favs.has(name) ? '★ ' : ''}${esc(name)}</span>
        <span class="meta">
          <span class="dots">${linesOf(list).map((l) => `<i class="sw ${l}"></i>`).join('')}</span>
          <span class="${s.cls}" title="${esc(s.title)}">${s.html}</span>
        </span>
      </li>`;
    };

    let html = '';
    if (favRows.length) html += `<li class="group">Favorites</li>${favRows.map(item).join('')}<li class="group">All stations</li>`;
    html += otherRows.map(item).join('');
    if (!rows.length) html = `<li class="none">${state.arrivals.length ? 'No matching stations' : 'Loading stations…'}</li>`;
    const focused = document.activeElement?.dataset?.station;
    const scrollTop = listEl.scrollTop;
    listEl.innerHTML = html;
    listEl.scrollTop = scrollTop;
    if (focused) listEl.querySelector(`[data-station="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  function renderDetail() {
    const list = state.selected ? byStation().get(state.selected) : null;
    $('empty').hidden = !!list;
    $('detail').hidden = !list;
    if (!list) return;

    $('stationName').textContent = state.selected;
    $('stationLines').innerHTML = linesOf(list).map((l) => `<span class="line-pill ${l}">${l}</span>`).join('');
    const fav = state.favs.has(state.selected);
    $('favBtn').setAttribute('aria-pressed', fav);
    $('favBtn').textContent = fav ? '★ Favorited' : '☆ Favorite';

    const filtered = visible(list);
    const nLive = filtered.filter(isLive).length;
    $('stationSummary').innerHTML = `<span class="src-dot live"></span>${nLive} live <span class="sep">·</span> <span class="src-dot sched"></span>${filtered.length - nLive} scheduled`;
    const groups = {};
    for (const a of filtered) (groups[a.direction] ||= []).push(a);
    const dirOrder = ['N', 'S', 'E', 'W'].filter((d) => groups[d]).concat(Object.keys(groups).filter((d) => !DIR_NAMES[d]));

    $('directions').innerHTML = dirOrder.length
      ? dirOrder.map((d) => {
          const trains = groups[d].slice().sort((x, y) => secsLeft(x) - secsLeft(y));
          return `<div class="dir-card">
            <h3>${esc(DIR_NAMES[d] || d)}</h3>
            ${trains.map((a) => {
              const lbl = etaLabel(a);
              const live = isLive(a);
              const now = live && !/min/.test(lbl);
              return `<div class="arrival ${live ? 'is-live' : 'is-sched'}" title="${esc(SOURCE_HELP[a.source])}">
                <span class="bar ${esc(a.line)}"></span>
                <div>
                  <div class="dest">${esc(a.destination)}</div>
                  <div class="sub">
                    <span class="src-badge ${live ? 'live' : 'sched'}">${live ? '<span class="pulse"></span>' : '<i class="clock-ic"></i>'}${esc(SOURCE_LABEL[a.source])}</span>
                    <span>${esc(a.line)} line</span>
                    ${a.trainId ? `<span>Train ${esc(a.trainId)}</span>` : ''}
                    ${newTrainBadge(a)}
                  </div>
                </div>
                <div class="eta">
                  <div class="big${now ? ' now' : ''}">${esc(lbl)}</div>
                  <div class="clock">${live ? 'est.' : 'sched.'} ${esc(shortTime(a.nextArrival))}</div>
                </div>
              </div>`;
            }).join('')}
          </div>`;
        }).join('')
      : `<div class="dir-card"><div class="none">No upcoming ${state.showScheduled ? '' : 'live '}trains${state.line !== 'ALL' ? ` on the ${state.line} line` : ''}.${state.showScheduled ? '' : ' Turn on “Show scheduled” to see timetable departures.'}</div></div>`;
  }

  // ---------- events ----------
  function select(name) {
    state.selected = name;
    save('marta.selected', name);
    render();
    if (matchMedia('(max-width: 760px)').matches) $('detail').scrollIntoView({ behavior: 'smooth' });
  }

  // Tabs (phones and narrow windows). Wide screens show both views side by side.
  function showTab(tab) {
    state.tab = tab === 'map' ? 'map' : 'arrivals';
    document.body.dataset.tab = state.tab;
    document.querySelectorAll('.tabs [role="tab"]').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === state.tab));
    save('marta.tab', state.tab);
    window.dispatchEvent(new Event('marta:tab'));
  }
  document.querySelector('.tabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('[role="tab"]');
    if (b) showTab(b.dataset.tab);
  });
  $('mapBtn')?.addEventListener('click', () => {
    showTab('map');
    window.dispatchEvent(new CustomEvent('marta:showStation', { detail: state.selected }));
  });
  showTab(load('marta.tab', 'arrivals'));

  window.marta = { state, select, showTab, etaLabel, safeColor };

  $('stationList').addEventListener('click', (e) => {
    const li = e.target.closest('.station-item');
    if (li) select(li.dataset.station);
  });
  $('stationList').addEventListener('keydown', (e) => {
    const li = e.target.closest('.station-item');
    if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(li.dataset.station); }
  });
  $('search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });
  $('lineFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    state.line = btn.dataset.line;
    document.querySelectorAll('#lineFilters .chip').forEach((c) => c.classList.toggle('active', c === btn));
    render();
  });
  $('favBtn').addEventListener('click', () => {
    const s = state.selected;
    state.favs.has(s) ? state.favs.delete(s) : state.favs.add(s);
    save('marta.favs', [...state.favs]);
    render();
  });
  $('refreshBtn').addEventListener('click', refresh);
  $('showScheduled').checked = state.showScheduled;
  $('showScheduled').addEventListener('change', (e) => {
    state.showScheduled = e.target.checked;
    save('marta.showScheduled', state.showScheduled);
    render();
  });

  // Tick countdowns every second; poll every 30 s (paused while the browser tab is hidden).
  setInterval(() => { if (state.lastOk) render(); }, 1000);
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - state.lastOk > REFRESH_MS) refresh();
  });

  refresh();
})();
