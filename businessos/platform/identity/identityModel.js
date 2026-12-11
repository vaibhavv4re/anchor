import { runtimeConfig } from '../cloud/runtimeConfig.js';

/**
 * BusinessOS Platform - Decoupled Identity Model & Helper Utilities
 * Manages security credentials, SHA-256 PIN hashing, and identity lookup.
 * Includes resilience fallback to query employees.data.pinDisplay when cloud identities table is empty.
 */

export async function hashPin(pin) {
  const encoder = new TextEncoder();
  const data = encoder.encode(pin);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export class IdentityModel {
  constructor(deps = {}) {
    this.dataGateway = deps.dataGateway || null;
    this.offlineStore = deps.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
  }

  /**
   * Find an identity matching the provided 6-digit PIN.
   * @param {string} pin 
   * @returns {Promise<Object|null>}
   */
  async findByPin(pin) {
    const hashed = await hashPin(pin);
    let identities = [];
    if (this.dataGateway && typeof this.dataGateway.getCollection === 'function') {
      identities = await this.dataGateway.getCollection('identities') || [];
    } else if (this.dataGateway && typeof this.dataGateway.getCachedCollection === 'function') {
      identities = this.dataGateway.getCachedCollection('identities') || [];
    } else {
      const store = this.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
      identities = store ? store.getCollection('identities') || [] : [];
    }

    let found = identities.find(id => {
      const pinMatch = (id.pinHash === hashed || id.pin_hash === hashed);
      const statusMatch = (!id.status || id.status === 'ACTIVE');
      return pinMatch && statusMatch;
    });

    if (!found) {
      // Fallback: Query employees collection for embedded data.pinDisplay
      let employees = [];
      if (this.dataGateway && typeof this.dataGateway.getCollection === 'function') {
        employees = await this.dataGateway.getCollection('employees') || [];
      } else if (this.dataGateway && typeof this.dataGateway.getCachedCollection === 'function') {
        employees = this.dataGateway.getCachedCollection('employees') || [];
      } else {
        const store = this.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
        employees = store ? store.getCollection('employees') || [] : [];
      }

      const empMatch = employees.find(e => {
        const payload = e.data || e;
        const pinDisp = payload.pinDisplay || payload.pin || e.pinDisplay;
        return String(pinDisp) === String(pin);
      });

      if (empMatch) {
        found = {
          id: empMatch.identityId || empMatch.identity_id || ('id-' + empMatch.id),
          pinHash: hashed,
          employeeId: empMatch.id,
          status: 'ACTIVE'
        };
      }
    }

    // No hardcoded PIN -> identity fabrication. A PIN resolves ONLY from real
    // Supabase data (a hashed identities row, or an employee row that still
    // carries a legacy embedded PIN). Nothing here may invent an identity for a
    // privileged role, so the local path can never mint an admin/CA out of a
    // static PIN. (The superadmin break-glass lives server-side in pin-login.)
    return found || null;
  }

  /**
   * Create a new Identity credentials record.
   */
  async createIdentity(pin) {
    const pinHash = await hashPin(pin);
    const newIdentity = {
      id: 'id_' + Math.random().toString(36).substring(2, 9),
      pinHash,
      status: 'ACTIVE',
      createdAt: new Date().toISOString()
    };

    if (this.dataGateway && typeof this.dataGateway.create === 'function') {
      this.dataGateway.create('identities', newIdentity);
    } else {
      const store = this.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
      if (store) store.appendItem('identities', newIdentity);
    }
    return newIdentity;
  }

  _getDataGateway() {
    if (this.dataGateway) return this.dataGateway;
    if (typeof window !== 'undefined' && window.__APP__?.platform?.dataGateway) {
      return window.__APP__.platform.dataGateway;
    }
    return null;
  }

  /**
   * Reset PIN for an existing identity.
   *
   * The database column is pin_hash. Require a confirmed cloud write when
   * server authentication is enabled; an optimistic local/offline update must
   * never be reported as a successful credential reset.
   */
  async resetPin(identityId, newPin) {
    const cleanPin = String(newPin || '').trim();
    if (!identityId) throw new Error('This staff account has no linked identity record.');
    if (!/^\d{6}$/.test(cleanPin)) throw new Error('PIN must be exactly six digits.');

    // Credential mutations go through the trusted Edge Function. The browser
    // must never PATCH identities directly or hold a service-role credential.
    // The platform normally restores this during bootstrap. Re-hydrate here
    // as a defensive boundary as well: the UI and capability modules can be
    // initialized independently, and a fresh module instance must not mistake
    // a persisted, valid login for an expired session.
    const accessToken = runtimeConfig.getAccessToken() || runtimeConfig.hydrateAccessToken();
    if (!accessToken) {
      throw new Error('No authenticated server session is available. Sign out, sign in with your staff PIN, and retry. If this persists, this app build is not receiving the server login token.');
    }

    const endpoint = runtimeConfig.isLanModeEnabled()
      ? '/api/auth/reset-pin'
      : `${runtimeConfig.getFunctionsUrl()}/staff-pin-reset`;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    };
    if (!runtimeConfig.isLanModeEnabled()) {
      headers.apikey = runtimeConfig.getAnonKey();
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ identityId, newPin: cleanPin })
    });

    let payload = {};
    try { payload = await response.json(); } catch (_) { /* handled below */ }
    if (!response.ok || !payload.success) {
      const messages = {
        401: 'Your session is invalid or expired. Sign in again and retry.',
        403: payload.message || 'You do not have permission to reset this staff PIN.',
        404: 'The staff identity could not be found or is inactive.',
        429: 'Too many PIN reset attempts. Please wait a minute and retry.'
      };
      throw new Error(payload.message || messages[response.status] || 'PIN reset failed. The existing PIN has not been changed.');
    }

    // Update the local mirror only after the server confirms the write. Never
    // cache or return the plaintext PIN.
    const gateway = this._getDataGateway();
    if (gateway?.localAdapter && typeof gateway.localAdapter.update === 'function') {
      const pinHash = await hashPin(cleanPin);
      gateway.localAdapter.update('identities', identityId, { pin_hash: pinHash, pinHash });
    }
    return { success: true };
  }

  /**
   * Disable an identity.
   */
  disableIdentity(identityId) {
    if (this.dataGateway && typeof this.dataGateway.update === 'function') {
      this.dataGateway.update('identities', identityId, { status: 'DISABLED' });
    } else {
      const store = this.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
      const identities = store ? store.getCollection('identities') || [] : [];
      const updated = identities.map(id => id.id === identityId ? { ...id, status: 'DISABLED' } : id);
      if (store) store.setCollection('identities', updated);
    }
  }
}

export const identityModel = new IdentityModel();
