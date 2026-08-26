import * as maplibregl from 'https://unpkg.com/maplibre-gl@6.0.0/dist/maplibre-gl.mjs';

const PLAYBACK_POLL_MS = 15_000;
const PLAYBACK_RATE = 8;
const PLAYBACK_LOOP_MS = 2 * 60_000;
const PLAYBACK_FADE_MS = 700;
const STATIC_MODE = window.TRANSIT_STATIC_MODE === true;
const PLAYBACK_URL = STATIC_MODE ? './data/nyc-playback.json' : '/api/nyc/playback';
const PUBLISHING_NOTE = STATIC_MODE ? ' Replay dataset refreshes every 5 minutes.' : '';
const WEATHER_REFRESH_MS = 10 * 60_000;
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=40.7128&longitude=-74.0060&current=temperature_2m,weather_code,is_day&temperature_unit=fahrenheit&timezone=America%2FNew_York';
const ROUTE_STACK_ORDER = [
  'SI', 'S', 'SS', 'GS', 'FS', 'H', 'L', 'G', 'J', 'Z', 'N', 'Q', 'R', 'W',
  'B', 'D', 'F', 'M', 'A', 'C', 'E', '7', '7X', '6', '6X', '5', '4', '3', '2', '1'
];
const ROUTE_COLORS = {
  '1': '#EE352E', '2': '#EE352E', '3': '#EE352E',
  '4': '#00933C', '5': '#00933C', '6': '#00933C',
  '7': '#B933AD',
  A: '#0039A6', C: '#0039A6', E: '#0039A6',
  B: '#FF6319', D: '#FF6319', F: '#FF6319', M: '#FF6319',
  G: '#6CBE45', J: '#996633', Z: '#996633', L: '#A7A9AC',
  N: '#FCCC0A', Q: '#FCCC0A', R: '#FCCC0A', W: '#FCCC0A',
  '6X': '#00933C', '7X': '#B933AD',
  S: '#808183', SS: '#808183', GS: '#808183', FS: '#808183', H: '#808183', SI: '#0039A6'
};
const DARK_LABEL_ROUTES = new Set(['N', 'Q', 'R', 'W']);

const state = {
  payload: null,
  playbackTimer: null,
  playbackFrame: null,
  playbackSnapshots: [],
  playbackAnchorMs: 0,
  playbackAnchorPerformance: 0,
  loopResetPerformance: 0,
  motionReady: false,
  lastCaptionSecond: null,
  sourceReady: false
};

const ui = {
  freshness: document.querySelector('#nyc-freshness-text'),
  errorCard: document.querySelector('#nyc-error-card'),
  errorMessage: document.querySelector('#nyc-error-message'),
  sound: document.querySelector('.nyc-sound'),
  cityDate: document.querySelector('#nyc-city-date'),
  cityWeather: document.querySelector('#nyc-city-weather')
};

const artFrame = document.querySelector('#nyc-art-frame');

const map = new maplibregl.Map({
  container: 'nyc-map',
  bounds: [[-74.28, 40.49], [-73.67, 40.93]],
  fitBoundsOptions: { padding: 34 },
  minZoom: 8.5,
  maxZoom: 18,
  bearing: -7,
  pitch: 14,
  attributionControl: false,
  style: {
    version: 8,
    sources: {
      satellite: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: 'Tiles © Esri'
      }
    },
    layers: [{ id: 'satellite', type: 'raster', source: 'satellite' }]
  }
});

function clamp(value, minimum, maximum) {
  return value < minimum ? minimum : value > maximum ? maximum : value;
}

function smoothMinimum(a, b, amount) {
  const mix = clamp(0.5 + (0.5 * (b - a)) / amount, 0, 1);
  return a * mix + b * (1 - mix) - amount * mix * (1 - mix);
}

