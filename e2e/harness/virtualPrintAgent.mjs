export function createVirtualPrintAgent({ baseUrl, deviceId, deviceSecret, agentVersion = "1.0.0" }) {
  let token = null;
  const spooledJobs = [];
  const apiTrace = [];

  async function authenticate() {
    const res = await fetch(`${baseUrl}/api/print-agents/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId, deviceSecret, agentVersion })
    });
    const body = await res.json();
    apiTrace.push({ method: "POST", path: "/api/print-agents/auth", status: res.status });
    if (!res.ok) throw new Error(`VIRTUAL_AGENT_AUTH_FAILED: HTTP ${res.status} ${JSON.stringify(body)}`);
    token = body.token;
    return body;
  }

  async function heartbeat(printers = ["VIRTUAL-ESC-POS"]) {
    if (!token) await authenticate();
    const res = await fetch(`${baseUrl}/api/print-agents/heartbeat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ printers, agentVersion })
    });
    apiTrace.push({ method: "POST", path: "/api/print-agents/heartbeat", status: res.status });
    if (!res.ok) throw new Error(`VIRTUAL_AGENT_HEARTBEAT_FAILED: HTTP ${res.status}`);
    return res.json();
  }

  async function drainPending({ ackStatus = "SPOOLER_ACCEPTED", simulateCrash = false } = {}) {
    if (!token) await authenticate();
    const res = await fetch(`${baseUrl}/api/print-jobs/pending`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const body = await res.json();
    apiTrace.push({ method: "GET", path: "/api/print-jobs/pending", status: res.status, count: body.jobs?.length || 0 });
    if (!res.ok) throw new Error(`VIRTUAL_AGENT_CLAIM_FAILED: HTTP ${res.status}`);

    const claimed = body.jobs || [];
    if (simulateCrash) {
      return { claimed, acked: [], crashed: true };
    }

    const acked = [];
    for (const job of claimed) {
      spooledJobs.push({
        id: job.id,
        station: job.station,
        documentType: job.document_type,
        claimedAt: new Date().toISOString()
      });
      const ackRes = await fetch(`${baseUrl}/api/print-jobs/${job.id}/ack`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ status: ackStatus })
      });
      const ackBody = await ackRes.json();
      apiTrace.push({ method: "POST", path: `/api/print-jobs/${job.id}/ack`, status: ackRes.status, ackStatus });
      if (!ackRes.ok) throw new Error(`VIRTUAL_AGENT_ACK_FAILED: HTTP ${ackRes.status} ${JSON.stringify(ackBody)}`);
      acked.push(ackBody.job);
    }
    return { claimed, acked, crashed: false };
  }

  return {
    authenticate,
    heartbeat,
    drainPending,
    getSpooledJobs: () => [...spooledJobs],
    getTrace: () => [...apiTrace]
  };
}
