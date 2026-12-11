/* Diplomat's Lounge v2: bet on which REAL flight lands first.
 *
 * Seats: E = Earl (the Texan, hat), K = Kessler.
 * Solo: you are Kessler vs Earl (computer). Rooms: two people over Firestore.
 * Data: our free Cloudflare Worker (worker/) wraps adsb.lol + adsbdb.
 */

const API = "https://diplomats-lounge-api.kevin-murawinski.workers.dev";

const AIRPORTS = [
  ["JFK","New York JFK"],["LGA","New York LaGuardia"],["EWR","Newark"],["ATL","Atlanta"],
  ["ORD","Chicago O'Hare"],["DFW","Dallas/Fort Worth"],["DEN","Denver"],["LAX","Los Angeles"],
  ["CLT","Charlotte"],["LAS","Las Vegas"],["MCO","Orlando"],["MIA","Miami"],["SEA","Seattle"],
  ["PHX","Phoenix"],["SFO","San Francisco"],["IAH","Houston"],["BOS","Boston"],["MSP","Minneapolis"],
  ["DTW","Detroit"],["PHL","Philadelphia"],["SLC","Salt Lake City"],["BWI","Baltimore"],
  ["DCA","Washington National"],["IAD","Washington Dulles"],["SAN","San Diego"],["MDW","Chicago Midway"],
  ["BNA","Nashville"],["AUS","Austin"],["TPA","Tampa"],["FLL","Fort Lauderdale"],["CHS","Charleston"],
];
const BUSY = ["JFK","ATL","ORD","DFW","LAX","DEN","CLT","LAS","EWR","MCO","SEA","SFO","MIA"];

const CHIPS = [25, 50, 100, 250, 500];
const SOLO_START = { E: 2500, K: 1000 };   // Earl has deep pockets
const ROOM_START = { E: 1000, K: 1000 };
const POLL_MS = 10_000;
const LINE_REFRESH_MS = 40_000;
const LOST_MS = 5 * 60_000;
const RACE_TIMEOUT_MIN = 75;

/* =================== tiny helpers =================== */
const $ = (id)=> document.getElementById(id);
const opp = (s)=> s === "E" ? "K" : "E";
const clamp = (v,lo,hi)=> Math.max(lo, Math.min(hi, v));
const pick1 = (arr)=> arr[Math.floor(Math.random()*arr.length)];
const money = (n)=> (n < 0 ? "-$" : "$") + Math.abs(Math.round(n)).toLocaleString();
const fmtClock = (min)=>{
  if (!Number.isFinite(min)) return "--:--";
  const s = Math.max(0, Math.round(min*60));
  return `${Math.floor(s/60)}:${String(s%60).padStart(2,"0")}`;
};
const esc = (s)=> String(s ?? "").replace(/[&<>"']/g, c=>({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const toRad = (d)=> d*Math.PI/180;
function nm(aLat,aLon,bLat,bLon){
  const dLat=toRad(bLat-aLat), dLon=toRad(bLon-aLon);
  const s=Math.sin(dLat/2)**2 + Math.cos(toRad(aLat))*Math.cos(toRad(bLat))*Math.sin(dLon/2)**2;
  return 3440.065*2*Math.asin(Math.sqrt(s));
}
function bearing(aLat,aLon,bLat,bLon){
  const y=Math.sin(toRad(bLon-aLon))*Math.cos(toRad(bLat));
  const x=Math.cos(toRad(aLat))*Math.sin(toRad(bLat))-Math.sin(toRad(aLat))*Math.cos(toRad(bLat))*Math.cos(toRad(bLon-aLon));
  return (Math.atan2(y,x)*180/Math.PI+360)%360;
}
const angleDiff = (a,b)=> Math.abs(((a-b)+540)%360-180);
/* Same model as the Worker: cruise at ground speed, ~12 min for the last 40nm */
function estEta(distNm, gs){
  const v = Math.max(gs||0, 200);
  return Math.max(0, distNm-40)/v*60 + Math.min(distNm,40)/40*12;
}
/* Dead-reckon a position forward from the last real fix (max 25s) */
function project(p, now=Date.now()){
  const dt = clamp((now - p.at)/1000, 0, 25);
  const d = (p.gs||0) * dt / 3600;                       // nm
  const br = toRad(p.track||0), lat = toRad(p.lat);
  return [p.lat + d*Math.cos(br)/60, p.lon + d*Math.sin(br)/(60*Math.cos(lat))];
}
async function getJSON(url, ms=20000){
  const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), ms);
  try{
    const r = await fetch(url, { signal: ctrl.signal, cache:"no-store" });
    const body = await r.json().catch(()=> ({}));
    if (!r.ok) throw Object.assign(new Error(body?.error || `HTTP ${r.status}`), { status:r.status, body });
    return body;
  } finally { clearTimeout(t); }
}
const store = {
  get(k){ try{ return JSON.parse(localStorage.getItem(k)); }catch{ return null; } },
  set(k,v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch{} },
};
function toast(msg, ms=3200){
  const el = document.createElement("div"); el.className="toast"; el.textContent=msg;
  document.body.appendChild(el); setTimeout(()=>el.remove(), ms);
}

