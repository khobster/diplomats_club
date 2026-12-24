/* Diplomat's Lounge API (Cloudflare Worker, free tier)
 *
 * GET /board?airport=JFK          -> real arrivals inbound to that airport, route-verified
 * GET /track?airport=JFK&hex=a,b  -> live position + landing status for the raced planes
 *
 * Data: adsb.lol (live ADS-B, free, no key; adsb.fi blocks Cloudflare)
 *       + adsbdb.com (callsign routes, free, no key).
 * Both are free community services, so we cache aggressively and keep requests small.
 */

const UA = "diplomats-lounge/2.0 (+https://khobster.github.io/diplomats_club/)";
const ROUTE_HIT_MS = 3 * 24 * 3600_000;   // a callsign flies the same route day to day
const ROUTE_MISS_MS = 6 * 3600_000;       // unknown callsigns get asked about again sooner
const BOARD_TTL_S = 20;            // same airport within 20s gets the same board
const TRACK_TTL_S = 4;
const MAX_ROUTE_LOOKUPS = 36;      // stay well under the free plan's 50 subrequests
const BOARD_SIZE = 8;

/* Busy airports with field elevation (ft), so landings can be judged by height above ground */
const AIRPORTS = {
  ATL:{lat:33.6407, lon:-84.4277, elev:1026, city:"Atlanta"},
  DFW:{lat:32.8998, lon:-97.0403, elev:607,  city:"Dallas/Fort Worth"},
  DEN:{lat:39.8561, lon:-104.6737,elev:5434, city:"Denver"},
  ORD:{lat:41.9742, lon:-87.9073, elev:672,  city:"Chicago O'Hare"},
  LAX:{lat:33.9416, lon:-118.4085,elev:125,  city:"Los Angeles"},
  JFK:{lat:40.6413, lon:-73.7781, elev:13,   city:"New York JFK"},
  LGA:{lat:40.7769, lon:-73.8740, elev:21,   city:"New York LaGuardia"},
  EWR:{lat:40.6895, lon:-74.1745, elev:18,   city:"Newark"},
  LAS:{lat:36.0840, lon:-115.1537,elev:2181, city:"Las Vegas"},
  MCO:{lat:28.4312, lon:-81.3081, elev:96,   city:"Orlando"},
  MIA:{lat:25.7959, lon:-80.2870, elev:8,    city:"Miami"},
  FLL:{lat:26.0726, lon:-80.1527, elev:9,    city:"Fort Lauderdale"},
  CLT:{lat:35.2144, lon:-80.9473, elev:748,  city:"Charlotte"},
  SEA:{lat:47.4502, lon:-122.3088,elev:433,  city:"Seattle"},
  PHX:{lat:33.4342, lon:-112.0116,elev:1135, city:"Phoenix"},
  SFO:{lat:37.6213, lon:-122.3790,elev:13,   city:"San Francisco"},
  IAH:{lat:29.9902, lon:-95.3368, elev:97,   city:"Houston"},
  BOS:{lat:42.3656, lon:-71.0096, elev:20,   city:"Boston"},
  MSP:{lat:44.8848, lon:-93.2223, elev:841,  city:"Minneapolis"},
  DTW:{lat:42.2124, lon:-83.3534, elev:645,  city:"Detroit"},
  PHL:{lat:39.8729, lon:-75.2437, elev:36,   city:"Philadelphia"},
  SLC:{lat:40.7899, lon:-111.9791,elev:4227, city:"Salt Lake City"},
  BWI:{lat:39.1774, lon:-76.6684, elev:146,  city:"Baltimore"},
  DCA:{lat:38.8521, lon:-77.0377, elev:15,   city:"Washington National"},
  IAD:{lat:38.9531, lon:-77.4565, elev:313,  city:"Washington Dulles"},
  SAN:{lat:32.7338, lon:-117.1933,elev:17,   city:"San Diego"},
  MDW:{lat:41.7868, lon:-87.7522, elev:620,  city:"Chicago Midway"},
  BNA:{lat:36.1263, lon:-86.6774, elev:599,  city:"Nashville"},
  AUS:{lat:30.1975, lon:-97.6664, elev:542,  city:"Austin"},
  TPA:{lat:27.9755, lon:-82.5332, elev:26,   city:"Tampa"},
  CHS:{lat:32.8986, lon:-80.0405, elev:46,   city:"Charleston"},
  // more of the US and Canada, plus Europe for when America is asleep
  PDX:{lat:45.5887, lon:-122.5980, elev:31, city:"Portland"},
  STL:{lat:38.7487, lon:-90.3700, elev:618, city:"St. Louis"},
  MCI:{lat:39.3017, lon:-94.7139, elev:1026, city:"Kansas City"},
  RDU:{lat:35.8787, lon:-78.7873, elev:435, city:"Raleigh-Durham"},
  MSY:{lat:29.9934, lon:-90.2647, elev:4, city:"New Orleans"},
  SJC:{lat:37.3625, lon:-121.9292, elev:62, city:"San Jose"},
  OAK:{lat:37.7201, lon:-122.2212, elev:9, city:"Oakland"},
  SMF:{lat:38.6954, lon:-121.5910, elev:27, city:"Sacramento"},
  SAT:{lat:29.5337, lon:-98.4698, elev:809, city:"San Antonio"},
  IND:{lat:39.7173, lon:-86.2944, elev:797, city:"Indianapolis"},
  CMH:{lat:39.9980, lon:-82.8919, elev:815, city:"Columbus"},
  CLE:{lat:41.4117, lon:-81.8498, elev:791, city:"Cleveland"},
  PIT:{lat:40.4915, lon:-80.2329, elev:1203, city:"Pittsburgh"},
  CVG:{lat:39.0488, lon:-84.6678, elev:896, city:"Cincinnati"},
  SNA:{lat:33.6751, lon:-117.8693, elev:56, city:"Orange County"},
  DAL:{lat:32.8448, lon:-96.8477, elev:487, city:"Dallas Love"},
  HOU:{lat:29.6453, lon:-95.2768, elev:46, city:"Houston Hobby"},
  JAX:{lat:30.4925, lon:-81.6878, elev:30, city:"Jacksonville"},
  RSW:{lat:26.5347, lon:-81.7528, elev:30, city:"Fort Myers"},
  BDL:{lat:41.9386, lon:-72.6880, elev:173, city:"Hartford"},
  HNL:{lat:21.3184, lon:-157.9257, elev:13, city:"Honolulu"},
  YYZ:{lat:43.6759, lon:-79.6294, elev:569, city:"Toronto"},
  YUL:{lat:45.4678, lon:-73.7423, elev:118, city:"Montreal"},
  YVR:{lat:49.1939, lon:-123.1840, elev:14, city:"Vancouver"},
  LHR:{lat:51.4707, lon:-0.4599, elev:83, city:"London Heathrow"},
  CDG:{lat:49.0090, lon:2.5541, elev:392, city:"Paris CDG"},
  AMS:{lat:52.3086, lon:4.7639, elev:-11, city:"Amsterdam"},
  FRA:{lat:50.0267, lon:8.5584, elev:364, city:"Frankfurt"},
  MAD:{lat:40.4934, lon:-3.5722, elev:1998, city:"Madrid"},
  DUB:{lat:53.4287, lon:-6.2621, elev:242, city:"Dublin"},
};

