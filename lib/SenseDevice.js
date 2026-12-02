'use strict';

const Homey = require('homey');
const { UnauthenticatedError } = require('sense-js-sdk');
const { createSdkLogger } = require('./sdk-logger');

const DEFAULT_REFRESH_MINUTES = 5;
const MINUTE = 60 * 1000;
const DURATION_TICK_MS = 5000;

// Shared plumbing for devices backed by a Sense monitor: session restore, the
// realtime websocket subscription, and periodic trend refreshes. Subclasses map
// the payloads onto their own capabilities.
class SenseDevice extends Homey.Device {
  async onInit() {
    this.monitorId = this.getStoreValue('monitorId');
    this.timezone = this.getStoreValue('timezone') || 'UTC';
    this.lastPower = {};

    const storedSession = this.getStoreValue('session');

    if (this.monitorId == null || !storedSession) {
      await this.setUnavailable('Sign-in data is missing. Remove this device and add it again.');
      return;
    }

    await this.ensureCapabilities();

    this.client = this.homey.app.acquireSenseClient(this.monitorId, storedSession, createSdkLogger(this));

    this.handleSessionChanged = this.handleSessionChanged.bind(this);
    this.handleRealtimeUpdate = this.handleRealtimeUpdate.bind(this);
    this.handleReconnectFailed = this.handleReconnectFailed.bind(this);
    this.client.emitter.on('sessionChanged', this.handleSessionChanged);
    this.client.emitter.on('realtimeUpdate', this.handleRealtimeUpdate);
    this.client.emitter.on('reconnectFailed', this.handleReconnectFailed);

    await this.connectRealtime();
    await this.refreshTrends();
    this.scheduleTrendsRefresh();

    this.durationTicker = this.homey.setInterval(() => this.onDurationTick(), DURATION_TICK_MS);

    this.log(`Monitor ${this.monitorId} initialized`);
  }

  // Subclasses map the live websocket payload onto capabilities.
  async onRealtimePower() {}

  // Subclasses map the daily trends response onto capabilities.
  async onTrends() {}

  // Subclasses fire their duration-based Flow triggers from here.
  onDurationTick() {}

  // State-change entries are opt-in per device: each event type has its own
  // checkbox setting, off by default. Devices paired before the setting
  // existed read it as undefined, which counts as off. Repair notices go
  // through the app instead and are always written.
  notifyTimeline(message, settingId) {
    if (this.getSetting(settingId) !== true) return;

    this.homey.notifications.createNotification({
      excerpt: `${this.getName()} ${message}`,
    }).catch((err) => this.error('Could not create Timeline notification:', err));
  }

  async onUninit() {
    await this.teardown();
  }

