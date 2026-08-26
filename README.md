# Transit maps around the world

Three vertically stacked motion-replay artworks:

- San Francisco Muni rail, powered by 511 SF Bay vehicle positions.
- New York City Subway, powered by official MTA GTFS and GTFS-Realtime feeds.
- Chicago “L”, powered by the official CTA Train Tracker locations API.

## Run it

Requirements: Node.js 18 or newer and an internet connection.

Install the packages once, then start it from Terminal:

```bash
npm install
npm start
```

Then open [http://127.0.0.1:4173](http://127.0.0.1:4173).

The local Node server reads the private 511 and CTA tokens from `.env.local`. It collects rolling snapshots for all three cities and gives the browser enough history to play the most recent two-minute segment at 8× speed.

Keep the Terminal window opened while using the map. Closing it stops the local server; run the launcher again whenever you want to reopen the project.

## GitHub Pages version

The public site uses a scheduled GitHub Actions workflow. Every five minutes, GitHub privately fetches a new sequence of transit positions, creates a completed motion replay, and publishes it to GitHub Pages. Visitors therefore see movement immediately without waiting two minutes.

The published replay is usually about 2–7 minutes behind live conditions. GitHub may occasionally start a scheduled workflow late. The browser never receives either API key: only the generated position history is published.

## Keep the token private

- `.env.local` is ignored by Git.
- Never paste the token into `public/app.js` or other browser code.
- Before sharing this folder, remove `.env.local` and give collaborators `.env.example`.
- If this project becomes public, rotate the current token because it has already been shared in a chat.

## Useful commands

```bash
npm test
npm start
npm run build:pages
```

## How the NYC positions work

The MTA subway feed contains predicted station arrival/departure times rather than GPS locations. The server combines those times with station coordinates from the MTA static GTFS file and estimates each train's progress between its previous and next station. The artwork states this limitation directly.

SF data is fetched every 75 seconds. NYC and Chicago data are fetched every 30 seconds. Every replay needs roughly two minutes to prepare after the server starts. CTA supplies train coordinates directly; NYC positions are the only ones estimated between stations.

See `WORKFLOW.md` next to this project for the full beginner-friendly explanation and future-city roadmap.
