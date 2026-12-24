/**
 * BusinessOS Platform - Offer Window Watcher (Slice 1)
 *
 * Thin timer around the pure `getNextOfferBoundary` helper. It sleeps until the
 * next offer start/end boundary and publishes `offer:window_changed` so open
 * screens (Admin timeline, and in later slices menu/POS) re-derive offer state
 * without polling.
 */
import { platformEventBus } from '../events/platformEvents.js';
import { getNextOfferBoundary } from './offerEngine.js';

const MAX_TIMEOUT_MS = 2147483647;

export class OfferWindowWatcher {
  constructor({
    getOffers = () => [],
    eventBus = platformEventBus,
    nowProvider = () => new Date(),
    setTimeoutFn = (fn, delay) => setTimeout(fn, delay),
    clearTimeoutFn = (handle) => clearTimeout(handle)
  } = {}) {
    this.getOffers = getOffers;
    this.eventBus = eventBus;
    this.nowProvider = nowProvider;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this._timer = null;
    this._stopped = true;
  }

  start() {
    this._stopped = false;
    this._schedule();
    return this;
  }

  stop() {
    this._stopped = true;
    if (this._timer !== null) {
      try { this.clearTimeoutFn(this._timer); } catch (_) {}
      this._timer = null;
    }
  }

  reschedule() {
    if (this._stopped) return;
    if (this._timer !== null) {
      try { this.clearTimeoutFn(this._timer); } catch (_) {}
      this._timer = null;
    }
    this._schedule();
  }

  _currentOffers() {
    try {
      const offers = typeof this.getOffers === 'function' ? this.getOffers() : [];
      return Array.isArray(offers) ? offers : [];
    } catch (_) {
      return [];
    }
  }

  _schedule() {
    if (this._stopped) return;
    const now = this.nowProvider();
    const boundary = getNextOfferBoundary(this._currentOffers(), now);
    if (!boundary) {
      this._timer = null;
      return;
    }
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(250, boundary.timestamp - now.getTime() + 250));
    this._timer = this.setTimeoutFn(() => this._tick(), delay);
  }

  _tick() {
    this._timer = null;
    if (this._stopped) return;
    const now = this.nowProvider();
    const boundary = getNextOfferBoundary(this._currentOffers(), now);
    this.eventBus.publish('offer:window_changed', {
      at: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
      offerId: boundary ? boundary.offerId : null,
      offerName: boundary ? boundary.offerName : null,
      kind: boundary ? boundary.kind : null
    });
    this._schedule();
  }
}
