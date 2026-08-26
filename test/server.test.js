const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanRoute,
  createCtaPlaybackPayload,
  createNycPlaybackPayload,
  createPlaybackPayload,
  estimateNycTripPosition,
  normalizeCtaPayload,
  normalizePayload,
  pruneSnapshotHistory
} = require('../server');

test('cleanRoute removes an agency prefix', () => {
  assert.equal(cleanRoute('SF:N'), 'N');
  assert.equal(cleanRoute(null), '');
});

test('normalizePayload creates a small client-safe vehicle record', () => {
  const payload = {
    Siri: {
      ServiceDelivery: {
        ResponseTimestamp: '2026-08-25T20:25:49Z',
        VehicleMonitoringDelivery: {
          VehicleActivity: [{
            RecordedAtTime: '2026-08-25T20:25:42Z',
            MonitoredVehicleJourney: {
              LineRef: 'N',
              PublishedLineName: 'JUDAH',
              DestinationName: 'Ocean Beach',
              VehicleRef: '1234',
              VehicleLocation: { Longitude: '-122.45', Latitude: '37.76' }
            }
          }]
        }
      }
    }
  };

  const result = normalizePayload(payload);
  assert.equal(result.count, 1);
  assert.deepEqual(result.vehicles[0], {
    id: '1234',
    route: 'N',
    routeName: 'JUDAH',
    direction: '',
    destination: 'Ocean Beach',
    origin: '',
    longitude: -122.45,
    latitude: 37.76,
    bearing: 0,
    occupancy: '',
    recordedAt: '2026-08-25T20:25:42Z'
  });
});

test('pruneSnapshotHistory keeps only the rolling five-minute window', () => {
  const now = Date.parse('2026-08-25T21:00:00Z');
  const history = [
    { fetchedAt: '2026-08-25T20:54:59Z' },
    { fetchedAt: '2026-08-25T20:55:00Z' },
    { fetchedAt: '2026-08-25T20:59:00Z' }
  ];
  assert.deepEqual(pruneSnapshotHistory(history, now), [
    { fetchedAt: '2026-08-25T20:55:00Z' },
    { fetchedAt: '2026-08-25T20:59:00Z' }
  ]);
});

test('createPlaybackPayload becomes ready when snapshots surround the delayed time', () => {
  const now = Date.parse('2026-08-25T21:02:00Z');
  const payload = createPlaybackPayload([
    { fetchedAt: '2026-08-25T20:59:30Z', vehicles: [] },
    { fetchedAt: '2026-08-25T21:00:45Z', vehicles: [] }
  ], now);

  assert.equal(payload.delayMs, 120_000);
  assert.equal(payload.playbackAt, '2026-08-25T21:00:00.000Z');
  assert.equal(payload.ready, true);
  assert.equal(payload.snapshotCount, 2);
});

test('createPlaybackPayload reports that a new buffer is not ready', () => {
  const now = Date.parse('2026-08-25T21:02:00Z');
  const payload = createPlaybackPayload([
    { fetchedAt: '2026-08-25T21:01:15Z', vehicles: [] }
  ], now);

  assert.equal(payload.ready, false);
});

test('createPlaybackPayload includes only the rail vehicles used by the artwork', () => {
  const now = Date.parse('2026-08-25T21:02:00Z');
  const payload = createPlaybackPayload([
    {
      fetchedAt: '2026-08-25T21:00:00Z',
      vehicles: [{ id: 'n', route: 'N' }, { id: 'bus', route: '38' }]
    },
    {
      fetchedAt: '2026-08-25T21:00:45Z',
      vehicles: [{ id: 'l', route: 'L' }, { id: 'bus', route: '49' }]
    }
  ], now);

  assert.deepEqual(payload.snapshots.map((snapshot) => snapshot.vehicles), [
    [{ id: 'n', route: 'N' }],
    [{ id: 'l', route: 'L' }]
  ]);
});

const nycStops = new Map([
  ['A01N', { name: 'First Station', longitude: -74, latitude: 40.7 }],
  ['A02N', { name: 'Second Station', longitude: -73.9, latitude: 40.8 }]
]);

test('estimateNycTripPosition holds a train at a station during dwell time', () => {
  const result = estimateNycTripPosition({
    stopTimeUpdate: [{
      stopId: 'A01N',
      arrival: { time: 100 },
      departure: { time: 120 }
    }]
  }, nycStops, 110);

  assert.equal(result.fromStop, 'First Station');
  assert.equal(result.toStop, 'First Station');
  assert.equal(result.longitude, -74);
});

test('estimateNycTripPosition interpolates halfway between consecutive stations', () => {
  const result = estimateNycTripPosition({
    stopTimeUpdate: [
      { stopId: 'A01N', departure: { time: 100 } },
      { stopId: 'A02N', arrival: { time: 200 } }
    ]
  }, nycStops, 150);

  assert.equal(result.progress, 0.5);
  assert.equal(result.longitude, -73.95);
  assert.equal(result.latitude, 40.75);
  assert.equal(result.fromStop, 'First Station');
  assert.equal(result.toStop, 'Second Station');
});

test('estimateNycTripPosition excludes a trip after its final stop', () => {
  const result = estimateNycTripPosition({
    stopTimeUpdate: [{ stopId: 'A02N', arrival: { time: 100 } }]
  }, nycStops, 150);
  assert.equal(result, null);
});

test('createNycPlaybackPayload uses the same two-minute replay delay', () => {
  const now = Date.parse('2026-08-25T21:02:00Z');
  const result = createNycPlaybackPayload([
    { fetchedAt: '2026-08-25T20:59:30Z', vehicles: [] },
    { fetchedAt: '2026-08-25T21:00:30Z', vehicles: [] }
  ], now);
  assert.equal(result.ready, true);
  assert.equal(result.delayMs, 120_000);
});

test('normalizeCtaPayload creates train records for every CTA route group', () => {
  const result = normalizeCtaPayload({
    ctatt: {
      errCd: '0',
      route: [{
        '@name': 'red',
        train: [{
          rn: '827', destNm: 'Howard', trDr: '1', nextStaNm: 'Roosevelt',
          lat: '41.86579', lon: '-87.62736', heading: '358', isDly: '0'
        }]
      }]
    }
  }, '2026-08-25T21:00:00.000Z');

  assert.equal(result.count, 1);
  assert.deepEqual(result.vehicles[0], {
    id: 'cta:827',
    route: 'red',
    routeName: 'Red',
    direction: '1',
    destination: 'Howard',
    origin: '',
    nextStation: 'Roosevelt',
    longitude: -87.62736,
    latitude: 41.86579,
    bearing: 358,
    occupancy: '',
    recordedAt: '2026-08-25T21:00:00.000Z',
    delayed: false
  });
});

test('normalizeCtaPayload rejects CTA API errors', () => {
  assert.throws(() => normalizeCtaPayload({
    ctatt: { errCd: '101', errNm: 'Invalid API key.' }
  }), /Invalid API key/);
});

test('createCtaPlaybackPayload uses the same two-minute replay delay', () => {
  const now = Date.parse('2026-08-25T21:02:00Z');
  const result = createCtaPlaybackPayload([
    { fetchedAt: '2026-08-25T20:59:30Z', vehicles: [] },
    { fetchedAt: '2026-08-25T21:00:30Z', vehicles: [] }
  ], now);
  assert.equal(result.ready, true);
  assert.equal(result.delayMs, 120_000);
});
