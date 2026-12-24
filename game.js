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
  ["PDX","Portland"],["STL","St. Louis"],["MCI","Kansas City"],["RDU","Raleigh-Durham"],["MSY","New Orleans"],
  ["SJC","San Jose"],["OAK","Oakland"],["SMF","Sacramento"],["SAT","San Antonio"],["IND","Indianapolis"],
  ["CMH","Columbus"],["CLE","Cleveland"],["PIT","Pittsburgh"],["CVG","Cincinnati"],["SNA","Orange County"],
  ["DAL","Dallas Love"],["HOU","Houston Hobby"],["JAX","Jacksonville"],["RSW","Fort Myers"],["BDL","Hartford"],
  ["HNL","Honolulu"],["YYZ","Toronto"],["YUL","Montreal"],["YVR","Vancouver"],
  ["LHR","London Heathrow"],["CDG","Paris CDG"],["AMS","Amsterdam"],["FRA","Frankfurt"],["MAD","Madrid"],["DUB","Dublin"],
];
const BUSY = ["JFK","ATL","ORD","DFW","LAX","DEN","CLT","LAS","EWR","MCO","SEA","SFO","MIA"];
// Airports that share a sky: only suggest one of each
const METRO = { JFK:"NYC", LGA:"NYC", EWR:"NYC", DCA:"WAS", IAD:"WAS", BWI:"WAS", ORD:"CHI", MDW:"CHI", MIA:"SFL", FLL:"SFL",
  SFO:"BAY", OAK:"BAY", SJC:"BAY", DFW:"DAL", DAL:"DAL", IAH:"HOU", HOU:"HOU", LAX:"LA", SNA:"LA" };
const SUGGEST = 4;
// The big hubs. Everything else is a smaller airport, and one suggestion is saved for the best of those.
const HUBS = new Set(["ATL","DFW","DEN","ORD","LAX","JFK","LGA","EWR","LAS","MCO","MIA","CLT","SEA","PHX","SFO","IAH","BOS","MSP","DTW","PHL","YYZ","LHR","CDG","AMS","FRA","MAD"]);

