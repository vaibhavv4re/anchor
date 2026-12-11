/**
 * BusinessOS Platform - LAN Realtime Client (Phase 3b)
 *
 * Connects to /api/events/stream via browser EventSource and dispatches
 * server-sent domain events onto platformEventBus.
 */
import { runtimeConfig } from '../cloud/runtimeConfig.js';

export class LanRealtimeClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.EventSourceImpl = options.EventSource || (typeof EventSource !== 'undefined' ? EventSource : null);
    this.getToken = options.getToken || (() => runtimeConfig.getAccessToken());
    this.eventBus = options.eventBus || null;
    this.source = null;
    this.connected = false;
  }

  setEventBus(bus) {
    this.eventBus = bus;
  }

  connect(options = {}) {
    const token = this.getToken();
    if (!token || !this.EventSourceImpl) return false;
    if (this.source && !options.force && this._activeToken === token && this.source.readyState !== 2) {
      return true;
    }
    if (this.source) {
      this.disconnect();
    }
    this._activeToken = token;

    const url = `${this.baseUrl}/api/events/stream?token=${encodeURIComponent(token)}`;
    const es = new this.EventSourceImpl(url);
    this.source = es;

    const forward = (eventType) => (evt) => {
      let data = {};
      try { data = evt && evt.data ? JSON.parse(evt.data) : {}; } catch (_) {}
      if (this.eventBus && typeof this.eventBus.publish === 'function') {
        this.eventBus.publish('lan:realtime_event', { eventType, ...data });
      }
    };

    es.addEventListener('connected', () => {
      this.connected = true;
      console.log('⚡ [LanRealtimeClient] Connected to local SSE stream.');
    });
    for (const evtName of ['FLOOR_UPDATED', 'ORDER_CONFIRMED', 'ORDER_UPDATED', 'TICKET_UPDATED', 'BILL_GENERATED', 'SESSION_SETTLED', 'STAFF_UPDATED', 'COLLECTION_UPDATED', 'PRINT_JOB_QUEUED', 'PRINT_JOB_UPDATED']) {
      es.addEventListener(evtName, forward(evtName));
    }
    es.onerror = () => { this.connected = false; };
    return true;
  }

  disconnect() {
    if (this.source && typeof this.source.close === 'function') {
      this.source.close();
    }
    this.source = null;
    this._activeToken = null;
    this.connected = false;
  }
}