/* =================== the cast =================== */
const CAST = {
  E: { name:"Earl", idle:"./cajun_idle.png", talk:"./cajun_talk.png" },
  K: { name:"Kessler", idle:"./kessler_idle.png", talk:"./kessler_talk.png" },
};
const LINES = {
  E: {
    hello: ["Pull up a chair, Kessler. Drinks are on the Diplomat's Club.","I've been sittin' in this lounge since the Carter administration. Let's play.","You look like a man who wants to lose some money."],
    pickFav: ["I'll take the {f} out of {c}. That bird's practically on the ground.","Gimme the {f} from {c}. I can smell the jet fuel from here.","{f}, {c}. Never bet against a sure thing, son."],
    pickDog: ["I like the {f} from {c}. I like a long shot. Reminds me of my third marriage.","The {f} out of {c}. Call it a Texas hunch.","Put me on {c}. Pilots out of {c} fly angry."],
    line: ["How much you want to lose?","Name your number, Kessler.","My accountant's watchin', so make it interesting."],
    lead: ["Look at her come down. Smooth as Tennessee whiskey.","That's a pilot who wants his dinner.","Ha! You see that descent? That's money."],
    trail: ["That boy's flyin' like he's on a sightseein' tour.","Somebody tell him the runway's thataway.","Come on now, put the gear down. Daddy's got a bet."],
    holding: ["Uh oh. She's circlin'. Must be weather.","Holdin' pattern. That's the Lord testin' me."],
    final: ["Here she comes! Gear down, flaps out!","Final approach, Kessler. Get your wallet."],
    win: ["Ha! Pay the man. And by the man, I mean me.","That's how we do it in Texas.","Another round, on you."],
    lose: ["Well, I'll be. Put it on my tab.","Easy come, easy go. Mostly come.","Fine. FINE. Double or nothin'?"],
    broke: ["You cleaned me out. My wife's gonna kill me.","Well, son. You beat the Texan. Get outta here."],
    champ: ["Kessler's busted! Don't worry, I'll buy you a ginger ale."],
    idle: ["You ever been to Houston? Don't.","The trick is knowin' the winds, son.","These chairs are better than first class."],
  },
  K: {
    hello: ["Earl, the board is HOT tonight.","Oh, I'm feelin' it. I'm feelin' the jet stream.","Earl, I've got a system."],
    pickFav: ["I want the {f}. {c}! Big tailwinds out of {c}, Earl.","{f} from {c}. That's a pilot with somewhere to be.","Give me {c}. I've got a feeling about {c}."],
    pickDog: ["The {f} out of {c}! Nobody sees it coming!","{c}, baby. I'm going with my gut.","I'm takin' the {f}. You want odds? I'll take odds."],
    line: ["Let's make it interesting, Earl.","I'm good for it. Mostly."],
    lead: ["Yeah! Look at that descent! That's a man who wants to land!","Giddyup!","Oh, he's diving! He's DIVING, Earl!"],
    trail: ["Come on, come on, put the flaps down!","What is he DOING up there?","He's sightseeing! Who sightsees?!"],
    holding: ["He's CIRCLING? Who told him to circle?!","No no no, don't go around!"],
    final: ["Here he comes, here he comes!","Short final, Earl. SHORT FINAL."],
    win: ["Oh, mama! Pay up, Earl!","I'm on a roll! I'm untouchable!","That's the system, Earl. The SYSTEM."],
    lose: ["That's a crooked runway, Earl. Crooked!","I want a recount.","He landed on purpose. On PURPOSE."],
    broke: ["I'm busted. Can you spot me a ginger ale?"],
    champ: ["I took the Texan! I TOOK THE TEXAN!"],
    idle: ["You know these lounge cashews are free, right?","I could live here, Earl. I could LIVE here.","Earl, you ever think about the people on these planes?"],
  }
};
const TAUNTS = ["Pay up!","Get the gear down!","That's a crooked runway.","Double or nothing?","Giddyup!"];

function line(seat, key, vars={}){
  const t = pick1(LINES[seat][key] || [""]);
  return t.replace(/\{f\}/g, vars.f || "that one").replace(/\{c\}/g, vars.c || "out there");
}

/* =================== state =================== */
// G is the shared game state: in solo it lives here (and localStorage), in a room it mirrors the Firestore doc.
let G = freshState("solo");
let mode = "solo";          // "solo" | "room"
let mySeat = "K";           // solo: always Kessler
let room = null;            // { id, ref, unsub, fb }
let live = { E:null, K:null };   // last real fix per seat (client-side only)
let missSince = { E:null, K:null };
let missCount = { E:0, K:0 };
let pollTimer = null, lineTimer = null, earlTimer = null, idleTimer = null;
let banterState = { leader:null, phase:{E:"",K:""}, lastSay:0 };

function freshState(kind){
  return {
    v: 2,
    airport: store.get("dl.airport") || "JFK",
    bank: { ...(kind === "room" ? ROOM_START : SOLO_START) },
    turn: "K",
    phase: "loading",           // loading | picking | line | racing | done | over
    board: null,                // { flights, updatedAt, airport }
    picks: { E:null, K:null },  // full flight objects
    bet: 100,
    odds: null,                 // { fav, mult, eta:{E,K} }
    race: null,                 // { startedAt, startDist:{E,K} }
    result: null,               // { winner, payout, reason, at }
    stats: { w:0, l:0, best:0 },
    say: null,                  // { seat, text, ts } (rooms)
  };
}
function saveSolo(){ if (mode === "solo") store.set("dl.solo.v2", G); }

/* Apply a change: locally in solo, to Firestore in a room (render happens on snapshot) */
async function commit(patch){
  if (mode === "room" && room){
    try{ await room.fb.updateDoc(room.ref, patch); }
    catch(e){ console.warn("[DL] room write failed", e); toast("Couldn't reach the room. Check your connection."); }
    return;
  }
  G = { ...G, ...patch };
  saveSolo();
  render();
}

/* =================== sprites + speech =================== */
const sprite = { E:{ frame:0, talkUntil:0 }, K:{ frame:0, talkUntil:0 } };
function say(seat, text, ms){
  if (!text) return;
  const el = $(seat === "E" ? "sayE" : "sayK");
  el.textContent = text;
  el.classList.remove("flip"); void el.offsetWidth; el.classList.add("flip");
  sprite[seat].talkUntil = Date.now() + (ms || clamp(text.length*55, 1200, 3600));
  banterState.lastSay = Date.now();
}
function spriteTick(){
  const now = Date.now();
  for (const s of ["E","K"]){
    const el = $(s === "E" ? "spriteE" : "spriteK");
    const talking = now < sprite[s].talkUntil;
    const sheet = talking ? CAST[s].talk : CAST[s].idle;
    if (el.dataset.sheet !== sheet){ el.style.backgroundImage = `url(${sheet})`; el.dataset.sheet = sheet; }
    // talking flaps fast; idle mostly holds frame 0 with an occasional fidget
    if (talking) sprite[s].frame = (sprite[s].frame + 1) % 4;
    else sprite[s].frame = Math.random() < 0.06 ? 1 + Math.floor(Math.random()*3) : 0;
    const size = el.offsetWidth || 96;
    el.style.backgroundPosition = `-${sprite[s].frame*size}px 0`;
  }
}

/* =================== sound (tiny WebAudio chime, no files) =================== */
let audio = null;
function chime(kind="ding"){
  try{
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const notes = kind === "win" ? [659, 784, 1047] : kind === "lose" ? [392, 330] : [784, 622];
    notes.forEach((f,i)=>{
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = "sine"; o.frequency.value = f;
      const t = audio.currentTime + i*0.28;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t+0.02); g.gain.exponentialRampToValueAtTime(0.0001, t+0.9);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t+1);
    });
  }catch{}
}
function moment(title, sub, ms=2600){
  const el = document.createElement("div"); el.className = "moment";
  el.innerHTML = `<div class="card"><h2>${esc(title)}</h2>${sub ? `<p>${esc(sub)}</p>` : ""}</div>`;
  document.body.appendChild(el); setTimeout(()=>el.remove(), ms);
}