const SOLO_START = { E: 2500, K: 1000 };   // Earl has deep pockets
const ROOM_START = { E: 1000, K: 1000 };
const POLL_MS = 10_000;
const LINE_REFRESH_MS = 40_000;
const LOST_MS = 5 * 60_000;
const RACE_TIMEOUT_MIN = 75;
const HERE_MS = 75_000;                 // a room seat counts as at the table if its page checked in this recently
const BEAT_MS = 25_000;
const STALE_BOARD_MS = 10 * 60_000;     // a half-picked board this old has flights that already landed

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
  // built from the original cajun_/kessler_ sheets by tools/cast.py
  E: { name:"Earl", idle:"./earl_idle.png", talk:"./earl_talk.png" },
  K: { name:"Kessler", idle:"./kramer_idle.png", talk:"./kramer_talk.png" },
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
    bag: ["Is that... the Son of Sam's mail? Well, I'll be. You got yourself a bet.","A sack of the Son of Sam's mail. Now that's collateral."],
    pocket: ["That bag's mine now. And so are you, son. Fetch my luggage.","You're in my pocket now, Kessler. We'll talk about what you owe me in Houston."],
    don: ["Double or nothin'? What're you puttin' up, son, the Son of Sam's mail?","Ha! Now we're talkin'. Double it.","A man after my own heart. Double or nothin'."],
    broke: ["You cleaned me out. My wife's gonna kill me.","Well, son. You beat the Texan. Get outta here."],
    champ: ["Kessler's busted! Don't worry, I'll buy you a ginger ale."],
    idle: ["You ever been to Houston? Don't.","The trick is knowin' the winds, son.","These chairs are better than first class."],
  },
  K: {
    hello: ["Earl, the board is HOT tonight.","Oh, I'm feelin' it. I'm feelin' the jet stream.","Earl, I've got a system."],
    pickFav: ["I want the {f}. {c}! Big tailwinds out of {c}, Earl.","{f} from {c}. That's a pilot with somewhere to be.","Give me {c}. I've got a feeling about {c}."],
    pickDog: ["The {f} out of {c}! Nobody sees it coming!","{c}, baby. I'm going with my gut.","I'm takin' the {f}. Book it, Earl."],
    line: ["Let's make it interesting, Earl.","I'm good for it. Mostly."],
    lead: ["Yeah! Look at that descent! That's a man who wants to land!","Giddyup!","Oh, he's diving! He's DIVING, Earl!"],
    trail: ["Come on, come on, put the flaps down!","What is he DOING up there?","He's sightseeing! Who sightsees?!"],
    holding: ["He's CIRCLING? Who told him to circle?!","No no no, don't go around!"],
    final: ["Here he comes, here he comes!","Short final, Earl. SHORT FINAL."],
    win: ["Oh, mama! Pay up, Earl!","I'm on a roll! I'm untouchable!","That's the system, Earl. The SYSTEM."],
    lose: ["That's a crooked runway, Earl. Crooked!","I want a recount.","He landed on purpose. On PURPOSE."],
    bag: ["Earl, I've got collateral. The Son of Sam's mail. Newman's bringing it.","I'm putting up the mailbag, Earl. It's historic!"],
    pocket: ["Newman's gonna kill me.","The mailbag! Earl, that's a federal matter!"],
    don: ["Double or nothing, Earl. I've got Newman bringing collateral.","Double it. I can feel the jet stream turning.","Double or nothing! I'm good for it!"],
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
    phase: "airport",           // airport | loading | picking | line | racing | done | over
    board: null,                // { flights, updatedAt, airport }
    picks: { E:null, K:null },  // full flight objects
    bet: 100,
    don: null,                  // double or nothing: the locked stake for the next race
    bag: { E:1, K:1 },          // the mailbag: each player's one bailout at $0
    bagUp: null,                // seat whose mailbag is riding on this race
    odds: null,                 // { fav, mult, eta:{E,K} } (only feeds Earl's picks and chatter; every bet is even money)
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
function say(seat, text, ms, chat=false){
  if (!text) return;
  if (mode === "room" && !chat) return;   // two real players do their own talking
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
      $("dlgName").textContent = nameOf(talking.seat);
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
  if (!f || !G.board?.airport || !["racing","done","over"].includes(G.phase)){ el.style.display = "none"; return; }   // hidden while betting: no peeking
  if (!el.dataset.built){
    el.innerHTML = planeSVG(SEAT_COLOR[s]) + `<span class="tag" style="color:${SEAT_COLOR[s]};${s === "K" ? "top:auto;bottom:-12px" : ""}"></span>`;
    el.dataset.built = "1";
  }
  el.querySelector(".tag").textContent = `${shortName(s)} ${f.flight}`;
  el.style.display = "block";
  const p = live[s] || { ...f, at: Date.now(), agl: f.alt };
  const landed = G.result?.winner === s || p.landed;
  let x, y, pitch = 0;
  if (landed){ x = 200; y = 76; }
  else {
    const a = G.board.airport, pos = project(p);
    const dist = nm(pos[0], pos[1], a.lat, a.lon);
    // one shared scale across the picture window: the farther plane starts at x=40, the runway threshold is x=140,
    // so whoever is closer to the airport is visibly ahead
    const far = Math.max(...["E","K"].map(k=> G.race?.startDist?.[k] || G.picks[k]?.distNm || 1), 1);
    x = 112 - clamp(dist/far, 0, 1) * (112 - 26);
    y = 70 - Math.pow(clamp((p.agl ?? p.alt ?? 0)/40000, 0, 1), 0.6) * 56;
    pitch = (p.baroRate || 0) < -300 ? 8 : 0;
  }
  el.style.left = (x/256*100) + "%";
  el.style.top = (y/128*100) + "%";
  el.querySelector("svg").style.transform = `rotate(${pitch}deg)`;
}

/* =================== arrivals board =================== */
async function loadBoard(iata, { auto=false } = {}){
  const tryList = auto ? [iata, ...BUSY.filter(x=>x!==iata)] : [iata];
  let best = null;   // auto mode wants 3+ flights, but settles for the best 2-flight board it saw
  for (let i = 0; i < tryList.length && i < 6; i++){
    const code = tryList[i];
    setStatus(i === 0 ? `CHECKING THE ARRIVALS BOARD AT ${code}…` : `SLOW NIGHT AT ${tryList[i-1]}. TRYING ${code}…`);
    try{
      // the free feed sometimes hiccups for a second; retry before giving up on the airport
      let b;
      for (let t = 0; t < 3; t++){
        try{ b = await getJSON(`${API}/board?airport=${code}`, 30000); break; }
        catch(e){ if (t === 2) throw e; await new Promise(r=> setTimeout(r, 2000 * (t + 1))); }
      }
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
    await commit({ phase:"airport" });
    toast(`Not enough verified arrivals at ${code} right now. Pick another airport.`, 4500);
    return;
  }
  await commit({ phase:"picking", airport: board.airport.iata, board });
}

/* =================== airport picker =================== */
// Suggests the lounges with the most neck-and-neck arrivals right now (worker /hot)
let hot = { list:null, at:0, busy:false, all:false };
async function loadHot(){
  if (hot.busy || (hot.list && Date.now() - hot.at < 120000)) return;
  const saved = store.get("dl.hot");   // reuse a recent scan: the free feed doesn't like being asked twice
  if (!hot.list && saved?.list?.length && Date.now() - saved.at < 3 * 60000){ hot.list = saved.list; hot.at = saved.at; render(); return; }
  hot.busy = true;
  const res = await getJSON(`${API}/hot`, 15000).catch(()=> null);
  const rows = (res?.airports || []).filter(r=> !r.down);
  if (rows.length){
    rows.forEach(r=> r.jitter = Math.random());
    rows.sort((a,b)=> (b.races > 0) - (a.races > 0) || b.score - a.score || a.jitter - b.jitter);
    const seen = new Set(), pick = [];
    for (const r of rows){
      if (r.n < 2 || pick.length >= SUGGEST) continue;
      const m = METRO[r.iata] || r.iata; if (seen.has(m)) continue;
      seen.add(m); pick.push(r);
    }
    // save the last spot for the best smaller airport with a real race on (or two planes close together)
    if (!pick.some(r=> !HUBS.has(r.iata))){
      const small = rows.find(r=> !HUBS.has(r.iata) && r.n >= 2 && (r.races > 0 || r.close > 0) && !pick.slice(0, SUGGEST - 1).some(p=> (METRO[p.iata] || p.iata) === (METRO[r.iata] || r.iata)));
      if (small){
        if (pick.length >= SUGGEST){ const out = pick.pop(); seen.delete(METRO[out.iata] || out.iata); }
        seen.add(METRO[small.iata] || small.iata); pick.push(small);
      }
    }
    // a scan the feed partly refused can come back thin: top up with big hubs, which always have traffic
    for (const c of BUSY){
      if (pick.length >= SUGGEST) break;
      const m = METRO[c] || c; if (seen.has(m)) continue;
      seen.add(m); pick.push({ iata:c, city:(AIRPORTS.find(a=> a[0] === c) || [c, c])[1], n:null, score:0 });
    }
    hot.list = pick;
    if (rows.length >= 15) store.set("dl.hot", { list: pick, at: Date.now() });   // the worker refreshes every 3 min
  } else hot.list = [];
  hot.at = Date.now(); hot.busy = false;
  render();
}
const canPickAirport = ()=> mode === "solo" || (!!mySeat && mySeat === G.turn);
function chooseAirport(code){
  if (!canPickAirport()) return;
  store.set("dl.airport", code);
  hot.all = false;
  newRound({ airport: code });
}
function backToAirports(){
  stopPolling();
  commit({ phase:"airport", picks:{ E:null, K:null }, odds:null, race:null, result:null });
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
  say(seat, line(seat, Math.random() < 0.5 ? "pickFav" : "pickDog", { f: flight.flight, c: flight.origin?.city }));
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
  if (mode === "room" && (mySeat !== G.turn || waitingFor())) return;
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
  const maxBet = blindMax();
  await commit({ picks, odds, bet: G.don ? G.don : clamp(G.bet || 100, Math.min(25, maxBet), maxBet) });
}

/* Even money, so you can bet up to what the poorer of the two has */
function blindMax(){ return Math.max(0, Math.min(G.bank.E, G.bank.K)); }

/* =================== race =================== */
async function shake(){
  if (G.phase !== "line" || !G.odds) return;
  const startDist = { E: G.picks.E.distNm, K: G.picks.K.distNm };
  say("E", line("E","line")); setTimeout(()=> say("K", line("K","line")), 900);
  await commit({ phase:"racing", race:{ startedAt: Date.now(), startDist }, result:null, round:(G.round || 0) + 1 });
}

let polling = false;
async function pollOnce(){
  if (polling) return;          // a slow update is still out: don't stack another on the free feed
  if (G.phase !== "racing"){ stopPolling(); return; }
  polling = true;
  try{ await pollRace(); }catch(e){ console.warn("[DL] poll", e.message); }
  finally{ polling = false; }
}
function startPolling(){
  if (pollTimer) return;
  pollOnce();
  pollTimer = setInterval(pollOnce, POLL_MS);
}
// phones pause the page when the screen locks or you switch apps: catch up the moment you're back
document.addEventListener("visibilitychange", ()=>{ if (!document.hidden && pollTimer) pollOnce(); });
function stopPolling(){ if (pollTimer){ clearInterval(pollTimer); pollTimer = null; } }

// Last moment anybody was actually watching this race (this page, a saved solo race, or either seat in a room)
let lastWatched = 0, resumeCheck = false, resumeMiss = 0;
function watchedAt(){
  return Math.max(lastWatched, G.race?.startedAt || 0, G.race?.watchedAt || 0, ...(mode === "room" ? [seenLocal.E, seenLocal.K] : []));
}
async function pollRace(){
  if (!resumeCheck && Date.now() - watchedAt() > HERE_MS){ resumeCheck = true; resumeMiss = 0; }
  const t = await trackNow(true);
  const now = Date.now();
  if (G.phase !== "racing") return;
  if (resumeCheck){
    // Nobody was looking for a while. Still both in the air? The race is still live, carry on.
    // Either one down or gone? It landed while nobody watched, so we can't say who won.
    if (t.E.feedDown || t.K.feedDown) return;
    if (t.E.landed || t.K.landed || (!t.E.found || !t.K.found) && ++resumeMiss >= 3) return settle(null, "nobody was watching when it landed. Bets off.");
    if (!t.E.found || !t.K.found) return;   // the feed blinks sometimes: look again before calling it
    resumeCheck = false; resumeMiss = 0;
  }
  lastWatched = now;
  if (mode === "solo"){ G.race = { ...G.race, watchedAt: now }; saveSolo(); }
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
      // straight even money, like the episode. Lose with the mailbag up and Earl takes the bag, not money.
      payout = D.bagUp === loser ? 0 : Math.min(D.bet, bank[loser]);
      bank[winner] += payout; bank[loser] -= payout;
    }
    // no winner = no money moves, and a double or nothing (or the mailbag) rides on the next race
    const over = !!winner && (bank.E <= 0 || bank.K <= 0);
    const bagLost = !!winner && D.bagUp === opp(winner);
    const patch = { bank, don: winner ? null : (D.don || null), bagUp: winner ? null : (D.bagUp || null), phase: over ? "over" : "done", result:{ winner, payout, reason, bagLost, at: Date.now() }, turn: opp(D.turn) };
    if (D.bagUp && winner) patch.bag = { ...(D.bag || { E:1, K:1 }), [D.bagUp]: 0 };   // one bailout per game, win or lose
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
  if (G.phase === "over" && r.bagLost){
    setTimeout(()=>{
      moment("THE MAILBAG IS GONE", `${CAST[w].name} owns you now.`, 3600);
      say(w, line(w, "pocket")); setTimeout(()=> say(l, line(l, "pocket")), 1500);
    }, 2800);
  } else if (G.phase === "over"){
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

/* =================== race view: live satellite map =================== */
// Real imagery, real headings. The camera keeps pushing in on the leader until you can watch it hit the runway.
let traffic = { list:[], at:0 };
const SC = { map:null, raf:0, last:0, camAt:0, flying:false, raceAt:0, planes:{}, trails:{}, trailKeys:{}, others:{}, otherAt:0 };
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
const PLANE_PATH = "M16 1.5c1.3 0 2.1 1.5 2.1 3.2v7.6l11.4 6.4v3.2L18.1 18.6v6.6l3.2 2.6v2.3L16 28.7l-5.3 1.4v-2.3l3.2-2.6v-6.6L2.5 21.9v-3.2l11.4-6.4V4.7c0-1.7.8-3.2 2.1-3.2z";
const planeSVG2 = (color, stroke)=> `<svg viewBox="0 0 32 32"><path d="${PLANE_PATH}" fill="${color}" stroke="${stroke}" stroke-width="1.2" stroke-linejoin="round"/></svg>`;

function initScope(){
  if (SC.map) return;
  SC.map = L.map("scopeMap", { zoomControl:false, attributionControl:false, dragging:false, scrollWheelZoom:false,
    doubleClickZoom:false, boxZoom:false, keyboard:false, touchZoom:false, zoomSnap:0, fadeAnimation:true });
  L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom:18, maxNativeZoom:17 }).addTo(SC.map);
  L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom:18, maxNativeZoom:13, opacity:.85 }).addTo(SC.map);
  SC.map.on("movestart", ()=> SC.flying = true).on("moveend", ()=> SC.flying = false);
  new ResizeObserver(()=> SC.map.invalidateSize()).observe($("scope"));
}
function planeMarker(s){
  const icon = L.divIcon({ className:"pmark", iconSize:[0,0],
    html:`<div class="pl">${planeSVG2(SEAT_COLOR[s], "#000")}</div><div class="ptag ${s}"></div>` });
  return L.marker([0,0], { icon, interactive:false, zIndexOffset:1000 }).addTo(SC.map);
}
function resetScope(){
  for (const m of Object.values(SC.planes)) m.remove();
  for (const t of Object.values(SC.trails)) t.remove();
  for (const m of Object.values(SC.others)) m.remove();
  SC.planes = {}; SC.trails = {}; SC.trailKeys = {}; SC.others = {}; SC.otherAt = 0;
  for (const s of ["E","K"]){
    SC.planes[s] = planeMarker(s);
    SC.trails[s] = L.polyline([], { color:SEAT_COLOR[s], weight:3, opacity:.85, dashArray:"2 7", lineCap:"round" }).addTo(SC.map);
  }
  const a = G.board.airport;
  if (SC.apt) SC.apt.remove();
  SC.apt = L.marker([a.lat, a.lon], { interactive:false, icon:L.divIcon({ className:"aptmark", iconSize:[0,0], html:`<span>${esc(a.iata)}</span>` }) }).addTo(SC.map);
}
function startScope(){
  initScope();
  if (!SC.map._loaded) SC.map.setView([G.board.airport.lat, G.board.airport.lon], 9, { animate:false });
  if (SC.raceAt !== G.race?.startedAt){ SC.raceAt = G.race?.startedAt; resetScope(); moveCamera(true); }
  if (!SC.raf){ SC.raf = requestAnimationFrame(scopeLoop); setTimeout(()=>{ SC.map.invalidateSize(); moveCamera(true); }, 0); }
  const a = G.board.airport;
  $("rApt").textContent = `${a.iata} ARRIVALS`;
  $("rNum").textContent = String(G.round || 1).padStart(2, "0");
  for (const s of ["E","K"]){ $("rn"+s).textContent = mode === "solo" ? seatName(s) : nameOf(s); $("rfl"+s).textContent = G.picks[s].flight; }
}
function stopScope(){
  if (SC.raf){ cancelAnimationFrame(SC.raf); SC.raf = 0; }
}
/* where each racer is right now (dead-reckoned between 10s fixes) */
function racerPos(s){
  const a = G.board.airport, f = G.picks[s]; if (!f) return null;
  const p = live[s] || { ...f, at: SC.raceAt || Date.now(), agl: f.alt };
  const landed = G.result?.winner === s || !!p.landed;
  const pos = landed ? (live[s] ? [p.lat, p.lon] : [a.lat, a.lon]) : project(p);
  return { p, pos, landed, dist: nm(pos[0], pos[1], a.lat, a.lon) };
}
function moveCamera(snap){
  const m = SC.map, a = G.board?.airport; if (!m || !a || !m.getSize().x) return;
  const R = { E:racerPos("E"), K:racerPos("K") };
  let center, zoom;
  if (G.result && R[G.result.winner]){
    center = R[G.result.winner].pos; zoom = 15.5;            // parked on the runway
  } else {
    const act = ["E","K"].filter(s=> R[s] && !R[s].landed).sort((x,y)=> R[x].dist - R[y].dist);
    const pts = [[a.lat, a.lon]];
    // once the leader is inside 12 miles, the camera rides with it down final
    if (act[0] && R[act[0]].dist < 12) pts.push(R[act[0]].pos); else act.forEach(s=> pts.push(R[s].pos));
    const b = L.latLngBounds(pts).pad(.18);
    zoom = Math.min(15.5, Math.floor(m.getBoundsZoom(b, false, L.point(50, 70)) * 4) / 4);
    center = b.getCenter();
  }
  if (snap){ m.setView(center, zoom, { animate:false }); return; }
  if (SC.flying) return;
  if (Math.abs(zoom - m.getZoom()) >= .25) m.flyTo(center, zoom, { duration:1.6, easeLinearity:.5 });
  else if (m.latLngToContainerPoint(center).distanceTo(m.getSize().divideBy(2)) > 20) m.panTo(center, { animate:true, duration:1.2 });
}
function fitScope(){ moveCamera(false); }
function scopeLoop(t){
  SC.raf = requestAnimationFrame(scopeLoop);
  if (t - SC.last < 33) return;
  SC.last = t;
  const end = G.result?.at || Date.now(), ms = Math.max(0, end - (G.race?.startedAt || end));
  $("rClock").textContent = `${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,"0")}.${String(Math.floor(ms/10)%100).padStart(2,"0")}`;
  drawScope();
  if (t - SC.camAt > 2000){ SC.camAt = t; moveCamera(false); }
}
function drawScope(){
  const m = SC.map, a = G.board?.airport; if (!m || !a || !SC.planes.E) return;
  const now = Date.now(), size = m.getSize();
  for (const s of ["E","K"]){
    const R = racerPos(s), mk = SC.planes[s]; if (!R) continue;
    mk.setLatLng(R.pos);
    const el = mk.getElement(); if (!el) continue;
    const agl = R.landed ? 0 : Math.max(0, R.p.agl ?? R.p.alt ?? 0);
    // the shadow drops away from the plane with altitude and tucks under it on the ground
    const sh = R.landed ? 1 : clamp(agl / 1200, 1.5, 14);
    const pl = el.querySelector(".pl");
    pl.style.transform = `translate(-50%,-50%) rotate(${Math.round(R.p.track || 0)}deg)`;
    pl.style.filter = `drop-shadow(${sh}px ${sh}px ${1 + sh/4}px rgba(0,0,0,.55))`;
    const tag = el.querySelector(".ptag");
    const won = G.result?.winner === s;
    const line2 = R.landed ? (won ? "WINNER! ON THE GROUND" : "ON THE GROUND")
      : `${(Math.round(agl/100)*100).toLocaleString()} FT · ${Math.round(R.p.gs || 0)} KT`;
    const html = `${shortName(s)} ${esc(G.picks[s].flight)}<br><b>${line2}</b>`;
    if (tag.innerHTML !== html) tag.innerHTML = html;
    tag.classList.toggle("blink", R.landed && won);
    // the trail is real fixes only
    if (live[s] && SC.trailKeys[s] !== live[s].at && !R.landed){ SC.trailKeys[s] = live[s].at; SC.trails[s].addLatLng([live[s].lat, live[s].lon]); }
    // when the camera is riding the leader, point at the plane that's off screen
    const q = m.latLngToContainerPoint(R.pos), edge = $("edge"+s);
    const off = q.x < 0 || q.y < 0 || q.x > size.x || q.y > size.y;
    edge.hidden = !off || R.landed;
    if (off && !R.landed){
      const ang = Math.atan2(q.y - size.y/2, q.x - size.x/2);
      edge.style.left = clamp(q.x, 60, size.x - 60) + "px";
      edge.style.top = clamp(q.y, 18, size.y - 18) + "px";
      edge.innerHTML = `<i style="transform:rotate(${ang}rad)">➤</i>${shortName(s)} ${miles(R.dist)} MI`;
    }
  }
  // everything else in the sky, refreshed once a second
  if (now - SC.otherAt > 1000){
    SC.otherAt = now;
    const seen = new Set();
    for (const tr of traffic.list){
      seen.add(tr.hex);
      const pos = project({ ...tr, at: traffic.at });
      let mk = SC.others[tr.hex];
      if (!mk) mk = SC.others[tr.hex] = L.marker(pos, { interactive:false,
        icon:L.divIcon({ className:"omark", iconSize:[0,0], html:`<div class="pl">${planeSVG2("#fcfcfc", "#000")}</div>` }) }).addTo(m);
      mk.setLatLng(pos);
      const pl = mk.getElement()?.querySelector(".pl");
      if (pl) pl.style.transform = `translate(-50%,-50%) rotate(${Math.round(tr.track || 0)}deg)`;
    }
    for (const h of Object.keys(SC.others)) if (!seen.has(h)){ SC.others[h].remove(); delete SC.others[h]; }
  }
}
const SHORT_PHASE = { "HOLDING / VECTORS":"HOLDING", "FINAL APPROACH":"FINAL", "ACQUIRING":"FINDING IT…" };

