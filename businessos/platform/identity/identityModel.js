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
    if (!/^\\d{6}$/.test(cleanPin)) throw new Error('PIN must be exactly six digits.');

    const pinHash = await hashPin(cleanPin);
    const gateway = this._getDataGateway();

    if (gateway?.cloudAdapter && gateway.isOnline) {
      const result = await gateway.cloudAdapter.update('identities', identityId, {
        pin_hash: pinHash,
        pinHash
      });
      if (!result) throw new Error('Cloud did not confirm the PIN update.');

      // Refresh the local mirror only after the server accepted the change.
      if (gateway.localAdapter && typeof gateway.localAdapter.update === 'function') {
        gateway.localAdapter.update('identities', identityId, { pin_hash: pinHash, pinHash });
      }
      return { success: true };
    }

    // In offline mode, queueing a credential change would make the UI claim
    // success while server-side PIN login still rejects it. Require connectivity.
    throw new Error('PIN reset requires an online connection. Reconnect and try again.');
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
