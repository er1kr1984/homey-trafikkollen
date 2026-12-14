'use strict';

const test = require('node:test');
const assert = require('node:assert');
const F = require('../lib/flow');

const NOW = Date.parse('2026-11-12T16:25:30+01:00');
const lane = (id, side, lane, speed, flow, lon, lat, time = '2026-11-12T16:25:00.000+01:00', q = 'good') => ({
  SiteId: id, MeasurementSide: side, SpecificLane: `lane${lane}`, AverageVehicleSpeed: speed, VehicleFlowRate: flow,
  MeasurementTime: time, DataQuality: q, Geometry: { WGS84: `POINT (${lon} ${lat})` },
});

// two carriageways with known sides 15 m apart, plus an unnamed pair 2 km away, plus a dead lane
const ROWS = [
  lane(1717, 'westBound', 1, 74.4, 1080, 13.144332, 55.65917),
  lane(1718, 'westBound', 2, 87.3, 2040, 13.144348, 55.659157),
  lane(1720, 'eastBound', 1, 98.7, 1080, 13.144447, 55.659077),
  lane(1719, 'eastBound', 2, 112.0, 1440, 13.144431, 55.65909),
  lane(40, 'unknown', 1, 65.6, 1500, 13.17, 55.67),
  lane(41, 'unknown', 2, 66, 60, 13.17001, 55.67001),
  lane(50, 'unknown', 1, 40, 900, 13.1704, 55.6703),
  lane(99, 'unknown', 1, 80, 600, 13.1705, 55.6704, '2026-11-12T13:00:00.000+01:00'),
];

test('lanes are grouped into carriageways and sites, dead lanes dropped', () => {
  const cws = F.carriageways(ROWS, NOW);
  assert.strictEqual(cws.length, 4);
  const west = cws.find((c) => c.side === 'westBound');
  assert.deepStrictEqual(west.siteIds, [1717, 1718]);
  assert.deepStrictEqual(west.lanes.map((l) => l.lane), [1, 2]);
  assert.strictEqual(west.known, true);
  assert.ok(!cws.some((c) => c.siteIds.includes(99)), 'a lane silent for hours is left out');
  const sites = F.sites(cws, { lat: 55.6592, lon: 13.1443 });
  assert.strictEqual(sites.length, 2);
  assert.strictEqual(sites[0].carriageways.length, 2);
  assert.deepStrictEqual(sites[0].carriageways.map((c) => c.side), ['eastBound', 'westBound']);
  assert.ok(sites[0].km < sites[1].km);
  assert.strictEqual(sites[1].carriageways.length, 2, 'the unnamed carriageways 40 m apart are one site');
});

test('unnamed carriageways at the same spot are split by repeated lane numbers', () => {
  const rows = [
    lane(1, 'unknown', 1, 50, 600, 18.0, 59.4), lane(2, 'unknown', 2, 55, 600, 18.0, 59.4),
    lane(3, 'unknown', 1, 90, 600, 18.0001, 59.4), lane(4, 'unknown', 2, 95, 600, 18.0001, 59.4),
    lane(5, 'southBound', 1, 80, 600, 18.01, 59.41), lane(6, 'southBound', 1, 82, 600, 18.0101, 59.41),
  ];
  const cws = F.carriageways(rows, NOW);
  assert.deepStrictEqual(cws.map((c) => c.siteIds), [[1, 2], [3, 4], [5, 6]]);
});

test('summary: traffic-weighted speed, slowest lane, total flow', () => {
  const r = F.summarize(ROWS.slice(0, 2), NOW);
  assert.strictEqual(r.speed, Math.round((74.4 * 1080 + 87.3 * 2040) / 3120));
  assert.strictEqual(r.slowest, 74);
  assert.strictEqual(r.flow, 3120);
  assert.strictEqual(r.lanes, 2);
  assert.strictEqual(r.bad, false);
  assert.strictEqual(r.measured, Date.parse('2026-11-12T16:25:00+01:00'));
});

test('summary: no vehicles gives no speed, stale lanes give no lanes, all-bad is flagged', () => {
  assert.strictEqual(F.summarize([lane(1, 'unknown', 1, 0, 0, 13, 55)], NOW).speed, null);
  assert.strictEqual(F.summarize([ROWS[7]], NOW).lanes, 0);
  assert.strictEqual(F.summarize([lane(1, 'unknown', 1, 50, 60, 13, 55, undefined, 'bad')], NOW).bad, true);
});