  async onDeleted() {
    await this.teardown();
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('energyRefreshMinutes')) {
      this.scheduleTrendsRefresh();
    }
  }

  // Homey neither adds nor removes capabilities on already-paired devices when
  // the manifest changes, so reconcile both directions on every start.
  async ensureCapabilities() {
    const declared = this.driver.manifest?.capabilities ?? [];

    for (const capability of declared) {
      if (this.hasCapability(capability)) continue;

      await this.addCapability(capability);
      this.log(`Added capability ${capability}`);
    }

    for (const capability of this.getCapabilities()) {
      if (declared.includes(capability)) continue;

      await this.removeCapability(capability);
      this.log(`Removed capability ${capability}`);
    }
  }

  async teardown() {
    if (this.trendsInterval) {
      this.homey.clearInterval(this.trendsInterval);
      this.trendsInterval = null;
    }

    if (this.durationTicker) {
      this.homey.clearInterval(this.durationTicker);
      this.durationTicker = null;
    }

    if (this.reconnectTimer) {
      this.homey.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (!this.client) return;

    this.client.emitter.off('sessionChanged', this.handleSessionChanged);
    this.client.emitter.off('realtimeUpdate', this.handleRealtimeUpdate);
    this.client.emitter.off('reconnectFailed', this.handleReconnectFailed);

    // The client is shared with the sibling device for this monitor; the app
    // stops its websocket once the last device lets go.
    this.homey.app.releaseSenseClient(this.monitorId);
    this.client = null;
  }

  handleSessionChanged(session) {
    // The SDK rotates tokens, so persist them to survive an app restart.
    this.homey.app.syncPairingSession(session);
    this.setStoreValue('session', session ?? null)
      .catch((err) => this.error('Could not persist session:', err));

    if (session && this.authFailed) {
      this.authFailed = false;
      if (this.reconnectTimer) {
        this.homey.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      this.scheduleTrendsRefresh();
      this.connectRealtime().catch((err) => this.error('Could not resume real-time updates:', err));
      this.refreshTrends().catch((err) => this.error('Could not resume energy totals:', err));
    }
  }

  // The patched SDK reports a failed websocket reconnect here instead of
  // dying on an unhandled rejection. Auth failures need a re-pair, so stop;
  // anything else (an API blip at the ~16 minute socket cycle) retries.
  handleReconnectFailed(err) {
    this.handleApiError(err, 'Could not reconnect real-time updates')
      .catch((e) => this.error('Could not report reconnect failure:', e));

    if (this.isAuthFailure(err)) return;

    if (this.reconnectTimer) this.homey.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = this.homey.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectRealtime().catch((e) => this.error('Reconnect attempt failed:', e));
    }, MINUTE);
  }

  handleRealtimeUpdate(monitorId, message) {
    if (monitorId !== this.monitorId || message.type !== 'realtime_update' || !message.payload) return;
    if (this.authFailed) return;

    Promise.resolve(this.onRealtimePower(message.payload))
      .catch((err) => this.error('Could not apply real-time update:', err));

    if (!this.getAvailable()) {
      this.setAvailable().catch((err) => this.error('Could not set available:', err));
    }
  }

  async setPower(capability, watts) {
    if (typeof watts !== 'number' || Number.isNaN(watts)) return;
    if (!this.hasCapability(capability)) return;

    // Sense streams roughly once a second; only write real changes.
    const rounded = Math.round(watts);
    if (this.lastPower[capability] === rounded) return;

    // Homey disables Flows that trigger too often, and a Flow on "power
    // changed" would fire on every write. The stream keeps ticking, so a
    // skipped value is superseded within a second.
    const throttleMs = (this.getSetting('liveUpdateSeconds') ?? 10) * 1000;
    const now = Date.now();
    this.lastPowerWrite ??= {};
    if (now - (this.lastPowerWrite[capability] ?? 0) < throttleMs) return;

    this.lastPowerWrite[capability] = now;
    this.lastPower[capability] = rounded;
    await this.setCapabilityValue(capability, rounded);
  }

  async setEnergy(capability, kwh) {
    if (kwh === null || !this.hasCapability(capability)) return;
    await this.setCapabilityValue(capability, kwh);
  }

  // Deadband: on at or above `onAt`, off at or below `offAt`, hold between.
  // Returning null means "no opinion", which leaves the latch untouched.
  band(value, onAt, offAt = 0) {
    if (typeof value !== 'number' || Number.isNaN(value)) return null;
    if (value >= onAt) return true;
    if (value <= offAt) return false;
    return null;
  }

  // Edge detector for Flow triggers. A candidate state must persist for the
  // dwell time before it is accepted, and the first observation is adopted
  // silently so restarting the app does not fire triggers. Returns the new
  // state only on a confirmed change, otherwise null.
  trackState(key, active, dwellMs) {
    this.latches ??= {};
    const latch = (this.latches[key] ??= { state: null, candidate: null, since: 0, changedAt: 0 });

    if (active === null) {
      latch.candidate = null;
      return null;
    }

    if (latch.state === null) {
      latch.state = active;
      latch.changedAt = Date.now();
      return null;
    }

    if (latch.state === active) {
      latch.candidate = null;
      return null;
    }

    if (latch.candidate !== active) {
      latch.candidate = active;
      latch.since = Date.now();
      return null;
    }

    if (Date.now() - latch.since < dwellMs) return null;

    latch.state = active;
    latch.candidate = null;
    latch.changedAt = Date.now();
    return active;
  }

  latchState(key) {
    return this.latches?.[key]?.state ?? false;
  }

  // True once the latch has held the active state for at least the duration.
  hasHeld(key, durationMs) {
    const latch = this.latches?.[key];
    if (!latch?.state) return false;
    return Date.now() - latch.changedAt >= durationMs;
  }

  // Each Flow using a duration trigger carries its own threshold, which cannot
  // be known in advance. Tick while the state holds and hand the run listener
  // both the current and previous elapsed time, so a Flow fires on the single
  // tick where its own threshold is crossed.
  tickDuration(key, card, tokens) {
    this.tickElapsed ??= {};

    const latch = this.latches?.[key];

    if (!latch?.state) {
      this.tickElapsed[key] = 0;
      return;
    }

    const elapsed = Date.now() - latch.changedAt;
    const previousElapsed = this.tickElapsed[key] ?? 0;
    this.tickElapsed[key] = elapsed;

    if (elapsed <= previousElapsed) return;

    card.trigger(this, tokens, { elapsed, previousElapsed })
      .catch((err) => this.error('Duration trigger failed:', err));
  }

  dwellMs() {
    return (this.getSetting('flowDwellSeconds') ?? 60) * 1000;
  }

  // Sense can revise totals within a day, so only roll over when its daily
  // trend window advances. Keep a high-water mark to preserve meter monotonicity.
  async accumulateDaily(key, todayValue, periodStart) {
    if (typeof todayValue !== 'number' || Number.isNaN(todayValue)) return null;
    todayValue = Math.max(0, todayValue);

    const baseKey = `base_${key}`;
    const lastKey = `last_${key}`;
    const periodKey = `period_${key}`;
    let base = this.getStoreValue(baseKey) || 0;
    const previous = this.getStoreValue(lastKey) || 0;
    const previousPeriod = this.getStoreValue(periodKey);
    const currentPeriod = typeof periodStart === 'string' ? periodStart : null;
    const previousPeriodTime = Date.parse(previousPeriod);
    const currentPeriodTime = Date.parse(currentPeriod);

    if (Number.isFinite(previousPeriodTime)
      && Number.isFinite(currentPeriodTime)
      && currentPeriodTime < previousPeriodTime) {
      return base + previous;
    }

    const periodAdvanced = Number.isFinite(previousPeriodTime)
      && Number.isFinite(currentPeriodTime)
      && currentPeriodTime > previousPeriodTime;

    if (periodAdvanced) {
      base += previous;
      await this.setStoreValue(baseKey, base);
    }

    const currentValue = periodAdvanced ? todayValue : Math.max(previous, todayValue);
    await this.setStoreValue(lastKey, currentValue);

    if (currentPeriod && (!Number.isFinite(previousPeriodTime) || periodAdvanced)) {
      await this.setStoreValue(periodKey, currentPeriod);
    }

    return base + currentValue;
  }

  async connectRealtime() {
    try {
      await this.client.startRealtimeUpdates(this.monitorId);
      await this.setAvailable();
    } catch (err) {
      await this.handleApiError(err, 'Could not start real-time updates');
    }
  }

  scheduleTrendsRefresh() {
    if (this.authFailed) return;

    if (this.trendsInterval) this.homey.clearInterval(this.trendsInterval);

    const minutes = this.getSetting('energyRefreshMinutes') || DEFAULT_REFRESH_MINUTES;

    this.trendsInterval = this.homey.setInterval(
      () => this.refreshTrends().catch((err) => this.error('Trends refresh failed:', err)),
      minutes * MINUTE,
    );
  }

  async refreshTrends() {
    if (this.authFailed) return;

    try {
      const trends = await this.client.getMonitorTrends(this.monitorId, this.timezone, 'DAY');

      if (trends) await this.onTrends(trends);
      if (!this.getAvailable()) await this.setAvailable();
    } catch (err) {
      await this.handleApiError(err, 'Could not refresh energy totals');
    }
  }

  // The SDK throws UnauthenticatedError when it has no session, but a revoked
  // session surfaces as a plain SenseApiError carrying the 401.
  isAuthFailure(err) {
    return err instanceof UnauthenticatedError || err?.status === 401;
  }

  async handleApiError(err, context) {
    if (this.isAuthFailure(err)) {
      if (this.authFailed) return;

      this.authFailed = true;
      if (this.trendsInterval) {
        this.homey.clearInterval(this.trendsInterval);
        this.trendsInterval = null;
      }

      this.error(`${context}:`, err);
      await this.setUnavailable('Sense sign-in expired. Repair this device to sign in again.');
      await this.homey.app.notifyRepairRequired(this);
      return;
    }

    this.error(`${context}:`, err);
    await this.setUnavailable(err.message);
  }
}

module.exports = SenseDevice;
