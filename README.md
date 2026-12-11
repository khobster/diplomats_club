# The Diplomat's Lounge

Earl and Kessler sit in the airport lounge and bet on which **real** inbound flight lands first.
A tribute to Seinfeld's "The Diplomat's Club."

Play: https://khobster.github.io/diplomats_club/

## How it plays
1. Pick a lounge (airport). The arrivals board shows real flights inbound right now, with real origins.
2. Take turns picking a flight. Earl (or your friend) takes another.
3. The board's estimates set the odds: back the underdog and you collect more if it wins.
4. Shake on it. The race ends when a plane actually touches down (reported on the ground, or wheels-height on short final).

Solo you play Kessler against Earl, who has deep pockets ($2,500 vs your $1,000). Clean him out to win.
"Play a friend" opens a room with an invite link (Firestore).

## How it works (all free, no keys)
- `worker/`: Cloudflare Worker at `diplomats-lounge-api.kevin-murawinski.workers.dev`
  - `/board?airport=JFK`: scans live ADS-B (adsb.lol, adsb.fi backup) within 220nm, keeps airliners pointed at the field and not climbing out,
    then confirms each one's route with adsbdb.com (destination must be this airport, plane must sit on the origin to destination line).
  - `/track?airport=JFK&hex=a,b`: live fix per plane plus a `landed` flag.
  - Deploy: `cd worker && npx wrangler deploy`
- `index.html` + `game.js`: static site on GitHub Pages. Map tiles from Esri (free, no key).
- `firestore.rules`: rules for friend rooms. Deploy with `firebase deploy --only firestore:rules`.
