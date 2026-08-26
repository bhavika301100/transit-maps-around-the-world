const fs = require('node:fs/promises');
const path = require('node:path');
const {
  createCtaPlaybackPayload,
  createNycPlaybackPayload,
  createPlaybackPayload,
  fetchCtaVehicles,
  fetchNycVehicles,
  fetchVehicles
} = require('../server');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function cleanSnapshot(snapshot) {
  const { cached, stale, ...data } = snapshot;
  return data;
}

async function captureSeries(label, fetcher, count, intervalMs) {
  const snapshots = [];
  for (let index = 0; index < count; index += 1) {
    if (index > 0) await sleep(intervalMs);
    const snapshot = cleanSnapshot(await fetcher());
    const previous = snapshots.at(-1);
    if (!previous || previous.fetchedAt !== snapshot.fetchedAt) snapshots.push(snapshot);
    console.log(`${label}: captured ${snapshot.count} vehicles (${index + 1}/${count})`);
  }
  return snapshots;
}

function assertReady(label, payload) {
  if (!payload.ready || payload.snapshots.length < 2) {
    throw new Error(`${label} replay was not ready after capture.`);
  }
  if (!payload.snapshots.some((snapshot) => snapshot.vehicles?.length)) {
    throw new Error(`${label} replay contained no vehicles.`);
  }
}

async function main() {
  console.log('Capturing fresh transit history for the Pages replay…');
  const [sfSnapshots, nycSnapshots, chicagoSnapshots] = await Promise.all([
    captureSeries('San Francisco', fetchVehicles, 3, 75_000),
    captureSeries('New York City', fetchNycVehicles, 6, 30_000),
    captureSeries('Chicago', fetchCtaVehicles, 6, 30_000)
  ]);

  const publishedAt = Date.now();
  const payloads = {
    'sf-playback.json': createPlaybackPayload(sfSnapshots, publishedAt),
    'nyc-playback.json': createNycPlaybackPayload(nycSnapshots, publishedAt),
    'chicago-playback.json': createCtaPlaybackPayload(chicagoSnapshots, publishedAt)
  };

  for (const [filename, payload] of Object.entries(payloads)) {
    assertReady(filename, payload);
    payload.publishedAt = new Date(publishedAt).toISOString();
  }

  await fs.rm(DIST_DIR, { recursive: true, force: true });
  await fs.cp(PUBLIC_DIR, DIST_DIR, { recursive: true });
  await fs.mkdir(path.join(DIST_DIR, 'data'), { recursive: true });
  await fs.writeFile(path.join(DIST_DIR, '.nojekyll'), '');
  await fs.writeFile(
    path.join(DIST_DIR, 'runtime-config.js'),
    'window.TRANSIT_STATIC_MODE = true;\n'
  );
  await Promise.all(Object.entries(payloads).map(([filename, payload]) => (
    fs.writeFile(path.join(DIST_DIR, 'data', filename), `${JSON.stringify(payload)}\n`)
  )));
  console.log(`Static replay created at ${DIST_DIR}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