/* =================== map =================== */
let M = null;
function initMap(){
  const map = L.map("map", { zoomControl:true, attributionControl:true, worldCopyJump:true }).setView([39,-96], 4);
  // Esri dark gray canvas: free, no key, attribution required
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 16, attribution:"Tiles &copy; Esri"
  }).addTo(map);
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 16, opacity:.7
  }).addTo(map);
  const apt = L.marker([0,0], { icon: L.divIcon({ className:"apt-ico", html:"<div></div>", iconSize:[16,16], iconAnchor:[8,8] }), interactive:false }).addTo(map);
  apt.bindTooltip("", { permanent:true, direction:"right", className:"apt-label", offset:[10,0] });
  M = { map, apt, board:L.layerGroup().addTo(map), race:{}, userMoved:false, lastFitKey:"" };
  map.on("dragstart", ()=>{ M.userMoved = true; });
  map.getContainer().addEventListener("wheel", ()=>{ M.userMoved = true; }, { passive:true });
  const Recenter = L.Control.extend({ onAdd(){ const b = L.DomUtil.create("button","btn"); b.textContent="Recenter"; b.style.cssText="padding:5px 9px;font-size:11px"; L.DomEvent.on(b,"click",(ev)=>{ L.DomEvent.stop(ev); M.userMoved=false; M.lastFitKey=""; fitMap(true); }); return b; } });
  new Recenter({ position:"topright" }).addTo(map);
}
function planeIcon(color, track, small){
  const sz = small ? 20 : 30;
  return L.divIcon({
    className:"plane-ico", iconSize:[sz,sz], iconAnchor:[sz/2,sz/2],
    html:`<div style="transform:rotate(${Math.round(track||0)}deg);width:${sz}px;height:${sz}px"><svg viewBox="0 0 64 64" style="width:${sz}px;height:${sz}px"><path d="M32 3c2.2 0 3.6 2.6 3.6 6.5V24l22 13v5.5l-22-6.6v13.6l7 5.4V59L32 56l-10.6 3v-4.1l7-5.4V35.9l-22 6.6V37l22-13V9.5C28.4 5.6 29.8 3 32 3z" fill="${color}" stroke="#000" stroke-width="2" stroke-linejoin="round"/></svg></div>`
  });
}
const SEAT_COLOR = { E:"#f2c14e", K:"#5fd3a6" };
function airportLL(){ const a = G.board?.airport; return a ? [a.lat, a.lon] : null; }

function fitMap(force){
  if (!M || (M.userMoved && !force)) return;
  const apt = airportLL(); if (!apt) return;
  const pts = [apt];
  if (G.phase === "racing" || G.phase === "done"){
    for (const s of ["E","K"]){ const p = live[s] || G.picks[s]; if (p) pts.push([p.lat, p.lon]); }
  } else {
    (G.board?.flights || []).forEach(f=> pts.push([f.lat, f.lon]));
  }
  const key = G.phase + "|" + pts.length + "|" + (G.board?.updatedAt||0) + "|" + (G.race?.startedAt||0);
  if (!force && key === M.lastFitKey) return;
  M.lastFitKey = key;
  M.map.fitBounds(L.latLngBounds(pts).pad(0.18), { animate:false, maxZoom:9 });
}
function drawBoardOnMap(){
  if (!M) return;
  const apt = airportLL();
  if (apt){ M.apt.setLatLng(apt); M.apt.setTooltipContent(G.board.airport.iata); }
  M.board.clearLayers();
  if (G.phase === "racing" || G.phase === "done") return;
  for (const f of (G.board?.flights || [])){
    const owner = ["E","K"].find(s=> G.picks[s]?.hex === f.hex);
    const color = owner ? SEAT_COLOR[owner] : "#8a7b68";
    L.marker([f.lat, f.lon], { icon: planeIcon(color, f.track, !owner), interactive:false }).addTo(M.board);
    if (owner && apt) L.polyline([[f.lat,f.lon], apt], { color, weight:2, dashArray:"4 6", opacity:.8 }).addTo(M.board);
  }
}
function ensureRaceLayers(){
  for (const s of ["E","K"]){
    if (M.race[s]) continue;
    const color = SEAT_COLOR[s];
    M.race[s] = {
      trail: L.polyline([], { color, weight:3, opacity:.9 }).addTo(M.map),
      aim: L.polyline([], { color, weight:1.5, dashArray:"4 6", opacity:.6 }).addTo(M.map),
      plane: L.marker([0,0], { icon: planeIcon(color, 0), interactive:false, zIndexOffset:1000 }).addTo(M.map),
      lastTrack: null,
    };
  }
}
function clearRaceLayers(){
  for (const s of ["E","K"]){ const R = M?.race[s]; if (R){ R.trail.remove(); R.aim.remove(); R.plane.remove(); } }
  if (M) M.race = {};
}

/* =================== arrivals board =================== */
async function loadBoard(iata, { auto=false } = {}){
  const tryList = auto ? [iata, ...BUSY.filter(x=>x!==iata)] : [iata];
  let best = null;   // auto mode wants 3+ flights, but settles for the best 2-flight board it saw
  for (let i = 0; i < tryList.length && i < 6; i++){
    const code = tryList[i];
    setStatus(i === 0 ? `Checking the arrivals board at ${code}…` : `Slow night at ${tryList[i-1]}. Trying ${code}…`);
    try{
      const b = await getJSON(`${API}/board?airport=${code}`, 30000);
      const n = (b.flights || []).length;
      const board = { airport: b.airport, flights: b.flights, updatedAt: b.updatedAt || Date.now() };
      if (n >= (auto ? 3 : 2)){ store.set("dl.airport", code); return board; }
      if (n >= 2 && !best) best = board;
    }catch(e){ console.warn("[DL] board", code, e.message); }
  }
  if (best) store.set("dl.airport", best.airport.iata);
  return best;
}

async function newRound({ auto=false, airport } = {}){
  stopPolling();
  const code = airport || G.airport || "JFK";
  live = { E:null, K:null }; missSince = { E:null, K:null }; missCount = { E:0, K:0 };
  if (M) clearRaceLayers();
  await commit({ phase:"loading", airport:code, picks:{E:null,K:null}, odds:null, race:null, result:null });
  const board = await loadBoard(code, { auto });
  if (!board){
    await commit({ phase:"picking", board:{ airport: G.board?.airport || null, flights:[], updatedAt:Date.now() } });
    setStatus(`Not enough verified arrivals at ${code} right now. Pick another lounge.`);
    return;
  }
  await commit({ phase:"picking", airport: board.airport.iata, board });
}

/* Whose pick is it right now? First the turn-holder, then the other seat */
function picker(){
  if (G.phase !== "picking") return null;
  if (!G.picks[G.turn]) return G.turn;
  if (!G.picks[opp(G.turn)]) return opp(G.turn);
  return null;
}
function isMine(seat){ return mode === "solo" ? seat === "K" : seat === mySeat; }