/* =================== rendering =================== */
const BETS = [25, 50, 100, 250, 500, 1000, 2500];
const mins = (m)=> Number.isFinite(m) ? `${Math.max(1, Math.round(m))} MIN` : "? MIN";
const miles = (n)=> Math.round(n * 1.15078);
const me = ()=> mode === "solo" ? "K" : mySeat;
// In a room each player can put their real name on their seat
const DEFAULT_NAME = { E:"EARL", K:"KESSLER" };
function nameOf(s){ return (mode === "room" && G.names?.[s]) || DEFAULT_NAME[s]; }
function cleanName(v){ return String(v || "").toUpperCase().replace(/[^A-Z0-9 .'-]/g, "").trim().slice(0, 10); }
function shortName(s){ return mode === "room" ? nameOf(s) : (isMine(s) ? "YOU" : "EARL"); }
function seatName(s){ return isMine(s) ? "YOU" : nameOf(s); }
function possessive(s){ return isMine(s) ? "YOUR" : seatName(s) + "'S"; }

function render(){
  const canSwitch = (G.phase === "picking" && !G.picks.E && !G.picks.K) || G.phase === "done" || G.phase === "over";
  const ab = $("airportBtn");
  ab.textContent = G.phase === "airport" ? "AIRPORT?" : (G.board?.airport?.iata || G.airport);
  ab.disabled = !canSwitch || !canPickAirport();
  if (G.phase === "airport") loadHot();
  $("aptLabel").textContent = G.phase === "airport" ? "" : G.phase === "loading" ? G.airport : (G.board?.airport?.iata || G.airport);
  $("hudNameE").textContent = mode === "room" ? nameOf("E") : seatName("E");
  $("hudNameK").textContent = mode === "room" ? nameOf("K") : seatName("K");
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
    case "airport": if (waitingFor()) return setBanner("WAITING");
      return setBanner(canPickAirport() ? "PICK AN AIRPORT" : `${shortName(G.turn)} IS PICKING`);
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
  const away = waitingFor();
  const key = JSON.stringify([G.phase, G.board?.updatedAt, G.picks.E?.hex, G.picks.K?.hex, G.odds, G.bet, G.result?.at, who, mySeat, G.bank, hot.at, hot.all, G.turn, away, G.names]);
  if (key === menuKey) return;
  menuKey = key;

  if (away){
    // flights are live: a round only starts with both people at the table
    const never = !room?.seats?.[away];
    el.innerHTML = `<h2>WAITING FOR ${esc(never ? "YOUR FRIEND" : nameOf(away))}…</h2>
      <div class="say-line">${never ? "SEND THE LINK." : "THEY STEPPED AWAY."} THE FLIGHTS ARE LIVE, SO THE ROUND STARTS WHEN YOU'RE BOTH HERE.</div>
      <div class="row"><button class="nes go" id="inviteBtn">COPY THE LINK</button></div>`;
    $("inviteBtn").onclick = copyInvite;
    return;
  }

  if (G.phase === "airport"){
    if (!canPickAirport()){ el.innerHTML = `<h2>${esc(nameOf(G.turn))} IS PICKING THE AIRPORT…</h2>`; return; }
    const grid = `<div class="aptgrid">${AIRPORTS.map(([c,n])=> `<button class="nes" data-apt="${c}" title="${esc(n)}">${c}</button>`).join("")}</div>`;
    if (!hot.list && !hot.all){
      el.innerHTML = `<h2>PICK AN AIRPORT</h2><div class="say-line">SCANNING THE SKIES FOR CLOSE RACES…</div>
        <button class="opt" id="aptMore"><span class="cur">▶</span><span>OTHER AIRPORTS</span><span></span></button>`;
      $("aptMore").onclick = ()=>{ hot.all = true; renderMenu(); };
      return;
    }
    if (!hot.list?.length || hot.all){
      el.innerHTML = `<h2>PICK AN AIRPORT</h2>${grid}` + (hot.list?.length ? `<div class="row"><span></span><button class="nes" id="aptBack">BEST RACES</button></div>` : "");
    } else {
      const heat = (r)=> r.races >= 3 ? ["HOT","hot"] : r.races >= 1 ? ["WARM","warm"] : ["SLOW","slow"];
      const sub = (r)=> r.n == null ? "BIG HUB, ALWAYS BUSY"
        : r.races ? `${r.races} NECK-AND-NECK RACE${r.races > 1 ? "S" : ""} · ${r.n} PLANES DUE` : `${r.n} PLANES DUE, NO CLOSE RACES YET`;
      el.innerHTML = `<h2>WHERE ARE THE BEST RACES RIGHT NOW?</h2>` + hot.list.map(r=>{
        const [h, cls] = heat(r);
        return `<button class="opt" data-apt="${r.iata}">
          <span class="cur">▶</span>
          <span>${esc(r.city.toUpperCase())}<small>${r.iata} · ${sub(r)}</small></span>
          <span class="heat ${cls}">${r.n == null ? "" : h}</span>
        </button>`;
      }).join("") + `<button class="opt" id="aptMore"><span class="cur">▶</span><span>OTHER AIRPORTS</span><span></span></button>`;
    }
    el.querySelectorAll("[data-apt]").forEach(b=> b.onclick = ()=> chooseAirport(b.dataset.apt));
    if ($("aptMore")) $("aptMore").onclick = ()=>{ hot.all = true; renderMenu(); };
    if ($("aptBack")) $("aptBack").onclick = ()=>{ hot.all = false; renderMenu(); };
    return;
  }

  if (G.phase === "loading"){ el.innerHTML = `<h2>CHECKING THE ARRIVALS BOARD…</h2>`; return; }

  if (G.phase === "picking"){
    // the board comes soonest-first; list it by flight number so the order doesn't give the race away
    const flights = (G.board?.flights || []).slice(0, 5).sort((a,b)=> a.flight.localeCompare(b.flight));
    if (!flights.length){
      el.innerHTML = `<h2>NO PLANES COMING IN AT ${esc(G.airport)} RIGHT NOW.</h2><button class="nes" id="busyBtn">PICK ANOTHER AIRPORT</button>`;
      $("busyBtn").onclick = backToAirports;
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
        <span>${esc(f.flight)} FROM ${esc(city)}<small>${owner ? possessive(owner) + " PLANE" : esc((f.airline || "").toUpperCase())}</small></span>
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
    const max = blindMax();
    const steps = [...new Set([...BETS.filter(v=> v < max), max])].filter(v=> v > 0);
    const i = Math.max(0, steps.indexOf(G.bet));
    el.innerHTML = `
      <h2>${possessive(m)} PLANE: ${esc(G.picks[m].flight)}<br>${possessive(opp(m))} PLANE: ${esc(G.picks[opp(m)].flight)}</h2>
      <div class="say-line">${G.don ? `<em>DOUBLE OR NOTHING.</em> ${money(G.bet)} ON THE LINE.${G.bagUp ? " THE MAILBAG IS THE COLLATERAL." : ""}` : "STRAIGHT BET, EVEN MONEY. FIRST ONE DOWN TAKES IT."}</div>
      ${controls ? `<div class="row">
        ${G.don ? `<div class="stake"><b>${money(G.bet)}</b></div>` : `<div class="stake"><button class="nes" id="betDn" ${i === 0 ? "disabled" : ""}>-</button><b>${money(G.bet)}</b><button class="nes" id="betUp" ${i >= steps.length-1 ? "disabled" : ""}>+</button></div>`}
        <button class="nes go" id="goBtn" ${G.bet > 0 && (G.don || G.bet <= max) ? "" : "disabled"}>GO!</button>
      </div>` : `<div class="row say-line">${seatName(G.turn)} IS SETTING THE BET…</div>`}`;
    if (controls && !G.don){
      $("betDn").onclick = ()=> commit({ bet: steps[Math.max(0, i-1)] });
      $("betUp").onclick = ()=> commit({ bet: steps[Math.min(steps.length-1, i+1)] });
    }
    if (controls) $("goBtn").onclick = shake;
    return;
  }

  if (G.phase === "racing"){
    el.innerHTML = `<h2>FIRST ONE ON THE GROUND AT ${esc(G.board.airport.iata)} WINS</h2>
      <div class="row say-line" style="margin-top:0"><span>${money(G.bet)} ON IT${G.bagUp ? " · THE MAILBAG IS ON THE TABLE" : G.don ? " · DOUBLE OR NOTHING" : ""}</span></div>`;
    return;
  }

  if (G.phase === "done" || G.phase === "over"){
    const r = G.result || {};
    const w = r.winner;
    let head = w ? `${esc(G.picks[w]?.flight || "")} LANDED FIRST!<br>${seatName(w)} ${seatName(w) === "YOU" ? "WIN" : "WINS"} ${money(r.payout)}` : "NO CONTEST. NOBODY WINS.";
    let btn = "NEXT ROUND";
    if (G.phase === "over"){
      const broke = G.bank.E <= 0 ? "E" : "K";
      const you = seatName(broke) === "YOU";
      head = r.bagLost ? `${seatName(opp(broke))} TOOK THE MAILBAG.<br>${you ? "YOU'RE" : seatName(broke) + " IS"} IN ${possessive(opp(broke))} POCKET NOW.`
        : mode === "solo" ? (broke === "E" ? "YOU CLEANED OUT EARL!" : "EARL CLEANED YOU OUT.") : `${seatName(broke)} IS BROKE.`;
      btn = "NEW GAME";
    }
    const canNext = mode === "solo" || !!mySeat;
    // lost the last one? Kramer's move: double or nothing on the next race
    const lostSeat = w ? opp(w) : null;
    // broke? One last shot: put up the mailbag (once per game). The winner has to be able to cover it.
    const bagShot = G.phase === "over" && lostSeat && G.bank[lostSeat] <= 0 && (G.bag?.[lostSeat] ?? 1) > 0;
    const donAmt = lostSeat && isMine(lostSeat) && G.bank[w] > 0 && (G.phase === "done" || bagShot)
      ? Math.min((G.bet || 0) * 2, G.phase === "over" ? G.bank[w] : blindMax()) : 0;
    const rides = !w && G.don ? (G.bagUp ? " THE MAILBAG RIDES ON THE NEXT RACE." : ` ${money(G.don)} DOUBLE OR NOTHING RIDES ON THE NEXT RACE.`) : "";
    el.innerHTML = `<h2>${head}</h2><div class="say-line">${esc((r.reason || "").toUpperCase())}${rides}</div>
      ${canNext ? `<div class="row"><button class="nes" id="newAptBtn" ${canPickAirport() ? "" : "hidden"}>NEW AIRPORT</button>
        ${donAmt > 0 ? `<button class="nes" id="donBtn">${bagShot ? "PUT UP THE MAILBAG: " : ""}DOUBLE OR NOTHING ${money(donAmt)}</button>` : ""}
        <button class="nes go" id="nextBtn">${btn}</button></div>` : ""}`;
    if (canNext && $("newAptBtn")) $("newAptBtn").onclick = async ()=>{
      if (G.phase === "over") await commit({ bank:{ ...(mode === "solo" ? SOLO_START : ROOM_START) }, turn:"K", bag:{ E:1, K:1 } });
      if (w) await commit({ don:null });
      backToAirports();
    };
    if (canNext) $("nextBtn").onclick = async ()=>{
      if (G.phase === "over") await commit({ bank:{ ...(mode === "solo" ? SOLO_START : ROOM_START) }, turn:"K", bag:{ E:1, K:1 } });
      if (w) await commit({ don:null });
      newRound();
    };
    if ($("donBtn")) $("donBtn").onclick = async ()=>{
      await commit({ don: donAmt, bagUp: bagShot ? lostSeat : null });
      const kind = bagShot ? "bag" : "don";
      say(lostSeat, line(lostSeat, kind));   // solo only: rooms have no scripted lines
      setTimeout(()=> say("E", line("E", kind)), 1600);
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
    const ph = landed ? "LANDED" : flightPhase(s);
    $("rph"+s).textContent = SHORT_PHASE[ph] || ph;
  }
  // no ETAs and no LEADING tag mid-race: you eyeball the map and sweat it out. Only the winner gets a tag.
  const lead = G.result ? G.result.winner : null;
  for (const s of ["E","K"]){
    $("rp"+s).classList.toggle("leading", lead === s);
    $("rp"+s).querySelector(".rtag span").textContent = G.result ? "WINNER" : "LEADING";
  }
}

/* =================== rooms (Firestore, loaded only when used) =================== */
// Presence: each seat's page checks in every 25s while it's on screen. We time check-ins by OUR clock
// (when the new value arrived), so a friend's phone clock being off doesn't matter.
let seenLocal = { E:0, K:0 }, lastSeenRaw = { E:null, K:null }, wasHere = null;
function trackSeen(d, first){
  for (const s of ["E","K"]){
    const v = d.seen?.[s] || 0;
    if (v === lastSeenRaw[s]) continue;
    seenLocal[s] = !v ? 0 : first ? v : Date.now();
    lastSeenRaw[s] = v;
  }
}
const atTable = (s)=> mode !== "room" || (s === mySeat && !document.hidden) || Date.now() - seenLocal[s] < HERE_MS;
// the seat we're waiting on before a round can start (null if we're good to go)
function waitingFor(){
  if (mode !== "room" || !mySeat || !["airport","loading","picking","line"].includes(G.phase)) return null;
  return atTable(opp(mySeat)) ? null : opp(mySeat);
}
function beat(){
  if (mode !== "room" || !room || !mySeat || document.hidden) return;
  room.fb.updateDoc(room.ref, { [`seen.${mySeat}`]: Date.now() }).catch(()=>{});
}
// Somebody (re)joined the table. A half-picked board from before has flights that landed: deal fresh live ones.
function freshenTable(){
  if (!room || !mySeat || waitingFor()) return;
  const old = Date.now() - (G.board?.updatedAt || 0) > STALE_BOARD_MS;
  if ((G.phase === "picking" && old) || (G.phase === "loading" && old)){
    commit({ phase:"airport", picks:{ E:null, K:null }, odds:null, race:null, result:null });
    toast("Those flights are gone. Pick a fresh airport.", 4000);
  }
}
const baseTitle = document.title;
function presenceTick(){
  if (mode !== "room" || !room) return;
  const here = mySeat ? atTable(opp(mySeat)) : true;
  if (wasHere !== null && here !== wasHere){
    if (here){
      toast(`${nameOf(opp(mySeat))} sat down.`);
      if (document.hidden) document.title = `★ ${nameOf(opp(mySeat))} IS HERE`;
      freshenTable();
    }
    render();
  }
  wasHere = here;
  const both = room.seats.E && room.seats.K;
  $("roomText").textContent = !mySeat ? `ROOM ${room.id}: BOTH SEATS TAKEN, YOU'RE WATCHING.`
    : here ? `ROOM ${room.id}. ${nameOf(opp(mySeat))} IS HERE.` : `ROOM ${room.id}. ${both ? `${nameOf(opp(mySeat))} STEPPED AWAY.` : "WAITING FOR YOUR FRIEND…"}`;
}
document.addEventListener("visibilitychange", ()=>{ if (!document.hidden){ document.title = baseTitle; beat(); presenceTick(); } });
addEventListener("pagehide", ()=>{ if (room && mySeat) room.fb.updateDoc(room.ref, { [`seen.${mySeat}`]: 0 }).catch(()=>{}); });
setInterval(beat, BEAT_MS);
setInterval(presenceTick, 5000);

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
    trackSeen(d, first);
    const prevStart = G.race?.startedAt;
    G = { ...freshState("room"), ...d };
    if (G.race?.startedAt !== prevStart){ live = { E:null, K:null }; missSince = { E:null, K:null }; missCount = { E:0, K:0 }; hidePlanes(); }
    if (first){ lastResultAt = G.result?.at || 0; }  // don't replay an old celebration on join
    if (d.say && d.say.ts > lastSayTs){
      if (!first && d.say.chat){ say(d.say.seat, d.say.text, null, true); logChat(d.say.seat, d.say.text); }
      lastSayTs = d.say.ts;
    }
    $("roomChat").hidden = !mySeat;
    const ni = $("myName");
    if (mySeat && document.activeElement !== ni) ni.value = nameOf(mySeat);
    render();
    // first visitor with an empty room deals the first board
    if (first && mySeat === G.turn && G.phase === "loading" && !G.board) commit({ phase:"airport" });
    if (first && creating){ say("E", "A friend, huh? Fine. Sit down, both of you."); }
    presenceTick();
    if (first){ beat(); freshenTable(); }
    first = false;
  }, (err)=>{ console.error("[DL] snapshot", err); toast("Lost the room connection. Reload to rejoin."); });
}
function sendChat(e){
  e.preventDefault();
  const inp = $("chatIn"), text = inp.value.trim().slice(0, 90);
  if (!text || !room || !mySeat) return;
  inp.value = "";
  commit({ say:{ seat:mySeat, text, ts:Date.now(), chat:true } });
}
function saveName(){
  if (!room || !mySeat) return;
  const v = cleanName($("myName").value) || DEFAULT_NAME[mySeat];
  $("myName").value = v;
  if (v !== nameOf(mySeat)) commit({ [`names.${mySeat}`]: v });
}
function logChat(seat, text){
  const log = $("chatLog"), row = document.createElement("div");
  row.className = "c" + seat;
  row.innerHTML = `<b>${esc(nameOf(seat))}</b> ${esc(text.toUpperCase())}`;
  log.append(row);
  while (log.children.length > 4) log.firstChild.remove();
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

/* =================== desktop scale =================== */
// Same box on every screen; on a desktop it just gets bigger, as big as fits the window
function fitDesktop(){
  const w = document.querySelector(".wrap");
  w.style.zoom = 1;
  if (innerWidth < 900) return;
  const st = $("stage").getBoundingClientRect();
  const top = st.top + scrollY;
  const z = clamp(Math.min((innerWidth * .94) / w.offsetWidth, (innerHeight - 12) / (top + st.height + 230)), 1, 1.7);
  w.style.zoom = z.toFixed(3);
  if (SC.map) setTimeout(()=> SC.map.invalidateSize(), 0);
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
    if (G.phase === "over"){ G.bank = { ...SOLO_START }; G.bag = { E:1, K:1 }; }
  }
  // Only a race in the air is worth resuming. Anything else starts fresh at the airport picker.
  G = { ...G, phase:"airport", picks:{ E:null, K:null }, odds:null, race:null, result:null };
  saveSolo();
  render();
  say("E", line("E","hello")); setTimeout(()=> say("K", line("K","hello")), 1800);
}

(function init(){
  $("airportBtn").addEventListener("click", backToAirports);
  $("friendBtn").addEventListener("click", createRoom);
  $("copyInvite").addEventListener("click", copyInvite);
  $("leaveRoom").addEventListener("click", leaveRoom);
  $("chatForm").addEventListener("submit", sendChat);
  $("myName").addEventListener("change", saveName);
  $("myName").addEventListener("keydown", (e)=>{ if (e.key === "Enter"){ e.preventDefault(); $("myName").blur(); } });
  fitDesktop(); addEventListener("resize", fitDesktop);
  // NEW GAME: works any time, even mid-race. Fresh money, fresh stats, back to the airport picker.
  $("resetBank").addEventListener("click", (e)=>{
    e.preventDefault();
    if (mode === "room" && !mySeat) return;
    stopPolling(); clearTimeout(earlTimer);
    live = { E:null, K:null }; missSince = { E:null, K:null }; missCount = { E:0, K:0 };
    hidePlanes();
    commit({ bank:{ ...(mode === "solo" ? SOLO_START : ROOM_START) }, turn:"K", phase:"airport", don:null, bag:{ E:1, K:1 }, bagUp:null,
      picks:{ E:null, K:null }, odds:null, race:null, result:null, ...(mode === "solo" ? { stats:{ w:0, l:0, best:0 } } : {}) });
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
    if (G.phase !== "picking" || G.picks.E || G.picks.K || !controls || !G.board?.airport || waitingFor()) return;
    if (Date.now() - (G.board.updatedAt||0) < 90_000) return;
    const b = await loadBoard(G.board.airport.iata);
    if (b && G.phase === "picking" && !G.picks.E && !G.picks.K){ await commit({ board:b }); render(); }
  }, 15_000);

  const params = new URL(location.href).searchParams;
  const rid = params.get("room");
  if (rid) joinRoom(rid.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,8), (params.get("seat")||"").toUpperCase());
  else bootSolo();
})();
