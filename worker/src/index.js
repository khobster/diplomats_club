/* Diplomat's Lounge API (Cloudflare Worker, free tier)
 *
 * GET /board?airport=JFK          -> real arrivals inbound to that airport, route-verified
 * GET /track?airport=JFK&hex=a,b  -> live position + landing status for the raced planes
 *
 * Data: adsb.fi + adsb.lol (live ADS-B, free, no key, each backs up the other)
 *       + adsbdb.com (callsign routes, free, no key).
 * Both are free community services, so we cache aggressively and keep requests small.
 */

const UA = "diplomats-lounge/2.0 (+https://khobster.github.io/diplomats_club/)";
const ROUTE_TTL_S = 6 * 60 * 60;   // routes barely change within a day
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

/* Live aircraft near a point: adsb.fi is fast, adsb.lol is the backup (same readsb format) */
let lastUpstream = null;
async function aircraftNear(lat, lon, radiusNm){
  const fi = await getJSON(`https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${radiusNm}`, 7000);
  if (Array.isArray(fi?.aircraft)) return { ac: fi.aircraft, src:"adsb.fi" };
  let lol;
  for (let t = 0; t < 3; t++){
    lol = await getJSON(`https://api.adsb.lol/v2/point/${lat}/${lon}/${radiusNm}`, 14000);
    if (Array.isArray(lol?.ac)) return { ac: lol.ac, src:"adsb.lol" };
    if (lol?._status === "timeout") break;
    await new Promise(r=> setTimeout(r, 700 * (t + 1)));   // brief throttles clear in a second or two
  }
  lastUpstream = { fi: fi?._status ?? "bad_shape", lol: lol?._status ?? "bad_shape" };
  return null;
}
async function aircraftByHex(hex){
  const lol = await getJSON(`https://api.adsb.lol/v2/hex/${hex}`, 6000);
  if (Array.isArray(lol?.ac)) return lol.ac[0] || null;
  const fi = await getJSON(`https://opendata.adsb.fi/api/v2/hex/${hex}`, 6000);
  if (Array.isArray(fi?.ac)) return fi.ac[0] || null;
  if (Array.isArray(fi?.aircraft)) return fi.aircraft[0] || null;
  return undefined; // both feeds down: unknown, not "gone"
}