/* ---------- geo ---------- */
const toRad = (d)=> d*Math.PI/180;
function nm(aLat, aLon, bLat, bLon){
  const dLat = toRad(bLat-aLat), dLon = toRad(bLon-aLon);
  const s = Math.sin(dLat/2)**2 + Math.cos(toRad(aLat))*Math.cos(toRad(bLat))*Math.sin(dLon/2)**2;
  return 3440.065 * 2 * Math.asin(Math.sqrt(s));
}
function bearing(aLat, aLon, bLat, bLon){
  const y = Math.sin(toRad(bLon-aLon))*Math.cos(toRad(bLat));
  const x = Math.cos(toRad(aLat))*Math.sin(toRad(bLat)) - Math.sin(toRad(aLat))*Math.cos(toRad(bLat))*Math.cos(toRad(bLon-aLon));
  return (Math.atan2(y,x)*180/Math.PI + 360) % 360;
}
const angleDiff = (a,b)=> Math.abs(((a-b)+540) % 360 - 180);

/* Time to touchdown: cruise portion at ground speed, plus ~12 min for the last 40nm of approach */
function estEtaMin(distNm, gsKt){
  const gs = Math.max(gsKt || 0, 200);
  const cruise = Math.max(0, distNm - 40) / gs * 60;
  const approach = Math.min(distNm, 40) / 40 * 12;
  return cruise + approach;
}

