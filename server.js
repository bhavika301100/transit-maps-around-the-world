const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const AdmZip = require('adm-zip');
const { parse } = require('csv-parse/sync');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CACHE_MS = 65_000;
const SNAPSHOT_INTERVAL_MS = 75_000;
const PLAYBACK_DELAY_MS = 2 * 60_000;
const HISTORY_WINDOW_MS = 5 * 60_000;
const PLAYBACK_ROUTES = new Set(['F', 'J', 'K', 'L', 'M', 'N', 'S', 'T']);
const API_URL = 'https://api.511.org/transit/VehicleMonitoring';
const NYC_CACHE_MS = 25_000;
const NYC_SNAPSHOT_INTERVAL_MS = 30_000;
const NYC_STATIC_URL = 'https://rrgtfsfeeds.s3.amazonaws.com/gtfs_supplemented.zip';
const NYC_FEEDS = [
  ['1234567', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs'],
  ['ace', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-ace'],
  ['bdfm', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-bdfm'],
  ['g', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-g'],
  ['jz', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-jz'],
  ['l', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-l'],
  ['nqrw', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-nqrw'],
  ['si', 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs-si']
];
const CTA_CACHE_MS = 25_000;
const CTA_SNAPSHOT_INTERVAL_MS = 30_000;
const CTA_API_URL = 'https://lapi.transitchicago.com/api/1.0/ttpositions.aspx';
const CTA_ROUTES = 'red,blue,brn,g,org,p,pink,y';
const CTA_ROUTE_NAMES = {
  red: 'Red', blue: 'Blue', brn: 'Brown', g: 'Green',
  org: 'Orange', p: 'Purple', pink: 'Pink', y: 'Yellow'
};

function loadLocalEnv(filename = path.join(ROOT, '.env.local')) {
  if (!fs.existsSync(filename)) return;
  for (const rawLine of fs.readFileSync(filename, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, '');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadLocalEnv();

let cache = null;
let upstreamRequest = null;
let snapshotTimer = null;
const snapshotHistory = [];
let nycCache = null;
let nycUpstreamRequest = null;
let nycSnapshotTimer = null;
let nycStopsPromise = null;
const nycSnapshotHistory = [];
let ctaCache = null;
let ctaUpstreamRequest = null;
let ctaSnapshotTimer = null;
const ctaSnapshotHistory = [];

function snapshotTime(snapshot) {
  const value = new Date(snapshot?.fetchedAt).getTime();
  return Number.isFinite(value) ? value : 0;
}

function pruneSnapshotHistory(history, now = Date.now()) {
  const oldestAllowed = now - HISTORY_WINDOW_MS;
  while (history.length && snapshotTime(history[0]) < oldestAllowed) history.shift();
  return history;
}

function recordSnapshot(snapshot, now = Date.now()) {
  const previous = snapshotHistory.at(-1);
  if (!previous || previous.fetchedAt !== snapshot.fetchedAt) snapshotHistory.push(snapshot);
  pruneSnapshotHistory(snapshotHistory, now);
}

function createPlaybackPayload(history, now = Date.now()) {
  const snapshots = pruneSnapshotHistory([...history], now).map((snapshot) => {
    const vehicles = (snapshot.vehicles || []).filter((vehicle) => PLAYBACK_ROUTES.has(vehicle.route));
    return { ...snapshot, count: vehicles.length, vehicles };
  });
  const playbackTime = now - PLAYBACK_DELAY_MS;
  const earliest = snapshotTime(snapshots[0]);
  const latest = snapshotTime(snapshots.at(-1));
  return {
    mode: 'motion',
    delayMs: PLAYBACK_DELAY_MS,
    historyWindowMs: HISTORY_WINDOW_MS,
    playbackAt: new Date(playbackTime).toISOString(),
    ready: snapshots.length >= 2 && earliest <= playbackTime && latest >= playbackTime,
    snapshotCount: snapshots.length,
    snapshots
  };
}

function cleanRoute(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/^SF:/i, '').trim();
}

function normalizePayload(payload, headers = new Headers()) {
  const delivery = payload?.Siri?.ServiceDelivery;
  const activity = delivery?.VehicleMonitoringDelivery?.VehicleActivity;
  const rows = Array.isArray(activity) ? activity : activity ? [activity] : [];

  const vehicles = rows.flatMap((item) => {
    const journey = item?.MonitoredVehicleJourney;
    const location = journey?.VehicleLocation;
    const longitude = Number(location?.Longitude);
    const latitude = Number(location?.Latitude);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return [];

    const route = cleanRoute(journey?.LineRef);
    return [{
      id: String(journey?.VehicleRef || `${longitude},${latitude}`),
      route,
      routeName: journey?.PublishedLineName || '',
      direction: journey?.DirectionRef || '',
      destination: journey?.DestinationName || '',
      origin: journey?.OriginName || '',
      longitude,
      latitude,
      bearing: Number(journey?.Bearing) || 0,
      occupancy: journey?.Occupancy || '',
      recordedAt: item?.RecordedAtTime || delivery?.ResponseTimestamp || ''
    }];
  });

  return {
    agency: 'SF',
    generatedAt: delivery?.ResponseTimestamp || new Date().toISOString(),
    fetchedAt: new Date().toISOString(),
    count: vehicles.length,
    vehicles,
    rateLimit: {
      limit: Number(headers.get('ratelimit-limit')) || null,
      remaining: Number(headers.get('ratelimit-remaining')) || null
    },
    attribution: 'Transit data: 511 SF Bay'
  };
}

async function fetchVehicles() {
  const now = Date.now();
  if (cache && now - cache.timestamp < CACHE_MS) return { ...cache.data, cached: true };
  if (upstreamRequest) return upstreamRequest;

  const apiKey = process.env.TRANSIT_511_API_KEY;
  if (!apiKey) {
    const error = new Error('Missing TRANSIT_511_API_KEY. Add it to .env.local.');
    error.statusCode = 503;
    throw error;
  }

  upstreamRequest = (async () => {
    const url = new URL(API_URL);
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('agency', 'SF');
    url.searchParams.set('format', 'json');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'Muni-Live-Map/0.1' }
      });
      if (!response.ok) {
        const error = new Error(`511 API returned ${response.status}.`);
        error.statusCode = 502;
        throw error;
      }
      const normalized = normalizePayload(await response.json(), response.headers);
      cache = { timestamp: Date.now(), data: normalized };
      recordSnapshot(normalized);
      return { ...normalized, cached: false };
    } catch (error) {
      if (cache) return { ...cache.data, cached: true, stale: true };
      if (error.name === 'AbortError') {
        const timeoutError = new Error('The 511 API took too long to respond.');
        timeoutError.statusCode = 504;
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      upstreamRequest = null;
    }
  })();

  return upstreamRequest;
}

function gtfsNumber(value) {
  if (value === null || value === undefined) return 0;
  const number = Number(typeof value === 'object' && value.toString ? value.toString() : value);
  return Number.isFinite(number) ? number : 0;
}

function recordNycSnapshot(snapshot, now = Date.now()) {
  const previous = nycSnapshotHistory.at(-1);
  if (!previous || previous.fetchedAt !== snapshot.fetchedAt) nycSnapshotHistory.push(snapshot);
  pruneSnapshotHistory(nycSnapshotHistory, now);
}

function createNycPlaybackPayload(history, now = Date.now()) {
  const snapshots = pruneSnapshotHistory([...history], now);
  const playbackTime = now - PLAYBACK_DELAY_MS;
  const earliest = snapshotTime(snapshots[0]);
  const latest = snapshotTime(snapshots.at(-1));
  return {
    mode: 'motion',
    delayMs: PLAYBACK_DELAY_MS,
    historyWindowMs: HISTORY_WINDOW_MS,
    playbackAt: new Date(playbackTime).toISOString(),
    ready: snapshots.length >= 2 && earliest <= playbackTime && latest >= playbackTime,
    snapshotCount: snapshots.length,
    snapshots
  };
}

async function loadNycStops() {
  if (nycStopsPromise) return nycStopsPromise;
  nycStopsPromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45_000);
    try {
      const response = await fetch(NYC_STATIC_URL, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Transit-Maps-Around-the-World/0.2' }
      });
      if (!response.ok) throw new Error(`MTA static GTFS returned ${response.status}.`);
      const zip = new AdmZip(Buffer.from(await response.arrayBuffer()));
      const rows = parse(zip.readAsText('stops.txt'), {
        columns: true,
        skip_empty_lines: true,
        relax_column_count: true,
        bom: true
      });
      const stops = new Map();
      for (const row of rows) {
        const latitude = Number(row.stop_lat);
        const longitude = Number(row.stop_lon);
        if (!row.stop_id || !Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
        stops.set(String(row.stop_id), {
          id: String(row.stop_id),
          name: row.stop_name || String(row.stop_id),
          latitude,
          longitude
        });
      }
      if (!stops.size) throw new Error('The MTA station list was empty.');
      return stops;
    } catch (error) {
      nycStopsPromise = null;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  })();
  return nycStopsPromise;
}

function timedStopUpdates(tripUpdate, stops) {
  return (tripUpdate?.stopTimeUpdate || []).flatMap((update) => {
    const stopId = String(update.stopId || '');
    const stop = stops.get(stopId);
    if (!stop) return [];
    return [{
      stop,
      stopId,
      arrival: gtfsNumber(update.arrival?.time),
      departure: gtfsNumber(update.departure?.time)
    }];
  });
}

function estimateNycTripPosition(tripUpdate, stops, nowSeconds) {
  const updates = timedStopUpdates(tripUpdate, stops);
  if (!updates.length) return null;

  for (const update of updates) {
    const arrival = update.arrival || update.departure;
    const departure = update.departure || update.arrival;
    if (arrival && departure && arrival <= nowSeconds && nowSeconds <= departure) {
      return {
        longitude: update.stop.longitude,
        latitude: update.stop.latitude,
        progress: 0,
        fromStop: update.stop.name,
        toStop: update.stop.name,
        direction: update.stopId.slice(-1)
      };
    }
  }

  const nextIndex = updates.findIndex((update) => (update.arrival || update.departure) > nowSeconds);
  if (nextIndex < 0) return null;

  const next = updates[nextIndex];
  if (nextIndex === 0) {
    const secondsUntilStart = (next.arrival || next.departure) - nowSeconds;
    if (secondsUntilStart > 180) return null;
    return {
      longitude: next.stop.longitude,
      latitude: next.stop.latitude,
      progress: 0,
      fromStop: next.stop.name,
      toStop: next.stop.name,
      direction: next.stopId.slice(-1)
    };
  }

  let previous = null;
  for (let index = nextIndex - 1; index >= 0; index -= 1) {
    const candidate = updates[index];
    if ((candidate.departure || candidate.arrival) <= nowSeconds) {
      previous = candidate;
      break;
    }
  }
  if (!previous) return null;

  const startTime = previous.departure || previous.arrival;
  const endTime = next.arrival || next.departure;
  if (!startTime || !endTime || endTime <= startTime) return null;
  const progress = Math.max(0, Math.min(1, (nowSeconds - startTime) / (endTime - startTime)));
  return {
    longitude: previous.stop.longitude + (next.stop.longitude - previous.stop.longitude) * progress,
    latitude: previous.stop.latitude + (next.stop.latitude - previous.stop.latitude) * progress,
    progress,
    fromStop: previous.stop.name,
    toStop: next.stop.name,
    direction: next.stopId.slice(-1)
  };
}

function normalizeNycFeeds(decodedFeeds, stops, fetchedAt = new Date().toISOString()) {
  const vehicles = [];
  let latestFeedSeconds = 0;

  for (const { feedId, feed } of decodedFeeds) {
    const feedSeconds = gtfsNumber(feed?.header?.timestamp) || Math.floor(Date.now() / 1000);
    latestFeedSeconds = Math.max(latestFeedSeconds, feedSeconds);
    for (const entity of feed?.entity || []) {
      const tripUpdate = entity.tripUpdate;
      const trip = tripUpdate?.trip;
      if (!tripUpdate || !trip?.routeId) continue;
      const position = estimateNycTripPosition(tripUpdate, stops, feedSeconds);
      if (!position) continue;
      const updates = timedStopUpdates(tripUpdate, stops);
      const origin = updates[0]?.stop.name || '';
      const destination = updates.at(-1)?.stop.name || '';
      vehicles.push({
        id: `${feedId}:${trip.tripId || entity.id}`,
        route: String(trip.routeId).toUpperCase(),
        routeName: '',
        direction: position.direction,
        destination,
        origin,
        fromStop: position.fromStop,
        toStop: position.toStop,
        longitude: position.longitude,
        latitude: position.latitude,
        bearing: 0,
        occupancy: '',
        recordedAt: new Date(feedSeconds * 1000).toISOString(),
        estimated: true
      });
    }
  }

  return {
    agency: 'MTA NYCT',
    generatedAt: new Date((latestFeedSeconds || Date.now() / 1000) * 1000).toISOString(),
    fetchedAt,
    count: vehicles.length,
    vehicles,
    estimated: true,
    attribution: 'Transit data: Metropolitan Transportation Authority'
  };
}

async function fetchNycVehicles() {
  const now = Date.now();
  if (nycCache && now - nycCache.timestamp < NYC_CACHE_MS) return { ...nycCache.data, cached: true };
  if (nycUpstreamRequest) return nycUpstreamRequest;

  nycUpstreamRequest = (async () => {
    try {
      const stops = await loadNycStops();
      const results = await Promise.allSettled(NYC_FEEDS.map(async ([feedId, url]) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 25_000);
        try {
          const response = await fetch(url, {
            signal: controller.signal,
            headers: { Accept: 'application/x-protobuf', 'User-Agent': 'Transit-Maps-Around-the-World/0.2' }
          });
          if (!response.ok) throw new Error(`${feedId} feed returned ${response.status}.`);
          const buffer = Buffer.from(await response.arrayBuffer());
          return { feedId, feed: GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buffer) };
        } finally {
          clearTimeout(timeout);
        }
      }));
      const feeds = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
      if (!feeds.length) throw new Error('All MTA realtime subway feeds are unavailable.');
      const normalized = normalizeNycFeeds(feeds, stops);
      nycCache = { timestamp: Date.now(), data: normalized };
      recordNycSnapshot(normalized);
      return { ...normalized, cached: false };
    } catch (error) {
      if (nycCache) return { ...nycCache.data, cached: true, stale: true };
      if (error.name === 'AbortError') {
        const timeoutError = new Error('The MTA feed took too long to respond.');
        timeoutError.statusCode = 504;
        throw timeoutError;
      }
      error.statusCode ||= 502;
      throw error;
    } finally {
      nycUpstreamRequest = null;
    }
  })();

  return nycUpstreamRequest;
}

function asArray(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

function recordCtaSnapshot(snapshot, now = Date.now()) {
  const previous = ctaSnapshotHistory.at(-1);
  if (!previous || previous.fetchedAt !== snapshot.fetchedAt) ctaSnapshotHistory.push(snapshot);
  pruneSnapshotHistory(ctaSnapshotHistory, now);
}

function createCtaPlaybackPayload(history, now = Date.now()) {
  const snapshots = pruneSnapshotHistory([...history], now);
  const playbackTime = now - PLAYBACK_DELAY_MS;
  const earliest = snapshotTime(snapshots[0]);
  const latest = snapshotTime(snapshots.at(-1));
  return {
    mode: 'motion',
    delayMs: PLAYBACK_DELAY_MS,
    historyWindowMs: HISTORY_WINDOW_MS,
    playbackAt: new Date(playbackTime).toISOString(),
    ready: snapshots.length >= 2 && earliest <= playbackTime && latest >= playbackTime,
    snapshotCount: snapshots.length,
    snapshots
  };
}

function normalizeCtaPayload(payload, fetchedAt = new Date().toISOString()) {
  const root = payload?.ctatt;
  if (!root) throw new Error('The CTA response was missing its data container.');
  if (String(root.errCd || '0') !== '0') {
    const error = new Error(root.errNm || `CTA API error ${root.errCd}.`);
    error.statusCode = String(root.errCd) === '101' ? 401 : 502;
    throw error;
  }

  const vehicles = asArray(root.route).flatMap((routeGroup) => {
    const route = String(routeGroup?.['@name'] || '').toLowerCase();
    return asArray(routeGroup?.train).flatMap((train) => {
      const longitude = Number(train?.lon);
      const latitude = Number(train?.lat);
      if (!route || !Number.isFinite(longitude) || !Number.isFinite(latitude)) return [];
      return [{
        id: `cta:${train.rn || `${longitude},${latitude}`}`,
        route,
        routeName: CTA_ROUTE_NAMES[route] || route,
        direction: String(train.trDr || ''),
        destination: train.destNm || '',
        origin: '',
        nextStation: train.nextStaNm || '',
        longitude,
        latitude,
        bearing: Number(train.heading) || 0,
        occupancy: '',
        recordedAt: fetchedAt,
        delayed: String(train.isDly || '0') === '1'
      }];
    });
  });

  return {
    agency: 'CTA',
    generatedAt: fetchedAt,
    fetchedAt,
    count: vehicles.length,
    vehicles,
    attribution: 'Transit data: Chicago Transit Authority'
  };
}

async function fetchCtaVehicles() {
  const now = Date.now();
  if (ctaCache && now - ctaCache.timestamp < CTA_CACHE_MS) return { ...ctaCache.data, cached: true };
  if (ctaUpstreamRequest) return ctaUpstreamRequest;

  const apiKey = process.env.CTA_API_KEY;
  if (!apiKey) {
    const error = new Error('Missing CTA_API_KEY. Add it to .env.local.');
    error.statusCode = 503;
    throw error;
  }

  ctaUpstreamRequest = (async () => {
    const url = new URL(CTA_API_URL);
    url.searchParams.set('key', apiKey);
    url.searchParams.set('rt', CTA_ROUTES);
    url.searchParams.set('outputType', 'JSON');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'Transit-Maps-Around-the-World/0.3' }
      });
      if (!response.ok) throw new Error(`CTA API returned ${response.status}.`);
      const normalized = normalizeCtaPayload(await response.json());
      ctaCache = { timestamp: Date.now(), data: normalized };
      recordCtaSnapshot(normalized);
      return { ...normalized, cached: false };
    } catch (error) {
      if (ctaCache) return { ...ctaCache.data, cached: true, stale: true };
      if (error.name === 'AbortError') {
        const timeoutError = new Error('The CTA API took too long to respond.');
        timeoutError.statusCode = 504;
        throw timeoutError;
      }
      error.statusCode ||= 502;
      throw error;
    } finally {
      clearTimeout(timeout);
      ctaUpstreamRequest = null;
    }
  })();

  return ctaUpstreamRequest;
}

