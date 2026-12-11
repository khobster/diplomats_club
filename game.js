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

/* =================== Earl + Kessler talk in an NES text box =================== */
// One box, one speaker at a time: lines queue up and type out letter by letter.
const talkQ = [];
let talking = null;      // { seat, text, start, until }
let tickN = 0;
const sprite = { E:{ frame:0 }, K:{ frame:0 } };
function say(seat, text, ms){
  if (!text) return;
  talkQ.push({ seat, text: text.toUpperCase(), ms });
  if (talkQ.length > 3) talkQ.splice(0, talkQ.length - 3);   // never fall far behind the action
  banterState.lastSay = Date.now();
}
function spriteTick(){
  const now = Date.now();
  tickN++;
  if (!talking || now > talking.until){
    talking = null;
    const next = talkQ.shift();
    if (next) talking = { ...next, start: now, until: now + (next.ms || clamp(next.text.length*45 + 1600, 2400, 5200)) };
  }
  const box = $("dialog");
  if (talking){
    const shown = Math.floor((now - talking.start) / 28);
    if (!box.classList.contains("show") || box.dataset.seat !== talking.seat){
      box.className = "dialog show " + talking.seat; box.dataset.seat = talking.seat;
      $("dlgName").textContent = talking.seat === "E" ? "EARL" : "KESSLER";
    }
    $("dlgText").textContent = talking.text.slice(0, shown);
  } else if (box.classList.contains("show")){
    box.className = "dialog";
  }
  for (const s of ["E","K"]){
    const faces = document.querySelectorAll(`.face[data-seat="${s}"]`);
    const mouth = talking?.seat === s && now < talking.start + talking.text.length*28 + 200;
    const sheet = mouth ? CAST[s].talk : CAST[s].idle;
    if (tickN % 2 === 0) sprite[s].frame = mouth ? (sprite[s].frame + 1) % 4 : (Math.random() < 0.04 ? 1 + Math.floor(Math.random()*3) : 0);
    faces.forEach(face=>{
      if (face.dataset.sheet !== sheet){ face.style.backgroundImage = `url(${sheet})`; face.dataset.sheet = sheet; }
      face.style.backgroundPosition = `${sprite[s].frame * 100/3}% 0`;
    });
  }
}

/* =================== 8-bit sound (square waves, no files) =================== */
let audio = null;
function chime(kind="ding"){
  try{
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const notes = kind === "win" ? [523, 659, 784, 1047] : kind === "lose" ? [392, 330, 262] : [784, 988];
    notes.forEach((f,i)=>{
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = "square"; o.frequency.value = f;
      const t = audio.currentTime + i*0.12;
      g.gain.setValueAtTime(0.06, t); g.gain.setValueAtTime(0.0001, t+0.11);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t+0.12);
    });
  }catch{}
}

/* =================== the sky: banner + planes =================== */
let bannerHold = 0;
function moment(title, sub, ms=2800){
  const b = $("banner");
  b.className = "banner big";
  b.innerHTML = esc(title) + (sub ? `<div style="font-size:10px;color:#fcfcfc;margin-top:10px">${esc(sub)}</div>` : "");
  bannerHold = Date.now() + ms;
}
function setBanner(t){
  if (Date.now() < bannerHold) return;
  const b = $("banner");
  if (b.className !== "banner") b.className = "banner";
  if (b.textContent !== (t || "")) b.textContent = t || "";
}
const setStatus = setBanner;

