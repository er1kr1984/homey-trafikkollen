'use strict';

const Homey = require('homey');
const tv = require('../../lib/trafikverket');
const F = require('../../lib/flow');

const TICK_MS = 30 * 1000;

class FlowDevice extends Homey.Device {

  async onInit() {
    this.siteIds = this.getStoreValue('siteIds') || [];
    this.jam = this.getStoreValue('congestion') || { on: this.getCapabilityValue('alarm_congestion') === true };
    this.lastFetch = 0; this.lastOk = 0; this.reading = null;
    await this.setSettings({ sensor_info: this.describeLanes() }).catch((e) => this.error('sensor_info:', e.message));
    this.tick().catch((e) => this.error('first tick failed:', e.message));
    this.timer = this.homey.setInterval(() => this.tick().catch((e) => this.error('tick failed:', e.message)), TICK_MS);
  }

  onDeleted() { if (this.timer) this.homey.clearInterval(this.timer); }

  async onSettings() {
    this.lastFetch = 0;
    this.homey.setTimeout(() => this.tick().catch((e) => this.error(e.message)), 500);
  }

  describeLanes() {
    const label = this.getStoreValue('label');
    const n = this.siteIds.length;
    return `${label ? `${label} · ` : ''}${this.homey.app.t(n === 1 ? 'flowSensor.oneLane' : 'flowSensor.lanes', { n })} (${this.siteIds.join(', ')})`;
  }

  async refresh() { this.lastFetch = 0; await this.tick(); }

  async tick() {
    const every = Math.max(1, this.getSetting('poll_minutes') || 2) * 60000;
    if (Date.now() - this.lastFetch < every - 5000) return;
    this.lastFetch = Date.now();
    const key = this.homey.settings.get('trafikverket_key');
    let rows;
    try {
      rows = await tv.flowLanes(key, { ids: this.siteIds });
    } catch (e) {
      this.error('fetch failed:', e.message);
      if (e.auth || !key) await this.setUnavailable(this.homey.app.friendly(e)).catch(() => {});
      else if (Date.now() - (this.lastOk || 0) > 15 * 60000) await this.setWarning?.(this.homey.app.t('errors.unreachable', { msg: e.message })).catch(() => {});
      return;
    }
    this.lastOk = Date.now();
    if (!this.getAvailable()) await this.setAvailable().catch(() => {});
    await this.update(F.summarize(rows));
  }

  async update(r) {
    this.reading = r;
    if (!r.lanes) {
      // nothing measured for an hour: sensor out of order or removed. Keep the last values, say so.
      await this.setWarning?.(this.homey.__('flowSensor.noData')).catch(() => {});
      return;
    }
    if (r.bad) await this.setWarning?.(this.homey.__('flowSensor.badData')).catch(() => {});
    else await this.unsetWarning?.().catch(() => {});

    const before = this.getCapabilityValue('flow_speed');
    await this.set('flow_speed', r.speed);
    await this.set('flow_slowest', r.slowest);
    await this.set('flow_rate', r.flow);
    if (r.speed !== null && r.speed !== before) {
      await this.trigger('flow_speed_changed', { speed: r.speed, flow: r.flow, slowest: r.slowest ?? r.speed });
    }

    const s = this.getSettings();
    const { state, changed } = F.congestion(this.jam, r, { below: s.congestion_below || 50, minutes: s.congestion_minutes || 3 });
    this.jam = state;
    await this.setStoreValue('congestion', state).catch(() => {});
    await this.set('alarm_congestion', state.on);
    if (changed && state.on) {
      await this.trigger('congestion_started', {
        speed: r.speed, flow: r.flow,
        text: this.homey.app.t('flowSensor.jamText', { name: this.getName(), speed: r.speed }),
      });
    } else if (changed) {
      const startedAt = this.getStoreValue('jamStartedAt');
      const minutes = startedAt ? Math.max(0, Math.round((state.since - startedAt) / 60000)) : 0;
      await this.trigger('congestion_ended', {
        speed: r.speed, minutes,
        text: this.homey.app.t('flowSensor.clearText', { name: this.getName(), speed: r.speed, minutes }),
      });
    }
    if (changed) await this.setStoreValue('jamStartedAt', state.on ? state.since : null).catch(() => {});
  }

  async trigger(id, tokens) {
    this.log('trigger', id, JSON.stringify(tokens));
    await this.homey.flow.getDeviceTriggerCard(id).trigger(this, tokens).catch((e) => this.error(`trigger ${id}:`, e.message));
  }

  async set(cap, value) {
    if (this.getCapabilityValue(cap) !== value) await this.setCapabilityValue(cap, value).catch((e) => this.error(cap, e.message));
  }
}

module.exports = FlowDevice;
