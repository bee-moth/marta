// Cloudflare version of the relay. Cloudflare serves the pages in static/ itself; this code
// answers the same address as the PHP relay (marta-proxy.php), so the pages are identical
// on both hosts:
//   /marta-proxy.php                live arrivals from MARTA (adds the API key, never sent out)
//   /marta-proxy.php?feed=vehicles  which trains are new CQ400s, and every set spotted
//
// One Relay object handles everything, so all visitors share its short-lived cache and
// MARTA gets at most one call per feed every 20-30 seconds. A scheduled run every 5 minutes
// keeps the spotted-sets list going when nobody has the site open.
import { DurableObject } from 'cloudflare:workers';
import cq400 from '../lib/cq400.js';
import seed from '../static/cq400-seed.json';

const FEED_URL = 'https://developerservices.itsmarta.com/mcsmrail/itsmarta/railrealtimearrivals/developerservices/traindata';
const FEED_MS = 20000;
const VEHICLES_MS = 30000;
const STALE_MS = 10 * 60000; // how long an old answer may stand in when MARTA is down

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/marta-proxy.php') return new Response('Not found', { status: 404 });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    const { status, body } = url.searchParams.get('feed') === 'vehicles'
      ? await relay(env).vehicles() : await relay(env).feed();
    return new Response(body, {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  },
  async scheduled(event, env) {
    await relay(env).vehicles();
  },
};

const relay = (env) => env.RELAY.get(env.RELAY.idFromName('main'));

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.saved = {};   // name -> { at, body }
    this.pending = {}; // name -> request in progress, shared by everyone waiting
    ctx.blockConcurrencyWhile(async () => {
      this.log = (await ctx.storage.get('sets')) || {};
      if (cq400.mergeLog(this.log, seed)) await ctx.storage.put('sets', this.log);
    });
  }

  feed() { return this.cached('feed', FEED_MS, () => this.loadFeed()); }
  vehicles() { return this.cached('vehicles', VEHICLES_MS, () => this.loadVehicles()); }

  async cached(name, ms, load) {
    const old = this.saved[name];
    if (old && Date.now() - old.at < ms) return { status: 200, body: old.body };
    this.pending[name] ||= load()
      .then((body) => { this.saved[name] = { at: Date.now(), body }; return { status: 200, body }; })
      .catch((err) => {
        console.error(name, err.message);
        if (old && Date.now() - old.at < STALE_MS) return { status: 200, body: old.body };
        return name === 'vehicles'
          ? { status: 200, body: JSON.stringify({ trains: [], sets: cq400.setList(this.log), error: 'MARTA vehicle data unavailable' }) }
          : { status: 502, body: JSON.stringify({ error: err.message }) };
      })
      .finally(() => { delete this.pending[name]; });
    return this.pending[name];
  }

  async loadFeed() {
    if (!this.env.MARTA_API_KEY) throw new Error('the MARTA_API_KEY secret is not set in Cloudflare');
    let res;
    try {
      res = await fetch(`${FEED_URL}?apiKey=${encodeURIComponent(this.env.MARTA_API_KEY.trim())}`, { signal: AbortSignal.timeout(15000) });
    } catch { throw new Error('could not reach MARTA'); }
    if ([400, 401, 403].includes(res.status)) throw new Error('MARTA rejected the API key');
    if (!res.ok) throw new Error(`MARTA responded ${res.status}`);
    const body = await res.text();
    let ok = false;
    try { ok = Array.isArray(JSON.parse(body)); } catch {}
    if (!ok) throw new Error('unexpected response from MARTA');
    return body;
  }

  async loadVehicles() {
    const res = await fetch(cq400.VEHICLES_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: cq400.VEHICLES_QUERY }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();
    if (!data?.vehiclePositions) throw new Error('no vehicle data');
    const { trains, sightings } = cq400.findNewTrains(data);
    if (cq400.logSightings(this.log, sightings)) await this.ctx.storage.put('sets', this.log);
    return JSON.stringify({ updatedAt: new Date().toISOString(), trains, sets: cq400.setList(this.log) });
  }
}