/* ---------- http ---------- */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
function json(body, status=200, maxAge=0){
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type":"application/json", "Cache-Control": `public, max-age=${maxAge}` }
  });
}
async function getJSON(url, timeoutMs=9000){
  SUBS++;
  const ctrl = new AbortController();
  const t = setTimeout(()=>ctrl.abort(), timeoutMs);
  try{
    const r = await fetch(url, { headers:{ "User-Agent": UA, "Accept":"application/json" }, signal: ctrl.signal });
    if (!r.ok) return { _status: r.status };
    return await r.json();
  } catch(e){
    return { _status: e?.name === "AbortError" ? "timeout" : "fetch_error" };
  } finally { clearTimeout(t); }
}

/* Live aircraft near a point. adsb.lol first; when it throttles or stalls, the backup is adsb.fi through
   our AWS Lambda relay (adsb.fi blocks Cloudflare but answers AWS). Same readsb format from both.
   A few seconds of sharing means two players polling the same airport cost one request, not several. */
let lastUpstream = null;
const NEAR = new Map();
let ENV = {};   // set per request/cron so the helpers can reach the relay settings
function relay(params){
  SUBS++;
  if (!ENV.RELAY_URL || !ENV.RELAY_KEY) return Promise.resolve({ _status: "no_relay" });
  const ctrl = new AbortController(), t = setTimeout(()=> ctrl.abort(), 8000);
  return fetch(`${ENV.RELAY_URL}?${new URLSearchParams(params)}`, { headers:{ "x-relay-key": ENV.RELAY_KEY }, signal: ctrl.signal })
    .then(r=> r.ok ? r.json() : { _status: r.status })
    .catch(e=> ({ _status: e?.name === "AbortError" ? "timeout" : "fetch_error" }))
    .finally(()=> clearTimeout(t));
}
let SUBS = 0;   // outbound requests this invocation (the free plan allows 50)
async function aircraftNear(lat, lon, radiusNm, { backup = true } = {}){
  const key = `${lat},${lon},${radiusNm}`, hit = NEAR.get(key);
  if (hit && Date.now() - hit.at < 4000) return hit.val;
  const keep = (ac, src)=>{ const val = { ac, src }; NEAR.set(key, { at: Date.now(), val }); return val; };
  let lol = await getJSON(`https://api.adsb.lol/v2/point/${lat}/${lon}/${radiusNm}`, backup ? 3500 : 6000);
  if (Array.isArray(lol?.ac)) return keep(lol.ac, "adsb.lol");
  // throttled or stalled: go straight to the backup instead of waiting on adsb.lol
  const fi = backup ? await relay({ lat, lon, dist: Math.min(radiusNm, 250) }) : null;
  if (Array.isArray(fi?.ac)) return keep(fi.ac, "adsb.fi");
  // both refused: one last try at adsb.lol after a beat
  await new Promise(r=> setTimeout(r, 900));
  lol = await getJSON(`https://api.adsb.lol/v2/point/${lat}/${lon}/${radiusNm}`, 6000);
  if (Array.isArray(lol?.ac)) return keep(lol.ac, "adsb.lol");
  lastUpstream = { lol: lol?._status ?? "bad_shape", fi: fi?._status ?? "skipped" };
  return null;
}
async function aircraftByHex(hex){
  const lol = await getJSON(`https://api.adsb.lol/v2/hex/${hex}`, 5000);
  if (Array.isArray(lol?.ac)) return lol.ac[0] || null;
  const fi = await relay({ hex });
  if (Array.isArray(fi?.ac)) return fi.ac[0] || null;
  return undefined; // both feeds down: unknown, not "gone"
}

/* Route lookup. Memoized per isolate AND kept in D1, so every lookup is remembered across isolates
   and cron runs: the board and the hot scan mostly read routes instead of asking adsbdb. */
