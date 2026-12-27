import crypto from "node:crypto";

export function createRealtimeHub({
  heartbeatMs = 25000,
  database = null,
  maxReplayEvents = 500,
  retentionEvents = 2000
} = {}) {
  const clients = new Set();
  const streamTickets = new Map();
  let db = database;
  let memSeq = 0;
  let persistChain = Promise.resolve();
  let insertCounter = 0;

  function pruneExpiredTickets() {
    const now = Date.now();
    for (const [key, entry] of streamTickets.entries()) {
      if (entry.expiresAt <= now) streamTickets.delete(key);
    }
  }

  function issueStreamTicket({ tenantId, staffId, roleId, principalType = "STAFF", ttlMs = 60000 }) {
    pruneExpiredTickets();
    const ticket = crypto.randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + Math.max(1000, Number(ttlMs) || 60000);
    streamTickets.set(ticket, {
      tenantId: String(tenantId),
      staffId: String(staffId),
      roleId: String(roleId || ""),
      principalType: String(principalType || "STAFF"),
      expiresAt
    });
    return {
      ticket,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlSeconds: Math.max(1, Math.round((expiresAt - Date.now()) / 1000))
    };
  }

  function consumeStreamTicket(ticket) {
    pruneExpiredTickets();
    const key = String(ticket || "").trim();
    if (!key) return null;
    const entry = streamTickets.get(key);
    if (!entry) return null;
    streamTickets.delete(key);
    if (entry.expiresAt <= Date.now()) return null;
    return {
      principal_type: entry.principalType,
      tenant_id: entry.tenantId,
      staff_id: entry.staffId,
      role_id: entry.roleId,
      auth_via: "STREAM_TICKET"
    };
  }

  function formatSseFrame({ seq, eventType, tenantId, occurredAt, payload }) {
    const body = JSON.stringify({
      id: Number(seq),
      type: eventType,
      tenantId,
      occurredAt,
      payload
    });
    return `id: ${seq}\nevent: ${eventType}\ndata: ${body}\n\n`;
  }

  function writeToClient(client, frame) {
    if (client.response.writableEnded) return false;
    try {
      client.response.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  function broadcastFrame(tenantId, seq, frame) {
    let sent = 0;
    for (const client of clients) {
      if (client.tenantId !== tenantId) continue;
      if (client.replaying) {
        client.liveBuffer.push({ seq: Number(seq), frame });
        sent += 1;
        continue;
      }
      if (writeToClient(client, frame)) sent += 1;
    }
    return sent;
  }

  async function replayMissedEvents(client, lastEventId) {
    if (!db || client.response.writableEnded) {
      client.replaying = false;
      return;
    }
    try {
      const boundsRes = await db.query(
        `SELECT
           (SELECT MIN(seq)::bigint FROM anchor_local_realtime_events) AS global_min_seq,
           (SELECT MIN(seq)::bigint FROM anchor_local_realtime_events WHERE tenant_id = $1) AS tenant_min_seq,
           EXISTS (SELECT 1 FROM anchor_local_realtime_events WHERE tenant_id = $1 AND seq = $2) AS has_anchor,
           (SELECT COUNT(*)::int FROM anchor_local_realtime_events WHERE tenant_id = $1 AND seq > $2) AS missed_count`,
        [client.tenantId, lastEventId]
      );
      const row0 = boundsRes.rows[0] || {};
      const globalMinSeq = row0.global_min_seq != null ? Number(row0.global_min_seq) : null;
      const tenantMinSeq = row0.tenant_min_seq != null ? Number(row0.tenant_min_seq) : null;
      const hasAnchor = Boolean(row0.has_anchor);
      const missedCount = Number(row0.missed_count || 0);
      const anchorLost = lastEventId > 0 && !hasAnchor;
      const belowGlobalFloor = globalMinSeq !== null && lastEventId < globalMinSeq - 1;

      if (anchorLost || belowGlobalFloor || missedCount > maxReplayEvents) {
        writeToClient(
          client,
          `event: RESYNC_REQUIRED\ndata: ${JSON.stringify({
            reason: missedCount > maxReplayEvents ? "MAX_REPLAY_EXCEEDED" : "EVENT_RETENTION_EXCEEDED",
            lastEventId,
            oldestAvailableSeq: tenantMinSeq ?? globalMinSeq,
            missedCount
          })}\n\n`
        );
        client.liveBuffer.length = 0;
        client.replaying = false;
        return;
      }

      const replayRes = await db.query(
        `SELECT seq, event_type, payload, occurred_at
         FROM anchor_local_realtime_events
         WHERE tenant_id = $1 AND seq > $2
         ORDER BY seq ASC
         LIMIT $3`,
        [client.tenantId, lastEventId, maxReplayEvents]
      );

      let lastReplayedSeq = lastEventId;
      for (const row of replayRes.rows) {
        if (client.response.writableEnded) break;
        const seqNum = Number(row.seq);
        const frame = formatSseFrame({
          seq: seqNum,
          eventType: row.event_type,
          tenantId: client.tenantId,
          occurredAt: row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at),
          payload: row.payload || {}
        });
        writeToClient(client, frame);
        lastReplayedSeq = seqNum;
      }

      for (const buffered of client.liveBuffer) {
        if (client.response.writableEnded) break;
        if (buffered.seq > lastReplayedSeq) {
          writeToClient(client, buffered.frame);
        }
      }
    } catch (error) {
      // Tell clients to reload authoritative state instead of silently ending replay.
      writeToClient(
        client,
        `event: RESYNC_REQUIRED\ndata: ${JSON.stringify({
          reason: "REPLAY_FAILED",
          lastEventId,
          message: String(error?.message || "SSE replay failed").slice(0, 160)
        })}\n\n`
      );
    } finally {
      client.liveBuffer.length = 0;
      client.replaying = false;
    }
  }

  function subscribe(tenantId, staffId, response, { lastEventId = null } = {}) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    const parsedLastId = lastEventId != null && /^\d+$/.test(String(lastEventId).trim())
      ? Number(String(lastEventId).trim())
      : null;

    const client = {
      tenantId,
      staffId,
      response,
      replaying: Boolean(db && parsedLastId !== null),
      liveBuffer: []
    };
    clients.add(client);
    response.write(`event: connected\ndata: ${JSON.stringify({ tenantId, staffId })}\n\n`);

    let replayPromise = Promise.resolve();
    if (client.replaying) {
      replayPromise = replayMissedEvents(client, parsedLastId);
    }

    const timer = setInterval(() => {
      if (!response.writableEnded) response.write(": heartbeat\n\n");
    }, heartbeatMs);
    timer.unref?.();

    const cleanup = () => {
      clearInterval(timer);
      clients.delete(client);
    };
    response.on("close", cleanup);
    response.on("error", cleanup);
    return replayPromise;
  }

  async function persistAndBroadcast(tenantId, eventType, payload) {
    if (!db) {
      const seq = ++memSeq;
      const occurredAt = new Date().toISOString();
      const frame = formatSseFrame({ seq, eventType, tenantId, occurredAt, payload });
      const sent = broadcastFrame(tenantId, seq, frame);
      return { seq, sent };
    }

    const res = await db.query(
      `INSERT INTO anchor_local_realtime_events (tenant_id, event_type, payload)
       VALUES ($1, $2, $3::jsonb)
       RETURNING seq, occurred_at`,
      [tenantId, eventType, JSON.stringify(payload || {})]
    );
    const row = res.rows[0];
    const seq = Number(row.seq);
    const occurredAt = row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at);
    insertCounter += 1;
    if (retentionEvents > 0 && insertCounter % 50 === 0) {
      await db.query(
        `DELETE FROM anchor_local_realtime_events
         WHERE seq <= COALESCE((SELECT MAX(seq) - $1 FROM anchor_local_realtime_events), 0)`,
        [retentionEvents]
      ).catch(() => {});
    }
    const frame = formatSseFrame({ seq, eventType, tenantId, occurredAt, payload });
    const sent = broadcastFrame(tenantId, seq, frame);
    return { seq, sent };
  }

  function publish(tenantId, eventType, payload = {}) {
    if (!db) {
      const seq = ++memSeq;
      const occurredAt = new Date().toISOString();
      const frame = formatSseFrame({ seq, eventType, tenantId, occurredAt, payload });
      return broadcastFrame(tenantId, seq, frame);
    }
    let activeCount = 0;
    for (const client of clients) {
      if (client.tenantId === tenantId && !client.response.writableEnded) activeCount += 1;
    }
    persistChain = persistChain
      .then(() => persistAndBroadcast(tenantId, eventType, payload))
      .catch(() => ({ seq: 0, sent: 0 }));
    return activeCount;
  }

  function publishAsync(tenantId, eventType, payload = {}) {
    const next = persistChain.then(() => persistAndBroadcast(tenantId, eventType, payload));
    persistChain = next.catch(() => ({ seq: 0, sent: 0 }));
    return next;
  }

  function clientCount(tenantId) {
    if (!tenantId) return clients.size;
    let count = 0;
    for (const client of clients) if (client.tenantId === tenantId) count += 1;
    return count;
  }

  function attachDatabase(nextDb) {
    if (!db && nextDb) db = nextDb;
  }

  return {
    subscribe,
    publish,
    publishAsync,
    clientCount,
    issueStreamTicket,
    consumeStreamTicket,
    attachDatabase
  };
}
