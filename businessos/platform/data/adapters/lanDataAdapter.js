/**
 * BusinessOS Platform - LAN DataAdapter (Phase 3b)
 *
 * Implements the DataGateway remote adapter contract against the local Anchor LAN
 * HTTP API (/api/*) instead of Supabase. Never touches cloud URLs or anon keys.
 */
import { runtimeConfig } from '../../cloud/runtimeConfig.js';

export class LanDataAdapter {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.fetchImpl = options.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.getToken = options.getToken || (() => runtimeConfig.getAccessToken());
  }

  _headers(extra = {}) {
    const token = this.getToken();
    const headers = { 'Content-Type': 'application/json', ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  async _request(method, path, body = null) {
    if (!this.fetchImpl) throw new Error('FETCH_UNAVAILABLE');
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this._headers(),
      body: body != null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch (_) {}
    if (!res.ok) {
      const err = new Error(json.error || `LAN_HTTP_${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async list(entityName, _tenantId = null) {
    const token = this.getToken();
    if (!token) return [];

    switch (entityName) {
      case 'dining_areas': {
        const data = await this._request('GET', '/api/floor');
        return data.areas || [];
      }
      case 'tables_master': {
        const data = await this._request('GET', '/api/floor');
        return data.tables || [];
      }
      case 'table_sessions': {
        const data = await this._request('GET', '/api/floor');
        return data.sessions || [];
      }
      case 'kitchen_menu_items': {
        const data = await this._request('GET', '/api/menu');
        return data.items || [];
      }
      case 'invoices': {
        const data = await this._request('GET', '/api/invoices');
        return data.invoices || [];
      }
      default:
        return [];
    }
  }

  async get(entityName, id, tenantId = null) {
    const rows = await this.list(entityName, tenantId);
    return rows.find(r => r && r.id === id) || null;
  }

  async create(entityName, record = {}) {
    switch (entityName) {
      case 'table_sessions': {
        const res = await this._request('POST', '/api/sessions', {
          tableId: record.tableId || record.table_id,
          guestCount: record.guestCount || record.guest_count || 2
        });
        return res.session;
      }
      case 'orders': {
        const res = await this._request('POST', '/api/orders', {
          sessionId: record.sessionId || record.session_id,
          idempotencyKey: record.idempotencyKey || record.correlationId || record.id,
          items: record.items || []
        });
        return res.order;
      }
      case 'bill_revisions': {
        const sid = record.sessionId || record.session_id;
        const res = await this._request('POST', `/api/sessions/${sid}/bill-revisions`, {
          discountRecords: record.discountRecords || [],
          includeServiceCharge: record.includeServiceCharge !== false
        });
        return res.billRevision;
      }
      default:
        return record;
    }
  }

  async update(entityName, id, patch = {}) {
    if (entityName === 'production_tickets' && patch.status) {
      const res = await this._request('POST', `/api/production/tickets/${id}/state`, {
        status: patch.status
      });
      return res.ticket;
    }
    return { id, ...patch };
  }

  async delete(_entityName, id) {
    return { id, deleted: true };
  }
}
