'use strict';

const crypto = require('crypto');
const Homey = require('homey');
const tv = require('../../lib/trafikverket');
const F = require('../../lib/flow');
const geo = require('../../lib/geo');

const SEARCH_KM = [10, 60]; // try nearby first, then wider (sensors exist mainly around Stockholm and Göteborg)
const MAX_SITES = 40;

class FlowDriver extends Homey.Driver {

  async onInit() {
    this.homey.flow.getConditionCard('flow_is_congested')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('alarm_congestion') === true);
    this.homey.flow.getConditionCard('flow_speed_below')
      .registerRunListener(async ({ device, speed }) => {
        const v = device.getCapabilityValue('flow_speed');
        return v !== null && v !== undefined && v < Number(speed);
      });
  }

  async onPair(session) {
    const key = () => this.homey.settings.get('trafikverket_key');
    session.setHandler('start', async () => {
      let home = null;
      try {
        const lat = this.homey.geolocation.getLatitude(); const lon = this.homey.geolocation.getLongitude();
        if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) home = { lat, lon };
      } catch (e) { /* no location set */ }
      return { hasKey: !!key(), home };
    });
    session.setHandler('geocode', async (q) => geo.geocode(String(q || '')));
    session.setHandler('sites', async ({ lat, lon }) => this.findSites(key(), +lat, +lon));
    session.setHandler('create', async ({ name, siteIds, lat, lon, label }) => {
      const ids = [...new Set((siteIds || []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
      if (!ids.length) throw new Error(this.homey.__('flowSensor.pickLanes'));
      return {
        name: String(name || '').trim() || this.homey.app.t('flowSensor.defaultName', { id: ids[0] }),
        data: { id: `flow:${ids.join(',')}`, uid: crypto.randomUUID().slice(0, 8) },
        store: { siteIds: ids, lat: +lat, lon: +lon, label: String(label || '') },
      };
    });
  }

  /** Sensor sites near a point, each with a name (nearest traffic camera) and its carriageways. */
  async findSites(key, lat, lon) {
    if (!key) throw new Error(this.homey.__('flowSensor.noKey'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(this.homey.__('flowSensor.noPlace'));
    const from = { lat, lon };
    let list = []; let km = 0;
    for (km of SEARCH_KM) {
      list = F.sites(F.carriageways(await tv.flowLanes(key, { lon, lat, meters: km * 1000 })), from);
      if (list.length) break;
    }
    list = list.slice(0, MAX_SITES);
    const cams = await tv.allCameras(key).catch(() => []);
    for (const s of list) {
      let best = null;
      for (const c of cams) {
        if (!c.point) continue;
        const d = tv.distanceKm(s, c.point);
        if (d < 2 && (!best || d < best.d)) best = { d, name: c.name };
      }
      s.name = best ? best.name : null;
    }
    return { km, sites: list };
  }
}

module.exports = FlowDriver;
