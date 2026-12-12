const TOKEN_KEY = "anchor_printers_token";
const ALLOWED_ROLES = new Set(["role-manager", "role-admin", "role-owner", "role-superadmin"]);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

const state = {
  token: sessionStorage.getItem(TOKEN_KEY) || "",
  printers: [],
  jobs: [],
  agents: [],
  es: null,
  refreshTimer: null
};

function toast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function setConn(ok, text) {
  const el = $("conn-pill");
  el.textContent = `● ${text}`;
  el.classList.toggle("off", !ok);
}

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) showLogin();
    throw new Error(data.error || `HTTP_${res.status}`);
  }
  return data;
}

function showLogin(errMsg = "") {
  sessionStorage.removeItem(TOKEN_KEY);
  state.token = "";
  if (state.es) { state.es.close(); state.es = null; }
  $("login-view").hidden = false;
  $("main-view").hidden = true;
  $("btn-logout").hidden = true;
  $("login-err").textContent = errMsg;
  setConn(false, "Signed out");
}

function showMain() {
  $("login-view").hidden = true;
  $("main-view").hidden = false;
  $("btn-logout").hidden = false;
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => { loadData().catch(() => {}); }, 200);
}

function connectSse() {
  if (state.es) state.es.close();
  if (!state.token) return;
  const es = new EventSource(`/api/events/stream?token=${encodeURIComponent(state.token)}`);
  state.es = es;
  es.addEventListener("connected", () => setConn(true, "Live LAN"));
  for (const type of ["PRINTERS_UPDATED", "PRINT_JOB_QUEUED", "PRINT_JOB_UPDATED"]) {
    es.addEventListener(type, scheduleRefresh);
  }
  es.onerror = () => setConn(false, "Reconnecting");
}

async function loadData() {
  const [res, agentRes] = await Promise.all([
    api("/api/printers"),
    api("/api/print-agents").catch(() => ({ agents: [] }))
  ]);
  state.printers = res.printers || [];
  state.jobs = res.jobs || [];
  state.agents = agentRes.agents || [];
  renderAgents();
  syncDiscoveryControls();
  renderPrinters();
  renderJobs();
}

function renderAgents() {
  const onlineCount = state.agents.filter((a) => a.online).length;
  $("agent-count").textContent = String(onlineCount);
  const el = $("agents-list");
  if (!state.agents.length) {
    el.innerHTML = `<div class="agent-warn" style="width:100%">No Print Agent running right now. Run <code>print-agent.ps1</code> (or the scheduled task) on any Windows PC connected to a USB thermal printer — its printers will show up here automatically.</div>`;
    return;
  }
  el.innerHTML = state.agents.map((a) => `
    <div class="agent-card ${a.online ? "online" : ""}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <strong>${esc(a.agentId)}</strong>
        <span class="pill ${a.online ? "job-PRINTED" : "job-FAILED"}">${a.online ? "ONLINE" : "OFFLINE"}</span>
      </div>
      <span class="muted">${a.printers.length} printer${a.printers.length === 1 ? "" : "s"} · seen ${a.ageSeconds}s ago</span>
    </div>
  `).join("");
}

function syncDiscoveryControls() {
  const isSpooler = $("p-transport").value === "WINDOWS_SPOOLER";
  const onlineAgents = state.agents.filter((a) => a.online);
  $("agent-warning").hidden = !isSpooler || onlineAgents.length > 0;
  $("agent-select-wrap").hidden = !isSpooler || onlineAgents.length === 0;
  if (!isSpooler || onlineAgents.length === 0) {
    $("printer-select-wrap").hidden = true;
    return;
  }
  const agentSel = $("p-agent-select");
  const prior = agentSel.value || $("p-agent").value;
  agentSel.innerHTML = onlineAgents.map((a) =>
    `<option value="${esc(a.agentId)}">${esc(a.agentId)} (${a.printers.length} printers)</option>`
  ).join("");
  if (prior && onlineAgents.some((a) => a.agentId === prior)) agentSel.value = prior;
  const chosen = onlineAgents.find((a) => a.agentId === agentSel.value) || onlineAgents[0];
  $("p-agent").value = chosen.agentId;
  const pSel = $("p-printer-select");
  const priorPrinter = $("p-target").value;
  pSel.innerHTML = `<option value="">-- Choose a printer --</option>` +
    chosen.printers.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
  if (priorPrinter && chosen.printers.includes(priorPrinter)) pSel.value = priorPrinter;
  $("printer-select-wrap").hidden = false;
}

