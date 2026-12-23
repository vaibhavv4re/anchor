import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeConfig } from '../businessos/platform/cloud/runtimeConfig.js';

test('REST auth headers lazily restore the persisted PIN session JWT', () => {
  const originalWindow = globalThis.window;
  const token = 'test-pin-session-jwt';
  globalThis.window = {
    localStorage: {
      getItem(key) {
        return key === 'anchor_access_token'
          ? JSON.stringify({ token, expiresAt: new Date(Date.now() + 60_000).toISOString() })
          : null;
      },
      removeItem() {}
    }
  };

  try {
    runtimeConfig.setAccessToken(null);
    const headers = runtimeConfig.getAuthHeaders();
    assert.equal(headers.Authorization, `Bearer ${token}`);
    assert.equal(runtimeConfig.getAccessToken(), token);
  } finally {
    runtimeConfig.setAccessToken(null);
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
