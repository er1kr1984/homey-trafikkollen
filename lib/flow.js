'use strict';

// Traffic flow sensors (Trafikverket TrafficFlow): every lane is its own SiteId, measured each minute.
// Pure helpers: group lanes into carriageways and sensor sites, summarise readings, congestion state.

const { parsePoint, distanceKm } = require('./trafikverket');

const STALE_MS = 60 * 60 * 1000; // a lane with no measurement for an hour is treated as out of order
const DIRECTIONS = ['northBound', 'northEastBound', 'eastBound', 'southEastBound', 'southBound', 'southWestBound', 'westBound', 'northWestBound'];

const laneNo = (r) => Number((/(\d+)/.exec(r.SpecificLane || '') || [])[1]) || null;
const timeOf = (r) => { const t = Date.parse(r.MeasurementTime || ''); return Number.isFinite(t) ? t : 0; };

/**
 * Lanes -> carriageways: same MeasurementSide within 40 m. Lanes not measured for an hour are left out.
 * [{ side, known, lat, lon, siteIds, lanes: [{ id, lane, speed, flow }], speed, flow, measured }]
 */
function carriageways(rows, now = Date.now()) {
  const out = [];
  for (const r of rows) {
    if (r.Deleted || now - timeOf(r) > STALE_MS) continue;
    const p = parsePoint(r.Geometry && r.Geometry.WGS84);
    if (!p) continue;
    const side = r.MeasurementSide || 'unknown';
    // Without a direction, both carriageways can sit within 40 m; a carriageway never has the same lane twice,
    // so a repeated lane number means it's the other carriageway. (With a known direction, merge them.)
    const n = laneNo(r);
    let g = out.find((x) => x.side === side && distanceKm(x, p) < 0.04
      && (side !== 'unknown' || n === null || !x.rows.some((y) => laneNo(y) === n)));
    if (!g) out.push(g = { side, known: DIRECTIONS.includes(side), lat: p.lat, lon: p.lon, rows: [] });
    g.rows.push(r);
  }
  return out.map(({ rows: lanes, ...g }) => {
    const s = summarize(lanes, now);
    return {
      ...g, lat: +g.lat.toFixed(5), lon: +g.lon.toFixed(5),
      siteIds: lanes.map((r) => r.SiteId).sort((a, b) => a - b),
      lanes: lanes.map((r) => ({ id: r.SiteId, lane: laneNo(r), speed: Math.round(r.AverageVehicleSpeed || 0), flow: r.VehicleFlowRate || 0 }))
        .sort((a, b) => (a.lane ?? 99) - (b.lane ?? 99)),
      speed: s.speed, flow: s.flow, measured: s.measured,
    };
  });
}

/**
 * Carriageways -> sensor sites (within 300 m of each other), nearest to `from` first.
 * [{ lat, lon, km, carriageways }]
 */
function sites(cws, from = null) {
  const out = [];
  for (const c of cws) {
    let s = out.find((x) => distanceKm(x, c) < 0.3);
    if (!s) out.push(s = { lat: c.lat, lon: c.lon, carriageways: [] });
    s.carriageways.push(c);
  }
  for (const s of out) {
    s.km = from ? +distanceKm(from, s).toFixed(1) : null;
    // known directions first (in compass order), then the unnamed carriageways
    s.carriageways.sort((a, b) => (a.known ? DIRECTIONS.indexOf(a.side) : 99) - (b.known ? DIRECTIONS.indexOf(b.side) : 99) || a.siteIds[0] - b.siteIds[0]);
  }
  return out.sort((a, b) => (a.km ?? 0) - (b.km ?? 0));
}

/**
 * One reading for a device: { speed (km/h, weighted by traffic), slowest (km/h), flow (vehicles/h), lanes, measured (ms), bad }
 * speed/slowest are null when no lane saw any vehicle.
 */
function summarize(rows, now = Date.now()) {
  const fresh = rows.filter((r) => !r.Deleted && now - timeOf(r) <= STALE_MS);
  const moving = fresh.filter((r) => r.AverageVehicleSpeed > 0);
  const flow = fresh.reduce((n, r) => n + (r.VehicleFlowRate || 0), 0);
  const wFlow = moving.reduce((n, r) => n + (r.VehicleFlowRate || 0), 0);
  const speed = !moving.length ? null : wFlow
    ? moving.reduce((n, r) => n + r.AverageVehicleSpeed * (r.VehicleFlowRate || 0), 0) / wFlow
    : moving.reduce((n, r) => n + r.AverageVehicleSpeed, 0) / moving.length;
  const times = fresh.map(timeOf).filter(Boolean);
  return {
    speed: speed === null ? null : Math.round(speed),
    slowest: moving.length ? Math.round(Math.min(...moving.map((r) => r.AverageVehicleSpeed))) : null,
    flow,
    lanes: fresh.length,
    measured: times.length ? Math.max(...times) : null,
    bad: fresh.length > 0 && fresh.every((r) => r.DataQuality && r.DataQuality !== 'good'),
  };
}

/**
 * Congestion with a delay both ways so a single slow minute doesn't flip it:
 * on after the speed has been below `below` km/h for `minutes` minutes, off after it has been at least
 * `below` + 5 km/h for the same time. state: { on, since, lowFrom, highFrom }. Returns { state, changed }.
 * Readings without a speed (no traffic) keep the current state.
 */
function congestion(state, reading, { below = 50, minutes = 3 } = {}) {
  const s = { on: false, since: null, lowFrom: null, highFrom: null, ...state };
  const t = reading && reading.measured;
  if (!reading || reading.speed === null || !t) return { state: s, changed: false };
  const need = Math.max(1, minutes) * 60000;
  // a reading covers the minute before its time stamp, hence + 60 s
  if (reading.speed < below) { if (s.lowFrom === null) s.lowFrom = t - 60000; s.highFrom = null; } else s.lowFrom = null;
  if (reading.speed >= below + 5) { if (s.highFrom === null) s.highFrom = t - 60000; } else s.highFrom = null;
  if (!s.on && s.lowFrom !== null && t - s.lowFrom >= need) return { state: { ...s, on: true, since: s.lowFrom }, changed: true };
  if (s.on && s.highFrom !== null && t - s.highFrom >= need) return { state: { ...s, on: false, since: s.highFrom }, changed: true };
  return { state: s, changed: false };
}

module.exports = { carriageways, sites, summarize, congestion, DIRECTIONS, STALE_MS };
