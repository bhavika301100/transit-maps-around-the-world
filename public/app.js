import * as maplibregl from 'https://unpkg.com/maplibre-gl@6.0.0/dist/maplibre-gl.mjs';

const REFRESH_MS = 75_000;
const PLAYBACK_POLL_MS = 15_000;
const PLAYBACK_RATE = 8;
const PLAYBACK_LOOP_MS = 2 * 60_000;
const PLAYBACK_FADE_MS = 700;
const STATIC_MODE = window.TRANSIT_STATIC_MODE === true;
const PLAYBACK_URL = STATIC_MODE ? './data/sf-playback.json' : '/api/playback';
const PUBLISHING_NOTE = STATIC_MODE ? ' Replay dataset refreshes every 5 minutes.' : '';
const WEATHER_REFRESH_MS = 10 * 60_000;
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=37.7749&longitude=-122.4194&current=temperature_2m,weather_code,is_day&temperature_unit=fahrenheit&timezone=America%2FLos_Angeles';
const RAIL_ROUTES = ['F', 'J', 'K', 'L', 'M', 'N', 'S', 'T'];
// Markers with a later route in this list are painted above earlier routes.
// L is intentionally above K when their positions overlap.
const ROUTE_STACK_ORDER = ['F', 'J', 'K', 'L', 'M', 'N', 'S', 'T'];
const ROUTE_COLORS = {
  F: '#e94f91', J: '#f47b20', K: '#4c8dab', L: '#9b27b0',
  M: '#00a86b', N: '#00659b', S: '#667085', T: '#d71920'
};

const state = {
  mode: 'rail',
  basemap: 'satellite',
  payload: null,
  timer: null,
  playbackTimer: null,
  playbackFrame: null,
  playbackSnapshots: [],
  playbackAnchorMs: 0,
  playbackAnchorPerformance: 0,
  loopResetPerformance: 0,
  motionReady: false,
  lastCaptionSecond: null,
  nextRefreshAt: null,
  sourceReady: false,
  coordinatesById: new Map()
};

const ui = {
  count: document.querySelector('#vehicle-count'),
  freshness: document.querySelector('#freshness-text'),
  errorCard: document.querySelector('#error-card'),
  errorMessage: document.querySelector('#error-message'),
  sound: document.querySelector('.sound'),
  cityDate: document.querySelector('#city-date'),
  cityWeather: document.querySelector('#city-weather')
};

const artFrame = document.querySelector('.art-frame');

const map = new maplibregl.Map({
  container: 'map',
  center: [-122.438, 37.758],
  zoom: 11.35,
  minZoom: 9.5,
  maxZoom: 18,
  bearing: -7,
  pitch: 18,
  attributionControl: false,
  style: {
    version: 8,
    sources: {
      satellite: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: 'Tiles © Esri'
      },
      dark: {
        type: 'raster',
        tiles: ['https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png'],
        tileSize: 256,
        attribution: '© OpenStreetMap contributors © CARTO'
      }
    },
    layers: [
      { id: 'satellite', type: 'raster', source: 'satellite' },
      { id: 'dark', type: 'raster', source: 'dark', layout: { visibility: 'none' } }
    ]
  }
});

function clamp(value, minimum, maximum) {
  return value < minimum ? minimum : value > maximum ? maximum : value;
}

function smoothMinimum(a, b, amount) {
  const mix = clamp(0.5 + (0.5 * (b - a)) / amount, 0, 1);
  return a * mix + b * (1 - mix) - amount * mix * (1 - mix);
}

// This is the same rounded-rectangle alpha mask used by the sensory project.
// Applying it to the whole map makes the imagery dissolve into the page instead
// of stopping at a clipped CSS border.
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
    const vertical = y + 0.5 - halfHeight;
    const absoluteY = Math.abs(vertical);
    const edgeY = halfHeight - absoluteY;
    const cornerY = absoluteY - halfHeight + radius;

    for (let x = 0; x < canvas.width; x += 1) {
      const horizontal = x + 0.5 - halfWidth;
      const absoluteX = Math.abs(horizontal);
      let depth = smoothMinimum(halfWidth - absoluteX, edgeY, smoothing);
      const cornerX = absoluteX - halfWidth + radius;
      if (cornerX > 0 && cornerY > 0) {
        depth = Math.min(depth, radius - Math.hypot(cornerX, cornerY));
      }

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
    document.documentElement.style.setProperty('--feather', `${feather}px`);
    map.resize();
  });
}

new ResizeObserver(updateArtMask).observe(artFrame);
updateArtMask();

function routeColor(route) {
  return ROUTE_COLORS[route] || '#3447d3';
}

function routeMarkerId(route) {
  return `route-marker-${String(route || 'default').toLowerCase()}`;
}

function routeStackPriority(route) {
  const priority = ROUTE_STACK_ORDER.indexOf(route);
  return priority < 0 ? 0 : priority + 1;
}