/* Route lookup, memoized per isolate (Cache API is a no-op on workers.dev). Misses are cached too. */
const ROUTES = new Map();
async function routeFor(callsign){
  const hit = ROUTES.get(callsign);
  if (hit && Date.now() - hit.at < ROUTE_TTL_S * 1000) return { cached:true, route: hit.route };

  let route = null;
  try{
    const d = await getJSON(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(callsign)}`, 6000);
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
  return { cached:false, route };
}

/* ---------- /board ---------- */
async function board(iata){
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
    const eta = estEtaMin(dist, gs);
    if (eta < 6 || eta > 40) continue;
    pre.push({ a, cs, dist, alt, gs, eta });
  }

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
      if (!route || route.dest.iata !== iata || route.origin.iata === iata) continue;
      // Stale/multi-leg guard: plane must sit near the origin->destination line
      if (route.origin.lat != null){
        const od = nm(route.origin.lat, route.origin.lon, ap.lat, ap.lon);
        const op = nm(route.origin.lat, route.origin.lon, c.a.lat, c.a.lon);
        if (op + c.dist > od * 1.25 + 60) continue;
      }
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
  const [hexResults, area] = await Promise.all([
    Promise.all(ids.map(async h=> [h, await aircraftByHex(h)])),
    scope ? aircraftNear(ap.lat, ap.lon, 70) : Promise.resolve(null),
  ]);
  const byHex = Object.fromEntries(hexResults);
  // The hex lookup blinks empty now and then; before calling a plane gone, sweep the area around the field
  if (ids.some(h=> !byHex[h]?.lat)){
    const near = area || await aircraftNear(ap.lat, ap.lon, 120);
    for (const h of ids){
      const hit = near?.ac?.find(x=> (x.hex||"").toLowerCase() === h);
      if (hit) byHex[h] = hit;
      else if (near && byHex[h] === undefined) byHex[h] = null;  // feeds answered: genuinely not seen
    }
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
    .filter(a=> a.lat != null && a.alt_baro !== "ground" && !ids.includes((a.hex||"").toLowerCase()))
    .sort((x,y)=> nm(x.lat, x.lon, ap.lat, ap.lon) - nm(y.lat, y.lon, ap.lat, ap.lon))
    .slice(0, 80)
    .map(a=> ({ hex:(a.hex||"").toLowerCase(), cs:(a.flight||"").trim(), lat:a.lat, lon:a.lon, alt:Number(a.alt_baro)||0, gs:Math.round(Number(a.gs)||0), track:a.track ?? 0 })) : undefined;
  return json({ updatedAt: Date.now(), airport:{ iata, ...ap }, planes: out, traffic }, 200, TRACK_TTL_S);
}

/* Which lounges have the best races right now? A cheap scan: same physical arrival filter as the
   board, no route lookups. Scores tight finishes: two arrivals landing within ~90 seconds of each other. */
const HOT = new Map();   // iata -> { at, row }, per isolate
async function hotOne(iata){
  const ap = AIRPORTS[iata];
  const hit = HOT.get(iata);
  if (hit && Date.now() - hit.at < 90 * 1000) return hit.row;
  const lol = await getJSON(`https://api.adsb.lol/v2/point/${ap.lat}/${ap.lon}/80`, 9000);
  if (!Array.isArray(lol?.ac)) return { iata, city: ap.city, n:0, close:0, neck:0, tight:null, score:0, down: lol?._status ?? "bad_shape" };
  const etas = [];
  for (const a of lol.ac){
    const cs = (a.flight || "").trim();
    if (!/^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/.test(cs) || a.lat == null || a.alt_baro === "ground") continue;
    const gs = Number(a.gs) || 0, alt = Number(a.alt_baro) || 0;
    if (gs < 140 || (a.baro_rate ?? 0) > 1200) continue;
    const dist = nm(a.lat, a.lon, ap.lat, ap.lon);
    if (dist < 12) continue;
    // on a real descent profile for THIS field (roughly 3 miles per 1,000 ft), not cruising past it
    const agl = alt - (ap.elev || 0);
    if (agl > dist * 330 + 5000) continue;
    if (agl > 12000 && (a.baro_rate ?? 0) > -300) continue;
    if (angleDiff(bearing(a.lat, a.lon, ap.lat, ap.lon), a.track ?? 0) > 75) continue;
    const eta = estEtaMin(dist, gs);
    if (eta >= 5 && eta <= 25) etas.push(eta);
  }
  etas.sort((x,y)=> x - y);
  let close = 0, neck = 0, tight = null;
  for (let i = 0; i < etas.length; i++) for (let j = i + 1; j < etas.length && etas[j] - etas[i] <= 3; j++){
    const d = etas[j] - etas[i];
    neck++; if (d <= 1.5) close++;
    if (tight == null || d < tight) tight = d;
  }
  const n = etas.length;
  const row = { iata, city: ap.city, n, close, neck, tight: tight == null ? null : Math.round(tight * 60),
    // a game only needs a handful of tight pairs, so past that point a monster hub isn't "more fun"
    score: n < 3 ? 0 : Math.min(close, 6) * 3 + Math.min(neck, 10) + Math.min(n, 12) * 0.5 };
  HOT.set(iata, { at: Date.now(), row });
  return row;
}
// The feed throttles bursts, so scan 4 at a time, then give anything refused one more try
async function hot(codes){
  // airports that share a sky with a bigger neighbor (LGA/EWR, MDW, IAD/BWI, FLL) add nothing to "where's the action"
  const SHARED = new Set(["LGA","EWR","MDW","IAD","BWI","FLL"]);
  const ids = (codes[0] === "ALL" ? Object.keys(AIRPORTS).filter(c=> !SHARED.has(c)) : codes.filter(c=> AIRPORTS[c])).slice(0, 32);
  if (!ids.length) return json({ error:"no_airports" }, 400);
  const out = {}, queue = ids.slice();
  await Promise.all(Array.from({ length:3 }, async ()=>{ while (queue.length){ const c = queue.shift(); out[c] = await hotOne(c); } }));
  let budget = 48 - ids.length;   // stay under the free plan's 50 subrequests
  for (const wait of [1500, 3000]){
    const retry = ids.filter(c=> out[c].down).slice(0, budget);
    if (!retry.length) break;
    await new Promise(r=> setTimeout(r, wait));
    for (const c of retry){ out[c] = await hotOne(c); budget--; }
  }
  return json({ updatedAt: Date.now(), airports: ids.map(c=> out[c]) }, 200, 60);
}

export default {
  async fetch(req, env, ctx){
    if (req.method === "OPTIONS") return new Response(null, { status:204, headers:CORS });
    const url = new URL(req.url);
    const iata = (url.searchParams.get("airport") || "").toUpperCase();
    try{
      if (url.pathname === "/board") return await board(iata);
      if (url.pathname === "/track"){
        const hexes = (url.searchParams.get("hex") || "").toLowerCase().split(",").filter(h=>/^[0-9a-f]{6}$/.test(h));
        if (!hexes.length) return json({ error:"no_hex" }, 400);
        return await track(iata, hexes, url.searchParams.get("scope") === "1");
      }
      if (url.pathname === "/airports") return json(AIRPORTS, 200, 3600);
      if (url.pathname === "/hot") return await hot((url.searchParams.get("airports") || "").toUpperCase().split(","));
      return json({ ok:true, endpoints:["/board?airport=JFK","/track?airport=JFK&hex=abc123","/airports"] });
    }catch(e){
      return json({ error:"internal", message: String(e?.message || e) }, 500);
    }
  }
};