function createFeatherMask(width, height, feather, radius = 16) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d');
  const image = context.createImageData(canvas.width, canvas.height);
  const pixels = image.data;
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const smoothing = feather * 0.6;

  for (let y = 0; y < canvas.height; y += 1) {
    const absoluteY = Math.abs(y + 0.5 - halfHeight);
    const edgeY = halfHeight - absoluteY;
    const cornerY = absoluteY - halfHeight + radius;
    for (let x = 0; x < canvas.width; x += 1) {
      const absoluteX = Math.abs(x + 0.5 - halfWidth);
      let depth = smoothMinimum(halfWidth - absoluteX, edgeY, smoothing);
      const cornerX = absoluteX - halfWidth + radius;
      if (cornerX > 0 && cornerY > 0) depth = Math.min(depth, radius - Math.hypot(cornerX, cornerY));
      const edge = clamp(depth / feather, 0, 1);
      const alpha = edge * edge * edge * (edge * (edge * 6 - 15) + 10);
      const index = (y * canvas.width + x) * 4;
      pixels[index] = 255;
      pixels[index + 1] = 255;
      pixels[index + 2] = 255;
      pixels[index + 3] = Math.round(alpha * 255);
    }
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

let maskUpdateFrame = 0;
function updateArtMask() {
  cancelAnimationFrame(maskUpdateFrame);
  maskUpdateFrame = requestAnimationFrame(() => {
    const bounds = artFrame.getBoundingClientRect();
    if (bounds.width < 1 || bounds.height < 1) return;
    const feather = clamp(Math.min(bounds.width, bounds.height) * 0.085, 20, 80);
    const maskUrl = `url("${createFeatherMask(bounds.width, bounds.height, feather).toDataURL()}")`;
    artFrame.style.webkitMaskImage = maskUrl;
    artFrame.style.maskImage = maskUrl;
    map.resize();
  });
}

new ResizeObserver(updateArtMask).observe(artFrame);
updateArtMask();

function routeColor(route) {
  return ROUTE_COLORS[route] || '#3447d3';
}

function displayRoute(route) {
  if (['S', 'SS', 'GS', 'FS', 'H'].includes(route)) return 'S';
  if (route === '6X') return '6';
  if (route === '7X') return '7';
  return route;
}

function routeMarkerId(route) {
  return `nyc-route-marker-${String(route || 'default').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

function routeStackPriority(route) {
  const priority = ROUTE_STACK_ORDER.indexOf(route);
  return priority < 0 ? 0 : priority + 1;
}

function asFeature(vehicle) {
  return {
    type: 'Feature',
    id: vehicle.id,
    geometry: { type: 'Point', coordinates: [vehicle.longitude, vehicle.latitude] },
    properties: {
      ...vehicle,
      label: displayRoute(vehicle.route),
      marker: routeMarkerId(vehicle.route),
      stackPriority: routeStackPriority(vehicle.route)
    }
  };
}

function featureCollection(vehicles) {
  return { type: 'FeatureCollection', features: vehicles.map(asFeature) };
}

function snapshotTime(snapshot) {
  const value = new Date(snapshot?.fetchedAt).getTime();
  return Number.isFinite(value) ? value : 0;
}

function interpolateSnapshots(snapshots, targetTime) {
  let before;
  let after;
  for (let index = 0; index < snapshots.length - 1; index += 1) {
    if (snapshotTime(snapshots[index]) <= targetTime && snapshotTime(snapshots[index + 1]) >= targetTime) {
      before = snapshots[index];
      after = snapshots[index + 1];
      break;
    }
  }
  if (!before || !after) return null;

  const beforeTime = snapshotTime(before);
  const afterTime = snapshotTime(after);
  const progress = clamp((targetTime - beforeTime) / Math.max(1, afterTime - beforeTime), 0, 1);
  const beforeById = new Map(before.vehicles.map((vehicle) => [String(vehicle.id), vehicle]));
  const afterById = new Map(after.vehicles.map((vehicle) => [String(vehicle.id), vehicle]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  const vehicles = [];

  for (const id of ids) {
    const start = beforeById.get(id);
    const end = afterById.get(id);
    if (start && end) {
      vehicles.push({
        ...start,
        ...end,
        longitude: start.longitude + (end.longitude - start.longitude) * progress,
        latitude: start.latitude + (end.latitude - start.latitude) * progress,
        opacity: 1
      });
    } else if (start) {
      vehicles.push({ ...start, opacity: 1 - progress });
    } else if (end) {
      vehicles.push({ ...end, opacity: progress });
    }
  }
  return { vehicles, progress };
}

function createRouteMarker(route) {
  const size = 64;
  const center = size / 2;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  const color = routeColor(route);
  context.save();
  context.globalAlpha = 0.25;
  context.fillStyle = color;
  context.shadowColor = color;
  context.shadowBlur = 10;
  context.beginPath();
  context.arc(center, center, 23, 0, Math.PI * 2);
  context.fill();
  context.restore();
  context.fillStyle = color;
  context.strokeStyle = 'rgba(255,255,255,0.9)';
  context.lineWidth = 2.5;
  context.beginPath();
  context.arc(center, center, 19, 0, Math.PI * 2);
  context.fill();
  context.stroke();
  context.fillStyle = DARK_LABEL_ROUTES.has(route) ? '#1e2832' : '#ffffff';
  context.font = '500 21px "Geist Mono", monospace';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(displayRoute(route), center, center + 1);
  return context.getImageData(0, 0, size, size);
}

function addVehicleLayers() {
  map.addSource('nyc-vehicles', { type: 'geojson', data: featureCollection([]) });
  for (const route of ROUTE_STACK_ORDER) {
    map.addImage(routeMarkerId(route), createRouteMarker(route), { pixelRatio: 2 });
  }
  map.addLayer({
    id: 'nyc-vehicle-marker',
    type: 'symbol',
    source: 'nyc-vehicles',
    layout: {
      'icon-image': ['get', 'marker'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 13, 0.86],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'stackPriority']
    },
    paint: { 'icon-opacity': ['coalesce', ['get', 'opacity'], 1] }
  });
  state.sourceReady = true;
}

function setVehicles(vehicles) {
  if (!state.sourceReady) return;
  map.getSource('nyc-vehicles').setData(featureCollection(vehicles));
}

function friendlyTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'just now';
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: 'America/New_York'
  }).format(date);
}

function weatherDescription(code, isDay) {
  if (code === 0) return isDay ? 'Sunny' : 'Clear';
  if (code === 1) return isDay ? 'Mostly Sunny' : 'Mostly Clear';
  if (code === 2) return 'Partly Cloudy';
  if (code === 3) return 'Cloudy';
  if (code === 45 || code === 48) return 'Foggy';
  if (code >= 51 && code <= 57) return 'Drizzly';
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return 'Rainy';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'Snowy';
  if (code >= 95) return 'Stormy';
  return 'Current Conditions';
}

function updateCityDate() {
  const now = new Date();
  ui.cityDate.dateTime = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  ui.cityDate.textContent = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric'
  }).format(now);
}

async function loadCityContext() {
  updateCityDate();
  try {
    const response = await fetch(WEATHER_URL, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok || !data.current) throw new Error('Weather is unavailable.');
    const temperature = Math.round(data.current.temperature_2m);
    const condition = weatherDescription(data.current.weather_code, data.current.is_day === 1);
    ui.cityWeather.textContent = `${temperature}°F · ${condition}`;
  } catch {
    ui.cityWeather.textContent = 'Weather unavailable';
  }
}

function renderMotionFrame(now) {
  state.playbackFrame = requestAnimationFrame(renderMotionFrame);
  if (!state.sourceReady || !state.motionReady) return;
  const earliestTime = snapshotTime(state.playbackSnapshots[0]);
  const latestTime = snapshotTime(state.playbackSnapshots.at(-1));
  let targetTime = state.playbackAnchorMs + (now - state.playbackAnchorPerformance) * PLAYBACK_RATE;
  if (targetTime >= latestTime) {
    state.playbackAnchorMs = Math.max(earliestTime, latestTime - PLAYBACK_LOOP_MS);
    state.playbackAnchorPerformance = now;
    state.loopResetPerformance = now;
    state.lastCaptionSecond = null;
    targetTime = state.playbackAnchorMs;
  }
  const frame = interpolateSnapshots(state.playbackSnapshots, targetTime);
  if (!frame) return;
  const fadeIn = state.loopResetPerformance ? clamp((now - state.loopResetPerformance) / PLAYBACK_FADE_MS, 0, 1) : 1;
  const remainingRealTime = (latestTime - targetTime) / PLAYBACK_RATE;
  const fadeOut = clamp(remainingRealTime / PLAYBACK_FADE_MS, 0, 1);
  const loopOpacity = Math.min(fadeIn, fadeOut);
  const vehicles = frame.vehicles.map((vehicle) => ({
    ...vehicle,
    opacity: (vehicle.opacity ?? 1) * loopOpacity
  }));
  setVehicles(vehicles);
  state.payload = { ...(state.payload || {}), vehicles };
  artFrame.dataset.motion = 'playing';
  artFrame.dataset.motionRate = String(PLAYBACK_RATE);
  artFrame.dataset.motionProgress = frame.progress.toFixed(4);
  const captionSecond = Math.floor(targetTime / 1000);
  if (captionSecond !== state.lastCaptionSecond) {
    state.lastCaptionSecond = captionSecond;
    ui.freshness.textContent = `Motion Replay ${friendlyTime(targetTime)}. Recent estimated positions played at 8× speed. Data is fetched every 30 seconds. Positions are estimated between stations.${PUBLISHING_NOTE}`;
  }
}

async function loadPlayback() {
  ui.errorCard.hidden = true;
  let nextPoll = PLAYBACK_POLL_MS;
  try {
    const response = await fetch(PLAYBACK_URL, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The MTA subway feed is unavailable.');
    const wasMotionReady = state.motionReady;
    state.playbackSnapshots = data.snapshots || [];
    const latest = state.playbackSnapshots.at(-1);
    if (latest) state.payload = latest;
    if (data.ready && state.playbackSnapshots.length >= 2) {
      state.motionReady = true;
      if (!wasMotionReady) {
        state.playbackAnchorMs = new Date(data.playbackAt).getTime();
        state.playbackAnchorPerformance = performance.now();
      }
      if (!state.playbackFrame) state.playbackFrame = requestAnimationFrame(renderMotionFrame);
    } else {
      state.motionReady = false;
      nextPoll = 5_000;
      artFrame.dataset.motion = 'preparing';
      artFrame.dataset.motionProgress = '0';
      if (latest) setVehicles(latest.vehicles);
      ui.freshness.textContent = 'Latest estimated positions shown · preparing the 2-minute motion buffer…';
    }
  } catch (error) {
    state.motionReady = false;
    ui.errorMessage.textContent = error.message;
    ui.errorCard.hidden = false;
  } finally {
    clearTimeout(state.playbackTimer);
    state.playbackTimer = setTimeout(loadPlayback, nextPoll);
  }
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;'
  })[character]);
}

map.on('load', async () => {
  await document.fonts.load('500 11px "Geist Mono"');
  addVehicleLayers();
  loadPlayback();
});

map.on('click', 'nyc-vehicle-marker', (event) => {
  const feature = event.features?.[0];
  if (!feature) return;
  const vehicle = feature.properties;
  const route = displayRoute(vehicle.route);
  const movement = vehicle.fromStop && vehicle.toStop
    ? `${vehicle.fromStop} → ${vehicle.toStop}`
    : vehicle.destination;
  new maplibregl.Popup({ offset: 14, closeButton: true })
    .setLngLat(feature.geometry.coordinates)
    .setHTML(`<strong>${escapeHtml(route)} train</strong>${movement ? `<p>${escapeHtml(movement)}</p>` : ''}<p>Estimated from MTA station times</p>`)
    .addTo(map);
});
map.on('mouseenter', 'nyc-vehicle-marker', () => { map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'nyc-vehicle-marker', () => { map.getCanvas().style.cursor = ''; });

ui.sound.addEventListener('click', () => {
  const soundOn = ui.sound.getAttribute('aria-pressed') !== 'true';
  const label = soundOn ? 'sound on' : 'sound off';
  ui.sound.setAttribute('aria-pressed', String(soundOn));
  ui.sound.setAttribute('aria-label', label);
  ui.sound.dataset.tip = label;
});

document.querySelector('#nyc-zoom-in').addEventListener('click', () => map.zoomIn({ duration: 650 }));
document.querySelector('#nyc-zoom-out').addEventListener('click', () => map.zoomOut({ duration: 650 }));

loadCityContext();
setInterval(loadCityContext, WEATHER_REFRESH_MS);