async function choose(seat, flight){
  if (picker() !== seat) return;
  if (["E","K"].some(s=> G.picks[s]?.hex === flight.hex)) return;
  const picks = { ...G.picks, [seat]: flight };
  const fav = (G.board.flights[0]?.hex === flight.hex);
  say(seat, line(seat, fav ? "pickFav" : "pickDog", { f: flight.flight, c: flight.origin?.city }));
  if (picks.E && picks.K){
    await commit({ picks, phase:"line", odds:null });
  } else {
    await commit({ picks });
  }
}

/* =================== odds =================== */
function normCdf(x){ // Abramowitz-Stegun
  const t = 1/(1+0.2316419*Math.abs(x));
  const d = 0.3989423*Math.exp(-x*x/2);
  const p = d*t*(0.3193815+t*(-0.3565638+t*(1.781478+t*(-1.821256+t*1.330274))));
  return x > 0 ? 1-p : p;
}
/* Est ETAs are rough (holding, runway flow, vectors), so the underdog gets fair odds */
function makeOdds(etaE, etaK){
  const fav = etaE <= etaK ? "E" : "K";
  const gap = Math.abs(etaE - etaK);
  const sig = Math.hypot(1.4 + 0.13*etaE, 1.4 + 0.13*etaK);
  const pFav = clamp(normCdf(gap/sig), 0.5, 0.88);
  const mult = clamp(Math.round(((pFav)/(1-pFav))*10)/10, 1, 8);
  return { fav, mult, pFav: Math.round(pFav*100), eta:{ E:etaE, K:etaK } };
}
async function trackNow(){
  const hexes = ["E","K"].map(s=> G.picks[s]?.hex).filter(Boolean);
  const d = await getJSON(`${API}/track?airport=${G.board.airport.iata}&hex=${hexes.join(",")}`, 20000);
  const out = {};
  for (const s of ["E","K"]){
    const p = d.planes.find(x=> x.hex === G.picks[s]?.hex);
    out[s] = p || { found:false };
  }
  return out;
}
/* Only the seat that controls the line (turn-holder, or anyone in solo) recomputes it */
let lineBusy = false;
async function refreshLine(){
  if (G.phase !== "line" || lineBusy) return;
  if (mode === "room" && mySeat !== G.turn) return;
  lineBusy = true;
  try{ await refreshLineInner(); } finally { lineBusy = false; }
}
async function refreshLineInner(){
  let t;
  try{ t = await trackNow(); }catch{ t = null; }
  if (G.phase !== "line") return;
  const picks = { ...G.picks };
  for (const s of ["E","K"]){
    const p = t?.[s];
    if (t && (!p.found && !p.feedDown || p.landed)){
      // plane vanished or already landed while we chatted: that pick goes back on the board
      say(s, s === "E" ? "Hold on, my bird's gone off the board. Lemme pick again." : "Wait, where'd my plane go? I'm picking again.");
      await commit({ phase:"picking", picks:{ ...picks, [s]: null } });
      return;
    }
    if (p?.found) picks[s] = { ...picks[s], lat:p.lat, lon:p.lon, alt:p.alt, gs:p.gs, track:p.track, distNm:p.distNm, etaMin:p.etaMin };
  }
  const odds = makeOdds(picks.E.etaMin, picks.K.etaMin);
  const maxBet = maxBetFor(odds);
  await commit({ picks, odds, bet: clamp(G.bet || 100, Math.min(25, maxBet), maxBet) });
}
function maxBetFor(odds){
  const dog = opp(odds.fav);
  return Math.max(0, Math.floor(Math.min(G.bank[dog], G.bank[odds.fav]/odds.mult)));
}

/* =================== race =================== */
async function shake(){
  if (G.phase !== "line" || !G.odds) return;
  const startDist = { E: G.picks.E.distNm, K: G.picks.K.distNm };
  say("E", line("E","line")); setTimeout(()=> say("K", line("K","line")), 900);
  await commit({ phase:"racing", race:{ startedAt: Date.now(), startDist }, result:null });
}

function startPolling(){
  if (pollTimer) return;
  const run = async ()=>{
    if (G.phase !== "racing"){ stopPolling(); return; }
    try{ await pollRace(); }catch(e){ console.warn("[DL] poll", e.message); $("radarSub").textContent = "feed hiccup, retrying"; }
  };
  run();
  pollTimer = setInterval(run, POLL_MS);
}
function stopPolling(){ if (pollTimer){ clearInterval(pollTimer); pollTimer = null; } }

async function pollRace(){
  const t = await trackNow();
  const now = Date.now();
  $("radarSub").textContent = "live ADS-B · updated " + new Date().toLocaleTimeString([], { hour:"numeric", minute:"2-digit", second:"2-digit" });
  const status = {};
  for (const s of ["E","K"]){
    const p = t[s];
    if (p.found){
      live[s] = { ...p, at: now - (p.seen||0)*1000 };
      missSince[s] = null; missCount[s] = 0;
      if (p.landed) status[s] = { landed:true, at: live[s].at, gs: p.gs };
      else if (p.distNm > (G.race.startDist[s] || 0) + 80) status[s] = { lost:true, why:"diverted" };
    } else if (!p.feedDown){
      missSince[s] = missSince[s] || now;
      missCount[s]++;
      const last = live[s];
      // Plenty of runways sit below radio coverage: vanishing low and close in, and staying gone, counts as a landing
      if (last && last.agl < 1000 && last.distNm < 6 && missCount[s] >= 3 && now - missSince[s] > 25_000) status[s] = { landed:true, at:last.at, gs: last.gs, inferred:true };
      else if (now - missSince[s] > LOST_MS) status[s] = { lost:true, why:"off radar" };
    }
  }
  banter(now);

  const landed = ["E","K"].filter(s=> status[s]?.landed);
  const lost = ["E","K"].filter(s=> status[s]?.lost);
  let winner = null, reason = "";
  if (landed.length === 2){
    // same poll: earlier fix wins, then whoever has rolled out slower (touched down first)
    const [a,b] = ["E","K"];
    const dt = status[a].at - status[b].at;
    winner = Math.abs(dt) > 3000 ? (dt < 0 ? a : b) : ((status[a].gs||0) <= (status[b].gs||0) ? a : b);
    reason = "photo finish";
  } else if (landed.length === 1){
    winner = landed[0]; reason = status[winner].inferred ? "touched down (dropped off radar on short final)" : "touched down";
  } else if (lost.length === 2){
    winner = null; reason = "both planes went off radar. Push.";
  } else if (lost.length === 1){
    winner = opp(lost[0]); reason = `${G.picks[lost[0]].flight} ${status[lost[0]].why}. Forfeit.`;
  } else if ((now - G.race.startedAt)/60000 > RACE_TIMEOUT_MIN){
    winner = null; reason = "neither one landed in time. Push.";
  }
  if (winner !== null || reason) await settle(winner, reason);
}