function startSnapshotPolling() {
  if (snapshotTimer) return;
  const poll = async () => {
    try {
      await fetchVehicles();
    } catch (error) {
      console.error(`Vehicle snapshot failed: ${error.message}`);
    } finally {
      snapshotTimer = setTimeout(poll, SNAPSHOT_INTERVAL_MS);
    }
  };
  poll();

  const pollNyc = async () => {
    try {
      await fetchNycVehicles();
    } catch (error) {
      console.error(`NYC subway snapshot failed: ${error.message}`);
    } finally {
      nycSnapshotTimer = setTimeout(pollNyc, NYC_SNAPSHOT_INTERVAL_MS);
    }
  };
  pollNyc();

  const pollCta = async () => {
    try {
      await fetchCtaVehicles();
    } catch (error) {
      console.error(`Chicago train snapshot failed: ${error.message}`);
    } finally {
      ctaSnapshotTimer = setTimeout(pollCta, CTA_SNAPSHOT_INTERVAL_MS);
    }
  };
  pollCta();
}

function stopSnapshotPolling() {
  clearTimeout(snapshotTimer);
  clearTimeout(nycSnapshotTimer);
  clearTimeout(ctaSnapshotTimer);
  snapshotTimer = null;
  nycSnapshotTimer = null;
  ctaSnapshotTimer = null;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

function serveStatic(pathname, response) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${requested}`);
  if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (error, contents) => {
    if (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end('Not found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    response.end(contents);
  });
}

function createServer() {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/vehicles') {
      try {
        sendJson(response, 200, await fetchVehicles());
      } catch (error) {
        sendJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }
    if (url.pathname === '/api/playback') {
      try {
        if (!snapshotHistory.length) await fetchVehicles();
        sendJson(response, 200, createPlaybackPayload(snapshotHistory));
      } catch (error) {
        sendJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }
    if (url.pathname === '/api/nyc/playback') {
      try {
        if (!nycSnapshotHistory.length) await fetchNycVehicles();
        sendJson(response, 200, createNycPlaybackPayload(nycSnapshotHistory));
      } catch (error) {
        sendJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }
    if (url.pathname === '/api/chicago/playback') {
      try {
        if (!ctaSnapshotHistory.length) await fetchCtaVehicles();
        sendJson(response, 200, createCtaPlaybackPayload(ctaSnapshotHistory));
      } catch (error) {
        sendJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }
    if (url.pathname === '/api/health') {
      const playback = createPlaybackPayload(snapshotHistory);
      const nycPlayback = createNycPlaybackPayload(nycSnapshotHistory);
      const ctaPlayback = createCtaPlaybackPayload(ctaSnapshotHistory);
      sendJson(response, 200, {
        ok: true,
        tokenConfigured: Boolean(process.env.TRANSIT_511_API_KEY),
        cacheAgeSeconds: cache ? Math.round((Date.now() - cache.timestamp) / 1000) : null,
        snapshotCount: playback.snapshotCount,
        playbackReady: playback.ready,
        nycCacheAgeSeconds: nycCache ? Math.round((Date.now() - nycCache.timestamp) / 1000) : null,
        nycSnapshotCount: nycPlayback.snapshotCount,
        nycPlaybackReady: nycPlayback.ready,
        ctaTokenConfigured: Boolean(process.env.CTA_API_KEY),
        ctaCacheAgeSeconds: ctaCache ? Math.round((Date.now() - ctaCache.timestamp) / 1000) : null,
        ctaSnapshotCount: ctaPlayback.snapshotCount,
        ctaPlaybackReady: ctaPlayback.ready
      });
      return;
    }
    serveStatic(url.pathname, response);
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 4173;
  createServer().listen(port, '127.0.0.1', () => {
    console.log(`Muni Live Map is running at http://127.0.0.1:${port}`);
    startSnapshotPolling();
  });
}

module.exports = {
  cleanRoute,
  createCtaPlaybackPayload,
  createNycPlaybackPayload,
  createPlaybackPayload,
  createServer,
  estimateNycTripPosition,
  fetchCtaVehicles,
  fetchNycVehicles,
  fetchVehicles,
  gtfsNumber,
  normalizeCtaPayload,
  normalizeNycFeeds,
  normalizePayload,
  pruneSnapshotHistory,
  startSnapshotPolling,
  stopSnapshotPolling
};
