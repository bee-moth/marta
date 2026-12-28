// "New trains" page: lists only the new CQ400 trains, with their line, destination
// and next stops. Uses the same data as the main board (window.loadBoard in the
// no-server build, /api/arrivals with the Node server).
(() => {
  const REFRESH_MS = 30000;
  const LINE_NAMES = { RED: 'Red', GOLD: 'Gold', BLUE: 'Blue', GREEN: 'Green' };
  const LINE_BY_DIGIT = { 1: 'BLUE', 2: 'GREEN', 3: 'GOLD', 4: 'RED' }; // MARTA run numbers
  const DIR_NAMES = { N: 'Northbound', S: 'Southbound', E: 'Eastbound', W: 'Westbound' };
  const $ = (id) => document.getElementById(id);
  let data = null;
  let lastOk = 0;
  let error = null;

  async function refresh() {
    $('refreshBtn').classList.add('spin');
    try {
      const body = window.loadBoard ? await window.loadBoard() : await (async () => {
        const res = await fetch('/api/arrivals', { cache: 'no-store' });
        const b = await res.json();
        if (!res.ok) throw new Error(b.error || `HTTP ${res.status}`);
        return b;
      })();
      const fetchedAt = Date.parse(body.fetchedAt) || Date.now();
      for (const a of body.arrivals) a.arriveAt = a.waitingSeconds == null ? null : fetchedAt + a.waitingSeconds * 1000;
      data = body;
      lastOk = Date.now();
      error = null;
    } catch (e) {
      error = e.message;
    } finally {
      $('refreshBtn').classList.remove('spin');
      render();
    }
  }

  const secsLeft = (a) => (a.arriveAt == null ? Infinity : Math.round((a.arriveAt - Date.now()) / 1000));
  function eta(a) {
    const s = secsLeft(a);
    if (!Number.isFinite(s)) return a.waitingTime || '—';
    if (s <= 0) return /arriv|board/i.test(a.waitingTime) ? a.waitingTime : 'Now';
    if (s < 60) return 'Arriving';
    return `${Math.floor(s / 60)} min`;
  }
  const shortTime = (t) => String(t || '').replace(/^0/, '').replace(/:(\d\d):\d\d\s/, ':$1 ');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : '');

  // One entry per new train: its live arrival rows (if any) give line, destination and stops
  function trains() {
    if (!data) return [];
    const byId = new Map();
    for (const t of data.newTrains || []) byId.set(t.trainId, { ...t, stops: [] });
    for (const a of data.arrivals) {
      if (!a.newTrain || a.source !== 'live' || !a.trainId) continue;
      if (!byId.has(a.trainId)) byId.set(a.trainId, { trainId: a.trainId, ...a.newTrain, stops: [] });
      byId.get(a.trainId).stops.push(a);
    }
    const out = [...byId.values()].map((t) => {
      const stops = t.stops.slice().sort((x, y) => secsLeft(x) - secsLeft(y)).filter((a) => secsLeft(a) > -60);
      const first = stops[0] || t.stops[0];
      return {
        ...t,
        stops,
        line: first?.line || LINE_BY_DIGIT[String(t.trainId)[0]] || '',
        destination: first?.destination || null,
        direction: first?.direction || null,
      };
    });
    const order = ['RED', 'GOLD', 'BLUE', 'GREEN'];
    return out.sort((a, b) => order.indexOf(a.line) - order.indexOf(b.line) || a.trainId.localeCompare(b.trainId));
  }

  // Every set seen since launch. Rebuilt only when something in it changes.
  let setsHtml = '';
  function renderSets() {
    const sets = data?.newSets || [];
    $('ntSets').hidden = !sets.length;
    const running = new Map((data?.newTrains || []).map((t) => [t.carsLabel, t.trainId]));
    const day = (t) => new Date(t).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
    const train = (id) => `${LINE_NAMES[LINE_BY_DIGIT[String(id)[0]]] || 'Train'} ${id}`;
    const html = sets.map((s) => {
      const now = running.get(s.cars);
      const fresh = Date.now() - Date.parse(s.first) < 7 * 86400000;
      return `<li>
        <div><b>${esc(s.cars)}</b>${fresh ? ' <span class="new-badge">New this week</span>' : ''}<div class="nt-first">First spotted ${esc(day(s.first))}</div></div>
        <div class="nt-seen${now ? ' on' : ''}">${now ? `Running now<br>${esc(train(now))}` : `Last seen ${esc(day(s.last))}<br>${esc(train(s.train))}`}</div>
      </li>`;
    }).join('');
    if (html === setsHtml) return;
    setsHtml = html;
    $('setsList').innerHTML = html;
    $('setsCount').textContent = sets.length;
  }

  function render() {
    renderSets();
    const dot = $('statusDot');
    const txt = $('statusText');
    if (error) {
      dot.className = 'dot err';
      txt.textContent = lastOk ? `Error: ${error} (showing last data)` : `Error: ${error}`;
    } else if (lastOk) {
      dot.className = data?.feedError ? 'dot warn' : 'dot ok';
      const ago = Math.round((Date.now() - lastOk) / 1000);
      txt.textContent = ago < 5 ? 'Updated just now' : `Updated ${ago}s ago`;
    }
    const banner = $('ntBanner');
    banner.hidden = !data?.feedError;
    if (data?.feedError) banner.textContent = `Live feed unavailable: ${data.feedError}. Next stops may be missing.`;

    const list = trains();
    const el = $('ntList');
    if (!data) { el.innerHTML = error ? '' : '<div class="nt-empty">Loading…</div>'; return; }
    if (!list.length) {
      el.innerHTML = `<div class="nt-empty"><h2>No new trains running right now</h2>
        <p>MARTA isn’t reporting any CQ400 trains in service at the moment. Check back later; this page refreshes every 30 seconds.</p></div>`;
      return;
    }
    el.innerHTML = list.map((t) => {
      const color = safeColor(t.color);
      const next = t.stops[0];
      const later = t.stops.slice(1, 4);
      const lineName = LINE_NAMES[t.line] || t.line || 'Unknown';
      return `<article class="nt-card"${color ? ` style="--new:${color}"` : ''}>
        <div class="nt-top">
          <span class="line-pill ${esc(t.line)}">${esc(t.line || '—')}</span>
          <span class="nt-train">Train ${esc(t.trainId)}</span>
          <span class="new-badge">★ New train</span>
        </div>
        <div class="nt-dest">${t.destination ? `To ${esc(t.destination)}` : `${esc(lineName)} line`}</div>
        <div class="nt-meta">${t.direction ? `${esc(DIR_NAMES[t.direction] || t.direction)} · ` : ''}${esc(lineName)} line${t.carsLabel ? ` · cars ${esc(t.carsLabel)}` : ''}</div>
        ${next ? `<div class="nt-next">
            <div><div class="nt-label">Next stop</div><div class="nt-stop">${esc(next.station)}</div></div>
            <div class="nt-eta"><div class="big">${esc(eta(next))}</div><div class="clock">est. ${esc(shortTime(next.nextArrival))}</div></div>
          </div>
          ${later.length ? `<ol class="nt-later">${later.map((a) => `<li><span>${esc(a.station)}</span><span>${esc(eta(a))}</span></li>`).join('')}</ol>` : ''}`
        : `<div class="nt-next nt-unknown">Next stop not available: this train isn’t in MARTA’s arrivals feed right now (it may be laying over or out of service).</div>`}
      </article>`;
    }).join('');
  }

  $('refreshBtn').addEventListener('click', refresh);
  setInterval(() => { if (lastOk) render(); }, 1000);
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastOk > REFRESH_MS) refresh();
  });
  refresh();
})();

// Light-colour buttons on the CQ400 drawing
(() => {
  const svg = document.getElementById('cqFront');
  const group = document.querySelector('.cq-line-btns');
  if (!svg || !group) return;
  group.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-line]');
    if (!b) return;
    svg.style.setProperty('--lights', `var(--${b.dataset.line})`);
    group.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
  });
})();