async function settle(winner, reason){
  const apply = (D)=>{
    if (D.phase !== "racing" || D.result) return null;
    const bank = { ...D.bank };
    let payout = 0;
    if (winner){
      const loser = opp(winner);
      payout = winner === D.odds.fav ? D.bet : Math.round(D.bet * D.odds.mult);
      payout = Math.min(payout, bank[loser]);
      bank[winner] += payout; bank[loser] -= payout;
    }
    const over = bank.E <= 0 || bank.K <= 0;
    const patch = { bank, phase: over ? "over" : "done", result:{ winner, payout, reason, at: Date.now() }, turn: opp(D.turn) };
    if (mode === "solo"){
      const st = { ...D.stats };
      if (winner === "K"){ st.w++; st.best = Math.max(st.best, payout); } else if (winner === "E") st.l++;
      patch.stats = st;
    }
    return patch;
  };
  stopPolling();
  if (mode === "room" && room){
    try{
      await room.fb.runTransaction(room.fb.db, async (tx)=>{
        const snap = await tx.get(room.ref);
        const patch = apply(snap.data());
        if (patch) tx.update(room.ref, patch);
      });
    }catch(e){ console.warn("[DL] settle tx", e); startPolling(); }
  } else {
    const patch = apply(G);
    if (patch) await commit(patch);
  }
}

/* Called whenever a new result appears (solo or via snapshot) */
let lastResultAt = 0;
function celebrate(){
  const r = G.result; if (!r || r.at === lastResultAt) return;
  lastResultAt = r.at;
  if (!r.winner){ moment("PUSH", r.reason); say("E", "Well, that's a wash."); say("K", "Nobody wins! That's the worst outcome!"); return; }
  const w = r.winner, l = opp(w), fl = G.picks[w];
  const mine = isMine(w);
  chime(mine ? "win" : (mode === "solo" || mySeat ? "lose" : "ding"));
  moment(`${fl?.flight || "Flight"} LANDS`, `${CAST[w].name} wins ${money(r.payout)}`);
  say(w, line(w, "win")); setTimeout(()=> say(l, line(l, "lose")), 1400);
  if (G.phase === "over"){
    const broke = G.bank.E <= 0 ? "E" : "K";
    setTimeout(()=>{
      moment(broke === "E" ? "YOU BEAT THE TEXAN" : "CLEANED OUT", broke === "E" ? "Earl's money clip is empty." : "Earl buys you a ginger ale.", 3600);
      say(broke, line(broke, "broke")); setTimeout(()=> say(opp(broke), line(opp(broke), "champ")), 1500);
    }, 2800);
  }
}

/* Live commentary from real data: lead changes, final approach, holding */
function flightPhase(s, now=Date.now()){
  const p = live[s]; if (!p) return G.result ? "" : "ACQUIRING";
  if (G.result?.winner === s || p.landed) return "LANDED";
  if (missSince[s]) return "NO SIGNAL";
  const toApt = bearing(p.lat, p.lon, G.board.airport.lat, G.board.airport.lon);
  if (p.distNm > 10 && angleDiff(toApt, p.track) > 100) return "HOLDING / VECTORS";
  if (p.distNm < 10 && p.agl < 4000) return "FINAL APPROACH";
  if (p.distNm < 35 || p.agl < 10000) return "APPROACH";
  if ((p.baroRate||0) < -600 || p.agl < 25000) return "DESCENDING";
  return "CRUISE";
}
function liveEta(s){
  const p = live[s]; if (!p) return G.picks[s]?.etaMin ?? NaN;
  if (p.landed) return 0;
  const [la, lo] = project(p);
  const a = G.board.airport;
  return estEta(nm(la, lo, a.lat, a.lon), p.gs);
}
function banter(now){
  if (!live.E || !live.K) return;
  const leader = liveEta("E") <= liveEta("K") ? "E" : "K";
  if (banterState.leader && leader !== banterState.leader && now - banterState.lastSay > 4000){
    say(leader, line(leader, "lead")); setTimeout(()=> say(opp(leader), line(opp(leader), "trail")), 1600);
  }
  banterState.leader = leader;
  for (const s of ["E","K"]){
    const ph = flightPhase(s);
    if (ph !== banterState.phase[s]){
      if (ph === "FINAL APPROACH") say(s, line(s, "final"));
      if (ph === "HOLDING / VECTORS") say(s, line(s, "holding"));
      banterState.phase[s] = ph;
    }
  }
}

/* =================== Earl's brain (solo only) =================== */
function earlThink(){
  clearTimeout(earlTimer);
  if (mode !== "solo") return;
  if (picker() === "E"){
    earlTimer = setTimeout(()=>{
      if (picker() !== "E") return;
      const open = G.board.flights.filter(f=> f.hex !== G.picks.K?.hex);
      if (!open.length) return;
      let choice;
      const r = Math.random();
      if (!G.picks.K){       // Earl picks first: usually the favorite, sometimes a hunch
        choice = r < 0.6 ? open[0] : r < 0.85 ? (open[1] || open[0]) : pick1(open.slice(0, 5));
      } else {               // Earl answers your pick: shadow it with something close, or grab the favorite
        const yours = G.picks.K.etaMin;
        const close = open.filter(f=> Math.abs(f.etaMin - yours) < 4);
        choice = (open[0].etaMin < yours && r < 0.75) ? open[0] : (close.length && r < 0.8 ? pick1(close) : open[0]);
      }
      choose("E", choice);
    }, 1400 + Math.random()*1400);
  }
}

/* =================== rendering =================== */
function setStatus(t){ $("status").textContent = t; }
function render(){
  // header + bankrolls
  const sel = $("airportSel");
  if (sel.value !== G.airport) sel.value = G.airport;
  const canSwitch = (G.phase === "picking" && !G.picks.E && !G.picks.K) || G.phase === "done" || G.phase === "over";
  sel.disabled = !canSwitch || (mode === "room" && !mySeat);
  $("bankE").textContent = money(G.bank.E);
  $("bankK").textContent = money(G.bank.K);
  $("bankE").style.color = G.bank.E < (mode==="solo"?SOLO_START.E:ROOM_START.E) ? "var(--bad)" : "var(--good)";
  $("bankK").style.color = G.bank.K < (mode==="solo"?SOLO_START.K:ROOM_START.K) ? "var(--bad)" : "var(--good)";
  if (mode === "solo"){ $("tagE").textContent = "the Texan"; $("tagK").textContent = `you · ${G.stats.w}-${G.stats.l}`; }
  else { $("tagE").textContent = mySeat === "E" ? "you" : "friend"; $("tagK").textContent = mySeat === "K" ? "you" : "friend"; }
  const who = picker();
  $("guyE").classList.toggle("turn", who === "E" || (G.phase === "line" && G.turn === "E" && mode === "room"));
  $("guyK").classList.toggle("turn", who === "K" || (G.phase === "line" && (mode === "solo" || G.turn === "K")));

  renderStatus(); renderBoard(); renderAction(); renderLanes();
  drawBoardOnMap(); fitMap(false);
  if (G.phase === "racing") startPolling();
  if (G.phase === "line" && !G.odds) refreshLine();
  earlThink();
  celebrate();
}