test('congestion turns on after the set minutes below the limit and off after the same above limit + 5', () => {
  const at = (min, speed) => ({ speed, measured: NOW + min * 60000 });
  const opt = { below: 50, minutes: 3 };
  let st = {}; let r;
  r = F.congestion(st, at(0, 40), opt); st = r.state; assert.strictEqual(r.changed, false);
  r = F.congestion(st, at(1, 80), opt); st = r.state; assert.strictEqual(st.lowFrom, null, 'one fast minute resets');
  r = F.congestion(st, at(2, 40), opt); st = r.state;
  r = F.congestion(st, at(3, null), opt); st = r.state; assert.strictEqual(r.changed, false, 'no traffic keeps state');
  r = F.congestion(st, at(4, 30), opt); st = r.state;
  assert.strictEqual(r.changed, true); assert.strictEqual(st.on, true);
  assert.strictEqual(st.since, NOW + 1 * 60000);
  r = F.congestion(st, at(5, 52), opt); st = r.state; assert.strictEqual(st.on, true, 'just above the limit is not enough');
  r = F.congestion(st, at(6, 60), opt); st = r.state;
  r = F.congestion(st, at(8, 70), opt); st = r.state;
  assert.strictEqual(r.changed, true); assert.strictEqual(st.on, false);
  assert.strictEqual(st.since, NOW + 5 * 60000);
});

test('device: values, congestion started/ended triggers with duration, warning when the sensor goes quiet', async () => {
  const Module = require('module');
  class FakeDevice {
    constructor() { this._caps = {}; this._store = { siteIds: [1, 2] }; this._s = { congestion_below: 50, congestion_minutes: 2, poll_minutes: 1 }; this.trig = []; this.warn = null; }
    getSettings() { return this._s; } getSetting(k) { return this._s[k]; } async setSettings(o) { Object.assign(this._s, o); }
    getStoreValue(k) { return this._store[k]; } async setStoreValue(k, v) { this._store[k] = v; } getName() { return 'E4 Kista'; }
    getCapabilityValue(c) { return this._caps[c] ?? null; } async setCapabilityValue(c, v) { this._caps[c] = v; }
    getAvailable() { return true; } async setAvailable() {} async setUnavailable() {}
    async setWarning(m) { this.warn = m; } async unsetWarning() { this.warn = null; } log() {} error() {}
  }
  const orig = Module._load;
  Module._load = function (r, ...a) { return r === 'homey' ? { Device: FakeDevice, Driver: class {}, App: class {} } : orig.call(this, r, ...a); };
  const tv = require('../lib/trafikverket');
  const Device = require('../drivers/flow/device');
  Module._load = orig;
  let clock = NOW; const realNow = Date.now; Date.now = () => clock;
  let speed = 90;
  tv.flowLanes = async () => [1, 2].map((id) => lane(id, 'unknown', id, speed, 1200, 18, 59.4, new Date(clock - 30000).toISOString()));
  const fill = (k, v = {}) => k.replace(/{{\s*(\w+)\s*}}/g, (_, n) => v[n]);
  const dev = new Device();
  dev.homey = {
    settings: { get: () => 'KEY' }, __: (k) => k, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0,
    app: { t: (k, v) => fill({ 'flowSensor.jamText': 'Congestion at {{name}}: {{speed}} km/h', 'flowSensor.clearText': '{{name}} {{speed}} after {{minutes}}' }[k] || k, v), friendly: (e) => e.message },
    flow: { getDeviceTriggerCard: (id) => ({ trigger: async (d, tok) => d.trig.push([id, tok]) }) },
  };
  try {
    await dev.onInit(); await new Promise((r) => setImmediate(r));
    assert.strictEqual(dev._caps.flow_speed, 90); assert.strictEqual(dev._caps.flow_rate, 2400);
    const step = async (min, v) => { clock = NOW + min * 60000; speed = v; await dev.tick(); };
    await step(1, 30); await step(2, 30); await step(3, 30);
    const started = dev.trig.find((t) => t[0] === 'congestion_started');
    assert.ok(started); assert.strictEqual(started[1].text, 'Congestion at E4 Kista: 30 km/h');
    assert.strictEqual(dev._caps.alarm_congestion, true);
    await step(13, 80); await step(14, 80);
    const ended = dev.trig.find((t) => t[0] === 'congestion_ended');
    assert.ok(ended); assert.strictEqual(ended[1].minutes, 12);
    assert.strictEqual(dev._caps.alarm_congestion, false);
    tv.flowLanes = async () => [];
    await step(20, 80);
    assert.strictEqual(dev.warn, 'flowSensor.noData');
    assert.strictEqual(dev._caps.flow_speed, 80, 'keeps the last value');
  } finally { Date.now = realNow; }
});
