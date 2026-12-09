/**
 * Anchor LAN — Zero-Dependency Tenant-Scoped SSE Realtime Broadcaster (Phase 3)
 * Pushes live floor, order, KDS/BDS ticket, billing, and stock events to all
 * connected LAN browsers/tablets over standard HTTP EventSource.
 */

export function createRealtimeHub({ heartbeatMs = 25000 } = {}) {
  /** @type {Map<string, Set<{ res: import('node:http').ServerResponse, staffId: string }>>} */
  const clientsByTenant = new Map();
  let seq = 0;

  function subscribe(tenantId, staffId, response) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.write(`event: connected\ndata: ${JSON.stringify({ tenantId, staffId, connectedAt: new Date().toISOString() })}\n\n`);

    if (!clientsByTenant.has(tenantId)) clientsByTenant.set(tenantId, new Set());
    const entry = { res: response, staffId };
    clientsByTenant.get(tenantId).add(entry);

    const timer = setInterval(() => {
      if (!response.writableEnded) {
        response.write(`: heartbeat ${Date.now()}\n\n`);
      }
    }, heartbeatMs);
    if (typeof timer.unref === "function") timer.unref();

    const cleanup = () => {
      clearInterval(timer);
      const set = clientsByTenant.get(tenantId);
      if (set) {
        set.delete(entry);
        if (set.size === 0) clientsByTenant.delete(tenantId);
      }
    };
    response.on("close", cleanup);
    response.on("error", cleanup);
    return cleanup;
  }

  function publish(tenantId, eventType, payload = {}) {
    const set = clientsByTenant.get(tenantId);
    if (!set || set.size === 0) return 0;
    seq += 1;
    const frame = `id: ${seq}\nevent: ${eventType}\ndata: ${JSON.stringify({
      id: seq,
      type: eventType,
      tenantId,
      occurredAt: new Date().toISOString(),
      payload
    })}\n\n`;
    let delivered = 0;
    for (const entry of set) {
      if (!entry.res.writableEnded) {
        entry.res.write(frame);
        delivered += 1;
      }
    }
    return delivered;
  }

  function clientCount(tenantId = null) {
    if (tenantId) return clientsByTenant.get(tenantId)?.size || 0;
    let total = 0;
    for (const set of clientsByTenant.values()) total += set.size;
    return total;
  }

  return { subscribe, publish, clientCount };
}
