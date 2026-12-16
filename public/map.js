// Live train map. Listens to the arrivals board (app.js) through window events and
// draws tracked trains on a Leaflet map. Only live trains have a position, so
// scheduled trains are never drawn.
(() => {
  // OpenStreetMap's standard tiles: no API key; credit required (shown in the corner).
  // They only come in a light style, so dark mode darkens the street layer with CSS.
  const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  const LINE_NAMES = { RED: 'Red', GOLD: 'Gold', BLUE: 'Blue', GREEN: 'Green' };
  const COMPASS = { N: 0, E: 90, S: 180, W: 270 };
  const ANIM_MS = 2500;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const darkScheme = matchMedia('(prefers-color-scheme: dark)');

  let map = null;
  let tiles = null;
  let trainLayer = null;
  let countControl = null;
  const stationMarkers = new Map(); // name -> circleMarker
  const trains = new Map();         // key -> { marker, lat, lon, bearing, anim, key }
  let last = { fetchedAt: null, line: null, selected: null };
  let pendingFit = null;

  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function init() {
    const el = document.getElementById('map');
    if (!el) return;
    if (!window.L) {
      el.innerHTML = '<div class="map-error">The map couldn’t load. Check your connection and reload the page.</div>';
      return;
    }
    map = L.map(el, { zoomControl: true, attributionControl: true, minZoom: 9, maxZoom: 18, zoomSnap: 0.25 })
      .setView([33.765, -84.39], 11);
    map.attributionControl.setPrefix(false);
    setTiles();
    darkScheme.addEventListener?.('change', setTiles);

    trainLayer = L.layerGroup().addTo(map);

    // Zoomed out: small dots without numbers so downtown doesn't pile up
    const zoomClass = () => el.classList.toggle('zoomed-out', map.getZoom() < 13);
    map.on('zoomend', zoomClass);
    zoomClass();

    countControl = L.control({ position: 'bottomleft' });
    countControl.onAdd = () => {
      const div = L.DomUtil.create('div', 'map-count');
      L.DomEvent.disableClickPropagation(div);
      return div;
    };
    countControl.addTo(map);

    fetch('map-data.json?v=6')
      .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(drawNetwork)
      .catch(() => setCount('Couldn’t load the track map. Trains are still shown.'));

    window.addEventListener('marta:render', onRender);
    window.addEventListener('marta:tab', () => setTimeout(() => { map.invalidateSize(); fitIfVisible(); }, 0));
    window.addEventListener('marta:showStation', (e) => focusStation(e.detail, true));
    window.addEventListener('resize', () => map.invalidateSize());
    if (window.marta?.state) onRender();
  }

  function setTiles() {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === 'dark'
      : darkScheme.matches;
    map.getContainer().classList.toggle('dark-tiles', dark);
    if (tiles) return;
    tiles = L.tileLayer(TILE_URL, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(map);
    tiles.bringToBack();
  }

  // Shared trunks: each line is drawn wide, then Gold and Green are drawn again
  // narrow on top, so Red/Gold and Blue/Green sections show both colours.
  function drawNetwork(data) {
    const byLine = Object.fromEntries(data.lines.map((l) => [l.line, l.path]));
    const all = data.lines.flatMap((l) => l.path);
    if (all.length && !window.marta?.state?.selected) { pendingFit = L.latLngBounds(all); fitIfVisible(); }
    const color = (l) => css(`--${l}`) || '#888';
    for (const l of ['GOLD', 'GREEN', 'RED', 'BLUE']) {
      if (byLine[l]) L.polyline(byLine[l], { color: color(l), weight: 7, opacity: 0.9, interactive: false }).addTo(map);
    }
    for (const l of ['GOLD', 'GREEN']) {
      if (byLine[l]) L.polyline(byLine[l], { color: color(l), weight: 3, opacity: 1, interactive: false }).addTo(map);
    }
    for (const s of data.stations) {
      const m = L.circleMarker([s.lat, s.lon], {
        radius: 5, weight: 2, color: css('--text') || '#222', fillColor: css('--panel') || '#fff', fillOpacity: 1,
        className: 'station-marker',
      }).addTo(map);
      m.bindTooltip(s.name, { direction: 'top', offset: [0, -6] });
      m.on('click', () => {
        if (!wideLayout()) window.marta?.showTab('arrivals');
        window.marta?.select(s.name);
      });
      stationMarkers.set(s.name, m);
    }
    trainLayer.bringToFront?.();
    highlightStation(window.marta?.state?.selected);
  }

  // fitBounds on a hidden (zero-size) map zooms all the way in, so wait until it's shown
  function fitIfVisible() {
    if (!pendingFit || !map) return;
    const size = map.getSize();
    if (size.x > 0 && size.y > 0) { map.fitBounds(pendingFit, { padding: [24, 24] }); pendingFit = null; }
  }

  function wideLayout() { return matchMedia('(min-width: 1100px)').matches; }

  // ---------- trains ----------
  function onRender() {
    const state = window.marta?.state;
    if (!state || !map) return;
    if (state.fetchedAt !== last.fetchedAt) { updateTrains(state); last.fetchedAt = state.fetchedAt; }
    if (state.line !== last.line) { applyLineFilter(state.line); last.line = state.line; }
    if (state.selected !== last.selected) { highlightStation(state.selected); focusStation(state.selected, false); last.selected = state.selected; }
    for (const t of trains.values()) if (t.marker.isPopupOpen()) t.marker.setPopupContent(popupContent(t.key));
  }

  function liveTrains(state) {
    const groups = new Map();
    for (const a of state.arrivals) {
      if (a.source !== 'live' || !a.trainId || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
      const key = `${a.line}-${a.trainId}`;
      if (!groups.has(key)) groups.set(key, { key, line: a.line, trainId: a.trainId, direction: a.direction, destination: a.destination, lat: a.lat, lon: a.lon, newTrain: null, stops: [] });
      const g = groups.get(key);
      g.stops.push(a);
      if (a.newTrain) g.newTrain = a.newTrain;
    }
    return groups;
  }

  function updateTrains(state) {
    const live = liveTrains(state);
    for (const [key, t] of trains) {
      if (!live.has(key)) { cancelAnimationFrame(t.anim); trainLayer.removeLayer(t.marker); trains.delete(key); }
    }
    for (const [key, g] of live) {
      let t = trains.get(key);
      if (!t) {
        const marker = L.marker([g.lat, g.lon], { icon: trainIcon(g), keyboard: true, title: markerTitle(g), riseOnHover: true, zIndexOffset: g.newTrain ? 500 : 0 });
        marker.bindPopup(() => popupContent(key), { className: 'train-popup', autoPanPadding: [24, 24] });
        marker.addTo(trainLayer);
        t = { key, marker, lat: g.lat, lon: g.lon, bearing: COMPASS[g.direction] ?? 0, anim: 0, isNew: !!g.newTrain };
        trains.set(key, t);
      } else {
        // A train can be recognised as a new railcar after its marker was drawn
        if (t.isNew !== !!g.newTrain) {
          t.isNew = !!g.newTrain;
          t.marker.setIcon(trainIcon(g));
          t.marker.setZIndexOffset(t.isNew ? 500 : 0);
          t.marker.getElement()?.setAttribute('title', markerTitle(g));
        }
        const moved = distanceM(t.lat, t.lon, g.lat, g.lon);
        if (moved > 15) t.bearing = bearing(t.lat, t.lon, g.lat, g.lon);
        animateTo(t, g.lat, g.lon);
        t.lat = g.lat; t.lon = g.lon;
      }
      t.data = g;
      setRotation(t);
    }
    applyLineFilter(state.line);
    const n = live.size;
    const nNew = [...live.values()].filter((g) => g.newTrain).length;
    const newNote = nNew ? ` · <span class="new-star">★</span> <b>${nNew}</b> new train${nNew === 1 ? '' : 's'} (CQ400)` : '';
    setCount(n
      ? `<span class="src-dot live"></span><b>${n}</b> live train${n === 1 ? '' : 's'} shown${newNote} · scheduled trains have no location, so they aren’t on the map`
      : 'No live trains right now. Scheduled trains have no location, so they aren’t on the map.');
  }

  function markerTitle(g) {
    return `${LINE_NAMES[g.line] || g.line} line train ${g.trainId} to ${g.destination}${g.newTrain ? ' (new CQ400 train)' : ''}`;
  }

  function trainIcon(g) {
    const color = g.newTrain && window.marta?.safeColor?.(g.newTrain.color);
    return L.divIcon({
      className: `train-icon${g.newTrain ? ' is-new' : ''}`,
      html: `<div class="train-dot ${esc(g.line)}${g.newTrain ? ' new-train' : ''}"${color ? ` style="--new:${color}"` : ''}><span class="train-arrow"></span><span class="train-id">${esc(g.trainId)}</span>${g.newTrain ? '<span class="new-star" aria-hidden="true">★</span>' : ''}</div>`,
      iconSize: [34, 34], iconAnchor: [17, 17], popupAnchor: [0, -14],
    });
  }

  function setRotation(t) {
    const el = t.marker.getElement()?.querySelector('.train-dot');
    if (el) el.style.setProperty('--rot', `${t.bearing}deg`);
  }

  function animateTo(t, lat, lon) {
    cancelAnimationFrame(t.anim);
    const from = t.marker.getLatLng();
    if (reduceMotion.matches || document.hidden || distanceM(from.lat, from.lng, lat, lon) > 4000) {
      t.marker.setLatLng([lat, lon]);
      return;
    }
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / ANIM_MS);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      t.marker.setLatLng([from.lat + (lat - from.lat) * e, from.lng + (lon - from.lng) * e]);
      if (k < 1) t.anim = requestAnimationFrame(step);
    };
    t.anim = requestAnimationFrame(step);
  }

  function applyLineFilter(line) {
    for (const t of trains.values()) {
      const el = t.marker.getElement();
      if (el) el.classList.toggle('dimmed', line !== 'ALL' && t.data?.line !== line);
    }
  }

  function popupContent(key) {
    const t = trains.get(key);
    const g = t?.data;
    const wrap = document.createElement('div');
    if (!g) { wrap.textContent = 'This train is no longer being tracked.'; return wrap; }
    const head = document.createElement('div');
    head.className = 'tp-head';
    head.innerHTML = `<span class="line-pill ${esc(g.line)}">${esc(g.line)}</span> <span class="src-badge live"><span class="pulse"></span>Live</span>`;
    const title = document.createElement('div');
    title.className = 'tp-title';
    title.textContent = `To ${g.destination}`;
    const sub = document.createElement('div');
    sub.className = 'tp-sub';
    sub.textContent = `Train ${g.trainId}`;
    let nb = null;
    if (g.newTrain) {
      nb = document.createElement('div');
      nb.className = 'tp-new';
      const color = window.marta?.safeColor?.(g.newTrain.color);
      if (color) nb.style.setProperty('--new', color);
      const badge = document.createElement('span');
      badge.className = 'new-badge';
      badge.textContent = '★ New train';
      const cars = document.createElement('span');
      cars.textContent = ` CQ400${g.newTrain.cars?.length ? ` · cars ${g.newTrain.cars.join(', ')}` : ''}`;
      nb.append(badge, cars);
    }
    const list = document.createElement('ol');
    list.className = 'tp-stops';
    const secs = (a) => (a.arriveAt == null ? Infinity : a.arriveAt - Date.now());
    const stops = g.stops.slice().sort((a, b) => secs(a) - secs(b)).filter((a) => secs(a) > -60000).slice(0, 5);
    for (const a of stops) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = a.station;
      btn.addEventListener('click', () => {
        if (!wideLayout()) window.marta?.showTab('arrivals');
        window.marta?.select(a.station);
      });
      const eta = document.createElement('span');
      eta.className = 'tp-eta';
      eta.textContent = window.marta?.etaLabel(a) ?? a.waitingTime;
      li.append(btn, eta);
      list.append(li);
    }
    wrap.append(head, title, sub);
    if (nb) wrap.append(nb);
    if (stops.length) wrap.append(list);
    return wrap;
  }

  // ---------- stations ----------
  function highlightStation(name) {
    for (const [n, m] of stationMarkers) {
      const on = n === name;
      m.setStyle({ radius: on ? 8 : 5, weight: on ? 3 : 2, color: on ? (css('--accent') || '#0a5bd3') : (css('--text') || '#222') });
      if (on) m.bringToFront();
    }
  }

  function focusStation(name, force) {
    const m = name && stationMarkers.get(name);
    if (!m || !map) return;
    const ll = m.getLatLng();
    if (force) {
      pendingFit = null;
      setTimeout(() => {
        map.invalidateSize();
        map.flyTo(ll, Math.max(map.getZoom(), 14), { duration: reduceMotion.matches ? 0 : 0.8 });
        m.openTooltip();
      }, 50);
    } else if (wideLayout() && map.getSize().x > 0 && !map.getBounds().pad(-0.1).contains(ll)) {
      map.panTo(ll, { animate: !reduceMotion.matches });
    }
  }

  function setCount(html) {
    const el = countControl?.getContainer();
    if (el) el.innerHTML = html;
  }

  // ---------- geometry ----------
  function distanceM(lat1, lon1, lat2, lon2) {
    const R = 6371000, toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad, dLon = (lon2 - lon1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function bearing(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const y = Math.sin((lon2 - lon1) * toRad) * Math.cos(lat2 * toRad);
    const x = Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) - Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos((lon2 - lon1) * toRad);
    return (Math.atan2(y, x) / toRad + 360) % 360;
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