function asFeature(vehicle, coordinates = [vehicle.longitude, vehicle.latitude]) {
  return {
    type: 'Feature',
    id: vehicle.id,
    geometry: { type: 'Point', coordinates },
    properties: {
      ...vehicle,
      color: routeColor(vehicle.route),
      label: vehicle.route || '•',
      marker: routeMarkerId(vehicle.route),
      stackPriority: routeStackPriority(vehicle.route)
    }
  };
}

function featureCollection(vehicles) {
  return { type: 'FeatureCollection', features: vehicles.map((vehicle) => asFeature(vehicle)) };
}

function snapshotTime(snapshot) {
  const value = new Date(snapshot?.fetchedAt).getTime();
  return Number.isFinite(value) ? value : 0;
}

function interpolateBearing(start, end, progress) {
  const difference = ((end - start + 540) % 360) - 180;
  return (start + difference * progress + 360) % 360;
}

function interpolateSnapshots(snapshots, targetTime) {
  let before;
  let after;
  for (let index = 0; index < snapshots.length - 1; index += 1) {
    const candidateBefore = snapshots[index];
    const candidateAfter = snapshots[index + 1];
    if (snapshotTime(candidateBefore) <= targetTime && snapshotTime(candidateAfter) >= targetTime) {
      before = candidateBefore;
      after = candidateAfter;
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
        bearing: interpolateBearing(start.bearing || 0, end.bearing || 0, progress),
        opacity: 1
      });
    } else if (start) {
      vehicles.push({ ...start, opacity: 1 - progress });
    } else if (end) {
      vehicles.push({ ...end, opacity: progress });
    }
  }

  return { vehicles, progress, beforeTime, afterTime };
}

function vehicleFilter() {
  return state.mode === 'rail'
    ? ['in', ['get', 'route'], ['literal', RAIL_ROUTES]]
    : ['all', ['!=', ['get', 'route'], '']];
}

function applyVehicleFilter() {
  if (!state.sourceReady) return;
  map.setFilter('vehicle-marker', vehicleFilter());
  updateSummary();
}

function createRouteMarker(route) {
  const size = 64;
  const center = size / 2;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  const color = routeColor(route);

  // The glow, circle, stroke, and letter are baked into one bitmap. MapLibre
  // therefore paints each vehicle atomically instead of mixing every label
  // above every circle.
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

  context.fillStyle = '#ffffff';
  context.font = '500 21px "Geist Mono", monospace';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(route, center, center + 1);
  return context.getImageData(0, 0, size, size);
}

function addVehicleLayers() {
  map.addSource('vehicles', { type: 'geojson', data: featureCollection([]) });
  for (const route of ROUTE_STACK_ORDER) {
    map.addImage(routeMarkerId(route), createRouteMarker(route), { pixelRatio: 2 });
  }
  map.addLayer({
    id: 'vehicle-marker',
    type: 'symbol',
    source: 'vehicles',
    filter: vehicleFilter(),
    layout: {
      'icon-image': ['get', 'marker'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.58, 14, 0.9],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'stackPriority']
    },
    paint: {
      'icon-opacity': ['coalesce', ['get', 'opacity'], 1]
    }
  });
  state.sourceReady = true;
  applyVehicleFilter();
  if (state.payload) updateMapData(state.payload.vehicles, false);
}

function visibleVehicles() {
  if (!state.payload) return [];
  return state.mode === 'rail'
    ? state.payload.vehicles.filter((vehicle) => RAIL_ROUTES.includes(vehicle.route))
    : state.payload.vehicles.filter((vehicle) => vehicle.route);
}

function updateSummary() {
  const visible = visibleVehicles();
  if (ui.count) ui.count.textContent = visible.length.toLocaleString();
}

function updateMapData(vehicles, animate = true) {
  if (!state.sourceReady) return;
  const source = map.getSource('vehicles');
  const next = featureCollection(vehicles);
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!animate || reduceMotion || state.coordinatesById.size === 0) {
    source.setData(next);
    state.coordinatesById = new Map(vehicles.map((vehicle) => [String(vehicle.id), [vehicle.longitude, vehicle.latitude]]));
    return;
  }

  const oldById = state.coordinatesById;
  const nextById = new Map(vehicles.map((vehicle) => [String(vehicle.id), [vehicle.longitude, vehicle.latitude]]));
  const started = performance.now();
  const duration = 1_400;

  function frame(now) {
    const progress = Math.min(1, (now - started) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    const animated = {
      type: 'FeatureCollection',
      features: vehicles.map((vehicle) => {
        const end = [vehicle.longitude, vehicle.latitude];
        const start = oldById.get(String(vehicle.id)) || end;
        return asFeature(vehicle, [
          start[0] + (end[0] - start[0]) * eased,
          start[1] + (end[1] - start[1]) * eased
        ]);
      })
    };
    source.setData(animated);
    if (progress < 1) requestAnimationFrame(frame);
    else state.coordinatesById = nextById;
  }
  requestAnimationFrame(frame);
}

function friendlyTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'just now';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(date);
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
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  ui.cityDate.textContent = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', weekday: 'long', month: 'long', day: 'numeric'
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