function renderPrinters() {
  $("printer-count").textContent = String(state.printers.length);
  const el = $("printers-list");
  if (!state.printers.length) {
    el.innerHTML = `<p class="muted">No printers configured yet. Add your Kitchen (KOT), Bar (BOT), or Cashier thermal printer on the left.</p>`;
    return;
  }
  el.innerHTML = state.printers.map((p) => `
    <div class="printer-row">
      <div>
        <div>
          <strong>${esc(p.name)}</strong>
          <span class="pill st-${esc(p.station)}">${esc(p.station)}</span>
          ${p.enabled ? "" : `<span class="pill job-FAILED">DISABLED</span>`}
        </div>
        <div class="printer-meta">
          ${esc(p.transport)} · target: <strong>${esc(p.target)}</strong>
          ${p.agent_id ? ` · agent: <strong>${esc(p.agent_id)}</strong>` : " · any agent"}
          · ${esc(p.paper_width_mm)}mm · ${esc(p.copies)}x
        </div>
      </div>
      <div class="printer-actions">
        <button type="button" class="btn-mini ok" data-test="${esc(p.id)}">Test Print</button>
        <button type="button" class="btn-mini" data-edit="${esc(p.id)}">Edit</button>
        <button type="button" class="btn-mini danger" data-del="${esc(p.id)}">Delete</button>
      </div>
    </div>
  `).join("");
}

function renderJobs() {
  const failed = state.jobs.filter((j) => j.status === "FAILED").length;
  const queued = state.jobs.filter((j) => j.status === "QUEUED" || j.status === "DISPATCHED").length;
  $("job-summary").textContent = `${queued} pending · ${failed} failed`;
  const tb = $("jobs-tbody");
  if (!state.jobs.length) {
    tb.innerHTML = `<tr><td colspan="9" class="muted">No print jobs yet. Click "Test Print" on any printer or fire an order.</td></tr>`;
    return;
  }
  tb.innerHTML = state.jobs.map((j) => `
    <tr>
      <td><span class="pill job-${esc(j.status)}">${esc(j.status)}</span></td>
      <td>${esc(j.printer_name)}</td>
      <td>${esc(j.station)}</td>
      <td>${esc(j.document_type)}</td>
      <td>${esc(j.reference_id || "")}</td>
      <td>${esc(j.attempts)}</td>
      <td class="muted">${esc(j.last_error || "—")}</td>
      <td class="muted">${esc(new Date(j.printed_at || j.created_at).toLocaleTimeString())}</td>
      <td>${(j.status === "FAILED" || j.status === "DISPATCHED") ? `<button type="button" class="btn-mini ok" data-retry="${esc(j.id)}">Retry</button>` : "—"}</td>
    </tr>
  `).join("");
}

function resetForm() {
  $("p-id").value = "";
  $("p-name").value = "";
  $("p-station").value = "KITCHEN";
  $("p-transport").value = "WINDOWS_SPOOLER";
  $("p-target").value = "";
  $("p-agent").value = "";
  $("p-width").value = "80";
  $("p-copies").value = "1";
  $("p-auto").checked = true;
  $("p-enabled").checked = true;
  $("form-title").textContent = "Add Printer";
  $("btn-reset-form").hidden = true;
}

function fillForm(p) {
  $("p-id").value = p.id;
  $("p-name").value = p.name;
  $("p-station").value = p.station;
  $("p-transport").value = p.transport;
  $("p-target").value = p.target;
  $("p-agent").value = p.agent_id || "";
  $("p-width").value = String(p.paper_width_mm || 80);
  $("p-copies").value = String(p.copies || 1);
  $("p-auto").checked = p.auto_print !== false;
  $("p-enabled").checked = p.enabled !== false;
  $("form-title").textContent = `Edit: ${p.name}`;
  $("btn-reset-form").hidden = false;
}