const SEAT_COLOR = { E:"#f8b800", K:"#f83800" };
function planeSVG(color){
  return `<svg viewBox="0 0 16 8" aria-hidden="true">
    <rect x="1" y="0" width="2" height="4" fill="${color}"/>
    <rect x="1" y="3" width="13" height="3" fill="#fcfcfc"/>
    <rect x="14" y="4" width="2" height="2" fill="#fcfcfc"/>
    <rect x="1" y="5" width="15" height="1" fill="#7c7c7c"/>
    <rect x="5" y="6" width="5" height="2" fill="${color}"/>
    <rect x="5" y="4" width="1" height="1" fill="#0058f8"/><rect x="7" y="4" width="1" height="1" fill="#0058f8"/>
    <rect x="9" y="4" width="1" height="1" fill="#0058f8"/><rect x="11" y="4" width="1" height="1" fill="#0058f8"/>
    <rect x="14" y="4" width="1" height="1" fill="#000"/>
  </svg>`;
}
function hidePlanes(){ for (const s of ["E","K"]){ const el = $("plane"+s); el.style.display = "none"; el.dataset.built = ""; } }
/* x = how much of its trip is done, y = altitude; the runway sits at the right */
function placePlane(s){
  const el = $("plane"+s), f = G.picks[s];
  if (!f || !G.board?.airport || !["line","racing","done","over"].includes(G.phase)){ el.style.display = "none"; return; }
  if (!el.dataset.built){
    el.innerHTML = planeSVG(SEAT_COLOR[s]) + `<span class="tag" style="color:${SEAT_COLOR[s]};${s === "K" ? "top:auto;bottom:-12px" : ""}"></span>`;
    el.dataset.built = "1";
  }
  el.querySelector(".tag").textContent = `${shortName(s)} ${f.flight}`;
  el.style.display = "block";
  const p = live[s] || { ...f, at: Date.now(), agl: f.alt };
  const landed = G.result?.winner === s || p.landed;
  let x, y, pitch = 0;
  if (landed){ x = 196; y = 107; }
  else {
    const a = G.board.airport, pos = project(p);
    const dist = nm(pos[0], pos[1], a.lat, a.lon);
    // one shared scale across the picture window: the farther plane starts at x=40, the runway threshold is x=140,
    // so whoever is closer to the airport is visibly ahead
    const far = Math.max(...["E","K"].map(k=> G.race?.startDist?.[k] || G.picks[k]?.distNm || 1), 1);
    x = 140 - clamp(dist/far, 0, 1) * (140 - 40);
    y = 105 - Math.pow(clamp((p.agl ?? p.alt ?? 0)/40000, 0, 1), 0.6) * 90;
    pitch = (p.baroRate || 0) < -300 ? 8 : 0;
  }
  el.style.left = (x/256*100) + "%";
  el.style.top = (y/192*100) + "%";
  el.querySelector("svg").style.transform = `rotate(${pitch}deg)`;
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
  hidePlanes();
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
async function trackNow(scope=false){
  const hexes = ["E","K"].map(s=> G.picks[s]?.hex).filter(Boolean);
  const d = await getJSON(`${API}/track?airport=${G.board.airport.iata}&hex=${hexes.join(",")}${scope ? "&scope=1" : ""}`, 20000);
  if (Array.isArray(d.traffic)) traffic = { list: d.traffic, at: Date.now() };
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
  await commit({ phase:"racing", race:{ startedAt: Date.now(), startDist }, result:null, round:(G.round || 0) + 1 });
}

function startPolling(){
  if (pollTimer) return;
  const run = async ()=>{
    if (G.phase !== "racing"){ stopPolling(); return; }
    try{ await pollRace(); }catch(e){ console.warn("[DL] poll", e.message); }
  };
  run();
  pollTimer = setInterval(run, POLL_MS);
}
function stopPolling(){ if (pollTimer){ clearInterval(pollTimer); pollTimer = null; } }

async function pollRace(){
  const t = await trackNow(true);
  const now = Date.now();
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
  fitScope();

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

/* =================== race view: green ATC radar scope =================== */
// Drawn at half resolution and scaled up, so every scope pixel is a chunky 2x2 block.
const PIX = 2;
const SWEEP_MS = 4000;
let traffic = { list:[], at:0 };
const SC = { map:null, ctx:null, w:0, h:0, raf:0, last:0, angle:0, rangeNm:0, painted:{}, trails:{ E:[], K:[] }, raceAt:0 };
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/";

function initScope(){
  if (SC.map) return;
  SC.map = L.map("scopeMap", { zoomControl:false, attributionControl:false, dragging:false, scrollWheelZoom:false,
    doubleClickZoom:false, boxZoom:false, keyboard:false, touchZoom:false, zoomSnap:0.25, fadeAnimation:false });
  L.tileLayer(ESRI + "World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", { maxZoom:16 }).addTo(SC.map);
  SC.ctx = $("scopeCanvas").getContext("2d");
  new ResizeObserver(()=> { if (SC.raf) sizeScope(); }).observe($("scope"));
}
function sizeScope(){
  const el = $("scope"), W = el.clientWidth, H = el.clientHeight;
  if (!W || !H) return;
  SC.w = Math.ceil(W / PIX); SC.h = Math.ceil(H / PIX);
  $("scopeMapWrap").style.transform = `scale(${PIX})`;
  $("scopeMap").style.width = SC.w + "px"; $("scopeMap").style.height = SC.h + "px";
  const c = $("scopeCanvas"); c.width = SC.w; c.height = SC.h;
  SC.map.invalidateSize();
  SC.rangeNm = 0; fitScope();
}
/* Range steps like a real scope, and it only zooms in: the push-in is part of the drama */
function fitScope(){
  const a = G.board?.airport; if (!a || !SC.map || !SC.w) return;
  const far = Math.max(6, ...["E","K"].map(s=>{
    const p = live[s] || G.picks[s];
    return p && !p.landed && G.result?.winner !== s ? nm(p.lat, p.lon, a.lat, a.lon) : 0;
  }));
  const range = [10, 20, 40, 60, 100, 150, 250].find(r=> r >= far * 1.12) || 250;
  if (range === SC.rangeNm) return;
  SC.rangeNm = range;
  const dLat = range/60, dLon = range/(60*Math.cos(toRad(a.lat)));
  SC.map.fitBounds([[a.lat-dLat, a.lon-dLon], [a.lat+dLat, a.lon+dLon]], { animate:false, padding:[2,2] });
}
function startScope(){
  initScope();
  if (SC.raceAt !== G.race?.startedAt){ SC.raceAt = G.race?.startedAt; SC.painted = {}; SC.trails = { E:[], K:[] }; SC.rangeNm = 0; }
  if (!SC.raf){ SC.raf = requestAnimationFrame(scopeLoop); sizeScope(); }
  const a = G.board.airport;
  $("rApt").textContent = `${a.iata} APPROACH`;
  $("rNum").textContent = String(G.round || 1).padStart(2, "0");
  for (const s of ["E","K"]){ $("rn"+s).textContent = shortName(s) === "YOU" ? `YOU` : (s === "E" ? "EARL" : "KESSLER"); $("rfl"+s).textContent = G.picks[s].flight; }
}
function stopScope(){
  if (SC.raf){ cancelAnimationFrame(SC.raf); SC.raf = 0; }
}
function scopeLoop(t){
  SC.raf = requestAnimationFrame(scopeLoop);
  if (t - SC.last < 33) return;
  SC.last = t;
  // race clock, Punch-Out style
  const end = G.result?.at || Date.now(), ms = Math.max(0, end - (G.race?.startedAt || end));
  $("rClock").textContent = `${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,"0")}.${String(Math.floor(ms/10)%100).padStart(2,"0")}`;
  drawScope();
}
function drawScope(){
  const ctx = SC.ctx, a = G.board?.airport; if (!ctx || !a || !SC.w) return;
  const now = Date.now(), W = SC.w, H = SC.h;
  ctx.clearRect(0, 0, W, H);
  const c = SC.map.latLngToContainerPoint([a.lat, a.lon]);
  const pxNm = c.y - SC.map.latLngToContainerPoint([a.lat + 1/60, a.lon]).y;
  ctx.font = "6px 'Press Start 2P'";
  ctx.textBaseline = "alphabetic";

  // range rings
  const step = SC.rangeNm <= 20 ? 5 : SC.rangeNm <= 60 ? 10 : SC.rangeNm <= 150 ? 25 : 50;
  ctx.strokeStyle = "#00a800"; ctx.fillStyle = "#00a800"; ctx.lineWidth = 1;
  for (let r = step; r * pxNm < Math.hypot(W, H); r += step){
    ctx.globalAlpha = .5; ctx.beginPath(); ctx.arc(c.x, c.y, r*pxNm, 0, Math.PI*2); ctx.stroke();
    ctx.globalAlpha = .8; ctx.fillText(String(r), Math.round(c.x + 2), Math.round(c.y - r*pxNm - 2));
  }

  // the sweep, with a phosphor afterglow behind it
  const ang = (now % SWEEP_MS) / SWEEP_MS * Math.PI * 2;      // 0 = north, clockwise
  const R = Math.hypot(W, H);
  for (let i = 0; i < 20; i++){
    ctx.globalAlpha = 0.2 * (1 - i/20); ctx.fillStyle = "#58d854";
    ctx.beginPath(); ctx.moveTo(c.x, c.y);
    ctx.arc(c.x, c.y, R, ang - (i+1)*0.035 - Math.PI/2, ang - i*0.035 - Math.PI/2); ctx.closePath(); ctx.fill();
  }
  ctx.globalAlpha = 1; ctx.strokeStyle = "#58d854";
  ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(c.x + R*Math.sin(ang), c.y - R*Math.cos(ang)); ctx.stroke();

  // a target only moves on the scope when the sweep passes over it, like the real thing
  const prev = SC.angle; SC.angle = ang;
  const crossed = (lat, lon)=>{
    const b = toRad(bearing(a.lat, a.lon, lat, lon));
    return prev <= ang ? (b > prev && b <= ang) : (b > prev || b <= ang);
  };
  const dot = (ll, size, color, alpha)=>{
    const q = SC.map.latLngToContainerPoint(ll);
    ctx.globalAlpha = alpha; ctx.fillStyle = color;
    ctx.fillRect(Math.round(q.x - size/2), Math.round(q.y - size/2), size, size);
    return q;
  };

  for (const tr of traffic.list){
    const pos = project({ ...tr, at: traffic.at });
    let P = SC.painted[tr.hex];
    if (!P || crossed(pos[0], pos[1])) P = SC.painted[tr.hex] = { ll:pos, at:now };
    dot(P.ll, 2, "#58d854", clamp(1 - (now - P.at)/SWEEP_MS * 0.8, 0.25, 1));
  }

  for (const s of ["E","K"]){
    const f = G.picks[s]; if (!f) continue;
    const p = live[s] || { ...f, at: now };
    const landed = G.result?.winner === s || p.landed;
    const pos = G.result?.winner === s ? [a.lat, a.lon] : landed ? [p.lat, p.lon] : project(p);
    let P = SC.painted["#"+s];
    if (!P || landed || crossed(pos[0], pos[1])){
      if (P && !landed){ SC.trails[s].push(P.ll); if (SC.trails[s].length > 10) SC.trails[s].shift(); }
      P = SC.painted["#"+s] = { ll:pos, at:now };
    }
    const color = SEAT_COLOR[s];
    SC.trails[s].forEach((ll, i)=> dot(ll, 2, color, .2 + .5*(i/SC.trails[s].length)));
    const q = dot(P.ll, 4, color, landed ? 1 : clamp(1 - (now - P.at)/SWEEP_MS * 0.5, 0.5, 1));
    // ATC data block: callsign, then altitude in hundreds of feet and ground speed
    // tag points away from the field so it never covers the airport
    const vx = q.x - c.x, vy = q.y - c.y, far = Math.hypot(vx, vy) > 6;
    let right = far ? vx >= 0 : s === "K", up = far ? vy <= 0 : true;
    const tw = ctx.measureText(`${shortName(s)} ${f.flight}`).width;
    if (right && q.x + 12 + tw > W - 2) right = false; else if (!right && q.x - 12 - tw < 2) right = true;
    if (up && q.y - 28 < 2) up = false; else if (!up && q.y + 22 > H - 2) up = true;
    const dx = right ? 12 : -12, dy = up ? -10 : 18;
    ctx.globalAlpha = 1; ctx.strokeStyle = color; ctx.fillStyle = color;
    ctx.beginPath(); ctx.moveTo(Math.round(q.x), Math.round(q.y)); ctx.lineTo(Math.round(q.x + dx), Math.round(q.y + dy)); ctx.stroke();
    ctx.textAlign = right ? "left" : "right";
    const alt = String(Math.round(Math.max(0, p.agl ?? p.alt ?? 0) / 100)).padStart(3, "0");
    ctx.fillText(`${shortName(s)} ${f.flight}`, Math.round(q.x + dx), Math.round(q.y + dy - 8));
    ctx.fillText(landed ? (Math.floor(now/400) % 2 ? "LANDED" : "") : `${alt} ${Math.round(p.gs || 0)}`, Math.round(q.x + dx), Math.round(q.y + dy));
    ctx.textAlign = "left";
  }

  // the field
  ctx.globalAlpha = 1; ctx.strokeStyle = "#fcfcfc"; ctx.fillStyle = "#fcfcfc";
  ctx.strokeRect(Math.round(c.x) - 3.5, Math.round(c.y) - 3.5, 7, 7);
  ctx.fillText(a.iata, Math.round(c.x + 7), Math.round(c.y + 12));
}
const SHORT_PHASE = { "HOLDING / VECTORS":"HOLDING", "FINAL APPROACH":"FINAL", "ACQUIRING":"ON RADAR…" };

/* =================== rendering =================== */
const BETS = [25, 50, 100, 250, 500, 1000, 2500];
const mins = (m)=> Number.isFinite(m) ? `${Math.max(1, Math.round(m))} MIN` : "? MIN";
const miles = (n)=> Math.round(n * 1.15078);
const me = ()=> mode === "solo" ? "K" : mySeat;
function shortName(s){ return isMine(s) ? "YOU" : (s === "E" ? "EARL" : "KESS"); }
function seatName(s){ return isMine(s) ? "YOU" : (s === "E" ? "EARL" : "KESSLER"); }
function possessive(s){ return isMine(s) ? "YOUR" : seatName(s) + "'S"; }
function winAmount(s){ return s === G.odds?.fav ? G.bet : Math.round(G.bet * (G.odds?.mult || 1)); }

function render(){
  const sel = $("airportSel");
  if (sel.value !== G.airport) sel.value = G.airport;
  const canSwitch = (G.phase === "picking" && !G.picks.E && !G.picks.K) || G.phase === "done" || G.phase === "over";
  sel.disabled = !canSwitch || (mode === "room" && !mySeat);
  $("aptLabel").textContent = G.board?.airport?.iata || G.airport;
  $("hudNameE").textContent = seatName("E");
  $("hudNameK").textContent = seatName("K");
  $("bankE").textContent = money(G.bank.E);
  $("bankK").textContent = money(G.bank.K);

  const raceView = ["racing","done","over"].includes(G.phase) && G.picks.E && G.picks.K && G.race && G.board?.airport;
  $("stage").classList.toggle("racing", !!raceView);
  if (raceView) startScope(); else stopScope();

  renderBanner(); renderMenu();
  for (const s of ["E","K"]) placePlane(s);
  if (G.phase === "racing") startPolling();
  if (G.phase === "line" && !G.odds) refreshLine();
  earlThink();
  celebrate();
}

function renderBanner(){
  const who = picker();
  switch (G.phase){
    case "loading": return setBanner("LOADING…");
    case "picking":
      if (!G.board?.flights?.length) return setBanner("");
      return setBanner(who && isMine(who) ? "PICK A PLANE" : who ? `${shortName(who)} IS PICKING` : "");
    case "line": return setBanner("PLACE YOUR BET");
    default: return setBanner("");
  }
}

let menuKey = "";
function renderMenu(){
  const el = $("menu");
  const who = picker();
  const key = JSON.stringify([G.phase, G.board?.updatedAt, G.picks.E?.hex, G.picks.K?.hex, G.odds, G.bet, G.result?.at, who, mySeat, G.bank]);
  if (key === menuKey) return;
  menuKey = key;

  if (G.phase === "loading"){ el.innerHTML = `<h2>CHECKING THE ARRIVALS BOARD…</h2>`; return; }

  if (G.phase === "picking"){
    const flights = (G.board?.flights || []).slice(0, 5);
    if (!flights.length){
      el.innerHTML = `<h2>NO PLANES COMING IN AT ${esc(G.airport)} RIGHT NOW.</h2><button class="nes" id="busyBtn">TRY A BUSY AIRPORT</button>`;
      $("busyBtn").onclick = ()=> newRound({ auto:true, airport: BUSY.find(x=> x !== G.airport) });
      return;
    }
    const myTurn = who && isMine(who);
    const other = who ? G.picks[opp(who)] : null;
    const head = myTurn
      ? (other ? `${possessive(opp(who))} PLANE IS ${esc(other.flight)}. PICK ONE TO BEAT IT.` : "WHICH PLANE LANDS FIRST?")
      : `${seatName(who)} ${seatName(who) === "YOU" ? "ARE" : "IS"} PICKING…`;
    el.innerHTML = `<h2>${head}</h2>` + flights.map(f=>{
      const owner = ["E","K"].find(s=> G.picks[s]?.hex === f.hex);
      const cls = owner ? (isMine(owner) ? "mine" : "theirs") : "";
      const city = (f.origin?.city || f.origin?.iata || "?").toUpperCase();
      return `<button class="opt ${cls}" data-hex="${esc(f.hex)}" ${!myTurn || owner ? "disabled" : ""}>
        <span class="cur">▶</span>
        <span>${esc(f.flight)} FROM ${esc(city)}<small>${owner ? possessive(owner) + " PLANE" : `${esc((f.airline || "").toUpperCase())} · ${miles(f.distNm)} MI OUT`}</small></span>
        <span class="min">${mins(f.etaMin)}</span>
      </button>`;
    }).join("");
    el.querySelectorAll(".opt").forEach(b=> b.onclick = ()=>{
      const f = G.board.flights.find(x=> x.hex === b.dataset.hex);
      const s = picker(); if (f && s && isMine(s)) choose(s, f);
    });
    return;
  }

  if (G.phase === "line"){
    if (!G.odds){ el.innerHTML = `<h2>RADIOING THE TOWER…</h2>`; return; }
    const m = me() || "K";
    const controls = mode === "solo" || mySeat === G.turn;
    const max = maxBetFor(G.odds);
    const steps = [...new Set([...BETS.filter(v=> v < max), max])].filter(v=> v > 0);
    const i = Math.max(0, steps.indexOf(G.bet));
    el.innerHTML = `
      <h2>${possessive(m)} PLANE: ${esc(G.picks[m].flight)}, ~${mins(G.odds.eta[m])}<br>${possessive(opp(m))} PLANE: ${esc(G.picks[opp(m)].flight)}, ~${mins(G.odds.eta[opp(m)])}</h2>
      <div class="say-line">${mySeat || mode === "solo"
        ? `IF ${seatName(m) === "YOU" ? "YOU WIN" : seatName(m) + " WINS"}: <em>+${money(winAmount(m))}</em><br>IF ${seatName(opp(m))} WINS: <em>-${money(winAmount(opp(m)))}</em>`
        : `${seatName("E")} WINS ${money(winAmount("E"))} · ${seatName("K")} WINS ${money(winAmount("K"))}`}</div>
      ${controls ? `<div class="row">
        <div class="stake"><button class="nes" id="betDn" ${i === 0 ? "disabled" : ""}>-</button><b>${money(G.bet)}</b><button class="nes" id="betUp" ${i >= steps.length-1 ? "disabled" : ""}>+</button></div>
        <button class="nes go" id="goBtn" ${G.bet > 0 && G.bet <= max ? "" : "disabled"}>GO!</button>
      </div>` : `<div class="row say-line">${seatName(G.turn)} IS SETTING THE BET…</div>`}`;
    if (controls){
      $("betDn").onclick = ()=> commit({ bet: steps[Math.max(0, i-1)] });
      $("betUp").onclick = ()=> commit({ bet: steps[Math.min(steps.length-1, i+1)] });
      $("goBtn").onclick = shake;
    }
    return;
  }

  if (G.phase === "racing"){
    el.innerHTML = `<h2>FIRST ONE ON THE GROUND AT ${esc(G.board.airport.iata)} WINS</h2>
      <div class="row say-line" style="margin-top:0"><span>${me() ? `WIN <em>+${money(winAmount(me()))}</em> · LOSE <em>-${money(winAmount(opp(me())))}</em>` : `${money(G.bet)} ON IT`}</span></div>`;
    return;
  }

  if (G.phase === "done" || G.phase === "over"){
    const r = G.result || {};
    const w = r.winner;
    let head = w ? `${esc(G.picks[w]?.flight || "")} LANDED FIRST!<br>${seatName(w)} ${seatName(w) === "YOU" ? "WIN" : "WINS"} ${money(r.payout)}` : "NO CONTEST. NOBODY WINS.";
    let btn = "NEXT ROUND";
    if (G.phase === "over"){
      const broke = G.bank.E <= 0 ? "E" : "K";
      head = mode === "solo" ? (broke === "E" ? "YOU CLEANED OUT EARL!" : "EARL CLEANED YOU OUT.") : `${seatName(broke)} IS BROKE. GAME OVER.`;
      btn = "NEW GAME";
    }
    const canNext = mode === "solo" || !!mySeat;
    el.innerHTML = `<h2>${head}</h2><div class="say-line">${esc((r.reason || "").toUpperCase())}</div>
      ${canNext ? `<div class="row"><span></span><button class="nes go" id="nextBtn">${btn}</button></div>` : ""}`;
    if (canNext) $("nextBtn").onclick = async ()=>{
      if (G.phase === "over") await commit({ bank:{ ...(mode === "solo" ? SOLO_START : ROOM_START) }, turn:"K" });
      newRound();
    };
  }
}

/* 1 Hz: move the planes and update the race readout between real fixes */
function raceTick(){
  for (const s of ["E","K"]) placePlane(s);
  if (!["racing","done","over"].includes(G.phase) || !G.board?.airport || !G.picks.E || !G.picks.K) return;
  const a = G.board.airport;
  const etas = {};
  for (const s of ["E","K"]){
    const p = live[s] || { ...G.picks[s], at: Date.now(), agl: G.picks[s].alt };
    const landed = G.result?.winner === s || p.landed;
    const pos = landed ? [a.lat, a.lon] : project(p);
    const dist = landed ? 0 : nm(pos[0], pos[1], a.lat, a.lon);
    const eta = landed ? 0 : estEta(dist, p.gs);
    etas[s] = eta;
    const ft = landed ? 0 : Math.max(0, Math.round(p.agl ?? p.alt ?? 0));
    $("ralt"+s).textContent = String(ft >= 1000 ? Math.round(ft/100)*100 : ft);
    const mi = dist * 1.15078;
    $("rdist"+s).textContent = mi < 10 ? mi.toFixed(1) : String(Math.round(mi));
    $("reta"+s).textContent = fmtClock(eta);
    const ph = landed ? "LANDED" : flightPhase(s);
    $("rph"+s).textContent = SHORT_PHASE[ph] || ph;
  }
  const lead = G.result ? G.result.winner : (live.E && live.K ? (etas.E <= etas.K ? "E" : "K") : null);
  for (const s of ["E","K"]){
    $("rp"+s).classList.toggle("leading", lead === s);
    $("rp"+s).querySelector(".rtag span").textContent = G.result ? "WINNER" : "LEADING";
  }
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
  hidePlanes();
  $("roomBar").classList.add("on");
  $("friendBtn").style.display = "none";

  let lastSayTs = 0, first = true;
  room.unsub = fb.onSnapshot(ref, (snap)=>{
    const d = snap.data(); if (!d) return;
    room.seats = d.seats || {};
    const prevStart = G.race?.startedAt;
    G = { ...freshState("room"), ...d };
    if (G.race?.startedAt !== prevStart){ live = { E:null, K:null }; missSince = { E:null, K:null }; missCount = { E:0, K:0 }; hidePlanes(); }
    if (first){ lastResultAt = G.result?.at || 0; }  // don't replay an old celebration on join
    if (d.say && d.say.ts > lastSayTs){ if (!first) say(d.say.seat, d.say.text); lastSayTs = d.say.ts; }
    const both = room.seats.E && room.seats.K;
    $("roomText").textContent = mySeat ? `ROOM ${id}: YOU ARE ${CAST[mySeat].name.toUpperCase()}. ${both ? "YOUR FRIEND IS HERE." : "WAITING FOR YOUR FRIEND…"}` : `ROOM ${id}: BOTH SEATS TAKEN, YOU'RE WATCHING.`;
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
  sel.innerHTML = AIRPORTS.map(([c,n])=> `<option value="${c}">${c}</option>`).join("");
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

  setInterval(spriteTick, 70);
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
    if (b && G.phase === "picking" && !G.picks.E && !G.picks.K){ await commit({ board:b }); render(); }
  }, 15_000);

  const params = new URL(location.href).searchParams;
  const rid = params.get("room");
  if (rid) joinRoom(rid.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,8), (params.get("seat")||"").toUpperCase());
  else bootSolo();
})();
