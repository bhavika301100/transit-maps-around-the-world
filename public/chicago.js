import * as maplibregl from 'https://unpkg.com/maplibre-gl@6.0.0/dist/maplibre-gl.mjs';

const PLAYBACK_POLL_MS = 15_000;
const PLAYBACK_RATE = 8;
const PLAYBACK_LOOP_MS = 2 * 60_000;
const PLAYBACK_FADE_MS = 700;
const STATIC_MODE = window.TRANSIT_STATIC_MODE === true;
const PLAYBACK_URL = STATIC_MODE ? './data/chicago-playback.json' : '/api/chicago/playback';
const PUBLISHING_NOTE = STATIC_MODE ? ' Replay dataset refreshes every 5 minutes.' : '';
const WEATHER_REFRESH_MS = 10 * 60_000;
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=41.8781&longitude=-87.6298&current=temperature_2m,weather_code,is_day&temperature_unit=fahrenheit&timezone=America%2FChicago';
const ROUTE_STACK_ORDER = ['blue', 'brn', 'g', 'org', 'pink', 'p', 'y', 'red'];
const ROUTE_COLORS = {
  red: '#C60C30', blue: '#00A1DE', brn: '#62361B', g: '#009B3A',
  org: '#F9461C', p: '#522398', pink: '#E27EA6', y: '#F9E300'
};
const ROUTE_LABELS = {
  red: 'R', blue: 'B', brn: 'Br', g: 'G', org: 'O', p: 'P', pink: 'Pk', y: 'Y'
};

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
  freshness: document.querySelector('#chicago-freshness-text'),
  errorCard: document.querySelector('#chicago-error-card'),
  errorMessage: document.querySelector('#chicago-error-message'),
  sound: document.querySelector('.chicago-sound'),
  cityDate: document.querySelector('#chicago-city-date'),
  cityWeather: document.querySelector('#chicago-city-weather')
};

const artFrame = document.querySelector('#chicago-art-frame');
const map = new maplibregl.Map({
  container: 'chicago-map',
  bounds: [[-87.95, 41.62], [-87.52, 42.08]],
  fitBoundsOptions: { padding: 34 },
  minZoom: 8.5,
  maxZoom: 18,
  bearing: -6,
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

function routeLabel(route) {
  return ROUTE_LABELS[route] || String(route || '•').slice(0, 2);
}

function routeMarkerId(route) {
  return `chicago-route-marker-${String(route || 'default').toLowerCase()}`;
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

function interpolateBearing(start, end, progress) {
  const difference = ((end - start + 540) % 360) - 180;
  return (start + difference * progress + 360) % 360;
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
        bearing: interpolateBearing(start.bearing || 0, end.bearing || 0, progress),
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
  context.fillStyle = route === 'y' ? '#1e2832' : '#ffffff';
  context.font = `500 ${routeLabel(route).length > 1 ? 17 : 21}px "Geist Mono", monospace`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(routeLabel(route), center, center + 1);
  return context.getImageData(0, 0, size, size);
}

function addVehicleLayers() {
  map.addSource('chicago-vehicles', { type: 'geojson', data: featureCollection([]) });
  for (const route of ROUTE_STACK_ORDER) {
    map.addImage(routeMarkerId(route), createRouteMarker(route), { pixelRatio: 2 });
  }
  map.addLayer({
    id: 'chicago-vehicle-marker',
    type: 'symbol',
    source: 'chicago-vehicles',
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
  map.getSource('chicago-vehicles').setData(featureCollection(vehicles));
}

function friendlyTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'just now';
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: 'America/Chicago'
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
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  ui.cityDate.textContent = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric'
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
    ui.freshness.textContent = `Motion Replay ${friendlyTime(targetTime)}. Recent positions played at 8× speed. Data is fetched every 30 seconds.${PUBLISHING_NOTE}`;
  }
}

async function loadPlayback() {
  ui.errorCard.hidden = true;
  let nextPoll = PLAYBACK_POLL_MS;
  try {
    const response = await fetch(PLAYBACK_URL, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The CTA train feed is unavailable.');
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

map.on('click', 'chicago-vehicle-marker', (event) => {
  const feature = event.features?.[0];
  if (!feature) return;
  const vehicle = feature.properties;
  const details = [vehicle.destination && `toward ${vehicle.destination}`, vehicle.nextStation && `next: ${vehicle.nextStation}`]
    .filter(Boolean).join(' · ');
  new maplibregl.Popup({ offset: 14, closeButton: true })
    .setLngLat(feature.geometry.coordinates)
    .setHTML(`<strong>${escapeHtml(vehicle.routeName)} Line</strong>${details ? `<p>${escapeHtml(details)}</p>` : ''}`)
    .addTo(map);
});
map.on('mouseenter', 'chicago-vehicle-marker', () => { map.getCanvas().style.cursor = 'pointer'; });
map.on('mouseleave', 'chicago-vehicle-marker', () => { map.getCanvas().style.cursor = ''; });

ui.sound.addEventListener('click', () => {
  const soundOn = ui.sound.getAttribute('aria-pressed') !== 'true';
  const label = soundOn ? 'sound on' : 'sound off';
  ui.sound.setAttribute('aria-pressed', String(soundOn));
  ui.sound.setAttribute('aria-label', label);
  ui.sound.dataset.tip = label;
});

document.querySelector('#chicago-zoom-in').addEventListener('click', () => map.zoomIn({ duration: 650 }));
document.querySelector('#chicago-zoom-out').addEventListener('click', () => map.zoomOut({ duration: 650 }));

loadCityContext();
setInterval(loadCityContext, WEATHER_REFRESH_MS);