function renderStatus(){
  const n = (s)=> CAST[s].name;
  const who = picker();
  switch (G.phase){
    case "loading": return;
    case "picking":
      if (!G.board?.flights?.length) return;
      if (who && isMine(who)) setStatus(G.picks[opp(who)] ? `Your pick. ${n(opp(who))} has ${G.picks[opp(who)].flight}. Which plane beats it?` : "Your pick. Which plane lands first?");
      else if (who) setStatus(mode === "solo" ? "Earl's studying the board…" : `Waiting on ${n(who)} to pick…`);
      return;
    case "line": return setStatus(G.odds ? "Set the stakes and shake on it." : "Getting a fresh fix on both planes…");
    case "racing": return setStatus(`Riding ${money(G.bet)}. First wheels on the ground at ${G.board.airport.iata} wins.`);
    case "done":
    case "over": {
      const r = G.result; if (!r) return;
      setStatus(r.winner ? `${G.picks[r.winner]?.flight} ${r.reason}. ${n(r.winner)} +${money(r.payout)}.` : `Push: ${r.reason}`);
      return;
    }
  }
}

function renderBoard(){
  const b = G.board, el = $("board");
  const apt = b?.airport;
  $("boardTitle").textContent = apt ? `ARRIVALS · ${apt.iata}` : "ARRIVALS";
  $("boardSub").textContent = apt ? `${apt.city} · inbound now, routes verified` : "";
  if (G.phase === "loading"){ el.innerHTML = `<div class="empty">Flipping the board…</div>`; return; }
  if (!b?.flights?.length){ el.innerHTML = `<div class="empty">No verified arrivals in range right now.<br>Try a busier lounge.</div>`; return; }
  const who = picker();
  const myPick = who && isMine(who);
  const showRace = G.phase === "racing" || G.phase === "done" || G.phase === "over" || G.phase === "line";
  const rows = b.flights.map((f,i)=>{
    const owner = ["E","K"].find(s=> G.picks[s]?.hex === f.hex);
    const cls = ["row"];
    if (owner) cls.push("pick-"+owner);
    else if (showRace) cls.push("dimmed");
    const disabled = !myPick || !!owner;
    const city = f.origin?.city || f.origin?.iata || "?";
    return `<button class="${cls.join(" ")}" data-hex="${esc(f.hex)}" ${disabled?"disabled":""} style="animation-delay:${i*45}ms">
      <span>${esc(f.flight)}</span>
      <span class="city">${esc(city.toUpperCase())}<small>${esc(f.airline || f.callsign)}${f.origin?.iata ? " · "+esc(f.origin.iata) : ""}</small></span>
      <span class="typ">${esc(f.type || "")}</span>
      <span class="num">${f.distNm}nm</span>
      <span class="num eta">${fmtClock(f.etaMin)}</span>
      ${owner ? `<span class="badge ${owner}">${esc(CAST[owner].name.toUpperCase())}</span>` : ""}
    </button>`;
  }).join("");
  const key = (b.updatedAt||0) + "|" + G.phase + "|" + (G.picks.E?.hex||"") + (G.picks.K?.hex||"") + "|" + who + "|" + mySeat;
  if (el.dataset.key === key) return;
  const fresh = el.dataset.board !== String(b.updatedAt);
  el.dataset.key = key; el.dataset.board = String(b.updatedAt);
  el.innerHTML = `<div class="row head"><span>FLIGHT</span><span>FROM</span><span class="typ">TYPE</span><span class="num">DIST</span><span class="num">EST</span></div>` + rows;
  if (fresh) el.querySelectorAll(".row:not(.head)").forEach(r=> r.classList.add("flip"));
  el.querySelectorAll("button.row").forEach(btn=> btn.addEventListener("click", ()=>{
    const f = b.flights.find(x=> x.hex === btn.dataset.hex);
    const s = picker(); if (f && s && isMine(s)) choose(s, f);
  }));
}

function renderAction(){
  const el = $("action");
  const n = (s)=> CAST[s].name;
  if (G.phase === "line"){
    if (!G.odds){ el.innerHTML = `<span class="line">Radioing the tower for a fresh fix…</span>`; return; }
    const o = G.odds, dog = opp(o.fav);
    const controls = mode === "solo" || mySeat === G.turn;
    const maxBet = maxBetFor(o);
    const chips = CHIPS.filter(v=> v <= maxBet);
    const allIn = maxBet > 0 && !CHIPS.includes(maxBet) ? maxBet : null;
    el.innerHTML = `
      <div class="line">
        <b>${esc(G.picks[o.fav].flight)}</b> (${n(o.fav)}) is favored, est ${fmtClock(o.eta[o.fav])} vs ${fmtClock(o.eta[dog])}. Board says ${o.pFav}%.<br>
        ${n(o.fav)} wins: collects 1×. ${n(dog)} wins: collects <b>${o.mult.toFixed(1)}×</b>.
      </div>
      ${controls ? `<div class="bet">
        ${chips.map(v=>`<button class="chipbtn ${G.bet===v?"on":""}" data-v="${v}">${v}</button>`).join("")}
        ${allIn ? `<button class="btn ${G.bet===allIn?"primary":""}" data-v="${allIn}">ALL IN ${money(allIn)}</button>` : ""}
        <button class="btn primary" id="shakeBtn" ${G.bet>0 && G.bet<=maxBet ? "" : "disabled"}>Shake on ${money(G.bet)}</button>
      </div>` : `<span class="line">${n(G.turn)} is setting the stakes…</span>`}`;
    el.querySelectorAll("[data-v]").forEach(b=> b.addEventListener("click", ()=> commit({ bet:Number(b.dataset.v) })));
    $("shakeBtn")?.addEventListener("click", shake);
    return;
  }
  if (G.phase === "racing"){
    const o = G.odds, dog = opp(o.fav);
    el.innerHTML = `<span class="line">${money(G.bet)} on it. ${n(o.fav)} collects ${money(G.bet)} · ${n(dog)} collects <b>${money(Math.round(G.bet*o.mult))}</b></span>`;
    return;
  }
  if (G.phase === "done" || G.phase === "over"){
    const canNext = mode === "solo" || !!mySeat;
    const over = G.phase === "over";
    el.innerHTML = `<span class="line">${over ? "That's the match." : `Next round: ${n(G.turn)} picks first.`}</span>
      ${canNext ? `<button class="btn primary" id="nextBtn">${over ? "New match" : "Next round"}</button>` : ""}`;
    $("nextBtn")?.addEventListener("click", async ()=>{
      if (over) await commit({ bank:{ ...(mode==="solo"?SOLO_START:ROOM_START) }, turn:"K" });
      newRound();
    });
    return;
  }
  if (G.phase === "picking" && !G.board?.flights?.length){
    el.innerHTML = `<span class="line">Real flights only, so some lounges go quiet.</span><button class="btn primary" id="busyBtn">Find a busy lounge</button>`;
    $("busyBtn").addEventListener("click", ()=> newRound({ auto:true, airport: BUSY.find(x=>x!==G.airport) }));
    return;
  }
  el.innerHTML = "";
}

