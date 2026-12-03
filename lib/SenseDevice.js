'use strict';

const Homey = require('homey');
const { UnauthenticatedError } = require('sense-js-sdk');
const { createSdkLogger } = require('./sdk-logger');

const DEFAULT_REFRESH_MINUTES = 5;
const MINUTE = 60 * 1000;
const DURATION_TICK_MS = 5000;

// Sense streams realtime frames about once a second. A socket can go quiet
// without ever closing (observed 2026-11-28: 56 hours of a frozen reading while
// trend requests kept succeeding), so a watchdog restarts the stream when no
// frame has arrived for REALTIME_STALE_MS, and marks the device unavailable if
// the silence outlasts REALTIME_UNAVAILABLE_MS so Flows and Insights stop
// trusting the last value.
const WATCHDOG_TICK_MS = 30 * 1000;
const REALTIME_STALE_MS = 2 * MINUTE;
const REALTIME_UNAVAILABLE_MS = 10 * MINUTE;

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

    this.lastRealtimeAt = Date.now();
    await this.connectRealtime();
    await this.refreshTrends();
    this.scheduleTrendsRefresh();

    this.durationTicker = this.homey.setInterval(() => this.onDurationTick(), DURATION_TICK_MS);
    this.realtimeWatchdog = this.homey.setInterval(
      () => this.checkRealtimeStale().catch((err) => this.error('Realtime watchdog failed:', err)),
      WATCHDOG_TICK_MS,
    );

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

    if (this.realtimeWatchdog) {
      this.homey.clearInterval(this.realtimeWatchdog);
      this.realtimeWatchdog = null;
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

    this.lastRealtimeAt = Date.now();
    if (this.realtimeStaleLogged) {
      this.realtimeStaleLogged = false;
      this.log('Real-time updates resumed');
    }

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

  // The monitor's calendar day (YYYY-MM-DD) containing a timestamp. Day keys
  // compare correctly as strings, and stay equal for any timestamp within the
  // same local day however Sense formats or shifts its window start.
  localDay(value) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;

    const time = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(time)) return null;

    const format = (timeZone) => new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(time);

    try {
      return format(this.timezone || 'UTC');
    } catch (err) {
      return format('UTC');
    }
  }

  // Sense reports energy per day, so meters are a stored base plus today's
  // value. Roll the base over only when the local calendar day advances: any
  // intraday change to Sense's window start, or a downward revision of today's
  // total, must never add the day again. Releases up to 1.0.6 rolled over on
  // every downward revision and inflated the meters roughly tenfold. Today's
  // value is a high-water mark so the meter never runs backwards.
  async accumulateDaily(key, todayValue, periodStart, now = Date.now()) {
    if (typeof todayValue !== 'number' || Number.isNaN(todayValue)) return null;
    todayValue = Math.max(0, todayValue);

    const baseKey = `base_${key}`;
    const lastKey = `last_${key}`;
    const periodKey = `period_${key}`;
    let base = this.getStoreValue(baseKey) || 0;
    const previous = this.getStoreValue(lastKey) || 0;
    const previousDay = this.localDay(this.getStoreValue(periodKey));
    const currentDay = this.localDay(periodStart) ?? this.localDay(now);

    // A late response for a day already closed out changes nothing.
    if (previousDay && currentDay < previousDay) return base + previous;

    const dayAdvanced = Boolean(previousDay) && currentDay > previousDay;

    if (dayAdvanced) {
      base += previous;
      await this.setStoreValue(baseKey, base);
    }

    const currentValue = dayAdvanced ? todayValue : Math.max(previous, todayValue);
    await this.setStoreValue(lastKey, currentValue);

    if (this.getStoreValue(periodKey) !== currentDay) await this.setStoreValue(periodKey, currentDay);

    return base + currentValue;
  }

  realtimeSilenceMs(now = Date.now()) {
    return now - (this.lastRealtimeAt ?? now);
  }

  isRealtimeStale(now = Date.now()) {
    return this.realtimeSilenceMs(now) >= REALTIME_STALE_MS;
  }

  // Restart a silent stream at most once per stale window. The restart goes
  // through the app so sibling devices sharing this monitor's client trigger a
  // single stop/start rather than racing each other.
  async checkRealtimeStale(now = Date.now()) {
    if (this.authFailed || !this.client) return;

    const silence = this.realtimeSilenceMs(now);
    if (silence < REALTIME_STALE_MS) return;

    if (!this.realtimeStaleLogged) {
      this.realtimeStaleLogged = true;
      this.error(`No real-time update for ${Math.round(silence / 1000)} s; restarting the stream`);
    }

    if (silence >= REALTIME_UNAVAILABLE_MS && this.getAvailable()) {
      await this.setUnavailable(`No live data from Sense for ${Math.round(silence / MINUTE)} minutes. Reconnecting.`);
    }

    if (now - (this.lastRealtimeRestartAt ?? 0) < REALTIME_STALE_MS) return;
    this.lastRealtimeRestartAt = now;

    try {
      await this.homey.app.restartRealtime(this.monitorId);
    } catch (err) {
      await this.handleApiError(err, 'Could not restart real-time updates');
    }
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
      // A successful trend request says nothing about the live stream, so do
      // not clear the watchdog's unavailable state while the stream is silent.
      if (!this.getAvailable() && !this.isRealtimeStale()) await this.setAvailable();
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