async function loadVehicles({ manual = false } = {}) {
  ui.errorCard.hidden = true;
  try {
    const response = await fetch('/api/vehicles', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The vehicle feed is unavailable.');
    state.payload = data;
    updateMapData(data.vehicles, !manual);
    updateSummary();
    ui.freshness.textContent = `Positions recorded ${friendlyTime(data.generatedAt)}. Next check in 75 seconds.`;
  } catch (error) {
    ui.errorMessage.textContent = error.message;
    ui.errorCard.hidden = false;
  } finally {
    state.nextRefreshAt = Date.now() + REFRESH_MS;
    clearTimeout(state.timer);
    state.timer = setTimeout(loadVehicles, REFRESH_MS);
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

  const fadeIn = state.loopResetPerformance
    ? clamp((now - state.loopResetPerformance) / PLAYBACK_FADE_MS, 0, 1)
    : 1;
  const remainingRealTime = (latestTime - targetTime) / PLAYBACK_RATE;
  const fadeOut = clamp(remainingRealTime / PLAYBACK_FADE_MS, 0, 1);
  const loopOpacity = Math.min(fadeIn, fadeOut);
  const vehicles = frame.vehicles.map((vehicle) => ({
    ...vehicle,
    opacity: (vehicle.opacity ?? 1) * loopOpacity
  }));

  map.getSource('vehicles').setData(featureCollection(vehicles));
  state.payload = { ...(state.payload || {}), vehicles };
  if (ui.count) ui.count.textContent = frame.vehicles.length.toLocaleString();
  artFrame.dataset.motion = 'playing';
  artFrame.dataset.motionRate = String(PLAYBACK_RATE);
  artFrame.dataset.motionProgress = frame.progress.toFixed(4);

  const captionSecond = Math.floor(targetTime / 1000);
  if (captionSecond !== state.lastCaptionSecond) {
    state.lastCaptionSecond = captionSecond;
    ui.freshness.textContent = `Motion Replay ${friendlyTime(targetTime)}. Recent positions played at 8× speed. Data is fetched every 75 seconds.${PUBLISHING_NOTE}`;
  }
}

async function loadPlayback() {
  ui.errorCard.hidden = true;
  let nextPoll = PLAYBACK_POLL_MS;
  try {
    const response = await fetch(PLAYBACK_URL, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The motion feed is unavailable.');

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
      if (latest) {
        updateMapData(latest.vehicles, false);
        updateSummary();
      }
      ui.freshness.textContent = 'Latest positions shown · preparing the 2-minute motion buffer…';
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

loadCityContext();
setInterval(loadCityContext, WEATHER_REFRESH_MS);

function showVehiclePopup(event) {
  const feature = event.features?.[0];
  if (!feature) return;
  const vehicle = feature.properties;
  const route = vehicle.route || 'Muni';
  const details = [vehicle.direction, vehicle.destination].filter(Boolean).join(' · ');
  const html = `
    <div class="popup-route">
      <span class="route-chip" style="background:${routeColor(route)}">${escapeHtml(route)}</span>
      <span class="popup-title">${escapeHtml(vehicle.routeName || `Route ${route}`)}</span>
    </div>
    ${details ? `<p class="popup-detail">${escapeHtml(details)}</p>` : ''}
    <p class="popup-detail">Vehicle ${escapeHtml(vehicle.id)} · updated ${escapeHtml(friendlyTime(vehicle.recordedAt))}</p>`;
  new maplibregl.Popup({ offset: 14, closeButton: true })
    .setLngLat(feature.geometry.coordinates)
    .setHTML(html)
    .addTo(map);
}

map.on('click', 'vehicle-marker', showVehiclePopup);
map.on('mouseenter', 'vehicle-marker', () => { map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'vehicle-marker', () => { map.getCanvas().style.cursor = ''; });

document.querySelectorAll('[data-mode]').forEach((button) => {
  button.addEventListener('click', () => {
    state.mode = button.dataset.mode;
    document.querySelectorAll('[data-mode]').forEach((item) => item.classList.toggle('active', item === button));
    applyVehicleFilter();
  });
});

document.querySelectorAll('[data-basemap]').forEach((button) => {
  button.addEventListener('click', () => {
    state.basemap = button.dataset.basemap;
    map.setLayoutProperty('satellite', 'visibility', state.basemap === 'satellite' ? 'visible' : 'none');
    map.setLayoutProperty('dark', 'visibility', state.basemap === 'dark' ? 'visible' : 'none');
    document.querySelectorAll('[data-basemap]').forEach((item) => item.classList.toggle('active', item === button));
  });
});

ui.sound.addEventListener('click', () => {
  const soundOn = ui.sound.getAttribute('aria-pressed') !== 'true';
  const label = soundOn ? 'sound on' : 'sound off';
  ui.sound.setAttribute('aria-pressed', String(soundOn));
  ui.sound.setAttribute('aria-label', label);
  ui.sound.dataset.tip = label;
});

document.querySelector('#sf-zoom-in').addEventListener('click', () => map.zoomIn({ duration: 650 }));
document.querySelector('#sf-zoom-out').addEventListener('click', () => map.zoomOut({ duration: 650 }));
