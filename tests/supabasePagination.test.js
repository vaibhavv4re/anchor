import test from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseClient } from '../businessos/platform/cloud/supabaseClient.js';

test('SupabaseClient.fetchTableData paginates past the 1,000-row PostgREST cap', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const firstPage = Array.from({ length: 1000 }, (_, i) => ({ id: `row-${i}` }));
  const secondPage = [{ id: 'older-d04-revision' }];

  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), headers: options.headers });
    const range = options.headers.Range;
    const body = range === '0-999' ? firstPage : secondPage;
    return {
      ok: true,
      async json() { return body; }
    };
  };

  try {
    const client = new SupabaseClient({
      baseUrl: 'https://example.supabase.co/rest/v1',
      anonKey: 'test-anon-key'
    });

    const result = await client.fetchTableData('bill_revisions');

    assert.equal(result.success, true);
    assert.equal(result.data.length, 1001);
    assert.equal(result.data[1000].id, 'older-d04-revision');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].headers.Range, '0-999');
    assert.equal(requests[1].headers.Range, '1000-1999');
    assert.equal(requests[0].headers['Range-Unit'], 'items');
    assert.ok(requests.every(r => r.url.includes('/bill_revisions?select=*')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SupabaseClient.fetchTableData stops after the final short page', async () => {
  const originalFetch = globalThis.fetch;
  const ranges = [];

  globalThis.fetch = async (_url, options) => {
    ranges.push(options.headers.Range);
    return {
      ok: true,
      async json() { return [{ id: 'only-row' }]; }
    };
  };

  try {
    const client = new SupabaseClient({
      baseUrl: 'https://example.supabase.co/rest/v1',
      anonKey: 'test-anon-key'
    });

    const result = await client.fetchTableData('orders');

    assert.equal(result.success, true);
    assert.deepEqual(result.data, [{ id: 'only-row' }]);
    assert.deepEqual(ranges, ['0-999']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SupabaseClient.fetchTableData propagates a failed page instead of returning partial data', async () => {
  const originalFetch = globalThis.fetch;
  let call = 0;
  const firstPage = Array.from({ length: 1000 }, (_, i) => ({ id: `row-${i}` }));

  globalThis.fetch = async (_url, options) => {
    call += 1;
    if (options.headers.Range === '0-999') {
      return {
        ok: true,
        async json() { return firstPage; }
      };
    }
    return {
      ok: false,
      status: 503,
      async json() { return { message: 'simulated second-page failure' }; }
    };
  };

  try {
    const client = new SupabaseClient({
      baseUrl: 'https://example.supabase.co/rest/v1',
      anonKey: 'test-anon-key'
    });

    const result = await client.fetchTableData('orders');

    assert.deepEqual(result, { success: false, status: 503 });
    assert.equal(call, 2, 'the failing second page must actually be requested');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