function renderLanes(){
  const el = $("lanes");
  if (!["racing","done","over"].includes(G.phase) || !G.picks.E || !G.picks.K){ el.innerHTML = ""; return; }
  if (!el.dataset.built || el.dataset.race !== String(G.race?.startedAt)){
    el.innerHTML = ["E","K"].map(s=>{
      const f = G.picks[s];
      return `<div class="lane ${s}" id="lane${s}">
        <div class="top"><span class="w">${esc(CAST[s].name)}</span><span>${esc(f.type || "")}</span></div>
        <div class="fl">${esc(f.flight)}</div>
        <div class="from">${esc(f.airline || "")} · from ${esc(f.origin?.city || "?")}</div>
        <div class="stats">
          <div class="stat"><span>ALT FT</span><b id="alt${s}">--</b></div>
          <div class="stat"><span>DIST NM</span><b id="dist${s}">--</b></div>
          <div class="stat"><span>EST</span><b id="eta${s}">--</b></div>
        </div>
        <div class="phase" id="ph${s}">ACQUIRING</div>
        <div class="bar"><i id="bar${s}"></i></div>
      </div>`;
    }).join("");
    el.dataset.built = "1"; el.dataset.race = String(G.race?.startedAt);
  }
  for (const s of ["E","K"]) $("lane"+s)?.classList.toggle("won", G.result?.winner === s);
}

/* 1 Hz: lanes + plane positions between real fixes */
function raceTick(){
  if (!M || !["racing","done","over"].includes(G.phase) || !G.board?.airport) return;
  ensureRaceLayers();
  const a = G.board.airport, apt = [a.lat, a.lon];
  for (const s of ["E","K"]){
    const p = live[s] || (G.picks[s] && { ...G.picks[s], at: Date.now(), agl: G.picks[s].alt });
    if (!p) continue;
    const landed = G.result?.winner === s || p.landed;
    const pos = landed ? [p.lat, p.lon] : project(p);
    const R = M.race[s];
    R.plane.setLatLng(pos);
    if (R.lastTrack !== Math.round(p.track)){ R.plane.setIcon(planeIcon(SEAT_COLOR[s], p.track)); R.lastTrack = Math.round(p.track); }
    if (live[s]){
      const pts = R.trail.getLatLngs();
      const last = pts[pts.length-1];
      if (!last || last.lat !== live[s].lat || last.lng !== live[s].lon) R.trail.addLatLng([live[s].lat, live[s].lon]);
    }
    R.aim.setLatLngs(landed ? [] : [pos, apt]);

    const dist = landed ? 0 : nm(pos[0], pos[1], a.lat, a.lon);
    const eta = landed ? 0 : estEta(dist, p.gs);
    const alt = $("alt"+s); if (!alt) continue;
    const ft = landed ? 0 : Math.max(0, Math.round(p.agl ?? p.alt));
    alt.textContent = ft >= 1000 ? (Math.round(ft/100)*100).toLocaleString() : String(ft);
    $("dist"+s).textContent = dist.toFixed(dist < 10 ? 1 : 0);
    $("eta"+s).textContent = landed ? "DOWN" : fmtClock(eta);
    $("ph"+s).textContent = landed ? "LANDED" : flightPhase(s);
    const sd = G.race?.startDist?.[s] || G.picks[s].distNm || 1;
    $("bar"+s).style.width = (landed ? 100 : clamp((1 - dist/sd)*100, 0, 99)) + "%";
  }
  if (G.phase === "racing" && !M.userMoved && Date.now() % 30000 < 1000) { M.lastFitKey=""; fitMap(false); }
}