function bindEvents() {
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pin = $("pin-input").value.trim();
    $("pin-input").value = "";
    try {
      const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ pin }) });
      const role = String(res.staff?.roleId || "").toLowerCase();
      if (!ALLOWED_ROLES.has(role)) {
        await fetch("/api/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${res.token}` } }).catch(() => {});
        $("login-err").textContent = "Manager, Admin, or Owner PIN required.";
        return;
      }
      state.token = res.token;
      sessionStorage.setItem(TOKEN_KEY, state.token);
      showMain();
      await loadData();
      connectSse();
    } catch (err) {
      $("login-err").textContent = err.message === "INVALID_CREDENTIALS" ? "Invalid PIN." : err.message;
    }
  });

  $("btn-logout").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    showLogin();
  });
  $("btn-refresh").addEventListener("click", () => loadData().catch((err) => toast(err.message)));
  $("btn-reset-form").addEventListener("click", resetForm);
  $("p-transport").addEventListener("change", syncDiscoveryControls);
  $("p-agent-select").addEventListener("change", () => {
    $("p-agent").value = $("p-agent-select").value;
    syncDiscoveryControls();
  });
  $("p-printer-select").addEventListener("change", () => {
    const val = $("p-printer-select").value;
    if (val) {
      $("p-target").value = val;
      if (!$("p-name").value.trim()) $("p-name").value = val;
    }
  });

  $("printer-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      id: $("p-id").value || undefined,
      name: $("p-name").value.trim(),
      station: $("p-station").value,
      transport: $("p-transport").value,
      target: $("p-target").value.trim(),
      agentId: $("p-agent").value.trim() || null,
      paperWidthMm: Number($("p-width").value),
      copies: Number($("p-copies").value),
      autoPrint: $("p-auto").checked,
      enabled: $("p-enabled").checked
    };
    try {
      await api("/api/printers", { method: "POST", body: JSON.stringify(payload) });
      resetForm();
      await loadData();
      toast("Printer saved");
    } catch (err) {
      toast(`Save failed: ${err.message}`);
    }
  });

  $("printers-list").addEventListener("click", async (e) => {
    const testBtn = e.target.closest("[data-test]");
    if (testBtn) {
      try {
        const res = await api(`/api/printers/${encodeURIComponent(testBtn.dataset.test)}/test`, { method: "POST" });
        await loadData();
        toast(`Test print ${res.job?.status || "QUEUED"}`);
      } catch (err) {
        toast(`Test print failed: ${err.message}`);
      }
      return;
    }
    const editBtn = e.target.closest("[data-edit]");
    if (editBtn) {
      const p = state.printers.find((x) => x.id === editBtn.dataset.edit);
      if (p) fillForm(p);
      return;
    }
    const delBtn = e.target.closest("[data-del]");
    if (delBtn) {
      try {
        await api(`/api/printers/${encodeURIComponent(delBtn.dataset.del)}`, { method: "DELETE" });
        await loadData();
        toast("Printer deleted");
      } catch (err) {
        toast(`Delete failed: ${err.message}`);
      }
    }
  });

  $("jobs-tbody").addEventListener("click", async (e) => {
    const retryBtn = e.target.closest("[data-retry]");
    if (!retryBtn) return;
    try {
      await api(`/api/print-jobs/${encodeURIComponent(retryBtn.dataset.retry)}/ack`, {
        method: "POST",
        body: JSON.stringify({ status: "QUEUED" })
      });
      await loadData();
      toast("Job re-queued for printing");
    } catch (err) {
      toast(`Retry failed: ${err.message}`);
    }
  });
}

async function boot() {
  bindEvents();
  if (state.token) {
    try {
      const me = await api("/api/me");
      if (!ALLOWED_ROLES.has(String(me.staff?.roleId || "").toLowerCase())) {
        showLogin("Manager, Admin, or Owner PIN required.");
        return;
      }
      showMain();
      await loadData();
      connectSse();
      return;
    } catch {
      sessionStorage.removeItem(TOKEN_KEY);
      state.token = "";
    }
  }
  showLogin();
}

boot();