const ROUTES = new Map(), NEW_ROUTES = new Map();
const ROUTES_DDL = "CREATE TABLE IF NOT EXISTS routes (cs TEXT PRIMARY KEY, route TEXT, at INTEGER NOT NULL)";
const routeFresh = (hit)=> hit && Date.now() - hit.at < (hit.route ? ROUTE_HIT_MS : ROUTE_MISS_MS);
async function loadRoutes(env, list){
  const want = [...new Set(list)].filter(cs=> !routeFresh(ROUTES.get(cs)));
  for (let i = 0; i < want.length; i += 90){
    const chunk = want.slice(i, i + 90);
    try{
      const rs = (await env.DB.prepare(`SELECT cs, route, at FROM routes WHERE cs IN (${chunk.map((_, j)=> "?" + (j + 1)).join(",")})`).bind(...chunk).all()).results || [];
      for (const r of rs){ const hit = { at: r.at, route: r.route ? JSON.parse(r.route) : null }; if (routeFresh(hit)) ROUTES.set(r.cs, hit); }
    }catch{ /* table not made yet: the first save creates it */ }
  }
}
async function saveRoutes(env){
  if (!NEW_ROUTES.size) return;
  const up = env.DB.prepare("INSERT INTO routes (cs, route, at) VALUES (?1, ?2, ?3) ON CONFLICT(cs) DO UPDATE SET route = ?2, at = ?3");
  const rows = [...NEW_ROUTES].map(([cs, v])=> up.bind(cs, v.route ? JSON.stringify(v.route) : null, v.at));
  NEW_ROUTES.clear();
  try{ await env.DB.batch([env.DB.prepare(ROUTES_DDL), ...rows]); }catch(e){ console.log("saveRoutes", e?.message); }
}
async function routeFor(callsign){
  const hit = ROUTES.get(callsign);
  if (routeFresh(hit)) return { cached:true, route: hit.route };

  let route = null;
  try{
    const d = await getJSON(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(callsign)}`, 6000);
    if (d?._status && d._status !== 404) return { cached:false, route:null };   // adsbdb hiccup: don't remember a fake miss
    const fr = d?.response?.flightroute;
    if (fr?.origin?.iata_code && fr?.destination?.iata_code){
      route = {
        flight: fr.callsign_iata || fr.callsign,
        airline: fr.airline?.name || null,
        origin: {
          iata: fr.origin.iata_code, city: fr.origin.municipality || fr.origin.name,
          lat: fr.origin.latitude, lon: fr.origin.longitude, country: fr.origin.country_iso_name
        },
        dest: { iata: fr.destination.iata_code }
      };
    }
  }catch{ route = null; }

  if (ROUTES.size > 5000) ROUTES.clear();
  ROUTES.set(callsign, { at: Date.now(), route });
  NEW_ROUTES.set(callsign, { at: Date.now(), route });
  return { cached:false, route };
}

/* Route says this plane lands at iata, and the plane sits near the origin->destination line
   (guards against stale or multi-leg callsign routes) */
function arrivesAt(route, iata, ap, lat, lon, dist){
  if (!route || route.dest.iata !== iata || route.origin.iata === iata) return false;
  if (route.origin.lat == null) return true;
  const od = nm(route.origin.lat, route.origin.lon, ap.lat, ap.lon);
  const op = nm(route.origin.lat, route.origin.lon, lat, lon);
  return op + dist <= od * 1.25 + 60;
}

/* ---------- /board ---------- */
async function board(iata, env){
  const ap = AIRPORTS[iata];
  if (!ap) return json({ error:"unknown_airport" }, 400);

  const raw = await aircraftNear(ap.lat, ap.lon, 220);
  if (!raw) return json({ error:"upstream_failed", upstream: lastUpstream }, 503);

  // Physical prefilter: airborne airliners, pointed at the field, not climbing out, not overflying high
  const pre = [];
  for (const a of raw.ac){
    const cs = (a.flight || "").trim();
    if (!/^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/.test(cs)) continue;
    if (a.lat == null || a.lon == null || a.alt_baro === "ground") continue;
    const alt = Number(a.alt_baro) || 0, gs = Number(a.gs) || 0;
    if (gs < 140) continue;
    const dist = nm(a.lat, a.lon, ap.lat, ap.lon);
    if (dist < 18 || dist > 220) continue;
    if (angleDiff(bearing(a.lat, a.lon, ap.lat, ap.lon), a.track ?? 0) > 75) continue;
    if ((a.baro_rate ?? 0) > 1200) continue;
    if (dist < 70 && alt > 28000) continue;
    // same descent check as the hot scan: inside 100nm a real arrival is coming down, not cruising past
    const agl = alt - (ap.elev || 0);
    if (dist < 100 && agl > dist * 330 + 5000) continue;
    if (dist < 100 && agl > 12000 && (a.baro_rate ?? 0) > -300) continue;
    const eta = estEtaMin(dist, gs);
    if (eta < 6 || eta > 32) continue;
    pre.push({ a, cs, dist, alt, gs, eta });
  }
  await loadRoutes(env, pre.map(c=> c.cs));

  // Look at the most race-friendly ETAs first (8 to 25 min)
  pre.sort((x,y)=> Math.abs(x.eta-15) - Math.abs(y.eta-15));

  const flights = [];
  let lookups = 0;
  const queue = pre.slice();
  while (queue.length && flights.length < BOARD_SIZE && lookups < MAX_ROUTE_LOOKUPS){
    const batch = queue.splice(0, 8);
    const results = await Promise.all(batch.map(async (c)=>{
      const r = await routeFor(c.cs);
      return { c, ...r };
    }));
    for (const { c, route, cached } of results){
      if (!cached) lookups++;
      if (!arrivesAt(route, iata, ap, c.a.lat, c.a.lon, c.dist)) continue;
      flights.push({
        hex: c.a.hex.toLowerCase(),
        callsign: c.cs,
        flight: /\d/.test(route.flight || "") && /^[A-Z0-9]{2}\d/.test(route.flight) ? route.flight : c.cs,
        airline: route.airline,
        origin: route.origin,
        type: c.a.t || null,
        reg: c.a.r || null,
        lat: c.a.lat, lon: c.a.lon,
        alt: c.alt, gs: Math.round(c.gs), track: c.a.track ?? 0,
        baroRate: c.a.baro_rate ?? 0,
        distNm: Math.round(c.dist),
        etaMin: Math.round(c.eta * 10) / 10,
      });
    }
  }

  flights.sort((x,y)=> x.etaMin - y.etaMin);
  await saveRoutes(env);
  return json({
    airport: { iata, ...ap },
    updatedAt: Date.now(),
    source: raw.src, scanned: raw.ac.length, candidates: pre.length, lookups,
    flights,
  }, 200, BOARD_TTL_S);
}

/* ---------- /track ---------- */
async function track(iata, hexes, scope=false){
  const ap = AIRPORTS[iata];
  if (!ap) return json({ error:"unknown_airport" }, 400);
  const ids = hexes.slice(0, 4);
  // One sweep around the field (wide enough for a racer 20+ minutes out) usually finds both racers and
  // the traffic for the map, which is a third of the requests the free feed used to get per update
  const area = await aircraftNear(ap.lat, ap.lon, 150);
  const byHex = {};
  for (const h of ids){
    const hit = area?.ac?.find(x=> (x.hex||"").toLowerCase() === h);
    byHex[h] = hit || (area ? null : undefined);
  }
  // a racer the sweep missed (out of range, or the sweep failed): ask for that plane by itself
  const miss = ids.filter(h=> !byHex[h]?.lat);
  if (miss.length){
    const res = await Promise.all(miss.map(async h=> [h, await aircraftByHex(h)]));
    for (const [h, a] of res) if (a !== undefined || byHex[h] === undefined) byHex[h] = a ?? byHex[h];
  }
  const out = ids.map((hex)=>{
    const a = byHex[hex];
    if (a === undefined) return { hex, found:false, feedDown:true };
    if (!a || a.lat == null) return { hex, found:false };
    const onGround = a.alt_baro === "ground";
    // alt_baro is pressure altitude (29.92); correct it with the crew's altimeter setting when broadcast,
    // otherwise a high-pressure day reads hundreds of feet low and calls landings early
    const qnh = Number(a.nav_qnh);
    const qnhFix = qnh > 940 && qnh < 1060 ? (qnh - 1013.25) * 27.3 : 0;
    const alt = onGround ? ap.elev : Math.round((Number(a.alt_baro) || 0) + qnhFix);
    const agl = Math.max(0, alt - ap.elev);
    const dist = nm(a.lat, a.lon, ap.lat, ap.lon);
    const gs = Number(a.gs) || 0;
    // Real landing: reported on the ground at this field, or wheels-height on short final
    const landed = (onGround && dist < 6) || (agl < 120 && dist < 2.5 && gs < 190);
    return {
      hex, found:true,
      lat:a.lat, lon:a.lon, alt, agl, onGround, gs: Math.round(gs),
      track: a.track ?? a.true_heading ?? 0, baroRate: a.baro_rate ?? 0,
      seen: a.seen_pos ?? a.seen ?? 0,
      distNm: Math.round(dist * 10) / 10,
      etaMin: landed ? 0 : Math.round(estEtaMin(dist, gs) * 10) / 10,
      landed,
    };
  });
  // Everything else in the sky around the field, for the radar scope
  const traffic = scope && area ? area.ac
    .filter(a=> a.lat != null && a.alt_baro !== "ground" && !ids.includes((a.hex||"").toLowerCase()) && nm(a.lat, a.lon, ap.lat, ap.lon) <= 70)
    .sort((x,y)=> nm(x.lat, x.lon, ap.lat, ap.lon) - nm(y.lat, y.lon, ap.lat, ap.lon))
    .slice(0, 80)
    .map(a=> ({ hex:(a.hex||"").toLowerCase(), cs:(a.flight||"").trim(), lat:a.lat, lon:a.lon, alt:Number(a.alt_baro)||0, gs:Math.round(Number(a.gs)||0), track:a.track ?? 0 })) : undefined;
  return json({ updatedAt: Date.now(), airport:{ iata, ...ap }, planes: out, traffic, src: area?.src || null }, 200, TRACK_TTL_S);
}

/* Which lounges have the best races right now? A cron scans a tenth of the airports every
   minute (gentle on the free feed, which throttles bursts) and keeps the results in D1 (KV's free
   plan only allows 1,000 writes a day for the whole account; D1 allows 100,000),
   so the picker loads instantly. Same physical arrival filter as the board, no route lookups.
   "Competitive" means neck and neck: two arrivals in the race window landing within a minute. */
const RACE_MIN = 8, RACE_MAX = 22;
// Smaller airports get fewer arrivals, so they look further out (planes up to ~30 min away) to find a race.
// The big hubs keep the tight window: plenty of traffic, and a wide sweep there is a heavy payload.
const HUBS = new Set(["ATL","DFW","DEN","ORD","LAX","JFK","LGA","EWR","LAS","MCO","MIA","CLT","SEA","PHX","SFO","IAH","BOS","MSP","DTW","PHL","YYZ","LHR","CDG","AMS","FRA","MAD"]);
const SMALL_MAX = 30, SMALL_RADIUS = 160;
async function hotOne(iata){
  const ap = AIRPORTS[iata];
  const hub = HUBS.has(iata), radius = hub ? 80 : SMALL_RADIUS, maxEta = hub ? RACE_MAX : SMALL_MAX;
  let lol = await getJSON(`https://api.adsb.lol/v2/point/${ap.lat}/${ap.lon}/${radius}`, 9000);
  if (!Array.isArray(lol?.ac)){ const fi = await relay({ lat: ap.lat, lon: ap.lon, dist: radius }); if (Array.isArray(fi?.ac)) lol = fi; }   // backup feed
  if (!Array.isArray(lol?.ac)) return { iata, down: lol?._status ?? "bad_shape" };
  const cands = [];
  for (const a of lol.ac){
    const cs = (a.flight || "").trim();
    if (!/^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/.test(cs) || a.lat == null || a.alt_baro === "ground") continue;
    const gs = Number(a.gs) || 0, alt = Number(a.alt_baro) || 0;
    if (gs < 140 || (a.baro_rate ?? 0) > 1200) continue;
    const dist = nm(a.lat, a.lon, ap.lat, ap.lon);
    if (dist < 12) continue;
    // on a real descent profile for THIS field (roughly 3 miles per 1,000 ft), not cruising past it
    const agl = alt - (ap.elev || 0);
    // far out (smaller airports only) an arrival can still be cruising; its route check sorts it out
    if (dist < 100 && agl > dist * 330 + 5000) continue;
    if (dist < 100 && agl > 12000 && (a.baro_rate ?? 0) > -300) continue;
    if (angleDiff(bearing(a.lat, a.lon, ap.lat, ap.lon), a.track ?? 0) > 75) continue;
    const eta = estEtaMin(dist, gs);
    if (eta >= RACE_MIN && eta <= maxEta) cands.push({ cs, eta, lat: a.lat, lon: a.lon, dist });
  }
  return { iata, cands };
}
// Only planes whose route really ends here count, so the picker never promises races the board can't deal
function raceStats(iata, cands){
  const ap = AIRPORTS[iata];
  const etas = cands.filter(c=> arrivesAt(ROUTES.get(c.cs)?.route, iata, ap, c.lat, c.lon, c.dist)).map(c=> c.eta);
  etas.sort((x,y)=> x - y);
  // count separate races, not overlapping pairs: walk the arrivals and pair off neighbors within a minute
  let races = 0, close = 0, tight = null;
  for (let i = 0; i + 1 < etas.length; i++){
    const d = etas[i+1] - etas[i];
    if (d <= 2) close++;
    if (d <= 1){ races++; if (tight == null || d < tight) tight = d; i++; }
  }
  const n = etas.length;
  return { iata, n, races, close, tight: tight == null ? null : Math.round(tight * 60),
    score: n < 2 ? 0 : Math.min(races, 6) * 4 + Math.min(close, 8) + Math.min(n, 12) * 0.25, at: Date.now() };
}
// one row per airport; the table is created on first use
const HOT_DDL = "CREATE TABLE IF NOT EXISTS hot (iata TEXT PRIMARY KEY, row TEXT NOT NULL, at INTEGER NOT NULL)";
async function scanSlice(env, slice){
  SUBS = 0;
  const codes = Object.keys(AIRPORTS).sort().filter((_, i)=> i % 10 === slice);
  const out = {}, queue = codes.slice();
  await Promise.all(Array.from({ length:2 }, async ()=>{ while (queue.length){ const c = queue.shift(); out[c] = await hotOne(c); } }));
  let budget = 48 - codes.length;     // the free plan allows 50 subrequests per run
  for (const wait of [1500, 3000]){
    const retry = codes.filter(c=> out[c].down).slice(0, budget);
    if (!retry.length) break;
    await new Promise(r=> setTimeout(r, wait));
    for (const c of retry){ out[c] = await hotOne(c); budget--; }
  }
  // verify destinations: known routes come from D1, the rest of this run's request budget goes to adsbdb
  const scanned = Object.values(out).filter(r=> !r.down);
  await loadRoutes(env, scanned.flatMap(r=> r.cands.map(c=> c.cs)));
  const unknown = [], seen = new Set();
  for (let i = 0; scanned.some(r=> i < r.cands.length); i++)     // take turns so every airport gets some
    for (const r of scanned){ const c = r.cands[i]; if (c && !seen.has(c.cs) && !routeFresh(ROUTES.get(c.cs))){ seen.add(c.cs); unknown.push(c.cs); } }
  while (unknown.length && SUBS < 46) await Promise.all(unknown.splice(0, Math.min(4, 46 - SUBS)).map(routeFor));
  await saveRoutes(env);
  const ok = scanned.map(r=> raceStats(r.iata, r.cands));
  const up = env.DB.prepare("INSERT INTO hot (iata, row, at) VALUES (?1, ?2, ?3) ON CONFLICT(iata) DO UPDATE SET row = ?2, at = ?3");
  await env.DB.batch([env.DB.prepare(HOT_DDL), ...ok.map(r=> up.bind(r.iata, JSON.stringify(r), r.at))]);
  return out;
}
async function hot(env){
  let rows = [];
  try{ rows = (await env.DB.prepare("SELECT row FROM hot WHERE at > ?1").bind(Date.now() - 25 * 60000).all()).results || []; }
  catch(e){ rows = []; }   // table not created yet: the first cron run makes it
  const fresh = rows.map(x=> JSON.parse(x.row)).map(r=> ({ ...r, city: AIRPORTS[r.iata]?.city || r.iata }));
  return json({ updatedAt: Date.now(), airports: fresh }, 200, 60);
}

export default {
  async scheduled(event, env, ctx){
    ENV = env;
    await scanSlice(env, Math.floor(event.scheduledTime / 60000) % 10);
  },
  async fetch(req, env, ctx){
    ENV = env;
    if (req.method === "OPTIONS") return new Response(null, { status:204, headers:CORS });
    const url = new URL(req.url);
    const iata = (url.searchParams.get("airport") || "").toUpperCase();
    try{
      if (url.pathname === "/board") return await board(iata, env);
      if (url.pathname === "/track"){
        const hexes = (url.searchParams.get("hex") || "").toLowerCase().split(",").filter(h=>/^[0-9a-f]{6}$/.test(h));
        if (!hexes.length) return json({ error:"no_hex" }, 400);
        return await track(iata, hexes, url.searchParams.get("scope") === "1");
      }
      if (url.pathname === "/airports") return json(AIRPORTS, 200, 3600);
      if (url.pathname === "/hot") return await hot(env);
      return json({ ok:true, endpoints:["/board?airport=JFK","/track?airport=JFK&hex=abc123","/airports"] });
    }catch(e){
      return json({ error:"internal", message: String(e?.message || e) }, 500);
    }
  }
};