/* =================== rooms (Firestore, loaded only when used) =================== */
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDeL3u1VfeXIE6-_XNvT9EHmcmorVb-Pvk",
  authDomain: "diplomats-lounge.firebaseapp.com",
  projectId: "diplomats-lounge",
  storageBucket: "diplomats-lounge.firebasestorage.app",
  messagingSenderId: "358973240719",
  appId: "1:358973240719:web:fa24ea1f6234af10f987fa"
};
async function loadFirebase(){
  const [{ initializeApp }, fs] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/10.12.4/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/10.12.4/firebase-firestore.js"),
  ]);
  const app = initializeApp(FIREBASE_CONFIG);
  const db = fs.getFirestore(app);
  return { db, doc: fs.doc, getDoc: fs.getDoc, setDoc: fs.setDoc, updateDoc: fs.updateDoc, onSnapshot: fs.onSnapshot,
    runTransaction: (db, fn)=> fs.runTransaction(db, fn) };
}
function playerId(){
  let id = store.get("dl.pid");
  if (!id){ id = "p_" + Math.random().toString(36).slice(2,10) + Date.now().toString(36); store.set("dl.pid", id); }
  return id;
}
const roomCode = ()=> Array.from({length:5}, ()=> "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random()*32)]).join("");

async function createRoom(){
  const id = roomCode();
  const u = new URL(location.href); u.searchParams.set("room", id); u.searchParams.set("seat", "K");
  history.replaceState(null, "", u);
  await joinRoom(id, "K", true);
  if (room) copyInvite();
}
async function joinRoom(id, hint, creating=false){
  let fb;
  try{ fb = await loadFirebase(); }catch(e){ return roomFailed("Couldn't load multiplayer. Playing Earl instead."); }
  const ref = fb.doc(fb.db, "rooms", id);
  const me = playerId();
  try{
    const snap = await fb.getDoc(ref);
    if (!snap.exists() || snap.data()?.v !== 2){
      const base = freshState("room");
      base.airport = G.airport;
      await fb.setDoc(ref, { ...base, createdAt: Date.now(), seats:{ E:"", K:"" } });
    }
    mySeat = await fb.runTransaction(fb.db, async (tx)=>{
      const d = (await tx.get(ref)).data();
      const seats = { ...d.seats };
      if (seats.E === me) return "E";
      if (seats.K === me) return "K";
      const want = hint === "E" || hint === "K" ? hint : (!seats.K ? "K" : "E");
      const seat = !seats[want] ? want : (!seats[opp(want)] ? opp(want) : null);
      if (seat){ seats[seat] = me; tx.update(ref, { seats }); }
      return seat;
    });
  }catch(e){
    console.error("[DL] room join", e);
    return roomFailed("That room didn't open. Playing Earl instead.");
  }
  stopPolling(); clearTimeout(earlTimer);
  if (room?.unsub) room.unsub();
  mode = "room";
  room = { id, ref, fb, unsub:null, seats:{} };
  live = { E:null, K:null }; missSince = { E:null, K:null }; missCount = { E:0, K:0 };
  if (M) clearRaceLayers();
  $("roomBar").classList.add("on");
  $("modeChip").innerHTML = `room <b>${esc(id)}</b>`;
  $("friendBtn").style.display = "none";
  $("taunts").innerHTML = mySeat ? TAUNTS.map(t=>`<button>${esc(t)}</button>`).join("") : "";
  $("taunts").querySelectorAll("button").forEach(b=> b.addEventListener("click", ()=> commit({ say:{ seat:mySeat, text:b.textContent, ts:Date.now() } })));

  let lastSayTs = 0, first = true;
  room.unsub = fb.onSnapshot(ref, (snap)=>{
    const d = snap.data(); if (!d) return;
    room.seats = d.seats || {};
    const prevStart = G.race?.startedAt;
    G = { ...freshState("room"), ...d };
    if (G.race?.startedAt !== prevStart){ live = { E:null, K:null }; missSince = { E:null, K:null }; missCount = { E:0, K:0 }; if (M) clearRaceLayers(); }
    if (first){ lastResultAt = G.result?.at || 0; }  // don't replay an old celebration on join
    if (d.say && d.say.ts > lastSayTs){ if (!first) say(d.say.seat, d.say.text); lastSayTs = d.say.ts; }
    const both = room.seats.E && room.seats.K;
    $("roomText").textContent = mySeat ? `You're ${CAST[mySeat].name}. ${both ? "Both seats filled." : "Waiting for your friend to join…"}` : "Both seats are taken, you're watching.";
    render();
    // first visitor with an empty room deals the first board
    if (first && mySeat === G.turn && (!G.board || G.phase === "loading")) newRound({ auto:true, airport:G.airport });
    if (first && creating){ say("E", "A friend, huh? Fine. Sit down, both of you."); }
    first = false;
  }, (err)=>{ console.error("[DL] snapshot", err); toast("Lost the room connection. Reload to rejoin."); });
}
function roomFailed(msg){
  toast(msg, 4500);
  const u = new URL(location.href); u.searchParams.delete("room"); u.searchParams.delete("seat");
  history.replaceState(null, "", u);
  if (mode === "solo" && G.phase === "loading" && !G.board) bootSolo();
}
function copyInvite(){
  if (!room) return;
  const u = new URL(location.href); u.search = ""; u.searchParams.set("room", room.id); u.searchParams.set("seat", mySeat === "K" ? "E" : "K");
  const link = u.toString();
  navigator.clipboard?.writeText(link).then(()=> toast("Invite link copied. Send it to your friend."), ()=> prompt("Send this link:", link));
}
function leaveRoom(){
  if (room?.unsub) room.unsub();
  room = null; mode = "solo"; mySeat = "K";
  const u = new URL(location.href); u.search = ""; history.replaceState(null, "", u);
  location.reload();
}

/* =================== boot =================== */
function bootSolo(){
  const saved = store.get("dl.solo.v2");
  if (saved?.v === 2){
    G = { ...freshState("solo"), ...saved };
    lastResultAt = G.result?.at || 0;
    const stale = G.phase === "racing" && (Date.now() - (G.race?.startedAt||0))/60000 > RACE_TIMEOUT_MIN;
    if (G.phase === "racing" && !stale && G.board?.airport){
      render(); say("K", "Earl! Did I miss anything? Is my plane down?"); return;
    }
    if (G.phase === "over"){ render(); return; }
  }
  G.phase = "loading";
  render();
  say("E", line("E","hello")); setTimeout(()=> say("K", line("K","hello")), 1800);
  newRound({ auto:true, airport: G.airport });
}

(function init(){
  const sel = $("airportSel");
  sel.innerHTML = AIRPORTS.map(([c,n])=> `<option value="${c}">${c} · ${n}</option>`).join("");
  sel.addEventListener("change", ()=>{ store.set("dl.airport", sel.value); newRound({ airport: sel.value }); });
  $("friendBtn").addEventListener("click", createRoom);
  $("copyInvite").addEventListener("click", copyInvite);
  $("leaveRoom").addEventListener("click", leaveRoom);
  $("resetBank").addEventListener("click", (e)=>{
    e.preventDefault();
    if (G.phase === "racing") return toast("Not mid-race. Let the planes land.");
    commit({ bank:{ ...(mode==="solo"?SOLO_START:ROOM_START) }, ...(mode==="solo" ? { stats:{w:0,l:0,best:0} } : {}) });
    say("E", "Fresh money. I like it.");
  });

  initMap();
  setInterval(spriteTick, 140);
  setInterval(raceTick, 1000);
  setInterval(()=>{   // idle chatter so the lounge feels alive
    if (Date.now() - banterState.lastSay < 25000) return;
    const s = Math.random() < 0.5 ? "E" : "K";
    say(s, line(s, "idle"));
  }, 9000);
  // keep the line honest while people dither, and the board fresh while nobody has picked
  lineTimer = setInterval(()=>{ if (G.phase === "line") refreshLine(); }, LINE_REFRESH_MS);
  setInterval(async ()=>{
    const controls = mode === "solo" || (mySeat && mySeat === G.turn);
    if (G.phase !== "picking" || G.picks.E || G.picks.K || !controls || !G.board?.airport) return;
    if (Date.now() - (G.board.updatedAt||0) < 90_000) return;
    const b = await loadBoard(G.board.airport.iata);
    if (b && G.phase === "picking" && !G.picks.E && !G.picks.K){ await commit({ board:b }); renderStatus(); }
  }, 15_000);

  const params = new URL(location.href).searchParams;
  const rid = params.get("room");
  if (rid) joinRoom(rid.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,8), (params.get("seat")||"").toUpperCase());
  else bootSolo();
})();
