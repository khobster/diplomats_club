/* Backup flight feed for the Diplomat's Lounge Worker, on AWS Lambda (free tier).
   adsb.fi blocks Cloudflare but answers AWS, so when adsb.lol throttles the Worker it asks here.
   Same readsb JSON the Worker already reads. Only the Worker knows RELAY_KEY.
     GET ?lat=..&lon=..&dist=..   aircraft within dist nm of a point
     GET ?hex=a1b2c3               one aircraft by ICAO hex
   Lambda "diplomats-relay" (us-east-1, Node 20, 128 MB, public function URL, logs kept 3 days).
   Redeploy: cd relay && zip -q /tmp/relay.zip index.mjs && aws lambda update-function-code
             --function-name diplomats-relay --zip-file fileb:///tmp/relay.zip
   Free tier covers it many times over; AWS budget "stay-free" emails if the account ever spends.   */
const UA = "diplomats-lounge-relay (github.com/khobster/diplomats_club)";
const num = (v, lo, hi)=> { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const reply = (status, body)=> ({ statusCode: status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) });

export const handler = async (event)=>{
  if ((event.headers?.["x-relay-key"] || "") !== process.env.RELAY_KEY) return reply(403, { error: "no" });
  const q = event.queryStringParameters || {};
  let url;
  if (q.hex && /^[0-9a-f]{6}$/i.test(q.hex)) url = `https://opendata.adsb.fi/api/v2/hex/${q.hex.toLowerCase()}`;
  else {
    const lat = num(q.lat, -90, 90), lon = num(q.lon, -180, 180), dist = num(q.dist, 1, 250);
    if (lat == null || lon == null || dist == null) return reply(400, { error: "lat, lon, dist or hex" });
    url = `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${dist}`;
  }
  try{
    const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) return reply(502, { error: "upstream", status: r.status });
    const d = await r.json();
    return reply(200, { ac: d.aircraft || d.ac || [], src: "adsb.fi" });
  } catch(e){
    return reply(504, { error: e?.name === "TimeoutError" ? "timeout" : "fetch_error" });
  }
};
